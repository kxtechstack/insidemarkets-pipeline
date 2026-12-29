/**
 * scripts/testDocCharts.js
 *
 * Tests for charts from the client's own documents (modules/dynamicRag/docCharts.js).
 * No server, no database, no real AI: everything is faked.
 *
 * Run: node scripts/testDocCharts.js
 */
require('dotenv').config();   // as the other tests (some helpers open the prompts table client on load)
const dc = require('../modules/dynamicRag/docCharts');
const answerer = require('../modules/dynamicRag/generateAnswer');
const wt = require('../modules/dynamicRag/runWorkflow');

let pass = 0;
let fail = 0;
async function check(name, fn) {
  try {
    const r = await fn();
    if (r === true) { pass += 1; console.log(`  ok   ${name}`); } else { fail += 1; console.log(`  FAIL ${name}\n       ${JSON.stringify(r).slice(0, 700)}`); }
  } catch (e) { fail += 1; console.log(`  FAIL ${name}\n       threw: ${e.stack}`); }
}
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// ── fake documents (as an annual report reads) ───────────────────────────
const AP_TEXT = 'Asian Paints Limited Integrated Annual Report 2025-26. Consolidated Financial Highlights (Rs in crores). Revenue from Operations for FY 2025-26 was 34,875.48 compared to 33,797.36 in FY 2024-25. Net Profit 3,667.52.';
const BERGER_TEXT = 'Berger Paints India Limited Annual Report 2024-25. Standalone figures in Rs crores. Revenue from Operations 11,544.71 for the year ended 31 March 2025.';
const INDIGO_TEXT = 'Indigo Paints Limited Annual Report 2024-25. All amounts in INR lakhs. Revenue from operations 1,40,501.68 for the year ended March 31, 2025.';
const KANSAI_USD = 'Kansai Paint annual report 2025. Amounts in USD million. Revenue from operations 3,890 for fiscal 2025.';

const docs = new Map([
  [1, { text: AP_TEXT, name: 'AP Annual Report' }],
  [2, { text: BERGER_TEXT, name: 'Berger Annual Report' }],
  [3, { text: INDIGO_TEXT, name: 'Indigo Annual Report' }],
  [5, { text: KANSAI_USD, name: 'Kansai Report' }],
]);
const POINTS = 'Asian Paints revenue from operations was Rs 34,875.48 crore in FY 2025-26 and 33,797.36 crore in FY 2024-25. Berger 11,544.71 crore. Indigo 1,40,501.68 lakhs. Kansai 3,890 million.';
const row = (o) => ({ company: 'Asian Paints', measure: 'Revenue from Operations', period: 'FY 2025-26', period_kind: 'year', value: '34,875.48', scale: 'crore', currency: 'INR', source: 1, ...o });

