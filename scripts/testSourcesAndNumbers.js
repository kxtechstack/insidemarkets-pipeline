/**
 * scripts/testSourcesAndNumbers.js
 *
 * 31 Dec, Round 2 of Sneha's user questions (Asian Paints, dashboard). Eight things
 * went wrong; each is fixed by a general rule, tested here for several industries:
 *   1. "What happened between 1 and 15 December?" lost its paragraphs: the AI's
 *      reply had real line breaks inside a text and could not be read
 *   2. "compare them": a line about one company carried the other company's sources
 *   3. "compare them": two tables telling mostly the same; one cell three times
 *   4. "give me in 3 points" then "explain point 2": point 2 of the older long answer
 *      was explained (and the company was compared with the unit it took over)
 *   5. "Good evidence" over an answer that says we do not have it; empty risk lines
 *   6. "How many dealers", "How much is it investing": the number is in our data
 *   7. "top 5 paint companies": no revenue, no chart
 * Fake data and a fake AI only: no database, no cost.
 *
 *   node scripts/testSourcesAndNumbers.js
 */
'use strict';
process.env.SUPABASE_URL = process.env.SUPABASE_URL || 'http://localhost:1';
process.env.SUPABASE_KEY = process.env.SUPABASE_KEY || 'test';
const wt = require('../modules/dynamicRag/runWorkflow');
const ga = require('../modules/dynamicRag/generateAnswer');
const fu = require('../modules/dynamicRag/followUp');
const fa = require('../modules/dynamicRag/followUpAnswer');
const bw = require('../modules/dynamicRag/buildWorkflow');
const rn = require('../modules/dynamicRag/reportNumbers');
const { MODULE_IDS, FOLLOW_UP_TEXT, ANSWER_TEXT } = require('../modules/dynamicRag/chatConfig');
const { isCommonWord } = wt;

let pass = 0; let fail = 0;
async function check(name, fn) {
  let r;
  try { r = await fn(); } catch (e) { r = e.stack; }
  if (r === true) { pass += 1; console.log(`  PASS  ${name}`); } else { fail += 1; console.log(`  FAIL  ${name}\n        got: ${JSON.stringify(r).slice(0, 1200)}`); }
}
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const c = (text, ...sources) => ({ text, sources });
const quiet = console.warn; console.warn = () => {};   // (a chart that cannot be drawn here is only a warning)

// ── fake news: { id, title, text, company, date } in the Competitive Radar table ──
const row = (n) => ({ id: n.id, client_id: 'C1', signal_title: n.title, summary: n.text, organization: n.company, status: 'verified', event_date: n.date || '2026-12-01', country: n.country || 'India' });
const like = (p) => new RegExp(p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/_/g, '.'), 'i');
const js = (r) => new RegExp(r.replace(/\\m|\\M/g, '\\b'), 'is');
function store(news = [], docs = {}, over = {}) {
  const rows = news.map(row);
  const score = new Map(news.map((n) => [n.id, n.score == null ? 0.5 : n.score]));
  const pieces = docs.pieces || [];
  const list = docs.list || [];
  const hit = (p, extra = {}) => ({ score: 1, meaningScore: 0.5, wordPlace: null, sourceId: `s-${p.doc}`, documentId: p.doc, sourceName: (list.find((d) => d.id === p.doc) || {}).title, title: 'x', heading: p.heading || null, pageFrom: 1, pageTo: 1, pieceNo: 1, pieceId: p.id, sourceType: 'pdf', fileType: 'pdf', text: p.text, url: null, publishedAt: null, ...extra });
  const piece = (p, k) => ({ id: p.id, document_id: p.doc, source_id: `s-${p.doc}`, piece_no: k + 1, page_from: 1, page_to: 1, heading: p.heading || null, text: p.text });
  return {
    embed: async () => [0.1],
    searchPieces: async ({ moduleIds, limit, offset = 0, only }) => ({ dates_in_search: false, pieces: !moduleIds.includes(MODULE_IDS.competitor) ? [] : rows.filter((r) => !only || only.pointIds.includes(r.id))
      .map((r) => ({ id: r.id, score: score.get(r.id), payload: { client_id: 'C1', module_id: MODULE_IDS.competitor, change_id: r.id } })).sort((a, b) => b.score - a.score).slice(offset, offset + limit) }),
    readTagged: async (table, { column, patterns, regex, limit }) => (table !== 'competitor_changes' ? [] : rows.filter((r) => (regex ? js(regex).test(String(r[column] || '')) : (patterns || []).some((p) => like(p).test(String(r[column] || ''))))).slice(0, limit).map((r) => r.id)),
    readRows: async (table, col, ids) => (table === 'competitor_changes' ? rows.filter((r) => ids.includes(r.id)) : []),
    readRecent: async () => [], readActiveTrends: async () => new Map(), readCards: async () => new Map(),
    readCustomDocuments: async () => list.map((d) => ({ ...d, source_id: `s-${d.id}` })),
    searchCustom: async ({ question, sourceIds }) => ({ wordSearch: 'on', results: pieces.filter((p) => !sourceIds || sourceIds.includes(`s-${p.doc}`)).filter((p) => (docs.finds ? docs.finds(p, question) : true)).slice(0, 10).map((p) => hit(p)) }),
    matchCustomPieces: async ({ documentIds, regexes }) => pieces.map(piece).filter((p) => documentIds.includes(p.document_id) && regexes.every((r) => js(r).test(p.text))),
    readCustomHits: async ({ ids }) => pieces.filter((p) => ids.includes(p.id)).map((p) => hit(p, { meaningScore: null })),
    readCustomCovers: async ({ documentIds }) => documentIds.map((d) => ({ document_id: d, text: (list.find((x) => x.id === d) || {}).title })),
    readCustomPieces: async () => [],
    ...over,
  };
}
const off = () => { wt.useCustomSources(false); wt.useSecSources(false); wt.useReportRanking(false); };
const client = (company_name, industry, competitors, country = 'India') => ({ company_name, industry, competitors, country });
const PAINT = client('Asian Paints', 'Paints & Coatings', ['Berger Paints India', 'Birla Opus Paints', 'Indigo Paints', 'JSW Dulux', 'Kansai Nerolac Paints']);
const named = (...n) => n.map((name) => ({ name, matched: { name, type: 'competitor' } }));
const asked = (q, x = {}) => ({ question_typed: q, question_text: q, companies: [], places: [], industries: [], products: [], topics: [], metrics: [], today: '2026-12-31', client: PAINT, ...x });

