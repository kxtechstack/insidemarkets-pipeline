/**
 * modules/dynamicRag/secInChat.js
 *
 * Adds SEC 10-K filings to a news search of the DI chat (Layer 2, part 2).
 * Called by runWorkflow.js (withSecSources) after the news and the client's
 * documents, ONLY when .env says DR_SEC_SOURCES=on. Off = never called.
 * Design: project doc claude/secSourceDesign.md. Data: secSources.js.
 *
 * What it adds, for each company of the search that is in our SEC data
 * (at most SEC_MAX_COMPANIES):
 *   - filing TEXT pieces close to the question (module "sec", kind "text")
 *   - the stored NUMBERS asked (revenue, net income, total assets), written
 *     by code exactly as stored (module "sec", kind "number")
 * Which fiscal year (the evidence check keeps a source only when its date
 * is inside the dates of its search, so an SEC item's date is the END of
 * its fiscal year, never the filing date):
 *   - the user asked a period (Step 5 time): the years whose fiscal year
 *     ENDS inside it ("2024" -> EL's year ended June 2024, Delta's year
 *     ended December 2024); none held -> nothing added, noted
 *   - no period: the text of the latest filing; numbers of the latest year,
 *     or of every year held for a trend question
 * Never breaks the chat: any problem or the time limit -> a note only, the
 * news (and documents) answer goes on unchanged.
 */

const {
  SEC_MODULE_NAME, SEC_MAX_TO_AI, SEC_ITEM_CHARS, SEC_TIMEOUT_MS, SEC_MAX_COMPANIES, SEC_PIECES_PER_COMPANY, SEC_RANK_TIMEOUT_MS,
  SEC_DEEP_PIECES_PER_COMPANY, SEC_INDUSTRY_LEADERS, SEC_LEADERS_WAIT_MS, SEC_NOT_PICKED_SHOWN, SEC_JOB_MARGIN_MS, SEC_MIN_TIME_MS,
} = require('./chatConfig');
const sec = require('./secSources');
const { isFrameworkQuestion, isDeepQuestion, FRAMEWORKS } = require('./capabilityRegistry');

const cut = (t, n) => { const s = String(t || '').replace(/\s+/g, ' ').trim(); return s.length > n ? `${s.slice(0, n - 1)}…` : s; };
function cutAtWord(text, n) {
  const s = String(text || '').replace(/\s+/g, ' ').trim();
  if (s.length <= n) return s;
  const at = s.lastIndexOf(' ', n - 1);
  return `${s.slice(0, at > n * 0.6 ? at : n - 1)}…`;
}
const day = (d) => (d ? String(d).slice(0, 10) : null);

// 15608000000 -> "15,608 million USD (15.6 billion USD)": both ways a writer
// may say it, so the number check finds the one the AI used
function moneyText(value, metric) {
  const base = sec.formatMoney(value, metric);
  const b = Math.abs(Number(value)) / 1e9;
  if (b < 1) return base;
  const billions = `${Number(value) < 0 ? '-' : ''}${(Math.round(b * 10) / 10).toLocaleString('en-US')} billion USD`;
  return base.replace(' million USD', ` million USD (${billions})`);
}

// The filing a piece / number comes from, as the screen and the AI see it
const filingTitle = (company, filing, year) => `${sec.displayName(company)} · 10-K ${sec.fiscalLabel(year, filing && filing.period_end)}`;
// the item date: the end of the fiscal year (see the top of the file)
const itemDate = (filing, year) => day((filing && filing.period_end) || `${year}-12-31`);

function textItem(piece, company, filing, asked) {
  return {
    source_id: `sec:${piece.pointId}`,
    module: 'sec',
    signal_id: null,
    article_id: null,
    title: cut(filingTitle(company, filing, piece.year), 200),
    text: cutAtWord(piece.text, SEC_ITEM_CHARS),
    date: itemDate(filing, piece.year),
    url: (filing && filing.url) || null,
    countries: [],
    companies: [asked],
    impact: null,
    group: null,
    score: piece.score == null ? null : Math.round(piece.score * 1000) / 1000,
    sec: {
      kind: 'text', ticker: company.ticker, company: sec.displayName(company), fiscal_year: piece.year,
      period_end: (filing && filing.period_end) || null, filing_date: (filing && filing.filing_date) || null,
      section: piece.section, section_name: sec.sectionName(piece.section), words_held: piece.held,
    },
  };
}
function numberItem(row, company, filing, asked) {
  const label = sec.METRIC_LABEL[row.metric_name] || row.metric_name;
  const when = sec.fiscalLabel(row.fiscal_year, filing && filing.period_end);
  const filed = filing && filing.filing_date ? ` filed ${day(filing.filing_date)}` : '';
  return {
    source_id: `sec:${row.ticker}:${row.fiscal_year}:${row.metric_name}`,
    module: 'sec',
    signal_id: null,
    article_id: null,
    title: cut(filingTitle(company, filing, row.fiscal_year), 200),
    text: `${sec.displayName(company)} ${label}, ${when}: ${moneyText(row.metric_value, row.metric_name)} (SEC 10-K${filed}).`,
    date: itemDate(filing, row.fiscal_year),
    url: (filing && filing.url) || null,
    countries: [],
    companies: [asked],
    impact: null,
    group: null,
    score: 1,
    sec: {
      kind: 'number', ticker: row.ticker, company: sec.displayName(company), fiscal_year: row.fiscal_year,
      period_end: (filing && filing.period_end) || null, filing_date: (filing && filing.filing_date) || null,
      metric: row.metric_name, value: Number(row.metric_value),
    },
  };
}

