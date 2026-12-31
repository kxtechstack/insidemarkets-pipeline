/**
 * scripts/testNumbersAndPeriods.js
 *
 * 31 Dec, Round 2 again: the answers Sneha got after the first fixes. What was still
 * wrong; each is fixed by a general rule, tested here for several industries:
 *   1. "How many dealers": the page was read, but its number stands in a bare table row
 *   2. "top 5": one company missing, one company's number for the company alone
 *   3. "Compare the yearly revenue of A, B, C and D": "not covered", although the
 *      reports have all four numbers
 *   4. "between 1 and 15 December": read as the one day 15 December, and a finished period
 *      showed only its last days; headings lost; a name cut
 *   5. "compare them": wrong source numbers, "no comparison table" under a table, the
 *      news of the two answers above not used
 *   6. "give me in 5 points", "explain point 2 in detail"
 *   7. "several sources support" over one source
 * Fake data and a fake AI only: no database, no cost.
 *
 *   node scripts/testNumbersAndPeriods.js
 */
'use strict';
process.env.SUPABASE_URL = process.env.SUPABASE_URL || 'http://localhost:1';
process.env.SUPABASE_KEY = process.env.SUPABASE_KEY || 'test';
const wt = require('../modules/dynamicRag/runWorkflow');
const ga = require('../modules/dynamicRag/generateAnswer');
const da = require('../modules/dynamicRag/detailedAnswer');
const fu = require('../modules/dynamicRag/followUp');
const fa = require('../modules/dynamicRag/followUpAnswer');
const uq = require('../modules/dynamicRag/understandQuery');
const pq = require('../modules/dynamicRag/preprocessQuery');
const bw = require('../modules/dynamicRag/buildWorkflow');
const rn = require('../modules/dynamicRag/reportNumbers');
const { MODULE_IDS, ANSWER_TEXT } = require('../modules/dynamicRag/chatConfig');
const { isCommonWord } = wt;

let pass = 0; let fail = 0;
async function check(name, fn) {
  let r;
  try { r = await fn(); } catch (e) { r = e.stack; }
  if (r === true) { pass += 1; console.log(`  PASS  ${name}`); } else { fail += 1; console.log(`  FAIL  ${name}\n        got: ${JSON.stringify(r).slice(0, 1500)}`); }
}
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const quiet = console.warn; console.warn = () => {};   // (a chart that cannot be drawn here is only a warning)

// ── fake news in the Competitive Radar table, fake uploaded reports ──────
const row = (n) => ({ id: n.id, client_id: 'C1', signal_title: n.title, summary: n.text, organization: n.company, status: 'verified', event_date: n.date || '2026-12-01', country: n.country || 'India', impact_level: n.impact || null });
const like = (p) => new RegExp(p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/_/g, '.'), 'i');
const js = (r) => new RegExp(r.replace(/\\m|\\M/g, '\\b'), 'is');
function store(news = [], docs = {}, over = {}) {
  const rows = news.map(row);
  const pieces = docs.pieces || [];
  const list = docs.list || [];
  const hit = (p, extra = {}) => ({ score: 1, meaningScore: 0.5, wordPlace: null, sourceId: `s-${p.doc}`, documentId: p.doc, sourceName: (list.find((d) => d.id === p.doc) || {}).title, title: 'x', heading: p.heading || null, pageFrom: 1, pageTo: 1, pieceNo: p.no || 1, pieceId: p.id, sourceType: 'pdf', fileType: 'pdf', text: p.text, url: null, publishedAt: null, ...extra });
  const piece = (p, k) => ({ id: p.id, document_id: p.doc, source_id: `s-${p.doc}`, piece_no: p.no || k + 1, page_from: 1, page_to: 1, heading: p.heading || null, text: p.text });
  return {
    embed: async () => [0.1],
    searchPieces: async ({ moduleIds, limit, offset = 0, only }) => ({ dates_in_search: false, pieces: !moduleIds.includes(MODULE_IDS.competitor) ? [] : rows.filter((r) => !only || only.pointIds.includes(r.id))
      .map((r) => ({ id: r.id, score: 0.5, payload: { client_id: 'C1', module_id: MODULE_IDS.competitor, change_id: r.id } })).slice(offset, offset + limit) }),
    readTagged: async (table, { column, patterns, regex, limit }) => (table !== 'competitor_changes' ? [] : rows.filter((r) => (regex ? js(regex).test(String(r[column] || '')) : (patterns || []).some((p) => like(p).test(String(r[column] || ''))))).slice(0, limit).map((r) => r.id)),
    readRows: async (table, col, ids) => (table === 'competitor_changes' ? rows.filter((r) => ids.includes(r.id)) : []),
    readRecent: async (table, { from, to, limit, offset }) => (table !== 'competitor_changes' ? [] : rows.filter((r) => (!from || r.event_date >= from) && (!to || r.event_date <= to)).sort((a, b) => b.event_date.localeCompare(a.event_date)).slice(offset, offset + limit)),
    readActiveTrends: async () => new Map(), readCards: async () => new Map(),
    readCustomDocuments: async () => list.map((d) => ({ ...d, source_id: `s-${d.id}` })),
    searchCustom: async ({ question, sourceIds }) => ({ wordSearch: 'on', results: pieces.filter((p) => !sourceIds || sourceIds.includes(`s-${p.doc}`)).filter((p) => (docs.finds ? docs.finds(p, question) : true)).slice(0, 10).map((p) => hit(p)) }),
    matchCustomPieces: async ({ documentIds, regexes }) => pieces.map(piece).filter((p) => documentIds.includes(p.document_id) && regexes.every((r) => js(r).test(p.text))),
    readCustomHits: async ({ ids }) => pieces.filter((p) => ids.includes(p.id)).map((p) => hit(p, { meaningScore: null })),
    readCustomCovers: async ({ documentIds }) => documentIds.map((d) => ({ document_id: d, text: (list.find((x) => x.id === d) || {}).title })),
    readCustomPieces: async ({ documentIds, pieceNos }) => pieces.map(piece).filter((p) => documentIds.includes(p.document_id) && pieceNos.includes(p.piece_no)),
    ...over,
  };
}
const client = (company_name, industry, competitors, country = 'India') => ({ company_name, industry, competitors, country });
const PAINT = client('Asian Paints', 'Paints & Coatings', ['Berger Paints India', 'Birla Opus Paints', 'Indigo Paints', 'JSW Dulux', 'Kansai Nerolac Paints']);
const named = (...n) => n.map((name) => ({ name, matched: { name, type: 'competitor' } }));
const asked = (q, x = {}) => ({ question_typed: q, question_text: q, companies: [], places: [], industries: [], products: [], topics: [], metrics: [], today: '2026-12-31', client: PAINT, ...x });
const T = (id, capability, inputs, ...depends_on) => ({ task_id: id, capability, inputs, depends_on });
async function runIt(q, u, tasks, st, { ai = async () => '{}', prompts = async (id) => `${id}\n{{evidence}}`, request = {}, custom = true, reports = false, sec = false, budget = 12, answer = false } = {}) {
  wt.useCustomSources(custom); wt.useSecSources(sec); wt.useReportRanking(reports); wt.useStore(st); wt.usePrompts(prompts); wt.useAi(async (m) => ai(m[0].content));
  const wf = { ai_budget: budget, tasks };
  const batches = []; const done = new Set();
  while (done.size < tasks.length) { const b = tasks.filter((t) => !done.has(t.task_id) && t.depends_on.every((d) => done.has(d))).map((t) => t.task_id); if (!b.length) break; batches.push(b); b.forEach((x) => done.add(x)); }
  const run = await wt.runWorkflow({ status: 'approved', batches }, wf, u, { client_id: 'C1', ...request });
  return { run, a: answer ? await ga.generateAnswer(run, wf, u, { request_id: 'r', original_query: q }, { save: false, detailed: true }) : null };
}

