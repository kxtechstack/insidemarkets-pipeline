/**
 * modules/dynamicRag/starterQuestions.js
 *
 * Suggested questions made FROM the client's own data (14 Dec, Sneha):
 * the Question Library (one list), the home page chips, and later the
 * questions shown after a greeting or a question the chat asked back.
 *
 * Every question here is a card's "Explore Decision Intelligence" question
 * (modules/cardQuestions.js): written by the AI from one card of the client
 * and kept only when the client's news really holds the answer. So nothing
 * is written here by hand and every question can be answered by the chat.
 *
 * How it works:
 *   1. For each area (Competitive Intelligence, Market Dynamics, Policy & Risk,
 *      Forward Outlook, Sustainability) the client's items are read the way
 *      the tab shows them, newest important first (last STARTER_DAYS days first).
 *   2. The saved card questions of those items are read (no AI). A card whose
 *      title or summary changed since has no valid saved questions.
 *   3. Items with no valid saved questions get them in the BACKGROUND, never
 *      while the user waits: at most STARTER_NEW_PER_FILL AI calls, at most
 *      once per STARTER_FILL_GAP_MS per client. The next open shows them.
 *   4. The list: at most STARTER_QUESTIONS_PER_AREA per area, no two telling
 *      the same story, areas taken in turn. Home = STARTER_HOME_COUNT of them,
 *      starting with a different area each day.
 * Any failure: that area is left out (or the list is empty). Never an error.
 */

'use strict';

const {
  STARTER_ITEMS_PER_AREA, STARTER_DAYS, STARTER_SCAN_ROWS, STARTER_QUESTIONS_PER_AREA,
  STARTER_HOME_COUNT, STARTER_NEW_PER_FILL, STARTER_FILL_GAP_MS, STARTER_CACHE_MS,
} = require('./chatConfig');

const DAY_MS = 24 * 60 * 60 * 1000;
const TITLE_CHARS = 90;

// Module ids, as in modules/similarItems.js (kept here so tests need no database)
const MODULE_IDS = {
  policy: '777a2b2e-8bb2-44ef-a4f2-1c0c1e03b960',
  market: '55c5ee19-bfca-468b-81b3-b89ca4f303c8',
  outlook: '2eb989fd-0ea0-4320-b73a-f7eb8b970473',
  competitor: '5e953748-931d-4212-99e9-08c9a050cfef',
  sustainability: 'ab5dc719-9d19-4e17-af80-5f7179d4e827',
};

// Where each area's items are listed, as its tab lists them (only items the
// user can see there), and the order the areas are taken in
const AREAS = [
  { tab: 'competitor', label: 'Competitive Intelligence', list: 'competitor_changes_live', order: 'last_signal_at' },
  { tab: 'market', label: 'Market Dynamics', list: 'market_insights_live', where: { module_id: MODULE_IDS.market }, order: 'created_at' },
  { tab: 'policy', label: 'Policy & Risk Monitor', list: 'policy_signals', where: { module_id: MODULE_IDS.policy }, order: 'source_published_date' },
  { tab: 'outlook', label: 'Forward Outlook', list: 'trend_clusters', where: { status: 'active' }, order: 'last_updated_at' },
  { tab: 'sustainability', label: 'Sustainability Intelligence', list: 'sustainability_signals', order: 'source_published_date' },
];

const IMPACT_COLS = ['impact_level', 'relevance_level_live', 'relevance_level', 'importance', 'significance'];
const DATE_COLS = ['last_signal_at', 'last_enriched_at', 'last_updated_at', 'source_published_date', 'published_date', 'created_at'];
const IMPACT = { critical: 4, high: 3, medium: 2, low: 1 };

const firstOf = (row, cols) => { for (const c of cols) if (row && row[c] !== undefined && row[c] !== null && row[c] !== '') return row[c]; return null; };
const impactOf = (row) => IMPACT[String(firstOf(row, IMPACT_COLS) || '').trim().toLowerCase()] || 0;
const dateOf = (row) => { const t = Date.parse(firstOf(row, DATE_COLS) || ''); return Number.isFinite(t) ? t : 0; };
const cut = (t, n) => (t.length > n ? `${t.slice(0, n).replace(/\s+\S*$/, '')}…` : t);