// The fiscal years held, newest first, with their filing
function yearsHeld(filings, ticker) {
  return [...filings.values()].filter((f) => f.ticker === ticker).sort((a, b) => b.fiscal_year - a.fiscal_year);
}
// The years whose fiscal year ENDS inside the period asked
// 4 Dec (test dashboard, "apple revenue for the last 4 years" gave 3
// years): "last 4 years" counted back from TODAY (Dec 2022 - Dec 2026)
// misses the fiscal year ended Sep 2022, and the 10-K of the year still
// running is not filed yet. A 10-K covers a fiscal year, so "the last N
// years" is the N latest fiscal years we hold. Only when every date of the
// question is such a "last / past N years" phrase (Step 5 relative_period);
// "last 12 months", "last year", "2025", "since 2022" keep their dates.
const SMALL_NUMBERS = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10 };
function lastYearsAsked(time) {
  const ranges = (time && time.ranges) || [];
  if (!ranges.length) return null;
  let n = null;
  for (const r of ranges) {
    const m = r.kind === 'relative_period' && String(r.text || '').toLowerCase().trim()
      .match(/^(?:last|past|previous)\s+(\d{1,2}|one|two|three|four|five|six|seven|eight|nine|ten)\s+(?:fiscal\s+|financial\s+)?years?$/);
    if (!m) return null;
    n = Math.max(n || 0, Number(m[1]) || SMALL_NUMBERS[m[1]]);
  }
  return n;
}
function yearsInPeriod(held, time) {
  const lastN = lastYearsAsked(time);
  if (lastN) return held.slice(0, lastN);
  const from = time && time.from ? day(time.from) : null;
  const to = time && time.to ? day(time.to) : null;
  return held.filter((f) => {
    const end = sec.yearEndDay(f.period_end) || `${f.fiscal_year}-12-31`;
    return !(from && end < from) && !(to && end > to);
  });
}
// doccheck #21 (3 Dec): "How did Apple iOS changes affect Meta's ADVERTISING
// revenue?" got 5 years of Meta's and Apple's whole revenue. Our stored
// numbers are the WHOLE company's: a number word with another word in front
// ("advertising revenue", "beauty sales", "online sales", "China sales",
// "quarterly revenue") asks for a PART of it, which the stored number does
// not answer, so it is not added (noted). The words that may stand in front
// (small grammar words, the company's own name, a year) keep it whole.
const WHOLE_BEFORE = new Set(['the', 'a', 'an', 'its', 'their', 'his', 'her', 'our', 'my', 'your', 's', 'total', 'net', 'annual', 'yearly', 'overall',
  'whole', 'consolidated', 'reported', 'fiscal', 'full', 'year', 'company', 'companies', 'group', 'and', 'or', 'of', 'in', 'for', 'what', 'was', 'is', 'are',
  'were', 'how', 'much', 'many', 'did', 'does', 'do', 'has', 'have', 'had', 'by', 'with', 'highest', 'lowest', 'biggest', 'largest', 'most', 'least',
  'top', 'compare', 'versus', 'vs', 'between', 'about', 'on', 'from', 'to', 'show', 'give', 'me', 'latest', 'last', 'current', 'recent', 'record']);
/** The stored numbers a question asks for (whole company only) and the "part" phrases left out. */
function wholeMetricsOf(question, names) {
  const words = plainWords(question);
  const own = new Set((names || []).flatMap(plainWords));
  const metrics = [];
  const parts = [];
  for (const [m, phrases] of Object.entries(sec.METRIC_NAMES)) {
    let whole = false;
    let part = null;
    for (const ph of phrases) {
      const pw = plainWords(ph);
      for (let i = 0; i + pw.length <= words.length; i++) {
        if (pw.some((w, j) => words[i + j] !== w)) continue;
        const before = words[i - 1];
        if (before === undefined || WHOLE_BEFORE.has(before) || own.has(before) || /^\d{4}$/.test(before)) whole = true;
        else part = part || `${before} ${ph}`;
      }
    }
    if (whole) metrics.push(m);
    else if (part) parts.push(part);
  }
  // 3 Dec (seccheck #39): "how much did Coca-Cola EARN" asks for the net
  // income, but only when no number is named
  if (!metrics.length && !parts.length) {
    for (const [m, verbs] of Object.entries(sec.METRIC_VERBS || {})) if (verbs.some((v) => words.includes(v))) metrics.push(m);
  }
  // 3 Dec (seccheck #42, "What was Apple's revenue in Q3 2024?"): a quarter
  // or half of the year is asked; our numbers are whole fiscal years, so
  // none is added (the annual number is not the answer to a quarter)
  const partOfYear = words.find((w) => PART_OF_YEAR.test(w));
  if (partOfYear && metrics.length) return { metrics: [], parts, partOfYear };
  return { metrics, parts };
}
const PART_OF_YEAR = /^(q[1-4]|h[12]|quarter|quarters|quarterly|monthly|month|months|semiannual|halfyear)$/;

const TREND_GOALS = ['trends', 'forecast'];
const TREND_WORDS = /\b(trend|trends|over time|over the years|history|historical|each year|every year|year by year|year on year|yoy)\b/i;

// One search of one company's filing per question (several jobs of one
// question naming the same company share it)
const perQuestion = new WeakMap();
function once(understood, key, make) {
  if (!understood || typeof understood !== 'object') return make();
  if (!perQuestion.has(understood)) perQuestion.set(understood, new Map());
  const m = perQuestion.get(understood);
  if (!m.has(key)) m.set(key, make());
  return m.get(key);
}

function withTimeLimit(promise, ms) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`took longer than ${Math.round(ms / 1000)} s`)), ms); }),
  ]).finally(() => clearTimeout(timer));
}

/**
 * @param {object} p { inputs (the search job), understood (Step 5), searchWords (the job's search words) }
 * @returns {{ items: object[], notes: string[] }}
 */
