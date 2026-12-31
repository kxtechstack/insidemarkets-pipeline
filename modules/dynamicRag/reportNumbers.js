/**
 * modules/dynamicRag/reportNumbers.js
 *
 * 31 Dec (Sneha, Round 1 of her questions): two things the chat could not do
 * although the numbers are in the client's own data.
 *
 * 1. A NUMBER ASKED ("How many dealers does Asian Paints have?", "How much is
 *    Birla Opus investing?"). The search by meaning brought pages about dealers,
 *    not the table row that holds the number. Now the pages (and the news) of
 *    the company that have a number right next to the word asked are read first.
 *    Only when the usual search has no such page; nothing else changes. A number in a
 *    bare table row is said in words, with the year of its column (numberRows).
 *
 * 2. TOP COMPANIES of the client's own market ("top 5 paint companies"). The
 *    ranking made from SEC filings knows US-listed companies only, so a client
 *    in another country had no ranking, no revenue and no chart. Now the client
 *    and its competitors are ranked by the full-year number (revenue, or the
 *    profit / total assets asked) in the annual reports uploaded for them:
 *      - code finds the pages of each company's report that hold the number
 *      - ONE AI call copies the numbers out; code checks each one against the report
 *        (docCharts.checkRows). The companies it missed are asked once more
 *      - code picks each company's newest full year, puts them in one unit, ranks
 *        them, and makes the table and the bar chart
 *      - a company with no full-year number is named as not ranked, never guessed
 *    Fewer than 2 companies with a number = no ranking, the answer as before.
 *
 * 3. COMPANIES NAMED ("Compare the yearly revenue of A, B and C", "How does our revenue
 *    compare with our competitors?"): the same numbers, table and chart for exactly these
 *    companies (31 Dec, Round 2: "not covered" stood for two companies whose reports give
 *    the revenue).
 *
 * The numbers read from a report are kept for NUMBERS_KEPT_MS, so the next question
 * about them needs no AI call.
 *
 * Works for any client, country and industry: the companies come from the
 * client's own list, the numbers from its own documents. A problem is a note in
 * the run log, never a broken answer.
 */

const { checkRows, yearsOf, SCALES, SCALE_WORDS, CURRENCIES, SCALE_SHORT } = require('./docCharts');

