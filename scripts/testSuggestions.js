/**
 * scripts/testSuggestions.js
 *
 * Tests for the DI chat's suggested questions (no database, no AI, no network).
 *   node scripts/testSuggestions.js
 */

'use strict';

require('dotenv').config({ quiet: true });   // the modules read the .env when loaded (nothing here uses the database)
process.env.DR_SUGGESTIONS = 'on';   // before the chat files are read

const crypto = require('crypto');
const {
  starterQuestions, useStarterStore, resetStarterQuestions, fillDone, pickItems,
} = require('../modules/dynamicRag/starterQuestions');
const cfg = require('../modules/dynamicRag/chatConfig');
const { sameStory } = require('../modules/similarItems');

let passed = 0; let failed = 0;
function ok(cond, name, extra) {
  if (cond) { passed++; console.log(`  ✓ ${name}`); } else { failed++; console.log(`  ✗ ${name}${extra !== undefined ? ` -> ${JSON.stringify(extra).slice(0, 500)}` : ''}`); }
}
const uuid = () => crypto.randomUUID();
const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.parse('2026-12-14T10:00:00Z');
const iso = (daysAgo) => new Date(NOW - daysAgo * DAY).toISOString();

// ── A fake client with items in every area ───────────────────────────────
const C1 = uuid(); const C2 = uuid();
const BASE = { policy: 'policy_signals', sustainability: 'sustainability_signals', market: 'market_insights', outlook: 'trend_clusters', competitor: 'competitor_changes' };
let tables; let saved; let calls; let broken; let makeFails;

function item(tab, title, extra = {}) {
  const id = uuid();
  const row = { id, client_id: C1, title, summary: `${title} summary`, ...extra };
  tables[BASE[tab]].push(row);
  return row;
}
function listRowOf(tab, row, extra = {}) {
  const list = { policy: 'policy_signals', sustainability: 'sustainability_signals', market: 'market_insights_live', outlook: 'trend_clusters', competitor: 'competitor_changes_live' }[tab];
  if (list === BASE[tab]) return row;   // same table: the row itself
  const r = { id: row.id, client_id: row.client_id, ...extra };
  tables[list].push(r);
  return r;
}
const stampOf = (row) => `${row.title}|${row.summary}`;
function saveQ(tab, row, questions) { saved[tab].set(String(row.id), { stamp: stampOf(row), questions }); }

const fakeStore = {
  async listRows(area, clientId, limit) {
    calls.list++;
    if (broken.has(area.list)) throw new Error('db down');
    let rows = (tables[area.list] || []).filter((r) => String(r.client_id) === clientId);
    for (const [k, v] of Object.entries(area.where || {})) rows = rows.filter((r) => r[k] === v);
    return rows.sort((a, b) => String(b[area.order] || '').localeCompare(String(a[area.order] || ''))).slice(0, limit);
  },
  async cardRows(tab, ids) { return tables[BASE[tab]].filter((r) => ids.includes(String(r.id))); },
  cardText: (row) => ({ title: row.title, summary: row.summary }),
  stamp: (t, s) => `${t}|${s}`,
  async savedMany(tab, ids) { const m = new Map(); ids.forEach((i) => saved[tab].has(i) && m.set(i, saved[tab].get(i))); return m; },
  async makeFor(tab, id) {
    calls.make.push(`${tab}:${id}`);
    if (makeFails) throw new Error('AI down');
    const row = tables[BASE[tab]].find((r) => String(r.id) === id);
    saveQ(tab, row, [`What else is happening around ${row.title}?`]);
    return { questions: [] };
  },
  sameStory,
};

function reset() {
  tables = {
    policy_signals: [], sustainability_signals: [], market_insights: [], market_insights_live: [],
    trend_clusters: [], competitor_changes: [], competitor_changes_live: [],
  };
  saved = { policy: new Map(), sustainability: new Map(), market: new Map(), outlook: new Map(), competitor: new Map() };
  calls = { list: 0, make: [] };
  broken = new Set();
  makeFails = false;
  useStarterStore(fakeStore);
}
const quiet = (fn) => async (...a) => { const w = console.warn; console.warn = () => {}; try { return await fn(...a); } finally { console.warn = w; } };