async function secItemsFor({ inputs, understood, searchWords, leaders = null }) {
  const u = understood || {};
  const notes = [];
  let askedNames = [...new Set((inputs.companies || []).filter(Boolean))];
  // 4 Dec (Sneha, "pestle analysis for pharma industry" used no 10-K): a
  // framework or risk analysis of an INDUSTRY with no company named reads
  // the 10-K text of the industry's largest companies (industryLeadersFor)
  // (the hook passes leaders only for a search naming no company, in a
  // question with no ticker typed; no stored numbers are added for them)
  if (!askedNames.length && leaders && leaders.length) {
    return readCompanies(leaders.map((c) => ({ company: c, asked: sec.displayName(c), tickers: [c.ticker] })), { u, searchWords, notes, numbers: false });
  }
  // 3 Dec (seccheck #36, "AAPL net income 2024"): a ticker typed in capitals
  // counts when the search names no company (Step 5 did not list it)
  if (!askedNames.length) {
    const typed = String(u.question_typed || u.question_text || '');
    const { isEnglishWord } = require('./preprocessQuery');
    const { standardPlace, PLACES, REGION_MEMBERS } = require('../placeNames');
    const isPlace = (w) => { const p = standardPlace(w); return Boolean(p && (PLACES[p] || REGION_MEMBERS[p])); };
    askedNames = await sec.tickersTyped(typed, { isWord: isEnglishWord, isPlace });
    if (askedNames.length) notes.push(`SEC: ${askedNames.join(', ')} read as a ticker typed in the question`);
  }
  if (!askedNames.length) return { items: [], notes };
  // the other companies of the question help to tell which one a name means ("United" next to Delta)
  const alongside = (u.companies || []).map((x) => (typeof x === 'string' ? x : x && x.name)).filter((n) => n && !askedNames.includes(n));
  const found = await sec.findCompanies(askedNames, { alongside });
  for (const a of found.ambiguous) notes.push(`SEC: "${a.asked}" fits more than one SEC company (${a.candidates.slice(0, 3).join(', ')}), so no SEC data was used for it`);
  if (!found.found.length) return { items: [], notes };
  const companies = found.found.slice(0, SEC_MAX_COMPANIES);
  if (found.found.length > companies.length) notes.push(`SEC: only the first ${SEC_MAX_COMPANIES} companies were read (${found.found.length} named)`);

  return readCompanies(companies, { u, searchWords, notes, numbers: true });
}

// The SEC items of the companies found: their stored numbers asked (only
// for companies the question names: numbers = true) and their filing text.
// 4 Dec: the companies are read side by side (an industry framework reads 3).
async function readCompanies(companies, { u, searchWords, notes, numbers }) {
  const question = String(u.question_text || u.question_typed || '').trim();
  // the whole-company numbers asked (a part, "advertising revenue", is not one)
  // (seccheck #19, 3 Dec: the name words of EVERY company of the question,
  // so "Procter & Gamble revenue" is whole in the search for Estée Lauder too)
  const allNames = [...companies.flatMap((f) => [f.asked, f.company.company_name, ...f.tickers]),
    ...(u.companies || []).flatMap((x) => (typeof x === 'string' ? [x] : [x && x.name, x && x.matched && x.matched.name]))].filter(Boolean);
  const asked = wholeMetricsOf(question, allNames);
  const metrics = !numbers ? [] : question ? asked.metrics : sec.metricsOf(u.metrics || []);
  if (numbers && asked.parts.length) notes.push(`SEC: "${asked.parts.join('", "')}" is a part of the company's number; the 10-K numbers we hold are whole-company totals, so they were not added`);
  if (numbers && asked.partOfYear) notes.push(`SEC: a part of the year is asked ("${asked.partOfYear}"); the 10-K numbers we hold are for whole fiscal years, so they were not added`);
  const goals = [u.primary_goal, ...(u.secondary_goals || [])];
  const trend = goals.some((g) => TREND_GOALS.includes(g)) || TREND_WORDS.test(question);
  const timeAsked = u.time && (u.time.from || u.time.to) ? u.time : null;
  const filings = await sec.readFilings({ companies: companies.map((f) => f.company) });

  const deep = isDeepQuestion(u);
  const perCompany = deep ? SEC_DEEP_PIECES_PER_COMPANY : SEC_PIECES_PER_COMPANY;
  const one = async (f) => {
    const items = [];
    const notes = [];
    const c = f.company;
    const name = sec.displayName(c);
    const held = yearsHeld(filings, c.ticker);
    if (!held.length) { notes.push(`SEC: no 10-K of ${name} is in our data`); return { items, notes }; }
    const inPeriod = timeAsked ? yearsInPeriod(held, timeAsked) : null;
    if (timeAsked && !inPeriod.length) {
      notes.push(`SEC: no 10-K of ${name} for the period asked (the latest in our data is the ${sec.fiscalLabel(held[0].fiscal_year, held[0].period_end)})`);
      return { items, notes };
    }
    const textFiling = timeAsked ? inPeriod[0] : held[0];
    // two different numbers asked ("revenue vs net income"): every year held
    // too, so they can be set against each other (a scatter chart)
    const numberFilings = timeAsked ? inPeriod : (trend || metrics.length >= 2 ? held : [held[0]]);

    // the stored numbers asked
    if (metrics.length) {
      const years = numberFilings.map((x) => x.fiscal_year);
      const { rows, duplicates } = await once(u, `n:${f.tickers.join('+')}:${metrics.join('+')}:${years.join('+')}`,
        () => sec.readNumbers({ tickers: f.tickers, metrics, years }));
      const byYear = new Map(held.map((x) => [x.fiscal_year, x]));
      rows.sort((a, b) => b.fiscal_year - a.fiscal_year || metrics.indexOf(a.metric_name) - metrics.indexOf(b.metric_name))
        .forEach((r) => items.push(numberItem(r, c, byYear.get(r.fiscal_year), f.asked)));
      const missing = metrics.filter((m) => !rows.some((r) => r.metric_name === m));
      if (missing.length) notes.push(`SEC: ${name} has no stored ${missing.map((m) => sec.METRIC_LABEL[m]).join(' / ')} for the year asked`);
      if (duplicates) notes.push(`SEC: ${duplicates} number(s) of ${name} were stored twice, the latest filing was used`);
    }

    // the filing text close to the question
    // 3 Dec (seccheck #22 / #23): a SWOT / PESTLE / Five Forces question
    // (by Step 5 goal or by its name in the question) reads the business,
    // risks and MD&A sections, searched by the words of each heading search
    const framework = isFrameworkQuestion(u);
    const r = await once(u, `t:${c.ticker}:${textFiling.fiscal_year}:${searchWords || ''}`, () => sec.searchFilingText({
      text: framework ? (searchWords || question) : (question || searchWords), wordsText: searchWords || question, names: [f.asked, c.company_name],
      ticker: c.ticker, year: textFiling.fiscal_year, goal: framework ? 'framework' : u.primary_goal,
    }));
    r.pieces.slice(0, perCompany).forEach((p) => items.push(textItem(p, c, textFiling, f.asked)));
    const k = r.counts;
    const left = [k.tables && `${k.tables} money tables`, k.missingText && `${k.missingText} with no text`, k.tooFar && `${k.tooFar} not close enough`].filter(Boolean);
    notes.push(`SEC: ${Math.min(r.pieces.length, perCompany)} text pieces of the 10-K of ${name} (${sec.fiscalLabel(textFiling.fiscal_year, textFiling.period_end)})${left.length ? `, left out: ${left.join(', ')}` : ''}`);
    return { items, notes };
  };
  const done = await Promise.all(companies.map(one));
  return { items: done.flatMap((d) => d.items), notes: [...notes, ...done.flatMap((d) => d.notes)] };
}