const plain = (t) => String(t || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const escapeRx = (t) => String(t).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// "Revenue from Operations ............................ | 8,051.91": the dots that lead to
// the number are only paper (31 Dec: with them the number was too far from its name)
const withoutDots = (t) => String(t || '').replace(/[ .…]*(?:\.{4,}|…{2,})[ .…]*/g, ' ');

// ═════════════════════════════════════════════════════════════════════════
// 1. A number asked
// ═════════════════════════════════════════════════════════════════════════
// Where the thing counted ends ("how many dealers | does Asian Paints have")
const THING_END = /\b(?:does|do|did|has|have|had|is|are|was|were|will|would|can|could|should|in|at|on|of|for|by|with|per|from|across|there|we|our|they|it|this|that|now|today|currently)\b|[?.,;:!()]/i;
// words that say how much is asked, not of what (small grammar set)
const ASK_WORDS = new Set(['how', 'much', 'many', 'what', 'whats', 'which', 'is', 'are', 'was', 'were', 'does', 'do', 'did', 'has', 'have', 'had', 'will', 'would', 'can', 'could', 'the', 'a', 'an', 'of', 'in', 'on', 'at', 'for', 'to', 'by', 'with', 'per', 'from',
  'total', 'number', 'count', 'amount', 'money', 'figure', 'exact', 'current', 'currently', 'latest', 'now', 'today', 'year', 'years', 'month', 'quarter', 'last', 'this', 'next', 'its', 'their', 'our', 'we', 'us', 'they', 'it', 'and', 'or', 'about', 'so', 'far', 'until', 'since', 'there', 'tell', 'me', 'give', 'show', 'please', 'going', 'planning', 'plan']);
// the forms of a word: a thing counted ("dealers": dealer, dealers), or a word of
// a "how much" question ("investing": invest, invests, invested, investment)
const stemOf = (w) => (/ies$/.test(w) ? w.replace(/ies$/, 'y') : /(?:s|x|z|ch|sh)es$/.test(w) ? w.slice(0, -2) : /[^s]s$/.test(w) ? w.slice(0, -1) : w);
const nounForms = (w) => { const x = stemOf(w); return /[^aeiou]y$/.test(x) ? `${x.slice(0, -1)}(?:y|ies)` : `${x}(?:e?s)?`; };
const anyForms = (w) => { const x = stemOf(w).replace(/(?:ing|ed|e)$/, ''); return /[^aeiou]y$/.test(x) ? `${x.slice(0, -1)}(?:y|ies)` : `${x}(?:e?s|e?d|e|ing|e?ments?|t|ts|ers?|ors?)?`; };
/**
 * What number does the question ask for?
 * @param names  the companies / places of the question (their words are not the thing counted)
 * @returns { things: [pattern], words: ['dealers'], money: false } or null ("how much": money = true)
 */
function numberAsked(question, names = []) {
  const q = String(question || '');
  const own = new Set(names.flatMap((n) => plain(n).split(' ')).filter(Boolean));
  const wordsOf = (t) => plain(t).split(' ').filter((w) => w.length >= 3 && !/^\d+$/.test(w) && !ASK_WORDS.has(w) && !own.has(w));
  const many = q.match(/\bhow many\s+(.+)/i) || q.match(/\b(?:number|count) of\s+(.+)/i);
  if (many) {
    const end = many[1].search(THING_END);
    const group = end >= 0 ? many[1].slice(0, end) : many[1];
    // "dealers and tinting machines": the last word of each is the thing itself
    const words = [...new Set(group.split(/\s*(?:,|&|\band\b|\bor\b)\s*/i).map(wordsOf).filter((w) => w.length).map((w) => w[w.length - 1]))];
    return words.length ? { words, things: words.map(nounForms), money: false } : null;
  }
  const much = q.match(/\bhow much\b(.*)/i);
  if (!much) return null;
  const words = [...new Set(wordsOf(much[1]))];
  return { words, things: words.map(anyForms), money: true };
}

// a number that can answer: 2+ digits (or a size word after it), no year, no percentage
const NUMBER = '(?:\\d{1,3}(?:,\\d{2,3})+(?:\\.\\d+)?|\\d+(?:\\.\\d+)?)';
const SIZE = '(?:\\s?(?:\\+|k\\b|lakhs?|lacs?|crores?|cr\\b|thousand|million|mn\\b|billion|bn\\b))';
const canAnswer = (number, sized) => !/^(?:19|20)\d\d$/.test(number) && (sized || Number(number.replace(/,/g, '')) >= 10);
/**
 * How well does a text give the number of a thing? 0 = it does not.
 * "Number of dealers ... 72,873" (6) > "19,352 active dealers" (4) > "dealers ... 1,200" (2).
 */
function givesNumberOf(text, things) {
  const t = withoutDots(text).replace(/\s+/g, ' ');
  let best = 0;
  for (const thing of things) {
    const after = new RegExp(`(\\b(?:number|no\\.?|count) of (?:\\S+ ){0,3}?)?(?<![a-z])${thing}(?![a-z])[^0-9%]{0,70}?(?<![\\d.,])(${NUMBER})(?![\\d,.]*\\d)(${SIZE})?(?!\\s?%)`, 'gi');
    for (const m of t.matchAll(after)) if (canAnswer(m[2], m[3])) best = Math.max(best, m[1] ? 6 : 2);
    const before = new RegExp(`(\\btop )?(?<![\\d.,])(${NUMBER})(${SIZE})?(?!\\s?%) (?:[a-z-]+ ){0,3}?(?<![a-z])${thing}(?![a-z])`, 'gi');
    for (const m of t.matchAll(before)) if (!m[1] && canAnswer(m[2], m[3])) best = Math.max(best, 4);
  }
  return best;
}
/**
 * 31 Dec (Sneha, "How many dealers does Asian Paints have?": the page was read, but its
 * number stands in a bare table row, "b. Number of dealers/distributors to whom sales are
 * made | 72,873 | 75,793", and the AI must not pair a number with a label on its own):
 * the rows of a page that give the number asked, with the years of their columns.
 * @param before  the text just before this page (a long table is cut in pieces, and its
 *                heading with the years stands in an earlier one)
 * @returns [{ label, values: ['72,873', '75,793'], years: ['FY 2025-26', 'FY 2024-25'], text }]
 */
// ("2024-252" is 2024-25 with a footnote mark)
const YEAR_CELL = /\bFY\s?'?\d\d(?:\d\d)?(?:\s?[-–/]\s?\d\d(?:\d\d)?)?\b|\b(?:19|20)\d\d\s?[-–/]\s?(?:\d{4}\b|\d\d(?=\d?\b))|\b(?:19|20)\d\d\b/i;
const linesOf = (text) => withoutDots(text).split('\n').map((l) => l.replace(/\s+/g, ' ').trim());
const cellsOf = (l) => l.split('|').map((x) => x.trim());
const NUMBER_CELL = /^\(?[-−]?\D{0,3}\d[\d,]*(?:\.\d+)?\)?\s?[%*]?$/;
/**
 * The year over each cell of a table row, read from the nearest heading row above that
 * has years: '' where there is none. Lined up from the right (a heading often lost its
 * first cell), and only when the two rows clearly belong together: as many cells in
 * both (the row's own label not counted), or both end in the same number of years and
 * of numbers. Not clear, or a paragraph of text stands between them -> null.
 * whole: the heading as it is written ("31 March, 2026"), not only its year.
 */
function yearsOver(lines, k, whole = false) {
  const row = cellsOf(lines[k]);
  for (let j = k - 1; j >= Math.max(0, k - 40); j -= 1) {
    const head = cellsOf(lines[j]);
    const years = head.map((x) => (x.match(YEAR_CELL) || [''])[0].trim());
    if (!lines[j].includes('|') && lines[j].split(' ').length >= 14) return null;
    if (!lines[j].includes('|') || !years.some(Boolean)) continue;
    // a row of amounts is no heading
    if (head.some((x) => /\d{1,3},\d{2,3}|\d\.\d/.test(x))) continue;
    const back = (list, isIt) => { let n = 0; while (n < list.length && isIt(list[list.length - 1 - n])) n += 1; return n; };
    const ends = back(years, Boolean);
    const numbers = back(row, (x) => NUMBER_CELL.test(x));
    const together = head.length === row.length || (head.length === row.length - 1 && Boolean(years[0]))
      || (ends > 0 && ends === years.filter(Boolean).length && numbers >= ends && numbers - ends <= 1);
    if (!together) return null;
    return row.map((x, i) => { const at = head.length - (row.length - i); return at >= 0 && years[at] ? (whole && head[at].length <= 30 ? head[at] : years[at]) : ''; });
  }
  return null;
}
const saidYear = (y) => (/^FY/i.test(y) || !/[-–/]/.test(y) ? y : `FY ${y}`);
function numberRows(text, things, before = '') {
  const above = before ? linesOf(before) : [];
  const lines = [...above, ...linesOf(text)];
  const isValue = (x) => new RegExp(`^(?:~|about |over )?${NUMBER}${SIZE}?\\s?\\+?$`, 'i').test(x);
  const out = [];
  lines.forEach((l, k) => {
    if (k < above.length || !l.includes('|')) return;
    const cells = cellsOf(l);
    const at = cells.findIndex((x) => /\p{L}{3,}/u.test(x));
    if (at < 0) return;
    const label = cells[at].replace(/^(?!no\.)(?:\(?[a-z0-9]{1,3}[.)]|[ivx]+[.)])\s+/i, '').replace(/[:;,.\s]+$/, '');
    // the row is about the thing itself: "Number of dealers ..." or "Dealers", never
    // "Sales to dealers as % of total"
    const about = things.some((t) => new RegExp(`\\b(?:number|no\\.?|count|total) of (?:\\S+ ){0,3}?(?<![a-z])${t}(?![a-z])|^(?:total |active |our )?${t}$`, 'i').test(label));
    if (!about || /%|\bper ?cent|\btop \d/i.test(label)) return;
    const found = [];
    for (let i = at + 1; i < cells.length; i += 1) { if (!cells[i]) continue; if (!isValue(cells[i])) break; found.push(i); }
    const values = found.map((i) => cells[i]);
    if (!values.length || !values.some((v) => canAnswer(v.replace(/[^\d.,]/g, ''), new RegExp(SIZE, 'i').test(v)))) return;
    const over = yearsOver(lines, k) || [];
    const years = found.every((i) => over[i]) ? found.map((i) => saidYear(over[i])) : [];
    // (no year over the columns: the numbers stay in the order of the table)
    const said = years.length ? values.map((v, i) => `${v} in ${years[i]}`) : values.length > 1 ? [`${values[0]} in the first column of the table`, ...values.slice(1).map((v) => `then ${v}`)] : values;
    out.push({ label, values, years, text: `${label}: ${said.join(', ')}`, words: plain(label).split(' ').length });
  });
  // ("Number of employees" before "Number of women employees")
  return out.sort((a, b) => a.words - b.words).slice(0, 3).map(({ words, ...r }) => r);
}
// does a text hold an amount of money?
const MONEY = new RegExp(`(?:${Object.values(CURRENCIES).map((c) => c.words.source).join('|')})[\\s.]{0,2}\\d|\\d[\\d,.]*\\s?(?:lakhs?|lacs?|crores?|cr|million|mn|billion|bn)\\b`, 'i');
/** An amount of money in the same sentence as one of the words: how many of the words, 0 = none. */
function givesAmountOf(text, things) {
  return Math.max(0, ...String(text || '').split(/(?<=[.!?])\s+(?=\p{Lu})|\n{2,}/u).filter((x) => MONEY.test(x))
    .map((x) => things.filter((thing) => new RegExp(`(?<![a-z])${thing}(?![a-z])`, 'i').test(x)).length));
}
const holdsMoney = (text) => MONEY.test(String(text || ''));