(async () => {
  console.log('\n1. A reply with line breaks inside a text is read whole');
  const read = wt.readReplyText;
  await check('a real line break or tab inside a text, and a double quote inside a text ("the "big" one"): read, nothing lost', () => {
    const got = [read('{"answer":"A one [1].\n\nA two [2].","details":[{"heading":"H","text":"T one [1].\nT two [2]."}]}'), read('{"answer":"A\tone [1].","details":[]}'), read('{"answer":"The "big" one [1].","details":[{"heading":"H","text":"T [1]."}]}')];
    return eq(got, [{ answer: 'A one [1].\n\nA two [2].', details: [{ heading: 'H', text: 'T one [1].\nT two [2].' }] }, { answer: 'A one [1].', details: [] }, { answer: 'The "big" one [1].', details: [{ heading: 'H', text: 'T [1].' }] }]) || got;
  });
  const NEWS3 = { n1: { module: 'competitor', title: 'Berger unveils 108 Collection', date: '2026-11-27', text: 'Berger Paints launched the 108 Collection for elite urban homes in Mumbai and Delhi. The range has 108 designer shades. Production started at the Hindupur plant.' },
    n2: { module: 'competitor', title: 'Berger adds Zero VOC paints', date: '2026-12-10', text: 'Berger added Zero VOC formulations across Kolor Plus, Easy Clean and Silk ranges. Pricing is unchanged.' } };
  let limitsToAi = '';
  const answerFrom = async (reply, q = 'What happened at Berger in December?', extra = {}) => {
    wt.usePrompts(async () => '{{points}} LIMITS {{limits}}'); let calls = 0;
    wt.useAi(async (m) => { calls += 1; limitsToAi = m[0].content.split('LIMITS')[1] || ''; return reply; });
    const items = Object.entries(NEWS3).map(([id, x]) => ({ source_id: id, ...x }));
    const a = await ga.generateAnswer({ results: { s1: { capability: 'retrieve_data', status: 'done', output: { items } } }, sources: NEWS3, ai: { budget: 10, used: 3, kept_for_answer: 1 }, ...extra }, { tasks: [{ task_id: 's1', capability: 'retrieve_data' }] }, asked(q), { request_id: 'r', original_query: q }, { save: false, detailed: true });
    return { ...a, calls };
  };
  const A1 = 'Berger is pushing premium interiors with the 108 Collection and Zero VOC paints [1][2].';
  const D1 = 'The 108 Collection is aimed at elite urban homes in Mumbai and Delhi [1].\n\nProduction started at the Hindupur plant [1].';
  const D2 = 'The Zero VOC formulations cover the Kolor Plus, Easy Clean and Silk ranges [2]. Pricing is unchanged for them [2].';
  await check('the whole answer: the paragraphs are shown with their headings, 1 AI call; cut off in the middle of the last paragraph: the finished ones are shown, no half sentence', async () => {
    const whole = `{"covers_question":"yes",\n"answer":"${A1}",\n"details":[{"heading":"Premium homes","text":"${D1}"},{"heading":"Zero VOC","text":"${D2}"}]}`;
    const a = await answerFrom(whole);
    const b = await answerFrom(whole.slice(0, whole.indexOf('Pricing is unchanged') + 12));
    return (/#### Premium homes/.test(a.summary) && /#### Zero VOC/.test(a.summary) && /Hindupur/.test(a.summary) && a.calls === 1 && /Hindupur/.test(b.summary) && !/Pricing is/.test(b.summary)) || { a: a.summary, b: b.summary, calls: a.calls };
  });
  await check('must not change: a clean reply and the small slips read before (a comma too many, brackets missing) give the same; a reply cut off inside the answer itself is still not read as whole', () => {
    const got = [read('{"a":"x","b":[1,2]}'), read('{"a":"x","b":[1,2],}'), read('{"a":"x","b":[{"c":"d"}'), read('{"answer":"One [1].\nIt also plann')];
    return eq(got.slice(0, 3), [{ a: 'x', b: [1, 2] }, { a: 'x', b: [1, 2] }, { a: 'x', b: [{ c: 'd' }] }]) && got[3] === undefined ? true : got;
  });

  console.log('\n2. A line about one side keeps only that side\'s sources');
  const JK = [{ label: 'JSW Dulux', text: 'JSW Dulux is investing in manufacturing capacity and integration.', sources: ['j1'] }, { label: 'Kansai Nerolac Paints', text: 'Kansai Nerolac completed the amalgamation of Nerofix with the parent.', sources: ['k1'] }];
  const about = (t, parts) => wt.partsAbout(t, parts).map((p) => p.label);
  await check('one side named (also by a short name: "Nerolac", "Dulux", "Indigo\'s"): that side; both or none named: both; other industries: banks with a shared word, places by their short names', () => {
    const four = ['Birla Opus Paints', 'Indigo Paints', 'JSW Dulux', 'Kansai Nerolac Paints'].map((label, k) => ({ label, text: `text ${k}`, sources: [`x${k}`] }));
    const banks = [{ label: 'Bank of America', text: 'opened 50 branches', sources: ['a'] }, { label: 'Bank of India', text: 'cut lending rates', sources: ['b'] }];
    const places = [{ label: 'Saudi Arabia', text: 'bans syringe packs', sources: ['s'] }, { label: 'United Arab Emirates', text: 'wants halal registration', sources: ['u'] }];
    const got = [about('Nerolac completed the Nerofix amalgamation.', JK), about('Dulux is pushed in premium homes', JK), about("Indigo's network grew", four), about('Both raise prices', JK), about('JSW Dulux invests while Nerolac integrates', JK), about('Bank of India cut lending rates', banks), about('The UAE asks for halal registration', places)];
    return eq(got, [['Kansai Nerolac Paints'], ['JSW Dulux'], ['Indigo Paints'], ['JSW Dulux', 'Kansai Nerolac Paints'], ['JSW Dulux', 'Kansai Nerolac Paints'], ['Bank of India'], ['United Arab Emirates']]) || got;
  });
  await check('no side named: the side whose words it tells ("store visits fell in malls"); a text close to none of them keeps all', () => {
    const t = [{ label: 'online sales', text: 'online orders grew 20% led by marketplaces', sources: ['o'] }, { label: 'offline sales', text: 'store visits fell in malls', sources: ['f'] }];
    const got = [about('Marketplaces drove a 20% rise in online orders', t), about('Store visits fell in malls this year', t), about('Shoppers change habits', t)];
    return eq(got, [['online sales'], ['offline sales'], ['online sales', 'offline sales']]) || got;
  });
  // "compare them" from the search to the answer: two compare jobs and a summary
  const N = { j1: ['JSW Dulux plans capex', 'JSW Dulux plans further capex in manufacturing capacity and integration.'], j2: ['JSW Dulux posts Q2 FY27 revenue growth', 'JSW Dulux reported revenue of 961.9 crore, up 16.2%, with sales volume up 21%.'], j3: ['JSW Dulux raises decorative prices', 'JSW Dulux raised decorative prices in three tranches, adding about 3.2-3.5%.'],
    k1: ['Kansai Nerolac Paints completes Nerofix amalgamation', 'Kansai Nerolac Paints completed the amalgamation of Nerofix effective November 30, 2026.'], k2: ['Kansai Nerolac Paints gets NCLT sanction for Nerofix merger', 'NCLT sanctioned the Nerofix merger with Kansai Nerolac.'], k3: ['Kansai Nerolac raises dealer prices', 'Kansai Nerolac raised dealer prices at the end of September.'] };
  const flowNews = Object.entries(N).map(([id, [title, text]]) => ({ id, title, text, company: id[0] === 'j' ? 'JSW Dulux' : 'Kansai Nerolac Paints' }));
  let readByAnswer = '';
  async function compareFlow({ point = null } = {}) {
    off(); wt.useStore(store(flowNews)); wt.usePrompts(async (id) => `${id}\n{{evidence}}\nPOINTS\n{{points}}`);
    let compares = 0;
    wt.useAi(async (messages) => {
      const t = messages[0].content;
      const code = {}; for (const line of t.split('\n')) { const m = line.match(/^\[([A-Z]\d+)\]/); if (m) for (const [k, [title]] of Object.entries(N)) if (line.includes(`${title}.`)) code[k] = m[1]; }
      const cell = (text, ...k) => ({ text, sources: k.map((x) => code[x]).filter(Boolean) });
      if (/^dynamic_rag_job_compare/.test(t)) {
        compares += 1;
        return JSON.stringify(compares === 1 ? { rows: [{ point: 'Company activities', cells: { A: cell('JSW Dulux is investing in manufacturing capacity.', 'j1'), B: cell('Kansai Nerolac completed the Nerofix amalgamation.', 'k1') } }, { point: 'Pricing', cells: { A: cell('JSW Dulux raised decorative prices in three tranches, adding about 3.2-3.5%.', 'j3'), B: cell('Kansai Nerolac raised dealer prices at the end of September.', 'k3') } }], differences: [] }
          : { rows: [{ point: 'Competitor moves', cells: { A: cell('JSW Dulux posts 21% volume growth.', 'j2'), B: cell('Kansai Nerolac integrates Nerofix after NCLT sanction.', 'k1', 'k2') } }, { point: 'Pricing moves', cells: { A: cell('JSW Dulux raised decorative prices in three tranches.', 'j3'), B: cell('Kansai Nerolac raised dealer prices at the end of September.', 'k3') } }], differences: [] });
      }
      if (/^dynamic_rag_job_summarise/.test(t)) {
        const F = [...t.matchAll(/\[(F\d+)\] earlier finding: ([^\n]*)/g)]; const f = (w) => F.filter(([, , x]) => x.includes(w)).map(([, k]) => k);
        return JSON.stringify({ points: point ? [{ ...point, sources: point.sources ? point.sources(f, code) : [] }] : [
          { text: 'JSW Dulux posted 21% volume growth.', kind: 'fact', sources: f('21%') }, { text: 'Kansai Nerolac completed the Nerofix amalgamation effective November 30, 2026.', why: 'A simpler company than JSW Dulux.', kind: 'fact', sources: f('Nerofix') }, { text: 'Both raise prices.', kind: 'fact', sources: f('Pricing: ') }] });
      }
      if (/^dynamic_rag_answer/.test(t)) { readByAnswer = t.split('POINTS')[1]; return JSON.stringify({ covers_question: 'yes', answer: 'JSW Dulux grows by volume [P3]. Kansai Nerolac folds in Nerofix [P3]. Both raised prices [P2].', details: [] }); }
      return '{}';
    });
    const u = asked('Compare what JSW Dulux and Kansai Nerolac Paints are doing', { companies: named('JSW Dulux', 'Kansai Nerolac Paints') });
    const s = (id, k, q) => ({ task_id: id, capability: 'retrieve_data', inputs: { query: q, companies: [k], modules: ['competitor'] }, depends_on: [] });
    const cmp = (id, a, b, d) => ({ task_id: id, capability: 'compare', inputs: { sides: [{ label: 'JSW Dulux', ref: `${a}.output` }, { label: 'Kansai Nerolac Paints', ref: `${b}.output` }], dimensions: [d] }, depends_on: [a, b] });
    const wf = { ai_budget: 12, tasks: [s('T1', 'JSW Dulux', 'jsw activities'), s('T2', 'Kansai Nerolac Paints', 'nerolac activities'), s('T3', 'JSW Dulux', 'jsw moves'), s('T4', 'Kansai Nerolac Paints', 'nerolac moves'), cmp('T5', 'T1', 'T2', 'activities'), cmp('T6', 'T3', 'T4', 'moves'),
      { task_id: 'T7', capability: 'summarise', inputs: { input: ['T5.output', 'T6.output', 'T3.output', 'T4.output'], focus: 'x' }, depends_on: ['T5', 'T6'] }, { task_id: 'T8', capability: 'validate_evidence', inputs: { findings: ['T5.output', 'T6.output', 'T7.output'] }, depends_on: ['T7'] }] };
    const run = await wt.runWorkflow({ status: 'approved', batches: [['T1', 'T2', 'T3', 'T4'], ['T5'], ['T6'], ['T7'], ['T8']] }, wf, u, { client_id: 'C1' });
    const a = await ga.generateAnswer(run, wf, u, { request_id: 'r', original_query: u.question_text }, { save: false, detailed: true });
    const titles = (ns) => ns.map((n) => a.sources.find((x) => x.n === n).title);
    // (read from the summary job itself: a point that only repeats the table is not shown twice)
    return { run, a, titles, points: run.results.T7.output.findings.map((p) => ({ text: p.text, titles: p.sources.map((id) => N[id.split(':')[1]][0]) })) };
  }
  const flow = await compareFlow();
  await check('"compare them" from the search to the answer: the JSW line has only JSW news, the Nerolac line only Nerolac news (its reason naming JSW changes nothing), "Both raise prices" has both; still "Good evidence"', () => {
    const p = flow.points;
    return (p[0].titles.every((t) => /JSW/.test(t)) && p[0].titles.length >= 1 && p[1].titles.every((t) => /Nerolac/.test(t)) && p[1].titles.length === 2 && p[2].titles.some((t) => /JSW/.test(t)) && p[2].titles.some((t) => /Nerolac/.test(t)) && flow.a.confidence.level === 'good') || { p, c: flow.a.confidence };
  });
  await check('the AI that writes the answer sees each side with its own numbers; a sentence with only the row\'s code gets the numbers of the company it names', () => {
    const cites = [...flow.a.summary.matchAll(/([^.]*?)((?:\[\d+\])+)\./g)].map((m) => [m[1].trim(), flow.titles((m[2].match(/\d+/g) || []).map(Number))]);
    return (/JSW Dulux: JSW Dulux is investing in manufacturing capacity\. \[\d+\] \| Kansai Nerolac Paints: Kansai Nerolac completed the Nerofix amalgamation\. \[\d+\]\n/.test(readByAnswer)
      && cites[0][1].every((t) => /JSW/.test(t)) && cites[1][1].every((t) => /Nerolac/.test(t)) && cites[2][1].length === 2) || { readByAnswer, cites };
  });
  await check('a number that only the other side\'s news holds keeps that news; a source the AI cites directly is never taken off', async () => {
    const a = await compareFlow({ point: { text: 'Kansai Nerolac folds in Nerofix while a rival adds 3.2-3.5% to prices.', kind: 'fact', sources: (f) => [...f('Nerofix'), ...f('Pricing: ')] } });
    const b = await compareFlow({ point: { text: 'Kansai Nerolac folds in Nerofix.', kind: 'fact', sources: (f, code) => [...f('Company activities'), code.j2] } });
    return (a.points[0].titles.some((t) => /JSW Dulux raises decorative prices/.test(t)) && a.points[0].titles.some((t) => /Nerofix/.test(t)) && b.points[0].titles.some((t) => /JSW Dulux posts/.test(t)) && !b.points[0].titles.some((t) => /capex/.test(t))) || { a: a.points, b: b.points };
  });
  const book = { item: (n) => ({ 1: { title: 'JSW Dulux plans capex', text: 'capacity' }, 2: { title: 'Nerofix amalgamation', text: 'done' }, 7: { title: 'Dulux Colour Visualizer', text: 'AI' }, 9: { title: 'Connected TV', text: 'media' }, 14: { title: 'JSW Dulux profit decline', text: 'volume growth, profit pressure' }, 15: { title: 'Annual report', text: 'x' }, 18: { title: 'Telangana GST demand on JSW Dulux', text: 'GST dispute' }, 20: { title: 'Punjab GST penalty', text: 'GST dispute' }, 22: { title: 'JSW Dulux price hikes', text: 'price up 13%' }, 24: { title: 'JSW Dulux raises prices', text: 'price action' }, 25: { title: 'Nerolac price hikes', text: 'price action' } }[n]) };
  await check('more than 6 sources after a sentence: the ones that say it stay (price, GST, profit), not the 6 lowest numbers; up to 6: exactly as given', () => {
    const got = ga.bestCites('Both take price action and deal with GST disputes, with JSW Dulux showing volume growth but profit pressure', [1, 2, 7, 9, 14, 15, 18, 20, 22, 24, 25], book);
    const few = ga.bestCites('Both take price action', [25, 1, 7], book);
    return (got.length === 6 && [14, 18, 24].every((n) => got.includes(n)) && got.some((n) => n === 20 || n === 25) && ![2, 7, 9, 15].some((n) => got.includes(n)) && eq(few, [1, 7, 25])) || { got, few };
  });

  console.log('\n3. One comparison table, everything said once');
  const S2 = ['JSW Dulux', 'Kansai Nerolac Paints'];
  const table = (rows, x = {}) => ({ title: 'Comparison', kind: 'table', sides: S2, rows, differences: [], empty_sides: [], ...x });
  const T1 = table([{ point: 'Recent leadership and governance moves', cells: [c('JSW Dulux appointed Ritesh Bhansali CFO and Rahul Mahajan CBO, both Whole-time Directors.', 3, 4), c('Kansai Nerolac updated its KMP list.', 5)] }, { point: 'Launches and product focus', cells: [c('JSW Dulux launched the AI-powered Dulux Colour Visualizer and introduced Dulux Velvet Touch Eterna.', 7, 8), c('')] },
    { point: 'Marketing', cells: [c('JSW Dulux is shifting to product-focused storytelling, connected TV, digital and niche creators.', 9, 10), c('Kansai Plascon Uganda backed rally driver Ponsiano Lwakataka.', 11)] }]);
  const T2 = table([{ point: 'Leadership and governance', cells: [c('JSW Dulux appoints Ritesh Bhansali CFO and Rahul Mahajan CBO for five-year terms.', 3, 4, 27), c('')] }, { point: 'Launches', cells: [c('JSW Dulux launches AI-powered Dulux Colour Visualizer and uses AI across campaign optimisation, insights, content and analytics.', 7), c('Kansai Nerolac launched a Kashmir series.', 12)] },
    { point: 'Partnerships', cells: [c('JSW Dulux shifts to product-focused digital storytelling, connected TV and niche creators.', 9, 10), c('Kansai Plascon Uganda backs rally driver Ponsiano Lwakataka and contributes towards his new Volkswagen Polo Proto.', 11)] }, { point: 'Pricing', cells: [c('JSW Dulux raises decorative prices in three tranches.', 24), c('Kansai Nerolac plans 3-odd% hikes.', 25)] }], { differences: [{ text: 'Both take price action.', sources: [24, 25] }] });
  await check('two tables of the same two companies: one table; a row telling the same is joined, only what is new is added, an empty cell is filled, a new topic stays, the notes stay', () => {
    const [t, ...more] = ga.joinTables([T1, { title: 'Summary', kind: 'points', points: [] }, T2]);
    const cells = Object.fromEntries(t.rows.map((r) => [r.point, r.cells.map((x) => x.text)]));
    return (more.length === 1 && more[0].title === 'Summary' && t.rows.length === 4 && /both Whole-time Directors\.$/.test(cells['Recent leadership and governance moves'][0])
      && /Velvet Touch Eterna; uses AI across campaign optimisation, insights, content and analytics\.$/.test(cells['Launches and product focus'][0]) && cells['Launches and product focus'][1] === 'Kansai Nerolac launched a Kashmir series.'
      && /^Kansai Plascon Uganda backs rally driver Ponsiano Lwakataka and contributes towards his new Volkswagen Polo Proto\.$/.test(cells.Marketing[1]) && /niche creators\.$/.test(cells.Marketing[0]) && cells.Pricing && t.differences.length === 1) || { cells, more };
  });
  await check('the sides in another order still line up; a different pair of companies, an SEC table and one table alone are not touched', () => {
    const turned = { ...T2, sides: [...S2].reverse(), rows: T2.rows.map((r) => ({ ...r, cells: [...r.cells].reverse() })) };
    const a = ga.joinTables([T1, turned]);
    const other = { ...T2, sides: ['JSW Dulux', 'Berger Paints India'] };
    const sec = { ...T2, sec_ranking: true };
    const b = ga.joinTables([T1, other, sec]);
    return (a.length === 1 && a[0].rows.every((r) => r.cells.every((x, k) => !x.text || (k === 0 ? /JSW/ : /Kansai/).test(x.text))) && b.length === 3 && eq(b[0].rows, T1.rows) && b[2] === sec) || { a: a[0].rows, b: b.length };
  });
  await check('new facts are never lost: another number, or another news of the same topic, is added to the cell', () => {
    const x = table([{ point: 'Tax and compliance risks', cells: [c('JSW Dulux faced GST demands in Telangana and Karnataka; Karnataka later cancelled one penalty demand.', 17, 18), c('Kansai Nerolac received GST penalty orders in Punjab.', 20)] }]);
    const y = table([{ point: 'Tax and compliance', cells: [c('Telangana GST order demands about 8.475 million rupees from JSW Dulux; Karnataka cancelled an earlier penalty demand.', 18, 28), c('Kansai Nerolac paid a fine in Gujarat.', 30)] }]);
    const r = ga.joinTables([x, y])[0].rows;
    return (r.length === 1 && /8\.475 million/.test(r[0].cells[0].text) && (r[0].cells[0].text.match(/cancelled/g) || []).length === 1 && /fine in Gujarat/.test(r[0].cells[1].text) && eq(r[0].cells[0].sources, [17, 18, 28])) || r;
  });
  await check('the same words with a number more: the number is kept (a fuller text takes the place of the shorter one; else it is added)', () => {
    const t = (point, a) => table([{ point, cells: [c(a, 24), c('')] }]);
    const cell = (a, b) => ga.joinTables([t('Pricing', a), t('Pricing', b)])[0].rows.map((r) => r.cells[0].text);
    const got = [cell('JSW Dulux raised decorative prices in three tranches.', 'JSW Dulux raised decorative prices by 3.5% in three tranches.'), cell('JSW Dulux raised decorative prices by 3.5% in three tranches.', 'JSW Dulux raised decorative prices in three tranches.'), cell('JSW Dulux raised decorative prices in three tranches from October.', 'JSW Dulux raised decorative prices by 3.5% in three tranches.')];
    return eq(got.slice(0, 2), [['JSW Dulux raised decorative prices by 3.5% in three tranches.'], ['JSW Dulux raised decorative prices by 3.5% in three tranches.']]) && got[2].length === 1 && /October/.test(got[2][0]) && /3\.5%/.test(got[2][0]) ? true : got;
  });
  await check('one table: the very same cell in three rows is said once and the other side\'s facts are kept; other industries: short answers ("Yes") and rows of different news stay apart', () => {
    const same = 'Asian Paints is expanding B2B relationships with infrastructure and institutional customers.';
    const t = { ...table([]), sides: ['Asian Paints', 'Kansai Nerolac Paints'], rows: [{ point: 'Market activity', cells: [c(same, 2), c('Kansai Nerolac is increasing contractor participation.', 4)] }, { point: 'Distribution', cells: [c(same, 2), c('Kansai Nerolac engages architects and interior designers.', 4)] }, { point: 'Projects', cells: [c(same, 2), c('Kansai Nerolac develops a pipeline of project sites.', 4)] }] };
    const r = ga.joinTables([t])[0].rows;
    const cars = { ...table([]), sides: ['Tesla', 'BYD'], rows: [{ point: 'Sells in India', cells: [c('Yes', 1), c('Yes', 2)] }, { point: 'Sells in Japan', cells: [c('Yes', 1), c('No', 2)] }, { point: 'Batteries', cells: [c('Tesla opened a battery plant in Texas for its cars.', 1), c('BYD cut prices.', 5)] }, { point: 'Plants', cells: [c('Tesla opened a battery plant in Texas for its cars.', 1), c('BYD opened a plant in Brazil.', 6)] }] };
    const k = ga.joinTables([cars])[0].rows;
    return (r.length === 1 && r[0].cells[0].text === same && ['contractor participation', 'architects', 'pipeline'].every((w) => r[0].cells[1].text.includes(w)) && k.length === 4) || { r, k };
  });
  await check('the whole answer of "compare them" has ONE comparison table with 3 rows', () => {
    const n = (flow.a.answer_text.match(/### Comparison/g) || []).length;
    return (n === 1 && flow.a.sections.find((x) => x.kind === 'table').rows.length === 3) || { n, rows: flow.a.sections.find((x) => x.kind === 'table').rows };
  });

  console.log('\n4. "point 2" is point 2 on the screen');
  const SRC = [1, 2, 7, 13, 14, 20, 22, 24].map((n) => ({ n, title: `News ${n}`, module: 'competitor', signal_id: `s${n}` }));
  const turn = (typed, x = {}) => ({ typed, question: 'Compare what JSW Dulux and Kansai Nerolac Paints are doing', companies: ['JSW Dulux', 'Kansai Nerolac Paints'], places: [], ...x });
  const LONG = { status: 'answered', summary: 'Both push growth [1][2].', sources: SRC, confidence: { level: 'good', label: 'Good' }, turn: turn('compare them'), sections: [{ title: 'Summary', kind: 'points', points: [{ text: 'JSW Dulux posted 21% volume growth.', sources: [14, 22] }, { text: 'Kansai Nerolac completed the Nerofix amalgamation effective November 30, 2026.', sources: [2] }, { text: 'Punjab tax authorities penalized Kansai Nerolac.', sources: [20] }] }] };
  const short = (typed, summary) => ({ ...LONG, summary, sections: [], turn: turn(typed, { about_answer: 'reword' }) });
  const THREE = short('give me in 3 points', '- JSW Dulux takes a digital and premium-launch route. [1][7]\n\n- Kansai Nerolac is focused on sustainability reporting and its Bangladesh subsidiary. [13]\n\n- Both raise prices. [24]');
  const chat = (...t) => t.flatMap(([typed, a], k) => [{ request_id: `t${k}`, role: 'user', content: typed }, { request_id: `t${k}`, role: 'assistant', content: a.summary, ...a }]).reverse();
  async function follow(rows, typed, ai, word = null) {
    fu.useFollowUpStore({ earlierMessages: async () => rows }); let seen = ''; let given = '';
    const r = await fu.resolveFollowUp({ conversation_id: 'c', client_id: 'x', user_id: 'u', request_id: 'now', original_query: typed }, { preprocessed_query: typed, companies_named: [], places_named: [] }, { getPrompt: async () => 'P', loadClient: async () => ({ companies: [] }), isCommon: isCommonWord, askAI: async (m) => { seen = m[1].content; return JSON.stringify(ai); }, askReword: async (m) => { given = m[1].content; return word; } });
    return { ...r, seen, given };
  }
  const R3 = chat(['compare them', LONG], ['give me in 3 points', THREE]);
  const EXPLAIN = { follow_up: true, kind: 'more', question: 'Tell me more about Kansai Nerolac being focused on sustainability reporting and its Bangladesh subsidiary', parts: ['Summary 2'] };
  await check('"give me in 3 points" then "explain point 2": the AI is shown the 3 points, the full question about the 2nd is taken, and its news are read first', async () => {
    const r = await follow(R3, 'explain point 2', EXPLAIN);
    return (/- Summary 2: Kansai Nerolac is focused on sustainability/.test(r.seen) && !/Nerofix/.test(r.seen.split('Parts of the latest')[1]) && r.status === 'follow_up' && r.question === EXPLAIN.question && eq(r.pinned.map((p) => p.n), [13])) || r;
  });
  await check('"where is point 1 from?" gives the sources of that point ("Point 1"); a table or plain lines are numbered too ("row 2", "line 2")', async () => {
    const r = await follow(R3, 'where is point 1 from?', { follow_up: true, kind: 'source', parts: ['Summary 1'] });
    const t = fa.partsOf(fa.shortAnswerParts(short('as a table', '| | JSW Dulux | Kansai Nerolac |\n|---|---|---|\n| Growth | 21% volume [14] | - |\n| Tax | - | Punjab penalty [20] |')));
    const l = fa.partsOf(fa.shortAnswerParts(short('in 2 lines', 'JSW Dulux grows by volume [14]. Kansai Nerolac folds in Nerofix [2].')));
    return (eq(r.answer.sources.map((s) => s.n), [1, 7]) && /^Point 1: JSW Dulux takes/.test(r.answer.sections[0].points[0].text) && eq(t.map((p) => [p.key, p.sources]), [['Comparison row 1', [14]], ['Comparison row 2', [20]]]) && eq(l.map((p) => [p.key, p.sources]), [['Summary 1', [14]], ['Summary 2', [2]]])) || { r: r.answer, t, l };
  });
  await check('"make it shorter" twice shortens the short version; "as a table" after it is made from the whole answer', async () => {
    const words = 'Kansai Nerolac is focused on sustainability reporting, lifecycle work, raw materials and its Bangladesh subsidiary, while JSW Dulux takes a digital and premium-launch route with connected television, creators, stores, tinting machines and a new leadership team, and both of them raise prices for dealers and for industrial customers in several steps through the year';
    const rows = chat(['compare them', LONG], ['make it shorter', short('make it shorter', `${words} [1][13].`)]);
    const a = await follow(rows, 'make it shorter', { follow_up: true, kind: 'reword' }, 'JSW Dulux goes digital, Kansai Nerolac reports on sustainability, both raise prices [1][13].');
    const b = await follow(rows, 'give it as a table', { follow_up: true, kind: 'reword' }, '| a | b |\n|---|---|\n| JSW Dulux [14] | Kansai Nerolac [2] |');
    return (/connected television/.test(a.given) && !/Nerofix/.test(a.given) && /goes digital/.test(a.answer.summary) && /Both push growth/.test(b.given) && !/connected television/.test(b.given)) || { a, b };
  });
  await check('must not change: right after the long answer "explain point 2" is its Summary 2; a rewording that failed (the answer as it was) and a new question in between do not count as the short version', async () => {
    const more = { follow_up: true, kind: 'more', question: 'Tell me more about Kansai Nerolac completing the Nerofix amalgamation', parts: ['Summary 2'] };
    const a = await follow(chat(['compare them', LONG]), 'explain point 2', more);
    const b = await follow(chat(['compare them', LONG], ['give me in 3 points', short('give me in 3 points', `${FOLLOW_UP_TEXT.reword_failed}\n\nBoth push growth [1][2].`)]), 'explain point 2', more);
    const c2 = await follow(chat(['give me in 3 points', THREE], ['compare them', LONG]), 'explain point 2', more);
    return [a, b, c2].every((r) => /Summary 2: Kansai Nerolac completed the Nerofix/.test(r.seen) && r.status === 'follow_up' && eq(r.pinned.map((p) => p.n), [2])) || [a, b, c2];
  });
  await check('a short version may use ordinary forms of words ("raises", "expands", "integrates"); a new name or a new claim ("bankrupt") is still refused', () => {
    const o = 'JSW Dulux is taking a more visible expansion route, while Kansai Nerolac is more focused on integration and price increases [1][2].';
    const got = ['JSW Dulux expands; Kansai Nerolac integrates and raises prices [1][2].', 'Nippon Paint expands [1].', 'JSW Dulux is bankrupt [1].'].map((t) => fa.checkReword(o, t, 'make it shorter', isCommonWord).ok);
    return eq(got, [true, false, false]) || got;
  });
  const plan = (goal = 'competitor_analysis') => ({ requirements: [{ requirement_id: 'IR1', goal, analysis: ['compare', 'extract_facts'] }] });
  const jobs = (q, names, x = { about_a_point: true }, p = plan()) => bw.explainNotCompare({ preprocessed_query: q, ...x }, { companies: names.map((name) => ({ name })) }, p).requirements[0].analysis.join();
  await check('explaining a point is no comparison ("Kansai Nerolac completing the Nerofix amalgamation", "Tesla buying SolarCity"); a point that compares still is ("JSW and Nerolac both raise", "faster than"); an ordinary question is not touched', () => {
    const got = [jobs('Tell me more about Kansai Nerolac completing the Nerofix amalgamation', ['Kansai Nerolac Paints', 'Nerofix']), jobs('Tell me more about Tesla buying SolarCity', ['Tesla', 'SolarCity']), jobs('Tell me more about JSW Dulux and Kansai Nerolac both raising prices', ['JSW Dulux', 'Kansai Nerolac Paints']),
      jobs('Tell me more about BYD growing faster than Tesla', ['BYD', 'Tesla']), jobs("What did L'Oréal do with NVIDIA?", ["L'Oréal", 'NVIDIA'], {}), jobs('Tell me more about X buying Y', ['X', 'Y'], { about_a_point: true }, plan('comparison'))];
    return eq(got, ['extract_facts,summarise', 'extract_facts,summarise', 'compare,extract_facts', 'compare,extract_facts', 'compare,extract_facts', 'compare,extract_facts']) || got;
  });
  await check('Step 4 tells the later steps that the question is about a point (only then)', async () => {
    fu.useFollowUpStore({ earlierMessages: async () => R3 });
    const step = (typed, ai) => fu.followUpStep({ on: true, request: { conversation_id: 'c', client_id: 'x', user_id: 'u', request_id: 'now', original_query: typed }, cleaned: { preprocessed_query: typed, companies_named: [], places_named: [] }, preprocess: async (r) => ({ preprocessed_query: r.original_query, time_expressions: [] }), deps: { getPrompt: async () => 'P', loadClient: async () => ({ companies: [] }), isCommon: isCommonWord, askAI: async () => JSON.stringify(ai) } });
    const a = await step('explain point 2', EXPLAIN);
    const b = await step('and only in India', { follow_up: true, kind: 'new_question', question: 'Compare what JSW Dulux and Kansai Nerolac Paints are doing only in India' });
    return (a.cleaned.about_a_point === true && b.follow.status === 'follow_up' && !b.cleaned.about_a_point) || { a, b };
  });
  fu.useFollowUpStore(null);

  console.log('\n5. The evidence label is honest; no empty sentences');
  await check('an answer that starts with "our intelligence does not show / shows no ..." never says "Good evidence"; "shows that prices do not rise" is a real answer', () => {
    const yes = ['Our intelligence shows no competitor-specific South India activity; the only item is a tax order', 'Our intelligence does not give a total number of dealers', 'No, our intelligence does not show it', 'There is no launch in Kerala in our intelligence [1].', 'It is not clear from our intelligence whether it will'];
    const no = ['Our intelligence shows that prices do not rise', 'JSW Dulux does not plan a plant', 'Our intelligence shows Berger launched 108, which does not change prices', 'Excluding Berger, our intelligence shows four competitors'];
    return (yes.every((t) => ga.NOT_THERE_FIRST.test(t)) && !no.some((t) => ga.NOT_THERE_FIRST.test(t))) || [...yes, ...no].map((t) => [ga.NOT_THERE_FIRST.test(t), t]);
  });
  const evidence = { results: { s1: { capability: 'retrieve_data', status: 'done', output: { items: Object.entries(NEWS3).map(([id, x]) => ({ source_id: id, ...x })) } }, v1: { capability: 'validate_evidence', status: 'done', output: { status: 'sufficient', supported: 5, weak: 0, limitations: ['no risks found in our intelligence for: Regulatory and legal, Technology and cyber'], conflicts: [] } } } };
  await check('the label goes to "Some evidence: our intelligence answers only a part of this question."; a real first sentence keeps "Good evidence"', async () => {
    const a = await answerFrom(JSON.stringify({ covers_question: 'partly', answer: 'Our intelligence does not show a December launch of Berger; it added Zero VOC paints [2].', details: [] }), 'Did Berger launch a new paint in December?', evidence);
    const b = await answerFrom(JSON.stringify({ covers_question: 'yes', answer: A1, details: [] }), 'What is Berger doing?', evidence);
    return (a.confidence.level === 'some' && a.confidence.label === ANSWER_TEXT.confidence.partly && b.confidence.level === 'good') || { a: a.confidence, b: b.confidence, t: a.summary };
  });
  await check('"no risks found for ..." goes to the AI only for a heading the question names; under the answer it stays', async () => {
    const L = ['x', 'no risks found in our intelligence for: Regulatory and legal, Technology and cyber'];
    const got = [ga.risksLineForAi(L, 'What does this merger mean for us?'), ga.risksLineForAi(L, 'Are there any cyber risks for us?'), ga.risksLineForAi(L, 'What are the legal risks?')];
    const a = await answerFrom(JSON.stringify({ covers_question: 'yes', answer: A1, details: [] }), 'What do the new Berger paints mean for us?', evidence);
    const first = limitsToAi;
    await answerFrom(JSON.stringify({ covers_question: 'yes', answer: A1, details: [] }), 'Any cyber risks from the new Berger paints?', evidence);
    if (/no risks found/i.test(first) || !/no risks found in our intelligence for: Technology and cyber/i.test(limitsToAi) || !/No risks found in our intelligence for: Regulatory and legal, Technology and cyber/i.test(a.answer_text)) return { first, second: limitsToAi, t: a.answer_text };
    return eq(got, [['x'], ['x', 'no risks found in our intelligence for: Technology and cyber'], ['x', 'no risks found in our intelligence for: Regulatory and legal']]) || got;
  });
  await check('"The available our intelligence" -> "Our intelligence"; "based on limited our intelligence, and <the answer>" keeps the answer; the AI\'s own count of our items goes, the sentence stays', () => {
    const items = { 1: NEWS3.n1, 2: NEWS3.n2 };
    const b2 = { item: (n) => items[n] };
    const pts = [{ text: 'Berger launched the 108 Collection', sources: [1], code: 'P1' }, { text: 'Berger added Zero VOC paints', sources: [2], code: 'P2' }];
    const run = (t) => ga.checkSummary(t, b2, pts, 'What is Berger launching?').text;
    const got = [run('The available our intelligence does not state how many shades Berger sells [1].'), run('This answer is based on limited our intelligence, and Berger has launched the 108 Collection for homes in Mumbai [1].'), run('Our intelligence shows 14 developments at Berger, led by the 108 Collection [1].'), run('Berger sold 14 collections [1].')];
    return (got[0] === 'Our intelligence does not state how many shades Berger sells [1].' && got[1] === 'Berger has launched the 108 Collection for homes in Mumbai [1].' && got[2] === 'Our intelligence shows developments at Berger, led by the 108 Collection [1].' && got[3] === '') || got;
  });

  console.log('\n6. "How many" and "how much": the pages and news that hold the number come first');
  await check('what is asked: "how many dealers", "number of employees", two things at once, "how much is it investing"; no number asked = nothing', () => {
    const w = (q, ...n) => { const r = rn.numberAsked(q, n); return r && [r.words.join('+'), r.money]; };
    const got = [w('How many dealers does Asian Paints have?', 'Asian Paints'), w('What is the number of employees of Berger Paints?', 'Berger Paints India'), w('how many stores and charging points does Tesla have', 'Tesla'), w('How much is Birla Opus investing?', 'Birla Opus Paints'), w('What is Berger doing with its dealers?', 'Berger')];
    return eq(got, [['dealers', false], ['employees', false], ['stores+points', false], ['investing', true], null]) || got;
  });
  await check('which text gives the number: a table row, "19,352 active dealers", "1.6 lakh dealers"; not a percentage, a year, "top 10 dealers" or "dealerships"', () => {
    const t = rn.numberAsked('How many dealers does X have?', ['X']).things;
    const yes = ['b. Number of dealers/distributors to whom sales are made | 72,873 | 75,793', 'It has 19,352 active dealers', 'over 1.6 lakh dealers', 'crossed 60,000 first-time billed dealers'].map((x) => rn.givesNumberOf(x, t));
    const no = ['Sales to dealers as % of total | 99.0%', 'dealer margins fell 12%', 'In 2025 dealers were happy', 'Sales to top 10 dealers rose', 'the dealership opened 12 stores', 'Our dealers matter'].map((x) => rn.givesNumberOf(x, t));
    return (yes.every((x) => x >= 4) && yes[0] > yes[1] && no.every((x) => x === 0)) || { yes, no };
  });
  const REPORTS = { list: [{ id: 'd1', title: 'Asian Paints Annual Report FY25-26' }, { id: 'd2', title: 'Indigo paints Annual Report FY25-26' }],
    pieces: [{ id: 'talk', doc: 'd1', text: 'Our dealers are at the heart of our customer approach.' }, { id: 'count', doc: 'd1', heading: 'Concentration of sales', text: 'b. Number of dealers/distributors to whom sales are made | 72,873 | 75,793' }, { id: 'indigo', doc: 'd2', text: 'It has 19,352 active dealers.' }], finds: (p) => p.id === 'talk' };
  const search = async (q, companies, st, x = {}) => {
    off(); wt.useCustomSources(true); wt.useAi(async () => '{}'); wt.usePrompts(async () => 'x'); wt.useStore(st);
    const run = await wt.runWorkflow({ status: 'approved', batches: [['T1']] }, { ai_budget: 5, tasks: [{ task_id: 'T1', capability: 'retrieve_data', inputs: { query: q, companies }, depends_on: [] }] }, asked(q, { companies: named(...companies), ...x }), { client_id: 'C1' });
    return run.results.T1.output.items.map((it) => (it.module === 'custom' ? it.source_id.replace('custom:', '') : it.signal_id));
  };
  await check('"How many dealers does Asian Paints have?": the page with 72,873 is read first, before news closer by meaning (never another company\'s page, nor one of a document that names no company)', async () => {
    const got = await search('How many dealers does Asian Paints have?', ['Asian Paints'], store([], REPORTS));
    const news = await search('How many dealers does Asian Paints have?', ['Asian Paints'], store([{ id: 'n1', title: 'Asian Paints meets its dealers', text: 'Asian Paints met its dealers in Goa.', company: 'Asian Paints', score: 0.9 }], REPORTS));
    const more = { ...REPORTS, list: [{ id: 'd0', title: 'Dealer survey 2026' }, ...REPORTS.list], pieces: [{ id: 'survey', doc: 'd0', text: 'Number of dealers asked by Asian Paints and others | 5,000 | 4,000' }, ...REPORTS.pieces] };
    const survey = await search('How many dealers does Asian Paints have?', ['Asian Paints'], store([], more));
    return (eq(got, ['count', 'talk']) && eq(news, ['count', 'n1', 'talk']) && eq(survey, ['count', 'talk'])) || { got, news, survey };
  });
  await check('must not change: no number asked; the usual search already has the page; the lookup fails; no document of the company', async () => {
    const got = [await search('What does Asian Paints do with its dealers?', ['Asian Paints'], store([], REPORTS)), await search('How many dealers does Asian Paints have?', ['Asian Paints'], store([], { ...REPORTS, finds: (p) => p.doc === 'd1' })),
      await search('How many dealers does Asian Paints have?', ['Asian Paints'], store([], REPORTS, { matchCustomPieces: async () => { throw new Error('down'); } })), await search('How many dealers does JSW Dulux have?', ['JSW Dulux'], store([], REPORTS))];
    return eq(got, [['talk'], ['talk', 'count'], ['talk'], []]) || got;
  });
  // 40 news about design studios are closer by meaning; the investment names the company "Birla Opus"
  const OPUS = [...Array.from({ length: 40 }, (_, i) => ({ id: `b${i}`, title: `Birla Opus Paints update number ${i}`, text: `Birla Opus Paints opened design studio ${i}.`, company: 'Birla Opus Paints', score: 0.8 })),
    { id: 'inv', title: 'Birla Opus enters India decorative coatings at scale', text: 'Birla Opus committed approximately ₹10,000 crore upfront to build a large-scale coatings operation.', company: 'Birla Opus', score: 0.5, date: '2026-07-16' },
    { id: 'rev', title: 'Birla Opus Paints reports H1 revenue', text: 'Birla Opus Paints reported Rs 2,999 crore of revenue.', company: 'Birla Opus Paints', score: 0.4 }, { id: 'cci', title: 'Birla Opus Paints parent upheld in CCI investigation order', text: 'The court upheld the order.', company: 'Birla Opus Paints', score: 0.45 }];
  await check('"How much is Birla Opus investing?": the news with an amount of money come first, the closest to the question on top (also when they write the name shorter); "investigation" is not "investing"', async () => {
    const got = await search('How much is Birla Opus investing?', ['Birla Opus Paints'], store(OPUS));
    return (eq(got.slice(0, 2), ['inv', 'rev']) && got.length === 20 && got[2] !== 'cci') || got;
  });
  await check('"How many" in the news: the newest news with the number first; other industry: "How many branches does Meridian Bank have?"', async () => {
    const bank = [...Array.from({ length: 30 }, (_, i) => ({ id: `m${i}`, title: `Meridian Bank note ${i}`, text: 'Meridian Bank held a meeting.', company: 'Meridian Bank', score: 0.9 })), { id: 'old', title: 'Meridian Bank report', text: 'Meridian Bank runs 410 branches.', company: 'Meridian Bank', score: 0.3, date: '2026-01-05' }, { id: 'new', title: 'Meridian Bank results', text: 'Meridian Bank now has 432 branches.', company: 'Meridian Bank', score: 0.3, date: '2026-10-05' }];
    const got = await search('How many branches does Meridian Bank have?', ['Meridian Bank'], store(bank), { client: client('Harbour Bank', 'Banking', ['Meridian Bank'], 'Singapore') });
    return eq(got.slice(0, 2), ['new', 'old']) || got.slice(0, 4);
  });
  await check('must not change: "What is Birla Opus doing?" and a share asked ("how much market share") keep the usual order', async () => {
    const got = [await search('What is Birla Opus doing?', ['Birla Opus Paints'], store(OPUS)), await search('How much market share does Birla Opus have?', ['Birla Opus Paints'], store(OPUS))];
    return got.every((g) => g.length === 20 && !g.includes('inv') && !g.includes('rev')) || got.map((g) => g.slice(0, 4));
  });

  console.log('\n7. Top companies of the client\'s own market, from the uploaded reports');
  const list7 = [['a', 'Asian Paints Annual Report FY25-26'], ['x', 'ICICI Direct: Asian Paints Q3 FY26 Results Report'], ['b', 'Berger Paints Annual Report FY 25-26'], ['n', 'Nerolac Paints Annual Report FY 25-26'], ['j', 'JSW Dulux Annual Report FY26'], ['i', 'Indigo paints Annual Report FY25-26']].map(([id, title]) => ({ id, title }));
  const pieces7 = [['a1', 'a', 'Notes', 'Consolidated\n(₹ in Crores)\n2025-26 | 2024-25\nRevenue from operations | 35,583.54 | 33,905.62\nPlan for 2027-28: revenue of 45,000.75 crore'], ['x1', 'x', 'Outlook', 'Revenue FY28E | 43,039.1 crore'], ['b1', 'b', 'Consolidated Statement of Profit and Loss', 'For the year ended March 31, 2026 | March 31, 2025\n- in Crores\nRevenue from operations | 35 | 11,880.25 | 11,544.71\nDividend of Rs. 3.8'],
    ['n1', 'n', 'Financials', 'Revenue from operations for the year 2025-26 aggregated to ` 7,739.23 Crores (INR). Consolidated revenue of the half year ended March 31, 2026: 4,100.55 Crores.'], ['j1', 'j', 'Notes to Consolidated Financial Statements', 'for the year ended 31 March 2026 (₹ in million)\nRevenue from operations | 35,804 | 40,429'], ['i1', 'i', 'Highlights', 'Year 2025-26\n₹1,40,501.68\nLakhs\nRevenue from operations\n₹25,477.19']].map(([id, doc, heading, text]) => ({ id, doc, heading, text }));
  const V = { 'Asian Paints': [['35,583.54', 'crore', '2025-26', 'consolidated'], ['33,905.62', 'crore', '2024-25', 'consolidated']], 'Berger Paints India': [['11,880.25', 'crore', 'year ended March 31, 2026', 'consolidated'], ['11,544.71', 'crore', 'year ended March 31, 2025', 'consolidated']], 'Kansai Nerolac Paints': [['7,739.23', 'crore', '2025-26', '']], 'JSW Dulux': [['35,804', 'none', 'year ended 31 March 2026', 'consolidated']], 'Indigo Paints': [['1,40,501.68', 'lakh', '2025-26', 'consolidated']] };
  // the AI copies the numbers of the documents it is shown
  const copies = (t, extra = []) => ({ rows: [...t.split('DOCS')[1].matchAll(/\[(\d+)\] ([^:\n]+):/g)].flatMap(([, n, name]) => (V[name] || []).map(([value, scale, period, basis]) => ({ company: name, measure: `Revenue from operations ${basis}`.trim(), period, period_kind: 'year', value, scale, currency: 'INR', source: Number(n), metric: 'revenue', main: true }))).concat(extra) });
  async function top(q, x = {}, { docs = { list: list7, pieces: pieces7 }, ai = copies, budget = 12, over = {}, sec = false } = {}) {
    off(); wt.useCustomSources(true); wt.useReportRanking(true); wt.useSecSources(sec); wt.useStore(store([], { ...docs, finds: () => false }, over));
    // (the ranking's own prompt, v289, is not there: the prompt of the document charts does it as before;
    // the own prompt is tested in testNumbersAndPeriods.js)
    wt.usePrompts(async (id) => (id === 'dynamic_rag_report_number_v1' ? null : `${id} {{question}} {{points}} DOCS {{documents}} LIMITS {{limits}}`)); let calls = 0; let answerCalls = 0; let toAi = '';
    wt.useAi(async (m) => { const t = m[0].content; if (/^dynamic_rag_doc_chart/.test(t)) { calls += 1; toAi = t; return JSON.stringify(ai(t)); } answerCalls += 1; return '{}'; });
    const u = asked(q, { industries: ['paint'], ...x });
    const wf = { ai_budget: budget, tasks: [{ task_id: 'T1', capability: 'retrieve_data', inputs: { query: 'x', modules: ['competitor'] }, depends_on: [] }] };
    const run = await wt.runWorkflow({ status: 'approved', batches: [['T1']] }, wf, u, { client_id: 'C1' });
    return { run, u, wf, calls, toAi, answerCalls: () => answerCalls, r: run.report_ranking || null, short: (run.report_ranking ? run.report_ranking.rows : []).map((y) => `${y.company} ${y.money}`) };
  }
  const five = ['Asian Paints ₹35,583.54 crore', 'Berger Paints India ₹11,880.25 crore', 'Kansai Nerolac Paints ₹7,739.23 crore', 'JSW Dulux ₹3,580.4 crore', 'Indigo Paints ₹1,405.02 crore'];
  await check('"top 5 paint companies": the client and its competitors by the full-year revenue of their own reports, in one unit (lakh and million turned into crore), one AI call; who has no number is named', async () => {
    const t = await top('top 5 paint companies');
    return (eq(t.short, five) && t.calls === 1 && t.r.title === 'Top 5 paint companies by revenue' && t.r.notes.some((n) => /Not ranked.*Birla Opus Paints/.test(n)) && t.run.ai.used === 1) || { s: t.short, r: t.r, n: t.run.notes };
  });
  await check('the answer: the ranking table first, a bar chart with the same numbers, each citing its report, "Good evidence", and no second AI call when there is nothing else to say', async () => {
    const t = await top('top 5 paint companies in India', { places: ['India'] });
    const a = await ga.generateAnswer(t.run, t.wf, t.u, { request_id: 'r', original_query: t.u.question_text }, { save: false, detailed: true });
    const ch = a.charts && a.charts[0];
    return (a.sections[0].title === 'Top 5 paint companies by revenue' && /\| 1 \| Asian Paints {2}\| ₹35,583\.54 crore \[1\] \|/.test(a.answer_text) && ch.kind === 'bar' && eq(ch.series[0].values, [35583.54, 11880.25, 7739.23, 3580.4, 1405.02]) && ch.unit === 'INR crore' && ch.note === 'Full financial years that ended in 2026.'
      && a.sources.length === 5 && /Annual Report/.test(a.sources[0].title) && a.confidence.label === ANSWER_TEXT.report_ranking_confidence && /^By full-year revenue, the largest paint companies in our intelligence are Asian Paints/.test(a.summary) && t.answerCalls() === 0) || { t: a.answer_text, c: a.charts, n: t.answerCalls() };
  });
  await check('code guards: a forecast year, a number not in the report, a broker\'s note and a half year are never used; an earlier year only when asked', async () => {
    const bad = (t) => copies(t, [{ company: 'Asian Paints', measure: 'Revenue consolidated', period: '2027-28', period_kind: 'year', value: '43,039.1', scale: 'crore', source: 1, metric: 'revenue', main: true }, { company: 'Asian Paints', measure: 'Revenue consolidated', period: '2027-28', period_kind: 'year', value: '45,000.75', scale: 'crore', source: 1, metric: 'revenue', main: true }, { company: 'Berger', measure: 'Revenue consolidated', period: '2025-26', period_kind: 'year', value: '99,999', scale: 'crore', source: 2, metric: 'revenue', main: true }, { company: 'Kansai Nerolac', measure: 'Revenue consolidated', period: 'half year ended March 31, 2026', period_kind: 'half', value: '4,100.55', scale: 'crore', source: Number((t.split('DOCS')[1].match(/\[(\d+)\] Kansai Nerolac Paints:/) || [])[1]), metric: 'revenue', main: true }]);
    const a = await top('top 5 paint companies', {}, { ai: bad });
    const b = await top('top 5 paint companies in 2025', { time: { from: '2025-01-01', to: '2025-12-31', ranges: [] } });
    const d = await top('top 5 paint companies in 2026', { time: { from: '2026-01-01', to: '2026-12-31', ranges: [] } });
    return (eq(a.short, five) && eq(b.short, ['Asian Paints ₹33,905.62 crore', 'Berger Paints India ₹11,544.71 crore']) && /full financial year that ended in 2025\?/.test(b.toAi) && eq(d.short, five) && /latest full financial year\?/.test(d.toAi)) || { a: a.short, b: b.short, d: d.short };
  });
  await check('"top 10" says how many we have; "except Berger" leaves Berger out; "our largest competitors" leaves the client out; "smallest" starts from the smallest', async () => {
    const a = await top('Top 10 paint companies'); const b = await top('top 5 paint companies except Berger', { excluded: { places: [], companies: ['Berger Paints India'], other: [] } });
    const d = await top('Who are our largest competitors?', { all_competitors: true }); const e = await top('smallest paint companies');
    return (a.r.notes.some((n) => /^10 were asked; .* of 5\.$/.test(n)) && b.short.length === 4 && !b.short.some((x) => /Berger/.test(x)) && d.short.length === 4 && /^Berger/.test(d.short[0]) && /^Indigo/.test(e.short[0]) && /^Smallest/.test(e.r.title)) || { a: a.r && a.r.notes, b: b.short, d: d.short, e: e.short };
  });
  await check('no ranking, the answer as before: another industry, another country, another measure ("by market share"), too few reports, no AI call left, a failed AI call, not a question for top companies', async () => {
    const got = [await top('Top 10 pharma companies', { industries: ['pharma'] }), await top('top 5 paint companies in Germany', { places: ['Germany'] }), await top('top 5 paint companies by market share', { metrics: ['market share'] }), await top('top 5 paint companies', {}, { docs: { list: list7.slice(0, 2), pieces: pieces7 } }),
      await top('top 5 paint companies', {}, { budget: 1 }), await top('top 5 paint companies', {}, { ai: () => { throw new Error('down'); } }), await top('What are the top risks in the paint industry?')];
    return got.every((t) => t.r === null && !('report_ranking' in t.run)) || got.map((t) => [t.u.question_text, t.short]);
  });
  await check('other industries work the same: a cosmetics client in France in euros; a client in the US keeps the SEC ranking (this one is not made)', async () => {
    const docs = { list: [{ id: 'l', title: 'Vellure Annual Report 2025' }, { id: 'm', title: 'Maison Dorée Annual Report 2025' }], pieces: [{ id: 'l1', doc: 'l', heading: 'Consolidated income statement', text: 'for the year ended 31 December 2025 (€ in million)\nRevenue | 4,120 | 3,980' }, { id: 'm1', doc: 'm', heading: 'Consolidated income statement', text: 'for the year ended 31 December 2025 (€ in million)\nRevenue | 9,750 | 9,400' }] };
    const ai = (t) => ({ rows: [...t.split('DOCS')[1].matchAll(/\[(\d+)\] ([^:\n]+):/g)].map(([, n, name]) => ({ company: name, measure: 'Revenue consolidated', period: '2025', period_kind: 'year', value: /Dor/.test(name) ? '9,750' : '4,120', scale: 'million', source: Number(n), metric: 'revenue', main: true })) });
    const x = { client: client('Vellure', 'Cosmetics', ['Maison Dorée'], 'France'), industries: ['cosmetics'] };
    const a = await top('top cosmetics companies', x, { docs, ai });
    const secIn = require('../modules/dynamicRag/secInChat');
    const us = { ...x, client: { ...x.client, country: 'United States' } };
    const b = await top('top cosmetics companies', us, { docs, ai, sec: true, over: {} });
    return (eq(a.short, ['Maison Dorée €9,750 million', 'Vellure €4,120 million']) && secIn.secFitsClient(asked('top cosmetics companies', us)) && b.r === null && b.calls === 0) || { a: a.short, b: b.short, n: a.run.notes };
  });

  wt.useStore(null); wt.useAi(null); wt.usePrompts(null); wt.useCustomSources(null); wt.useSecSources(null); wt.useReportRanking(null);
  console.warn = quiet;
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
