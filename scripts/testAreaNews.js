/**
 * scripts/testAreaNews.js
 *
 * 31 Dec (Sneha, "What are our competitors doing in South India?" said "no South India
 * activity", while our news name Kerala, Karnataka and Telangana): a place the chat does
 * not know (an area, a state, a city) is explained by one small AI call, and the news that
 * name a place inside it come first. Tested for several countries and industries.
 * Fake data and a fake AI only: no database, no cost.
 *
 *   node scripts/testAreaNews.js
 */
'use strict';
process.env.SUPABASE_URL = process.env.SUPABASE_URL || 'http://localhost:1';
process.env.SUPABASE_KEY = process.env.SUPABASE_KEY || 'test';
const wt = require('../modules/dynamicRag/runWorkflow');
const ga = require('../modules/dynamicRag/generateAnswer');
const pp = require('../modules/dynamicRag/placeParts');
const { MODULE_IDS, PLACE_PARTS_PROMPT_ID } = require('../modules/dynamicRag/chatConfig');

let pass = 0; let fail = 0;
async function check(name, fn) {
  let r;
  try { r = await fn(); } catch (e) { r = e.stack; }
  if (r === true) { pass += 1; console.log(`  PASS  ${name}`); } else { fail += 1; console.log(`  FAIL  ${name}\n        got: ${JSON.stringify(r).slice(0, 1200)}`); }
}
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// ── fake news in three tabs: { id, tab, title, text, company, country, date, score } ──
const TAB = { competitor: 'competitor_changes', market: 'market_dynamics_signals', policy: 'policy_signals' };
const DATE = { competitor: 'event_date', market: 'published_date', policy: 'source_published_date' };
const js = (r) => new RegExp(r, 'i');
const like = (p) => new RegExp(p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/_/g, '.'), 'i');
function store(news, over = {}) {
  const row = (n) => ({ id: n.id, article_id: n.id, insight_id: `c-${n.id}`, client_id: 'C1', signal_title: n.title, summary: n.text || 'x', organization: n.company || null, status: 'verified', country: n.country === undefined ? 'India' : n.country, [DATE[n.tab || 'competitor']]: n.date || '2026-12-01' });
  const of = (table) => news.filter((n) => TAB[n.tab || 'competitor'] === table);
  const inDates = (n, from, to) => (!from || (n.date || '2026-12-01') >= from) && (!to || (n.date || '2026-12-01') <= to);
  const reads = [];
  return {
    reads,
    embed: async () => [0.1],
    searchPieces: async ({ moduleIds, limit, offset = 0, only, dateFrom, dateTo }) => ({ dates_in_search: false, pieces: news.filter((n) => moduleIds.includes(MODULE_IDS[n.tab || 'competitor'])).filter((n) => inDates(n, dateFrom, dateTo))
      .filter((n) => !only || (n.tab && n.tab !== 'competitor' ? only.articleIds : only.pointIds).includes(n.id))
      .map((n) => ({ id: n.id, score: n.score == null ? 0.5 : n.score, payload: { client_id: 'C1', module_id: MODULE_IDS[n.tab || 'competitor'], change_id: n.id, article_id: n.id } })).sort((a, b) => b.score - a.score).slice(offset, offset + limit) }),
    readTagged: async (table, { column, patterns, regex, from, to, limit }) => { reads.push([table, column, from, to]); return of(table).filter((n) => inDates(n, from, to)).map(row).filter((r) => (regex ? js(regex).test(String(r[column] || '')) : (patterns || []).some((p) => like(p).test(String(r[column] || ''))))).slice(0, limit).map((r) => r.id); },
    readRows: async (table, col, ids) => of(table).map(row).filter((r) => ids.includes(r.id)),
    readRecent: async (table, { from, to, limit, offset = 0 }) => of(table).filter((n) => inDates(n, from, to)).map(row).slice(offset, offset + limit),
    readActiveTrends: async () => new Map(),
    readCards: async (ids) => new Map(ids.map((id) => [id, { id, title: `card ${id}` }])),
    ...over,
  };
}
const PAINT = { company_name: 'Asian Paints', industry: 'Paints & Coatings', country: 'India', competitors: ['Berger Paints India', 'JSW Dulux', 'Kansai Nerolac Paints'] };
const RIVALS = PAINT.competitors;
const SOUTH = { name: 'South India', real: true, country: 'India', inside: ['Andhra Pradesh', 'Karnataka', 'Kerala', 'Tamil Nadu', 'Telangana', 'Puducherry'], cities: ['Bengaluru', 'Bangalore', 'Chennai', 'Hyderabad', 'Kochi', 'Hindupur'] };
const NORTH = { name: 'North India', real: true, country: 'India', inside: ['Punjab', 'Haryana', 'Uttar Pradesh'], cities: ['Lucknow', 'Ludhiana'] };
const NATIONAL = Array.from({ length: 40 }, (_, i) => ({ id: `n${i}`, title: `${RIVALS[i % 3]} national update ${i}`, text: `${RIVALS[i % 3]} raises prices across the country, step ${i}.`, company: RIVALS[i % 3], score: 0.8 }));
const LOCAL = [
  { id: 'kerala', title: 'Berger Paints India runs a festival campaign', text: 'Berger ran a festival campaign for homes in Kerala.', company: 'Berger Paints India', score: 0.45, date: '2026-12-18' },
  { id: 'hindupur', title: 'Berger Paints India starts production', text: 'Production started at the Hindupur plant.', company: 'Berger Paints India', score: 0.4 },
  { id: 'gst', title: 'JSW Dulux gets a tax order', text: 'A Telangana order demands tax from JSW Dulux; Karnataka cancelled another one.', company: 'JSW Dulux', score: 0.35 },
  { id: 'own', title: 'Asian Paints gets a tax demand', text: 'A Bengaluru tax office sent a demand to Asian Paints.', company: 'Asian Paints', score: 0.6 },
  { id: 'seat', title: 'Kansai Nerolac Paints hires an agency', text: 'Kansai Nerolac hired a Chennai-based agency for its national campaign.', company: 'Kansai Nerolac Paints', score: 0.5 },
  { id: 'abroad', title: 'Kansai Nerolac Paints opens in Hyderabad', text: 'A new shop in Hyderabad, Sindh.', company: 'Kansai Nerolac Paints', country: 'Pakistan', score: 0.5 },
  { id: 'punjab', title: 'Kansai Nerolac Paints is fined in Punjab', text: 'Punjab fined Kansai Nerolac.', company: 'Kansai Nerolac Paints', score: 0.4 },
];
const NEWS = [...NATIONAL, ...LOCAL];