/** The database patterns (Postgres "~*"): texts that may give the number of a thing / an amount of money. */
const pg = (thing) => `\\m${thing.replace(/\(\?:/g, '(')}\\M`;
const databasePattern = (things) => things.map((x) => `${pg(x)}.{0,170}[0-9]{2}|[0-9]{2}.{0,60}${pg(x)}`).join('|');
const MONEY_PATTERN = '(₹|\\$|€|£|¥|\\m(rs|inr|usd|eur|gbp|jpy|cny|rmb|aed)\\M).{0,3}[0-9]|[0-9] ?(lakhs?|crores?|cr|million|mn|billion|bn)\\M';

// ═════════════════════════════════════════════════════════════════════════
// Which uploaded documents are a company's own?
// ═════════════════════════════════════════════════════════════════════════
/**
 * Map(company -> [document]) from the titles ("Nerolac Paints Annual Report" is
 * Kansai Nerolac Paints'). A title naming two of the companies belongs to none.
 * When a company has documents whose title STARTS with its name, only those are
 * used ("Asian Paints Annual Report", not a broker's note about Asian Paints);
 * all: every document whose title names it. industry: its words name no company
 * ("paints" alone is not Asian Paints).
 */
function documentsOfCompanies(documents, companies, isCommon, { all = false, industry = '' } = {}) {
  const wordsOf = (n) => plain(n).split(' ').filter(Boolean);
  const general = new Set(stemsOf(industry));
  const names = new Map(companies.map((c) => {
    const w = wordsOf(c);
    const only = w.filter((x) => x.length >= 3 && !isCommon(x) && !general.has(stemsOf(x)[0]) && !companies.some((o) => o !== c && wordsOf(o).includes(x)));
    const firsts = w.map((_, k) => w.slice(0, k + 1).join(' ')).filter((x) => x.includes(' ') && !companies.some((o) => o !== c && ` ${wordsOf(o).join(' ')} `.includes(` ${x} `)));
    return [c, [...new Set([w.join(' '), ...firsts, ...only])]];
  }));
  const namesIt = (title, c) => names.get(c).some((n) => ` ${plain(title)} `.includes(` ${n} `));
  const startsWithIt = (title, c) => { const first = wordsOf(title).slice(0, 2); return first.some((w, k) => names.get(c).some((n) => n.split(' ')[0] === w && (k === 0 || !isCommon(w)))); };
  const out = new Map(companies.map((c) => [c, []]));
  for (const d of documents || []) {
    const of = companies.filter((c) => namesIt(d.title, c));
    if (of.length === 1) out.get(of[0]).push(d);
  }
  if (all) return out;
  for (const [c, list] of out) { const own = list.filter((d) => startsWithIt(d.title, c)); if (own.length) out.set(c, own); }
  return out;
}

// ═════════════════════════════════════════════════════════════════════════
// 2. Top companies of the client's own market
// ═════════════════════════════════════════════════════════════════════════
// the names a report uses for each number (grammar of a report, for any industry).
// line: the name of its line in a table, the surest one first ("Sales" alone is not one:
// it is often the number before discounts)
const MEASURES = {
  Revenue: { word: 'revenue', column: 'Revenue', asked: /\brevenues?\b|\bturnover\b|\bnet sales\b|\b(?:annual|yearly|total|full[- ]year) sales\b|\btop ?line\b/i, ask: 'total revenue from operations for the full financial year', rx: /\brevenues?\b|\bnet sales\b|\bturnover\b/i, db: 'revenue|net sales|turnover',
    line: [/^(?:total )?(?:net )?revenues? from operations$/i, /^(?:total )?(?:net )?revenues?$/i, /^(?:total )?net sales$/i, /^(?:total )?turnover$/i] },
  NetIncome: { word: 'net profit', column: 'Net profit', asked: /(?<!\b(?:gross|operating) )\b(?:profits?|net income|earnings|bottom ?line)\b(?! (?:margins?|before|per|calls?|reports?|releases?|warnings?))/i, ask: 'net profit after tax for the full financial year', rx: /\b(?:net )?profit (?:after tax|for the (?:year|period))\b|\bnet (?:profit|income)\b/i, db: 'profit after tax|profit for the|net profit|net income',
    line: [/^(?:net )?profit (?:after tax|for the (?:year|period))$|^net (?:profit|income)$/i] },
  TotalAssets: { word: 'total assets', column: 'Total assets', asked: /\btotal assets\b/i, ask: 'total assets at the end of the financial year', rx: /\btotal assets\b/i, db: 'total assets', line: [/^total assets$/i] },
};
const SYMBOL = { INR: '₹', USD: '$', EUR: '€', GBP: '£', JPY: '¥', CNY: 'CNY ', AED: 'AED ' };
// (database pattern) a page that names a financial year
const FULL_YEAR_PATTERN = '(19|20)[0-9]{2} ?[-–/] ?[0-9]{2}|FY ?[0-9]{2}|year ended|for the year|(19|20)[0-9]{2}';
// (database pattern) a table row of the measure with two big numbers side by side, this
// year and the year before. Such a page is found even when the year stands on the page
// before it (31 Dec: the group revenue of JSW Dulux is on a page that names no year)
const rowPattern = (measure) => `(${measure.db})[^|]{0,170}\\|[^a-z]{0,40}[0-9][0-9,.]{3,}[^a-z0-9]{0,12}\\|[^a-z0-9]{0,12}[0-9][0-9,.]{3,}`;
const REPORT_PIECES = 6;          // pages read of each company's reports
const REPORT_CHARS = 6000;        // text of each company given to the AI
const PAGE_CHARS = 1500;          // of it, for one page (the lines around the number)
const MIN_RANKED = 2;
const MOST_NAMED = 8;             // companies named in one question
const MAX_ASKS = 2;               // AI calls: the second one only for the companies the first one missed
const SECOND_ASK_BEFORE_MS = 30000;   // no second AI call later than this after the start
const NUMBERS_KEPT_MS = 12 * 3600 * 1000;
const NUMBERS_KEPT_MOST = 300;
// the numbers read before (one memory per store): client, number, year, company and
// its documents (a new document = read again)
const readBefore = new WeakMap();
const memoryOf = (store) => { if (!readBefore.has(store)) readBefore.set(store, new Map()); return readBefore.get(store); };
const stemsOf = (t) => plain(t).split(' ').filter((w) => w.length >= 3 && w !== 'and').map((w) => w.replace(/(?:ings|ing|es|s|ed)$/, ''));

/** Is the group asked the client's own market? (the companies of another one are not on its list) */
function ownMarket(spec, understood) {
  const u = understood || {};
  const c = u.client || {};
  const places = (u.places || []).map((p) => (typeof p === 'string' ? p : p && p.name)).filter(Boolean);
  if (places.length && !(c.country && places.every((p) => plain(p) === plain(c.country)))) return false;
  if (spec.kind !== 'industry') return true;
  const own = new Set(stemsOf(c.industry));
  return stemsOf(spec.industry).some((w) => own.has(w));
}

