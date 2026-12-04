/**
 * modules/dynamicRag/secSources.js
 *
 * SEC 10-K data for the DI chat (Layer 2). READ ONLY: it never writes.
 * Design and every decision: project doc claude/secSourceDesign.md.
 * NOT connected to the chat yet (step 2 does that, behind DR_SEC_SOURCES).
 *
 * What it gives the chat:
 *   findCompanies(names)        Step 5's company names -> SEC companies
 *                               (exact name, the start of the name, or the
 *                               ticker in capitals; two different companies
 *                               fitting equally = ambiguous, never guessed;
 *                               two tickers of ONE company = one company)
 *   metricsOf / rankMetricOf    which of the 3 stored numbers is asked
 *                               (Revenue, NetIncome, TotalAssets); a ranking
 *                               with none named ranks by Revenue
 *   readNumbers(...)            the stored numbers (never from the AI)
 *   readFilings(...)            each filing's date, period end, sec.gov link
 *   searchFilingText(...)       filing text close to the question: 3 searches
 *                               in ONE company's filing of ONE year (whole
 *                               filing by meaning, the usual sections by
 *                               meaning, and the question's own WORDS)
 *   pickIndustryCompanies(...)  "top 10 airline companies": the AI picks the
 *                               companies whose MAIN business it is, code
 *                               checks every ticker; if the AI cannot be
 *                               used, SEC's own industry codes instead
 *   rankCompanies(...)          a ranking by one stored number (code only)
 *
 * Rules set from the real checks of 29 Nov (scripts/logs/secSourcesCheck,
 * secSearchCheck, secWordsCheck):
 *   - the company name in the search text pulled in pieces that only repeat
 *     the name (intro, money tables): it is searched as "the company"
 *   - meaning alone missed the real tariff pieces (0.30-0.42): pieces that
 *     hold the question's words are kept from 0.30, others from 0.45
 *   - money tables (0.41-0.74 numbers per word) are left out; numbers come
 *     only from financial_facts, so years are never mixed
 *   - matching an industry by SEC labels gave Boeing for "airline", Ecolab
 *     for "cosmetic", nothing for "beauty": the AI picks (like the old chat)
 *
 * The data access is one small "store" (useSecStore() swaps in fakes for
 * the tests), so every rule here is tested without the database.
 */

const {
  SEC_MIN_MEANING,
  SEC_SEARCH_LIMIT,
  SEC_INDUSTRY_MIN,
  SEC_INDUSTRY_MARGIN,
  SEC_INDUSTRY_MAX_NAMES,
  SEC_RANK_DEFAULT,
  SEC_RANK_MAX,
  SEC_COMPANIES_REFRESH_MS,
  SEC_WORD_MIN_MEANING,
  SEC_FRAMEWORK_MIN_MEANING,
  SEC_WORD_COMMON_SHARE,
  SEC_WORD_COMMON_RANK,
  SEC_TABLE_RATIO,
  SEC_TABLE_RUN,
  SEC_PICK_CACHE_MS,
  SEC_PICK_MAX,
} = require('./chatConfig');

const COLLECTION = process.env.SEC10K_QDRANT_COLLECTION || 'sec10k_chunks';
const WORD_ROWS_LIMIT = 300;   // pieces read by one word search (a filing has about 230-900)

// ═════════════════════════════════════════════════════════════════════════
// The store: every read of the database / Qdrant / search model
// ═════════════════════════════════════════════════════════════════════════
function realStore() {
  const { createClient } = require('@supabase/supabase-js');
  const { QdrantClient } = require('@qdrant/js-client-rest');
  const db = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY);
  const qdrant = new QdrantClient({
    url: process.env.QDRANT_URL, apiKey: process.env.QDRANT_API_KEY, checkCompatibility: false, timeout: 20000,
  });
  const read = async (q) => { const { data, error } = await q; if (error) throw new Error(error.message); return data || []; };
  return {
    readCompanies: () => read(db.from('companies').select('id, ticker, company_name, cik, sector, sic, sic_description')),
    readFacts: ({ tickers, metrics, years }) => {
      let q = db.from('financial_facts').select('ticker, fiscal_year, metric_name, metric_value, unit, filing_id');
      if (tickers && tickers.length) q = q.in('ticker', tickers);
      if (metrics && metrics.length) q = q.in('metric_name', metrics);
      if (years && years.length) q = q.in('fiscal_year', years);
      return read(q.limit(5000));
    },
    readFilings: ({ companyIds, years }) => {
      let q = db.from('filings').select('company_id, fiscal_year, filing_date, source_url').in('company_id', companyIds);
      if (years && years.length) q = q.in('fiscal_year', years);
      return read(q);
    },
    searchPoints: ({ vector, filter, limit }) => qdrant.search(COLLECTION, { vector, filter, limit, with_payload: true }),
    readChunks: (pointIds) => read(db.from('chunks_meta').select('qdrant_point_id, ticker, fiscal_year, item_code, chunk_text').in('qdrant_point_id', pointIds)),
    // pieces of ONE filing holding any of the words (the words are a-z only)
    readChunksByWords: ({ ticker, year, stems, limit }) => read(db.from('chunks_meta')
      .select('qdrant_point_id, ticker, fiscal_year, item_code, chunk_text')
      .eq('ticker', ticker).eq('fiscal_year', Number(year))
      .or(stems.map((s) => `chunk_text.ilike.%${s}%`).join(','))
      .limit(limit)),
    countPieces: async ({ ticker, year }) => {
      const { count, error } = await db.from('chunks_meta').select('qdrant_point_id', { count: 'exact', head: true }).eq('ticker', ticker).eq('fiscal_year', Number(year));
      if (error) throw new Error(error.message);
      return count || 0;
    },
    readVectors: async (pointIds) => {
      const points = await qdrant.retrieve(COLLECTION, { ids: pointIds, with_vector: true, with_payload: false });
      return points.map((p) => ({ id: String(p.id), vector: p.vector }));
    },
    embed: (text) => require('../customSources/embedText').embedText(text),
  };
}
let store = null;
let companiesCache = { list: null, at: 0 };
let nameVectors = null;   // SEC industry name -> vector (made once)
let pickCache = new Map(); // industry -> { tickers, at }
function useSecStore(fake) {
  store = fake || null;
  companiesCache = { list: null, at: 0 };
  nameVectors = null;
  pickCache = new Map();
}
const getStore = () => { if (!store) store = realStore(); return store; };