// 4 Dec (dbcheck #30, "What did L'Oréal do with NVIDIA?": the NVIDIA search
// "took longer than 20 s", so its news were lost too): the SEC read is the
// last part of a search job, so it gets at most the time left in the job
// (ctx.job.deadline, set by the runner) minus SEC_JOB_MARGIN_MS. No
// deadline (a direct call) = the full time, as before.
const NO_SEC_TIME = 'SEC: no time was left in this search to read the 10-K filings, so the answer uses the other sources only';
function secTimeFor(ctx, wanted, now = Date.now()) {
  const deadline = ctx && ctx.job && ctx.job.deadline;
  if (!deadline) return wanted;
  return Math.min(wanted, deadline - now - SEC_JOB_MARGIN_MS);
}

/**
 * The hook: the news (and documents) result + SEC items. Never throws.
 */
async function addSecSources(out, inputs, ctx, searchWords, { industryOnly = false } = {}) {
  try {
    // 4 Dec: a search of an industry framework / risk analysis (no company
    // named) waits for the industry's largest companies (picked once per
    // question, next to the jobs); none picked = the search as before
    let leaders = null;
    const leadNotes = [];
    // 4 Dec (dbcheck #30): only the time left in this search job
    const noTime = { ...out, note: [out.note, NO_SEC_TIME].filter(Boolean).join('; ') };
    if (industryOnly) {
      if (!ctx.secIndustry) return out;
      const wait = secTimeFor(ctx, SEC_LEADERS_WAIT_MS);
      if (wait < SEC_MIN_TIME_MS) return noTime;
      const got = await withTimeLimit(ctx.secIndustry, wait).catch(() => ({ companies: [], notes: ['SEC: the largest companies of the industry were not picked in time, so no 10-K text was added to this search'] }));
      if (!got) return out;
      leadNotes.push(...(got.notes || []));
      if (!(got.companies || []).length) return leadNotes.length ? { ...out, note: [out.note, ...leadNotes].filter(Boolean).join('; ') } : out;
      leaders = got.companies;
    }
    const wait = secTimeFor(ctx, SEC_TIMEOUT_MS);
    if (wait < SEC_MIN_TIME_MS) return leadNotes.length ? { ...noTime, note: [noTime.note, ...leadNotes].join('; ') } : noTime;
    const found = await withTimeLimit(secItemsFor({ inputs, understood: ctx.understood, searchWords, leaders }), wait);
    const items = found.items;
    const notes = [...leadNotes, ...found.notes];
    if (!items.length && !notes.length) return out;
    return {
      ...out,
      items: [...out.items, ...items],
      sec: items.length,
      note: [out.note, ...notes].filter(Boolean).join('; '),
    };
  } catch (e) {
    return { ...out, note: [out.note, `the SEC filings could not be read (${String(e.message).slice(0, 100)}); the answer uses the other sources only`].filter(Boolean).join('; ') };
  }
}

// ═════════════════════════════════════════════════════════════════════════
// Rankings: "top 10 airline companies", "most profitable banks" (step 3)
// ═════════════════════════════════════════════════════════════════════════
// A question is a company ranking only when it holds a ranking word AND the
// words after it name companies: a general word for companies ("airline
// companies", "beauty brands") or a word our SEC company / industry names
// use ("airlines" as in United Airlines, "banks" as in Bank of America).
// "top risks", "top 5 beauty trends", "biggest launches" stay news
// questions (no SEC ranking, nothing changes for them).
const RANK_WORD = /\b(top|largest|biggest|leading|highest|lowest|smallest|richest|most profitable|least profitable|most valuable|rank(?:ed|ing|s)?)\b/i;
// where the group named after the ranking word ends ("airline companies BY revenue")
// (3 Dec: and the verbs after a group: "what share of revenue do the top 5
// cosmetic companies HAVE" is about "cosmetic companies")
const GROUP_END = /\b(by|in|for|on|with|of|according|based|from|during|as|per|this|last|over|that|which|who|whose|where|when|than|to|at|across|have|has|had|are|is|was|were|do|does|did|make|makes|made|earn|earns|earned|hold|holds|get|gets|got|generate|generates|generated)\b|[?.,;:!()]/i;
// "Which <group> are / have the most ..." (the group comes before the ranking word)
const WHICH_GROUP = /^\s*(?:which|what)\s+(.+?)\s+(?:is|are|was|were|has|have|had|make|makes|made|earn|earns|earned|generate|generates|generated|get|gets|got|hold|holds)\s+(?:the\s+)?(most|least|highest|lowest|biggest|largest|smallest|richest)\b/i;
const WHICH_FILLER = new Set(['of', 'one', 'among', 'out']);
// general words for companies: the group is the word(s) before it
const COMPANY_WORDS = new Set(['companies', 'company', 'firms', 'firm', 'brands', 'brand', 'players', 'player', 'businesses', 'business', 'corporations', 'corporation', 'stocks', 'groups', 'makers', 'manufacturers', 'producers']);
// the whole market (no industry) is ranked only for these words
const ALL_MARKET_WORDS = new Set(['companies', 'company', 'corporations', 'corporation', 'stocks', 'firms', 'firm', 'businesses', 'business']);
const COMPETITOR_WORDS = new Set(['competitors', 'competitor', 'rivals', 'rival', 'peers', 'peer']);
// words in the group that say how it is ranked or where, not what it is
const NOT_GROUP = new Set(['the', 'a', 'an', 'our', 'my', 'us', 'u', 's', 'usa', 'american', 'listed', 'public', 'publicly', 'traded', 'global', 'world', 'worlds',
  'revenue', 'revenues', 'sales', 'profit', 'profits', 'profitable', 'earnings', 'income', 'net', 'assets', 'total', 'turnover', 'size', 'value', 'valuable']);