// a page of a report: how likely it holds the company's full-year total
function pageScore(text, heading, measure) {
  const t = `${heading || ''}\n${text}`;
  if (!measure.rx.test(t)) return 0;
  let s = 0;
  if (new RegExp(`(?:${measure.rx.source})[^\\n]{0,80}?\\d[\\d,]{3,}`, 'i').test(t)) s += 4;
  else if (/\d[\d,]{3,}/.test(t)) s += 1; else return 0;
  if (/\brevenue from operations\b/i.test(t) && measure === MEASURES.Revenue) s += 2;
  if (/\bconsolidated\b/i.test(t)) s += 1;
  if (/\b(?:19|20)\d\d\s?[-–/]\s?\d\d\b|\bFY\s?'?\d\d\b|\byear ended\b|\bfor the year\b/i.test(t)) s += 2;
  if (/\bquarter\b|\bQ[1-4]\b|\bhalf year\b|\bsegment\b/i.test(t)) s -= 2;
  return s;
}
// the lines of a page with the measure and a number (or the numbers just beside its name)
function numberLines(text, measure) {
  const lines = String(text || '').split('\n').map((l) => l.replace(/\s+/g, ' ').trim()).filter(Boolean);
  const big = /\d[\d,]{3,}|\d+\.\d+/;
  const out = new Set();
  lines.forEach((l, k) => {
    if (!measure.rx.test(l)) return;
    if (big.test(l)) { out.add(k); return; }
    for (let j = Math.max(0, k - 4); j <= Math.min(lines.length - 1, k + 6); j += 1) if (big.test(lines[j])) out.add(j);
  });
  return [...out].sort((a, b) => a - b).slice(0, 8).map((k) => lines[k].slice(0, 300));
}

// the part of a page the AI needs: its first lines (the heading of a table, "in crores")
// and the lines around the number
function excerpt(text, measure) {
  const lines = String(text || '').split('\n').map((l) => l.replace(/\s+/g, ' ').trim()).filter(Boolean);
  if (lines.join('\n').length <= PAGE_CHARS) return lines.join('\n');
  const want = new Set([0, 1, 2, 3]);
  lines.forEach((l, k) => { if (measure.rx.test(l)) for (let j = Math.max(0, k - 5); j <= Math.min(lines.length - 1, k + 6); j += 1) want.add(j); });
  let out = '';
  let last = -1;
  for (const k of [...want].filter((x) => x < lines.length).sort((a, b) => a - b)) {
    const l = `${last >= 0 && k > last + 1 ? '...\n' : ''}${lines[k].slice(0, 400)}\n`;
    if (out.length + l.length > PAGE_CHARS) break;
    out += l;
    last = k;
  }
  return out.trim();
}
// the year a report is about, from its title ("Annual Report FY 25-26"), else the
// financial year its pages name most: for a number the page gives "for the year"
function yearOfReport(titles, text) {
  const rx = /\b(?:FY\s?'?)?((?:19|20)?\d\d)\s?[-–/]\s?(\d\d)\b|\bFY\s?'?((?:19|20)?\d\d)\b/gi;
  const read = (t) => [...String(t || '').matchAll(rx)].map((m) => {
    const full = (x) => (String(x).length === 2 ? `20${x}` : String(x));
    if (m[3]) return `FY ${full(m[3])}`;
    const a = Number(full(m[1]));
    return Number(m[2]) === (a + 1) % 100 ? `${a}-${m[2]}` : null;
  }).filter(Boolean);
  const inTitle = titles.flatMap(read);
  const all = inTitle.length ? inTitle : read(text);
  const count = [...new Set(all)].map((y) => [y, all.filter((x) => x === y).length]).sort((a, b) => b[1] - a[1] || b[0].localeCompare(a[0]));
  return count.length ? count[0][0] : '';
}

/** Each company's newest full-year number of the checked rows. */
function pickFullYear(rows, { year = null, today }) {
  const lastYear = Number(String(today).slice(0, 4));
  const full = rows.filter((r) => r.kind === 'year' && !/\d\s?E\b|\b(?:est|estimate|estimated|forecast|projected|target)\b/i.test(r.period));
  const endOf = (r) => Math.max(...r.years);
  const possible = full.filter((r) => endOf(r) <= lastYear && (!year || endOf(r) === year));
  if (!possible.length) return null;
  const newest = Math.max(...possible.map(endOf));
  // the whole group first, the company alone last (a number the report calls neither
  // stands before the one it calls standalone)
  const place = (r) => (/\bconsolidated\b/i.test(r.measure) ? 2 : /\bstandalone\b/i.test(r.measure) ? 0 : 1);
  return possible.filter((r) => endOf(r) === newest)
    .sort((a, b) => ((b.scale ? 1 : 0) - (a.scale ? 1 : 0)) || (place(b) - place(a)) || ((b.main ? 1 : 0) - (a.main ? 1 : 0)) || (b.value * SCALES[b.scale] - a.value * SCALES[a.scale]))[0];
}
// the money a report is written in: the currency its pages name most
function currencyOfPages(texts) {
  const count = Object.entries(CURRENCIES).map(([k, c]) => [k, texts.reduce((n, t) => n + (String(t).match(new RegExp(c.words.source, 'gi')) || []).length, 0)]).filter(([, n]) => n > 0).sort((a, b) => b[1] - a[1]);
  return count.length && (count.length === 1 || count[0][1] >= count[1][1] * 2) ? count[0][0] : '';
}
// the size its tables are written in ("(₹ in Crores)", "All amounts in lakhs"),
// for a number copied without one: only when one size is clearly the usual one
function sizeOfPages(texts) {
  const count = Object.keys(SCALE_WORDS).map((k) => [k, texts.reduce((n, t) => n + (String(t).match(new RegExp(`\\bin\\s+(?:\\S{1,4}\\s?)?(?:${SCALE_WORDS[k].source.replace(/\\b/g, '')})`, 'gi')) || []).length, 0)]).filter(([, n]) => n > 0).sort((a, b) => b[1] - a[1]);
  return count.length && (count.length === 1 || count[0][1] >= count[1][1] * 3) ? count[0][0] : '';
}
// "2025-26" -> "FY 2025-26", "March 31, 2026" -> "year ended March 31, 2026"; any other
// way of writing it stays as the report writes it
const MONTH = /\b(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\b/i;
const periodText = (p) => { const t = String(p).trim(); return /^(?:19|20)\d\d\s?[-–/]\s?\d\d$/.test(t) ? `FY ${t}` : MONTH.test(t) && !/\b(?:year|FY|ended|months?|quarter)\b/i.test(t) ? `year ended ${t}` : t; };
const listed = (names) => (names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}` : names[0] || '');
const groupedNumber = (v, currency) => v.toLocaleString(currency === 'INR' ? 'en-IN' : 'en-US', { maximumFractionDigits: 2 });

// ── What the AI copied, put right by code ────────────────────────────────
// the pages of a report a value is written on
const pagesWith = (pages, valueText) => {
  const digits = String(valueText || '').replace(/[^\d.,]/g, '').replace(/,/g, '').replace(/\.$/, '');
  if (!/\d/.test(digits)) return [];
  // (10420.1 is written "10,420.10")
  const rx = new RegExp(`(^|[^\\d.])${escapeRx(digits)}${digits.includes('.') ? '0*' : ''}(?![\\d])(?!\\.\\d)`);
  return pages.filter((p) => rx.test(p.text.replace(/,/g, '')));
};
const pageText = (p) => `${p.heading || ''}\n${p.text}`;
/** The whole group or the company alone: what the pages with the value say, else what the AI said. */
function basisOf(row, pages) {
  const said = [...new Set(pages.map(pageText).map((t) => [/\bconsolidated\b/i.test(t), /\bstandalone\b/i.test(t)]).filter(([g, a]) => g !== a).map(([g]) => (g ? 'consolidated' : 'standalone')))];
  if (said.length === 1) return said[0];
  const own = `${row.basis || ''} ${row.measure || ''} ${row.line || ''}`;
  return /\b(?:group|consolidated)\b/i.test(own) ? 'consolidated' : /\b(?:alone|standalone)\b/i.test(own) ? 'standalone' : '';
}
/**
 * The size of a value ("crore"): the word right after it, else the one its page is
 * written in ("in crores"), else the word the AI copied when that page has it, else the
 * size this report's tables are usually written in. '' = nobody says it, so it is not
 * compared: a wrong size makes a small company the largest.
 */
function sizeOf(row, pages, usual) {
  const digits = String(row.value || '').replace(/[^\d.,]/g, '').replace(/[.,]$/, '');
  for (const p of pages) {
    const m = pageText(p).match(new RegExp(`(?<![\\d.,])${escapeRx(digits)}\\s?(${Object.values(SCALE_WORDS).map((x) => x.source).join('|')})`, 'i'));
    if (m) return Object.keys(SCALE_WORDS).find((k) => SCALE_WORDS[k].test(m[1]));
  }
  const written = sizeOfPages(pages.map(pageText));
  if (written) return written;
  const own = Object.keys(SCALE_WORDS).find((k) => SCALE_WORDS[k].test(String(row.scale || '')));
  if (own && pages.some((p) => SCALE_WORDS[own].test(pageText(p)))) return own;
  return usual;
}
/** The years over the value in the tables of its pages (none: no table says it). */
function yearsOfCell(valueText, pages) {
  const digits = String(valueText || '').replace(/[^\d.]/g, '');
  const out = [];
  for (const p of pages) {
    const lines = linesOf(p.text);
    lines.forEach((l, k) => {
      if (!l.includes('|')) return;
      const cells = cellsOf(l);
      const at = cells.findIndex((x) => x.replace(/[^\d.]/g, '') === digits && NUMBER_CELL.test(x));
      if (at < 0) return;
      const over = yearsOver(lines, k);
      const y = (over && over[at]) || (at > 0 && YEAR_CELL.test(cells[0]) && cells[0].replace(YEAR_CELL, '').trim().length < 12 ? cells[0].match(YEAR_CELL)[0] : '');
      if (y) out.push(y);
    });
  }
  return out;
}
/**
 * The line with the very name of the number ("Revenue from Operations | 8,051.91"), when
 * the AI copied another line of that table ("Total Sale of Products | 8,022.65", "Total
 * income"): { value, line } of that line, in the same column. null: nothing better there.
 */
const labelOf = (cells) => (cells.find((x) => /\p{L}{3,}/u.test(x)) || '').replace(/^(?:note )?\(?\d{0,3}[a-z]?[.):]\s*/i, '').replace(/\([^)]*\)/g, ' ').replace(/[^\p{L} ]+/gu, ' ').replace(/\s+/g, ' ').trim();
const lineRank = (label, measure) => measure.line.findIndex((x) => x.test(label));   // -1: not a name of it
function onNamedLine(valueText, pages, measure) {
  const digits = String(valueText || '').replace(/[^\d.]/g, '');
  for (const p of pages) {
    const rows = linesOf(p.text).filter((l) => l.includes('|')).map(cellsOf);
    const own = rows.find((c) => c.some((x) => NUMBER_CELL.test(x) && x.replace(/[^\d.]/g, '') === digits));
    if (!own) continue;
    // (the surest name is there already; "Total revenue" gives way to "Revenue from
    // operations": in many reports it has the other income in it)
    const mine = lineRank(labelOf(own), measure);
    if (mine === 0) return null;
    const fromRight = own.length - own.findIndex((x) => NUMBER_CELL.test(x) && x.replace(/[^\d.]/g, '') === digits);
    const rankOf = (c) => { const k = lineRank(labelOf(c), measure); return k < 0 || (mine >= 0 && k >= mine) ? -1 : k; };
    const named = rows.filter((c) => rankOf(c) >= 0 && c.length >= fromRight && NUMBER_CELL.test(c[c.length - fromRight]) && /\d{3}/.test(c[c.length - fromRight].replace(/,/g, '')));
    const first = Math.min(...named.map(rankOf));
    const last = named.filter((c) => rankOf(c) === first).pop();
    if (last) return { value: last[last.length - fromRight], line: labelOf(last) };
  }
  return null;
}
/** A row of the AI (either prompt), with what code knows better: company, line, basis, size, year. */
function rightRow(given, d, measure) {
  if (!given || typeof given !== 'object') return given;
  const found = pagesWith(d.pages, given.value);
  const r = { ...given, ...onNamedLine(given.value, found.length ? found : pagesWith(d.all, given.value), measure) };
  const pages = pagesWith(d.pages, r.value);
  const all = pages.length ? pages : pagesWith(d.all, r.value);
  const basis = basisOf(r, all);
  const line = String(r.line || r.measure || measure.column).replace(/\s*[,(]?\s*\b(?:consolidated|standalone)\b\s*\)?/ig, '').trim() || measure.column;
  const over = yearsOfCell(r.value, all);
  let period = String(r.period || '').trim();
  if (!yearsOf(period).length) period = over[0] || d.year;
  // the table gives this number for another year than the AI wrote: not this number
  const end = (y) => Math.max(...yearsOf(y));
  const other = over.length > 0 && yearsOf(period).length > 0 && !over.some((y) => yearsOf(y).length && end(y) === end(period));
  return { ...r, company: d.company, measure: `${line}${basis ? ` ${basis}` : ''}`, period: other ? '' : period, period_kind: r.period_kind || 'year', scale: sizeOf(r, all, d.usual), currency: '', metric: measure.word, main: r.main === undefined ? true : r.main };
}

/**
 * The number of the whole group read by code alone: the line with the very name of the
 * number, on a page of the consolidated statements (no quarter, no half year), in the
 * column of the year asked (none: the newest). The AI sometimes copies only the number of
 * the company alone, although the page of the group is in front of it.
 * @returns { value, period, line, pages: on how many pages it stands }, or null
 */
function groupNumber(d, measure, { year, today }) {
  const seen = new Map();
  for (const p of d.all) {
    const t = pageText(p);
    if (!/\bconsolidated\b/i.test(t) || /\bstandalone\b/i.test(t) || /\b(?:quarters?|(?:three|six|nine) months|half[- ]year|Q[1-4])\b/i.test(t)) continue;
    const lines = linesOf(p.text);
    lines.forEach((l, k) => {
      const cells = l.includes('|') ? cellsOf(l) : [];
      const rank = cells.length ? lineRank(labelOf(cells), measure) : -1;
      if (rank < 0) return;
      (yearsOver(lines, k, true) || []).forEach((y, i) => {
        if (!y || !NUMBER_CELL.test(cells[i]) || !/\d{3}/.test(cells[i].replace(/,/g, ''))) return;
        const end = Math.max(...yearsOf(y));
        const key = `${end}|${cells[i].replace(/[^\d.]/g, '')}`;
        if (!seen.has(key)) seen.set(key, { value: cells[i], period: y, line: labelOf(cells), end, rank, on: new Set() });
        const s = seen.get(key);
        s.on.add(p.id);
        s.rank = Math.min(s.rank, rank);
      });
    });
  }
  const possible = [...seen.values()].filter((x) => x.end <= Number(String(today).slice(0, 4)) && (!year || x.end === year));
  if (!possible.length) return null;
  const newest = Math.max(...possible.map((x) => x.end));
  const size = (x) => Number(x.value.replace(/[^\d.]/g, ''));
  // (a joint venture in the notes has its own, smaller, line of that name)
  const [best] = possible.filter((x) => x.end === newest).sort((a, b) => a.rank - b.rank || size(b) - size(a));
  return { value: best.value, period: best.period, line: best.line, pages: best.on.size };
}
const SURE_PAGES = 2;             // pages the group number must stand on when the AI gave none
const GROUP_AT_LEAST = 0.9;       // of the company alone: a group is hardly ever smaller

/**
 * The newest full-year number of each company, from the reports uploaded for it.
 * @param o { companies, everyone (all companies known, so a title naming two belongs to none),
 *            measure, clientId, store, year (null = the newest), today, isCommon, industry, ask }
 * @returns { picked: [row], documents, notes, why } why: nothing could be read
 */
async function fullYearNumbers({ companies, everyone, measure, clientId, store, year, today, isCommon, industry, ask }) {
  const started = Date.now();
  const none = (why) => ({ picked: [], documents: [], notes: [], why });
  const documents = await store.readCustomDocuments({ clientId });
  const docsOf = documentsOfCompanies(documents, everyone, isCommon, { industry });
  const withDocs = companies.filter((c) => (docsOf.get(c) || []).length);
  if (!withDocs.length) return none(`uploaded reports of 0 of the ${companies.length} companies`);
  const memory = memoryOf(store);
  const keyOf = (c) => [clientId, measure.word, year || 'newest', plain(c), docsOf.get(c).map((d) => d.id).sort().join(',')].join('|');
  const before = new Map(withDocs.map((c) => [c, memory.get(keyOf(c))]).filter(([, m]) => m && Date.now() - m.at < NUMBERS_KEPT_MS).map(([c, m]) => [c, m.row]));

  // the pages of each company's own reports that hold the number: found by the
  // document search (kept to these reports) and by the measure's own name
  const pages = await Promise.all(withDocs.filter((c) => !before.has(c)).map(async (company) => {
    const docs = docsOf.get(company);
    const pagesOf = (regexes, limit) => store.matchCustomPieces({ clientId, documentIds: docs.map((d) => d.id), regexes, limit }).catch(() => []);
    const [byMeaning, byName, byRow] = await Promise.all([
      store.searchCustom({ question: `${company} ${measure.ask}`, clientId, limit: 10, sourceIds: [...new Set(docs.map((d) => d.source_id))] }).then((r) => r.results || [], () => []),
      pagesOf([`(${measure.db}).{0,170}[0-9][0-9,]{3,}`, FULL_YEAR_PATTERN], 150),
      pagesOf([rowPattern(measure)], 80),
    ]);
    const found = new Map(byMeaning.map((h) => [h.pieceId, { id: h.pieceId, documentId: h.documentId, heading: h.heading, text: withoutDots(h.text), hit: h }]));
    for (const p of [...byName, ...byRow]) if (!found.has(p.id)) found.set(p.id, { id: p.id, documentId: p.document_id, heading: p.heading, text: withoutDots(p.text), hit: null });
    const scored = [...found.values()].map((p) => ({ ...p, score: pageScore(p.text, p.heading, measure) })).filter((p) => p.score > 0).sort((a, b) => b.score - a.score);
    // the two best pages about the whole group are always among the pages read, first
    const group = scored.filter((p) => /\bconsolidated\b/i.test(pageText(p)) && p.score >= 4).slice(0, 2);
    const best = [...group, ...scored.filter((p) => !group.includes(p))].slice(0, REPORT_PIECES);
    return { company, all: [...found.values()], best };
  }));
  const docs = new Map();
  pages.filter((p) => p.best.length).forEach((p, k) => {
    let text = '';
    for (const b of p.best) { const t = `${b.heading ? `${b.heading}\n` : ''}${excerpt(b.text, measure)}`; if (!text || text.length + t.length <= REPORT_CHARS) text += `${text ? '\n\n' : ''}${t}`; }
    const titles = [...new Set(p.best.map((b) => (documents.find((d) => d.id === b.documentId) || {}).title))].filter(Boolean);
    const all = p.all.map(pageText);
    const own = yearOfReport(titles, all.join('\n'));
    // (the name and the year of the report belong to its text: a page often says only "the year")
    docs.set(k + 1, { company: p.company, name: `${p.company}: ${titles.join(', ')}`, titles, shown: text, text: [...titles, own, ...all].join('\n'), pages: p.best, all: p.all, usual: sizeOfPages(all), year: own });
  });
  const picked = [...before].map(([company, row]) => ({ ...row, company }));
  const notes = before.size ? [`${before.size} number(s) read before`] : [];
  if (!docs.size) return { picked, documents, notes, why: picked.length ? null : 'the reports do not show the number' };

  // the AI copies the numbers; code checks each against its report. The companies it
  // missed are asked once more, on their own
  let missing = [...docs.keys()];
  const dropped = [];
  let unread = 0;
  let failed = null;
  const keep = (d, row) => {
    const page = pagesWith(d.pages, String(row.value))[0] || pagesWith(d.all, String(row.value))[0] || d.pages[0];
    const own = { ...row, company: d.company, currency: currencyOfPages([d.text]), page };
    const at = picked.findIndex((r) => r.company === d.company);
    if (at < 0) picked.push(own); else picked[at] = own;
    if (memory.size >= NUMBERS_KEPT_MOST) memory.delete(memory.keys().next().value);
    memory.set(keyOf(d.company), { row: own, at: Date.now() });
  };
  for (let turn = 0; turn < MAX_ASKS && missing.length && (turn === 0 || Date.now() - started < SECOND_ASK_BEFORE_MS); turn += 1) {
    const these = missing.map((n) => [n, docs.get(n)]);
    let reply;
    try {
      reply = await ask({
        measure: measure.ask, year: year ? `the full financial year that ended in ${year}` : 'the newest full financial year in the report',
        reports: these.map(([n, d]) => `[${n}] ${d.name}:\n${d.shown}`).join('\n\n'),
        // (the same for the prompt of the document charts, used while the own one is not there)
        question: `What was the ${measure.word} of each company for its ${year ? `full financial year that ended in ${year}` : 'latest full financial year'}?`,
        metrics: measure.word,
        points: these.map(([n, d]) => d.pages.flatMap((b) => numberLines(b.text, measure)).filter((l, k, all) => all.indexOf(l) === k && d.shown.replace(/\s+/g, ' ').includes(l)).slice(0, 10).map((l) => `- ${d.company}: ${l} [${n}]`).join('\n')).filter(Boolean).join('\n'),
        documents: these.map(([n, d]) => `[${n}] ${d.name}:\n${d.shown}`).join('\n\n'),
      });
    } catch (e) {
      failed = failed || String(e.message).slice(0, 80);
      notes.push(`the ${turn === 0 ? 'first' : 'second'} reading of the reports failed (${String(e.message).slice(0, 80)})`);
      break;
    }
    const rows = reply && Array.isArray(reply.rows) ? reply.rows : [];
    if (!rows.length) unread += 1;
    // (the currency is worked out by code below, so a report whose letters lost the sign "₹" still counts)
    const checked = checkRows(rows.map((r) => { const d = r && typeof r === 'object' && missing.includes(Number(r.source)) ? docs.get(Number(r.source)) : null; return d ? rightRow(r, d, measure) : r; }),
      new Map(these), these.map(([, d]) => d.text).join('\n'));
    dropped.push(...checked.dropped.map((d) => d.why));
    for (const [n, d] of these) {
      const row = pickFullYear(checked.rows.filter((r) => r.source === n), { year, today });
      if (row) keep(d, row);
    }
    missing = missing.filter((n) => !picked.some((r) => r.company === docs.get(n).company));
  }
  // the AI gave the company alone, or nothing: the group's own number, when a page says it clearly
  for (const [n, d] of docs) {
    const have = picked.find((r) => r.company === d.company);
    if (have && /\bconsolidated\b/i.test(have.measure)) continue;
    const g = groupNumber(d, measure, { year, today });
    const [row] = g ? checkRows([rightRow({ source: n, value: g.value, scale: '', period: g.period, basis: 'group', line: g.line }, d, measure)], new Map([[n, d]]), d.text).rows : [];
    if (!row || (have ? !have.scale || !row.scale || Math.max(...row.years) !== Math.max(...have.years) || row.value * SCALES[row.scale] < have.value * SCALES[have.scale] * GROUP_AT_LEAST : g.pages < SURE_PAGES)) continue;
    keep(d, row);
    notes.push(`${d.company}: the number of the whole group read by code`);
  }
  if (dropped.length) notes.push(`${dropped.length} number(s) of the AI left out (${[...new Set(dropped)].join(', ')})`);
  return { picked, documents, notes, why: picked.length ? null : failed || (unread ? 'the AI gave no number that could be read' : 'no number of the AI passed the checks') };
}

// ═════════════════════════════════════════════════════════════════════════
// 3. Companies named
// ═════════════════════════════════════════════════════════════════════════
// another view of the number than its full-year total, or more than one year
const OTHER_VIEW = /\b(?:quarter(?:ly|s)?|q[1-4](?:fy)?\d*|half|h[12]|months?|monthly|growth|gr[eo]w(?:n|s|ing)?|increas\w*|decreas\w*|declin\w*|margins?|share|split|breakdown|mix|segments?|models?|streams?|sources?|strateg\w*|year[- ]on[- ]year|y-?o-?y|forecast\w*|expect\w*|target\w*|projec\w*|estimate\w*|guidance|trends?|history|years|over time|since|per (?:employee|store|share)|contribut\w*|driv\w*|by (?:region|country|product|segment|category|channel)s?)\b/i;
// the number is asked for each of them: a word that compares ("compare", "vs", "higher
// than"), or the number asked straight for a list ("What is the revenue of A and B?").
// "Will the deal between A and B raise revenue?" is another question
const COMPARES = /\b(?:compar\w*|vs|versus|against|than|differ\w*|rank\w*|higher|highest|larger|largest|bigger|biggest|lower|lowest|most|least|both|each)\b/i;
const ASKS_FOR_LIST = /^\W*(?:(?:what|whats|which|show|give|list|tell|get|find|how much)\b.*)?\b(?:revenues?|turnover|sales|profits?|income|earnings|assets|line)\b.*(?:,|\band\b|\bor\b|&)/i;
const OF_COMPETITORS = /\b(?:revenues?|turnover|sales|profits?|income|earnings|assets|line)\s+(?:of|for)\s+(?:\w+\s+){0,3}(?:competitors?|rivals?|peers?)\b/i;
/**
 * "Compare the yearly revenue of A, B and C", "How does our revenue compare with our
 * competitors?": two or more companies, one number of their reports, its full-year total.
 * null for any other question.
 * @returns a spec for rankCompanies, or null
 */
function namedAsked(understood) {
  const u = understood || {};
  const q = String(u.question_text || u.question_typed || '');
  if (OTHER_VIEW.test(q) || !(COMPARES.test(q) || ASKS_FOR_LIST.test(q) || OF_COMPETITORS.test(q)) || (u.competitors_of || []).length) return null;
  const measures = Object.keys(MEASURES).filter((k) => MEASURES[k].asked.test(q));
  if (measures.length !== 1) return null;
  const nameOf = (x) => (typeof x === 'string' ? x : x && ((x.matched && x.matched.name) || x.name || x.company_name));
  const own = u.client && u.client.company_name;
  const names = (u.companies || []).map(nameOf).filter(Boolean);
  // the client itself: typed by its name, or as "our revenue" ("our competitors" is not it)
  const ownWords = q.replace(/\bour (?:own )?(?:\w+ )?(?:competitors?|rivals?|peers?|data|intelligence|market|industry|country)\b/gi, ' ');
  if (own && (` ${plain(q)} `.includes(` ${plain(own)} `) || /\b(?:we|us|our|ours)\b/i.test(ownWords))) names.push(own);
  // all of the client's competitors (next to the client, or on their own)
  if (u.all_competitors && names.every((n) => plain(n) === plain(own))) names.push(...((u.client || {}).competitors || []).map(nameOf).filter(Boolean));
  const companies = names.filter((c, k) => names.findIndex((x) => plain(x) === plain(c)) === k);
  if (companies.length < 2 || (!u.all_competitors && companies.length > MOST_NAMED)) return null;
  // a typed period: one whole year, or none
  const t = u.time;
  if (t && (t.from || t.to)) {
    const days = t.from && t.to ? (Date.parse(`${String(t.to).slice(0, 10)}T00:00:00Z`) - Date.parse(`${String(t.from).slice(0, 10)}T00:00:00Z`)) / 86400000 : 0;
    if (days < 350 || days > 370) return null;
  }
  return { kind: 'named', companies, metric: measures[0], order: 'desc', top: companies.length, topTyped: false, words: 'companies' };
}

/**
 * The ranking for a question, or null.
 * @param o { understood, spec (secInChat.rankingAsked, or namedAsked above), clientId, store, today,
 *            isCommon, ask(vars) -> parsed reply of the prompt (counts the AI call),
 *            same(a, b): two names of one company ("Nerolac", "Kansai Nerolac Paints") }
 * @returns { ranking, hits, notes }  hits: the document pages the numbers come from
 */
async function rankCompanies({ understood, spec, clientId, store, today, isCommon, ask, same = (a, b) => plain(a) === plain(b) }) {
  const named = Boolean(spec && spec.kind === 'named');
  const what = named ? 'the full-year number of the companies named' : 'top companies from the uploaded reports';
  const none = (why) => ({ ranking: null, hits: [], notes: [`${what}: not made (${why})`] });
  const u = understood || {};
  if (!spec || (!named && !ownMarket(spec, u))) return none('not the client\'s own market');
  const measure = MEASURES[spec.metric];
  if (!measure) return none(`no such number (${spec.metric})`);
  // another measure asked ("by market share", "by growth"): a revenue table would not answer it
  const asked = named ? [] : (u.metrics || []).filter((m) => !Object.values(MEASURES).some((x) => x.rx.test(m) || /\bsales\b|\bprofit|\bearning|\bassets\b|\bsize\b/i.test(m)));
  if (asked.length) return none(`the question asks for ${asked.join(', ')}`);
  const nameOf = (x) => (typeof x === 'string' ? x : x && (x.name || x.company_name));
  const out = new Set((((u.excluded || {}).companies) || []).map(nameOf).filter(Boolean).map(plain));
  const client = u.client || {};
  const known = [...new Set([client.company_name, ...(client.competitors || []).map(nameOf)].filter(Boolean))];
  // (a company typed by a short name is the one on the client's list)
  const asTyped = named ? spec.companies.map((c) => known.find((k) => plain(k) === plain(c)) || known.find((k) => same(c, k)) || c) : [];
  const companies = [...new Set(named ? asTyped : spec.kind === 'competitors' ? known.filter((c) => c !== client.company_name) : known)].filter((c) => !out.has(plain(c)));
  if (companies.length < MIN_RANKED) return none('fewer than 2 companies on the client\'s list');
  // (an earlier year typed: that year. This year or none: the newest full year
  // there is; the table says which year each number is of)
  const typedYear = u.time && u.time.to ? Number(String(u.time.to).slice(0, 4)) : null;
  const year = typedYear && typedYear < Number(String(today).slice(0, 4)) ? typedYear : null;
  const everyone = [...companies, ...known.filter((k) => !companies.some((c) => plain(c) === plain(k)))];
  const read = await fullYearNumbers({ companies, everyone, measure, clientId, store, year, today, isCommon, industry: client.industry, ask });
  const { picked, documents } = read;
  if (!picked.length) return none(read.why);
  // one money and a size for every number: a report without them is not ranked
  const money = picked.map((r) => r.currency).filter(Boolean);
  const currency = money.length ? [...new Set(money)].sort((a, b) => money.filter((x) => x === b).length - money.filter((x) => x === a).length)[0] : '';
  const scaled = picked.some((r) => r.scale);
  const comparable = picked.filter((r) => (r.currency === currency || !r.currency) && Boolean(r.scale) === scaled);
  if (comparable.length < (named ? 1 : MIN_RANKED)) return none('fewer than 2 companies have a full-year number that can be compared');
  const target = comparable.map((r) => r.scale).sort((a, b) => SCALES[b] - SCALES[a])[0];
  const amount = (r) => Math.round((r.value * SCALES[r.scale] / SCALES[target]) * 100) / 100;
  const sorted = comparable.slice().sort((a, b) => (spec.order === 'asc' ? amount(a) - amount(b) : amount(b) - amount(a)));
  const top = sorted.slice(0, spec.top);
  const basis = (r) => (/\bconsolidated\b/i.test(r.measure) ? 'whole group' : /\bstandalone\b/i.test(r.measure) ? 'company alone' : '');
  const rows = top.map((r, k) => ({
    rank: k + 1, company: r.company, amount: amount(r), money: `${SYMBOL[currency] || ''}${groupedNumber(amount(r), currency)}${target ? ` ${target}` : ''}`,
    period: periodText(r.period), year: Math.max(...r.years), line: r.measure.replace(/\s*[,(]?\s*\b(?:consolidated|standalone)\b\s*\)?/ig, '').trim() || measure.column, basis: basis(r), piece_id: r.page.id,
  }));
  const notes = [];
  const left = companies.filter((c) => !picked.some((r) => r.company === c));
  const other = picked.filter((r) => !comparable.includes(r)).map((r) => r.company);
  const forYear = `full-year ${measure.word}${year ? ` for ${year}` : ''}`;
  if (left.length) notes.push(named ? `Our intelligence has no ${forYear} for ${listed(left)}.` : `Not ranked, because our intelligence has no ${forYear} for ${left.length === 1 ? 'it' : 'them'}: ${left.join(', ')}.`);
  if (other.length) notes.push(`${named ? 'Not in this table' : 'Not ranked'}, because the ${measure.word} is in another currency or its size is not stated: ${other.join(', ')}.`);
  if (spec.topTyped && rows.length < spec.top) notes.push(`${spec.top} were asked; our intelligence has the full-year ${measure.word} of ${rows.length}.`);
  if (new Set(rows.map((r) => r.basis)).size > 1) {
    const of = (b) => rows.filter((r) => r.basis === b).map((r) => r.company).join(', ');
    notes.push([of('whole group') && `Number of the whole group, with its subsidiaries: ${of('whole group')}.`, of('company alone') && `Number of the company alone: ${of('company alone')}.`, of('') && `Not said in the report which of the two: ${of('')}.`].filter(Boolean).join(' '));
  }
  const group = spec.kind === 'competitors' ? 'competitors' : String(spec.words || 'companies').replace(/\bcompany\b/, 'companies');
  const hits = [];
  for (const r of top) {
    let hit = r.page.hit;
    if (!hit && typeof store.readCustomHits === 'function') { try { [hit] = await store.readCustomHits({ clientId, ids: [r.page.id] }); } catch (e) { hit = null; } }
    const d = documents.find((x) => x.id === r.page.documentId) || {};
    hits.push(hit || { pieceId: r.page.id, documentId: r.page.documentId, sourceId: d.source_id, sourceName: d.title, heading: r.page.heading, pieceNo: null, text: r.page.text });
  }
  return {
    ranking: {
      title: rows.length === 1 ? `${named ? 'Full-year ' : ''}${named ? measure.word : measure.column} of ${rows[0].company}` : named ? `Full-year ${measure.word} compared` : `${spec.order === 'asc' ? 'Smallest' : 'Top'} ${rows.length} ${group} by ${measure.word}`,
      group, order: spec.order, measure: measure.column, word: measure.word, unit: [currency, target].filter(Boolean).join(' '), ...(named ? { named: true, whole: !left.length && !other.length, missing: left.length ? notes[0] : '' } : {}),
      value_text: { prefix: currency ? CURRENCIES[currency].mark : '', suffix: SCALE_SHORT[target] },
      columns: ['Company', measure.column, 'Financial year', 'Line in the report'], rows, notes,
    },
    hits,
    notes: [`${what}: ${rows.length} of ${companies.length} ${named ? 'found' : 'ranked by'} ${named ? `(${measure.word})` : measure.word}${read.notes.length ? `; ${read.notes.join('; ')}` : ''}`],
  };
}

module.exports = { numberAsked, givesNumberOf, numberRows, namedAsked, rightRow, yearsOver, yearOfReport, MEASURES, givesAmountOf, holdsMoney, databasePattern, MONEY_PATTERN, documentsOfCompanies, ownMarket, pageScore, numberLines, pickFullYear, currencyOfPages, sizeOfPages, rankCompanies };
