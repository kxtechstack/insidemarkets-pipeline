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
 *    Only when the usual search has no such page; nothing else changes.
 *
 * 2. TOP COMPANIES of the client's own market ("top 5 paint companies"). The
 *    ranking made from SEC filings knows US-listed companies only, so a client
 *    in another country had no ranking, no revenue and no chart. Now the client
 *    and its competitors are ranked by the full-year number (revenue, or the
 *    profit / total assets asked) in the annual reports uploaded for them:
 *      - code finds the pages of each company's report that hold the number
 *      - ONE AI call copies the numbers out (the same prompt as the charts from
 *        documents); code checks each one against the report (docCharts.checkRows)
 *      - code picks each company's newest full year, puts them in one unit, ranks
 *        them, and makes the table and the bar chart
 *      - a company with no full-year number is named as not ranked, never guessed
 *    Fewer than 2 companies with a number = no ranking, the answer as before.
 *
 * Works for any client, country and industry: the companies come from the
 * client's own list, the numbers from its own documents. A problem is a note in
 * the run log, never a broken answer.
 */

const { checkRows, SCALES, SCALE_WORDS, CURRENCIES, SCALE_SHORT } = require('./docCharts');

const plain = (t) => String(t || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const escapeRx = (t) => String(t).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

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
  const t = String(text || '').replace(/\s+/g, ' ');
  let best = 0;
  for (const thing of things) {
    const after = new RegExp(`(\\b(?:number|no\\.?|count) of (?:\\S+ ){0,3}?)?(?<![a-z])${thing}(?![a-z])[^0-9%]{0,70}?(?<![\\d.,])(${NUMBER})(?![\\d,.]*\\d)(${SIZE})?(?!\\s?%)`, 'gi');
    for (const m of t.matchAll(after)) if (canAnswer(m[2], m[3])) best = Math.max(best, m[1] ? 6 : 2);
    const before = new RegExp(`(\\btop )?(?<![\\d.,])(${NUMBER})(${SIZE})?(?!\\s?%) (?:[a-z-]+ ){0,3}?(?<![a-z])${thing}(?![a-z])`, 'gi');
    for (const m of t.matchAll(before)) if (!m[1] && canAnswer(m[2], m[3])) best = Math.max(best, 4);
  }
  return best;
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
const databasePattern = (things) => things.map((x) => `${pg(x)}.{0,90}[0-9]{2}|[0-9]{2}.{0,60}${pg(x)}`).join('|');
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
// the names a report uses for each number (grammar of a report, for any industry)
const MEASURES = {
  Revenue: { word: 'revenue', column: 'Revenue', ask: 'total revenue from operations for the full financial year', rx: /\brevenues?\b|\bnet sales\b|\bturnover\b/i, db: 'revenue|net sales|turnover' },
  NetIncome: { word: 'net profit', column: 'Net profit', ask: 'net profit after tax for the full financial year', rx: /\b(?:net )?profit (?:after tax|for the (?:year|period))\b|\bnet (?:profit|income)\b/i, db: 'profit after tax|profit for the|net profit|net income' },
  TotalAssets: { word: 'total assets', column: 'Total assets', ask: 'total assets at the end of the financial year', rx: /\btotal assets\b/i, db: 'total assets' },
};
const SYMBOL = { INR: '₹', USD: '$', EUR: '€', GBP: '£', JPY: '¥', CNY: 'CNY ', AED: 'AED ' };
// (database pattern) a page that names a financial year
const FULL_YEAR_PATTERN = '(19|20)[0-9]{2} ?[-–/] ?[0-9]{2}|FY ?[0-9]{2}|year ended|for the year|(19|20)[0-9]{2}';
const REPORT_PIECES = 5;          // pages read of each company's reports
const REPORT_CHARS = 2600;        // text of each company given to the AI
const MIN_RANKED = 2;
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

/** Each company's newest full-year number of the checked rows. */
function pickFullYear(rows, { year = null, today }) {
  const lastYear = Number(String(today).slice(0, 4));
  const full = rows.filter((r) => r.kind === 'year' && !/\d\s?E\b|\b(?:est|estimate|estimated|forecast|projected|target)\b/i.test(r.period));
  const endOf = (r) => Math.max(...r.years);
  const possible = full.filter((r) => endOf(r) <= lastYear && (!year || endOf(r) === year));
  if (!possible.length) return null;
  const newest = Math.max(...possible.map(endOf));
  const isGroup = (r) => (/\bconsolidated\b/i.test(r.measure) ? 1 : 0);
  return possible.filter((r) => endOf(r) === newest)
    .sort((a, b) => ((b.scale ? 1 : 0) - (a.scale ? 1 : 0)) || (isGroup(b) - isGroup(a)) || ((b.main ? 1 : 0) - (a.main ? 1 : 0)) || (b.value * SCALES[b.scale] - a.value * SCALES[a.scale]))[0];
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
// "2025-26" -> "FY 2025-26"; any other way of writing it stays as the report writes it
const periodText = (p) => (/^(?:19|20)\d\d\s?[-–/]\s?\d\d$/.test(String(p).trim()) ? `FY ${String(p).trim()}` : String(p).trim());
const groupedNumber = (v, currency) => v.toLocaleString(currency === 'INR' ? 'en-IN' : 'en-US', { maximumFractionDigits: 2 });

/**
 * The ranking for a question, or null.
 * @param o { understood, spec (secInChat.rankingAsked), clientId, store, today, isCommon,
 *            ask(vars) -> parsed reply of the document-numbers prompt (counts the AI call) }
 * @returns { ranking, hits, notes }  hits: the document pages the numbers come from
 */
async function rankCompanies({ understood, spec, clientId, store, today, isCommon, ask }) {
  const none = (why) => ({ ranking: null, hits: [], notes: [`top companies from the uploaded reports: not made (${why})`] });
  const u = understood || {};
  if (!spec || !ownMarket(spec, u)) return none('not the client\'s own market');
  const measure = MEASURES[spec.metric];
  if (!measure) return none(`no such number (${spec.metric})`);
  // another measure asked ("by market share", "by growth"): a revenue table would not answer it
  const asked = (u.metrics || []).filter((m) => !Object.values(MEASURES).some((x) => x.rx.test(m) || /\bsales\b|\bprofit|\bearning|\bassets\b|\bsize\b/i.test(m)));
  if (asked.length) return none(`the question asks for ${asked.join(', ')}`);
  const nameOf = (x) => (typeof x === 'string' ? x : x && (x.name || x.company_name));
  const out = new Set((((u.excluded || {}).companies) || []).map(nameOf).filter(Boolean).map(plain));
  const client = u.client || {};
  const companies = [...new Set([...(spec.kind === 'competitors' ? [] : [client.company_name]), ...(client.competitors || []).map(nameOf)].filter(Boolean))].filter((c) => !out.has(plain(c)));
  if (companies.length < MIN_RANKED) return none('fewer than 2 companies on the client\'s list');
  const documents = await store.readCustomDocuments({ clientId });
  const docsOf = documentsOfCompanies(documents, companies, isCommon, { industry: client.industry });
  const withDocs = companies.filter((c) => docsOf.get(c).length);
  if (withDocs.length < MIN_RANKED) return none(`uploaded reports of ${withDocs.length} of the ${companies.length} companies`);

  // the pages of each company's own reports that hold the number: found by the
  // document search (kept to these reports) and by the measure's own name
  const pages = await Promise.all(withDocs.map(async (company) => {
    const docs = docsOf.get(company);
    const ids = docs.map((d) => d.id);
    const [byMeaning, byName] = await Promise.all([
      store.searchCustom({ question: `${company} ${measure.ask}`, clientId, limit: 10, sourceIds: [...new Set(docs.map((d) => d.source_id))] }).then((r) => r.results || [], () => []),
      store.matchCustomPieces({ clientId, documentIds: ids, regexes: [`(${measure.db}).{0,80}[0-9][0-9,]{3,}`, FULL_YEAR_PATTERN], limit: 150 }).catch(() => []),
    ]);
    const found = new Map(byMeaning.map((h) => [h.pieceId, { id: h.pieceId, documentId: h.documentId, heading: h.heading, text: h.text, hit: h }]));
    for (const p of byName) if (!found.has(p.id)) found.set(p.id, { id: p.id, documentId: p.document_id, heading: p.heading, text: p.text, hit: null });
    const scored = [...found.values()].map((p) => ({ ...p, score: pageScore(p.text, p.heading, measure) })).filter((p) => p.score > 0).sort((a, b) => b.score - a.score);
    return { company, all: [...found.values()], best: scored.slice(0, REPORT_PIECES) };
  }));
  const read = pages.filter((p) => p.best.length);
  if (read.length < MIN_RANKED) return none('the reports of fewer than 2 companies show the number');

  // one AI call copies the numbers; code checks each against its report
  const docs = new Map();
  read.forEach((p, k) => {
    let text = '';
    for (const b of p.best) if (text.length + b.text.length <= REPORT_CHARS || !text) text += `${text ? '\n\n' : ''}${b.heading ? `${b.heading}\n` : ''}${b.text}`;
    docs.set(k + 1, { company: p.company, name: `${p.company}: ${[...new Set(p.best.map((b) => (documents.find((d) => d.id === b.documentId) || {}).title))].filter(Boolean).join(', ')}`,
      shown: text.slice(0, REPORT_CHARS), text: p.all.map((b) => `${b.heading || ''}\n${b.text}`).join('\n'), pages: p.best });
  });
  // (an earlier year typed: that year. This year or none: the newest full year
  // there is; the table says which year each number is of)
  const typedYear = u.time && u.time.to ? Number(String(u.time.to).slice(0, 4)) : null;
  const year = typedYear && typedYear < Number(String(today).slice(0, 4)) ? typedYear : null;
  const reply = await ask({
    question: `What was the ${measure.word} of each company for its ${year ? `full financial year that ended in ${year}` : 'latest full financial year'}?`,
    metrics: measure.word,
    points: [...docs].map(([n, d]) => d.pages.flatMap((b) => numberLines(b.text, measure)).filter((l, k, all) => all.indexOf(l) === k && d.shown.replace(/\s+/g, ' ').includes(l)).slice(0, 10).map((l) => `- ${d.company}: ${l} [${n}]`).join('\n')).filter(Boolean).join('\n'),
    documents: [...docs].map(([n, d]) => `[${n}] ${d.name}:\n${d.shown}`).join('\n\n'),
  });
  if (!reply || !Array.isArray(reply.rows)) return none('the AI reply could not be read');
  // (the currency is worked out by code below, so a report whose letters lost the sign "₹" still counts)
  const checked = checkRows(reply.rows.map((r) => (r && typeof r === 'object' ? { ...r, currency: '' } : r)), docs, [...docs.values()].map((d) => d.text).join('\n'));
  const picked = [];
  for (const [n, d] of docs) {
    const usual = sizeOfPages([d.text]);
    const row = pickFullYear(checked.rows.filter((r) => r.source === n).map((r) => (r.scale || !usual ? r : { ...r, scale: usual })), { year, today });
    if (!row) continue;
    const page = d.pages.find((b) => new RegExp(`(^|[^\\d.])${escapeRx(String(row.value))}(?![\\d])`).test(b.text.replace(/,/g, ''))) || d.pages[0];
    picked.push({ ...row, company: d.company, currency: currencyOfPages([d.text]), page });
  }
  // one money and a size for every number: a report without them is not ranked
  const known = picked.map((r) => r.currency).filter(Boolean);
  const currency = known.length ? [...new Set(known)].sort((a, b) => known.filter((x) => x === b).length - known.filter((x) => x === a).length)[0] : '';
  const scaled = picked.some((r) => r.scale);
  const same = picked.filter((r) => (r.currency === currency || !r.currency) && Boolean(r.scale) === scaled);
  if (same.length < MIN_RANKED) return none('fewer than 2 companies have a full-year number that can be compared');
  const target = same.map((r) => r.scale).sort((a, b) => SCALES[b] - SCALES[a])[0];
  const amount = (r) => Math.round((r.value * SCALES[r.scale] / SCALES[target]) * 100) / 100;
  const sorted = same.slice().sort((a, b) => (spec.order === 'asc' ? amount(a) - amount(b) : amount(b) - amount(a)));
  const top = sorted.slice(0, spec.top);
  const basis = (r) => (/\bconsolidated\b/i.test(r.measure) ? 'whole group' : /\bstandalone\b/i.test(r.measure) ? 'company alone' : '');
  const rows = top.map((r, k) => ({
    rank: k + 1, company: r.company, amount: amount(r), money: `${SYMBOL[currency] || ''}${groupedNumber(amount(r), currency)}${target ? ` ${target}` : ''}`,
    period: periodText(r.period), year: Math.max(...r.years), line: r.measure.replace(/\s*[,(]?\s*\b(?:consolidated|standalone)\b\s*\)?/ig, '').trim() || measure.column, basis: basis(r), piece_id: r.page.id,
  }));
  const notes = [];
  const left = companies.filter((c) => !picked.some((r) => r.company === c));
  const other = picked.filter((r) => !same.includes(r)).map((r) => r.company);
  if (left.length) notes.push(`Not ranked, because our intelligence has no full-year ${measure.word}${year ? ` for ${year}` : ''} for ${left.length === 1 ? 'it' : 'them'}: ${left.join(', ')}.`);
  if (other.length) notes.push(`Not ranked, because the ${measure.word} is in another currency or its size is not stated: ${other.join(', ')}.`);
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
      title: rows.length === 1 ? `${measure.column} of ${rows[0].company}` : `${spec.order === 'asc' ? 'Smallest' : 'Top'} ${rows.length} ${group} by ${measure.word}`,
      group, order: spec.order, measure: measure.column, word: measure.word, unit: [currency, target].filter(Boolean).join(' '),
      value_text: { prefix: currency ? CURRENCIES[currency].mark : '', suffix: SCALE_SHORT[target] },
      columns: ['Company', measure.column, 'Financial year', 'Line in the report'], rows, notes,
    },
    hits,
    notes: [`top companies from the uploaded reports: ${rows.length} of ${companies.length} ranked by ${measure.word}${checked.dropped.length ? `; ${checked.dropped.length} number(s) of the AI left out (${[...new Set(checked.dropped.map((d) => d.why))].join(', ')})` : ''}`],
  };
}

module.exports = { numberAsked, givesNumberOf, givesAmountOf, holdsMoney, databasePattern, MONEY_PATTERN, documentsOfCompanies, ownMarket, pageScore, numberLines, pickFullYear, currencyOfPages, sizeOfPages, rankCompanies };