(async () => {
  // ═══════════════════════════════════════════════════════════════════════
  console.log('\n1. The number asked stands in a table row of a page');
  const things = (q, ...n) => rn.numberAsked(q, n).things;
  const DEALERS = '8. Number of days of accounts payables\ntrading houses\nParameter | Metrics | FY 2025-26 | FY 2024-25\nConcentration of | a. Sales to dealer/distributors as % of total sales | 99.0% | 99.0%\n2\nSales\nb. Number of dealers/distributors to whom sales are made | 72,873 | 75,793\nc. Sales to top 10 dealers/distributors as % of total sales to dealers/ | 0.9% | 0.9%';
  await check('the row is said in words with the year of each column; no heading over the columns: no year is claimed; other rows (percentages, "top 10") are not taken', () => {
    const t = things('How many dealers does Asian Paints have?', 'Asian Paints');
    const a = rn.numberRows(DEALERS, t); const b = rn.numberRows(DEALERS.replace('Parameter | Metrics | FY 2025-26 | FY 2024-25\n', ''), t);
    return (a.length === 1 && a[0].text === 'Number of dealers/distributors to whom sales are made: 72,873 in FY 2025-26, 75,793 in FY 2024-25' && b.length === 1 && !b[0].years.length && /72,873 in the first column of the table, then 75,793$/.test(b[0].text)) || { a, b };
  });
  await check('other industries and other tables: stores, permanent employees, beds; a row about something else ("Store managers", "Employees trained | 80%") is not the number', () => {
    const got = [rn.numberRows('Particulars | FY26 | FY25\nStores | 1,204 | 1,100\nStore managers | 88 | 80', things('How many stores does Meridian have?', 'Meridian')), rn.numberRows('Particulars | March 31, 2026 | March 31, 2025\nNo. of permanent employees | 9,482 | 9,101\nEmployees trained | 80% | 70%', things('What is the number of employees of Berger?', 'Berger')),
      rn.numberRows('Hospital | 2025\nTotal number of beds | 14,300', things('how many beds does Apex Care have', 'Apex Care')), rn.numberRows('Our stores are the heart of our business.', things('How many stores does Meridian have?', 'Meridian'))].map((r) => r.map((x) => x.text));
    return eq(got, [['Stores: 1,204 in FY26, 1,100 in FY25'], ['No. of permanent employees: 9,482 in 2026, 9,101 in 2025'], ['Total number of beds: 14,300 in 2025'], []]) || got;
  });
  await check('the whole number before a part of it ("Number of employees" before "Number of women employees"); a share of the thing is not its number; columns that do not line up with the years: no year is claimed', () => {
    const t = things('How many employees does Berger have?', 'Berger');
    const a = rn.numberRows('Item | FY26 | FY25\nNumber of women employees | 2,310 | 2,080\nNumber of employees | 9,482 | 9,101', t).map((r) => r.label);
    const b = rn.numberRows('Item | FY26 | FY25\nNumber of employees as % of all workers | 42 | 40', t);
    const c = rn.numberRows('Region | 2025\nNumber of employees | 1,100 | 2,200 | 3,300', t);
    return (eq(a, ['Number of employees', 'Number of women employees']) && !b.length && c.length === 1 && !c[0].years.length) || { a, b, c };
  });
  await check('dots that lead to the number ("Number of employees ......... | 9,482") do not hide it', () => {
    const line = `Item | FY26 | FY25\nNumber of employees${'.'.repeat(130)} | 9,482 | 9,101`;
    const t = things('How many employees does Berger have?', 'Berger');
    return (rn.numberRows(line, t)[0].text === 'Number of employees: 9,482 in FY26, 9,101 in FY25' && rn.givesNumberOf(line, t) === 6 && js(rn.databasePattern(t)).test(line)) || rn.numberRows(line, t);
  });
  const LONG_PAGE = `${'The company works closely with its partners across the country and trains them every year. '.repeat(40)}\n${DEALERS}`;
  const REPORT = { list: [{ id: 'd1', title: 'Asian Paints Annual Report FY25-26' }], pieces: [{ id: 'talk', doc: 'd1', text: 'Our dealers are at the heart of our customer approach.' }, { id: 'count', doc: 'd1', heading: 'Concentration of sales', text: LONG_PAGE }], finds: (p) => p.id === 'talk' };
  const facts = (list) => async (t) => { if (!/extract_facts/.test(t)) return '{}'; facts.seen = t; const code = (t.match(/\[(S\d+)\][^\n]*Concentration of sales/) || [])[1]; return JSON.stringify({ facts: list(code) }); };
  const dealers = (st, ai, q = 'How many dealers does Asian Paints have?', who = 'Asian Paints', x = {}) => runIt(q, asked(q, { companies: named(who), ...x }), [T('T1', 'retrieve_data', { query: 'dealers', companies: [who] }), T('T2', 'extract_facts', { what_to_find: ['dealers'], evidence: ['T1.output'] }, 'T1')], st, { ai });
  // the page as it is in her data: 283 letters, no years; its heading stands in the piece before
  const CUT = 'trading houses\nConcentration of | a. Sales to dealer/distributors as % of total sales | 99.0% | 99.0%\n2\nSales\nb. Number of dealers/distributors to whom sales are made | 72,873 | 75,793\nc. Sales to top 10 dealers/distributors as % of total sales to dealers/ | 0.9% | 0.9%\ndistributors';
  const HEAD = 'Provide details of concentration of purchases and sales with trading houses, dealers, and related parties along with loans and investments, in the following format:\nParameter | Metrics | FY 2025-26 | FY 2024-25\nConcentration of | a. Purchases from trading houses as % of total purchases | 2.5% | 2.7%\nb. Number of trading houses where purchases are made from | 45 | 50';
  await check('a table cut in pieces: the years come from the piece before; a paragraph between them, or no such piece: the number is said without a year', async () => {
    const t = things('How many dealers does Asian Paints have?', 'Asian Paints');
    const unit = [rn.numberRows(CUT, t, `${HEAD}\nNumber of dealers in the pilot | 120 | 90`), rn.numberRows(CUT, t, `${HEAD}\nThe company also runs a programme for its painters and contractors in every state of the country since many years.`), rn.numberRows(CUT, t)].map((r) => r.map((x) => x.years.join()).join('/'));
    const go = async (pieces, over) => { const r = await dealers(store([], { list: [{ id: 'd1', title: 'Asian Paints Annual Report FY25-26' }], pieces, finds: (p) => p.id === 'talk' }, over), facts(() => [])); return r.run.results.T2.output.findings.map((f) => f.text); };
    const PAGES = [{ id: 'talk', doc: 'd1', no: 12, text: 'Our dealers are at the heart of our customer approach.' }, { id: 'head', doc: 'd1', no: 1357, text: HEAD }, { id: 'count', doc: 'd1', no: 1358, heading: 'Concentration of sales', text: CUT }];
    const got = [await go(PAGES), await go(PAGES.filter((p) => p.id !== 'head')), await go(PAGES, { readCustomPieces: async () => { throw new Error('down'); } })];
    const without = ['Asian Paints, number of dealers/distributors to whom sales are made: 72,873 and 75,793 (the page does not say which year each is for)'];
    return (eq(unit, ['FY 2025-26,FY 2024-25', '', '']) && eq(got, [['Asian Paints, number of dealers/distributors to whom sales are made: 72,873 in FY 2025-26 and 75,793 in FY 2024-25'], without, without])) || { unit, got };
  });
  await check('"How many dealers": the AI reads the number in words on top of the page (also when the row is far down a long page); it writes no fact with it: code adds the fact', async () => {
    const { run } = await dealers(store([], REPORT), facts(() => []));
    const f = run.results.T2.output.findings;
    return (/A table on this page gives: Number of dealers\/distributors to whom sales are made: 72,873 in FY 2025-26, 75,793 in FY 2024-25\./.test(facts.seen) && f.length === 1 && f[0].text === 'Asian Paints, number of dealers/distributors to whom sales are made: 72,873 in FY 2025-26 and 75,793 in FY 2024-25' && eq(f[0].sources, ['custom:count'])) || { f, seen: String(facts.seen).slice(0, 600) };
  });
  await check('the AI has the number itself: nothing is added; another industry (a bank\'s branches) works the same', async () => {
    const a = (await dealers(store([], REPORT), facts((c) => [{ about: 'dealers', text: 'Asian Paints sells through 72,873 dealers and distributors in FY 2025-26.', sources: [c] }]))).run.results.T2.output.findings;
    const bank = { list: [{ id: 'b1', title: 'Meridian Bank Annual Report 2025' }], pieces: [{ id: 'x', doc: 'b1', text: 'Our branches serve every town.' }, { id: 'br', doc: 'b1', heading: 'Concentration of sales', text: 'Network | 2025 | 2024\nNumber of branches | 432 | 410' }], finds: (p) => p.id === 'x' };
    const b = (await dealers(store([], bank), facts(() => []), 'How many branches does Meridian Bank have?', 'Meridian Bank', { client: client('Harbour Bank', 'Banking', ['Meridian Bank'], 'Singapore') })).run.results.T2.output.findings;
    return (a.length === 1 && /^Asian Paints sells/.test(a[0].text) && b.length === 1 && b[0].text === 'Meridian Bank, number of branches: 432 in 2025 and 410 in 2024') || { a, b };
  });
  await check('must not change: no number asked, or no such row: the pages and the facts are as before', async () => {
    const a = await dealers(store([], REPORT), facts(() => []), 'What does Asian Paints do with its dealers?');
    const b = await dealers(store([], { ...REPORT, pieces: [{ id: 'talk', doc: 'd1', text: 'Asian Paints has over 1.6 lakh dealers.' }] }), facts(() => []));
    const text = (r) => r.run.results.T1.output.items.map((it) => it.text).join(' ');
    return (!/A table on this page/.test(text(a)) && !/A table on this page/.test(text(b)) && !a.run.results.T2.output.findings.length && !b.run.results.T2.output.findings.length) || { a: text(a).slice(0, 300), b: text(b) };
  });

  // ═══════════════════════════════════════════════════════════════════════
  console.log('\n2. The full-year number of each company, from its own report');
  const list = [['a', 'Asian Paints Annual Report FY25-26'], ['b', 'Berger Paints Annual Report FY 25-26'], ['n', 'Nerolac Paints Annual Report FY 25-26'], ['j', 'JSW Dulux Annual Report FY26'], ['i', 'Indigo paints Annual Report FY25-26']].map(([id, title]) => ({ id, title }));
  const pieces = [['a1', 'a', 'Notes to the Consolidated Financial Statements', '(₹ in Crores)\nYear | Year\n2025-26 | 2024-25\nRevenue from sale of products | 35,416.25 | 33,626.82\nOther operating revenue | 67.17 | 108.26\nTotal revenue from operations | 35,583.54 | 33,905.62'], ['a2', 'a', 'Notes', 'to the Standalone Financial Statements for the year ended 31 March 2026\n(₹ in Crores)\n2025-26 | 2024-25\nTotal revenue from operations | 30,769.48 | 29,552.65'],
    ['b1', 'b', 'Consolidated Statement of Profit and Loss', '- in Crores\nYear ended | Year ended\nNotes | March 31, 2026 | March 31, 2025\nRevenue from operations | 35 | 11,880.25 | 11,544.71\nDividend of Rs. 3.8'], ['b2', 'b', 'Standalone Statement of Profit and Loss', '- in Crores\nNotes | March 31, 2026 | March 31, 2025\nRevenue from operations | 34 | 10,420.10 | 10,169.22'],
    // (the pages of her data: the company alone 7,739.23, the whole group 8,051.91, a long line of dots before each number)
    ['n1', 'n', 'Financials', 'Particulars | FY 2025-26 | FY 2024-25\nRevenue from Operations | 7,739.23 | 7,496.71\nLess: Interest | 18.41 | 15.09'], ['n2', 'n', 'Current Liabilities', `Standalone Statement of Profit and Loss for the year ended 31 March 2026\n- in Crores\nNote | Year ended | Year ended\nst | st\n31 March, 2026 | 31 March, 2025\nIncome\nRevenue from Operations${'.'.repeat(61)} | 29 | 7739.23 | 7496.71`],
    ['n3', 'n', 'Notes to the Consolidated Financial Statements', `st\nfor the year ended 31 March, 2026\n27. Revenue from Operations\n- in Crores\nYear ended | Year ended\nst | st\n31 March, 2026 | 31 March, 2025\nSales ${'.'.repeat(86)} | 8,983.39 | 8,737.33\nTotal Sale of Products ${'.'.repeat(58)} | 8,022.65 | 7,787.04\n29.26 | 35.93\nRevenue from Operations ${'.'.repeat(52)} | 8,051.91 | 7,822.97`],
    // (the group number of JSW: a page that names no year, behind many pages that look better)
    ['j1', 'j', 'Notes to Consolidated Financial Statements', `Refund liabilities | (12,172) | (10,915)\nRevenue from operations ${'.'.repeat(60)} | 35,804 | 40,429`],
    ...Array.from({ length: 8 }, (_, k) => [`jf${k}`, 'j', 'Plants', `Revenue from operations of plant ${k} in 2025-26 | 1,1${k}0.5 | 1,0${k}0.5`]), ['j2', 'j', 'Performance in the year of transformation', 'In 2025-26, on a standalone basis, revenue from operations stood at ₹3,599.2 crores.'], ['j3', 'j', 'Statement of Cash Flows', 'for the year ended 31 March 2026 (₹ in million)\nRevenue received in advance | 1,204 | 1,100'], ['j4', 'j', 'Statement of Changes in Equity', 'for the year ended 31 March 2026 (₹ in million)\nDeferred revenue | 5,304 | 5,100'],
    ['i1', 'i', 'Consolidated Statement of Profit and Loss', '(All amounts in ₹ lakhs, unless otherwise stated)\nParticulars | March 31, 2026 | March 31, 2025\nRevenue from operations | 1,40,501.68 | 1,34,067.29']].map(([id, doc, heading, text]) => ({ id, doc, heading, text }));
  const DOCS = { list, pieces, finds: () => false };
  const V = { 'Asian Paints': [['35,583.54', 'crore', '2025-26', 'group'], ['30,769.48', 'crore', '2025-26', 'alone']], 'Berger Paints India': [['11,880.25', 'crore', 'March 31, 2026', 'group'], ['10,420.10', 'crore', 'March 31, 2026', 'alone']], 'Kansai Nerolac Paints': [['7739.23', 'crore', '31 March, 2026', 'not said'], ['8,051.91', 'crore', '31 March, 2026', 'not said']], 'JSW Dulux': [['35,804', 'crore', 'the year', 'group'], ['3,599.2', 'crore', '2025-26', 'alone']], 'Indigo Paints': [['1,40,501.68', 'lakh', 'March 31, 2026', 'group']] };
  // the AI copies the numbers it is SHOWN of each report (its own prompt)
  const inReports = (t) => [...t.split('REPORTS')[1].split('END')[0].matchAll(/^\[(\d+)\] ([^:\n]+):/gm)].map(([, n, name]) => [Number(n), name]);
  const shownOf = (t, n) => t.split('REPORTS')[1].split('END')[0].split(/^(?=\[\d+\] )/m).find((x) => x.startsWith(`[${n}] `)) || '';
  const copies = (t, values = V) => ({ rows: inReports(t).flatMap(([n, name]) => (values[name] || []).filter(([value]) => shownOf(t, n).includes(value)).map(([value, scale, period, basis]) => ({ source: n, value, scale, period, basis, line: 'Revenue from operations' }))) });
  const PROMPT = async (id) => `${id}\n{{question}}\n{{measure}} | {{year}}\nREPORTS\n{{reports}}\nEND\n{{points}}\nLIMITS {{limits}}\n{{evidence}}`;
  async function numbers(q, x = {}, { reply = (t) => copies(t), st = store([], DOCS), tasks = [T('T1', 'retrieve_data', { query: 'x', modules: ['competitor'] })], other = async () => '{}', ...rest } = {}) {
    const calls = [];
    const ai = async (t) => { if (!/^dynamic_rag_report_number/.test(t)) return other(t); calls.push(t); const r = reply(t, calls.length); return typeof r === 'string' ? r : JSON.stringify(r); };
    const u = asked(q, x);
    const { run, a } = await runIt(q, u, tasks, st, { ai, prompts: PROMPT, reports: true, ...rest });
    return { run, a, calls, r: run.report_ranking || null, short: (run.report_ranking ? run.report_ranking.rows : []).map((y) => `${y.company} ${y.money}`), st };
  }
  const FIVE = ['Asian Paints ₹35,583.54 crore', 'Berger Paints India ₹11,880.25 crore', 'Kansai Nerolac Paints ₹8,051.91 crore', 'JSW Dulux ₹3,580.4 crore', 'Indigo Paints ₹1,405.02 crore'];
  const PAINTS = { industries: ['paint'] };
  await check('"top 5 paint companies": the number of the whole group is taken, not the company alone; the AI copied a wrong size (crore, the report is in million): the size of the report is used', async () => {
    const t = await numbers('top 5 paint companies', PAINTS);
    return (eq(t.short, FIVE) && t.calls.length === 1 && t.r.rows.every((r) => r.basis !== 'company alone') && t.r.rows.find((r) => /JSW/.test(r.company)).year === 2026 && /8,051\.91/.test(t.calls[0].split('Kansai Nerolac Paints: ')[1]) && !/\.{4}/.test(t.calls[0]) && t.r.rows.find((r) => /Berger/.test(r.company)).period === 'year ended March 31, 2026') || { s: t.short, r: t.r, n: t.run.notes };
  });
  await check('a company the AI missed is asked once more, on its own; a reply cut off in the middle keeps the rows before the cut; at most 2 AI calls', async () => {
    const a = await numbers('top 5 paint companies', PAINTS, { reply: (t, k) => copies(t, k === 1 ? { ...V, 'Kansai Nerolac Paints': [] } : V) });
    const b = await numbers('top 5 paint companies', PAINTS, { reply: (t, k) => { const s = JSON.stringify(copies(t)); return k === 1 ? s.slice(0, Math.floor(s.length * 0.6)) : s; } });
    const c = await numbers('top 5 paint companies', PAINTS, { reply: (t) => copies(t, { ...V, 'Kansai Nerolac Paints': [] }) });
    return (eq(a.short, FIVE) && a.calls.length === 2 && eq(inReports(a.calls[1]).map((x) => x[1]), ['Kansai Nerolac Paints']) && eq(b.short, FIVE) && b.calls.length === 2 && inReports(b.calls[1]).length < 4 && c.calls.length === 2 && c.short.length === 4 && c.r.notes.some((n) => /Not ranked.*Kansai Nerolac Paints/.test(n))) || { a: a.short, b: b.short, c: c.short, n: [a.calls.length, b.calls.length, c.calls.length] };
  });
  await check('asked again within 12 hours: the numbers read before are used, no AI call; a new report of a company is read again', async () => {
    const a = await numbers('top 5 paint companies', PAINTS);
    const b = await numbers('Top 5 paint companies by revenue', PAINTS, { st: a.st });
    // (the same data, one report more)
    const before = a.st.readCustomDocuments;
    a.st.readCustomDocuments = async () => [...await before(), { id: 'i2', source_id: 's-i2', title: 'Indigo Paints Annual Report FY26 final' }];
    const m = await numbers('top 5 paint companies', PAINTS, { st: a.st });
    return (eq(b.short, FIVE) && b.calls.length === 0 && m.calls.length === 1 && eq(inReports(m.calls[0]).map((x) => x[1]), ['Indigo Paints'])) || { b: b.short, calls: b.calls.length, m: m.calls.length };
  });
  await check('the page decides whether a number is of the whole group or of the company alone, also when the AI mixed the two up', async () => {
    const t = await numbers('top 5 paint companies', PAINTS, { reply: (x) => copies(x, { ...V, 'Asian Paints': [['30,769.48', 'crore', '2025-26', 'group'], ['35,583.54', 'crore', '2025-26', 'alone']] }) });
    return (eq(t.short, FIVE) && t.r.rows[0].basis === 'whole group') || { s: t.short, r: t.r && t.r.rows[0] };
  });
  await check('the year over the number in the table decides: last year\'s number copied as this year\'s is not used; nobody says the size: the company is not ranked, never guessed', async () => {
    const a = await numbers('top 5 paint companies', PAINTS, { reply: (t) => copies(t, { ...V, 'Berger Paints India': [['11,544.71', 'crore', 'March 31, 2026', 'group']], 'Asian Paints': [['33,905.62', 'crore', '2025-26', 'group'], ['30,769.48', 'crore', '2025-26', 'alone']] }) });
    const noSize = { ...DOCS, pieces: pieces.filter((p) => !['j2', 'j3', 'j4'].includes(p.id)) };
    const b = await numbers('top 5 paint companies', PAINTS, { st: store([], noSize), reply: (t) => copies(t, { ...V, 'JSW Dulux': [['35,804', 'crore', 'the year', 'group']] }) });
    return (a.short[0] === 'Asian Paints ₹35,583.54 crore' && !a.short.some((x) => /Berger/.test(x)) && !b.short.some((x) => /JSW/.test(x)) && b.r.notes.some((n) => /size is not stated: JSW Dulux/.test(n))) || { a: a.short, b: b.short, n: b.r && b.r.notes };
  });
  await check('the AI copies another line of the table ("Total Sale of Products", "Total income"): the line with the name of the number is taken, in the same column; a page without such a line keeps what the AI copied', async () => {
    const t = await numbers('top 5 paint companies', PAINTS, { reply: (x) => copies(x, { ...V, 'Kansai Nerolac Paints': [['8,022.65', 'crore', '31 March, 2026', 'group']] }) });
    const page = (text) => ({ company: 'X', pages: [{ heading: '', text }], all: [{ heading: '', text }], usual: 'crore', year: '2025-26' });
    const one = (text, value, m = rn.MEASURES.Revenue) => rn.rightRow({ source: 1, value, scale: 'crore', period: 'the year', basis: 'group', line: 'x' }, page(text), m).value;
    const got = [one('Notes | FY26 | FY25\nRevenue from operations (net) | 35 | 11,880.25 | 11,544.71\nOther income | 36 | 106.70 | 94.78\nTotal income | 11,986.95 | 11,639.49', '11,986.95'), one('2025-26 | 2024-25\nRevenue from sale of products | 35,416.25 | 33,626.82\nTotal | 35,583.54 | 33,905.62', '35,583.54'), one('Profit before tax | 838.21 | 1,386.61\nProfit after Tax | 619.85 | 1,021.24', '838.21', rn.MEASURES.NetIncome), one('FY 2025-26 | 7,739\nFY 2024-25 | 7,497', '7,739'),
      one('2025-26 | 2024-25\nRevenue from operations | 500.10 | 480.20\nOther income | 20.10 | 18.20\nTotal revenue | 520.20 | 498.40', '520.20'), one('($ in million)\nItem | 2025 | 2024\nNet sales | 4,120 | 3,980\nTotal revenues | 4,300 | 4,100', '4,300')];
    return (eq(t.short, FIVE) && eq(got, ['11,880.25', '35,583.54', '619.85', '7,739', '500.10', '4,300'])) || { t: t.short, got };
  });
  await check('the AI copies only the company alone, or misses a company twice: code reads the number of the whole group itself, when a page of the consolidated statements says it with its year (twice, when the AI gave nothing); a joint venture or a quarter on such a page is never taken', async () => {
    const alone = { ...V, 'Kansai Nerolac Paints': [['7739.23', 'crore', '31 March, 2026', 'group']], 'Asian Paints': [['30,769.48', 'crore', '2025-26', 'alone']] };
    const a = await numbers('top 5 paint companies', PAINTS, { reply: (t) => copies(t, alone) });
    const without = { ...V, 'Berger Paints India': [] };
    const b = await numbers('top 5 paint companies', PAINTS, { reply: (t) => copies(t, without) });
    const again = { ...DOCS, pieces: [...pieces, { id: 'b3', doc: 'b', heading: 'Segment information, consolidated', text: 'Particulars | March 31, 2026 | March 31, 2025\nRevenue from operations | 11,880.25 | 11,544.71' }] };
    const c = await numbers('top 5 paint companies', PAINTS, { reply: (t) => copies(t, without), st: store([], again) });
    const down = await numbers('top 5 paint companies', PAINTS, { reply: () => { throw new Error('down'); }, st: store([], again) });
    const others = [...pieces.filter((p) => p.id !== 'a1'), { id: 'jv', doc: 'a', heading: 'Notes to the Consolidated Financial Statements', text: 'Joint venture\n(₹ in Crores)\n2025-26 | 2024-25\nRevenue from operations | 1,204.10 | 1,100.20' }, { id: 'q4', doc: 'a', heading: 'Consolidated results of the quarter', text: '(₹ in Crores)\nQuarter ended | 2025-26 | 2024-25\nRevenue from operations | 90,000.10 | 80,000.20' }];
    const j = await numbers('top 5 paint companies', PAINTS, { reply: (t) => copies(t, alone), st: store([], { ...DOCS, pieces: others }) });
    // ("Sales" is before discounts, "Total revenue" has the other income in it)
    const page = (text) => pieces.map((p) => (p.id === 'n3' ? { ...p, text: `- in Crores\nParticulars | 31 March, 2026 | 31 March, 2025\n${text}` } : p));
    const sales = await numbers('top 5 paint companies', PAINTS, { reply: (t) => copies(t, alone), st: store([], { ...DOCS, pieces: page('Sales | 8,983.39 | 8,737.33\nRevenue from other sources 2025-26 | 1,020.10 | 1,010.20') }) });
    const total = await numbers('top 5 paint companies', PAINTS, { reply: (t) => copies(t, alone), st: store([], { ...DOCS, pieces: page('Revenue from Operations | 8,051.91 | 7,822.97\nOther Income | 150.10 | 140.20\nTotal revenue | 8,202.01 | 7,963.17') }) });
    if (sales.short[2] !== 'Kansai Nerolac Paints ₹7,739.23 crore' || !eq(total.short, FIVE)) return { sales: sales.short, total: total.short };
    return (eq(a.short, FIVE) && a.r.rows.every((r) => r.basis !== 'company alone') && a.r.rows[2].period === 'year ended 31 March, 2026' && !b.short.some((x) => /Berger/.test(x)) && eq(c.short, FIVE) && !down.short.length && j.short[0] === 'Asian Paints ₹30,769.48 crore') || { a: a.short, r: a.r && a.r.rows[2], b: b.short, c: c.short, down: down.short, j: j.short };
  });
  await check('the whole group, then a number the report calls neither, then the company alone', () => {
    const r = (measure, value) => ({ kind: 'year', period: 'FY26', value, scale: 'crore', years: [2026], measure, main: true });
    const got = [[r('Revenue standalone', 900), r('Revenue consolidated', 800)], [r('Revenue standalone', 900), r('Revenue', 800)], [r('Revenue', 900), r('Revenue consolidated', 800)]].map((x) => rn.pickFullYear(x, { today: '2026-12-31' }).value);
    return eq(got, [800, 800, 800]) || got;
  });
  await check('a half year, a quarter or a forecast is never a full year', async () => {
    const r = (kind, period, value) => ({ kind, period, value, scale: 'crore', years: [2026], measure: 'Revenue consolidated', main: true });
    const got = [rn.pickFullYear([r('half', 'half year ended March 31, 2026', 900), r('quarter', 'Q4 FY26', 500)], { today: '2026-12-31' }), rn.pickFullYear([r('year', 'FY26E', 900)], { today: '2026-12-31' }), rn.pickFullYear([r('half', 'H1 FY26', 900), r('year', 'FY26', 700)], { today: '2026-12-31' })];
    const t = await numbers('top 5 paint companies', PAINTS, { reply: (x) => copies(x, { ...V, 'Indigo Paints': [['1,40,501.68', 'lakh', 'half year ended March 31, 2026', 'group']] }) });
    return (got[0] === null && got[1] === null && got[2].value === 700 && !t.short.some((x) => /Indigo/.test(x))) || { got, t: t.short };
  });
  await check('the own prompt is not in the database yet: the prompt of the document charts is used, as before', async () => {
    const old = (t) => ({ rows: [...t.split('DOCS')[1].matchAll(/^\[(\d+)\] ([^:\n]+):/gm)].flatMap(([, n, name]) => (V[name] || []).map(([value, scale]) => ({ company: name, measure: 'Revenue from operations', period: '2025-26', period_kind: 'year', value, scale, currency: 'INR', source: Number(n), metric: 'revenue', main: true }))) });
    let used = '';
    const u = asked('top 5 paint companies', PAINTS);
    const { run } = await runIt(u.question_text, u, [T('T1', 'retrieve_data', { query: 'x', modules: ['competitor'] })], store([], DOCS), { reports: true, prompts: async (id) => (id === 'dynamic_rag_report_number_v1' ? null : `${id}\n{{question}}\nDOCS\n{{documents}}`), ai: async (t) => { if (/^dynamic_rag_doc_chart/.test(t)) { used = t; return JSON.stringify(old(t)); } return '{}'; } });
    return (/latest full financial year\?/.test(used) && eq((run.report_ranking || { rows: [] }).rows.map((y) => `${y.company} ${y.money}`), FIVE)) || { r: run.report_ranking, n: run.notes };
  });

  // ═══════════════════════════════════════════════════════════════════════
  console.log('\n3. Companies named with a number of their reports');
  const FOUR = ['Asian Paints', 'Berger Paints India', 'Kansai Nerolac Paints', 'Indigo Paints'];
  const spec = (q, names, x = {}) => { const s = rn.namedAsked(asked(q, { companies: named(...names), ...x })); return s && [s.metric, s.companies.length]; };
  await check('which question it is: "compare the yearly revenue of A and B", "our revenue vs Berger", "net profit", one whole year; not: a quarter, growth, a share, several years, one company, two numbers, no number', () => {
    const yes = [spec('Compare the yearly revenue of Asian Paints and Berger', FOUR.slice(0, 2)), spec('Compare our revenue with Berger', ['Berger Paints India']), spec('Net profit of Tesla vs BYD', ['Tesla', 'BYD']), spec('Compare the turnover of Zara and H&M in 2025', ['Zara', 'H&M'], { time: { from: '2025-01-01', to: '2025-12-31' } }), spec('What is the revenue of Tesla and BYD?', ['Tesla', 'BYD']), spec('Is Berger revenue higher than Nerolac?', FOUR.slice(1, 3)), spec('revenue of tesla, byd and ford', ['Tesla', 'BYD', 'Ford'])];
    const no = [spec('Compare the Q2 revenue of Asian Paints and Berger', FOUR.slice(0, 2)), spec('Compare the revenue growth of Asian Paints and Berger', FOUR.slice(0, 2)), spec('Compare the revenue share of Asian Paints and Berger', FOUR.slice(0, 2)), spec('Compare the revenue of Asian Paints and Berger over the last 3 years', FOUR.slice(0, 2)), spec('What is the revenue of Berger?', ['Berger Paints India']),
      spec('Compare the revenue and profit of Asian Paints and Berger', FOUR.slice(0, 2)), spec('Compare Asian Paints and Berger', FOUR.slice(0, 2)), spec('Compare the gross profit of Asian Paints and Berger', FOUR.slice(0, 2)), spec('Compare the revenue of Asian Paints and Berger in November', FOUR.slice(0, 2), { time: { from: '2026-11-01', to: '2026-11-30' } }), spec('Will the deal between JSW Dulux and Akzo Nobel help their revenue?', ['JSW Dulux', 'Akzo Nobel']), spec('What does the revenue of JSW Dulux mean for Asian Paints?', ['JSW Dulux', 'Asian Paints']), spec('Compare the revenue model of Zara and H&M', ['Zara', 'H&M']), spec('Compare the earnings calls of Tesla and BYD', ['Tesla', 'BYD'])];
    return (eq(yes, [['Revenue', 2], ['Revenue', 2], ['NetIncome', 2], ['Revenue', 2], ['Revenue', 2], ['Revenue', 2], ['Revenue', 3]]) && no.every((x) => x === null)) || { yes, no };
  });
  await check('"How does our revenue compare with our competitors?": the client next to every competitor with a report; "the revenue of our competitors": the competitors only; what they do to raise it is another question', async () => {
    const t = await numbers('How does our revenue compare with our competitors?', { all_competitors: true, companies: [{ name: 'Asian Paints', matched: { name: 'Asian Paints', type: 'own_company' } }] });
    const only = ['What is the revenue of our competitors?', 'Compare the revenue of our competitors'].map((q) => rn.namedAsked(asked(q, { all_competitors: true })));
    const no = rn.namedAsked(asked('What are our competitors doing to raise revenue?', { all_competitors: true }));
    return (eq(t.short, FIVE) && t.r.title === 'Full-year revenue compared' && t.r.notes.some((n) => n === 'Our intelligence has no full-year revenue for Birla Opus Paints.') && only.every((s) => s && eq(s.companies, PAINT.competitors)) && no === null) || { t: t.short, n: t.r && t.r.notes, only, no };
  });
  // the comparison the AI wrote for her question: rows of the same number "not covered", rows about the source
  const NEWS = [{ id: 'n1', title: 'Berger posts FY26 results', text: 'Berger Paints India FY26 standalone revenue from operations was INR 10,420.1 crore, up 2.5%.', company: 'Berger Paints India' }, { id: 'n2', title: 'Indigo Paints FY26 results', text: 'Indigo Paints FY26 consolidated revenue was 1,405 crore.', company: 'Indigo Paints' }, { id: 'n3', title: 'Kansai Nerolac posts Q2', text: 'Kansai Nerolac Paints Q2 FY27 revenue from operations rose 18.9%.', company: 'Kansai Nerolac Paints' }, { id: 'n4', title: 'Asian Paints plans', text: 'Asian Paints new products contributed around 16% of FY26 revenue.', company: 'Asian Paints' }];
  const compareReply = (t) => {
    const at = (w) => (t.match(new RegExp(`\\[([A-Z]\\d+)\\][^\\n]*${w}`)) || [])[1];
    const side = { 'Asian Paints': ['A', at('Asian Paints plans')], 'Berger Paints India': ['B', at('Berger posts')], 'Kansai Nerolac Paints': ['C', at('Kansai Nerolac posts')], 'Indigo Paints': ['D', at('Indigo Paints FY26')] };
    const cell = (who, text) => ({ [side[who][0]]: { text, sources: [side[who][1]] } });
    return JSON.stringify({ rows: [
      { point: 'Yearly revenue', cells: { ...cell('Berger Paints India', 'FY26 standalone revenue was INR 10,420.1 crore.'), ...cell('Indigo Paints', 'FY26 consolidated revenue was 1,405 crore.') } },
      { point: 'Revenue year', cells: { ...cell('Berger Paints India', 'Berger Paints India reported FY26.'), ...cell('Indigo Paints', 'Indigo Paints reported FY26.') } },
      { point: 'Source', cells: { ...cell('Berger Paints India', 'Berger FY26 results.'), ...cell('Indigo Paints', 'Indigo FY26 results.') } },
      { point: 'Revenue basis stated', cells: { ...cell('Berger Paints India', 'Berger standalone revenue from operations.'), ...cell('Indigo Paints', 'Indigo consolidated revenue.') } },
      { point: 'Prior-year yearly revenue', cells: cell('Indigo Paints', 'Indigo Paints FY26 consolidated revenue was 1,405 crore.') },
      { point: 'Revenue growth context', cells: { ...cell('Asian Paints', 'New products contributed around 16% of FY26 revenue.'), ...cell('Berger Paints India', 'Berger revenue was up 2.5%.'), ...cell('Kansai Nerolac Paints', 'Q2 FY27 revenue rose 18.9%.') } }], differences: [] });
  };
  const COMPARE = [...FOUR.map((c, k) => T(`T${k + 1}`, 'retrieve_data', { query: `${c} revenue`, companies: [c], modules: ['competitor'] })), T('T5', 'compare', { sides: FOUR.map((label, k) => ({ label, ref: `T${k + 1}.output` })), dimensions: ['yearly revenue'] }, 'T1', 'T2', 'T3', 'T4')];
  const SAID = JSON.stringify({ covers_question: 'yes', answer: 'Asian Paints is far ahead with ₹35,583.54 crore of full-year revenue, three times the ₹11,880.25 crore of Berger Paints India [1][2].', details: [] });
  const Q3 = 'Compare the yearly revenue of Asian Paints, Berger, Nerolac and Indigo Paints';
  const her = await numbers(Q3, { companies: named(...FOUR), metrics: ['yearly revenue'] }, { st: store(NEWS, DOCS), tasks: COMPARE, answer: true, other: async (t) => (/^dynamic_rag_job_compare/.test(t) ? compareReply(t) : /^dynamic_rag_answer/.test(t) ? SAID : '{}') });
  await check('her question: one table with the number of all four, and a bar chart with the same numbers, each citing its report; one AI call for it', () => {
    const [t] = her.a.sections;
    const ch = her.a.charts[0];
    return (t.title === 'Full-year revenue compared' && eq(her.short, FIVE.filter((x) => !/JSW/.test(x))) && her.calls.length === 1 && ch.kind === 'bar' && ch.unit === 'INR crore' && eq(ch.series[0].values, [35583.54, 11880.25, 8051.91, 1405.02]) && t.rows.every((r) => r.cells[1].sources.length === 1) && her.a.confidence.label === ANSWER_TEXT.report_ranking_confidence) || { t, c: her.a.charts, n: her.run.notes, l: her.a.confidence };
  });
  await check('the comparison under it keeps only what is new: no "Yearly revenue: not covered", no "Revenue year", "Source" or "Revenue basis stated"; the growth row stays', () => {
    const t = her.a.sections.filter((x) => x.kind === 'table')[1];
    return (t && eq(t.rows.map((r) => r.point), ['Revenue growth context'])) || her.a.sections.map((x) => (x.rows || []).map((r) => r.point));
  });
  await check('the numbers are given to the answer AI, and an answer without the AI says all of them; short names that Step 5 did not match ("Nerolac", "Berger") and the client by its own name are the companies of the list', async () => {
    const s = await numbers(Q3, { companies: ['Berger', 'Nerolac', 'Indigo'].map((name) => ({ name, matched: null })) });
    if (!eq(s.short, FIVE.filter((x) => !/JSW/.test(x)))) return { short: s.short, n: s.run.notes };
    const t = await numbers(Q3, { companies: named(...FOUR) }, { answer: true });
    return /^By full-year revenue, Asian Paints \(₹35,583\.54 crore\) \[\d\] is ahead of Berger Paints India \(₹11,880\.25 crore\) \[\d\], Kansai Nerolac Paints \(₹8,051\.91 crore\) \[\d\] and Indigo Paints \(₹1,405\.02 crore\) \[\d\]\.$/.test(t.a.summary) || t.a.summary;
  });
  await check('a company without such a report is said, its rows of the comparison stay, and the label is not raised', async () => {
    const t = await numbers('Compare our revenue with Birla Opus', { companies: named('Birla Opus Paints') }, { answer: true });
    const rows = [{ point: 'Yearly revenue', cells: { 'Asian Paints': { text: '', sources: [] }, 'Birla Opus Paints': { text: 'H1 revenue was 2,999 crore.', sources: ['n9'] } } }, { point: 'Growth', cells: { 'Asian Paints': { text: 'up 5%', sources: ['n9'] }, 'Birla Opus Paints': { text: 'up 60%', sources: ['n9'] } } }];
    const src = { n9: { module: 'competitor', title: 'Birla Opus H1', date: '2026-11-01', text: 'Birla Opus H1 revenue was 2,999 crore, up 60%. Asian Paints was up 5%.' } };
    const b = await ga.generateAnswer({ results: { T1: { capability: 'compare', status: 'done', output: { sides: ['Asian Paints', 'Birla Opus Paints'].map((label) => ({ label })), rows, differences: [] } } }, sources: { ...src, ...t.run.sources }, report_ranking: t.r, ai: { budget: 0, used: 0, kept_for_answer: 0 } }, { tasks: [{ task_id: 'T1', capability: 'compare' }] }, asked('Compare our revenue with Birla Opus'), { request_id: 'r' }, { save: false, detailed: true });
    const kept = b.sections.filter((x) => x.kind === 'table')[1];
    return (/^The full-year revenue of Asian Paints was ₹35,583\.54 crore \(FY 2025-26\) \[1\]\. Our intelligence has no full-year revenue for Birla Opus Paints\.$/.test(t.a.summary) && t.a.confidence.label !== ANSWER_TEXT.report_ranking_confidence && kept && eq(kept.rows.map((r) => r.point), ['Yearly revenue', 'Growth'])) || { s: t.a.summary, l: t.a.confidence, k: kept };
  });
  await check('other industries and countries: two US-style reports in dollars for a client in Germany, net profit; a client in the US keeps its SEC numbers (this is not made); a quarter keeps the answer as before', async () => {
    const docs = { list: [{ id: 'l', title: 'Vellure Annual Report 2025' }, { id: 'm', title: 'Maison Dorée Annual Report 2025' }], pieces: [{ id: 'l1', doc: 'l', heading: 'Consolidated income statement', text: '($ in million)\nItem | 2025 | 2024\nNet income | 420 | 398\nRevenue | 4,120 | 3,980' }, { id: 'm1', doc: 'm', heading: 'Consolidated income statement', text: '($ in million)\nItem | 2025 | 2024\nNet income | 1,975 | 1,940\nRevenue | 9,750 | 9,400' }], finds: () => false };
    const values = { Vellure: [['1,975', 'million', '2025', 'group'], ['420', 'million', '2025', 'group']], 'Maison Dorée': [['1,975', 'million', '2025', 'group']] };
    const x = { client: client('Vellure', 'Cosmetics', ['Maison Dorée'], 'Germany'), companies: named('Vellure', 'Maison Dorée') };
    const o = { st: store([], docs), reply: (t) => copies(t, values) };
    const a = await numbers('Compare the net profit of Vellure and Maison Dorée', x, { ...o, reply: (t) => ({ rows: copies(t, values).rows.map((r) => ({ ...r, line: 'Net income' })) }) });
    const b = await numbers('Compare the net profit of Vellure and Maison Dorée', { ...x, client: { ...x.client, country: 'United States' } }, { ...o, st: store([], docs), sec: true });
    const c = await numbers('Compare the Q3 net profit of Vellure and Maison Dorée', x, { ...o, st: store([], docs) });
    return (eq(a.short, ['Maison Dorée $1,975 million', 'Vellure $420 million']) && a.r.title === 'Full-year net profit compared' && !b.r && !b.calls.length && !c.r && !c.calls.length) || { a: a.short, r: a.r, n: a.run.notes, b: b.r, c: c.r };
  });

  // ═══════════════════════════════════════════════════════════════════════
  console.log('\n4. A period is read right, and a finished one is covered from its first to its last day');
  const read = (q, y = 2026, m = 11, d = 31) => { const t = uq.resolveTime(pq.preprocessText(q, [], [], { fixWords: false }).time_expressions, new Date(Date.UTC(y, m, d))); return t && `${t.from}..${t.to}`; };
  await check('"between 1 and 15 December 2026" is 1 to 15 December (it was read as the one day 15 December); so are "from 1 to 15 December", "1st-15th December", "December 1 to 15", "between December 1 and 15, 2026"', () => {
    const got = ['What happened in the paint industry between 1 and 15 December 2026?', 'What happened from 1 to 15 December?', 'news 1st–15th of dec', '1-15 December 2026', 'news from December 1 to 15', 'news between December 1 and 15, 2026', 'news from Dec. 1-15, 2026', 'between the 1st and the 15th of December 2026'].map((q) => read(q));
    const more = [read('between 10 and 20 November'), read('from 28 to 5 December'), read('1 to 15 December', 2027, 0, 5), read('from 1 to 15 December', 2026, 11, 10)];
    return (got.every((x) => x === '2026-12-01..2026-12-15') && eq(more, ['2026-11-10..2026-11-20', '2026-11-28..2026-12-05', '2026-12-01..2026-12-15', '2026-12-01..2026-12-15'])) || { got, more };
  });
  await check('a part of a month ("first week of December", "last 10 days of November 2026", "second half of June") and "since 1 December" are those days; a day that does not exist is asked back, never guessed', () => {
    const got = [read('What happened in the first week of December?'), read('the first two weeks of December'), read('last 10 days of November 2026'), read('the last week of december'), read('second half of June'), read('news since 1 December'), read('since the 3rd of December 2026')];
    const bad = uq.resolveTime(pq.preprocessText('between 20 and 31 June', [], [], { fixWords: false }).time_expressions, new Date(Date.UTC(2026, 11, 31)));
    return (eq(got, ['2026-12-01..2026-12-07', '2026-12-01..2026-12-14', '2026-11-21..2026-11-30', '2026-12-25..2026-12-31', '2026-06-16..2026-06-30', '2026-12-01..2026-12-31', '2026-12-03..2026-12-31']) && bad.from === null && bad.unread.length === 1) || { got, bad };
  });
  await check('must not change: the dates that were read right before ("on 15 December", "between March and June 2025", "Nov 2024 - Feb 2025", "in December", "first half of 2025", "since March", "last week"); numbers that are no days ("between 5 and 10 companies in December", "from 5 to 10 percent")', () => {
    const got = ['What happened on 15 December 2026?', 'between March and June 2025', 'Nov 2024 - Feb 2025', 'in December', 'first half of 2025', 'since March', 'last week', 'from 28 November to 5 December', 'between 1 December and 15 December 2026', 'between 5 and 10 companies in December', 'Sales grew from 5 to 10 percent in December 2026', 'between 3 and 5 stores opened on 2 December', 'compare December 1 and December 15', 'last 10 days'].map((q) => read(q));
    return eq(got, ['2026-12-15..2026-12-15', '2025-03-01..2025-06-30', '2024-11-01..2025-02-28', '2026-12-01..2026-12-31', '2025-01-01..2025-06-30', '2026-03-01..2026-12-31', '2026-12-21..2026-12-27', '2026-11-28..2026-12-05', '2026-12-01..2026-12-15', '2026-12-01..2026-12-31', '2026-12-01..2026-12-31', '2026-12-02..2026-12-02', '2026-12-01..2026-12-15', '2026-12-22..2026-12-31']) || got;
  });
  // 6 news a day from 1 to 15 December; one important news on 3 December
  const days = (from, to, perDay, company = 'Berger Paints India') => { const out = []; for (let d = from; d <= to; d += 1) for (let k = 0; k < perDay; k += 1) out.push({ id: `d${d}-${k}`, title: `${company} news ${d}-${k}`, text: `${company} did thing ${d}-${k}.`, company, date: `2026-12-${String(d).padStart(2, '0')}`, impact: d === 3 && k === 5 ? 'critical' : 'medium' }); return out; };
  const DEC = days(1, 31, 6);
  const period = async (q, from, to, { today = '2026-12-31', news = DEC, order, tasks = [], ai, x = {} } = {}) => {
    const { run } = await runIt(q, asked(q, { today, time: { from, to }, ...x }), [T('T1', 'structured_search', { modules: ['competitor'], date_from: from, date_to: to, ...(order ? { order } : {}) }), ...tasks], store(news), { custom: false, ai });
    const items = run.results.T1.output.items;
    return { run, items, days: [...new Set(items.map((it) => Number(it.date.slice(8))))], note: run.results.T1.output.note };
  };
  const Q4 = 'What happened in the paint industry between 1 and 15 December 2026?';
  await check('"between 1 and 15 December": news of every part of the period, newest first on the screen, the important one of 3 December among them (it was 15 December only)', async () => {
    const r = await period(Q4, '2026-12-01', '2026-12-15');
    const third = [1, 2, 3, 4, 5].map((p) => r.days.filter((d) => Math.ceil(d / 3) === p).length);
    return (r.items.length === 20 && third.every((n) => n > 0) && r.items.some((it) => it.signal_id === 'd3-5') && r.items.every((it, k) => !k || it.date <= r.items[k - 1].date) && /taken in turns from 5 parts/.test(r.note)) || { days: r.days, n: r.items.length, note: r.note };
  });
  await check('an AI step that can read only some of them still gets every part of the period', async () => {
    let seen = '';
    const more = Array.from({ length: 12 }, (_, k) => ({ id: `x${k}`, title: `Indigo note ${k}`, text: `Indigo Paints note ${k}.`, company: 'Indigo Paints', date: '2026-12-15' }));
    await period(Q4, '2026-12-01', '2026-12-15', { news: [...DEC, ...more], ai: async (t) => { if (/summarise/.test(t)) seen = t; return '{}'; }, tasks: [T('T2', 'retrieve_data', { query: 'indigo', companies: ['Indigo Paints'], modules: ['competitor'] }), T('T3', 'summarise', { input: ['T1.output', 'T2.output'], focus: 'x' }, 'T1', 'T2')] });
    const read = [...new Set([...seen.matchAll(/2026-12-(\d\d)[^\n]*Berger/g)].map((m) => Math.ceil(Number(m[1]) / 3)))];
    return read.length === 5 || { read, seen: seen.slice(0, 900) };
  });
  await check('another period and another industry ("last month", 40 days): the same; a period with fewer news than fit shows all of them, as before', async () => {
    const oct = Array.from({ length: 90 }, (_, k) => ({ id: `o${k}`, title: `Harbour Bank note ${k}`, text: `Harbour Bank note ${k}.`, company: 'Harbour Bank', date: new Date(Date.UTC(2026, 9, 1 + Math.floor(k / 2.25))).toISOString().slice(0, 10) }));
    const a = await period('What did our competitors do from 1 October to 9 November?', '2026-10-01', '2026-11-09', { news: oct, x: { client: client('Meridian Bank', 'Banking', ['Harbour Bank'], 'Singapore') } });
    const b = await period(Q4, '2026-12-01', '2026-12-15', { news: days(1, 15, 1) });
    return (a.items.length === 20 && a.items[a.items.length - 1].date < '2026-10-09' && b.items.length === 15 && !/in turns/.test(b.note || '')) || { a: a.items.map((x) => x.date), b: b.items.length };
  });
  await check('must not change: a period that still runs, a period of up to 3 days, "latest news" and "by impact" stay as they were', async () => {
    const top = (r) => Math.min(...r.days);
    const a = await period('What happened in December?', '2026-12-01', '2026-12-31');
    const b = await period('What happened on 14 and 15 December?', '2026-12-13', '2026-12-15', { news: days(1, 15, 12) });
    const c = await period('latest news between 1 and 15 December', '2026-12-01', '2026-12-15');
    const d = await period(Q4, '2026-12-01', '2026-12-15', { order: 'impact' });
    return (top(a) >= 28 && top(b) >= 14 && top(c) >= 12 && d.items[0].signal_id === 'd3-5' && [a, b, c, d].every((r) => !/in turns/.test(r.note || ''))) || [a, b, c, d].map((r) => [r.days, r.note]);
  });
  const BODY = 'The European Chemicals Agency sent opinions on a proposed EU-wide PFAS restriction [3]. It recommended emission steps for uses that may receive exemptions [3].';
  const heading = (h, b = BODY) => (da.checkDetails([{ heading: h, text: b }], (t) => ({ ok: true, problems: [], text: t }), 'Something else entirely [9].', [], 'What happened in the paint industry?').paragraphs[0] || '').startsWith('#### ');
  await check('headings of ordinary words stay ("Sustainability and regulation", "Climate-resilient coatings", "Leadership And Digital Tools"); a name that is not in its paragraph still goes', () => {
    const yes = ['Sustainability and regulation', 'Acquisitions and deals', 'Premiumisation push', 'Leadership And Digital Tools', 'EU PFAS restriction', 'Pricing actions'].map((h) => heading(h)).concat(heading('Climate-resilient coatings', 'Filli Boya presented an exterior paint for harsher climatic conditions and resilient cities [8]. It was tested in Gebze [8].'));
    const no = ['Nippon copies the idea', 'Berger pricing', 'Kalpataru orders', 'Regulatory action in Germany', 'Kansai And Berger Launches'].map((h) => heading(h));
    return (yes.every(Boolean) && !no.some(Boolean)) || { yes, no };
  });
  const GREG = { 5: { title: 'NATOCO buys Toupe', text: 'NATOCO bought coatings maker Toupe from Zeon in cash. It runs plants in Japan, in Osaka and Nagoya. Nocopi appointed Gregory S. Gronau as chief executive.', date: '2026-12-15' } };
  await check('a long paragraph is never cut inside a name ("... appointed Gregory S [5]."): it ends at the last whole sentence', () => {
    const pts = [{ text: 'NATOCO bought coatings maker Toupe from Zeon in cash; Nocopi appointed Gregory S. Gronau as chief executive', sources: [5], code: 'P1' }];
    const last = 'Elsewhere, NATOCO bought coatings maker Toupe from Zeon in cash, while Nocopi appointed Gregory S. Gronau as chief executive [5].';
    // the 1200th letter falls just after "Gregory S. Gro"
    const room = 1200 - last.indexOf('nau as chief');
    const start = `It runs plants${' in Osaka and Nagoya,'.repeat(60)}`.slice(0, room - ' in Japan [5]. '.length).replace(/[ ,]+$/, '');
    const t = `${start} in Japan${'n'.repeat(room - ' in Japan [5]. '.length - start.length)} [5]. ${last}`;
    const r = ga.checkSummary(t, { item: (n) => GREG[n] }, pts, 'What happened?');
    return (/Gregory S\. Gro$/.test(t.slice(0, 1200)) && !/Gregory S\b/.test(r.text) && /Japann* \[5\]\.$/.test(r.text)) || { cut: t.slice(1170, 1200), end: r.text.slice(-120) };
  });

  // ═══════════════════════════════════════════════════════════════════════
  console.log('\n5. "compare them"');
  const S = { 7: ['JSW Dulux targets top three', 'JSW Dulux aims to move from India fourth-largest decorative paint player to the top three and then the top two.'], 8: ['Kansai Nerolac completes Nerofix amalgamation', 'Kansai Nerolac completed the amalgamation of wholly owned subsidiary Nerofix with the parent effective November 30, 2026.'], 12: ['Kansai Nerolac files FY26 BRSR', 'Kansai Nerolac filed its FY26 BRSR covering decarbonisation, water, human rights and supplier assessments.'],
    21: ['JSW Dulux shifts away from celebrity-led advertising', 'JSW Dulux is moving to product-focused storytelling, connected TV, digital media and niche creator partnerships.'], 22: ['JSW Dulux uses targeted lead generation', 'JSW Dulux runs influencer media buying and lead-generation programs on digital media.'], 23: ['JSW Dulux launches AI Colour Visualizer', 'The AI-powered Dulux Colour Visualizer helps consumers select colours.'], 27: ['JSW Dulux seeks approval to move registered office', 'JSW Dulux sought shareholder approval to move its registered office from Kolkata to JSW Centre in Mumbai.'] };
  const book = { item: (n) => S[n] && { title: S[n][0], text: S[n][1], date: '2026-12-01' } };
  const P = Array.from({ length: 28 }, (_, k) => ({ text: `Point ${k + 1} about something else entirely`, sources: [8], code: `P${k + 1}`, kind: 'fact' }));
  const put = (k, text, ...sources) => { P[k - 1] = { text, sources, code: `P${k}`, kind: 'fact' }; };
  put(12, 'JSW Dulux is moving away from celebrity-led advertising toward product-focused storytelling, connected TV, digital, niche creators and targeted lead generation.', 21, 22);
  put(23, 'JSW Dulux is shifting its registered office from Kolkata to JSW Centre in Mumbai.', 27);
  put(7, 'JSW Dulux aims for top three, then top two, in decorative paints.', 7);
  const put_right = (t) => ga.checkSummary(t, book, P, 'Compare what JSW Dulux and Kansai Nerolac Paints are doing').text;
  await check('the number of a point written as a source is put right ([12] was a Nerolac report, point 12 rests on [21][22]); a number that is right, or named as a point, stays', () => {
    const got = [put_right('JSW Dulux is shifting from celebrity-led advertising to product-focused storytelling and digital media, using niche creator partnerships and lead-generation programs [12][21][22].'), put_right('It also sought shareholder approval to move its registered office from Kolkata to JSW Centre in Mumbai [23].'), put_right('JSW Dulux is targeting a move from fourth-largest decorative paint player to the top three and then the top two [7].'), put_right('Kansai Nerolac completed the amalgamation of its subsidiary Nerofix with the parent effective November 30, 2026 [8].'), put_right('Both companies face pressure on margins in the year ahead [8][12].')];
    // (its news is written in another language: it shares no word, but it stands under the point told)
    S[25] = ['Werk in Visakhapatnam', 'Das Unternehmen baut ein Werk.']; put(5, 'JSW Dulux opens a new factory in Visakhapatnam with large capacity.', 25); put(25, 'JSW Dulux opens a new factory in Visakhapatnam and hires people.', 22);
    got.push(put_right('JSW Dulux opens a new factory in Visakhapatnam with large capacity [25].'));
    return (/capacity \[25\]\.$/.test(got[5]) && /programs \[21\]\[22\]\.$/.test(got[0]) && /Mumbai \[27\]\.$/.test(got[1]) && /two \[7\]\.$/.test(got[2]) && /2026 \[8\]\.$/.test(got[3]) && (got[4] === '' || /\[8\]\[12\]\.$/.test(got[4]))) || got;
  });
  // two parts of the plan compare the same two companies; one of the two tables is too thin
  const src = Object.fromEntries(['j1', 'j2', 'j3', 'k1', 'k2'].map((id) => [id, { module: 'competitor', title: `News ${id}`, date: '2026-12-01', text: `Text of ${id}.` }]));
  const cell = (text, ...sources) => ({ text, sources });
  const two = (rows, sides = ['JSW Dulux', 'Kansai Nerolac Paints']) => ({ capability: 'compare', status: 'done', output: { sides: sides.map((label) => ({ label })), rows: rows.map(([point, a, b]) => ({ point, cells: { [sides[0]]: a || cell(''), [sides[1]]: b || cell('') } })), differences: [], empty_sides: [] } });
  const GOOD = two([['Activities', cell('JSW Dulux invests in plants.', 'j1'), cell('Kansai Nerolac folds in Nerofix.', 'k1')], ['Pricing', cell('JSW Dulux raised prices.', 'j2'), cell('Kansai Nerolac raised dealer prices.', 'k2')]]);
  const THIN = two([['Growth goals', cell('JSW Dulux targets the top three.', 'j3')], ['Hiring', cell('JSW Dulux hires a chief.', 'j1')], ['Awards', cell('JSW Dulux won an award.', 'j2')], ['Price rises', cell('JSW Dulux raised prices by 3.5%.', 'j2'), cell('Kansai Nerolac raised dealer prices in September.', 'k2')]]);
  const show = (results) => ga.generateAnswer({ results, sources: src, ai: { budget: 0, used: 0, kept_for_answer: 0 } }, { tasks: Object.keys(results).map((id) => ({ task_id: id, capability: results[id].capability })) }, asked('compare them'), { request_id: 'r' }, { save: false, detailed: true });
  const FINDINGS = { capability: 'summarise', status: 'done', output: { findings: [{ text: 'JSW Dulux invests while Kansai Nerolac folds in Nerofix.', kind: 'fact', sources: ['j1', 'k1'] }] } };
  await check('a thin table next to a good one of the same two companies: its rows go into the good one, and nobody says "No comparison table is shown"; a thin table alone is still left out and said', async () => {
    const a = await show({ T1: GOOD, T2: THIN, T3: FINDINGS });
    const b = await show({ T2: THIN, T3: FINDINGS });
    const other = await show({ T1: two([['x', cell('Tesla cut prices.', 'j1'), cell('BYD cut prices.', 'k1')], ['y', cell('Tesla opened a plant.', 'j2'), cell('BYD opened a plant.', 'k2')]], ['Tesla', 'BYD']), T2: THIN, T3: FINDINGS });
    const tables = (r) => r.sections.filter((s) => s.kind === 'table');
    const [t] = tables(a);
    const both = t.rows.filter((r) => r.cells.every((x) => x.text)).length;
    const said = (r) => /No comparison table is shown/.test(r.answer_text);
    return (tables(a).length === 1 && !said(a) && both / t.rows.length >= 0.5 && t.rows[0].point === 'Activities' && !t.rows.some((r) => 'thin' in r) && tables(b).length === 0 && said(b) && tables(other).length === 1 && said(other)) || { a: t.rows, said: said(a), b: [tables(b).length, said(b)], o: [tables(other).length, said(other)] };
  });
  // "What is JSW Dulux doing?", "what about Nerolac", "compare them"
  const saidOf = (company, ids) => ({ status: 'answered', summary: `${company} is busy [1].`, confidence: { level: 'good', label: 'Good' }, turn: { typed: `What is ${company} doing?`, question: `What is ${company} doing?`, companies: [company], places: [] }, sources: ids.map((id, k) => ({ n: k + 1, title: `News ${id}`, module: 'competitor', signal_id: id })), sections: [{ title: 'Summary', kind: 'points', points: ids.map((id, k) => ({ text: `${company} opened a new store number ${id} for its customers in the west of the country.`, sources: [k + 1] })) }] });
  const chat = (...t) => t.flatMap(([typed, a], k) => [{ request_id: `t${k}`, role: 'user', content: typed, created_at: '2026-12-31T10:00:00Z' }, { request_id: `t${k}`, role: 'assistant', content: a.summary, created_at: '2026-12-31T10:00:01Z', ...a }]).reverse();
  const J = Array.from({ length: 6 }, (_, k) => `js${k}`); const K = Array.from({ length: 6 }, (_, k) => `kn${k}`);
  const TWO = chat(['What is JSW Dulux doing?', saidOf('JSW Dulux', J)], ['what about Nerolac', saidOf('Kansai Nerolac Paints', K)]);
  const step = (rows, typed, ai) => { fu.useFollowUpStore({ earlierMessages: async () => rows }); return fu.followUpStep({ on: true, request: { conversation_id: 'c', client_id: 'x', user_id: 'u', request_id: 'now', original_query: typed }, cleaned: { preprocessed_query: typed, companies_named: [], places_named: [] }, preprocess: async (r) => ({ preprocessed_query: r.original_query, time_expressions: [] }), deps: { getPrompt: async () => 'P', loadClient: async () => ({ companies: [{ name: 'JSW Dulux' }, { name: 'Kansai Nerolac Paints' }] }), isCommon: isCommonWord, askAI: async () => JSON.stringify(ai) } }); };
  const FULL = 'Compare what JSW Dulux and Kansai Nerolac Paints are doing';
  await check('"compare them" after an answer about each company: the news of those two answers go with the question; an ordinary follow-up and a first question carry none', async () => {
    const a = await step(TWO, 'compare them', { follow_up: true, kind: 'new_question', question: FULL });
    const b = await step(TWO, 'and only in India', { follow_up: true, kind: 'new_question', question: 'What is Kansai Nerolac Paints doing only in India?' });
    const e = a.asked.earlier_sources || [];
    const turns = fu.turnsFrom(TWO);
    const none = ['Do JSW Dulux and Kansai Nerolac Paints have plants in Kerala?', 'How does JSW Dulux compare with last year?', 'Compare Tesla and BYD'].map((q) => fu.earlierNewsOf(q, turns).length);
    if (!fu.earlierNewsOf(FULL, turns).length || none.some(Boolean)) return { none, full: fu.earlierNewsOf(FULL, turns).length };
    return (a.follow.status === 'follow_up' && eq(e.filter((x) => x.company === 'JSW Dulux').map((x) => x.signal_id), J) && eq(e.filter((x) => x.company !== 'JSW Dulux').map((x) => x.signal_id), K) && !b.asked.earlier_sources) || { a: a.follow, e, b: b.asked };
  });
  await check('the searches read those news first, each company for its own side; two searches of one company take different ones; a news outside the dates asked is left out; without earlier answers nothing changes', async () => {
    const news = [...J.map((id, k) => ({ id, title: `JSW Dulux story ${k}`, text: `JSW Dulux story ${k}.`, company: 'JSW Dulux', date: k === 5 ? '2025-01-01' : '2026-06-01' })), ...K.map((id, k) => ({ id, title: `Kansai Nerolac story ${k}`, text: `Kansai Nerolac Paints story ${k}.`, company: 'Kansai Nerolac Paints', date: '2026-06-01' })), ...Array.from({ length: 30 }, (_, k) => ({ id: `z${k}`, title: `JSW Dulux other ${k}`, text: `JSW Dulux other ${k}.`, company: 'JSW Dulux', date: '2026-12-01' }))];
    const earlier_sources = [...J.map((id) => ({ module: 'competitor', signal_id: id, company: 'JSW Dulux' })), ...K.map((id) => ({ module: 'competitor', signal_id: id, company: 'Kansai Nerolac Paints' }))];
    const tasks = [T('T1', 'retrieve_data', { query: 'jsw', companies: ['JSW Dulux'], modules: ['competitor'], date_from: '2026-01-01', date_to: '2026-12-31' }), T('T2', 'retrieve_data', { query: 'nerolac', companies: ['Kansai Nerolac Paints'], modules: ['competitor'] })];
    const go = async (request) => (await runIt(FULL, asked(FULL, { companies: named('JSW Dulux', 'Kansai Nerolac Paints') }), tasks, store(news.slice().reverse()), { custom: false, request })).run.results;
    const a = await go({ earlier_sources }); const b = await go({});
    const ids = (r) => r.output.items.map((it) => it.signal_id);
    return (eq(ids(a.T1).slice(0, 5), J.slice(0, 5)) && !ids(a.T1).includes('js5') && eq(ids(a.T2).slice(0, 6), K) && ids(a.T1).length === ids(b.T1).length && /^z/.test(ids(b.T1)[0])) || { a1: ids(a.T1), a2: ids(a.T2), b1: ids(b.T1) };
  });

  // ═══════════════════════════════════════════════════════════════════════
  console.log('\n6. "give me in 5 points" and "explain point 2 in detail"');
  await check('only an explanation is asked ("explain point 2 in detail", "what does point 3 mean"), or something more ("the risks of point 2", "what does it mean for us", "compare it")', () => {
    const yes = ['explain point 2 in detail', 'explain point 2', 'tell me more about point 3', 'more details please', 'what does point 2 mean', 'elaborate on the second one'].map(fu.onlyExplains);
    const no = ['what are the risks of point 2', 'what does point 2 mean for us', 'explain point 2 and compare it with Berger', 'why?', 'explain the pricing of Berger'].map(fu.onlyExplains);
    return (yes.every(Boolean) && !no.some(Boolean)) || { yes, no };
  });
  const understood = (goal, second = []) => ({ primary_goal: goal, secondary_goals: second, companies: named('Kansai Nerolac Paints'), removed_by_check: [] });
  await check('an explanation tells the facts (who, how much, when), never a list of risks or ideas; any other message keeps its goal and its plan', () => {
    const a = understood('risks', ['opportunities']); uq.explainOnly(a, { explain_only: true });
    const b = understood('risks'); uq.explainOnly(b, { about_a_point: true });
    const c = { ...understood('trends'), companies: [] }; uq.explainOnly(c, { explain_only: true });
    const plan = (goal, x) => bw.explainNotCompare({ preprocessed_query: 'Tell me more about the tax penalty of Kansai Nerolac', ...x }, { companies: named('Kansai Nerolac Paints') }, { requirements: [{ requirement_id: 'IR1', goal, analysis: ['summarise'] }] }).requirements[0].analysis.join();
    return (a.primary_goal === 'competitor_analysis' && !a.secondary_goals.length && b.primary_goal === 'risks' && c.primary_goal === 'fact_lookup' && plan('competitor_analysis', { about_a_point: true, explain_only: true }) === 'extract_facts,summarise' && plan('competitor_analysis', { about_a_point: true }) === 'summarise') || { a, b, c };
  });
  const LONG = { status: 'answered', confidence: { level: 'good', label: 'Good' }, sources: [1, 2, 3, 4, 5, 6, 7, 8].map((n) => ({ n, title: `News ${n}` })),
    summary: `JSW Dulux grows, Kansai Nerolac tightens [1][2].\n\n#### Leaders\n\nJSW Dulux named a new finance chief and a new business chief [3]. ${'Both of them join the board of the company as directors for a term of five years [3]. '.repeat(4)}\n\n#### Growth\n\nJSW Dulux aims for the top three in decorative paints and adds stores [4]. ${'It also widens its dealer reach in the west and in the south of the country this year [4]. '.repeat(4)}\n\n#### Merger\n\nKansai Nerolac folded Nerofix into the parent on November 30 [5]. ${'The tribunal had agreed to the plan of the two companies before the end of the month [5]. '.repeat(4)}`,
    sections: [{ title: 'Summary', kind: 'points', points: [{ text: 'JSW Dulux launched a colour tool.', sources: [6] }, { text: 'Punjab fined Kansai Nerolac.', sources: [7] }, { text: 'JSW Dulux launched a premium interior paint.', sources: [8] }] }] };
  await check('"give me in 5 points" made by code: one point for each subject of the answer (leaders, growth, merger), then what the Summary adds', () => {
    const t = fa.shortByCode(LONG, fa.lengthAsked('give me in 5 points', LONG.summary));
    const pts = String(t).split('\n').filter((l) => /^- /.test(l));
    return (pts.length === 5 && /finance chief/.test(pts[0]) && /top three/.test(pts[1]) && /Nerofix/.test(pts[2]) && /colour tool/.test(t)) || t;
  });
  await check('5 points of the AI that are a little long are used; far too long, or a claim that is not in the answer, are still refused', async () => {
    const pts = (n, extra = '') => Array.from({ length: 5 }, () => `- JSW Dulux aims for the top three in decorative paints and adds stores${' and adds stores'.repeat(n)}${extra} [4].`).join('\n');
    const go = async (first, second) => fa.rewordAnswer(LONG, `${LONG.summary}\n- JSW Dulux launched a colour tool. [6]`, 'give me in 5 points', { getPrompt: async () => 'P', isCommon: isCommonWord, askReword: async (m) => (m.length > 2 ? second : first) });
    const a = await go(pts(7), pts(8)); const four = await go(pts(1).split('\n').slice(1).join('\n'), pts(8));
    if ((four.answer.summary.match(/^- /gm) || []).length !== 5 || /made by code/.test(four.why)) return { four: four.why, s: four.answer.summary.slice(0, 200) };
    const b = await go(pts(20), pts(20)); const c = await go(pts(1, ' with Nippon'), pts(1, ' with Nippon'));
    return (/top three/.test(a.answer.summary) && (a.answer.summary.match(/^- /gm) || []).length === 5 && !/refused/.test(a.why) && /refused/.test(b.why) && /refused/.test(c.why)) || { a: [a.why, a.answer.summary.slice(0, 200)], b: b.why, c: c.why };
  });

  // ═══════════════════════════════════════════════════════════════════════
  console.log('\n7. The label never says more than the sources on the screen');
  const label = async (module, cites, evidence = 'sufficient') => {
    wt.usePrompts(async () => '{{points}} LIMITS {{limits}}');
    const sources = { a: { module, title: 'Birla Opus to invest', date: '2026-07-16', text: 'Birla Opus committed about 10,000 crore upfront to build a large coatings operation.' }, b: { module: 'competitor', title: 'Birla Opus adds plants', date: '2026-08-16', text: 'Birla Opus runs six plants across the country.' } };
    wt.useAi(async () => JSON.stringify({ covers_question: 'yes', answer: `Birla Opus committed about 10,000 crore upfront to build a large coatings operation ${cites.includes('b') ? '[1], and it runs six plants across the country [2]' : '[1]'}.`, details: [] }));
    const items = cites.map((id) => ({ source_id: id, ...sources[id] }));
    const a = await ga.generateAnswer({ results: { s1: { capability: 'retrieve_data', status: 'done', output: { items } }, v1: { capability: 'validate_evidence', status: 'done', output: { status: evidence, supported: 5, weak: 0, limitations: [], conflicts: [] } } }, sources, ai: { budget: 5, used: 1, kept_for_answer: 1 } }, { tasks: [{ task_id: 's1', capability: 'retrieve_data' }] }, asked('How much is Birla Opus investing?'), { request_id: 'r' }, { save: false, detailed: true });
    return a.confidence.label;
  };
  await check('one news: "rests on one source"; one report: "comes from one document"; two sources: as before', async () => {
    const got = [await label('competitor', ['a']), await label('custom', ['a']), await label('competitor', ['a', 'b'])];
    return eq(got, [ANSWER_TEXT.confidence.one_source, ANSWER_TEXT.confidence.one_document, ANSWER_TEXT.confidence.good]) || got;
  });

  fu.useFollowUpStore(null); wt.useStore(null); wt.useAi(null); wt.usePrompts(null); wt.useCustomSources(null); wt.useSecSources(null); wt.useReportRanking(null);
  console.warn = quiet;
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