// ── Database and the card questions (tests give fake ones) ─────────────────
let real = null;
function realStore() {
  if (!real) {
    const { createClient } = require('@supabase/supabase-js');
    const cq = require('../cardQuestions');
    const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY,
      { auth: { persistSession: false, autoRefreshToken: false } });
    real = {
      async listRows(area, clientId, limit) {
        let q = supabase.from(area.list).select('*').eq('client_id', clientId);
        for (const [k, v] of Object.entries(area.where || {})) q = q.eq(k, v);
        const { data, error } = await q.order(area.order, { ascending: false, nullsFirst: false }).limit(limit);
        if (error) throw new Error(`${area.list}: ${error.message}`);
        return data || [];
      },
      async cardRows(tab, ids) {
        const { data, error } = await supabase.from(cq.TABLES[tab]).select('*').in('id', ids);
        if (error) throw new Error(`${cq.TABLES[tab]}: ${error.message}`);
        return data || [];
      },
      cardText: (row) => cq.cardTextOf(row),
      stamp: (title, summary) => cq.stampOf(title, summary),
      savedMany: (tab, ids) => cq.readSavedMany(tab, ids),
      makeFor: (tab, id) => cq.questionsForCard(tab, id),
      sameStory: (a, b) => require('../similarItems').sameStory(a, b),
    };
  }
  return real;
}
let store = null;
/** Tests: a fake store; null = the real database. */
function useStarterStore(s) { store = s; resetStarterQuestions(); }
const db = () => store || realStore();

const cache = new Map();   // clientId -> { at, list }
const fills = new Map();   // clientId -> { running, lastAt }
const prefills = new Map();   // clientId -> { at, done }  (the card questions made ahead, 14 Dec)
/** Tests: forget every kept list and fill. */
function resetStarterQuestions() { cache.clear(); fills.clear(); prefills.clear(); }

// ── 1. The items of one area, newest important first ──────────────────────
function pickItems(rows, now) {
  const since = now - STARTER_DAYS * DAY_MS;
  return rows
    .filter((r) => r && r.id && r.is_duplicate !== true && !r.superseded_by)
    .map((r) => ({ id: String(r.id), impact: impactOf(r), date: dateOf(r), recent: dateOf(r) >= since }))
    .sort((a, b) => (Number(b.recent) - Number(a.recent)) || (b.impact - a.impact) || (b.date - a.date))
    .slice(0, STARTER_ITEMS_PER_AREA);
}

// ── 2. Their saved, still valid questions ─────────────────────────────────
async function areaQuestions(area, clientId, now) {
  const s = db();
  const items = pickItems(await s.listRows(area, clientId, STARTER_SCAN_ROWS), now);
  if (!items.length) return { found: [], needs: [] };
  const ids = items.map((i) => i.id);
  const rows = new Map((await s.cardRows(area.tab, ids)).map((r) => [String(r.id), r]));
  const saved = await s.savedMany(area.tab, ids);
  const found = [];
  const needs = [];
  for (const item of items) {
    const row = rows.get(item.id);
    if (!row || String(row.client_id) !== String(clientId)) continue;   // never another client's card
    const { title, summary } = s.cardText(row);
    const kept = saved.get(item.id);
    if (!kept || kept.stamp !== s.stamp(title, summary)) { needs.push({ tab: area.tab, id: item.id }); continue; }
    kept.questions.forEach((q, n) => found.push({ area, itemId: item.id, n, title, question: String(q || '').trim() }));
  }
  return { found: found.filter((f) => f.question), needs };
}

// ── 3. Missing questions are made in the background ───────────────────────
function startFill(clientId, needsByArea, now) {
  const f = fills.get(clientId) || { running: false, lastAt: 0 };
  if (f.running || (f.lastAt && now - f.lastAt < STARTER_FILL_GAP_MS)) return false;
  const picked = [];
  for (let round = 0; picked.length < STARTER_NEW_PER_FILL; round++) {   // areas in turn
    let any = false;
    for (const needs of needsByArea) {
      if (needs[round] && picked.length < STARTER_NEW_PER_FILL) { picked.push(needs[round]); any = true; }
    }
    if (!any) break;
  }
  if (!picked.length) return false;
  f.running = true; f.lastAt = now;
  fills.set(clientId, f);
  f.done = (async () => {
    for (const n of picked) {
      try { await db().makeFor(n.tab, n.id); } catch (e) {
        console.warn(`[StarterQuestions] ${n.tab} ${n.id}: questions not made (${e.message})`);
      }
    }
  })().finally(() => { f.running = false; cache.delete(clientId); });
  return true;
}

// 14 Dec (Sneha): "Explore Decision Intelligence" on a card waited for the AI
// the first time the card was opened. The newest important cards of every tab
// get their questions made AHEAD, in the background, the same way as above
// (at most STARTER_NEW_PER_FILL AI calls, cards without valid questions only),
// looked at once per STARTER_FILL_GAP_MS per client. Started when the
// suggested questions are read (the landing page and the chat page).
function prefillCards(clientId, now) {
  const last = prefills.get(clientId);
  if (last && now - last.at < STARTER_FILL_GAP_MS) return false;
  const p = { at: now, done: null };
  prefills.set(clientId, p);
  p.done = (async () => {
    const needsByArea = [];
    for (const area of AREAS) {
      try { needsByArea.push((await areaQuestions(area, clientId, now)).needs); } catch (e) {
        console.warn(`[StarterQuestions] ${area.label}: cards not looked at (${e.message})`);
        needsByArea.push([]);
      }
    }
    startFill(clientId, needsByArea, now);
  })().catch((e) => console.warn(`[StarterQuestions] cards not made ahead (${e.message})`));
  return true;
}

