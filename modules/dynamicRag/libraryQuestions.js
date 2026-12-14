/**
 * modules/dynamicRag/libraryQuestions.js
 *
 * The Question Library of the DI chat, made from the client's LATEST news
 * (14 Dec, Sneha): "each day new items come, so create questions from those,
 * from all modules. If today has little data, add yesterday, still little,
 * add the day before. Around 15 + 15 questions. Major questions, not how much
 * they acquired, not one-word answers."
 *
 * How it works:
 *   1. The client's items of every area (as the tabs show them) of the last
 *      24 hours. Too few (LIBRARY_MIN_ITEMS): the last 2 days, then 3 days,
 *      ... at most LIBRARY_MAX_DAYS.
 *   2. The items go to the AI in small groups (LIBRARY_ITEMS_PER_CALL, areas
 *      mixed), at most LIBRARY_MAX_CALLS calls: prompt LIBRARY_PROMPT_ID asks
 *      for MAJOR questions (what it means for the reader company, who else is
 *      doing it, what is changing, risks and openings), each tied to the
 *      items it comes from.
 *   3. Code checks each question (no AI):
 *        - a full question of a decent size;
 *        - not a small-fact question (one number, one date, one place, one
 *          amount: it starts with how much / how many / when / what amount ...);
 *        - names and numbers only from its group of items and the client's
 *          company list (the same check as Step 4);
 *        - DATA: enough close client news to answer it (as card questions);
 *        - not the same as another one.
 *   4. At most LIBRARY_SIZE are kept (areas in turn) and saved in
 *      public.dr_library_questions for the client. The old set stays on screen
 *      until the new one is fully saved, and a much smaller new set (fewer than
 *      LIBRARY_MIN_REPLACE, and fewer than the old one) does not replace it,
 *      unless the old one is older than LIBRARY_MAX_KEEP_MS.
 *   5. A set is made again when it is older than LIBRARY_REFRESH_MS, in the
 *      BACKGROUND (the screen gets the saved set at once).
 * Any failure: the saved set stays; with no saved set the card questions are
 * used (starterQuestions.js).
 */

'use strict';

const crypto = require('crypto');
const {
  LIBRARY_PROMPT_ID, LIBRARY_SIZE, LIBRARY_MIN_ITEMS, LIBRARY_MAX_DAYS, LIBRARY_ITEMS_PER_CALL, LIBRARY_MAX_CALLS,
  LIBRARY_MIN_NEWS, LIBRARY_REFRESH_MS, LIBRARY_MIN_REPLACE, LIBRARY_MAX_KEEP_MS, LIBRARY_TIMEOUT_MS, LIBRARY_MIN_CHARS, LIBRARY_MAX_WORDS, LIBRARY_ITEM_CHARS,
  STARTER_SCAN_ROWS,
} = require('./chatConfig');
const { checkRewrite } = require('./followUp');

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const DATE_COLS = ['last_signal_at', 'last_enriched_at', 'last_updated_at', 'source_published_date', 'published_date', 'created_at'];
const firstOf = (row, cols) => { for (const c of cols) if (row && row[c] !== undefined && row[c] !== null && row[c] !== '') return row[c]; return null; };
const dateOf = (row) => { const t = Date.parse(firstOf(row, DATE_COLS) || ''); return Number.isFinite(t) ? t : 0; };
const plain = (t) => String(t || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase()
  .replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const cut = (t, n) => { const s = String(t || '').replace(/\s+/g, ' ').trim(); return s.length > n ? `${s.slice(0, n - 3)}...` : s; };

// A small-fact question: it asks for one number, one date or one amount.
// (Grammar only: how a question starts, nothing about any industry.)
// shared with suggestQuestions.js (the suggestions under a reply, 14 Dec)
const SMALL_FACT_START = /^(how (much|many|long|old|big|large)|when\b|what (amount|date|day|year|month|time|percentage|percent|price|figure|number|sum)\b|on what date|in (what|which) (year|month))/i;

// ── The table and the helpers (tests give fakes) ─────────────────────────
let real = null;
function realStore() {
  if (!real) {
    const { createClient } = require('@supabase/supabase-js');
    const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY,
      { auth: { persistSession: false, autoRefreshToken: false } });
    const must = ({ data, error }, what) => { if (error) throw new Error(`${what}: ${error.message}`); return data; };
    real = {
      async savedSet(clientId) {
        return must(await supabase.from('dr_library_questions').select('id, batch_id, question, area, category, item_ids, sort_order, created_at')
          .eq('client_id', clientId).order('created_at', { ascending: false }).order('sort_order', { ascending: true }).limit(LIBRARY_SIZE * 3), 'dr_library_questions') || [];
      },
      async saveSet(clientId, batchId, rows) {
        must(await supabase.from('dr_library_questions').insert(rows.map((r, i) => ({ ...r, client_id: clientId, batch_id: batchId, sort_order: i }))), 'saving dr_library_questions');
        must(await supabase.from('dr_library_questions').delete().eq('client_id', clientId).neq('batch_id', batchId), 'clearing old dr_library_questions');
      },
    };
  }
  return real;
}
function realDeps() {
  const starters = require('./starterQuestions');
  const cq = require('../cardQuestions');
  return {
    listRows: (area, clientId, limit) => starters.listRowsOf(area, clientId, limit),
    cardText: (row) => cq.cardTextOf(row),
    getPrompt: (id) => require('../promptStore').getPrompt(id),
    askAI: (messages) => require('../llmClient').callLLM(messages, { temperature: 0.4, max_tokens: 900, timeout: LIBRARY_TIMEOUT_MS, maxRetries: 2 }),
    isCommon: (w) => require('./runWorkflow').isCommonWord(w),
    loadClient: (id) => require('./preprocessQuery').loadClient(id),
    async newsFor(question, clientId) { return cq.newsFor(await cq.embed(question), clientId); },
  };
}
let store = null;
let fakeDeps = null;
/** Tests: a fake store and fake helpers; null = the real ones. */
function useLibraryStore(s, deps = null) { store = s; fakeDeps = deps; making.clear(); lastTry.clear(); }
const db = () => store || realStore();
const deps = () => ({ ...(fakeDeps ? {} : realDeps()), ...(fakeDeps || {}) });

