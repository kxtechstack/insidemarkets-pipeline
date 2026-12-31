/**
 * modules/dynamicRag/docCharts.js
 *
 * 15 Dec (Sneha): charts from the numbers in the client's OWN DOCUMENTS
 * (annual reports, uploaded files), like the SEC charts. "Give me Asian Paints
 * revenue for the last 2 years", "all competitors' revenue last year".
 * News numbers are NEVER charted (too many misleading numbers in news).
 *
 * In plain words:
 *   1. Only when the switch is on (DR_DOC_CHARTS=on), the question names a
 *      measure (Step 5 "metrics": revenue, sales, profit ...), the answer's
 *      points cite a client document and hold numbers, and an AI call is left.
 *   2. ONE AI call (prompt dynamic_rag_doc_chart_v1) reads those points and the
 *      documents' text and gives rows: company, period, kind of period,
 *      measure, value, scale (crore, lakh, million ...), currency, document.
 *   3. CODE checks every row; one failed check = the row is left out:
 *      - the document is one the answer's points cite
 *      - the value is written in that document AND in a point of the answer
 *      - a year of the period is in the document
 *      - the scale word and the currency (when given) are in the document
 *      - the kind of period fits the period ("Q2" is a quarter)
 *   4. Rows are charted only with rows of the SAME currency, the SAME measure
 *      and the SAME kind of period (the biggest such group; what is left out
 *      is said). Never one currency into another. The scale is converted
 *      within one currency (1 crore = 100 lakh = 10 million).
 *   5. 2 numbers or more make a chart (as the SEC charts, 4 Dec):
 *        one company over periods -> line; companies compared -> bar;
 *        "share" asked -> pie (bar when a value is below zero).
 *   Anything missing or failing = no chart; the answer is exactly as before.
 */

const { DOC_CHARTS_ON, DOC_CHART_PROMPT_ID, DOC_CHART_DOC_CHARS, DOC_CHART_TIMEOUT_MS, DOC_CHART_MAX_TOKENS } = require('./chatConfig');