// one search job (or more) and what the AI was asked
async function run(q, { places = [], known = [], companies = RIVALS, news = NEWS, st = null, reply = { places: [SOUTH, NORTH] }, prompt = true, budget = 10, tasks = null, client = PAINT, query = null, clear = true, extra = {}, understood = {} } = {}) {
  if (clear) wt.clearAreas();
  wt.useCustomSources(false); wt.useSecSources(false); wt.useReportRanking(false);
  const s = st || store(news);
  wt.useStore(s); let asked = 0; let toAi = ''; const seen = [];
  wt.usePrompts(async (id) => (id === PLACE_PARTS_PROMPT_ID && !prompt ? null : `${id}\nQ {{question}}\nPLACES {{places}}\nCOUNTRY {{country}}\nEVIDENCE\n{{evidence}}\n{{points}}`));
  wt.useAi(async (m) => {
    const t = m[0].content; seen.push(t);
    if (t.startsWith(PLACE_PARTS_PROMPT_ID)) { asked += 1; toAi = t; if (reply instanceof Error) throw reply; if (typeof reply === 'function') return reply(t); return typeof reply === 'string' ? reply : JSON.stringify(reply); }
    return extra.ai ? extra.ai(t) : '{}';
  });
  const u = { question_typed: q, question_text: q, companies: [], places: [...known, ...places], places_not_in_list: places, industries: [], products: [], topics: [], metrics: [], today: '2026-12-31', client, ...understood };
  const list = tasks || [{ task_id: 'T1', capability: 'retrieve_data', inputs: { query: query || q, companies, modules: ['competitor'], ...(extra.inputs || {}) }, depends_on: [] }];
  const wf = { ai_budget: budget, tasks: list };
  const got = await wt.runWorkflow({ status: 'approved', batches: extra.batches || [list.map((t) => t.task_id)] }, wf, u, { client_id: 'C1' });
  const items = (id = 'T1') => ((got.results[id].output || {}).items || []);
  return { got, u, wf, asked, toAi, seen, store: s, items, ids: (id) => items(id).map((x) => x.signal_id), area: (id) => items(id).filter((x) => x.area).map((x) => `${x.signal_id} ${x.area}`) };
}