// places a US-listed company ranking still fits
const US_PLACES = /^(united states|usa|us|u s|america|north america|americas|global|worldwide|world)$/i;
// 31 Dec (Govind, Asian Paints: "Top 10 pharma companies" gave US companies,
// "it doesn't make sense"): our SEC data holds US-listed companies only, so a
// question that names NO company (a ranking, or the PESTLE / Five Forces /
// risks of an industry) uses it only for
//   - a client in the US, or a client whose country we do not know (as before)
//   - a question that itself names the US or the SEC filings ("top 10 US pharma companies")
// Everyone else is answered from the client's own data. A company NAMED in the
// question ("Sherwin-Williams revenue") is read as before for every client.
const SEC_COUNTRY = 'United States';
// Does the question itself name the US? Read from what the user typed: Step 5
// can lose "US" (it reads like the word "us"). Not counted: "give us the top
// 10" (the word "us"), "outside the US" / "non-US", "Latin American".
// (grammar words only: the words after which "us" is the country, or is "we")
const COUNTRY_BEFORE_US = /(\b(?:the|in|top|largest|biggest|leading|smallest|highest|lowest|richest|profitable|valuable) |\d )us\b/gi;
const NOT_WE_BEFORE_US = /(?<!\b(?:give|show|tell|send|get|find|list|help|let|rank|compare|for|to|with|of|from|about|than|by|and|against) )\bus\b/gi;
const LEFT_OUT = '\\bnon[- ]?|\\b(?:outside|except|excluding|without|beyond|besides|not|other than|apart from|rather than) (?:(?:of|for|from|in) )?(?:the )?';
const NAMES_US = new RegExp(`(?<!${LEFT_OUT})\\b(?:united states|usa|u\\.s|(?<!\\b(?:latin|south|central)[ -])americ(?:a|ans?))\\b`, 'i');
const NAMES_SEC = /\bSEC\b|\b10-[Kk]\b|\bsec (?:filings?|data|reports?)\b/;
function namesUs(question, places = []) {
  let t = String(question || '').replace(/\s+/g, ' ');
  if (!/[a-z]/.test(t)) t = t.toLowerCase();   // all typed in capitals: "US" may be "us"
  t = t.replace(/\bUS\b/g, 'united states').replace(COUNTRY_BEFORE_US, '$1united states').replace(/\bus(?=[- ](?:based|listed)\b)/gi, 'united states');
  if (places.some((p) => /^united states$/i.test(String((p && p.name) || p)))) t = t.replace(NOT_WE_BEFORE_US, 'united states');
  return NAMES_US.test(t);
}
function secFitsClient(understood) {
  const u = understood || {};
  const country = u.client && u.client.country;
  if (!country || country === SEC_COUNTRY) return true;
  return [u.question_typed, u.question_text].some((q) => q && (namesUs(q, u.places || []) || NAMES_SEC.test(q)));
}
const nounBase = (w) => (w.length > 4 && w.endsWith('ies') ? `${w.slice(0, -3)}y` : w.length > 4 && /(ses|xes|ches|shes)$/.test(w) ? w.slice(0, -2) : w.length > 3 && w.endsWith('s') && !w.endsWith('ss') ? w.slice(0, -1) : w);
const plainWords = (t) => String(t || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9&]+/g, ' ').trim().split(' ').filter(Boolean);

/**
 * Does the question ask for a ranking of companies? (code only, no AI)
 * @returns null, or { kind: 'industry'|'all'|'competitors', industry, metric, order, top, year, words }
 */
// anyPlace (31 Dec, the ranking from uploaded reports, reportNumbers.js): a place
// outside the US is fine there, it checks the place itself
async function rankingAsked(understood, { anyPlace = false } = {}) {
  const u = understood || {};
  const q = String(u.question_text || u.question_typed || '').trim();
  const m = q.match(RANK_WORD);
  if (!m && !WHICH_GROUP.test(q)) return null;
  // a place outside the US: our SEC data holds US-listed companies only
  const places = (u.places || []).map((p) => (typeof p === 'string' ? p : p && p.name)).filter(Boolean);
  if (!anyPlace && places.length && !places.some((p) => US_PLACES.test(String(p).trim()))) return null;
  let after = m ? q.slice(m.index + m[0].length) : '';
  const end = after.search(GROUP_END);
  if (end >= 0) after = after.slice(0, end);
  let words = plainWords(after).filter((w) => !/^\d+$/.test(w) && !NOT_GROUP.has(w));
  // 3 Dec (seccheck #58 / #60 / #63): the group BEFORE the ranking word:
  // "Which retailers are the most profitable?", "Which car makers have the
  // most revenue?", "Which of our competitors is the most profitable?".
  // Only when a stored number is named or the word is about size
  // ("Which brands have the most launches?" stays a news question).
  if (!words.length) {
    const w = q.match(WHICH_GROUP);
    if (!w || !(sec.metricsOf(q).length || /\b(biggest|largest|smallest)\b/i.test(w[2]))) return null;
    words = plainWords(w[1]).filter((x) => !/^\d+$/.test(x) && !NOT_GROUP.has(x) && !WHICH_FILLER.has(x));
  }
  if (!words.length) return null;
  const head = words[words.length - 1];
  const rest = words.slice(0, -1);
  const base = {
    metric: sec.rankMetricOf([q, ...(u.metrics || [])]), order: sec.rankOrderOf(q), top: sec.rankSizeOf(q),
    // a number typed ("top 10", "5 largest"): the default size is never "asked"
    topTyped: sec.rankSizeOf(q) !== sec.rankSizeOf('top companies') || /\b(?!(?:19|20)\d\d\b)\d{1,3}\b/.test(q),
    year: u.time && u.time.to && u.time.from && String(u.time.from).slice(0, 4) === String(u.time.to).slice(0, 4) ? Number(String(u.time.to).slice(0, 4)) : null,
  };
  if (COMPETITOR_WORDS.has(head)) return { ...base, kind: 'competitors', industry: null, words: words.join(' ') };
  if (COMPANY_WORDS.has(head)) {
    const typed = rest.join(' ');
    // Step 5 may add the client's own industry to any question ("top 10
    // companies by revenue" became Cosmetics, seccheck #14): an industry of
    // Step 5 counts only when its words are in what the user typed
    const typedWords = new Set(plainWords(q).map(nounBase));
    const fromStep5 = [...(u.industries || []), ...(u.products || [])].map(String)
      .find((x) => plainWords(x).length && plainWords(x).every((w) => typedWords.has(nounBase(w))));
    const industry = typed || fromStep5 || null;
    if (industry) return { ...base, kind: 'industry', industry, words: words.join(' ') };
    if (ALL_MARKET_WORDS.has(head)) return { ...base, kind: 'all', industry: null, words: words.join(' ') };
    const own = u.client && u.client.industry;
    return own ? { ...base, kind: 'industry', industry: String(own), words: words.join(' '), fromClient: true } : null;
  }
  // "airlines", "banks": the word must be one our SEC company / industry names use
  const companies = await sec.loadCompanies();
  const names = new Set(companies.flatMap((c) => plainWords(`${c.company_name} ${c.sic_description || ''} ${c.sector || ''}`)).map(nounBase));
  // 3 Dec (seccheck #58): "retailers" is the people of "retail" (SEC: "Retail-Variety Stores")
  const doer = nounBase(head).replace(/er$/, '');
  if (!names.has(nounBase(head)) && !(doer.length >= 4 && doer !== nounBase(head) && names.has(doer))) return null;
  // bare: no "companies" word, so only the AI may say it is a kind of company
  return { ...base, kind: 'industry', industry: words.join(' '), words: words.join(' '), bare: true };
}

