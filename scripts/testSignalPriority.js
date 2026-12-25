/**
 * 25 Dec (Sneha: "if it is mostly about funding, our tab has to be given
 * priority first, but check the others too, we cannot ignore them"): the
 * client's own switched-on signals (name + definition + sub-tab) are matched
 * to the question by meaning; the news of the signals clearly closest go
 * first, a few of their newest news are added, every other news stays. A
 * broad question changes nothing. An "industry" the AI wrote that is one of
 * the client's signals ("private equity") is not checked as an industry.
 *
 * Fake data and fake meaning numbers (word counts), no AI, no server.
 * Run: node scripts/testSignalPriority.js
 */
require('dotenv').config();
// thresholds for the fake word-count meaning numbers (the real ones are set in chatConfig / .env)
process.env.DR_SIGNAL_PRIORITY = 'on';
process.env.DR_SIGNAL_MIN_SIM = '0.3';
process.env.DR_SIGNAL_GAP = '0.2';
process.env.DR_SIGNAL_MARGIN = '0.05';
process.env.DR_SIGNAL_KIND_SIM = '0.4';
const cfg = require('../modules/dynamicRag/chatConfig');
const runner = require('../modules/dynamicRag/runWorkflow');
const { MODULE_IDS } = require('../modules/dynamicRag/chatConfig');

let pass = 0; let fail = 0;
async function check(name, fn) {
  try {
    const r = await fn();
    if (r === true) { pass += 1; console.log(`  ok   ${name}`); } else { fail += 1; console.log(`  FAIL ${name}\n       ${JSON.stringify(r).slice(0, 800)}`); }
  } catch (e) { fail += 1; console.log(`  FAIL ${name}\n       threw: ${e.stack}`); }
}

// fake meaning numbers: counts of word stems in 128 buckets
const STOP = new Set(['the', 'a', 'an', 'of', 'and', 'or', 'to', 'in', 'on', 'for', 'is', 'are', 'any', 'me', 'my', 'what', 'latest', 'news', 'this', 'when', 'with']);
const stem = (w) => w.replace(/(ings|ing|es|s|ed)$/, '');
function fakeEmbed(text) {
  const v = new Array(128).fill(0);
  for (const w of String(text).toLowerCase().replace(/[^a-z ]+/g, ' ').split(' ').filter((x) => x && !STOP.has(x))) {
    let h = 0; for (const ch of stem(w)) h = (h * 31 + ch.charCodeAt(0)) % 128;
    v[h] += 1;
  }
  return v;
}

const C1 = 'client-1';
const SIG = {
  funding: { id: 'sig-funding', name: 'Funding rounds announced', definition: 'Choose this when a NAMED company closes an equity funding round', submodule_id: 'sub-fund', submodule: 'Funding & Investment Activity' },
  pe: { id: 'sig-pe', name: 'Private equity investments', definition: 'Choose this when a NAMED private equity firm invests', submodule_id: 'sub-fund', submodule: 'Funding & Investment Activity' },
  inflation: { id: 'sig-infl', name: 'Inflation updates', definition: 'Choose this when an official inflation figure CPI WPI is published', submodule_id: 'sub-macro', submodule: 'Macro & Economic Signals' },
  launch: { id: 'sig-launch', name: 'New product launches', definition: 'The competitor launches a new product line', submodule_id: 'sub-prod', submodule: 'Product & Feature Launches' },
  price: { id: 'sig-price', name: 'Price increases or cuts', definition: 'The regular list price goes up or down', submodule_id: 'sub-price', submodule: 'Pricing & Promotions' },
  tax: { id: 'sig-tax', name: 'GST rate and rule changes', definition: '', submodule_id: 'sub-tax', submodule: 'Tax & Financial Policy' },
  lead: { id: 'sig-lead', name: 'Lead paint rules', definition: 'Rules limiting lead in paint', submodule_id: 'sub-chem', submodule: 'Chemical Safety' },
  awards: { id: 'sig-award', name: 'Awards & certifications', definition: 'The competitor receives an award', submodule_id: 'sub-rep', submodule: 'Customer Wins & Reputation' },
};