(async () => {
  console.log('\n1. "What are our competitors doing in South India?"');
  const Q = 'What are our competitors doing in South India?';
  await check('the news that name a state or a city of the area come first, the closest to the question first, then the usual news; still 20; one AI call', async () => {
    const r = await run(Q, { places: ['South India'] });
    return (eq(r.ids().slice(0, 3), ['kerala', 'hindupur', 'gst']) && r.ids().length === 20 && r.ids().slice(3).every((x) => x.startsWith('n')) && r.asked === 1 && r.got.ai.used === 1) || { ids: r.ids(), asked: r.asked, ai: r.got.ai };
  });
  await check('each says which place it is about; never: the own company in a competitor search, "a Chennai-based agency", Hyderabad of another country, a place outside the area', async () => {
    const r = await run(Q, { places: ['South India'] });
    return eq(r.area(), ['kerala South India: Kerala', 'hindupur South India: Hindupur', 'gst South India: Telangana']) || r.area();
  });
  await check('the AI is asked with the question, the place and the client\'s country; it writes nothing else', async () => {
    const r = await run(Q, { places: ['South India'] });
    return (/Q What are our competitors doing in South India\?\nPLACES - South India\nCOUNTRY India/.test(r.toAi)) || r.toAi;
  });
  await check('without the fix (no prompt) the local news lose to 40 national ones: they are not among the 20', async () => {
    const r = await run(Q, { places: ['South India'], prompt: false });
    return (!r.ids().some((x) => ['kerala', 'hindupur', 'gst'].includes(x)) && r.ids().length === 20 && r.asked === 0 && r.got.notes.some((n) => /prompt .* is missing or off/.test(n))) || { ids: r.ids(), n: r.got.notes };
  });
  await check('the AI jobs and the answer AI read which place each news is about, and what the area holds', async () => {
    const ai = (t) => {
      if (/^dynamic_rag_job_extract/.test(t)) { const c = (t.match(/\[(S\d+)\][^\n]*festival campaign/) || [])[1]; return JSON.stringify({ facts: [{ text: 'Berger ran a festival campaign in Kerala.', sources: [c] }], points: [{ text: 'Berger ran a festival campaign in Kerala.', sources: [c] }], findings: [{ text: 'Berger ran a festival campaign in Kerala.', sources: [c] }] }); }
      if (/^dynamic_rag_answer/.test(t)) return JSON.stringify({ covers_question: 'yes', answer: 'In South India, Berger ran a festival campaign in Kerala [1].', details: [] });
      return '{}';
    };
    const tasks = [{ task_id: 'T1', capability: 'retrieve_data', inputs: { query: Q, companies: RIVALS, modules: ['competitor'] }, depends_on: [] }, { task_id: 'T2', capability: 'extract_facts', inputs: { evidence: ['T1.output'], what_to_find: ['moves'] }, depends_on: ['T1'] }];
    const r = await run(Q, { places: ['South India'], tasks, extra: { ai, batches: [['T1'], ['T2']] } });
    const a = await ga.generateAnswer(r.got, r.wf, r.u, { request_id: 'r', original_query: Q }, { save: false, detailed: true });
    const facts = r.seen.find((t) => /^dynamic_rag_job_extract/.test(t)) || '';
    const last = r.seen[r.seen.length - 1];
    return (/\| India \(in South India: Kerala\) \| Berger Paints India \|/.test(facts) && /in South India\? \(South India means Andhra Pradesh, Karnataka, Kerala, Tamil Nadu, Telangana, Puducherry\)/.test(facts)
      && /^dynamic_rag_answer/.test(last) && /\(South India means Andhra Pradesh/.test(last) && /In South India, Berger ran a festival campaign in Kerala/.test(a.summary)) || { facts: facts.slice(0, 700), last: last.slice(0, 300), s: a.summary, e: r.got.results.T2.error };
  });
  await check('asked again (or in the next question): no second AI call; another area is asked', async () => {
    await run(Q, { places: ['South India'] });
    const again = await run('What is new in South India?', { places: ['South India'], clear: false });
    const other = await run('and in North India?', { places: ['North India'], clear: false });
    return (again.asked === 0 && again.ids()[0] === 'kerala' && other.asked === 1 && other.ids()[0] === 'punjab') || { again: again.asked, i: again.ids().slice(0, 3), other: other.asked, o: other.ids().slice(0, 3) };
  });
  await check('two areas compared: each side reads the news of its own area', async () => {
    const side = (id, name) => ({ task_id: id, capability: 'retrieve_data', inputs: { query: `competitor moves ${name}`, companies: RIVALS, modules: ['competitor'] }, depends_on: [] });
    const r = await run('Compare our competitors in South India and North India', { places: ['South India', 'North India'], tasks: [side('T1', 'south india'), side('T2', 'north india'), side('T3', 'prices')] });
    return (r.asked === 1 && eq(r.area('T1').map((x) => x.split(' ')[0]), ['kerala', 'hindupur', 'gst']) && eq(r.area('T2').map((x) => x.split(' ')[0]), ['punjab']) && r.area('T3').length === 0) || { a: r.area('T1'), b: r.area('T2'), c: r.area('T3') };
  });

  await check('four searches of one question: each table and column is asked once for the area', async () => {
    const t = (id, q) => ({ task_id: id, capability: 'retrieve_data', inputs: { query: q, companies: RIVALS, modules: ['competitor'] }, depends_on: [] });
    const r = await run(Q, { places: ['South India'], tasks: [t('T1', 'moves'), t('T2', 'launches'), t('T3', 'prices'), t('T4', 'plants')] });
    const text = r.store.reads.filter(([, c]) => c === 'summary').length;
    return (text === 1 && ['T1', 'T2', 'T3', 'T4'].every((id) => r.ids(id)[0] === 'kerala')) || { text, reads: r.store.reads };
  });
  await check('the client\'s documents: the area\'s news stand before the document pages, a page that names the area right after them, and no page is lost', async () => {
    const page = (id, text, m) => ({ score: 1, meaningScore: m, wordPlace: null, sourceId: 's1', documentId: 'd1', sourceName: 'Berger Paints India report', title: 'x', heading: null, pageFrom: 1, pageTo: 1, pieceNo: 1, pieceId: id, sourceType: 'pdf', fileType: 'pdf', text, url: null, publishedAt: null });
    const s = store(NEWS, { searchCustom: async () => ({ wordSearch: 'on', results: [page('p1', 'Berger Paints India sells through dealers.', 0.9), page('p2', 'Berger Paints India has a plant in Tamil Nadu.', 0.7)] }), readCustomCovers: async () => [], readCustomPieces: async () => [] });
    wt.clearAreas(); wt.useStore(s); wt.useCustomSources(true); wt.useSecSources(false); wt.useReportRanking(false);
    wt.usePrompts(async (id) => id); wt.useAi(async () => JSON.stringify({ places: [SOUTH] }));
    const u = { question_typed: Q, question_text: Q, companies: [], places: ['South India'], places_not_in_list: ['South India'], client: PAINT, today: '2026-12-31' };
    const got = await wt.runWorkflow({ status: 'approved', batches: [['T1']] }, { ai_budget: 10, tasks: [{ task_id: 'T1', capability: 'retrieve_data', inputs: { query: Q, companies: RIVALS, modules: ['competitor'] }, depends_on: [] }] }, u, { client_id: 'C1' });
    wt.useCustomSources(false);
    const ids = got.results.T1.output.items.map((x) => (x.module === 'custom' ? x.source_id : x.signal_id));
    return (eq(ids.slice(0, 5), ['kerala', 'hindupur', 'gst', 'custom:p2', 'custom:p1']) && ids.length === 22) || ids;
  });

  console.log('\n2. Any country, any industry');
  const usNews = [...Array.from({ length: 30 }, (_, i) => ({ id: `u${i}`, tab: 'market', title: `Grocery chains update ${i}`, text: `Chains cut prices nationwide ${i}.`, country: 'United States', score: 0.8 })),
    { id: 'ohio', tab: 'market', title: 'Kroger opens stores in Ohio', text: 'Ten new stores.', country: 'United States', score: 0.5 }, { id: 'chicago', tab: 'market', title: 'Aldi grows', text: 'Aldi adds a depot near Chicago.', country: 'United States', score: 0.45 },
    { id: 'texas', tab: 'market', title: 'H-E-B grows in Texas', text: 'New stores.', country: 'United States', score: 0.5 }, { id: 'far', tab: 'market', title: 'Ohio school board votes', text: 'A vote in Ohio.', country: 'United States', score: 0.05 }];
  const MID = { name: 'the Midwest', real: true, country: 'United States', inside: ['Illinois', 'Ohio', 'Michigan'], cities: ['Chicago', 'Detroit'] };
  const us = { client: { company_name: 'FreshCo', industry: 'Grocery', country: 'United States', competitors: [] }, companies: [] };
  await check('a US grocery client, "the Midwest", no company asked: Ohio and Chicago first; a local news about something else ("school board") is left out', async () => {
    const r = await run('What is happening in grocery in the Midwest?', { ...us, places: ['the Midwest'], news: usNews, reply: { places: [MID] }, extra: { inputs: { modules: ['market'] } } });
    return (eq(r.ids().slice(0, 2), ['ohio', 'chicago']) && !r.ids().includes('far') && !r.area().some((x) => /texas/.test(x))) || r.ids().slice(0, 6);
  });
  await check('a city and a state are places too ("Bavaria", names with and without accents)', async () => {
    const news = [...Array.from({ length: 25 }, (_, i) => ({ id: `d${i}`, tab: 'market', title: `Brewers update ${i}`, text: 'Beer sales are flat.', country: 'Germany', score: 0.8 })), { id: 'munich', tab: 'market', title: 'Brewery opens in Munchen', text: 'x', country: 'Germany', score: 0.4 }, { id: 'nur', tab: 'market', title: 'Beer fair', text: 'The fair in Nürnberg opens.', country: 'Germany', score: 0.41 }];
    const r = await run('Beer news in Bavaria', { client: { company_name: 'BierHaus', industry: 'Beverages', country: 'Germany', competitors: [] }, companies: [], places: ['Bavaria'], news, reply: { places: [{ name: 'Bavaria', real: true, country: 'Germany', inside: [], cities: ['Munich', 'München', 'Nuremberg', 'Nürnberg'] }] }, extra: { inputs: { modules: ['market'] } } });
    return eq(r.ids().slice(0, 2), ['nur', 'munich']) || r.ids().slice(0, 4);
  });
  await check('a group of countries we do not know ("West Africa"): the news tagged with one of its countries; news of other countries that only mention one stay out', async () => {
    const news = [...Array.from({ length: 25 }, (_, i) => ({ id: `w${i}`, tab: 'market', title: `Phone makers update ${i}`, text: 'Phones sell well.', country: 'India', score: 0.8 })), { id: 'ghana', tab: 'market', title: 'Phone tax cut', text: 'The tax is cut.', country: 'Ghana', score: 0.4 }, { id: 'kenya', tab: 'market', title: 'Kenya plans phones', text: 'Like Ghana, Kenya plans a plant.', country: 'Kenya', score: 0.6 }, { id: 'glob', tab: 'market', title: 'Maker enters Nigeria', text: 'x', country: null, score: 0.5 }];
    const r = await run('Phone market in West Africa', { client: { company_name: 'PhoneCo', industry: 'Phones', country: 'India', competitors: [] }, companies: [], places: ['West Africa'], news, reply: { places: [{ name: 'West Africa', real: true, country: '', inside: ['Nigeria', 'Ghana', 'Senegal'], cities: [] }] }, extra: { inputs: { modules: ['market'] } } });
    return eq(r.area(), ['glob West Africa: Nigeria', 'ghana West Africa: Ghana']) || r.area();
  });
  await check('inside one country a state may have a country\'s name ("Georgia" of the US South): it is a state there', () => {
    const area = pp.readParts({ places: [{ name: 'the South', real: true, country: 'United States', inside: ['Georgia', 'Florida'], cities: ['Atlanta'] }] }, ['the South'])[0];
    return (eq(pp.countriesOf(area), []) && pp.partIn({ title: 'Plant in Georgia', text: '', countries: ['United States'] }, area) === 'Georgia' && pp.partIn({ title: 'Wine from Georgia', text: '', countries: ['Georgia'] }, area) === null) || { area, a: pp.partIn({ title: 'Wine from Georgia', text: '', countries: ['Georgia'] }, area) };
  });
  await check('"the south" typed alone: never South Korea or South Africa, only the places inside it; typed in small letters works', async () => {
    const news = [...NATIONAL, { id: 'korea', title: 'JSW Dulux sells in South Korea', text: 'x', company: 'JSW Dulux', score: 0.6 }, { id: 'kerala', title: 'Berger Paints India runs a campaign', text: 'x in Kerala', company: 'Berger Paints India', score: 0.4 }];
    const a = await run('what are competitors doing in the south', { places: ['the south'], news, reply: { places: [{ ...SOUTH, name: 'the south' }] } });
    const b = await run('what are competitors doing in south india', { places: ['south india'], news: [...news, { id: 'own', title: 'Berger Paints India sales in South India', text: 'x', company: 'Berger Paints India', score: 0.3 }], reply: { places: [{ ...SOUTH, name: 'south india' }] } });
    return (eq(a.area(), ['kerala The South: Kerala']) && eq(b.area(), ['kerala South India: Kerala', 'own South India'])) || { a: a.area(), b: b.area() };
  });
  await check('with dates, only the news of those dates; with a country known too ("Kerala, India"), its news', async () => {
    const a = await run('What did competitors do in South India in December after the 15th?', { places: ['South India'], extra: { inputs: { date_from: '2026-12-15', date_to: '2026-12-31' } } });
    const b = await run('What is Berger doing in Kerala, India?', { places: ['Kerala'], known: ['India'], companies: ['Berger Paints India'], reply: { places: [{ name: 'Kerala', real: true, country: 'India', inside: [], cities: ['Kochi'] }] }, extra: { inputs: { countries: ['India'] } } });
    const asked = a.store.reads.filter(([, c]) => c === 'summary');
    return (eq(a.area(), ['kerala South India: Kerala']) && asked.length === 1 && asked[0][2] === '2026-12-15' && asked[0][3] >= '2026-12-31' && b.ids()[0] === 'kerala' && b.area()[0] === 'kerala Kerala') || { a: a.area(), b: b.area(), asked };
  });

  console.log('\n3. Must not change');
  const base = await run('What are our competitors doing?', {});
  await check('no such place in the question: no AI call, no extra read, the same evidence lines', async () => {
    const india = await run('What are our competitors doing in India?', { known: ['India'], extra: { inputs: { countries: ['India'] } } });
    return (base.asked === 0 && india.asked === 0 && base.ids().length === 20 && !base.items().some((x) => x.area) && !('areas' in base.got) && base.got.ai.used === 0) || { a: base.asked, b: india.asked, i: base.ids() };
  });
  const same = async (o) => { const r = await run(Q, { places: ['South India'], ...o }); return eq(r.ids(), base.ids()) && !r.items().some((x) => x.area) && r.got.results.T1.status === 'done' ? true : { ids: r.ids().slice(0, 5), n: r.got.notes, s: r.got.results.T1 }; };
  await check('the same 20 news when: the AI fails; its reply cannot be read; it says the place is not real ("rural areas"); no AI call is left', async () => {
    const got = [await same({ reply: new Error('down') }), await same({ reply: 'sorry' }), await same({ reply: { places: [{ ...SOUTH, real: false }] } }), await same({ budget: 1 })];
    return got.every((x) => x === true) || got;
  });
  await check('a company with no news in the area: news of other companies there never come in its place', async () => {
    const news = [...NEWS, ...Array.from({ length: 22 }, (_, i) => ({ id: `f${i}`, title: `Fenwick Coatings update ${i}`, text: 'Fenwick Coatings grows.', company: 'Fenwick Coatings', score: 0.5 }))];
    const r = await run('What is Fenwick Coatings doing in South India?', { places: ['South India'], companies: ['Fenwick Coatings'], news, understood: { companies: [{ name: 'Fenwick Coatings' }] } });
    return (r.ids().length === 20 && r.ids().every((x) => x.startsWith('f')) && r.area().length === 0) || r.ids();
  });
  await check('one column of the database cannot be read: the area\'s news are still found by the others', async () => {
    const s = store(NEWS); const readTagged = s.readTagged; s.readTagged = async (t, o) => { if (o.regex && o.column === 'country') throw new Error('down'); return readTagged(t, o); };
    const r = await run(Q, { places: ['South India'], st: s });
    return eq(r.ids().slice(0, 3), ['kerala', 'hindupur', 'gst']) || r.ids().slice(0, 4);
  });
  await check('the same 20 news when the area\'s news cannot be read, or none of our news names the area', async () => {
    const s = store(NEWS); const readTagged = s.readTagged; s.readTagged = async (t, o) => { if (o.regex && /karnataka/.test(o.regex)) throw new Error('down'); return readTagged(t, o); };
    const got = [await same({ st: s }), await same({ news: NATIONAL })];
    return got.every((x) => x === true) || got;
  });
  await check('a slow lookup never makes a search fail: the search ends with its usual news', async () => {
    let done; const wait = new Promise((r) => { done = r; });
    const t0 = Date.now();
    wt.clearAreas();
    const s = store(NEWS); wt.useStore(s); wt.usePrompts(async (id) => id); wt.useAi(async () => { await wait; return '{}'; });
    const u = { question_typed: Q, question_text: Q, companies: [], places: ['South India'], places_not_in_list: ['South India'], client: PAINT };
    const got = await wt.runWorkflow({ status: 'approved', batches: [['T1']] }, { ai_budget: 10, tasks: [{ task_id: 'T1', capability: 'retrieve_data', inputs: { query: Q, companies: RIVALS, modules: ['competitor'] }, depends_on: [] }] }, u, { client_id: 'C1' }, { jobTimeoutMs: 3000 });
    done();
    return (got.results.T1.status === 'done' && got.results.T1.output.items.length === 20 && Date.now() - t0 < 6000) || { s: got.results.T1.status, e: got.results.T1.error, ms: Date.now() - t0 };
  });
  await check('what the AI writes is cleaned: sentences, numbers, brackets, the area or its country again, the same name twice; at most 3 places are asked', () => {
    const r = pp.readParts({ places: [{ name: 'south india', real: 'true', country: 'india', inside: ['Kerala', 'kerala', 'India', 'South India', 'the Karnataka', '5 states', 'all of it: yes', 'nice place'], cities: ['Kerala', 'Chennai (Madras)', 'Chennai'] }] }, ['South India']);
    return (eq(r, [{ name: 'South India', country: 'India', inside: ['Kerala', 'Karnataka'], cities: ['Chennai'] }]) && pp.placesToAsk({ places_not_in_list: ['A1', 'Bihar', 'bihar', 'Goa', 'Assam', 'Sikkim'] }).length === 3 && eq(pp.placesToAsk({}), [])) || r;
  });

  wt.useStore(null); wt.useAi(null); wt.usePrompts(null); wt.useCustomSources(null); wt.useSecSources(null); wt.useReportRanking(null); wt.clearAreas();
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