// picks that do not belong to the group (code check of the AI pick): a
// sector no other pick has AND no word of the industry in the company's
// name, SEC industry or sector. Groups under 3 are not checked.
// 4 Dec (seccheck #81): what the AI wrote that the company mainly sells
// counts too ("beauty products and cosmetics" keeps Ulta Beauty among
// cosmetics makers, although its sector is another one)
function oddPicks(companies, industry, products = new Map()) {
  if (companies.length < 3) return [];
  const want = plainWords(industry).filter((w) => w.length >= 3).map(nounBase);
  const holds = (c) => plainWords(`${c.company_name} ${c.sic_description || ''} ${c.sector || ''} ${products.get(c.ticker) || ''}`).map(nounBase).some((w) => want.includes(w));
  const sectorCount = new Map();
  for (const c of companies) sectorCount.set(c.sector || '', (sectorCount.get(c.sector || '') || 0) + 1);
  return companies.filter((c) => (sectorCount.get(c.sector || '') || 0) === 1 && !holds(c));
}

/**
 * 4 Dec (seccheck q104: Johnson & Johnson missing from "top pharma
 * companies"): a run note naming the largest companies of the SEC industry
 * most picks share that the AI did NOT pick, each with what the AI wrote
 * about it ("not checked by the AI" when it wrote nothing). A note only:
 * the ranking is never changed by it; null when there is nothing to say.
 */
async function notPickedNote({ picked, checked = new Map(), industry, how }) {
  const count = new Map();
  for (const c of picked) if (c.sic_description) count.set(c.sic_description, (count.get(c.sic_description) || 0) + 1);
  const top = [...count.entries()].sort((a, b) => b[1] - a[1])[0];
  if (!top) return null;
  const have = new Set(picked.map((c) => c.ticker));
  const others = (await sec.loadCompanies()).filter((c) => c.sic_description === top[0] && !have.has(c.ticker));
  if (!others.length) return null;
  const r = await sec.rankCompanies({ companies: others, metric: 'Revenue', top: SEC_NOT_PICKED_SHOWN });
  if (!r.rows.length) return null;
  const said = (t) => {
    const d = checked.get(t);
    if (!d) return 'not checked by the AI';
    const main = d.main === true ? 'mainly' : d.main === false ? 'NOT mainly' : 'unsure if mainly';
    return `the AI: ${main} ${industry}${d.products ? `, sells ${d.products}` : ''}`;
  };
  return `SEC ranking (pick ${how}): the largest companies of the SEC industry "${top[0]}" the AI did not pick: ${r.rows.map((x) => `${x.ticker} ${x.money} (${said(x.ticker)})`).join('; ')}`;
}

const METRIC_TITLE = { Revenue: 'revenue', NetIncome: 'net income', TotalAssets: 'total assets' };
const METRIC_COLUMN = { Revenue: 'Revenue', NetIncome: 'Net income', TotalAssets: 'Total assets' };

/**
 * The ranking for a question (or null when it asks for none).
 * askAI: the chat's AI door for the industry pick (counted in its AI calls).
 * @returns {{ ranking: object|null, items: object[], notes: string[] }}
 *   ranking: { title, metric, order, year, columns, rows: [{ rank, company, ticker, industry, money, fiscal, source_id }], notes }
 */