// ── 1. The latest items, widened a day at a time ─────────────────────────
async function latestItems(clientId, areas, now, d) {
  const all = [];
  for (const area of areas) {
    let rows = [];
    try { rows = await d.listRows(area, clientId, STARTER_SCAN_ROWS); } catch (e) {
      console.warn(`[LibraryQuestions] ${area.label} left out (${e.message})`);
      continue;
    }
    for (const r of rows) {
      if (!r || !r.id || r.is_duplicate === true || r.superseded_by) continue;
      const { title, summary } = d.cardText(r);
      if (!title) continue;
      all.push({ area, id: String(r.id), title, summary, date: dateOf(r) });
    }
  }
  all.sort((a, b) => b.date - a.date);
  let days = 1;
  let chosen = [];
  for (; days <= LIBRARY_MAX_DAYS; days++) {
    chosen = all.filter((x) => x.date >= now - days * DAY_MS);
    if (chosen.length >= LIBRARY_MIN_ITEMS) break;
  }
  if (days > LIBRARY_MAX_DAYS) days = LIBRARY_MAX_DAYS;
  return { items: chosen.slice(0, LIBRARY_ITEMS_PER_CALL * LIBRARY_MAX_CALLS), days, seen: all.length };
}

// Groups with the areas mixed (each group gets items of every area in turn)
function groupsOf(items) {
  const byArea = new Map();
  for (const it of items) { if (!byArea.has(it.area.tab)) byArea.set(it.area.tab, []); byArea.get(it.area.tab).push(it); }
  const mixed = [];
  for (let round = 0; mixed.length < items.length; round++) {
    for (const list of byArea.values()) if (list[round]) mixed.push(list[round]);
  }
  const groups = [];
  for (let i = 0; i < mixed.length; i += LIBRARY_ITEMS_PER_CALL) groups.push(mixed.slice(i, i + LIBRARY_ITEMS_PER_CALL));
  return groups;
}

// what the message to the AI calls the news it lists; a question that talks
// about "the items" talks about that list, not about the market (14 Dec VPS:
// "Which companies in the items are consolidating...")
const LIST_WORD = 'items';
const LIST_WORD_RE = new RegExp(`\\b${LIST_WORD.replace(/s$/, '')}s?\\b`, 'i');

function aiMessage(group, clientName, companies) {
  const lines = [`Latest ${LIST_WORD} of the reader company data:`];
  group.forEach((it, i) => lines.push(`${i + 1}. [${it.area.label}] ${it.title}${it.summary ? ` - ${cut(it.summary, LIBRARY_ITEM_CHARS)}` : ''}`));
  if (clientName) lines.push('', `Reader company: ${clientName}`);
  if (companies.length) lines.push(`Known companies: ${companies.join(', ')}`);
  return lines.join('\n');
}

function readQuestions(reply) {
  const text = String(reply || '');
  const a = text.indexOf('{'); const b = text.lastIndexOf('}');
  if (a >= 0 && b > a) {
    try {
      const obj = JSON.parse(text.slice(a, b + 1));
      if (obj && Array.isArray(obj.questions)) {
        return obj.questions.map((q) => (typeof q === 'string' ? { question: q, items: [] } : { question: String((q && q.question) || ''), items: Array.isArray(q && q.items) ? q.items : [] }));
      }
    } catch (e) { /* below */ }
  }
  return [...text.matchAll(/"([^"]{20,220}\?)"/g)].map((m) => ({ question: m[1], items: [] }));
}