// ═════════════════════════════════════════════════════════════════════════
// Small text helpers
// ═════════════════════════════════════════════════════════════════════════
const plain = (t) => String(t || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase()
  .replace(/[^a-z0-9]+/g, ' ').trim();
// The legal / filler words of a company name ("The", "Inc.", "Companies",
// "&" / "and"): "Estée Lauder Companies (The)" = "Estée Lauder"
const NAME_FILLER = new Set(['the', 'inc', 'incorporated', 'corp', 'corporation', 'co', 'company', 'companies', 'group',
  'holdings', 'ltd', 'plc', 'llc', 'limited', 'and', 'sa', 'nv', 'ag', 'lp']);
const nameWords = (n) => plain(n).split(' ').filter((w) => w && !NAME_FILLER.has(w));
// The name as the screen shows it ("Estée Lauder Companies (The)" -> "Estée Lauder Companies")
const displayName = (c) => String(c.company_name || c.ticker || '').replace(/\s*\(The\)\s*$/i, '').trim();
const cosine = (a, b) => a.reduce((t, x, i) => t + x * b[i], 0);   // the vectors are normalized

// The most used English words, most used first (the same free list as the
// rest of the chat: data/englishWords.txt)
let wordRank = null;
function rankOfWord(w) {
  if (!wordRank) {
    wordRank = new Map();
    try {
      const file = require('path').join(__dirname, 'data', 'englishWords.txt');
      for (const line of require('fs').readFileSync(file, 'utf8').replace(/^﻿/, '').split('\n')) {
        const x = line.trim().split(' ')[0];
        if (x && /^[a-z]+$/.test(x) && !wordRank.has(x)) wordRank.set(x, wordRank.size + 1);
      }
    } catch (e) { /* no list: no word counts as common */ }
  }
  return wordRank.get(w) || Infinity;
}

// ═════════════════════════════════════════════════════════════════════════
// 1. Companies
// ═════════════════════════════════════════════════════════════════════════
async function loadCompanies() {
  if (companiesCache.list && Date.now() - companiesCache.at < SEC_COMPANIES_REFRESH_MS) return companiesCache.list;
  const list = await getStore().readCompanies();
  companiesCache = { list, at: Date.now() };
  return list;
}

const SHORT_NAME_MIN = 4;   // a shorter start of a name ("Gen") is never enough
// How well one typed name fits one SEC company: 3 = the same name or the
// ticker written in capitals, 2 = the START of the name in whole words
// ("Ulta" -> "Ulta Beauty", "Delta" -> "Delta Air Lines", "esteelauder"),
// 0 = no.
function fit(asked, company) {
  const typed = String(asked || '').trim();
  if (/^[A-Z][A-Z.]{1,5}$/.test(typed) && typed === company.ticker) return 3;
  const a = nameWords(typed).join('');
  const words = nameWords(company.company_name);
  if (!a || !words.length) return 0;
  let run = '';
  for (let k = 0; k < words.length; k += 1) {
    run += words[k];
    if (run === a) return k === words.length - 1 ? 3 : (a.length >= SHORT_NAME_MIN ? 2 : 0);
    if (run.length >= a.length) break;
  }
  return 0;
}

/**
 * Step 5's company names -> SEC companies.
 * @returns {{ found: [{asked, company, tickers, how}], ambiguous: [{asked, candidates}], notFound: string[] }}
 */
// The best SEC companies for one typed name (several = a tie)
function bestFits(asked, companies) {
  let best = 0;
  let hits = [];
  for (const c of companies) {
    const f = fit(asked, c);
    if (f > best) { best = f; hits = [c]; } else if (f && f === best) hits.push(c);
  }
  // two tickers of ONE company (the same SEC number, e.g. Alphabet GOOGL /
  // GOOG) are not a guess: one company, every ticker kept
  const ciks = new Set(hits.map((c) => String(c.cik || c.ticker)));
  if (hits.length > 1 && ciks.size === 1) hits = [...hits].sort((a, b) => a.ticker.localeCompare(b.ticker));
  return { best, hits, ciks };
}
/**
 * @param names    the names to find
 * @param options  { alongside }: the other company names of the same question.
 *   3 Dec (seccheck #51, "Compare the revenue of Delta, United and
 *   Southwest"): "United" fits United Parcel Service, United Rentals and
 *   United Airlines. When exactly ONE of them is in the SEC industry of a
 *   company named next to it (Delta, Southwest: air transportation), that
 *   one is meant. Otherwise it stays "fits more than one" (never guessed).
 */
async function findCompanies(names, { alongside = [] } = {}) {
  const companies = await loadCompanies();
  const out = { found: [], ambiguous: [], notFound: [] };
  let sics = null;
  const sicsAlongside = () => {
    if (sics) return sics;
    sics = new Set();
    for (const n of alongside || []) {
      const x = bestFits(n, companies);
      if (x.best && x.ciks.size === 1 && x.hits[0].sic) sics.add(String(x.hits[0].sic));
    }
    return sics;
  };
  for (const asked of names || []) {
    let { best, hits, ciks } = bestFits(asked, companies);
    let how = best === 3 ? 'name' : 'start of name';
    if (best && ciks.size > 1 && (alongside || []).length) {
      const same = hits.filter((c) => c.sic && sicsAlongside().has(String(c.sic)));
      const sameCiks = new Set(same.map((c) => String(c.cik || c.ticker)));
      if (sameCiks.size === 1) { hits = same; ciks = sameCiks; how = 'the SEC industry of the other companies asked'; }
    }
    if (!best) out.notFound.push(asked);
    else if (ciks.size > 1) out.ambiguous.push({ asked, candidates: hits.map(displayName) });
    else if (!out.found.some((x) => x.company.ticker === hits[0].ticker)) {
      out.found.push({ asked, company: hits[0], tickers: hits.map((c) => c.ticker), how });
    }
  }
  return out;
}

/**
 * 3 Dec (seccheck #36, "AAPL net income 2024"): a ticker typed in capitals
 * is an SEC company even when Step 5 did not list it. Only words of 2 to 5
 * capital letters that are a ticker we hold; a common English word ("ALL",
 * "NOW", "IT") or a place ("UAE") is never read as one (isWord / isPlace
 * come from the chat's own word and place lists).
 */
async function tickersTyped(text, { isWord = () => false, isPlace = () => false } = {}) {
  const words = String(text || '').match(/\b[A-Z]{2,5}(?:\.[A-Z])?\b/g) || [];
  if (!words.length) return [];
  const companies = await loadCompanies();
  const tickers = new Set(companies.map((c) => c.ticker));
  return [...new Set(words)].filter((w) => tickers.has(w) && !isWord(w.toLowerCase()) && !isPlace(w));
}

// ═════════════════════════════════════════════════════════════════════════
// 2. The 3 stored numbers
// ═════════════════════════════════════════════════════════════════════════
// The usual names of the 3 numbers we store (our 3 data fields; not a list
// of common words)
const METRIC_NAMES = {
  Revenue: ['revenue', 'revenues', 'sales', 'net sales', 'turnover', 'top line'],
  NetIncome: ['net income', 'profit', 'profits', 'profitable', 'profitability', 'net profit', 'earnings', 'net earnings', 'net loss', 'bottom line'],
  TotalAssets: ['total assets', 'assets'],
};
// 3 Dec (seccheck #39, "How much did Coca-Cola earn in 2024?"): the verb
// "earn" asks for the profit, but only when no number is named ("how much
// revenue did it earn" asks for the revenue)
const METRIC_VERBS = { NetIncome: ['earn', 'earns', 'earned'] };
const METRIC_LABEL = { Revenue: 'revenue', NetIncome: 'net income (as filed)', TotalAssets: 'total assets' };

function metricsOf(texts) {
  const t = ` ${plain([].concat(texts || []).join(' '))} `;
  const named = Object.keys(METRIC_NAMES).filter((m) => METRIC_NAMES[m].some((n) => t.includes(` ${n} `)));
  if (named.length) return named;
  return Object.keys(METRIC_VERBS).filter((m) => METRIC_VERBS[m].some((n) => t.includes(` ${n} `)));
}
// A ranking ranks by the number named, else by revenue ("top 10 airline
// companies" = the biggest by revenue)
const rankMetricOf = (texts) => metricsOf(texts)[0] || 'Revenue';
// "smallest" / "lowest" / "least" / "bottom" rank from the bottom
const rankOrderOf = (texts) => (/\b(smallest|lowest|least|bottom)\b/.test(plain([].concat(texts || []).join(' '))) ? 'asc' : 'desc');
// "top 5", "5 biggest", "largest 3" -> 5 / 5 / 3; none -> the default
function rankSizeOf(texts) {
  const t = plain([].concat(texts || []).join(' '));
  const m = t.match(/\b(?:top|largest|biggest|smallest|lowest|highest|leading|best|bottom)\s+(\d{1,3})\b/) || t.match(/\b(\d{1,3})\s+(?:top|largest|biggest|smallest|lowest|highest|leading|best)\b/);
  return topNOf(m ? Number(m[1]) : null);
}

/**
 * The stored numbers. A number stored twice for the same company / year
 * (CDNS 2022) keeps the row of the latest filing (the highest filing_id).
 * @returns {{ rows: object[], duplicates: number }}
 */
async function readNumbers({ tickers, metrics, years } = {}) {
  const raw = await getStore().readFacts({ tickers, metrics, years });
  const best = new Map();
  let duplicates = 0;
  for (const r of raw) {
    const key = `${r.ticker}|${r.fiscal_year}|${r.metric_name}`;
    const had = best.get(key);
    if (had) { duplicates += 1; if (Number(r.filing_id) > Number(had.filing_id)) best.set(key, r); } else best.set(key, r);
  }
  return { rows: [...best.values()], duplicates };
}

// 15608000000 -> "15,608 million USD"; a loss says so
function formatMoney(value, metric) {
  const n = Number(value);
  if (!Number.isFinite(n)) return null;
  const m = n / 1e6;
  const shown = Math.abs(m) >= 100 || Number.isInteger(m) ? Math.round(m) : Math.round(m * 10) / 10;
  const text = `${shown.toLocaleString('en-US')} million USD`;
  return metric === 'NetIncome' && n < 0 ? `${text} (a net loss)` : text;
}

// ═════════════════════════════════════════════════════════════════════════
// 3. Filings: date, period end, sec.gov link
// ═════════════════════════════════════════════════════════════════════════
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
// the period end from the sec.gov link ("el-20240630.htm" -> 2024-06-30)
// 4 Dec (test dashboard): Ulta's file is "ulta-20250201x10k.htm" (letters
// after the date), so its year end was unknown and shown as "fiscal year
// 2025" dated 31 Dec. Letters may now follow the 8 digits; a real month and
// day only.
function periodEndOf(url) {
  const m = String(url || '').match(/-(\d{4})(\d{2})(\d{2})(?:[a-z][a-z0-9_]*)?\.htm/i);
  if (!m || Number(m[2]) < 1 || Number(m[2]) > 12 || Number(m[3]) < 1 || Number(m[3]) > 31) return null;
  return `${m[1]}-${m[2]}-${m[3]}`;
}
// 4 Dec (J&J, DPZ, LDOS ...): a 52/53-week year can end in the FIRST WEEK
// of January ("jnj-20230101" = J&J's fiscal 2022). Such a year belongs to the
// year before, as the company names it; it is matched to periods as 31 Dec
// of that year. Any other end date is kept as it is.
const EARLY_JANUARY_LAST_DAY = 7;
function earlyJanuaryEnd(periodEnd) {
  const m = String(periodEnd || '').match(/^(\d{4})-01-(\d{2})$/);
  return m && Number(m[2]) <= EARLY_JANUARY_LAST_DAY ? { year: Number(m[1]) - 1, day: Number(m[2]), endYear: Number(m[1]) } : null;
}
// the day a fiscal year counts as ending, to match it to a period asked
function yearEndDay(periodEnd) {
  const e = earlyJanuaryEnd(periodEnd);
  return e ? `${e.year}-12-31` : periodEnd || null;
}
// "fiscal year ended June 2024" (or "fiscal year 2024" when the end is
// unknown); "fiscal year 2022 (ended 1 January 2023)" for a first-week end
function fiscalLabel(year, periodEnd) {
  const e = earlyJanuaryEnd(periodEnd);
  if (e) return `fiscal year ${e.year} (ended ${e.day} January ${e.endYear})`;
  if (periodEnd) {
    const [y, mo] = periodEnd.split('-').map(Number);
    if (y && mo >= 1 && mo <= 12) return `fiscal year ended ${MONTHS[mo - 1]} ${y}`;
  }
  return `fiscal year ${year}`;
}

/** @returns {Map<string, {ticker, fiscal_year, filing_date, url, period_end}>} key "TICKER:YEAR" */
async function readFilings({ companies, years } = {}) {
  const byId = new Map((companies || []).map((c) => [c.id, c]));
  const out = new Map();
  if (!byId.size) return out;
  const rows = await getStore().readFilings({ companyIds: [...byId.keys()], years });
  for (const r of rows) {
    const c = byId.get(r.company_id);
    if (!c) continue;
    out.set(`${c.ticker}:${r.fiscal_year}`, {
      ticker: c.ticker, fiscal_year: r.fiscal_year, filing_date: r.filing_date || null, url: r.source_url || null, period_end: periodEndOf(r.source_url),
    });
  }
  return out;
}
// the newest fiscal year we hold a filing for (no year asked -> this one)
async function latestFilingYear(company) {
  const f = await readFilings({ companies: [company] });
  const years = [...f.values()].map((x) => Number(x.fiscal_year)).filter(Number.isFinite);
  return years.length ? Math.max(...years) : null;
}

// ═════════════════════════════════════════════════════════════════════════
// 4. Filing text
// ═════════════════════════════════════════════════════════════════════════
// The sections that usually hold the answer for a Step 5 goal (searched
// together with the whole filing and the word search, so no section is
// ever left out; the section labels are not always right: the Estée Lauder
// competitors piece is labelled Item 2)
const SECTIONS_FOR_GOAL = {
  risks: ['Item 1A', 'Item 7'],
  framework: ['Item 1', 'Item 1A', 'Item 7'],
  company_profile: ['Item 1', 'Item 7'],
};
const DEFAULT_SECTIONS = ['Item 1', 'Item 7', 'Item 1A'];
const sectionsFor = (goal) => SECTIONS_FOR_GOAL[goal] || DEFAULT_SECTIONS;

const SECTION_NAMES = {
  'Item 1': 'Business', 'Item 1A': 'Risk Factors', 'Item 1B': 'Unresolved Staff Comments', 'Item 1C': 'Cybersecurity',
  'Item 2': 'Properties', 'Item 3': 'Legal Proceedings', 'Item 4': 'Mine Safety', 'Item 5': 'Market for Common Equity',
  'Item 6': 'Reserved', 'Item 7': "Management's Discussion and Analysis", 'Item 7A': 'Market Risk',
  'Item 8': 'Financial Statements', 'Item 9': 'Accountants', 'Item 9A': 'Controls and Procedures', 'Item 9B': 'Other Information',
  'Item 9C': 'Foreign Jurisdictions', 'Item 10': 'Directors and Officers', 'Item 11': 'Executive Pay', 'Item 12': 'Ownership',
  'Item 13': 'Related Transactions', 'Item 14': 'Accountant Fees', 'Item 15': 'Exhibits', FULL: 'Full filing',
};
const sectionName = (code) => SECTION_NAMES[code] || code || 'Filing';

// The question with the company's name written "the company": the search
// is already kept to that company, and the name only pulled in pieces that
// repeat it ("Estée Lauder's risks" -> "the company risks")
function asTheCompany(text, names) {
  const words = plain(text).split(' ').filter(Boolean);
  const forms = (names || []).map((n) => plain(n).split(' ').filter((w) => w && w !== 'the')).filter((f) => f.length)
    .sort((a, b) => b.length - a.length);
  const out = [];
  for (let i = 0; i < words.length;) {
    const f = forms.find((x) => x.every((w, k) => words[i + k] === w));
    if (f) {
      if (out[out.length - 1] !== 'company' || out[out.length - 2] !== 'the') out.push('the', 'company');
      i += f.length;
      if (words[i] === 's') i += 1;   // "lauder's"
    } else { out.push(words[i]); i += 1; }
  }
  return out.join(' ');
}

// A word's base for the word search ("tariffs" -> "tariff",
// "headquartered" -> "headquarter", "sales" -> "sale")
function stemOf(w) {
  for (const e of ['ing', 'ed', 'es', 's']) if (w.endsWith(e) && w.length - e.length >= 4) return w.slice(0, -e.length);
  return w;
}
// The words to look for: 4+ letters, not the company's name, not one of the
// most used English words ("what", "have", "company"); rarest first
function searchWordsOf(texts, names) {
  const nameSet = new Set((names || []).flatMap((n) => plain(n).split(' ')));
  const words = plain([].concat(texts || []).join(' ')).split(' ');
  const keep = [...new Set(words.filter((w) => w.length >= 4 && /^[a-z]+$/.test(w) && !nameSet.has(w)
    && rankOfWord(w) > SEC_WORD_COMMON_RANK && rankOfWord(stemOf(w)) > SEC_WORD_COMMON_RANK))];
  return [...new Set(keep.sort((a, b) => rankOfWord(b) - rankOfWord(a)).map(stemOf))].slice(0, 6);
}

// numbers per word of a piece (text 0.00-0.18, money tables 0.41-0.74)
function numbersPerWord(text) {
  const words = (String(text).match(/\p{L}{3,}/gu) || []).length;
  const numbers = (String(text).match(/\d[\d,.]*/g) || []).length;
  return words ? numbers / words : 99;
}
const mostlyNumbers = (text) => numbersPerWord(text) >= SEC_TABLE_RATIO;
// a row of SEC_TABLE_RUN or more numbers in a row ("4,537 4,888 (351) (7)")
// is a table row inside a text piece: taken out; a number in a sentence
// ("a decrease of $1,273 million", "June 30, 2025") stays
const NUMBER = String.raw`[($\-—–]*\s*\d[\d,.]*\s*[)%]*`;
const ROW_OF_NUMBERS = new RegExp(String.raw`(?:${NUMBER}\s+){${SEC_TABLE_RUN - 1},}${NUMBER}`, 'g');
const withoutTableRows = (text) => String(text).replace(ROW_OF_NUMBERS, ' ').replace(/\s{2,}/g, ' ').trim();

/**
 * Filing pieces of ONE company and ONE fiscal year that answer the
 * question. Three searches together:
 *   1. the whole filing by meaning   2. the usual sections by meaning
 *   3. the question's own words (the pieces that hold them)
 * Kept: a piece holding a word from SEC_WORD_MIN_MEANING, any other from
 * SEC_MIN_MEANING. Money tables are left out, table rows taken out.
 * The pieces holding more words come first, then the closest.
 * @param {object} p { text (the question: searched by meaning), wordsText
 *   (the chat's search words, without "what / tell / main": searched as
 *   words; default the question), names (the company as asked and as SEC
 *   writes it), ticker, year, goal, vector? }
 * @returns {{ pieces, words, counts: { tooFar, missingText, tables, commonWords, noVector } }}
 */
async function searchFilingText({ text, wordsText, names, ticker, year, goal, vector, limit = SEC_SEARCH_LIMIT }) {
  const s = getStore();
  const searchText = asTheCompany(text, names);
  const v = vector || await s.embed(searchText);
  const words = searchWordsOf(wordsText || text, names);
  const must = [{ key: 'ticker', match: { value: ticker } }, { key: 'fiscal_year', match: { value: Number(year) } }];
  const sections = sectionsFor(goal);
  const [whole, usual, wordRows, size] = await Promise.all([
    s.searchPoints({ vector: v, filter: { must }, limit }),
    s.searchPoints({ vector: v, filter: { must, should: sections.map((x) => ({ key: 'item_code', match: { value: x } })) }, limit }),
    words.length ? s.readChunksByWords({ ticker, year, stems: words, limit: WORD_ROWS_LIMIT }) : [],
    words.length ? s.countPieces({ ticker, year }) : 0,
  ]);
  const counts = { tooFar: 0, missingText: 0, tables: 0, commonWords: [], noVector: 0 };

  // a word held by too many pieces of this filing says nothing ("sales")
  const holders = new Map(words.map((w) => [w, 0]));
  for (const r of wordRows) for (const w of words) if (String(r.chunk_text).toLowerCase().includes(w)) holders.set(w, holders.get(w) + 1);
  const useful = words.filter((w) => !(size && holders.get(w) / size > SEC_WORD_COMMON_SHARE));
  counts.commonWords = words.filter((w) => !useful.includes(w));

  // every piece once: its meaning score, the words it holds, its text when known
  const found = new Map();
  for (const h of [...whole, ...usual]) {
    const id = String(h.id);
    if (!found.has(id)) found.set(id, { id, score: h.score, held: 0, row: null, payload: h.payload || {} });
  }
  // 3 Dec: a framework (SWOT / PESTLE / Five Forces) keeps the closest pieces
  // of its usual sections (business, risks, MD&A) from a lower meaning
  const usualIds = new Set(usual.map((h) => String(h.id)));
  // 4 Dec: a risk analysis too (its usual sections: risk factors, MD&A)
  const deep = goal === 'framework' || goal === 'risks';
  const minFor = (x) => (x.held ? SEC_WORD_MIN_MEANING
    : deep && usualIds.has(x.id) ? Math.min(SEC_FRAMEWORK_MIN_MEANING, SEC_MIN_MEANING) : SEC_MIN_MEANING);
  for (const r of wordRows) {
    const id = String(r.qdrant_point_id);
    const held = useful.filter((w) => String(r.chunk_text).toLowerCase().includes(w)).length;
    if (!held) continue;
    const had = found.get(id);
    if (had) { had.held = held; had.row = r; } else found.set(id, { id, score: null, held, row: r, payload: {} });
  }
  // the meaning of the pieces only the word search found
  const noScore = [...found.values()].filter((x) => x.score === null).map((x) => x.id);
  if (noScore.length) {
    const vecs = new Map((await s.readVectors(noScore)).map((p) => [String(p.id), p.vector]));
    for (const id of noScore) {
      const vec = vecs.get(id);
      if (vec) found.get(id).score = cosine(v, vec); else { found.delete(id); counts.noVector += 1; }
    }
  }
  const kept = [];
  for (const x of found.values()) {
    if (x.score >= minFor(x)) kept.push(x); else counts.tooFar += 1;
  }
  // the text of the pieces only the meaning searches found
  const needText = kept.filter((x) => !x.row).map((x) => x.id);
  if (needText.length) {
    const rows = new Map((await s.readChunks(needText)).map((r) => [String(r.qdrant_point_id), r]));
    for (const x of kept) if (!x.row) x.row = rows.get(x.id) || null;
  }
  const pieces = [];
  for (const x of kept) {
    const raw = x.row && String(x.row.chunk_text || '').trim();
    if (!raw) { counts.missingText += 1; continue; }
    if (mostlyNumbers(raw)) { counts.tables += 1; continue; }
    const clean = withoutTableRows(raw);
    pieces.push({
      pointId: x.id, score: x.score, held: x.held, ticker: x.row.ticker || x.payload.ticker, year: x.row.fiscal_year || x.payload.fiscal_year,
      section: x.row.item_code || x.payload.item_code || null, text: clean, rowsTakenOut: clean.length < raw.replace(/\s{2,}/g, ' ').length,
    });
  }
  pieces.sort((a, b) => b.held - a.held || b.score - a.score);
  return { pieces: pieces.slice(0, limit), more: Math.max(0, pieces.length - limit), words: useful, searchText, counts };
}

// ═════════════════════════════════════════════════════════════════════════
// 5. The companies of an industry
// ═════════════════════════════════════════════════════════════════════════
// The list the AI reads: one line per company, with SEC's sector and
// industry, so it can tell an airline (Delta) from an aircraft maker (Boeing)
async function companyListText() {
  const companies = await loadCompanies();
  return companies.map((c) => `${c.ticker} | ${displayName(c)} | ${c.sic_description || '-'} | ${c.sector || '-'}`).join('\n');
}
// The AI's reply -> tickers ({"tickers": ["DAL", "UAL"]}, read even when
// the reply is not clean JSON). null = not readable.
/**
 * 4 Dec (seccheck #81 / #82: Colgate, Kenvue and Church & Dwight picked as
 * cosmetics companies): the AI first writes, for each company it checked,
 * what the company mainly sells and whether the industry is its main
 * business ("checked"). Read here: ticker -> { products, main }.
 * A reply without "checked" gives an empty map (the ticker list alone, as before).
 */
function readPickDetails(reply) {
  let o = reply && typeof reply === 'object' ? reply : null;
  if (!o) {
    const json = String(reply || '').match(/\{[\s\S]*\}/);
    if (json) { try { o = JSON.parse(json[0]); } catch (e) { o = null; } }
  }
  const out = new Map();
  for (const x of (o && Array.isArray(o.checked) ? o.checked : [])) {
    const t = x && String(x.ticker || '').toUpperCase().trim();
    if (!t) continue;
    const flag = x.main_business;
    out.set(t, { products: String(x.main_products || '').slice(0, 200), main: flag === true || flag === 'true' ? true : flag === false || flag === 'false' ? false : null });
  }
  return out;
}

function readPickReply(reply) {
  // the chat's AI door gives the reply already read ({ tickers: [...] })
  if (reply && typeof reply === 'object') {
    return Array.isArray(reply.tickers) ? [...new Set(reply.tickers.map((x) => String(x).toUpperCase().trim()).filter((x) => /^[A-Z][A-Z.]{0,5}$/.test(x)))] : null;
  }
  const text = String(reply || '');
  let list = null;
  const json = text.match(/\{[\s\S]*\}/);
  if (json) { try { const o = JSON.parse(json[0]); if (Array.isArray(o.tickers)) list = o.tickers; } catch (e) { /* below */ } }
  if (!list) {
    const block = text.match(/"tickers"\s*:\s*\[([^\]]*)\]?/);
    if (block) list = block[1].split(',').map((x) => x.replace(/["'\s]/g, ''));
  }
  if (!list) return null;
  return [...new Set(list.map((x) => String(x).toUpperCase().trim()).filter((x) => /^[A-Z][A-Z.]{0,5}$/.test(x)))];
}

/**
 * "top 10 airline companies" -> the companies of that industry.
 * The AI (askAI, given by the chat, counted in its AI calls) reads the
 * company list and names those whose MAIN business it is; code keeps only
 * tickers we hold (the others are counted, never shown). The same industry
 * gets the same list for SEC_PICK_CACHE_MS. When the AI cannot be used or
 * its reply cannot be read: SEC's own industry codes instead, said so.
 * @param {object} p { industry, askAI: async ({ industry, companyList }) => reply text }
 * @returns {{ companies, how: 'ai'|'ai_cached'|'sec_code'|'none', notInData: string[], note?: string, aiCalls: number }}
 */
async function pickIndustryCompanies({ industry, askAI }) {
  const key = plain(industry);
  const companies = await loadCompanies();
  const byTicker = new Map(companies.map((c) => [c.ticker, c]));
  const cached = pickCache.get(key);
  if (cached && Date.now() - cached.at < SEC_PICK_CACHE_MS) {
    return { companies: cached.tickers.map((t) => byTicker.get(t)).filter(Boolean), how: 'ai_cached', notInData: cached.notInData, aiCalls: 0, products: cached.products || new Map(), notMain: cached.notMain || [], checked: cached.checked || new Map(), keptByProducts: cached.keptByProducts || [] };
  }
  let aiCalls = 0;
  let why = 'no AI call was left';
  if (typeof askAI === 'function') {
    try {
      aiCalls = 1;
      const reply = await askAI({ industry, companyList: await companyListText() });
      const tickers = readPickReply(reply);
      if (tickers) {
        // a company the AI itself marked as NOT its main business is never
        // kept, also when it slipped into the ticker list
        const details = readPickDetails(reply);
        // 4 Dec (seccheck q104): ... unless the AI's own words say its
        // LARGEST product line (written first) is the industry asked AND SEC
        // files it under the same industry as most of the AI's other picks:
        // J&J "NOT mainly pharma" but "sells pharmaceuticals, medtech,
        // consumer health", Pharmaceutical Preparations like Lilly, Merck,
        // Pfizer -> kept (and added when the AI left it out), noted. CVS
        // ("pharmacy services", a drug store) and McKesson ("pharmaceutical
        // distribution", a drug wholesaler) stay out: another SEC industry
        const groupIndustry = mostCommonIndustry(tickers.filter((t) => byTicker.has(t) && !(details.has(t) && details.get(t).main === false)).map((t) => byTicker.get(t)));
        const ownWords = groupIndustry ? [...details.entries()]
          .filter(([t, d]) => d.main === false && byTicker.has(t) && byTicker.get(t).sic_description === groupIndustry && largestProductIs(d.products, industry)).map(([t]) => t) : [];
        const notMain = tickers.filter((t) => details.has(t) && details.get(t).main === false && !ownWords.includes(t));
        const known = [...new Set([...tickers, ...ownWords])].filter((t) => byTicker.has(t) && !notMain.includes(t)).slice(0, SEC_PICK_MAX);
        const notInData = tickers.filter((t) => !byTicker.has(t));
        const products = new Map([...details.entries()].filter(([t]) => known.includes(t)).map(([t, d]) => [t, d.products]));
        // 4 Dec (seccheck q104): what the AI wrote about every company it
        // checked, also those it left out (for the run notes)
        const keptByProducts = ownWords.filter((t) => known.includes(t));
        pickCache.set(key, { tickers: known, notInData, at: Date.now(), products, notMain, checked: details, keptByProducts });
        return { companies: known.map((t) => byTicker.get(t)), how: known.length ? 'ai' : 'none', notInData, aiCalls, products, notMain, checked: details, keptByProducts };
      }
      why = 'the AI reply could not be read';
    } catch (e) { why = `the AI call failed (${e.message})`; }
  }
  // SEC's own industry codes instead (rule a/b/c of the design)
  const g = await industryGroups(industry);
  const seen = new Set();
  const fromCodes = g.groups.flatMap((x) => x.companies).filter((c) => !seen.has(c.ticker) && seen.add(c.ticker));
  return {
    companies: fromCodes, how: fromCodes.length ? 'sec_code' : 'none', notInData: [], aiCalls, products: new Map(), notMain: [], checked: new Map(), keptByProducts: [],
    note: `${why}, so the companies are those SEC files under ${g.groups.length ? g.groups.map((x) => x.how).join(' and ') : 'no matching industry'}`,
  };
}

// SEC's own industry codes (the fall-back): a sector or SEC industry name
// holding every word asked, else the names closest in meaning, else none
const INDUSTRY_FILLER = new Set(['and', 'the', 'of', 'companies', 'company', 'firms', 'industry', 'industries', 'sector', 'sectors', 'businesses', 'players', 'brands']);
const industryStem = (w) => w.replace(/(ing|ies|es|s)$/, '') || w;
function holdsIndustry(name, industry) {
  const words = plain(name).split(' ');
  const asked = plain(industry).split(' ').filter((w) => w && !INDUSTRY_FILLER.has(w));
  if (!asked.length) return false;
  return asked.every((w) => {
    const st = industryStem(w);
    return words.some((x) => x === w || (st.length >= 4 && x.startsWith(st)));
  });
}
// 4 Dec (seccheck q104): the FIRST product line the AI wrote for a company
// (the prompt asks for the largest first) holds every word of the industry
// asked ("pharmaceuticals, medtech" for "pharma"; "medical devices,
// medicines" for "pharma" does not)
function largestProductIs(products, industry) {
  const first = String(products || '').split(/,|;|\band\b/i)[0];
  return Boolean(first.trim()) && holdsIndustry(first, industry);
}
// The SEC industry most of these companies share (2 or more of them), else null
function mostCommonIndustry(companies) {
  const count = new Map();
  for (const c of companies) if (c && c.sic_description) count.set(c.sic_description, (count.get(c.sic_description) || 0) + 1);
  const top = [...count.entries()].sort((a, b) => b[1] - a[1])[0];
  return top && top[1] >= 2 ? top[0] : null;
}
async function industryGroups(industry) {
  const companies = await loadCompanies();
  const sectors = [...new Set(companies.map((c) => c.sector).filter(Boolean))];
  const sectorHits = sectors.filter((n) => holdsIndustry(n, industry));
  if (sectorHits.length) {
    return { kind: 'sector', groups: [{ label: sectorHits.join(' / '), how: `the SEC sector ${sectorHits.map((n) => `"${n}"`).join(' and ')}`, companies: companies.filter((c) => sectorHits.includes(c.sector)) }] };
  }
  const names = [...new Set(companies.map((c) => c.sic_description).filter(Boolean))];
  const wordHits = names.filter((n) => holdsIndustry(n, industry));
  if (wordHits.length) {
    return { kind: 'sic_word', groups: [{ label: wordHits.join(' / '), how: `the SEC industry ${wordHits.map((n) => `"${n}"`).join(' or ')}`, companies: companies.filter((c) => wordHits.includes(c.sic_description)) }] };
  }
  if (!nameVectors) {
    nameVectors = new Map();
    for (const n of names) nameVectors.set(n, await getStore().embed(n));
  }
  const v = await getStore().embed(industry);
  const scored = names.map((n) => ({ n, score: cosine(v, nameVectors.get(n)) })).sort((a, b) => b.score - a.score);
  const top = scored[0];
  if (!top || top.score < SEC_INDUSTRY_MIN) return { kind: 'none', groups: [], closest: top ? { name: top.n, score: top.score } : null };
  const chosen = scored.filter((x) => x.score >= SEC_INDUSTRY_MIN && x.score >= top.score - SEC_INDUSTRY_MARGIN).slice(0, SEC_INDUSTRY_MAX_NAMES);
  return {
    kind: 'sic_meaning',
    groups: chosen.map((x) => ({ label: x.n, how: `the SEC industry "${x.n}"`, score: x.score, companies: companies.filter((c) => c.sic_description === x.n) })),
  };
}

// ═════════════════════════════════════════════════════════════════════════
// 6. Ranking by one stored number (code only, never the AI)
// ═════════════════════════════════════════════════════════════════════════
function topNOf(n) { return Math.max(1, Math.min(SEC_RANK_MAX, Number(n) || SEC_RANK_DEFAULT)); }

/**
 * @param {object} p { companies, metric, year (optional), top, order 'desc'|'asc' }
 * @returns {{ year, metric, order, rows: [{rank, company, ticker, industry, value, money}], missing: string[], duplicates, total }}
 *   year: the year asked, or the latest year that most of the group have;
 *   a company with no number that year is listed as missing, never shown
 *   with another year's number
 */
async function rankCompanies({ companies, metric = 'Revenue', year, top, order = 'desc' }) {
  const tickers = (companies || []).map((c) => c.ticker);
  const empty = { year: null, metric, order, rows: [], missing: [], duplicates: 0, total: 0 };
  if (!tickers.length) return empty;
  const { rows, duplicates } = await readNumbers({ tickers, metrics: [metric], years: year ? [Number(year)] : null });
  let useYear = year ? Number(year) : null;
  if (!useYear) {
    const count = new Map();
    for (const r of rows) count.set(r.fiscal_year, (count.get(r.fiscal_year) || 0) + 1);
    const most = Math.max(0, ...count.values());
    useYear = Math.max(...[...count.entries()].filter(([, n]) => n === most).map(([y]) => y));
    if (!Number.isFinite(useYear)) useYear = null;
  }
  const inYear = rows.filter((r) => r.fiscal_year === useYear && Number.isFinite(Number(r.metric_value)));
  const byTicker = new Map(companies.map((c) => [c.ticker, c]));
  const sign = order === 'asc' ? 1 : -1;
  const sorted = inYear.sort((a, b) => sign * (Number(a.metric_value) - Number(b.metric_value))).slice(0, topNOf(top));
  const have = new Set(inYear.map((r) => r.ticker));
  return {
    year: useYear,
    metric,
    order,
    rows: sorted.map((r, i) => {
      const c = byTicker.get(r.ticker) || { ticker: r.ticker };
      return { rank: i + 1, company: displayName(c), ticker: r.ticker, industry: c.sic_description || null, value: Number(r.metric_value), money: formatMoney(r.metric_value, metric) };
    }),
    missing: tickers.filter((t) => !have.has(t)),
    duplicates,
    total: inYear.length,
  };
}

module.exports = {
  useSecStore,
  loadCompanies,
  findCompanies,
  tickersTyped,
  metricsOf,
  METRIC_NAMES,
  METRIC_VERBS,
  rankMetricOf,
  rankOrderOf,
  rankSizeOf,
  readNumbers,
  formatMoney,
  readFilings,
  latestFilingYear,
  periodEndOf,
  fiscalLabel,
  yearEndDay,
  earlyJanuaryEnd,
  searchFilingText,
  asTheCompany,
  searchWordsOf,
  sectionsFor,
  sectionName,
  pickIndustryCompanies,
  largestProductIs,
  companyListText,
  readPickReply,
  readPickDetails,
  industryGroups,
  holdsIndustry,
  rankCompanies,
  displayName,
  METRIC_LABEL,
  // for the tests
  fit,
  mostlyNumbers,
  numbersPerWord,
  withoutTableRows,
};