async function rankingFor({ understood, askAI }) {
  const spec = await rankingAsked(understood);
  if (!spec) return { ranking: null, items: [], notes: [] };
  if (!secFitsClient(understood)) return { ranking: null, items: [], notes: [`SEC ranking: not made, the client is in ${understood.client.country} and the question does not name the US`] };
  const notes = [];
  const runNotes = [];
  let companies = [];
  let groupLabel = '';
  if (spec.kind === 'all') {
    companies = await sec.loadCompanies();
    groupLabel = 'US-listed companies';
    notes.push(`All ${companies.length} US-listed companies in our SEC data are ranked.`);
  } else if (spec.kind === 'competitors') {
    const names = ((understood && understood.client && understood.client.competitors) || []).map((x) => (typeof x === 'string' ? x : x && (x.name || x.company_name))).filter(Boolean);
    const found = await sec.findCompanies(names);
    companies = found.found.map((f) => f.company);
    groupLabel = 'of your competitors';
    if (found.found.length) notes.push(`Your competitors in our SEC data: ${found.found.map((f) => sec.displayName(f.company)).join(', ')}.`);
    if (found.notFound.length) notes.push(`Not in our SEC data (not US-listed or not covered): ${found.notFound.join(', ')}.`);
    if (found.ambiguous.length) notes.push(`More than one SEC company fits ${found.ambiguous.map((a) => a.asked).join(', ')}, so ${found.ambiguous.length === 1 ? 'it is' : 'they are'} left out.`);
  } else {
    const pick = await sec.pickIndustryCompanies({ industry: spec.industry, askAI });
    // "top news", "top services": only the AI can tell a kind of company from
    // another word; without its answer such a question gets no ranking
    if (spec.bare && pick.how === 'sec_code') {
      return { ranking: null, items: [], notes: [`SEC ranking: not made for "${spec.industry}" (${pick.note.split(',')[0]})`] };
    }
    companies = pick.companies;
    // seccheck #12: "most profitable banks" -> the AI also picked AT&T. Code
    // checks each pick against the others: a company whose sector no other
    // pick has, and whose name, SEC industry and sector hold no word of the
    // industry asked, does not belong to the group (left out, noted)
    const odd = oddPicks(companies, spec.industry, pick.products || new Map());
    if ((pick.notMain || []).length) runNotes.push(`SEC ranking: the AI marked ${pick.notMain.join(', ')} as not mainly ${spec.industry}, left out`);
    if ((pick.keptByProducts || []).length) runNotes.push(`SEC ranking: the AI marked ${pick.keptByProducts.join(', ')} as not mainly ${spec.industry} but wrote that its largest product line is ${spec.industry}, so kept`);
    if (odd.length) {
      companies = companies.filter((c) => !odd.includes(c));
      notes.push(`Left out as not ${spec.industry} (its SEC industry and sector do not fit the other companies): ${odd.map((c) => `${sec.displayName(c)} (${c.sic_description || c.sector || 'no industry'})`).join(', ')}.`);
    }
    groupLabel = spec.industry;
    if (pick.how === 'ai' || pick.how === 'ai_cached') notes.push(`Companies whose main business is ${spec.industry}, picked from the US-listed companies in our SEC data; each row shows SEC's own industry for the company.`);
    if (pick.how === 'sec_code') notes.push(`The company pick by AI was not used: ${pick.note}.`);
    if (spec.fromClient) notes.push(`The question named no industry, so your own industry (${spec.industry}) is used.`);
    if (pick.notInData && pick.notInData.length) runNotes.push(`SEC ranking: the AI also named ${pick.notInData.length} ticker(s) not in our data (${pick.notInData.slice(0, 5).join(', ')}), left out`);
    if (!companies.length) {
      return { ranking: null, items: [], notes: [`SEC ranking: no US-listed company in our SEC data is a ${spec.industry} company (${pick.how}${pick.note ? `: ${pick.note}` : ''})`] };
    }
    if (pick.how === 'ai' || pick.how === 'ai_cached') {
      try {
        const missed = await notPickedNote({ picked: companies, checked: pick.checked, industry: spec.industry, how: pick.how });
        if (missed) runNotes.push(missed);
      } catch (e) { runNotes.push(`SEC ranking: the companies not picked could not be listed (${e.message})`); }
    }
  }
  if (!companies.length) return { ranking: null, items: [], notes: [`SEC ranking: none of the companies asked are in our SEC data`, ...notes] };

  const r = await sec.rankCompanies({ companies, metric: spec.metric, year: spec.year, top: spec.top, order: spec.order });
  if (!r.rows.length) {
    return { ranking: null, items: [], notes: [`SEC ranking: no ${METRIC_TITLE[spec.metric]} stored${spec.year ? ` for fiscal ${spec.year}` : ''} for the ${companies.length} companies of the group`] };
  }
  const ranked = companies.filter((c) => r.rows.some((x) => x.ticker === c.ticker));
  const filings = await sec.readFilings({ companies: ranked, years: [r.year] });
  const items = [];
  const rows = r.rows.map((row) => {
    const c = ranked.find((x) => x.ticker === row.ticker);
    const filing = filings.get(`${row.ticker}:${r.year}`);
    const it = numberItem({ ticker: row.ticker, fiscal_year: r.year, metric_name: spec.metric, metric_value: row.value }, c, filing, sec.displayName(c));
    it.sec.rank = row.rank;
    items.push(it);
    return {
      rank: row.rank, company: row.company, ticker: row.ticker, industry: row.industry || '-', money: moneyText(row.value, spec.metric),
      fiscal: sec.fiscalLabel(r.year, filing && filing.period_end), source_id: it.source_id,
    };
  });
  if (spec.metric === 'Revenue') notes.push('Revenue is each company\'s whole revenue as filed in its 10-K, not only the part from this industry.');
  if (spec.metric === 'NetIncome') notes.push('Net income is as filed in the 10-K; a loss shows as a minus.');
  notes.push('Fiscal years end in different months: each row shows its own fiscal year.');
  if (r.missing.length) notes.push(`${r.missing.length} compan${r.missing.length === 1 ? 'y' : 'ies'} of the group ha${r.missing.length === 1 ? 's' : 've'} no ${METRIC_TITLE[spec.metric]} for fiscal ${r.year} and ${r.missing.length === 1 ? 'is' : 'are'} not ranked.`);
  // 29 Dec (Sneha's test: the pharma answer named beauty companies): no example names, for every industry
  notes.push('Only US-listed companies are in our SEC data, so large companies listed only outside the US are not in this list.');
  // the group as the user said it: "airline companies", "banks", "airlines"
  const groupWord = spec.kind === 'all' ? groupLabel : spec.kind === 'competitors' ? 'competitors' : spec.bare ? groupLabel : `${groupLabel} companies`;
  // seccheck #13 / #15: "10 were asked" only when the user typed a number
  // (no number = 10 by default, never said as asked)
  if (rows.length < spec.top && !r.missing.length && spec.kind !== 'all' && spec.topTyped) notes.unshift(`${spec.top} were asked; only ${rows.length} ${rows.length === 1 ? 'is' : 'are'} in our SEC data.`);
  const title = rows.length === 1
    ? `The only one of ${spec.kind === 'competitors' ? 'your competitors' : groupWord} in our SEC data: ${METRIC_TITLE[spec.metric]} (SEC 10-K, fiscal year ${r.year})`
    : `${spec.order === 'asc' ? 'Smallest' : 'Top'} ${rows.length} ${groupWord} by ${METRIC_TITLE[spec.metric]} (SEC 10-K, fiscal year ${r.year})`;
  const ranking = {
    title, group_label: groupWord,
    metric: spec.metric, order: spec.order, year: r.year, group: spec.kind, industry: spec.industry,
    columns: ['Company', 'SEC industry', METRIC_COLUMN[spec.metric], 'Fiscal year'],
    rows, notes, total: r.total, missing: r.missing.length,
  };
  return { ranking, items, notes: [`SEC ranking: ${rows.length} of ${companies.length} companies ranked by ${METRIC_TITLE[spec.metric]}, fiscal ${r.year}`, ...runNotes] };
}

