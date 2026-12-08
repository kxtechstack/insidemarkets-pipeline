/**
 * qualityFilter.js
 * ==================
 * Lightweight pre-LLM quality filter. Runs AFTER dedup, BEFORE any LLM
 * relevance call, so we never spend LLM cost/time on content that
 * wouldn't add value anyway.
 *
 * Rules (sourced from pipeline_config table in Supabase, GLOBAL across
 * all clients and modules -- intentionally not scoped):
 *   1. Minimum content length  -> default 200 characters
 *   2. Language                -> English only
 *   3. Article freshness       -> published within last N days (default 30); no date = rejected
 *
 * Paywalled articles are handled automatically by rule #1 — Exa can only
 * fetch a short snippet (usually under 150 chars) from paywalled pages,
 * so they get caught by the length filter at zero extra cost. No special
 * paywall-detection logic needed.
 */

const { franc } = require('franc-min');
const { createClient } = require('@supabase/supabase-js');

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_KEY
);

const CONFIG_TABLE = 'pipeline_config';

// Fallback defaults if the config table is empty or unreachable —
// pipeline should never hard-fail just because config couldn't load.
const DEFAULT_CONFIG = {
  min_content_length: 200,
  language: 'english',
  freshness_days: 30,
};

// ── Load quality rules from Supabase ─────────────────────────────────────
// Previously this was cached ONCE per server process forever, which meant
// changing pipeline_config in Supabase had no effect until the server was
// restarted/redeployed. Now it's cached with a short TTL, so config edits
// take effect within a few minutes without needing a restart.
let cachedConfig = null;
let cachedAt = 0;
const CACHE_TTL_MS = 10 * 60 * 1000; // 10 minutes

const loadConfig = async () => {
  const isStale = !cachedConfig || (Date.now() - cachedAt) > CACHE_TTL_MS;
  if (!isStale) return cachedConfig;

  try {
    const { data, error } = await supabase
      .from(CONFIG_TABLE)
      .select('key, value');

    if (error || !data || data.length === 0) {
      console.log('[QualityFilter] No config found in DB, using defaults.');
      cachedConfig = DEFAULT_CONFIG;
      cachedAt = Date.now();
      return cachedConfig;
    }

    const config = { ...DEFAULT_CONFIG };
    for (const row of data) {
      if (row.key === 'min_content_length') config.min_content_length = Number(row.value);
      if (row.key === 'language') config.language = row.value;
      if (row.key === 'freshness_days') config.freshness_days = Number(row.value);
    }

    cachedConfig = config;
    cachedAt = Date.now();
    console.log('[QualityFilter] Loaded config from DB:', config);
    return cachedConfig;

  } catch (err) {
    console.log('[QualityFilter] Error loading config, using defaults:', err.message);
    cachedConfig = DEFAULT_CONFIG;
    cachedAt = Date.now();
    return cachedConfig;
  }
};

// ── Individual rule checks ───────────────────────────────────────────────────

const checkMinLength = (article, config) => {
  const length = (article.text || '').trim().length;
  const passed = length >= config.min_content_length;
  return { passed, reason: passed ? null : `too short (${length} chars, need ${config.min_content_length}+)` };
};

const checkLanguage = (article, config) => {
  if (config.language !== 'english') return { passed: true, reason: null }; // rule disabled

  const text = (article.text || article.title || '').trim();
  if (text.length < 10) {
    // Too short to reliably detect — let the length filter catch it instead
    return { passed: true, reason: null };
  }

  const detected = franc(text); // returns ISO 639-3 code, e.g. 'eng', 'fra', 'und' (undetermined)
  const passed = detected === 'eng' || detected === 'und';
  // 'und' (undetermined) is allowed through rather than rejected, since
  // very short or mixed text can confuse the detector — we don't want
  // false rejections of genuinely English articles.
  return { passed, reason: passed ? null : `non-English content detected (${detected})` };
};

// freshnessDays: the window of THIS run. A first run that looks back 180 days must keep
// 180-day-old news; a daily run keeps the configured freshness_days (whichever is longer).
const checkFreshness = (article, config, freshnessDays = config.freshness_days) => {
  if (!article.publishedDate) {
    // CHANGED: no date (not from the search API, not from the page itself) -> rejected.
    // Before, it passed and was saved with TODAY's date in Supabase (and no date in
    // Qdrant), so old news could look new and "last 3 months" questions were wrong.
    return { passed: false, reason: 'no published date found (search result and page)' };
  }

  const publishedTs = new Date(article.publishedDate).getTime();
  const cutoffTs = Date.now() - freshnessDays * 24 * 60 * 60 * 1000;
  const passed = publishedTs >= cutoffTs;
  return { passed, reason: passed ? null : `too old (published before ${freshnessDays}-day window)` };
};

// NEW: how-to guides and explainers are not news in any module
// (real run 13 Nov: "How to open a beauty salon in the UK in 2026" was saved as a policy signal).
// Only the title is checked, and only clear guide wording, so real news is not touched.
const GUIDE_TITLE = /^\s*(how to|how do (i|you|we)|what is|what are|why you should|a (beginner'?s |quick |complete |practical )?guide (to|for)|the (complete|ultimate|essential|definitive) guide|everything you need to know|\d+ (tips|ways|steps|things|mistakes))\b|\b(step[- ]by[- ]step guide|ultimate guide|beginner'?s guide)\b/i;
const checkNotGuide = (article) => {
  const passed = !GUIDE_TITLE.test(String(article.title || ''));
  return { passed, reason: passed ? null : 'how-to guide or explainer, not news' };
};

// ── Main filter function ─────────────────────────────────────────────────────
/**
 * @param {Array} articles - articles that already passed dedup checks
 * @returns {Array} articles that passed all quality rules
 */
const filterLowQualityArticles = async (articles, opts = {}) => {
  if (!articles || articles.length === 0) return [];

  const config = await loadConfig();
  // the run's own look-back (+1 day margin) wins when it is longer than the configured freshness
  const freshnessDays = Math.max(config.freshness_days, Number(opts.lookbackDays) > 0 ? Number(opts.lookbackDays) + 1 : 0);
  const passedArticles = [];

  for (const article of articles) {
    const checks = [
      checkMinLength(article, config),
      checkLanguage(article, config),
      checkFreshness(article, config, freshnessDays),
      checkNotGuide(article),
    ];

    const failedCheck = checks.find(c => !c.passed);

    if (failedCheck) {
      console.log(`[QualityFilter] REJECTED: "${article.title}" | ${failedCheck.reason}`);
      continue;
    }

    passedArticles.push(article);
  }

  console.log(`[QualityFilter] ${passedArticles.length} passed out of ${articles.length}`);
  return passedArticles;
};

// NEW (Find Opportunities): the SAME checks for one article, returning the reason it fails (or null).
// Lets a run write WHY each link was dropped (Article Log). filterLowQualityArticles above is not changed.
const checkArticleQuality = async (article) => {
  const config = await loadConfig();
  const failed = [
    checkMinLength(article, config),
    checkLanguage(article, config),
    checkFreshness(article, config),
    checkNotGuide(article),
  ].find((c) => !c.passed);
  return failed ? failed.reason : null;
};

module.exports = {
  filterLowQualityArticles,
  checkArticleQuality,
  checkNotGuide,   // exported for tests
};