const SCALES = { '': 1, thousand: 1e3, lakh: 1e5, million: 1e6, crore: 1e7, billion: 1e9 };
// the words a document uses for each scale (grammar of numbers, not a topic list)
const SCALE_WORDS = {
  thousand: /\b(thousands?|'000s?|000s)\b/i,
  lakh: /\b(lakhs?|lacs?)\b/i,
  million: /\b(millions?|mn|mio)\b/i,
  crore: /\b(crores?|cr)\b\.?/i,
  billion: /\b(billions?|bn)\b/i,
};
const CURRENCIES = {
  INR: { words: /₹|\bINR\b|\bRs\.?(?=\s|\d|$)|\brupees?\b/i, mark: 'INR ' },
  USD: { words: /\$|\bUSD\b|\bUS dollars?\b/i, mark: '$' },
  EUR: { words: /€|\bEUR\b|\beuros?\b/i, mark: '€' },
  GBP: { words: /£|\bGBP\b|\bpounds? sterling\b/i, mark: '£' },
  JPY: { words: /¥|\bJPY\b|\byen\b/i, mark: 'JPY ' },
  CNY: { words: /\bCNY\b|\bRMB\b|\byuan\b|\brenminbi\b/i, mark: 'CNY ' },
  AED: { words: /\bAED\b|\bdirhams?\b/i, mark: 'AED ' },
};
const SCALE_SHORT = { '': '', thousand: ' K', lakh: ' lakh', million: ' M', crore: ' cr', billion: ' B' };
const PERIOD_KINDS = ['year', 'half', 'quarter', 'month', 'other'];
const SHARE_ASKED = /\b(share|shares|composition|split|breakdown|portion|proportion|percentage)\b/i;
const MAX_CHARTS = 1;

const clean = (s, n = 120) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim().slice(0, n);
const digitsOnly = (s) => String(s || '').replace(/,/g, '');

/** "1,40,501.68" / "(1,133)" / "-29.5" -> number (null when not a plain number) */
function numberOf(text) {
  const t = String(text == null ? '' : text).trim();
  const neg = /^\(.*\)$/.test(t) || /^[-−]/.test(t);
  const m = digitsOnly(t).match(/\d+(?:\.\d+)?/);
  if (!m) return null;
  const v = Number(m[0]);
  return Number.isFinite(v) ? (neg ? -v : v) : null;
}
/** The number as written, without its thousands commas ("1,40,501.68" -> "140501.68") */
const plainDigits = (text) => { const m = digitsOnly(text).match(/\d+(?:\.\d+)?/); return m ? m[0] : ''; };

/** Is this number written in the text (any comma grouping: 1,40,501.68 = 140,501.68)? */
function numberIsIn(text, valueText) {
  const want = plainDigits(valueText);
  if (!want) return false;
  const flat = digitsOnly(text);
  const re = new RegExp(`(^|[^\\d.])${want.replace('.', '\\.')}(?![\\d])`);
  return re.test(flat);
}

/** The years a period names: "2025-26" -> [2025, 2026], "FY26" -> [2026], "March 31, 2026" -> [2026] */
function yearsOf(period) {
  const p = String(period || '');
  const out = new Set();
  for (const m of p.matchAll(/\b(19|20)(\d{2})\s*[-–/]\s*(\d{2})\b/g)) { out.add(Number(m[1] + m[2])); out.add(Number(m[1] + m[3])); }
  for (const m of p.matchAll(/\b(19|20)\d{2}\b/g)) out.add(Number(m[0]));
  for (const m of p.matchAll(/\bFY\s?'?(\d{2})\b/gi)) out.add(2000 + Number(m[1]));
  return [...out].filter((y) => y >= 1990 && y <= 2100);
}
/** Is a year of the period written in the document ("2026", or "-26" / "FY26" for 2026)? */
function yearIsIn(text, period) {
  const t = String(text || '');
  return yearsOf(period).some((y) => {
    const yy = String(y).slice(2);
    return new RegExp(`\\b${y}\\b`).test(t) || new RegExp(`(\\b(19|20)\\d{2}\\s*[-–/]\\s*${yy}\\b)|\\bFY\\s?'?${yy}\\b`, 'i').test(t);
  });
}
/** The kind of period the words show (a quarter or a half), else null */
function kindShown(period) {
  const p = String(period || '');
  if (/\bQ[1-4]\b|\bquarter/i.test(p)) return 'quarter';
  if (/\bH[12]\b|\bhalf\b|\bsix months\b|\b6 months\b/i.test(p)) return 'half';
  if (/\b(nine|9) months\b/i.test(p)) return 'other';
  return null;
}
const scaleOf = (w) => {
  const s = String(w || '').toLowerCase().trim();
  if (!s || /^(none|units?|as reported|n\/?a)$/.test(s)) return '';
  for (const [k, re] of Object.entries(SCALE_WORDS)) if (re.test(s)) return k;
  return null;   // a word we do not know -> the row is left out
};
const currencyOf = (w) => {
  const s = String(w || '').trim();
  if (!s || /^(none|not stated|n\/?a|unknown)$/i.test(s)) return '';
  for (const [k, c] of Object.entries(CURRENCIES)) if (k === s.toUpperCase() || c.words.test(s)) return k;
  return null;
};
/** "Total revenue from operations" = "Revenue from Operations" */
const measureKey = (m) => clean(m, 200).toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').replace(/^\s*(total|net total)\s+/, '').replace(/\s+/g, ' ').trim();

/**
 * Code's check of the AI's rows.
 * @param rows  the AI's rows
 * @param docs  Map(n -> { text, name }) the client documents the answer's points cite
 * @param pointsText  the text of the answer's points (the value must be in it)
 * @returns { rows: [checked row], dropped: [{ row, why }] }
 */
function checkRows(rows, docs, pointsText) {
  const kept = [];
  const dropped = [];
  for (const r of Array.isArray(rows) ? rows : []) {
    const why = (() => {
      if (!r || typeof r !== 'object') return 'not a row';
      const doc = docs.get(Number(r.source));
      if (!doc) return 'not a document the answer cites';
      const company = clean(r.company, 80);
      const measure = clean(r.measure, 120);
      const period = clean(r.period, 60);
      if (!company || !measure || !period) return 'company, measure or period missing';
      const value = numberOf(r.value);
      if (value == null) return 'value is not a number';
      if (!numberIsIn(doc.text, r.value)) return 'value not written in the document';
      if (!numberIsIn(pointsText, r.value)) return 'value not in the answer';
      if (!yearsOf(period).length) return 'period has no year';
      if (!yearIsIn(doc.text, period)) return 'year not in the document';
      const kind = PERIOD_KINDS.includes(String(r.period_kind || '').toLowerCase()) ? String(r.period_kind).toLowerCase() : null;
      if (!kind) return 'kind of period not known';
      const shown = kindShown(period);
      if (shown && shown !== kind) return `period reads as a ${shown}, not a ${kind}`;
      const scale = scaleOf(r.scale);
      if (scale === null) return 'scale word not known';
      if (scale && !SCALE_WORDS[scale].test(doc.text)) return 'scale not written in the document';
      const currency = currencyOf(r.currency);
      if (currency === null) return 'currency not known';
      if (currency && !CURRENCIES[currency].words.test(doc.text)) return 'currency not written in the document';
      // 15 Dec (Sneha: "it should give the main revenue"): the AI says which
      // asked measure the row is (metric) and whether it is the company's
      // MAIN figure for it (total revenue, profit for the year, total assets)
      const metric = clean(r.metric, 60);
      const main = (r.main === true || String(r.main).toLowerCase() === 'true') && Boolean(metric);
      kept.push({ company, measure, period, kind, value, scale, currency, source: Number(r.source), years: yearsOf(period), doc: doc.name, metric, main });
      return null;
    })();
    if (why) dropped.push({ row: r, why });
  }
  return { rows: kept, dropped };
}

/**
 * The chart from checked rows: the biggest group of the same currency,
 * measure and kind of period (and a stated scale or none for all).
 * @returns { charts: [chart], left_out: number }
 */
function chartsFromRows(rows, { question = '', title = '' } = {}) {
  const groups = new Map();
  for (const r of rows) {
    // the MAIN figures of the companies are one measure whatever each report
    // calls its line ("Revenue from operations", "Total revenue from operations")
    const key = r.main ? ['main', r.currency || '-', measureKey(r.metric), r.kind, r.scale ? 'scaled' : 'plain'].join('|')
      : [r.currency || '-', measureKey(r.measure), r.kind, r.scale ? 'scaled' : 'plain'].join('|');
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(r);
  }
  // one row per company and period: two different values for the same one = both left out
  const tidy = (list) => {
    const by = new Map();
    for (const r of list) {
      const k = `${r.company.toLowerCase()}|${Math.max(...r.years)}|${r.period.toLowerCase()}`;
      if (!by.has(k)) by.set(k, []);
      by.get(k).push(r);
    }
    return [...by.values()].filter((xs) => xs.every((x) => x.value * SCALES[x.scale] === xs[0].value * SCALES[xs[0].scale])).map((xs) => xs[0]);
  };
  // 15 Dec (Sneha, TEST: "Asian Paints revenue" charted "Revenue from sale of
  // products", Berger charted standalone): of the groups, the one with the
  // most numbers, then the most companies, then the whole-group
  // (consolidated) figures, then the measure closest to the question's words
  const asked = new Set(String(question || '').toLowerCase().match(/[a-z]{3,}/g) || []);
  const companiesIn = (g) => new Set(g.map((r) => r.company.toLowerCase())).size;
  const isConsolidated = (g) => (/\bconsolidated\b/.test(measureKey(g[0].measure)) ? 1 : 0);
  const closeness = (g) => { const w = measureKey(g[0].measure).split(' ').filter((x) => x.length >= 3); return w.length ? w.filter((x) => asked.has(x)).length / w.length : 0; };
  const ranked = [...groups.values()].map(tidy).filter((g) => g.length >= 2)
    .sort((a, b) => ((b[0].main ? 1 : 0) - (a[0].main ? 1 : 0)) || (b.length - a.length) || (companiesIn(b) - companiesIn(a)) || (isConsolidated(b) - isConsolidated(a)) || (closeness(b) - closeness(a)));
  if (!ranked.length) return { charts: [], left_out: rows.length };
  const g = ranked[0];
  // the scale used most in the group; the others converted to it (same currency only)
  // 15 Dec (TEST: Berger in crore + Indigo in lakh came out as "1,188,025
  // lakh"): the BIGGEST scale used is shown, so the numbers stay short
  const target = g.map((r) => r.scale).sort((a, b) => SCALES[b] - SCALES[a])[0];
  const conv = (r) => Math.round((r.value * SCALES[r.scale] / SCALES[target]) * 100) / 100;
  const currency = g[0].currency;
  // (no "currency not stated" in the title: the note says the numbers are as reported)
  const unitText = [currency, target].filter(Boolean).join(' ');
  const valueText = { prefix: currency ? CURRENCIES[currency].mark : '', suffix: SCALE_SHORT[target] };
  const isMain = Boolean(g[0].main);
  const lines = [...new Set(g.map((r) => `${r.company}: ${r.measure}`))];
  // one line name for all -> that name; main figures with other names -> the asked measure
  const measure = !isMain || new Set(g.map((r) => measureKey(r.measure))).size === 1 ? g[0].measure
    : g[0].metric.charAt(0).toUpperCase() + g[0].metric.slice(1);
  const companies = [...new Set(g.map((r) => r.company))];
  const endYear = (r) => Math.max(...r.years);
  const sources = [...new Set(g.map((r) => r.source))].sort((a, b) => a - b);
  const converted = g.some((r) => r.scale !== target);
  // 29 Dec (Govind: "Source : Your Documents is wrong"; Sneha: the source is
  // already shown under the chart): the chart itself says nothing about where
  // the numbers come from, only a unit change
  const from = converted ? `Shown in ${target}.` : '';
  let chart;
  if (companies.length === 1) {
    const list = g.slice().sort((a, b) => endYear(a) - endYear(b));
    chart = { kind: 'line', title: `${companies[0]}: ${measure}${unitText ? ` (${unitText})` : ''}`, labels: list.map((r) => r.period), series: [{ name: companies[0], values: list.map(conv) }] };
  } else if (companies.every((c) => g.filter((r) => r.company === c).length === 1)) {
    const values = companies.map((c) => conv(g.find((r) => r.company === c)));
    const kind = SHARE_ASKED.test(String(question || '')) && values.every((v) => v > 0) ? 'pie' : 'bar';
    chart = { kind, title: `${measure}: ${companies.join(' vs ')}${unitText ? ` (${unitText})` : ''}`, labels: companies, series: [{ name: measure, values }],
      period_note: `Periods: ${companies.map((c) => `${c} ${g.find((r) => r.company === c).period}`).join(', ')}.` };
  } else {
    const years = [...new Set(g.map(endYear))].sort((a, b) => a - b);
    chart = { kind: 'line', title: `${measure} by year: ${companies.join(' vs ')}${unitText ? ` (${unitText})` : ''}`, labels: years.map(String),
      series: companies.map((c) => ({ name: c, values: years.map((y) => { const r = g.find((x) => x.company === c && endYear(x) === y); return r ? conv(r) : null; }) })) };
  }
  const lineNote = isMain && new Set(g.map((r) => measureKey(r.measure))).size > 1 ? `Main figure of each company: ${lines.join('; ')}.` : '';
  const note = [from, lineNote, chart.period_note, chart.kind === 'pie' ? 'Each slice is its share of the total of the companies shown, not a market share.' : ''].filter(Boolean).join(' ');
  delete chart.period_note;
  return {
    charts: [{ id: `doc-${measureKey(measure).replace(/ /g, '-').slice(0, 40)}`, ...chart, unit: unitText, value_text: valueText, sources, note, from_documents: true, title: chart.title || title }].slice(0, MAX_CHARTS),
    left_out: rows.length - g.length,
  };
}

/**
 * The whole step, from the answer: decides, asks the AI once, checks, makes the chart.
 * @param ctx { run, understood, question, points (the answer's points: text, source numbers), book,
 *              callsLeft, ask(messages, opts) -> reply text, readReply, prompt(id) -> text, fill(template, vars) }
 * @returns { charts, ai_calls, notes }
 */
async function docCharts(ctx) {
  const out = { charts: [], ai_calls: 0, notes: [] };
  const on = ctx.on != null ? ctx.on : DOC_CHARTS_ON;
  if (!on) return out;
  const u = ctx.understood || {};
  if (!Array.isArray(u.metrics) || !u.metrics.length) return out;
  if (!(ctx.callsLeft > 0)) return out;
  // the client documents in the answer's sources, with the text of all
  // their pieces found for this question (one document = one source number)
  const all = (ctx.run && ctx.run.sources) || {};
  const docs = new Map();
  for (const s of (ctx.book && ctx.book.list) || []) {
    if (s.module !== 'custom') continue;
    const docId = s.document && s.document.source_id;
    const ids = new Set([s.source_id, ...(s.same_link || [])]);
    if (docId) for (const [id, it] of Object.entries(all)) if (it && it.module === 'custom' && it.document && it.document.source_id === docId) ids.add(id);
    const text = [...ids].map((id) => (all[id] && all[id].text) || '').join('\n');
    if (text.trim()) docs.set(s.n, { text, name: (s.document && (s.document.short_title || s.document.name)) || s.title || 'document' });
  }
  if (!docs.size) return out;
  const points = (ctx.points || []).map((p) => ({ text: String((p && p.text) || ''), sources: (p && p.sources) || [] }));
  const docPoints = points.filter((p) => /\d/.test(p.text) && p.sources.some((n) => docs.has(n)));
  if (!docPoints.length) return out;
  const template = await ctx.prompt(DOC_CHART_PROMPT_ID);
  if (!template) { out.notes.push(`document chart: the prompt ${DOC_CHART_PROMPT_ID} is missing or off`); return out; }
  const used = [...new Set(docPoints.flatMap((p) => p.sources.filter((n) => docs.has(n))))];
  let room = DOC_CHART_DOC_CHARS;
  const docBlock = used.map((n) => {
    const t = clean(docs.get(n).text, Math.max(0, Math.min(room, Math.floor(DOC_CHART_DOC_CHARS / used.length))));
    room -= t.length;
    return `[${n}] ${docs.get(n).name}:\n${t}`;
  }).join('\n\n');
  const vars = {
    question: clean(ctx.question, 400),
    metrics: u.metrics.join(', '),
    points: docPoints.map((p) => `- ${clean(p.text, 400)} [${p.sources.join('][')}]`).join('\n'),
    documents: docBlock,
  };
  const messages = [{ role: 'user', content: ctx.fill(template, vars) }];
  out.ai_calls = 1;
  let reply;
  try { reply = await ctx.ask(messages, { temperature: 0, max_tokens: DOC_CHART_MAX_TOKENS, timeout: DOC_CHART_TIMEOUT_MS, maxRetries: 1 }); } catch (e) {
    out.notes.push(`document chart: AI call failed (${clean(e.message, 120)})`);
    return out;
  }
  const parsed = ctx.readReply(reply);
  if (!parsed || !Array.isArray(parsed.rows)) { out.notes.push('document chart: reply not readable'); return out; }
  const checked = checkRows(parsed.rows, docs, docPoints.map((p) => p.text).join('\n'));
  if (checked.dropped.length) out.notes.push(`document chart: ${checked.dropped.length} row(s) left out (${[...new Set(checked.dropped.map((d) => d.why))].join('; ')})`);
  const made = chartsFromRows(checked.rows, { question: ctx.question });
  // 29 Dec (Sneha: nothing under the chart heading but a unit note): numbers
  // left out of the chart are said in the notes (for us), not on the chart
  if (made.charts.length && made.left_out) out.notes.push(`document chart: ${made.left_out} other number(s) not charted`);
  out.charts = made.charts;
  out.checked = checked;
  return out;
}

module.exports = { SCALES, SCALE_WORDS, SCALE_SHORT, CURRENCIES, docCharts, checkRows, chartsFromRows, numberIsIn, yearsOf, yearIsIn, measureKey, scaleOf, currencyOf };