function store(opts = {}, C1 = 'client-1') {
  const { withSignals = true } = opts;
  const rows = { policy_signals: [], market_dynamics_signals: [], trend_signals: [], sustainability_signals: [], competitor_changes: [] };
  const pieces = [];
  // 30 competitor news on other things, close by meaning
  for (let i = 1; i <= 30; i += 1) {
    const day = String(i).padStart(2, '0');
    rows.competitor_changes.push({ id: `x${i}`, client_id: C1, article_id: `d${i}`, signal_title: `Berger board meeting number ${i}`, chat_text: 'Board news.', organization: 'Berger', status: 'verified', event_date: `2026-11-${day}`, country: 'India', signal_id: SIG.awards.id, submodule_id: SIG.awards.submodule_id });
    pieces.push({ id: `x${i}-0`, score: 0.8 - i / 100, payload: { client_id: C1, module_id: MODULE_IDS.competitor, change_id: `x${i}` } });
  }
  // the funding news: newest, NOT found by the search at all
  rows.competitor_changes.push({ id: 'fund1', client_id: C1, article_id: 'df1', signal_title: 'Rival closes Series B round', chat_text: 'Funding news.', organization: 'Rival', status: 'verified', event_date: '2026-12-20', country: 'India', signal_id: SIG.funding.id, submodule_id: SIG.funding.submodule_id });
  // a court ruling (Policy category as the tab shows it), NOT found by the search
  rows.policy_signals.push({ id: 'p2', client_id: C1, article_id: 'pa2', signal_title: 'High court rules on paint dealer pact', chat_text: 'Court news.', source_published_date: '2026-12-21', country: 'India', category: 'Court Rulings & Litigation' });
  // a policy news (tab keeps only the sub-tab), found by the search
  rows.policy_signals.push({ id: 'p1', client_id: C1, article_id: 'pa1', signal_title: 'GST council changes paint rate', chat_text: 'Tax news.', source_published_date: '2026-12-10', country: 'India', submodule_id: SIG.tax.submodule_id });
  pieces.push({ id: 'pa1-0', score: 0.5, payload: { client_id: C1, module_id: MODULE_IDS.policy, article_id: 'pa1' } });
  // 26 Dec: 10 more funding news found by the search (only when a test asks for it)
  if (opts.manyFunding) {
    for (let i = 1; i <= 10; i += 1) {
      rows.competitor_changes.push({ id: `fm${i}`, client_id: C1, article_id: `dfm${i}`, signal_title: `Startup ${i} closes seed round`, chat_text: 'Funding news.', organization: `Startup ${i}`, status: 'verified', event_date: `2026-12-0${(i % 9) + 1}`, country: 'India', signal_id: SIG.funding.id, submodule_id: SIG.funding.submodule_id });
      pieces.push({ id: `fm${i}-0`, score: 0.3, payload: { client_id: C1, module_id: MODULE_IDS.competitor, change_id: `fm${i}` } });
    }
  }
  // 26 Dec: a policy news very close to the question (only when a test asks for it)
  if (opts.closePolicy) {
    rows.policy_signals.push({ id: 'p9', client_id: C1, article_id: 'pa9', signal_title: 'Ministry names new chief finance officer rule', chat_text: 'Close news.', source_published_date: '2026-12-12', country: 'India', submodule_id: SIG.tax.submodule_id });
    pieces.push({ id: 'pa9-0', score: 0.75, payload: { client_id: C1, module_id: MODULE_IDS.policy, article_id: 'pa9' } });
  }
  const dateCol = { competitor_changes: 'event_date', policy_signals: 'source_published_date', market_dynamics_signals: 'published_date', trend_signals: 'source_published_date', sustainability_signals: 'source_published_date' };
  const st = {
    clientId: C1,
    embed: async (t) => fakeEmbed(t),
    async readTagged() { return []; },
    async searchPieces({ moduleIds, limit, offset = 0, only = null }) {
      const inOnly = (p) => !only || (only.pointIds || []).includes(p.payload.change_id) || (only.articleIds || []).includes(p.payload.article_id);
      return { pieces: pieces.filter((p) => moduleIds.includes(p.payload.module_id) && inOnly(p)).sort((a, b) => b.score - a.score).slice(offset, offset + limit), dates_in_search: false };
    },
    async readRows(table, col, ids) { return rows[table].filter((r) => ids.includes(r[col])); },
    async readRecent(table, { limit, offset = 0 }) { return rows[table].slice(offset, offset + limit); },
    async readActiveTrends() { return new Map(); },
    async readCards(ids) { return new Map(ids.map((i) => [i, 'card'])); },
    async readCategories(table, column) { return [...new Set(rows[table].map((r) => r[column]).filter(Boolean))]; },
    async readKeysIn(table, { keyCol, column, values, limit }) {
      return rows[table].filter((r) => values.includes(r[column])).sort((a, b) => String(b[dateCol[table]]).localeCompare(String(a[dateCol[table]]))).slice(0, limit).map((r) => r[keyCol]);
    },
  };
  if (withSignals) st.readClientSignals = async () => (opts.signals || Object.values(SIG)).map((g) => (opts.tabText ? { ...g, module_id: ['sub-tax', 'sub-chem'].includes(g.submodule_id) ? MODULE_IDS.policy : MODULE_IDS.competitor } : g));
  return st;
}
let clientNo = 0;
const ask = async (question, opts = {}) => {
  clientNo += 1;   // a new client id each time: the signal cache starts empty
  const id = `${C1}-${clientNo}`;
  const st = store(opts, id);
  runner.useStore(st);
  const tasks = [{ task_id: 'T1', capability: 'retrieve_data', inputs: { query: question, modules: ['competitor', 'policy'] }, depends_on: [] }];
  const u = { question_typed: question, question_text: question, companies: [], industries: opts.industries || [], client: { company_name: 'Asian Paints', industry: 'Paints & Coatings', competitors: ['Berger'] } };
  const out = await runner.runWorkflow({ status: 'approved', batches: [['T1']] }, { tasks }, u, { client_id: id }, { aiBudget: 10 });
  const o = out.results.T1.output || {};
  return { titles: (o.items || []).map((it) => it.title), note: o.note || '', u };
};