async function main() {
  const warn = console.warn; console.warn = () => {};
  try {
    console.log('\nPicking the items of an area');
    const rows = [
      { id: 'old-critical', impact_level: 'Critical', source_published_date: iso(60) },
      { id: 'new-low', impact_level: 'Low', source_published_date: iso(1) },
      { id: 'new-high', impact_level: 'High', source_published_date: iso(3) },
      { id: 'dup', impact_level: 'Critical', source_published_date: iso(1), is_duplicate: true },
      { id: 'superseded', impact_level: 'High', source_published_date: iso(1), superseded_by: 'x' },
    ];
    const picked = pickItems(rows, NOW).map((p) => p.id);
    ok(picked.join() === 'new-high,new-low,old-critical', 'last 30 days first, then impact, duplicates and superseded left out', picked);
    ok(pickItems([{ id: 'a', relevance_level_live: 'High', created_at: iso(2) }, { id: 'b', relevance_level_live: 'Low', created_at: iso(1) }], NOW)[0].id === 'a',
      'Market Dynamics impact read from relevance_level_live');

    console.log('\nThe list');
    reset();
    const p1 = item('policy', 'EU tightens VOC limits', { module_id: cfg && '777a2b2e-8bb2-44ef-a4f2-1c0c1e03b960', impact_level: 'High', source_published_date: iso(2) });
    const p2 = item('policy', 'India extends anti-dumping duty', { module_id: '777a2b2e-8bb2-44ef-a4f2-1c0c1e03b960', impact_level: 'Medium', source_published_date: iso(5) });
    const m1 = item('market', 'Brands cut prices in tier 2 cities'); listRowOf('market', m1, { module_id: '55c5ee19-bfca-468b-81b3-b89ca4f303c8', created_at: iso(1), relevance_level_live: 'High' });
    const o1 = item('outlook', 'Refill packs', { status: 'active', last_updated_at: iso(1) });
    const o2 = item('outlook', 'Candidate trend', { status: 'candidate', last_updated_at: iso(1) });
    const k1 = item('competitor', 'Rival opens a new plant'); listRowOf('competitor', k1, { last_signal_at: iso(1) });
    const s1 = item('sustainability', 'Water reuse target', { source_published_date: iso(4) });
    saveQ('policy', p1, ['Which countries are tightening VOC limits for paints?', 'What do new VOC rules mean for decorative paint makers?']);
    saveQ('policy', p2, ['Which anti-dumping duties affect paint raw materials?']);
    saveQ('market', m1, ['Which brands are cutting prices in smaller cities?']);
    saveQ('outlook', o1, ['How fast are refill packs growing in home care?']);
    saveQ('outlook', o2, ['Should never show: candidate trend?']);
    saveQ('competitor', k1, ['Which competitors are adding plant capacity?']);
    saveQ('sustainability', s1, ['Which companies set water reuse targets this year?']);

    let lib = await starterQuestions(C1, 'library', { now: NOW });
    ok(lib.length === 7, 'every saved question of the shown items is listed', lib.map((q) => q.question));
    ok(lib.slice(0, 5).map((q) => q.area).join() === 'competitor,market,policy,outlook,sustainability', 'areas taken in turn', lib.map((q) => q.area));
    ok(!lib.some((q) => /candidate/i.test(q.question)), 'a candidate trend (not shown in the tab) gives no question');
    const q0 = lib.find((q) => q.area === 'policy');
    ok(q0 && q0.category === 'Policy & Risk Monitor' && q0.title === 'EU tightens VOC limits' && q0.item_id === p1.id && q0.description === null && q0.icon_name === 'policy',
      'reply shape: id, category, title, question, description, icon_name, area, item_id', q0);
    ok(new Set(lib.map((q) => q.id)).size === lib.length, 'every id is different');
    ok(calls.make.length === 0, 'nothing to make: no AI call');

    let home = await starterQuestions(C1, 'home', { now: NOW });
    ok(home.length === 4 && new Set(home.map((q) => q.area)).size === 4, 'home: 4 questions from 4 different areas', home.map((q) => q.area));
    const home2 = await starterQuestions(C1, 'home', { now: NOW + DAY });
    ok(home2[0].area !== home[0].area, 'home: another area first the next day', [home[0].area, home2[0].area]);

    console.log('\nKept, not read again');
    const T = NOW + DAY;   // the list was last read for the home call above
    const before = calls.list;
    await starterQuestions(C1, 'library', { now: T + 60 * 1000 });
    ok(calls.list === before, 'within STARTER_CACHE_MS the list is not read again', calls.list - before);
    await starterQuestions(C1, 'library', { now: T + cfg.STARTER_CACHE_MS + 1000 });
    ok(calls.list > before, 'after STARTER_CACHE_MS it is read again');

    console.log('\nChanged cards and missing questions');
    reset();
    const a = item('policy', 'New labelling rule', { module_id: '777a2b2e-8bb2-44ef-a4f2-1c0c1e03b960', impact_level: 'High', source_published_date: iso(1) });
    saveQ('policy', a, ['What do new labelling rules require from paint makers?']);
    a.summary = 'The card got new news and a new summary';   // stamp changed
    lib = await starterQuestions(C1, 'library', { now: NOW });
    ok(lib.length === 0, 'questions of a card that changed since are not shown', lib);
    ok(calls.make.length === 1 && calls.make[0] === `policy:${a.id}`, 'its new questions are made in the background', calls.make);
    await fillDone(C1);
    lib = await starterQuestions(C1, 'library', { now: NOW + 1000 });
    ok(lib.length === 1 && lib[0].question === 'What else is happening around New labelling rule?', 'the next open shows them (list read again after the fill)', lib);

    reset();
    for (let i = 0; i < 4; i++) item('policy', `Policy item number ${i} about rules`, { module_id: '777a2b2e-8bb2-44ef-a4f2-1c0c1e03b960', impact_level: 'High', source_published_date: iso(1 + i) });
    for (let i = 0; i < 4; i++) item('sustainability', `Sustainability item ${i} on water`, { source_published_date: iso(1 + i) });
    for (let i = 0; i < 4; i++) item('outlook', `Trend ${i} on packaging`, { status: 'active', last_updated_at: iso(1 + i) });
    await starterQuestions(C1, 'library', { now: NOW });
    await fillDone(C1);
    ok(calls.make.length === cfg.STARTER_NEW_PER_FILL, `at most STARTER_NEW_PER_FILL (${cfg.STARTER_NEW_PER_FILL}) AI calls per fill`, calls.make.length);
    const tabsMade = calls.make.map((c) => c.split(':')[0]);
    ok(tabsMade.slice(0, 3).join() === 'policy,outlook,sustainability', 'areas taken in turn for the AI calls', tabsMade);
    await fillDone(C1);
    const made = calls.make.length;
    await starterQuestions(C1, 'library', { now: NOW + 2000 });
    ok(calls.make.length === made, 'no new fill for the same client within STARTER_FILL_GAP_MS', calls.make.length - made);
    await fillDone(C1);
    await starterQuestions(C1, 'library', { now: NOW + cfg.STARTER_FILL_GAP_MS + 3000 });
    ok(calls.make.length > made, 'after STARTER_FILL_GAP_MS the rest are made', calls.make.length - made);
    await fillDone(C1);

    reset();
    makeFails = true;
    item('policy', 'Rule with AI down', { module_id: '777a2b2e-8bb2-44ef-a4f2-1c0c1e03b960', source_published_date: iso(1) });
    lib = await starterQuestions(C1, 'library', { now: NOW });
    await fillDone(C1);
    ok(Array.isArray(lib) && lib.length === 0, 'AI down: empty list, no error');

    console.log('\nOnly this client, every area on its own');
    reset();
    const mine = item('policy', 'Our client rule', { module_id: '777a2b2e-8bb2-44ef-a4f2-1c0c1e03b960', source_published_date: iso(1) });
    saveQ('policy', mine, ['Which rules changed for paint makers this month?']);
    const theirs = { id: uuid(), client_id: C2, title: 'Other client rule', summary: 'x', module_id: '777a2b2e-8bb2-44ef-a4f2-1c0c1e03b960', source_published_date: iso(1) };
    tables.policy_signals.push(theirs);
    saveQ('policy', theirs, ['Other client question?']);
    lib = await starterQuestions(C1, 'library', { now: NOW });
    ok(lib.length === 1 && lib[0].item_id === mine.id, "another client's cards never give questions", lib);
    const theirsList = await starterQuestions(C2, 'library', { now: NOW });
    ok(theirsList.length === 1 && theirsList[0].question === 'Other client question?', 'each client gets its own list');
    // a list row of client 1 whose card row belongs to another client (should never happen) is left out
    const odd = item('competitor', 'Odd card'); listRowOf('competitor', odd, { last_signal_at: iso(1) }); odd.client_id = C2;
    saveQ('competitor', odd, ['Odd question?']);
    resetStarterQuestions();
    lib = await starterQuestions(C1, 'library', { now: NOW });
    ok(!lib.some((q) => q.question === 'Odd question?'), "a card row of another client is left out even if the list row says ours");

    reset();
    const s2 = item('sustainability', 'Plastic waste rule', { source_published_date: iso(1) });
    saveQ('sustainability', s2, ['Which plastic waste rules affect packaging?']);
    item('policy', 'Hidden by error', { module_id: '777a2b2e-8bb2-44ef-a4f2-1c0c1e03b960', source_published_date: iso(1) });
    broken.add('policy_signals');
    lib = await starterQuestions(C1, 'library', { now: NOW });
    ok(lib.length === 1 && lib[0].area === 'sustainability', 'an area that cannot be read is left out, the others still show', lib);
    ok((await starterQuestions('', 'library', { now: NOW })).length === 0, 'no client: empty list');

    console.log('\nSame story twice');
    reset();
    const d1 = item('policy', 'VOC rule A', { module_id: '777a2b2e-8bb2-44ef-a4f2-1c0c1e03b960', impact_level: 'High', source_published_date: iso(1) });
    const d2 = item('sustainability', 'VOC rule B', { source_published_date: iso(1) });
    saveQ('policy', d1, ['Which countries are tightening VOC limits for paints?']);
    saveQ('sustainability', d2, ['Which countries are tightening VOC limits for paints?', 'Which plants cut water use this year?']);
    lib = await starterQuestions(C1, 'library', { now: NOW });
    ok(lib.length === 2 && lib.filter((q) => /VOC/.test(q.question)).length === 1, 'the same question from two cards is shown once', lib.map((q) => q.question));

    reset();
    for (let i = 0; i < 6; i++) {
      const r = item('policy', `Policy card ${i}`, { module_id: '777a2b2e-8bb2-44ef-a4f2-1c0c1e03b960', source_published_date: iso(1 + i) });
      const topics = [['tariffs on resins', 'pigment prices'], ['labelling rules', 'lead limits'], ['import duties', 'customs checks'],
        ['carbon taxes', 'energy costs'], ['waste rules', 'recycled packaging'], ['worker safety', 'factory audits']][i];
      saveQ('policy', r, [`What changed in ${topics[0]}?`, `Who is affected by ${topics[1]}?`]);
    }
    lib = await starterQuestions(C1, 'library', { now: NOW });
    ok(lib.length === cfg.STARTER_QUESTIONS_PER_AREA, `at most STARTER_QUESTIONS_PER_AREA (${cfg.STARTER_QUESTIONS_PER_AREA}) per area`, lib.length);

    console.log('\nThe chat route (switch on)');
    reset();
    const h = item('market', 'Price cuts'); listRowOf('market', h, { module_id: '55c5ee19-bfca-468b-81b3-b89ca4f303c8', created_at: iso(1) });
    saveQ('market', h, ['Which brands cut prices this quarter?']);
    const { suggestedQuestions, useHistoryStore } = require('../modules/dynamicRag/chatHistory');
    let oldTableRead = false;
    useHistoryStore({ async suggested() { oldTableRead = true; return [{ id: 'x', question: 'old' }]; } });
    const r = await suggestedQuestions({ clientId: C1, userId: uuid() }, 'library');
    ok(r.questions.length === 1 && r.questions[0].question === 'Which brands cut prices this quarter?' && !oldTableRead,
      'DR_SUGGESTIONS=on: the questions come from the data, the old table is not read', r);
    const rh = await suggestedQuestions({ clientId: C1, userId: uuid() }, 'nonsense');
    ok(Array.isArray(rh.questions), 'unknown surface = home, no error');
    let threw = false;
    try { await suggestedQuestions({ clientId: 'not-a-uuid', userId: uuid() }, 'home'); } catch (e) { threw = e.code === 'MISSING_FIELDS'; }
    ok(threw, 'a bad client still gets the same refusal as before');
    useHistoryStore(null);
  } finally {
    console.warn = warn;
  }
  console.log(`\nSuggestions: ${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