// ── 4. The list ───────────────────────────────────────────────────────────
async function buildList(clientId, now) {
  const perArea = [];
  const needsByArea = [];
  for (const area of AREAS) {
    try {
      const r = await areaQuestions(area, clientId, now);
      perArea.push(r.found);
      needsByArea.push(r.needs);
    } catch (e) {
      console.warn(`[StarterQuestions] ${area.label} left out (${e.message})`);
      perArea.push([]); needsByArea.push([]);
    }
  }
  // areas in turn, at most STARTER_QUESTIONS_PER_AREA each, no two the same story
  const kept = [];
  const taken = perArea.map(() => 0);
  for (let round = 0; ; round++) {
    let any = false;
    perArea.forEach((list, a) => {
      if (round >= list.length) return;
      any = true;
      if (taken[a] >= STARTER_QUESTIONS_PER_AREA) return;
      const f = list[round];
      if (kept.some((k) => k.question.toLowerCase() === f.question.toLowerCase() || db().sameStory(k.question, f.question))) return;
      kept.push(f); taken[a] += 1;
    });
    if (!any) break;
  }
  const filling = startFill(clientId, needsByArea, now);
  return { kept, filling, waiting: needsByArea.reduce((n, l) => n + l.length, 0) };
}

const toScreen = (f) => ({
  id: `${f.area.tab}:${f.itemId}:${f.n}`,
  category: f.area.label,
  title: cut(f.title || '', TITLE_CHARS),
  question: f.question,
  description: null,
  icon_name: f.area.tab,
  area: f.area.tab,
  item_id: f.itemId,
});

/** Home: STARTER_HOME_COUNT questions, a different area first each day. */
function homePick(list, now) {
  const tabs = [...new Set(list.map((q) => q.area))];
  if (!tabs.length) return [];
  const start = Math.floor(now / DAY_MS) % tabs.length;
  const order = [...tabs.slice(start), ...tabs.slice(0, start)];
  const byTab = new Map(order.map((t) => [t, list.filter((q) => q.area === t)]));
  const out = [];
  for (let round = 0; out.length < STARTER_HOME_COUNT; round++) {
    let any = false;
    for (const t of order) {
      const q = byTab.get(t)[round];
      if (q && out.length < STARTER_HOME_COUNT) { out.push(q); any = true; }
    }
    if (!any) break;
  }
  return out;
}

/**
 * The suggested questions of a client.
 * @param surface 'library' (the whole list) or 'home' (a few)
 * @returns [{ id, category, title, question, description, icon_name, area, item_id }]
 */
async function starterQuestions(clientId, surface = 'library', { now = Date.now() } = {}) {
  if (!clientId) return [];
  clientId = String(clientId);
  // 14 Dec (Sneha): the library is made from the client's LATEST news
  // (libraryQuestions.js, major questions, saved in dr_library_questions).
  // The card questions below are used only while no such set is saved yet.
  let library = [];
  try { library = await require('./libraryQuestions').libraryQuestions(clientId, AREAS, { now }); } catch (e) {
    console.warn(`[StarterQuestions] library not read (${e.message})`);
  }
  if (library.length) {
    prefillCards(clientId, now);   // not awaited: the screen never waits
    const list = library.map((q, n) => ({
      id: q.id || `library:${n}`, category: q.category, title: '', question: q.question, description: null,
      icon_name: q.area, area: q.area, item_id: (q.item_ids || [])[0] || null,
    }));
    return surface === 'home' ? homePick(list, now) : list;
  }
  let kept = cache.get(clientId);
  if (!kept || now - kept.at > STARTER_CACHE_MS) {
    try {
      const built = await buildList(clientId, now);
      kept = { at: now, list: built.kept.map(toScreen), filling: built.filling, waiting: built.waiting };
      cache.set(clientId, kept);
    } catch (e) {
      console.warn(`[StarterQuestions] list not made (${e.message})`);
      return [];
    }
  }
  return surface === 'home' ? homePick(kept.list, now) : kept.list.slice();
}

/** Tests: wait for a running background fill of a client. */
async function fillDone(clientId) {
  const p = prefills.get(clientId); if (p && p.done) await p.done;
  const f = fills.get(clientId); if (f && f.done) await f.done;
}

/** The rows of one area as its tab lists them (used by libraryQuestions.js). */
function listRowsOf(area, clientId, limit) { return db().listRows(area, String(clientId), limit); }

module.exports = { starterQuestions, useStarterStore, resetStarterQuestions, fillDone, pickItems, listRowsOf, AREAS };