// Two questions are the same when they share nearly all content words
const QUESTION_WORDS = new Set(['what', 'which', 'who', 'where', 'when', 'why', 'how', 'is', 'are', 'was', 'were', 'did', 'does', 'do',
  'has', 'have', 'can', 'could', 'will', 'would', 'should', 'the', 'a', 'an', 'of', 'in', 'on', 'for', 'to', 'about', 'and', 'or', 'with',
  'by', 'from', 'at', 'this', 'that', 'these', 'those', 'its', 'their', 'our', 'we', 'us']);
const stemOf = (w) => (w.length > 3 && w.endsWith('s') && !w.endsWith('ss') ? w.slice(0, -1) : w);
const contentWords = (t) => new Set(plain(t).split(' ').filter((w) => w && !QUESTION_WORDS.has(w)).map(stemOf));
function sameQuestion(a, b) {
  const A = contentWords(a); const B = contentWords(b);
  if (!A.size || !B.size) return plain(a) === plain(b);
  let shared = 0; A.forEach((w) => { if (B.has(w)) shared += 1; });
  return shared / Math.max(A.size, B.size) >= 0.75;
}

function shapeProblem(q) {
  const words = q.split(/\s+/).filter(Boolean);
  if (q.length < LIBRARY_MIN_CHARS || !q.endsWith('?')) return 'not a full question';
  if (words.length > LIBRARY_MAX_WORDS) return 'too long';
  if (SMALL_FACT_START.test(q)) return 'a small-fact question (one number, date or amount)';
  if (LIST_WORD_RE.test(q)) return `talks about "the ${LIST_WORD}" (the list given to the AI)`;
  return null;
}

// ── 2–4. Make a new set ──────────────────────────────────────────────────
async function makeSet(clientId, areas, now) {
  const d = deps();
  const { items, days, seen } = await latestItems(clientId, areas, now, d);
  if (!items.length) return { kept: [], why: `no items (${seen} read)`, days, calls: 0, checked: [] };
  const prompt = await d.getPrompt(LIBRARY_PROMPT_ID);
  if (!prompt) return { kept: [], why: `the prompt ${LIBRARY_PROMPT_ID} is missing or switched off`, days, calls: 0, checked: [] };
  let client = { names: [], companies: [] };
  try { client = await d.loadClient(clientId); } catch (e) { /* stricter names check only */ }
  const own = (client.companies || []).find((c) => c.kind === 'own company');
  const companyNames = (client.companies || []).map((c) => c.name).filter(Boolean);
  const companyKeys = client.names || companyNames;

  const kept = [];
  const checked = [];
  let calls = 0;
  for (const group of groupsOf(items)) {
    if (calls >= LIBRARY_MAX_CALLS || kept.length >= LIBRARY_SIZE * 2) break;
    let reply;
    try {
      calls += 1;
      reply = await d.askAI([{ role: 'system', content: prompt }, { role: 'user', content: aiMessage(group, own && own.name, companyNames) }]);
    } catch (e) {
      checked.push({ q: '(AI call)', kept: false, why: `failed: ${e.message}` });
      continue;
    }
    const allowed = [...group.flatMap((it) => [it.title, it.summary]), ...companyKeys, client.industry || ''].filter(Boolean).join(' ');
    for (const c of readQuestions(reply)) {
      let q = String(c.question || '').replace(/\s+/g, ' ').trim();
      // the AI sometimes copies the words of the prompt: "the reader company" -> its name
      if (own && own.name) q = q.replace(/\b(the )?reader company\b/gi, own.name);
      const shape = shapeProblem(q);
      if (shape) { checked.push({ q, kept: false, why: shape }); continue; }
      if (kept.some((k) => sameQuestion(k.question, q))) { checked.push({ q, kept: false, why: 'the same as another question' }); continue; }
      // 14 Dec VPS: ordinary words the word list does not know ("reveal",
      // "reshape", "imply") refused good questions. The AI writes names with
      // capitals, so a word written only in small letters counts as an
      // ordinary word; capitalised words and numbers are still checked.
      const small = smallLetterWords(q);
      const names = checkRewrite('', q, allowed, [], { isCommon: (w) => small.has(String(w).toLowerCase()) || d.isCommon(w) });
      if (!names.ok) { checked.push({ q, kept: false, why: names.problems.join('; ') }); continue; }
      let news = null;
      try { news = await d.newsFor(q, clientId); } catch (e) { news = null; }
      if (!news || news.count < LIBRARY_MIN_NEWS) { checked.push({ q, kept: false, why: `only ${news ? news.count : 0} close news item(s)` }); continue; }
      // its area: the area of the first item it names (else of the group's first item)
      const nums = (c.items || []).map(Number).filter((n) => n >= 1 && n <= group.length);
      const from = nums.length ? nums.map((n) => group[n - 1]) : [group[0]];
      kept.push({ question: q, area: from[0].area.tab, category: from[0].area.label, item_ids: from.map((it) => it.id) });
      checked.push({ q, kept: true, why: `${news.count} close news items` });
    }
  }
  // areas in turn, at most LIBRARY_SIZE
  const byArea = new Map();
  kept.forEach((k) => { if (!byArea.has(k.area)) byArea.set(k.area, []); byArea.get(k.area).push(k); });
  const out = [];
  for (let round = 0; out.length < LIBRARY_SIZE; round++) {
    let any = false;
    for (const list of byArea.values()) if (list[round] && out.length < LIBRARY_SIZE) { out.push(list[round]); any = true; }
    if (!any) break;
  }
  return { kept: out, why: `${out.length} kept from ${items.length} items of the last ${days} day(s), ${calls} AI call(s)`, days, calls, checked };
}