(async () => {
  console.log('\n1. Small helpers');
  await check('a number is found with any comma grouping (1,40,501.68 = 140501.68), never inside a bigger number', async () => {
    const r = [dc.numberIsIn('x 140501.68 y', '1,40,501.68'), dc.numberIsIn('x 1,40,501.68 y', '140,501.68'), dc.numberIsIn('x 140501.68', '501.68'), dc.numberIsIn('x 3,890 y', '3,89'), dc.numberIsIn('abc', '12')];
    return eq(r, [true, true, false, false, false]) || r;
  });
  await check('years of a period: "FY 2025-26" -> 2025, 2026; "FY26" -> 2026; "year ended 31 March 2025" -> 2025', async () => {
    const r = [dc.yearsOf('FY 2025-26'), dc.yearsOf('FY26'), dc.yearsOf('year ended 31 March 2025'), dc.yearsOf('last year')];
    return eq(r, [[2025, 2026], [2026], [2025], []]) || r;
  });
  await check('scale and currency words: lakhs, crores, Rs, INR, USD; an unknown word is null (row left out)', async () => {
    const r = [dc.scaleOf('Lakhs'), dc.scaleOf('crores'), dc.scaleOf('none'), dc.scaleOf('gazillion'), dc.currencyOf('Rs'), dc.currencyOf('INR'), dc.currencyOf('USD'), dc.currencyOf('not stated'), dc.currencyOf('doubloons')];
    return eq(r, ['lakh', 'crore', '', null, 'INR', 'INR', 'USD', '', null]) || r;
  });
  await check('the same measure: "Total Revenue from Operations" = "Revenue from operations"; consolidated is different', async () => {
    return (dc.measureKey('Total Revenue from Operations') === dc.measureKey('revenue from operations.') && dc.measureKey('Revenue from Operations (consolidated)') !== dc.measureKey('Revenue from Operations')) || 'diff';
  });

  console.log('\n2. Code checks every row the AI gives');
  await check('a correct row is kept', async () => {
    const r = dc.checkRows([row()], docs, POINTS);
    return (r.rows.length === 1 && r.rows[0].value === 34875.48 && r.rows[0].scale === 'crore' && r.rows[0].currency === 'INR') || r;
  });
  const dropped = async (name, bad, why) => check(`left out: ${name}`, async () => {
    const r = dc.checkRows([bad], docs, POINTS);
    return (r.rows.length === 0 && r.dropped.length === 1 && why.test(r.dropped[0].why)) || r.dropped;
  });
  await dropped('a value the document does not have (AI made it up)', row({ value: '35,000.00' }), /not written in the document/);
  await dropped('a value in the document but not in the answer', row({ value: '3,667.52' }), /not in the answer/);
  await dropped('a source that is not a client document (news)', row({ source: 4 }), /not a document/);
  await dropped('a year the document does not have', row({ period: 'FY 2019-20' }), /year not in the document/);
  await dropped('a period with no year', row({ period: 'last year' }), /no year/);
  await dropped('a scale the document does not use', row({ scale: 'million' }), /scale not written/);
  await dropped('a currency the document does not use', row({ currency: 'USD' }), /currency not written/);
  await dropped('"Q2" called a full year', row({ period: 'Q2 FY 2025-26' }), /reads as a quarter/);
  await dropped('an unknown kind of period', row({ period_kind: 'decade' }), /kind of period/);
  await dropped('a value that is not a number', row({ value: 'strong' }), /not a number/);
  await dropped('a company missing', row({ company: '' }), /missing/);

  console.log('\n3. The chart from checked rows');
  await check('one company, 2 years -> a line, oldest year first, values as written (crore, never converted to USD)', async () => {
    const { rows } = dc.checkRows([row(), row({ period: 'FY 2024-25', value: '33,797.36' })], docs, POINTS);
    const { charts } = dc.chartsFromRows(rows, { question: 'Asian Paints revenue for the last 2 years' });
    const c = charts[0] || {};
    return (charts.length === 1 && c.kind === 'line' && eq(c.labels, ['FY 2024-25', 'FY 2025-26']) && eq(c.series[0].values, [33797.36, 34875.48])
      && c.unit === 'INR crore' && eq(c.value_text, { prefix: 'INR ', suffix: ' cr' }) && eq(c.sources, [1]) && c.from_documents === true && !/AP Annual Report|your documents|^From /i.test(c.note)) || c;
  });
  await check('companies of one currency, crore and lakh -> a bar, lakh converted to crore (1,40,501.68 lakh = 1,405.02 crore), said in the note', async () => {
    const { rows } = dc.checkRows([
      row({ period: 'FY 2024-25', value: '33,797.36' }),
      row({ company: 'Berger Paints', period: 'year ended 31 March 2025', value: '11,544.71', source: 2 }),
      row({ company: 'Indigo Paints', period: 'year ended March 31, 2025', value: '1,40,501.68', scale: 'lakhs', source: 3 }),
    ], docs, POINTS);
    const { charts } = dc.chartsFromRows(rows, { question: 'all competitors revenue last year' });
    const c = charts[0] || {};
    return (c.kind === 'bar' && eq(c.labels, ['Asian Paints', 'Berger Paints', 'Indigo Paints']) && eq(c.series[0].values, [33797.36, 11544.71, 1405.02])
      && /Shown in crore/.test(c.note) && /Periods:/.test(c.note) && eq(c.sources, [1, 2, 3])) || c;
  });
  await check('another currency is NEVER mixed in: the USD company is left out and said', async () => {
    const { rows } = dc.checkRows([
      row({ period: 'FY 2024-25', value: '33,797.36' }),
      row({ company: 'Berger Paints', period: 'year ended 31 March 2025', value: '11,544.71', source: 2 }),
      row({ company: 'Kansai Paint', period: 'fiscal 2025', value: '3,890', scale: 'million', currency: 'USD', source: 5 }),
    ], docs, POINTS);
    const made = dc.chartsFromRows(rows, {});
    const c = made.charts[0] || {};
    return (c.kind === 'bar' && eq(c.labels, ['Asian Paints', 'Berger Paints']) && made.left_out === 1 && c.unit === 'INR crore') || made;
  });
  await check('quarters are never mixed with years', async () => {
    const rows = [
      { company: 'A', measure: 'Revenue', period: 'FY 2025', kind: 'year', value: 10, scale: 'crore', currency: 'INR', source: 1, years: [2025], doc: 'd' },
      { company: 'B', measure: 'Revenue', period: 'Q2 2025', kind: 'quarter', value: 3, scale: 'crore', currency: 'INR', source: 2, years: [2025], doc: 'd' },
    ];
    const made = dc.chartsFromRows(rows, {});
    return made.charts.length === 0 || made;
  });
  await check('one number only -> no chart (2 numbers needed, as SEC)', async () => {
    const { rows } = dc.checkRows([row()], docs, POINTS);
    return dc.chartsFromRows(rows, {}).charts.length === 0 || 'chart';
  });
  await check('"share" asked -> a pie with the not-a-market-share note; a negative value -> a bar', async () => {
    const mk = (c, v) => ({ company: c, measure: 'Revenue', period: 'FY 2025', kind: 'year', value: v, scale: 'crore', currency: 'INR', source: 1, years: [2025], doc: 'd' });
    const pie = dc.chartsFromRows([mk('A', 10), mk('B', 5)], { question: 'revenue share of A and B' }).charts[0];
    const neg = dc.chartsFromRows([mk('A', 10), mk('B', -5)], { question: 'revenue share of A and B' }).charts[0];
    return (pie.kind === 'pie' && /not a market share/.test(pie.note) && neg.kind === 'bar') || { pie, neg };
  });
  await check('two different values for the same company and year -> both left out (no guessing)', async () => {
    const mk = (c, v) => ({ company: c, measure: 'Revenue', period: 'FY 2025', kind: 'year', value: v, scale: 'crore', currency: 'INR', source: 1, years: [2025], doc: 'd' });
    const made = dc.chartsFromRows([mk('A', 10), mk('A', 12), mk('B', 5)], {});
    return made.charts.length === 0 || made;
  });
  await check('TEST 15 Dec: same size groups -> the consolidated figure is charted (not "sale of products", not standalone)', async () => {
    const mk = (m, y, v) => ({ company: 'Asian Paints', measure: m, period: `FY ${y}`, kind: 'year', value: v, scale: 'crore', currency: '', source: 1, years: [y], doc: 'd' });
    const rows = [mk('Revenue from sale of products and services', 2025, 29421.1), mk('Revenue from sale of products and services', 2026, 30680.2),
      mk('Revenue from operations (standalone)', 2025, 29552.65), mk('Revenue from operations (standalone)', 2026, 30769.48),
      mk('Consolidated revenue from operations', 2025, 33905.62), mk('Consolidated revenue from operations', 2026, 35583.54)];
    const c = dc.chartsFromRows(rows, { question: 'Give me Asian Paints revenue for the last 2 years' }).charts[0];
    return (eq(c.series[0].values, [33905.62, 35583.54]) && c.title === 'Asian Paints: Consolidated revenue from operations (crore)' && !/not stated/.test(c.title)) || c;
  });
  await check('same size, none consolidated -> the measure closest to the question words; more companies beat one company', async () => {
    const mk = (co, m, y, v) => ({ company: co, measure: m, period: `FY ${y}`, kind: 'year', value: v, scale: 'crore', currency: 'INR', source: 1, years: [y], doc: 'd' });
    const a = dc.chartsFromRows([mk('A', 'Other income', 2025, 1), mk('A', 'Other income', 2026, 2), mk('A', 'Net sales', 2025, 5), mk('A', 'Net sales', 2026, 6)], { question: 'A net sales trend' }).charts[0];
    const b = dc.chartsFromRows([mk('A', 'Net sales', 2025, 5), mk('A', 'Net sales', 2026, 6), mk('A', 'Profit', 2026, 1), mk('B', 'Profit', 2026, 2)], { question: 'net sales and profit of A and B' }).charts[0];
    return (eq(a.series[0].values, [5, 6]) && b.kind === 'bar' && eq(b.labels, ['A', 'B'])) || { a, b };
  });
  await check('main figures (Sneha 15 Dec): Berger and Indigo main revenue are ONE measure though named differently -> a bar, lakh made crore, each line named in the note', async () => {
    const { rows } = dc.checkRows([
      row({ company: 'Berger Paints', measure: 'Revenue from Operations', period: 'year ended 31 March 2025', value: '11,544.71', source: 2, metric: 'revenue', main: true }),
      row({ company: 'Indigo Paints', measure: 'Total revenue from operations (consolidated)', period: 'year ended March 31, 2025', value: '1,40,501.68', scale: 'lakhs', source: 3, metric: 'revenue', main: 'true' }),
      row({ company: 'Berger Paints', measure: 'Gross revenue', period: 'year ended 31 March 2025', value: '11,544.71', source: 2 }),
    ], docs, POINTS);
    const c = dc.chartsFromRows(rows, { question: 'all competitors revenue last year' }).charts[0] || {};
    return (c.kind === 'bar' && eq(c.labels, ['Berger Paints', 'Indigo Paints']) && eq(c.series[0].values, [11544.71, 1405.02]) && /^Revenue: Berger Paints vs Indigo Paints/.test(c.title)
      && /Main figure of each company: Berger Paints: Revenue from Operations; Indigo Paints: Total revenue from operations \(consolidated\)/.test(c.note)) || c;
  });
  await check('a main group is charted before a bigger group of other lines; main without a metric is not main', async () => {
    const mk = (m, y, v, extra) => ({ company: 'A', measure: m, period: `FY ${y}`, kind: 'year', value: v, scale: 'crore', currency: 'INR', source: 1, years: [y], doc: 'd', metric: '', main: false, ...extra });
    const rows = [mk('Sale of products', 2024, 1), mk('Sale of products', 2025, 2), mk('Sale of products', 2026, 3),
      mk('Revenue from operations', 2025, 10, { metric: 'revenue', main: true }), mk('Revenue from operations', 2026, 11, { metric: 'revenue', main: true })];
    const c = dc.chartsFromRows(rows, {}).charts[0];
    const { rows: r2 } = dc.checkRows([row({ main: true })], docs, POINTS);
    return (eq(c.series[0].values, [10, 11]) && c.title === 'A: Revenue from operations (INR crore)' && r2[0].main === false) || { c, r2 };
  });
  await check('TEST 15 Dec: Berger in crore + Indigo in lakh, 2 years each -> shown in CRORE (the biggest scale), never "1,188,025 lakh"', async () => {
    const mk = (c, y, v, scale) => ({ company: c, measure: 'Revenue', period: `FY ${y}`, kind: 'year', value: v, scale, currency: '', source: 1, years: [y], doc: 'd', metric: 'revenue', main: true });
    const c = dc.chartsFromRows([mk('Indigo', 2025, 134067.29, 'lakh'), mk('Indigo', 2026, 140501.68, 'lakh'), mk('Berger', 2025, 11544.71, 'crore'), mk('Berger', 2026, 11880.25, 'crore')], {}).charts[0];
    return (c.unit === 'crore' && eq(c.series.find((s) => s.name === 'Indigo').values, [1340.67, 1405.02]) && eq(c.series.find((s) => s.name === 'Berger').values, [11544.71, 11880.25])) || c;
  });
  await check('a long note of a document chart is drawn on several lines; an SEC chart note is exactly as before', async () => {
    const ci = require('../modules/dynamicRag/chartImage');
    const long = 'word '.repeat(60).trim();
    const doc = ci.chartConfig({ kind: 'bar', title: 't', labels: ['A'], series: [{ name: 'x', values: [1] }], note: long, from_documents: true, value_text: { prefix: '', suffix: ' cr' } });
    const sec = ci.chartConfig({ kind: 'bar', title: 't', labels: ['A'], series: [{ name: 'x', values: [1] }], note: long });
    const lines = doc.options.plugins.subtitle.text;
    return (Array.isArray(lines) && lines.length === 3 && lines.every((l) => l.length <= 115) && lines.join(' ') === long && sec.options.plugins.subtitle.text === long) || { lines, sec: sec.options.plugins.subtitle.text };
  });
  await check('several companies over several years -> a line per company', async () => {
    const mk = (c, y, v) => ({ company: c, measure: 'Revenue', period: `FY ${y}`, kind: 'year', value: v, scale: 'crore', currency: 'INR', source: 1, years: [y], doc: 'd' });
    const c = dc.chartsFromRows([mk('A', 2024, 1), mk('A', 2025, 2), mk('B', 2025, 3)], {}).charts[0];
    return (c.kind === 'line' && eq(c.labels, ['2024', '2025']) && eq(c.series.map((s) => s.values), [[1, 2], [null, 3]])) || c;
  });

  console.log('\n4. The whole step (fake AI)');
  const run = {
    sources: {
      d1a: { module: 'custom', text: AP_TEXT.slice(0, 120), document: { source_id: 'doc-ap', short_title: 'AP Annual Report' } },
      d1b: { module: 'custom', text: AP_TEXT.slice(100), document: { source_id: 'doc-ap', short_title: 'AP Annual Report' } },
      n1: { module: 'market', text: 'News says Asian Paints revenue was 40,000 crore in FY 2025-26.' },
    },
  };
  const book = { list: [
    { n: 1, module: 'custom', source_id: 'd1a', same_link: [], document: { source_id: 'doc-ap', short_title: 'AP Annual Report' } },
    { n: 2, module: 'market', source_id: 'n1', same_link: [] },
  ] };
  const points = [
    { text: 'Facts: Asian Paints revenue from operations was 34,875.48 crore in FY 2025-26 and 33,797.36 crore in FY 2024-25', sources: [1] },
    { text: 'Facts: News says revenue was 40,000 crore', sources: [2] },
  ];
  let calls = [];
  const ask = (rows) => async (m) => { calls.push(m); if (rows instanceof Error) throw rows; return typeof rows === 'string' ? rows : JSON.stringify({ rows }); };
  const base = (over = {}) => ({ run, understood: { metrics: ['revenue'] }, question: 'Asian Paints revenue for the last 2 years', points, book, callsLeft: 3, on: true,
    ask: ask([row(), row({ period: 'FY 2024-25', value: '33,797.36' }), row({ value: '40,000', source: 2 })]),
    readReply: wt.readReplyText, prompt: async () => 'Q {{question}} M {{metrics}} P {{points}} D {{documents}}', fill: wt.fillVars, ...over });
  await check('AP revenue 2 years: 1 AI call, a line chart; the news number (source 2) is never charted', async () => {
    calls = [];
    const r = await dc.docCharts(base());
    const c = r.charts[0] || {};
    return (r.ai_calls === 1 && calls.length === 1 && c.kind === 'line' && eq(c.series[0].values, [33797.36, 34875.48]) && eq(c.sources, [1])
      && /left out \(not a document the answer cites\)/.test(r.notes.join())) || r;
  });
  await check('29 Dec (Sneha): the chart line under the heading never says where the numbers come from or how many were left out; that goes to the notes', async () => {
    const src = require('fs').readFileSync(require.resolve('../modules/dynamicRag/docCharts'), 'utf8');
    return (!/charts\[0\]\.note \+=/.test(src) && /out\.notes\.push\(`document chart: \$\{made\.left_out\} other number\(s\) not charted`\)/.test(src) && !/From your documents/.test(src)) || 'still on the chart';
  });
  await check('the AI reads the text of ALL pieces of the document (one source number), and no news text', async () => {
    calls = [];
    await dc.docCharts(base());
    const msg = calls[0][0].content;
    return (/33,797.36/.test(msg) && /Rs in crores/.test(msg) && !/News says Asian Paints revenue was 40,000/.test(msg.split(' D ')[1])) || msg;
  });
  const noCall = async (name, over) => check(`no AI call and no chart: ${name}`, async () => {
    calls = [];
    const r = await dc.docCharts(base(over));
    return (r.ai_calls === 0 && calls.length === 0 && r.charts.length === 0) || r;
  });
  await noCall('the switch is off', { on: false });
  await noCall('the question names no measure', { understood: { metrics: [] } });
  await noCall('no AI call left (15-call limit kept)', { callsLeft: 0 });
  await noCall('only news sources (news numbers are never charted)', { book: { list: [book.list[1]] }, points: [points[1]] });
  await noCall('document points with no numbers', { points: [{ text: 'Asian Paints grew', sources: [1] }] });
  await noCall('the prompt is missing or off', { prompt: async () => null });
  await check('the AI call fails -> no chart, the reason kept, never a throw', async () => {
    const r = await dc.docCharts(base({ ask: ask(new Error('timeout')) }));
    return (r.charts.length === 0 && r.ai_calls === 1 && /AI call failed/.test(r.notes.join())) || r;
  });
  await check('an unreadable reply -> no chart', async () => {
    const r = await dc.docCharts(base({ ask: ask('sorry I cannot') }));
    return (r.charts.length === 0 && /not readable/.test(r.notes.join())) || r;
  });

  console.log('\n5. In the answer (generateAnswer)');
  const fakeRun = () => ({
    results: { t1: { capability: 'extract_facts', status: 'done', output: { findings: [{ text: 'Asian Paints revenue from operations was 34,875.48 crore in FY 2025-26 and 33,797.36 crore in FY 2024-25.', kind: 'fact', sources: ['d1a'] }] } } },
    sources: { d1a: { ...run.sources.d1a, title: 'AP Annual Report', date: '2026-05-10' }, d1b: { ...run.sources.d1b, title: 'AP Annual Report', date: '2026-05-10' } },
    ai: { budget: 10, used: 4, kept_for_answer: 1 },
  });
  const wf = { tasks: [{ id: 't1', capability: 'extract_facts' }] };
  const und = { question_text: 'Asian Paints revenue for the last 2 years', metrics: ['revenue'] };
  const prompts = { dynamic_rag_doc_chart_v1: 'DOCCHART {{question}} {{points}} {{documents}}' };
  wt.usePrompts(async (id) => prompts[id] || null);   // the answer prompt missing -> code writes the answer (no AI)
  let aiAsked = 0;
  wt.useAi(async (m) => { aiAsked += 1; return JSON.stringify({ rows: [row({ source: 1 }), row({ period: 'FY 2024-25', value: '33,797.36', source: 1 })] }); });
  await check('switch on: the answer gets the document chart (after any SEC chart), counted in ai_calls; its source is in the Key Signals', async () => {
    aiAsked = 0;
    const a = await answerer.generateAnswer(fakeRun(), wf, und, { request_id: 'r', original_query: und.question_text }, { save: false, docCharts: true, draw: false });
    const c = (a.charts || [])[0] || {};
    const keyNs = a.sources.map((x) => x.n);
    return (aiAsked === 1 && a.ai_calls === 1 && c.kind === 'line' && c.from_documents && eq(c.series[0].values, [33797.36, 34875.48]) && c.sources.every((n) => keyNs.includes(n))) || { aiAsked, calls: a.ai_calls, charts: a.charts, check: a.check };
  });
  await check('must not change: switch off -> no charts key, no AI call (the answer exactly as before)', async () => {
    aiAsked = 0;
    const a = await answerer.generateAnswer(fakeRun(), wf, und, { request_id: 'r', original_query: und.question_text }, { save: false, docCharts: false });
    return (!('charts' in a) && aiAsked === 0 && a.ai_calls === 0 && !a.check.doc_chart) || { keys: Object.keys(a), aiAsked };
  });
  await check('must not change: aiCalls 0 (as every old test) -> no AI call even with the switch on', async () => {
    aiAsked = 0;
    const a = await answerer.generateAnswer(fakeRun(), wf, und, { request_id: 'r', original_query: und.question_text }, { save: false, docCharts: true, aiCalls: 0 });
    return (!('charts' in a) && aiAsked === 0) || { keys: Object.keys(a), aiAsked };
  });
  await check('a failing AI call or even a throw inside the document chart never breaks the answer', async () => {
    wt.useAi(async () => { throw new Error('boom'); });
    const a = await answerer.generateAnswer(fakeRun(), wf, und, { request_id: 'r', original_query: und.question_text }, { save: false, docCharts: true });
    wt.usePrompts(async (id) => { if (id === 'dynamic_rag_doc_chart_v1') throw new Error('db down'); return null; });
    const b = await answerer.generateAnswer(fakeRun(), wf, und, { request_id: 'r', original_query: und.question_text }, { save: false, docCharts: true });
    wt.usePrompts(async (id) => prompts[id] || null);
    return (typeof a.summary === 'string' && !('charts' in a) && /AI call failed/.test(String(a.check.doc_chart))
      && typeof b.summary === 'string' && !('charts' in b) && /document chart failed: db down/.test(String(b.check.doc_chart))) || { a: a.check, b: b.check };
  });
  await check('the chart is drawn with its own unit ("INR 34,875.48 cr" on the bars, never "$")', async () => {
    const ci = require('../modules/dynamicRag/chartImage');
    const fmt = ci.valueWriter({ value_text: { prefix: 'INR ', suffix: ' cr' } });
    const cfg = ci.chartConfig({ kind: 'bar', title: 't', labels: ['A'], series: [{ name: 'x', values: [34875.48] }], value_text: { prefix: 'INR ', suffix: ' cr' } });
    const old = ci.chartConfig({ kind: 'bar', title: 't', labels: ['A'], series: [{ name: 'x', values: [63364] }] });
    return (fmt(34875.48) === 'INR 34,875.48 cr' && fmt(-5) === '-INR 5 cr' && cfg.options.scales.y.ticks.callback(1000) === 'INR 1,000 cr'
      && old.options.scales.y.ticks.callback(63364) === '$63.4B' && ci.valueWriter({}) === ci.money) || { a: fmt(34875.48), b: cfg.options.scales.y.ticks.callback(1000) };
  });

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
