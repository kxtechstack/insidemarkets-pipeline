/**
 * scripts/testSuggestions.js
 *
 * Tests for the DI chat's suggested questions (no database, no AI, no network).
 *   node scripts/testSuggestions.js
 */

'use strict';

require('dotenv').config({ quiet: true });   // the modules read the .env when loaded (nothing here uses the database)
process.env.DR_SUGGESTIONS = 'on';   // before the chat files are read
process.env.DR_CUSTOM_SOURCES = 'on';  // the document and SEC data checks are tested too
process.env.DR_SEC_SOURCES = 'on';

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

    await testNextQuestions();
  } finally {
    console.warn = warn;
  }
  console.log(`\nSuggestions: ${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}


// ═════════════════════════════════════════════════════════════════════════
// Suggested next questions under a reply (suggestQuestions.js)
// ═════════════════════════════════════════════════════════════════════════
async function testNextQuestions() {
  const { suggestionsFor, useSuggestStore, readSuggestions } = require('../modules/dynamicRag/suggestQuestions');
  const { nextQuestions, useHistoryStore } = require('../modules/dynamicRag/chatHistory');

  const CL = uuid(); const U = uuid(); const OTHER = uuid(); const CHAT = uuid();
  // words that are names (not common English) in this fake world
  const NAME_WORDS = new Set(['berger', 'paints', 'nippon', 'paint', 'kansai', 'nerolac', 'hindupur', 'pune', 'zenith', 'coatings', 'india', 'asian']);
  const isCommon = (w) => /^[a-z]+$/.test(w) && !NAME_WORDS.has(w);
  const client = {
    names: ['Asian Paints', 'Berger Paints', 'Nippon Paint', 'Kansai Nerolac'],
    companies: [{ name: 'Asian Paints', kind: 'own company' }, { name: 'Berger Paints', kind: 'competitor' }, { name: 'Nippon Paint', kind: 'competitor' }, { name: 'Kansai Nerolac', kind: 'competitor' }],
    industry: 'Paints',
  };
  let rows; let savedTo; let aiCalls; let aiReply; let aiThrows; let prompt;
  const NEWS = new Map(); const DOCS = new Map();
  const t0 = Date.parse('2026-12-14T09:00:00Z');
  const at = (k) => new Date(t0 + k * 1000).toISOString();
  function chatRows() {
    // newest first, as the table gives them
    return [
      { id: 'a2', request_id: 'r2', role: 'assistant', content: 'Here is what Berger Paints is doing.', created_at: at(4), status: 'answered',
        summary: 'Berger Paints opened a plant in Hindupur and plans a price hike in 2026 [1][2].',
        sections: [{ kind: 'points', title: 'Summary', points: [{ text: 'Berger Paints opened a new plant in Hindupur', sources: [1] }, { text: 'Berger Paints plans a 3 percent price hike in 2026', sources: [2] }] }],
        sources: [{ n: 1, title: 'Berger Paints inaugurates Hindupur plant' }, { n: 2, title: 'Berger Paints considers price hike' }],
        turn: { question: 'What is Berger Paints doing?', companies: ['Berger Paints'], places: ['India'] }, suggestions: null },
      { id: 'u2', request_id: 'r2', role: 'user', content: 'and Berger?', created_at: at(3) },
      { id: 'a1', request_id: 'r1', role: 'assistant', content: 'Which company, product, place or topic?', created_at: at(2), status: 'clarification', suggestions: null },
      { id: 'u1', request_id: 'r1', role: 'user', content: 'tell me something', created_at: at(1) },
    ];
  }
  const suggestStore = {
    async messages(conv, cl, us) { return conv === CHAT && cl === CL && us === U ? rows : []; },
    async saveSuggestions(id, cl, us, list) {
      const r = rows.find((x) => x.id === id && cl === CL && us === U);
      r.suggestions = list; savedTo.push(id);
    },
  };
  const starterList = [
    { question: 'Which paint firms raised prices in India recently?' },
    { question: 'tell me something' },   // the same as a question already asked
    { question: 'Which regulators reviewed the coatings merger?' },
    { question: 'Where are decorative coatings companies expanding capacity?' },
    { question: 'Which ESG ratings did paint companies receive this year?' },
  ];
  const deps = {
    getPrompt: async () => prompt,
    askAI: async () => { aiCalls++; if (aiThrows) throw new Error('AI down'); return aiReply; },
    isCommon,
    loadClient: async () => client,
    sameStory,
    starters: async () => starterList,
    newsFor: async (q) => ({ count: NEWS.has(q) ? NEWS.get(q) : 0, best: 0.7 }),
    docsFor: async (q) => (DOCS.has(q) ? DOCS.get(q) : null),
    secFor: async (q, names) => /revenue/i.test(q) && names.includes('Nippon Paint'),
  };
  function fresh() {
    rows = chatRows(); savedTo = []; aiCalls = 0; aiThrows = false; prompt = 'PROMPT';
    useSuggestStore(suggestStore);
  }
  const who = { clientId: CL, userId: U };
  const qs = (r) => r.questions.map((x) => `${x.kind}:${x.question}`);

  const GOOD1 = 'Where is Berger Paints building new plants?';
  const GOOD2 = 'How did Nippon Paint respond to the price hike?';
  const ASKED = 'What is Berger Paints doing?';
  const UNKNOWN_NAME = 'What is Zenith Coatings doing in Pune?';
  const NEW_NUMBER = 'Which rules affect paint makers in 2031?';
  const NO_DATA = 'What did Berger Paints say about the price hike?';
  const DOC_ONLY = 'What does the annual report say about the new plant?';
  const SEC_ONLY = 'What was the revenue of Nippon Paint in 2026?';
  NEWS.set(GOOD1, 5); NEWS.set(GOOD2, 3); NEWS.set(NO_DATA, 1); NEWS.set(ASKED, 9); NEWS.set(UNKNOWN_NAME, 9); NEWS.set(NEW_NUMBER, 9);
  DOCS.set(DOC_ONLY, 0.7);

  console.log('\nThe same question (repeat check)');
  const { sameQuestion } = require('../modules/dynamicRag/suggestQuestions');
  ok(sameQuestion('Which paint firms raised prices in India recently?', 'Which paint companies raised prices in India recently?'), 'one word changed: the same question');
  ok(!sameQuestion('What is Berger Paints doing?', 'Where is Berger Paints building new plants?'), 'the same company, another question: not the same');
  ok(!sameQuestion('What are the rules for packaging in India?', 'What are the rules for packaging in Kenya?'), 'another place: not the same');

  console.log('\nNext questions after an answer');
  fresh();
  aiReply = JSON.stringify({ questions: [ASKED, GOOD1, UNKNOWN_NAME, GOOD2, NEW_NUMBER, NO_DATA, GOOD1, 'Tell me'] });
  let r = await suggestionsFor(who, CHAT, 'r2', deps);
  ok(qs(r).join(' | ') === `answer:${GOOD1} | answer:${GOOD2}`, 'only questions that pass every check are kept, in the AI order', { q: qs(r), checked: r.checked });
  const why = (q) => (r.checked.find((c) => c.q === q) || {}).why || '';
  ok(/already asked/.test(why(ASKED)), 'a question already asked in this chat is refused', why(ASKED));
  ok(/not typed/.test(why(UNKNOWN_NAME)), 'a name not in this chat, the answer or the client list is refused', why(UNKNOWN_NAME));
  ok(/2031/.test(why(NEW_NUMBER)), 'a number not in the chat or the answer is refused', why(NEW_NUMBER));
  ok(/only 1 close news/.test(why(NO_DATA)), 'a question the data cannot answer is refused', why(NO_DATA));
  ok(r.checked.filter((c) => c.q === GOOD1).length === 2 && r.checked.some((c) => c.q === GOOD1 && /same as another/.test(c.why)), 'the same suggestion twice is kept once');
  ok(/not a full question/.test(why('Tell me')), 'not a full question is refused');
  ok(savedTo.join() === 'a2' && rows[0].suggestions.length === 2, 'saved with the reply');
  ok(aiCalls === 1, 'one AI call');
  r = await suggestionsFor(who, CHAT, 'r2', deps);
  ok(r.from === 'saved' && aiCalls === 1 && r.questions.length === 2, 'asked again: the saved ones, no AI call');

  console.log('\nDocuments and SEC numbers count as data (when their switches are on)');
  fresh();
  aiReply = JSON.stringify({ questions: [DOC_ONLY, SEC_ONLY, NO_DATA] });
  r = await suggestionsFor(who, CHAT, 'r2', deps);
  ok(qs(r).join(' | ') === `answer:${DOC_ONLY} | answer:${SEC_ONLY}`, 'a close document piece, or SEC numbers for a company named, is enough', { q: qs(r), checked: r.checked });

  console.log('\nFewer than 2 from the answer: starter questions fill up');
  fresh();
  aiReply = JSON.stringify({ questions: [GOOD1, NO_DATA] });
  r = await suggestionsFor(who, CHAT, 'r2', deps);
  ok(qs(r).join(' | ') === `answer:${GOOD1} | starter:Which paint firms raised prices in India recently? | starter:Which regulators reviewed the coatings merger?`,
    '1 from the answer + 2 starter questions (one already asked is skipped)', qs(r));

  fresh();
  aiThrows = true;
  r = await suggestionsFor(who, CHAT, 'r2', deps);
  ok(r.questions.length === 3 && r.questions.every((x) => x.kind === 'starter') && savedTo.length === 0, 'AI down: starter questions, nothing saved (tried again next time)', { q: qs(r), saved: savedTo });
  aiThrows = false;
  aiReply = JSON.stringify({ questions: [GOOD1, GOOD2] });
  r = await suggestionsFor(who, CHAT, 'r2', deps);
  ok(qs(r).join(' | ') === `answer:${GOOD1} | answer:${GOOD2}` && savedTo.join() === 'a2', 'the next time the AI is up: from the answer, saved');

  fresh();
  prompt = null;
  r = await suggestionsFor(who, CHAT, 'r2', deps);
  ok(r.questions.every((x) => x.kind === 'starter') && aiCalls === 0 && savedTo.length === 0 && /prompt/.test(r.why), 'prompt missing: no AI call, starter questions, nothing saved', r.why);

  fresh();
  aiReply = 'Sure! Here you go: "Where is Berger Paints building new plants?" and "How did Nippon Paint respond to the price hike?"';
  ok(readSuggestions(aiReply).length === 2, 'a reply that is not JSON: the quoted questions are read');

  console.log('\nAfter a question asked back, a greeting or a refusal');
  fresh();
  r = await suggestionsFor(who, CHAT, 'r1', deps);
  ok(qs(r).join(' | ') === 'starter:Which paint firms raised prices in India recently? | starter:Which regulators reviewed the coatings merger? | starter:Where are decorative coatings companies expanding capacity?',
    '3 starter questions, not one already asked', qs(r));
  ok(aiCalls === 0 && savedTo.join() === 'a1', 'no AI call; saved with that reply');

  fresh();
  rows[0].turn = { ...rows[0].turn, about_answer: true };
  r = await suggestionsFor(who, CHAT, 'r2', deps);
  ok(r.questions.every((x) => x.kind === 'starter') && aiCalls === 0, 'a reply about the answer ("make it shorter"): starter questions');

  fresh();
  rows[0].status = 'nothing_found';
  r = await suggestionsFor(who, CHAT, 'r2', deps);
  ok(r.questions.every((x) => x.kind === 'starter') && aiCalls === 0, 'nothing found: starter questions');

  console.log('\nOnly my own chat');
  fresh();
  r = await suggestionsFor({ clientId: CL, userId: OTHER }, CHAT, 'r2', deps);
  ok(r.questions.length === 0 && aiCalls === 0 && savedTo.length === 0, "another user's chat: nothing read, nothing made");
  r = await suggestionsFor(who, CHAT, 'no-such-request', deps);
  ok(r.questions.length === 0 && aiCalls === 0, 'a reply not in this chat: nothing');
  r = await suggestionsFor(who, 'not-a-chat', 'r2', deps);
  ok(r.questions.length === 0, 'a bad chat id: nothing');

  useHistoryStore({ async conversation(id) { return id === CHAT ? { id: CHAT, client_id: CL, user_id: U, deleted_at: null } : null; } });
  let code = null;
  try { await nextQuestions({ clientId: CL, userId: OTHER }, CHAT, 'r2'); } catch (e) { code = e.code; }
  ok(code === 'CONVERSATION_NOT_FOUND', 'the route: another person\'s chat = "This chat could not be found."', code);
  code = null;
  try { await nextQuestions({ clientId: CL, userId: U }, 'not-a-uuid', 'r2'); } catch (e) { code = e.code; }
  ok(code === 'CONVERSATION_NOT_FOUND', 'the route: a bad chat id = the same refusal', code);
  useHistoryStore(null);
  useSuggestStore(null);
}

main().catch((e) => { console.error(e); process.exit(1); });
