// fetcher.js
const Exa = require('exa-js').default;
const exa = new Exa(process.env.EXA_API_KEY);

const daysAgoISO = (days) => new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();

// ---------- Ambiguous slash-date disambiguation ----------
// JS Date() assumes MM/DD/YYYY (US). Many of our sources (Malaysia, UK,
// India, EU, etc.) use DD/MM/YYYY. When both day and month are <=12,
// the format is genuinely ambiguous -- if reading it as MM/DD produces
// a future date but DD/MM would not, assume DD/MM was intended.
// FIXED: "25/10/2026" (day first) and "10/25/2026" (month first) were turned into
// strings JavaScript cannot read, so the date was lost and the article got no date.
// Now a slash date is turned into a clear ISO date ("2026-10-25"):
//   first part > 12  -> day/month      second part > 12 -> month/day
//   both <= 12       -> month/day, unless that is in the future and day/month is not
const disambiguateSlashDate = (rawDate) => {
  const match = /^(\d{1,2})\/(\d{1,2})\/(\d{4})(?:[ T](\d{1,2}):(\d{2}))?/.exec(String(rawDate).trim());
  if (!match) return rawDate;
  const [, first, second, year, hh, mm] = match;
  const f = parseInt(first, 10);
  const s = parseInt(second, 10);
  const iso = (month, day) => {
    const d = `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
    return hh ? `${d}T${String(hh).padStart(2, '0')}:${mm}:00Z` : d;
  };
  if (f > 12 && s <= 12) return iso(s, f);            // day/month
  if (s > 12 && f <= 12) return iso(f, s);            // month/day
  if (f <= 12 && s <= 12) {
    const asMonthDay = new Date(iso(f, s)).getTime();
    const asDayMonth = new Date(iso(s, f)).getTime();
    if (asMonthDay > Date.now() && asDayMonth <= Date.now()) return iso(s, f);
    return iso(f, s);
  }
  return rawDate;                                      // e.g. 31/31/2026: not a date
};

const FUTURE_DATE_GRACE_MS = 2 * 24 * 60 * 60 * 1000;

const sanitizePublishedDate = (rawDate, source, url) => {
  if (!rawDate) return null;

  const disambiguated = disambiguateSlashDate(rawDate);
  if (disambiguated !== rawDate) {
    console.log(`[DateSanitize] Reinterpreted ambiguous date "${rawDate}" as "${disambiguated}" (DD/MM vs MM/DD)`);
  }

  const parsed = new Date(disambiguated);
  if (isNaN(parsed.getTime())) {
    console.log(`[DateSanitize] Unparseable publishedDate "${rawDate}" from ${source} (${url}) -- dropping`);
    return null;
  }

  if (parsed.getTime() > Date.now() + FUTURE_DATE_GRACE_MS) {
    console.log(`[DateSanitize] Rejected future publishedDate "${rawDate}" from ${source} (${url}) -- dropping`);
    return null;
  }

  return parsed.toISOString();
};

// ---------- Dates that are really the day the page was read ----------
// When a news page shows no date of its own, the search tool often reports the day it
// read the page instead. Old news then looks like today's news: it beats the repeat
// check, it is treated as a fresh event, and it sits at the top of the dashboard.
// So a date within CONFIRM_DATE_DAYS of now is not trusted on its own - the page itself
// is read, and if the page gives its own publish date, that date wins.
// Real new articles carry today's date on the page as well, so nothing changes for them.
const CONFIRM_DATE_DAYS = Number(process.env.FETCH_CONFIRM_DATE_DAYS) || 2;
const DAY_MS = 24 * 60 * 60 * 1000;
const looksLikeFetchDay = (isoDate) => {
  const t = new Date(isoDate).getTime();
  return Number.isFinite(t) && Date.now() - t <= CONFIRM_DATE_DAYS * DAY_MS;
};

const cheerio = require('cheerio');

const extractDateFromHtml = async (url) => {
  try {
    const res = await fetch(url, {
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; KXBot/1.0)' },
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) return null;

    const html = await res.text();
    const $ = cheerio.load(html);

    let found = null;
    $('script[type="application/ld+json"]').each((_, el) => {
      if (found) return;
      try {
        const data = JSON.parse($(el).contents().text());
        const nodes = Array.isArray(data) ? data : [data, ...(data['@graph'] || [])];
        for (const node of nodes) {
          if (node?.datePublished) { found = node.datePublished; break; }
        }
      } catch { /* skip malformed JSON-LD */ }
    });
    if (found) return found;

    const metaSelectors = [
      'meta[property="article:published_time"]',
      'meta[name="article:published_time"]',
      'meta[name="publish-date"]',
      'meta[name="publishdate"]',
      'meta[name="date"]',
      'meta[property="og:article:published_time"]',
      'meta[itemprop="datePublished"]',
    ];
    for (const sel of metaSelectors) {
      const content = $(sel).attr('content');
      if (content) return content;
    }

    const timeAttr = $('time[datetime]').first().attr('datetime');
    if (timeAttr) return timeAttr;

    return null;
  } catch (err) {
    console.log(`[DateFallback] HTML fetch failed for ${url}: ${err.message}`);
    return null;
  }
};


// ---------- EXA ----------
// A long look-back is asked in windows of EXA_WINDOW_DAYS (default 90): 180 days = 0-90 + 90-180.
// Each search returns at most EXA_NUM_RESULTS articles, so one 180-day search would give only that
// many for the whole period (mostly the newest); two windows give twice as many, spread over the period.
const EXA_WINDOW_DAYS = Number(process.env.EXA_WINDOW_DAYS) || 90;
// articles asked from Exa per search (per window). .env EXA_NUM_RESULTS, default 100 (Exa's limit)
const EXA_NUM_RESULTS = Math.min(100, Number(process.env.EXA_NUM_RESULTS) || 100);
// Many prompts start at the same scheduled minute. Before, every prompt called Exa at once
// (2 calls each on a first run), Exa answered "rate limit", and those jobs failed at the fetch step.
// Now at most EXA_MAX_PARALLEL Exa searches run at the same time (default 2); the rest wait their
// turn. A rate-limit or server error is tried again (4 times, waiting 5 s, 15 s, 30 s, 60 s).
const EXA_MAX_PARALLEL = Math.max(1, Number(process.env.EXA_MAX_PARALLEL) || 2);
let exaActive = 0;
const exaWaiting = [];
const exaSlot = () => new Promise((resolve) => {
  if (exaActive < EXA_MAX_PARALLEL) { exaActive++; resolve(); } else exaWaiting.push(resolve);
});
const exaFree = () => {
  const next = exaWaiting.shift();
  if (next) next(); else exaActive--;
};
const EXA_RETRY_WAITS_MS = [5000, 15000, 30000, 60000];
const isRetryableExaError = (e) => {
  const code = Number(e && (e.statusCode || e.status || (e.response && e.response.status)));
  const msg = String((e && e.message) || '');
  return code === 429 || code >= 500 || /rate.?limit|too many requests|timeout|timed out|ECONNRESET|ETIMEDOUT|socket hang up|fetch failed/i.test(msg);
};
// 20 Dec: an Exa ACCOUNT problem (no credits / key not accepted) is reported to the admins (console + email, see
// modules/serviceAlerts.js) and the error says so in plain words, so the run's error shows the real reason.
const serviceAlerts = require('./serviceAlerts');
const exaSearchWithRetry = async (promptText, options) => {
  await exaSlot();
  try {
    for (let attempt = 0; ; attempt++) {
      try {
        const found = await exa.searchAndContents(promptText, options);
        serviceAlerts.noteOk('exa');
        return found;
      } catch (e) {
        const accountProblem = serviceAlerts.reportProblem('exa', e);
        if (accountProblem) { try { e.message = accountProblem; } catch (x) { /* read-only message: keep it */ } throw e; }
        if (attempt >= EXA_RETRY_WAITS_MS.length || !isRetryableExaError(e)) throw e;
        const wait = EXA_RETRY_WAITS_MS[attempt];
        console.log(`[Exa] ${e.message} - trying again in ${wait / 1000}s (attempt ${attempt + 2}/${EXA_RETRY_WAITS_MS.length + 1})`);
        await new Promise((r) => setTimeout(r, wait));
      }
    }
  } finally {
    exaFree();
  }
};

// opts.maxResults (optional): a caller can ask for FEWER articles per search than EXA_NUM_RESULTS (Find Opportunities does)
const fetchFromExa = async (promptText, lookbackDays = 90, opts = {}) => {
  const numResults = Math.min(EXA_NUM_RESULTS, Number(opts.maxResults) || EXA_NUM_RESULTS);
  const windows = [];
  for (let from = 0; from < lookbackDays; from += EXA_WINDOW_DAYS) {
    windows.push({ end: from, start: Math.min(lookbackDays, from + EXA_WINDOW_DAYS) });
  }
  const seen = new Set();
  const results = [];
  for (const w of windows) {
    const options = { numResults, type: 'auto', category: 'news', startPublishedDate: daysAgoISO(w.start) };
    if (w.end > 0) options.endPublishedDate = daysAgoISO(w.end);
    const response = await exaSearchWithRetry(promptText, options);
    let added = 0;
    for (const a of response.results || []) {
      if (!a.url || seen.has(a.url)) continue;
      seen.add(a.url);
      results.push(a);
      added++;
    }
    console.log(`Fetched ${added} articles from Exa (${w.end}-${w.start} days ago)`);
  }

  return results.map(article => ({
    title: article.title,
    url: article.url,
    publishedDate: article.publishedDate,
    text: article.text || ''
  }));
};

// ---------- TAVILY ----------
const fetchFromTavily = async (promptText, lookbackDays = 90) => {
  const res = await fetch('https://api.tavily.com/search', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      api_key: process.env.TAVILY_API_KEY,
      query: promptText,
      topic: 'news',
      max_results: 25,
      days: lookbackDays,
      include_answer: false,
      include_raw_content: false
    })
  });

  if (!res.ok) {
    throw new Error(`Tavily API error: ${res.status} ${await res.text()}`);
  }

  const data = await res.json();
  console.log(`Fetched ${data.results.length} articles from Tavily`);

  return data.results.map(article => ({
    title: article.title,
    url: article.url,
    publishedDate: article.published_date || null,
    text: article.content || ''
  }));
};

// ---------- PARALLEL ----------
// Uses Parallel's BETA search endpoint (/v1beta/search), NOT the SDK's
// client.search() -- the stable SDK method silently ignores max_results,
// excerpts, and source_policy (confirmed via testParallel.js testing).
// The beta endpoint requires a special header to unlock those params.
//
// Note: source_policy.start_date is a soft freshness preference, not a
// hard guarantee -- some older/undated results can still come through.
// Also, unlike Exa's category:'news', Parallel has no way to exclude
// multi-topic "roundup" articles at the source -- that filtering still
// relies on qualityFilter.js and llmRelevanceProcessor.js downstream.
const fetchFromParallel = async (promptText, lookbackDays = 90) => {
  const startDateOnly = new Date(Date.now() - lookbackDays * 24 * 60 * 60 * 1000)
    .toISOString()
    .split('T')[0];

  const res = await fetch('https://api.parallel.ai/v1beta/search', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': process.env.PARALLEL_API_KEY,
      'parallel-beta': 'search-extract-2025-10-10'
    },
    body: JSON.stringify({
      objective: promptText,
      search_queries: [promptText],
      max_results: 100,
      excerpts: { max_chars_per_result: 5000 },
      source_policy: { start_date: startDateOnly }
    })
  });

  if (!res.ok) {
    throw new Error(`Parallel API error: ${res.status} ${await res.text()}`);
  }

  const data = await res.json();
  const results = data.results || [];
  console.log(`Fetched ${results.length} articles from Parallel`);

  return results.map(article => ({
    title: article.title || '',
    url: article.url,
    publishedDate: article.publish_date || null,
    text: Array.isArray(article.excerpts) ? article.excerpts.join('\n\n') : ''
  }));
};

// ---------- PERPLEXITY (not implemented yet) ----------
const fetchFromPerplexity = async () => {
  throw new Error('Perplexity source is not implemented yet. Select Exa, Tavily, or Parallel.');
};

// ---------- REGISTRY ----------
const fetchers = {
  Exa: fetchFromExa,
  Tavily: fetchFromTavily,
  Parallel: fetchFromParallel,
  Perplexity: fetchFromPerplexity
};

// opts.maxResults (optional, used by Find Opportunities): at most this many articles per search. Not given = as before.
const fetchArticles = async (source, promptText, lookbackDays = 90, opts = {}) => {
  const fetcher = fetchers[source];
  if (!fetcher) {
    throw new Error(`Unknown source: "${source}". Expected one of: ${Object.keys(fetchers).join(', ')}`);
  }
  let articles = await fetcher(promptText, lookbackDays, opts);
  if (Number(opts.maxResults) > 0) articles = articles.slice(0, Number(opts.maxResults));   // same limit for every source

  const results = [];
  for (const article of articles) {
    let publishedDate = sanitizePublishedDate(article.publishedDate, source, article.url);

    if (!publishedDate) {
      const htmlDate = await extractDateFromHtml(article.url);
      if (htmlDate) {
        publishedDate = sanitizePublishedDate(htmlDate, `${source}+html-fallback`, article.url);
        if (publishedDate) {
          console.log(`[DateFallback] Recovered date for ${article.url} via HTML: ${publishedDate}`);
        }
      }
    } else if (looksLikeFetchDay(publishedDate)) {
      // may be the day the page was read, not the day it was published -- ask the page
      const htmlDate = await extractDateFromHtml(article.url);
      const fromPage = htmlDate ? sanitizePublishedDate(htmlDate, `${source}+html-check`, article.url) : null;
      if (fromPage && Math.abs(new Date(fromPage).getTime() - new Date(publishedDate).getTime()) > DAY_MS) {
        console.log(`[DateCheck] ${source} said ${publishedDate.slice(0, 10)} for ${article.url}, the page says ${fromPage.slice(0, 10)} -- using the page`);
        publishedDate = fromPage;
      }
    }

    results.push({ ...article, publishedDate });
  }

  return results;
};

module.exports = { fetchFromExa, fetchFromTavily, fetchFromParallel, fetchFromPerplexity, fetchArticles, sanitizePublishedDate, extractDateFromHtml };