const askWithTab = async (question, aboutTab, opts = {}) => {
  clientNo += 1;
  const id = `${C1}-${clientNo}`;
  runner.useStore(store({ tabText: true, ...opts }, id));
  const tasks = [{ task_id: 'T1', capability: 'retrieve_data', inputs: { query: question, modules: ['competitor', 'policy'] }, depends_on: [] }];
  const u = { question_typed: question, question_text: question, companies: [], industries: [], about_tab: aboutTab, client: { company_name: 'Asian Paints', industry: 'Paints & Coatings', competitors: ['Berger'] } };
  const out = await runner.runWorkflow({ status: 'approved', batches: [['T1']] }, { tasks }, u, { client_id: id }, { aiBudget: 10 });
  const o = out.results.T1.output || {};
  return { titles: (o.items || []).map((it) => it.title), note: o.note || '', tabs: runner.tabDescriptions(id).map((t) => t.name) };
};

(async () => {
  await check('26 Dec (dashboard CFO question): a whole tab named by the question step (here the wrong one, with 30 news) puts only its best 8 first; a very close news of ANOTHER tab is still kept, right after them', async () => {
    const first = await askWithTab('anything new today', 'Policy and Risk', { closePolicy: true });
    const ci = first.tabs.find((t) => /competiti/i.test(t)) || '';
    const r = await askWithTab('anything new today', ci, { closePolicy: true });
    const at = r.titles.indexOf('Ministry names new chief finance officer rule');
    const berger = r.titles.slice(0, 8).every((t) => /^Berger board meeting/.test(t));
    const noteOk = r.note.includes(`put first (the tab ${ci}, the best 8 of `);
    return (ci && at === 8 && berger && noteOk) || { ci, tabs: first.tabs, at, first9: r.titles.slice(0, 9), note: r.note };
  });
  await check('must not change: a whole tab with 8 news or fewer puts them all first, as before (Policy here), no "best 8" in the note', async () => {
    const r = await askWithTab('anything new today', 'Policy and Risk', { closePolicy: true });
    const policyFirst = r.titles.slice(0, 3).filter((t) => /High court rules|GST council|Ministry names/.test(t)).length;
    return (policyFirst === 3 && r.note.includes('put first (the tab Policy and Risk)') && !/best 8/.test(r.note)) || { top: r.titles.slice(0, 4), note: r.note };
  });
  await check('must not change: a SIGNAL picked still puts ALL its news first (no cap), even with the close news of another tab', async () => {
    const f = await ask('latest funding news', { tabText: true, closePolicy: true, manyFunding: true });
    const funding = f.titles.filter((t) => /closes (seed|Series B) round/.test(t)).length;
    const firstFunding = f.titles.slice(0, funding).every((t) => /closes (seed|Series B) round/.test(t));
    return (funding >= 9 && firstFunding && f.note.includes('put first (Funding rounds announced)') && !/best 8/.test(f.note)) || { funding, top: f.titles.slice(0, 12), note: f.note };
  });
  await check('25 Dec: "latest funding news" -> the Funding signal is picked: its newest news (not found by the search) is added and comes FIRST; the other news stay', async () => {
    const r = await ask('latest funding news');
    return (/Series B/.test(r.titles[0] || '') && r.titles.some((t) => /board meeting/.test(t)) && /put first \(Funding rounds announced/.test(r.note)) || r;
  });
  await check('25 Dec: a tab that keeps only the sub-tab (Policy): "GST rate changes" -> the GST news found by the search comes first, the others stay', async () => {
    const r = await ask('GST rate changes for paint');
    return (/GST council/.test(r.titles[0] || '') && r.titles.length > 1 && /put first \(GST rate and rule changes/.test(r.note)) || r;
  });
  await check('25 Dec: "latest court rulings" -> the Policy category "Court Rulings & Litigation" (as the tab shows it) is picked: its news (not found by the search) comes first, the others stay', async () => {
    const r = await ask('latest court rulings');
    return (/High court rules/.test(r.titles[0] || '') && r.titles.length > 1 && /put first \(Court Rulings & Litigation/.test(r.note)) || r;
  });
  await check('must not change: a broad question ("what should I focus on today") picks no signal -> same order as before, no note', async () => {
    const r = await ask('what should I focus on today');
    const before = await ask('what should I focus on today', { withSignals: false });
    return (!/put first/.test(r.note) && JSON.stringify(r.titles) === JSON.stringify(before.titles)) || { r, before };
  });
  await check('must not change: a question about as close to EVERY signal (no signal stands out) picks none', async () => {
    const flat = ['Paint rules', 'Paint prices', 'Paint launches', 'Paint funding', 'Paint awards'].map((n, i) => ({ id: `f${i}`, name: n, definition: 'paint coatings', submodule_id: `fs${i}`, submodule: 'Paint' }));
    const list = flat.map((g) => ({ ...g, vec: fakeEmbed(runner.signalText(g)) }));
    const p = runner.pickSignals(fakeEmbed('paint coatings'), list);
    const q = runner.pickSignals(fakeEmbed('paint funding'), list);
    return (p.picked.length === 0 && q.picked.length >= 1 && q.picked[0].name === 'Paint funding') || { p: p.picked.map((g) => g.name), q: q.picked.map((g) => g.name), best: p.best, middle: p.middle };
  });
  await check('25 Dec: 3 or more about equally close ("latest policy updates": 0.54 / 0.53 / 0.52) -> none (broad); 2 close ones are still picked', async () => {
    const at = (c) => [c, Math.sqrt(1 - c * c), 0];
    const zero = (i) => ({ id: `z${i}`, name: `Other ${i}`, vec: [0, 0, 1] });
    const three = [{ id: 'a', name: 'Import and export policy updates', vec: at(0.54) }, { id: 'b', name: 'Government policy announcements', vec: at(0.53) }, { id: 'c', name: 'New Law & Legislation', vec: at(0.52) }, ...[1, 2, 3, 4, 5].map(zero)];
    const two = [{ id: 'a', name: 'New product launches', vec: at(0.69) }, { id: 'b', name: 'Feature releases', vec: at(0.66) }, ...[1, 2, 3, 4, 5].map(zero)];
    const p = runner.pickSignals([1, 0, 0], three);
    const q = runner.pickSignals([1, 0, 0], two);
    return (p.picked.length === 0 && q.picked.length === 2) || { p: p.picked.map((g) => g.name), q: q.picked.map((g) => g.name) };
  });
  await check('25 Dec: the question names the tab itself ("latest policies"): a category of that tab only when very close (0.60 -> whole tab; 0.73 -> picked); another tab named -> picked as before', async () => {
    const at = (c) => [c, Math.sqrt(1 - c * c), 0];
    const zero = (i) => ({ id: `z${i}`, name: `Other ${i}`, vec: [0, 0, 1] });
    const mk = (c) => [{ id: 'cat:policy:new law', name: 'New Law & Legislation', module: 'policy', category: 'New Law & Legislation', vec: at(c) }, ...[1, 2, 3, 4, 5].map(zero)];
    const a = runner.pickSignals([1, 0, 0], mk(0.6), ['policy']);
    const b = runner.pickSignals([1, 0, 0], mk(0.73), ['policy']);
    const c = runner.pickSignals([1, 0, 0], mk(0.6), ['competitor']);
    const d = runner.pickSignals([1, 0, 0], mk(0.6));
    return (a.picked.length === 0 && b.picked.length === 1 && c.picked.length === 1 && d.picked.length === 1) || { a: a.picked.length, b: b.picked.length, c: c.picked.length, d: d.picked.length };
  });
  await check('25 Dec (sig1): signals still loading when the search runs -> nothing put first, same order as before, and the note says the list was not ready', async () => {
    clientNo += 1;
    const id = `${C1}-${clientNo}`;
    const st = store({}, id);
    const plainRead = st.readClientSignals;
    st.readClientSignals = () => new Promise((ok) => setTimeout(() => ok(plainRead()), cfg.SIGNAL_WAIT_MS + 1500));
    runner.useStore(st);
    const tasks = [{ task_id: 'T1', capability: 'retrieve_data', inputs: { query: 'latest funding news', modules: ['competitor', 'policy'] }, depends_on: [] }];
    const u = { question_typed: 'latest funding news', question_text: 'latest funding news', companies: [], industries: [], client: { company_name: 'Asian Paints', industry: 'Paints & Coatings', competitors: ['Berger'] } };
    const out = await runner.runWorkflow({ status: 'approved', batches: [['T1']] }, { tasks }, u, { client_id: id }, { aiBudget: 10 });
    const o = out.results.T1.output || {};
    const titles = (o.items || []).map((it) => it.title);
    return (!titles.some((t) => /Series B/.test(t)) && titles.length > 0 && /signal list was not ready yet/.test(o.note || '')) || { titles, note: o.note };
  });
  await check('25 Dec (sig1): warmAllSignals loads every client with signals when the server starts; a later question finds the list ready', async () => {
    clientNo += 1;
    const id = `${C1}-${clientNo}`;
    const st = store({}, id);
    st.readSignalClients = async () => [id];
    runner.useStore(st);
    const n = await runner.warmAllSignals();
    const e = runner.signalCache.get(id);
    return (n === 1 && e && Array.isArray(e.list) && e.list.length > 0) || { n, has: Boolean(e) };
  });
  await check('25 Dec (sig1): an old list (past the 6 hours) is used at once while a new one is read behind it; then the new one is used', async () => {
    clientNo += 1;
    const id = `${C1}-${clientNo}`;
    const st = store({}, id);
    runner.useStore(st);
    await runner.warmSignals(id);
    const first = await runner.signalCache.get(id).promise;
    runner.signalCache.get(id).at = 0;   // make it old
    let calls = 0;
    const plainRead = st.readClientSignals;
    st.readClientSignals = () => { calls += 1; return new Promise((ok) => setTimeout(() => ok(plainRead().then((l) => l.slice(0, 2))), 300)); };
    const t0 = Date.now();
    const u = { question_typed: 'latest funding news', question_text: 'latest funding news', industries: [] };
    const r = await runner.signalsAsked({ understood: u, clientId: id });
    const quick = Date.now() - t0 < 250;
    await new Promise((ok) => setTimeout(ok, 800));
    const e = runner.signalCache.get(id);
    return (quick && r && !r.notReady && calls === 1 && e.at > 0 && e.list.length < first.length) || { quick, calls, r: r && r.picked && r.picked.length, at: e.at, len: e.list && e.list.length, first: first.length };
  });
  await check('25 Dec: no signal or category stands out, but one TAB is clearly closest by its name and sub-tabs -> that tab goes first, its newest news added, the others stay', async () => {
    const at = (c) => [c, Math.sqrt(1 - c * c), 0];
    const zero = [0, 0, 1];
    const list = [{ id: 's1', name: 'Awards', vec: zero }, { id: 's2', name: 'Other', vec: zero }, { id: 's3', name: 'More', vec: zero },
      { id: 'tab:opportunities', name: 'Find Opportunities', module: 'opportunities', tab: true, vec: at(0.55) },
      { id: 'tab:policy', name: 'Policy and Risk', module: 'policy', tab: true, vec: at(0.3) },
      { id: 'tab:competitor', name: 'Competitive Intelligence', module: 'competitor', tab: true, vec: at(0.2) }];
    const p = runner.pickSignals([1, 0, 0], list);
    const t = runner.pickTab([1, 0, 0], list);
    const close = runner.pickTab([1, 0, 0], list.map((g) => (g.id === 'tab:policy' ? { ...g, vec: at(0.5) } : g)));
    const low = runner.pickTab([1, 0, 0], list.map((g) => (g.id === 'tab:opportunities' ? { ...g, vec: at(0.35) } : g)));
    return (p.picked.length === 0 && t.tab && t.tab.module === 'opportunities' && !close.tab && !low.tab) || { p: p.picked.length, t: t.tab && t.tab.module, close: close.tab, low: low.tab };
  });
  await check('25 Dec: through the whole search, a tab picked by meaning puts its news first and adds its newest news (Policy here); a signal picked still wins over a tab', async () => {
    const r = await ask('risk tax safety', { tabText: true });
    const f = await ask('latest funding news', { tabText: true });
    return (/High court rules|GST council/.test(r.titles[0] || '') && /put first \(the tab Policy and Risk/.test(r.note) && /put first \(Funding rounds announced/.test(f.note)) || { r: r.titles.slice(0, 3), rn: r.note, fn: f.note };
  });
  await check('25 Dec: the question step (AI) names the tab ("for leads" -> Find Opportunities): only a tab listed is kept; the tab list goes under the question; none listed -> nothing added', async () => {
    const uq = require('../modules/dynamicRag/understandQuery');
    const tabs = [{ module: 'opportunities', name: 'Find Opportunities', text: 'Find Opportunities: Contracts & Business Wins' }, { module: 'policy', name: 'Policy and Risk', text: 'Policy and Risk: Court Rulings & Litigation' }];
    const a = uq.aboutTabOf('Find Opportunities', tabs);
    const b = uq.aboutTabOf('find opportunities', tabs);
    const c = uq.aboutTabOf('Sales', tabs);
    const d = uq.aboutTabOf('', tabs);
    const blk = uq.tabsBlock(tabs);
    return (a === 'Find Opportunities' && b === 'Find Opportunities' && c === '' && d === '' && /Tabs:\n- Find Opportunities: Contracts/.test(blk) && uq.tabsBlock([]) === '') || { a, b, c, d, blk };
  });
  await check('25 Dec: the tab the question step named goes first (Policy here), its newest news added; a signal picked still wins; a tab named by its words still wins; tabDescriptions lists the loaded tabs', async () => {
    clientNo += 1;
    const id = `${C1}-${clientNo}`;
    const st = store({ tabText: true }, id);
    runner.useStore(st);
    const tasks = [{ task_id: 'T1', capability: 'retrieve_data', inputs: { query: 'anything new today', modules: ['competitor', 'policy'] }, depends_on: [] }];
    const u = { question_typed: 'anything new today', question_text: 'anything new today', companies: [], industries: [], about_tab: 'Policy and Risk', client: { company_name: 'Asian Paints', industry: 'Paints & Coatings', competitors: ['Berger'] } };
    const out = await runner.runWorkflow({ status: 'approved', batches: [['T1']] }, { tasks }, u, { client_id: id }, { aiBudget: 10 });
    const o = out.results.T1.output || {};
    const titles = (o.items || []).map((it) => it.title);
    const tabsListed = runner.tabDescriptions(id).map((t) => t.name);
    const u2 = { question_typed: 'latest funding news', question_text: 'latest funding news', industries: [], about_tab: 'Policy and Risk' };
    const r2 = await runner.signalsAsked({ understood: u2, clientId: id });
    const u3 = { question_typed: 'latest competitor moves', question_text: 'latest competitor moves', industries: [], about_tab: 'Policy and Risk' };
    const r3 = await runner.signalsAsked({ understood: u3, clientId: id });
    return (/High court rules|GST council/.test(titles[0] || '') && /the tab Policy and Risk/.test(o.note || '') && tabsListed.includes('Policy and Risk')
      && r2.picked.length && !r2.tab && !r3.tab) || { titles: titles.slice(0, 3), note: o.note, tabsListed, r2: r2.tab && r2.tab.name, r3: r3.tab && r3.tab.name };
  });
  await check('25 Dec (tab1): a question the AI put under a tab is not asked back ("give me some prospects"); with no tab, the old check stands ("A" asked back); a question naming companies ignores the AI tab', async () => {
    const uq = require('../modules/dynamicRag/understandQuery');
    const empty = { companies: [], places: [], industries: [], products: [], topics: [], about_own_business: false, dashboard_request: false };
    const a = uq.asksBack({ ...empty, about_tab: 'Find Opportunities' }, 'give me some prospects', { preprocessed_query: 'give me some prospects' });
    const b = uq.asksBack({ ...empty, about_tab: '' }, 'give me some prospects', { preprocessed_query: 'give me some prospects' });
    clientNo += 1;
    const id = `${C1}-${clientNo}`;
    runner.useStore(store({ tabText: true }, id));
    const r = await runner.signalsAsked({ understood: { question_typed: 'anything new today', question_text: 'anything new today', industries: [], companies: ['Berger'], about_tab: 'Policy and Risk' }, clientId: id });
    return (a === false && b === true && !r.tab) || { a, b, tab: r.tab && r.tab.name };
  });
  await check('25 Dec (tab2): the validate step lists the client tabs under the question too; with no list its message is exactly as before', async () => {
    const vq = require('../modules/dynamicRag/validateQuery');
    const cleaned = { preprocessed_query: 'give me some prospects', companies_named: [], places_named: [] };
    const tabs = [{ module: 'opportunities', name: 'Find Opportunities', text: 'Find Opportunities: Contracts & Business Wins' }];
    const a = vq.userMessage(cleaned, tabs);
    const b = vq.userMessage(cleaned);
    return (/Tabs:\n- Find Opportunities: Contracts/.test(a) && b === 'Question to label:\n"""\ngive me some prospects\n"""') || { a, b };
  });
  await check('must not change: a client with no signals set up (or the read fails) -> exactly as before', async () => {
    const a = await ask('latest funding news', { withSignals: false });
    return (!a.titles.some((t) => /Series B/.test(t)) && !/put first/.test(a.note)) || a;
  });
  await check('25 Dec: "private equity" written as an industry is one of the signals -> marked a kind of news, not checked as an industry (its news need not say "private equity")', async () => {
    runner.useStore(store());
    const u = { question_typed: 'any private equity deals recently?', question_text: 'any private equity deals recently?', industries: ['private equity'], client: { company_name: 'Asian Paints', industry: 'Paints & Coatings' } };
    await runner.signalsAsked({ understood: u, clientId: `${C1}-pe` });
    const items = [{ module: 'market', title: 'Carlyle completes carve-out of BASF coatings unit', text: 'The buyout firm closed the deal.' }];
    const r = runner.itemsNamingIndustry({ items }, u);
    return ((u.signal_kinds || []).join() === 'private equity' && r.items.length === 1) || { kinds: u.signal_kinds, items: r.items };
  });
  await check('must not change: a real foreign industry ("FMCG") is no signal -> still checked as an industry (news not naming it left out)', async () => {
    runner.useStore(store());
    const u = { question_typed: 'updates about FMCG industry', question_text: 'updates about FMCG industry', industries: ['FMCG'], client: { company_name: 'Asian Paints', industry: 'Paints & Coatings' } };
    await runner.signalsAsked({ understood: u, clientId: `${C1}-fmcg` });
    const items = [{ module: 'market', title: 'Paint maker raises prices', text: 'x' }];
    const r = runner.itemsNamingIndustry({ items }, u);
    return (!(u.signal_kinds || []).length && r.items.length === 0) || { kinds: u.signal_kinds, items: r.items };
  });
  runner.useStore(null);
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