/** The ranking with its own time limit; never throws. */
// 4 Dec (Sneha): the industry a framework / risk analysis is about, when it
// names no company ("pestle analysis for pharma industry" -> "pharma"): the
// words just before "industry" / "sector" / "market", back to a small
// grammar word or a framework word; else a Step 5 industry the user typed
const INDUSTRY_WORD = /\b(industry|industries|sector|sectors|market|markets)\b/i;
const BEFORE_INDUSTRY_STOP = new Set(['for', 'of', 'the', 'a', 'an', 'in', 'on', 'about', 'to', 'and', 'our', 'my', 'whole', 'entire', 'analysis', 'analyse', 'analyze', 'risk', 'risks', 'do', 'give', 'me', 'make', 'write', 'show',
  ...FRAMEWORKS.flatMap((f) => [...f.words, ...plainWords(f.name)])]);
function industryAsked(understood) {
  const u = understood || {};
  const q = String(u.question_text || u.question_typed || '');
  const m = q.match(INDUSTRY_WORD);
  if (m) {
    const before = plainWords(q.slice(0, m.index));
    const words = [];
    for (let k = before.length - 1; k >= 0 && !BEFORE_INDUSTRY_STOP.has(before[k]) && words.length < 3; k--) words.unshift(before[k]);
    if (words.length) return words.join(' ');
  }
  const typedWords = new Set(plainWords(q).map(nounBase));
  return [...(u.industries || []), ...(u.products || [])].map(String)
    .find((x) => plainWords(x).length && plainWords(x).every((w) => typedWords.has(nounBase(w)))) || null;
}
/**
 * The largest companies (by stored revenue) of the industry a framework or
 * risk analysis asks about, when it names no company: picked like a ranking
 * ("top pharma companies": the AI pick, same 1-hour memory, code checks),
 * then the SEC_INDUSTRY_LEADERS largest. Only an AI pick is used (SEC codes
 * picked Ecolab for cosmetics). null = not such a question.
 * @returns {Promise<null|{ companies, industry, notes }>}
 */
async function industryLeadersFor({ understood, askAI }) {
  const u = understood || {};
  if (!isDeepQuestion(u) || (u.companies || []).length || u.all_competitors) return null;
  if (!secFitsClient(u)) return null;
  const places = (u.places || []).map((p) => (typeof p === 'string' ? p : p && p.name)).filter(Boolean);
  if (places.length && !places.some((p) => US_PLACES.test(String(p).trim()))) return null;
  const industry = industryAsked(u);
  if (!industry) return null;
  const pick = await sec.pickIndustryCompanies({ industry, askAI });
  if (pick.how !== 'ai' && pick.how !== 'ai_cached') {
    return { companies: [], industry, notes: [`SEC: the ${industry} companies could not be picked (${pick.note || pick.how}), so no 10-K text was added`] };
  }
  const odd = oddPicks(pick.companies, industry, pick.products || new Map());
  const companies = pick.companies.filter((c) => !odd.includes(c));
  if (!companies.length) return { companies: [], industry, notes: [`SEC: no US-listed ${industry} company in our SEC data, so no 10-K text was added`] };
  const r = await sec.rankCompanies({ companies, metric: 'Revenue', top: SEC_INDUSTRY_LEADERS });
  const byTicker = new Map(companies.map((c) => [c.ticker, c]));
  const leaders = r.rows.map((x) => byTicker.get(x.ticker)).filter(Boolean);
  if (!leaders.length) return { companies: [], industry, notes: [`SEC: no stored revenue for the ${industry} companies, so no 10-K text was added`] };
  return { companies: leaders, industry, notes: [`SEC: the 10-K text of the ${leaders.length} largest ${industry} companies in our SEC data by revenue (${leaders.map((c) => sec.displayName(c)).join(', ')}) was read for this industry`] };
}
async function industryLeadersForQuestion({ understood, askAI }) {
  try {
    return await withTimeLimit(industryLeadersFor({ understood, askAI }), SEC_RANK_TIMEOUT_MS);
  } catch (e) {
    return { companies: [], notes: [`SEC: the largest companies of the industry could not be picked (${String(e.message).slice(0, 120)})`] };
  }
}

async function rankingForQuestion({ understood, askAI }) {
  try {
    return await withTimeLimit(rankingFor({ understood, askAI }), SEC_RANK_TIMEOUT_MS);
  } catch (e) {
    return { ranking: null, items: [], notes: [`the SEC ranking could not be made (${String(e.message).slice(0, 120)}); the answer uses the other sources only`] };
  }
}

module.exports = {
  addSecSources, secItemsFor, textItem, numberItem, moneyText, yearsInPeriod, rankingAsked, rankingFor, rankingForQuestion, oddPicks, wholeMetricsOf, lastYearsAsked,
  secFitsClient, industryAsked, industryLeadersFor, industryLeadersForQuestion, secTimeFor, notPickedNote,
  SEC_MODULE_NAME, SEC_MAX_TO_AI,
};