/** Words written only in small letters in the question (never with a capital). */
function smallLetterWords(q) {
  const small = new Set(); const capital = new Set();
  for (const raw of String(q || '').match(/[A-Za-z][A-Za-z'-]*/g) || []) {
    const w = raw.replace(/'s$|'$/i, '').toLowerCase();
    (raw === raw.toLowerCase() ? small : capital).add(w);
    w.split(/[-']/).filter(Boolean).forEach((p) => (raw === raw.toLowerCase() ? small : capital).add(p));
  }
  capital.forEach((w) => small.delete(w));
  return small;
}

// ── 5. Read the saved set; make a new one in the background when old ────
const making = new Map();   // clientId -> promise
const lastTry = new Map();  // clientId -> time of the last try (a failed try waits LIBRARY_REFRESH_MS / 4)

/** Should a new set of `n` questions replace the saved one (oldCount questions, made at oldAt)? */
function replaces(n, oldCount, oldAt, now) {
  if (!n) return false;
  if (!oldCount || now - oldAt > LIBRARY_MAX_KEEP_MS) return true;
  return n >= Math.min(oldCount, LIBRARY_MIN_REPLACE);
}

function refresh(clientId, areas, now, oldCount = 0, oldAt = 0) {
  if (making.has(clientId)) return making.get(clientId);
  const p = (async () => {
    try {
      const made = await makeSet(clientId, areas, now);
      console.log(`[LibraryQuestions] ${clientId}: ${made.why}`);
      if (replaces(made.kept.length, oldCount, oldAt, now)) {
        await db().saveSet(clientId, crypto.randomUUID(), made.kept);   // the old set is deleted only after the new one is saved
      } else if (made.kept.length) {
        console.log(`[LibraryQuestions] ${clientId}: only ${made.kept.length} new questions, the saved ${oldCount} stay`);
      }
      return made;
    } catch (e) {
      console.warn(`[LibraryQuestions] ${clientId}: not made (${e.message})`);
      return { kept: [], why: e.message };
    }
  })().finally(() => making.delete(clientId));
  making.set(clientId, p);
  return p;
}

/**
 * The saved library of a client (latest set), and a background refresh when
 * it is older than LIBRARY_REFRESH_MS (or missing).
 * @returns [{ question, area, category, item_ids, id }]  ([] = none saved yet)
 */
async function libraryQuestions(clientId, areas, { now = Date.now() } = {}) {
  clientId = String(clientId || '');
  if (!clientId) return [];
  let rows = [];
  try { rows = await db().savedSet(clientId); } catch (e) {
    console.warn(`[LibraryQuestions] saved set not read (${e.message})`);
  }
  const batch = rows.length ? rows[0].batch_id : null;
  const set = rows.filter((r) => r.batch_id === batch);
  const madeAt = set.length ? Date.parse(set[0].created_at) || 0 : 0;
  const old = !set.length || now - madeAt > LIBRARY_REFRESH_MS;
  const tried = lastTry.get(clientId) || 0;
  if (old && now - tried > LIBRARY_REFRESH_MS / 4) {
    lastTry.set(clientId, now);
    refresh(clientId, areas, now, set.length, madeAt);   // not awaited: the screen never waits
  }
  return set.map((r) => ({ id: r.id, question: r.question, area: r.area, category: r.category, item_ids: r.item_ids || [] }));
}

/** Tests: wait for a running background refresh. */
async function libraryDone(clientId) { const p = making.get(String(clientId)); if (p) await p; }

module.exports = { libraryQuestions, libraryDone, useLibraryStore, replaces, smallLetterWords, SMALL_FACT_START, makeSet, latestItems, groupsOf, readQuestions, shapeProblem, sameQuestion };
