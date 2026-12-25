/**
 * llmRelevanceProcessor.js
 * ===========================
 * Pulls articles from the processed Redis queue in small batches,
 * classifies each one as relevant/irrelevant via LM Studio, and for
 * relevant articles also extracts structured signal fields (title,
 * category, impact level, source_type, country, summary, business impact)
 * in the SAME LLM call -- no second call needed.
 *
 * Before storing in Qdrant, article content is:
 *   1. Cleaned (removes URLs, ads, nav menus, junk)
 *   2. Synthesized by LLM into its own words (avoids storing copyrighted text)
 *
 * Chunks + embeds the SYNTHESIZED content and stores in Qdrant.
 * Synthesized title and body stored in Supabase — no raw original text anywhere.
 *
 * Prompt is fetched from Supabase (prompts table),
 * never hardcoded here.
 *
 * CHANGED: Now module-aware. Every batch of articles belongs to a
 * specific module (Policy & Risk, Market Dynamics, etc.) and submodule.
 * The relevance prompt is picked based on moduleId, and every stored
 * row is tagged with module_id + submodule_id so the frontend can
 * filter by tab correctly.
 *
 * CHANGED (client context): For modules that need it (Market Dynamics,
 * Forward Outlook), the client's competitors/sectors/focus areas are
 * fetched from admin.client_icp and injected into the relevance prompt
 * so the LLM can judge relevance against THIS client specifically,
 * not just the industry in general. Policy & Risk is intentionally
 * excluded — a regulation is relevant regardless of who the client's
 * competitors are.
 */

const { createClient } = require('@supabase/supabase-js');
const { QdrantClient } = require('@qdrant/js-client-rest');
const { pipeline } = require('@xenova/transformers');
const { v4: uuidv4 } = require('uuid');
const axios = require('axios');
const { pullProcessedBatch, getProcessedQueueLength, pullProcessedBatchReliable, clearFromProcessing, recoverProcessingList } = require('./processedQueue');
const { refreshLock, redis } = require('./queueManager');
const { matchSignalToTrend } = require('./trendClustering');
const { commitUrlSeen } = require('./deduplicator');
const { commitTopicSeen, claimArticle, compareHeadlines } = require('./topicDedup');
const { standardPlaces, placeCovers } = require('./placeNames');
const FORWARD_OUTLOOK_MODULE_ID = '2eb989fd-0ea0-4320-b73a-f7eb8b970473';
const MARKET_DYNAMICS_MODULE_ID = '55c5ee19-bfca-468b-81b3-b89ca4f303c8';
const POLICY_MODULE_ID = '777a2b2e-8bb2-44ef-a4f2-1c0c1e03b960';
const SUSTAINABILITY_MODULE_ID = 'ab5dc719-9d19-4e17-af80-5f7179d4e827';   // NEW: Sustainability Intelligence
// NEW: the new Market Dynamics (modules/marketDynamics), only when MD_V2=on in .env. Off = the current Market Dynamics, unchanged.
const md2On = (moduleId) => moduleId === MARKET_DYNAMICS_MODULE_ID && require('./marketDynamics').isOn();
const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY);

// ── Log each article's processing result to Supabase ────────────────────────
// CHANGED: now accepts an optional existingLogId. When provided (i.e. this
// call is a RETRY of an article that already has a log row), UPDATE that
// row instead of INSERTing a new one -- avoids accumulating a duplicate
// row in article_processing_log every time an article gets retried.
const logArticle = async (jobId, clientId, article, status, errorMessage = null, submoduleId = null, existingLogId = null) => {
  const nowIso = new Date().toISOString();

  const payload = {
    job_id: jobId,
    client_id: clientId,
    submodule_id: submoduleId,
    article_url: article.url,
    article_title: article.title,
    status,
    error_message: errorMessage,
    raw_content: status === 'failed' ? JSON.stringify(article) : null,
    processed_at: nowIso,
  };

  if (status === 'completed') {
    payload.completed_at = nowIso;
  }

  // 1. If the caller already knows the row id (retry path), update it directly.
  if (existingLogId) {
    await supabase.from('article_processing_log').update(payload).eq('id', existingLogId);
    return;
  }

  // 2. Otherwise, check whether this article already has a log row for THIS
  //    job. If it does, update that row instead of inserting a duplicate.
  //    Prevents runaway duplicate rows when an article is retried repeatedly
  //    inside the same job (circuit-breaker re-queue, resume, etc.).
  try {
    const { data: existing } = await supabase
      .from('article_processing_log')
      .select('id')
      .eq('job_id', jobId)
      .eq('article_url', article.url)
      .limit(1)
      .maybeSingle();

    if (existing?.id) {
      await supabase.from('article_processing_log').update(payload).eq('id', existing.id);
      return;
    }
  } catch (lookupErr) {
    // Non-fatal: if the lookup fails, fall through to insert so we don't lose the log entry
    console.log(`  [logArticle] Existing-row lookup failed (non-fatal): ${lookupErr.message}`);
  }

  // 3. No existing row -> insert a fresh one.
  await supabase.from('article_processing_log').insert(payload);
};

const qdrant = new QdrantClient({
  url: process.env.QDRANT_URL,
  apiKey: process.env.QDRANT_API_KEY,
  checkCompatibility: false,
  timeout: 30000, // NEW — was hitting 10s default timeout on cold connections
});

const { callLLM } = require('./llmClient');

// ─────────────────────────────────────────────────────────────────────────
// Which signal table a given module's relevant articles land in.
//
// Extend this when a new module is added — the dedup + storage logic reads
// from this map, so nothing else in the pipeline needs to change.
//
// Post-synthesis dedup: syndicated copies of the same press release arrive
// with wildly different raw titles and body ledes (per-publisher noise),
// so title/body-based checks cannot reliably catch them. But the LLM
// synthesis step rewrites each copy into original wording driven by the
// SHARED underlying content, so copies converge on the SAME synthesized
// title. The check reads from this map to know which table to search.
// ─────────────────────────────────────────────────────────────────────────
const SIGNAL_TABLE_BY_MODULE = {
  '777a2b2e-8bb2-44ef-a4f2-1c0c1e03b960': 'policy_signals',            // Policy & Risk
  '55c5ee19-bfca-468b-81b3-b89ca4f303c8': 'market_dynamics_signals',  // Market Dynamics
  '2eb989fd-0ea0-4320-b73a-f7eb8b970473': 'trend_signals',            // Forward Outlook
  'ab5dc719-9d19-4e17-af80-5f7179d4e827': 'sustainability_signals',   // Sustainability Intelligence
};

const getSignalTableForModule = (moduleId) => {
  const table = SIGNAL_TABLE_BY_MODULE[moduleId];
  if (!table) {
    console.log(`  [SignalTable] no signal table mapped for module_id ${moduleId}`);
  }
  return table || null;
};

const POLICY_COLLECTION = process.env.POLICY_QDRANT_COLLECTION || 'policy_articles';
const VECTOR_SIZE = Number(process.env.EMBEDDING_VECTOR_SIZE) || 384;
const DELAY_BETWEEN_CALLS_MS = Number(process.env.LLM_CALL_DELAY_MS) || 1000;
const LLM_BATCH_SIZE = Number(process.env.LLM_BATCH_SIZE) || 10;
const CHUNK_SIZE = Number(process.env.CHUNK_SIZE) || 300;
const CHUNK_OVERLAP = Number(process.env.CHUNK_OVERLAP) || 50;
const TEXT_TRUNCATE_LENGTH = Number(process.env.LLM_TEXT_TRUNCATE_LENGTH) || 5000;

// NEW: Circuit breaker -- stop trying more articles if this many
// consecutive articles fail at the LLM stage. Prevents burning through
// the rest of the queue with 5-min timeouts when the rate limit is
// clearly going to keep failing.
const CIRCUIT_BREAKER_THRESHOLD = Number(process.env.CIRCUIT_BREAKER_THRESHOLD) || 3;

// NEW: Custom error type thrown when the circuit breaker trips.
// Callers can catch this specifically to distinguish "we're rate-limited"
// from "something is actually broken."
class RateLimitAbortError extends Error {
  constructor(message, unprocessedArticles = []) {
    super(message);
    this.name = 'RateLimitAbortError';
    this.unprocessedArticles = unprocessedArticles;
  }
}

const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

// NEW: Hard cap on how long a single article's LLM classification (including
// all internal retries and retry-after sleeps) is allowed to run. If it
// exceeds this, the article is treated as a technical failure and the loop
// moves on. Failed articles are NOT committed to dedup, so they stay
// retryable on a later run.
const PER_ARTICLE_TIMEOUT_MS = Number(process.env.PER_ARTICLE_TIMEOUT_MS) || 5 * 60 * 1000;

const withTimeout = (promise, ms, label) => {
  let timer;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Timeout after ${ms}ms (${label})`)), ms);
  });
  return Promise.race([promise, timeoutPromise]).finally(() => clearTimeout(timer));
};

// NEW: Retries a Qdrant/network operation up to 3 times with backoff,
// so a single transient timeout doesn't crash the entire batch run.
const retryWithBackoff = async (fn, label, maxRetries = 3) => {
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      return await fn();
    } catch (err) {
      if (attempt === maxRetries) {
        console.log(`  [Retry] ${label} failed after ${maxRetries} attempts: ${err.message}`);
        throw err;
      }
      const delay = attempt * 2000;
      console.log(`  [Retry] ${label} failed (attempt ${attempt}/${maxRetries}), retrying in ${delay}ms: ${err.message}`);
      await sleep(delay);
    }
  }
};

// ── Embedding model ──────────────────────────────────────────────────────────
let embedderPromise = null;
// 4 Dec (TEST server after a rebuild: the first model download was cut off,
// "terminated", and that failed load was kept, so EVERY later search failed
// at once until the app was restarted): a failed load is forgotten, so the
// next call tries again. A good load is still made only once.
const getEmbedder = () => {
  if (!embedderPromise) {
    embedderPromise = pipeline('feature-extraction', 'Xenova/all-MiniLM-L6-v2');
    embedderPromise.catch(() => { embedderPromise = null; });
  }
  return embedderPromise;
};
const embedText = async (text) => {
  const embedder = await getEmbedder();
  const output = await embedder(text, { pooling: 'mean', normalize: true });
  return Array.from(output.data);
};

// CHANGED: New — maps module UUID → the prompt id (row in `prompts` table) to use.
// Add a new line here whenever a new module needs its own relevance prompt.
const MODULE_RELEVANCE_PROMPTS = {
  '777a2b2e-8bb2-44ef-a4f2-1c0c1e03b960': 'policy_risk_relevance_v1',
  '55c5ee19-bfca-468b-81b3-b89ca4f303c8': 'market_dynamics_relevance_v1',
  '2eb989fd-0ea0-4320-b73a-f7eb8b970473': 'forward_outlook_relevance_v1',
  'ab5dc719-9d19-4e17-af80-5f7179d4e827': 'sustainability_relevance_v1',   // NEW: Sustainability Intelligence
};

// NEW: Which modules should use client-specific context (competitors, sectors)
// for relevance scoring. Policy & Risk deliberately excluded — a regulation
// is relevant regardless of who the client's competitors are.
const MODULES_NEEDING_CLIENT_CONTEXT = new Set([
  '55c5ee19-bfca-468b-81b3-b89ca4f303c8', // Market Dynamics
  '2eb989fd-0ea0-4320-b73a-f7eb8b970473', // Forward Outlook
]);

// CHANGED: getRelevancePromptTemplate now takes moduleId and looks up the
// correct prompt for that module, instead of always using policy_risk_relevance_v1.
// NEW: true when this module has its own AI check prompt (the generic pipeline can run for it)
const hasRelevancePrompt = (moduleId) => Boolean(MODULE_RELEVANCE_PROMPTS[moduleId]);

const getRelevancePromptTemplate = async (moduleId) => {
  const promptId = MODULE_RELEVANCE_PROMPTS[moduleId];

  if (!promptId) {
    throw new Error(`No relevance prompt mapped for module_id: ${moduleId}. Add it to MODULE_RELEVANCE_PROMPTS.`);
  }

  const { data, error } = await supabase
    .from('prompts')
    .select('prompt_template')
    .eq('id', promptId)
    .eq('is_active', true)
    .single();

  if (error || !data) {
    throw new Error(`Could not load relevance prompt '${promptId}' from Supabase: ${error?.message}`);
  }

  return data.prompt_template;
};

const getSynthesisPromptTemplate = async () => {
  const { data, error } = await supabase
    .from('prompts')
    .select('prompt_template')
    .eq('id', 'article_synthesis_v1')
    .eq('is_active', true)
    .single();

  if (error || !data) {
    throw new Error(`Could not load synthesis prompt: ${error?.message}`);
  }

  return data.prompt_template;
};

const getDisambiguationPromptTemplate = async () => {
  const { data, error } = await supabase
    .from('prompts')
    .select('prompt_template')
    .eq('id', 'market_dynamics_disambiguation_v1')
    .eq('is_active', true)
    .single();

  if (error || !data) {
    throw new Error(`Could not load disambiguation prompt: ${error?.message}`);
  }

  return data.prompt_template;
};
// NEW: Fetches this client's competitor/sector context from admin.client_icp,
// and formats it into a short readable text block for the LLM prompt.
// Returns null if the client has no ICP data — callers must handle that
// gracefully (fall back to industry-only reasoning, never crash).
const getClientContext = async (clientId) => {
  try {
    const { data, error } = await supabase
      .schema('admin')
      .from('client_icp')
      .select('context_json')
      .eq('client_id', clientId)
      .single();

    if (error || !data || !data.context_json) {
      console.log(`[ClientContext] No ICP data found for client ${clientId}, using industry-only reasoning.`);
      return null;
    }

    const ctx = data.context_json;
    const lines = [];

    if (Array.isArray(ctx.competitors) && ctx.competitors.length > 0) {
      lines.push(`Known competitors: ${ctx.competitors.join(', ')}`);
    }
    if (Array.isArray(ctx.core_sectors) && ctx.core_sectors.length > 0) {
      lines.push(`Core sectors: ${ctx.core_sectors.join(', ')}`);
    }
    if (Array.isArray(ctx.focus_products_services) && ctx.focus_products_services.length > 0) {
      lines.push(`Focus products/services: ${ctx.focus_products_services.join(', ')}`);
    }
    if (Array.isArray(ctx.geographic_focus) && ctx.geographic_focus.length > 0) {
      lines.push(`Geographic focus: ${ctx.geographic_focus.join(', ')}`);
    }
    if (Array.isArray(ctx.sectors_to_avoid) && ctx.sectors_to_avoid.length > 0) { // NEW
      lines.push(`Lower priority / not core focus for this client: ${ctx.sectors_to_avoid.join(', ')}`);
    }

    if (lines.length === 0) return null;

    return lines.join('\n');

  } catch (err) {
    console.log(`[ClientContext] Error fetching context for client ${clientId}: ${err.message}. Falling back to industry-only reasoning.`);
    return null;
  }
};
// NEW: Fetches just the sectors_to_avoid array for the deterministic override check
const getSectorsToAvoid = async (clientId) => {
  try {
    const { data } = await supabase
      .schema('admin')
      .from('client_icp')
      .select('context_json')
      .eq('client_id', clientId)
      .single();
    return data?.context_json?.sectors_to_avoid || [];
  } catch (err) {
    return [];
  }
};

// NEW: Fetches just the competitors array for the Critical-requires-competitor check
const getCompetitorsList = async (clientId) => {
  try {
    const { data } = await supabase
      .schema('admin')
      .from('client_icp')
      .select('context_json')
      .eq('client_id', clientId)
      .single();
    return data?.context_json?.competitors || [];
  } catch (err) {
    return [];
  }
};

// NEW: Fetches this client's enabled signals for a module, grouped by submodule
// (dimension). Used to (a) constrain the classification prompt to only the
// client's active taxonomy, and (b) validate whatever the LLM returns.
const getEnabledSignalsForClient = async (clientId, moduleId) => {
  const { data, error } = await supabase
    .schema('admin')
    .from('client_signals')
    .select(`
  is_enabled,
  signals!inner (
    id,
    signal_name,
    signal_definition,
    submodule_id,
    module_id,
    submodules!inner (
      id,
      submodule_name
    )
  )
`)
    .eq('client_id', clientId)
    .eq('is_enabled', true)
    .eq('signals.module_id', moduleId)
.order('submodule_id', { foreignTable: 'signals' })
.order('signal_name', { foreignTable: 'signals' });

  if (error) {
    console.log(`[MonitoringScope] Error fetching enabled signals for client ${clientId}: ${error.message}`);
    return [];
  }

 return (data || []).map(row => ({
    signal_id: row.signals.id,
    signal_name: row.signals.signal_name,
    signal_definition: row.signals.signal_definition,
    submodule_id: row.signals.submodule_id,
    submodule_name: row.signals.submodules.submodule_name,
}));
};

// NEW: Formats the enabled signals list into readable text for the prompt,
// grouped by dimension.
const formatScopeForPrompt = (enabledSignals) => {
  if (!enabledSignals.length) return null;

  const grouped = {};
  let counter = 1;

  for (const signal of enabledSignals) {
    if (!grouped[signal.submodule_name]) {
      grouped[signal.submodule_name] = [];
    }
    grouped[signal.submodule_name].push(signal);
  }

  let output = "";

  for (const [dimension, signals] of Object.entries(grouped)) {
    output += `\n=== ${dimension} ===\n`;

    for (const signal of signals) {
      output += `${counter}. ${signal.signal_name}\n`;
      output += `Definition: ${signal.signal_definition}\n\n`;
      counter++;
    }
  }

  return output.trim();
};

/**
 * Second-pass disambiguation. Called only when the primary classifier
 * returned a valid is_relevant=true but failed to give a usable
 * signal_number. Asks the LLM to pick the single best signal from the
 * client's enabled set based on the article's title and summary.
 *
 * Returns the matching signal object from `enabledSignals` (with
 * signal_id, submodule_id, signal_name) or null if none fits.
 */
const disambiguateSignal = async (classification, enabledSignals) => {
  if (!enabledSignals || enabledSignals.length === 0) return null;

  const articleTitle = classification.signal_title || '';
  const articleSummary = classification.summary || '';
  const articleTopic = classification.topic_summary || '';
  const articleText = `${articleTitle}\n${articleTopic}\n${articleSummary}`.trim();

  if (!articleText) return null;

  // Build a compact numbered list of enabled signals with definitions.
  const signalList = enabledSignals
    .map((s, i) => `${i + 1}. ${s.signal_name}\n   Definition: ${s.signal_definition || 'no definition provided'}`)
    .join('\n\n');

  // Load the prompt template from Supabase (never hardcoded).
  let promptTemplate;
  try {
    promptTemplate = await getDisambiguationPromptTemplate();
  } catch (err) {
    console.log(`  [Disambiguate] Could not load prompt: ${err.message}`);
    return null;
  }

  const prompt = promptTemplate
    .replace(/{article_text}/g, articleText)
    .replace(/{signal_list}/g, signalList);

  let raw;
  try {
    raw = await callLLM(
      [{ role: 'user', content: prompt }],
      { temperature: 0.2, max_tokens: 200, timeout: 30000 }
    );
  } catch (err) {
    return null;
  }

  // Extract JSON defensively.
  let cleaned = (raw || '').trim();
  const first = cleaned.indexOf('{');
  if (first !== -1) {
    let depth = 0, end = -1;
    for (let i = first; i < cleaned.length; i++) {
      if (cleaned[i] === '{') depth++;
      else if (cleaned[i] === '}') { depth--; if (depth === 0) { end = i; break; } }
    }
    if (end !== -1) cleaned = cleaned.slice(first, end + 1);
  }

  let parsed;
  try {
    parsed = JSON.parse(cleaned);
  } catch {
    return null;
  }

  const idx = Number.isInteger(parsed.signal_number) ? parsed.signal_number - 1 : -1;
  if (idx < 0 || idx >= enabledSignals.length) return null;

  return enabledSignals[idx];
};

// NEW: Deterministic safety net — checks the LLM's chosen signal against the
// client's actual enabled scope. If it picked something outside scope
// (hallucinated or drifted), mark irrelevant instead of storing it silently
// under an unmonitored signal.
const applyMonitoringScopeValidation = async (classification, enabledSignals) => {
  // Case 1: Client has no enabled signals at all → genuinely irrelevant
  if (enabledSignals.length === 0) {
    console.log(`  [MonitoringScope] Client has 0 enabled signals — marking irrelevant`);
    return { ...classification, is_relevant: false, reason: 'No signals enabled in client monitoring scope' };
  }

  // Case 2: LLM said irrelevant → trust it, don't touch
  if (!classification.is_relevant) {
    return classification;
  }

  // Case 3: LLM said relevant AND gave a valid signal_number → use it
  const idx = Number.isInteger(classification.signal_number) ? classification.signal_number - 1 : -1;
  if (idx >= 0 && idx < enabledSignals.length) {
    const match = enabledSignals[idx];
    return { ...classification, signal_id: match.signal_id, submodule_id: match.submodule_id };
  }

  // Case 4: LLM said relevant but signal_number is 0 / missing / out of range.
  // DO NOT discard. Try to salvage a match by name, otherwise fall back to
  // the first enabled submodule so the article still surfaces on the dashboard.
  const searchText = `${classification.signal_title || ''} ${classification.summary || ''} ${classification.topic_summary || ''}`.toLowerCase();
  const substringMatch = enabledSignals.find(s => searchText.includes((s.signal_name || '').toLowerCase()));

  if (substringMatch) {
    console.log(`  [MonitoringScope] signal_number=${classification.signal_number} — rescued via name substring match: "${substringMatch.signal_name}"`);
    return { ...classification, signal_id: substringMatch.signal_id, submodule_id: substringMatch.submodule_id };
  }

  // Second-pass disambiguation: ask the LLM to pick the best signal for
  // this article, given only the enabled signals and the article's own
  // title/summary. This is cheaper than the main classify call because
  // we pass minimal context -- just the signals and the article text --
  // and it runs only when the first pass failed to return a valid number.
  try {
    const disambiguated = await disambiguateSignal(classification, enabledSignals);
    if (disambiguated) {
      console.log(`  [MonitoringScope] signal_number=${classification.signal_number} — rescued via LLM disambiguation: "${disambiguated.signal_name}"`);
      return { ...classification, signal_id: disambiguated.signal_id, submodule_id: disambiguated.submodule_id };
    }
  } catch (err) {
    console.log(`  [MonitoringScope] disambiguation call failed: ${err.message}`);
  }

  console.log(`  [MonitoringScope] signal_number=${classification.signal_number} — no valid match after disambiguation, marking irrelevant`);
  return {
    ...classification,
    is_relevant: false,
    technical_failure: false,
    reason: `No matching signal (LLM returned signal_number=${classification.signal_number}, disambiguation failed)`,
  };
};

// NEW: Deterministic safety net — since small LLMs don't reliably follow
// the "cap impact_level at Low" instruction in the prompt, this checks
// the classification result against the client's sectors_to_avoid list
// in code and force-overrides impact_level if there's a match.
const applySectorsToAvoidOverride = (classification, article, sectorsToAvoid) => {
  if (!Array.isArray(sectorsToAvoid) || sectorsToAvoid.length === 0) return classification;

  const searchText = `${article.title || ''} ${classification.signal_title || ''} ${classification.summary || ''}`.toLowerCase();

  const matched = sectorsToAvoid.find(sector => searchText.includes(sector.toLowerCase()));

  if (matched && classification.impact_level !== 'Low') {
    console.log(`  [SectorsToAvoid] Overriding impact_level from ${classification.impact_level} to Low (matched: "${matched}")`);
    return { ...classification, impact_level: 'Low' };
  }

  return classification;
};
// NEW: Deterministic safety net — the model sometimes marks impact_level as
// Critical for articles that merely operate in the client's core sector,
// without actually naming one of the client's specific listed competitors.
// Per the prompt's own rules, Critical should be reserved for named-competitor
// events; anything else should cap at High. This enforces that distinction.
const applyCriticalRequiresCompetitorOverride = (classification, article, competitors) => {
  if (!Array.isArray(competitors) || competitors.length === 0) return classification;
  if (classification.impact_level !== 'Critical') return classification;

  const searchText = `${article.title || ''} ${classification.signal_title || ''} ${classification.summary || ''}`.toLowerCase();

  const matched = competitors.find(comp => searchText.includes(comp.toLowerCase()));

  if (!matched) {
    console.log(`  [CriticalCheck] Downgrading impact_level from Critical to High (no named competitor found in: ${competitors.join(', ')})`);
    return { ...classification, impact_level: 'High' };
  }

  return classification;
};

const VALID_SIGNAL_CATEGORIES = [
  'Market Intelligence', 'Corporate Activity', 'Investment Activity',
  'Consumer & Demand', 'Innovation & Product', 'Regulatory & Compliance',
  'Macro & Economic', 'Leadership',
];

const SIGNAL_CATEGORY_FALLBACK_MAP = {
  funding: 'Investment Activity', venture: 'Investment Activity', investment: 'Investment Activity',
  'private equity': 'Investment Activity', merger: 'Corporate Activity', acquisition: 'Corporate Activity',
  consolidation: 'Corporate Activity', partnership: 'Corporate Activity', restructuring: 'Corporate Activity',
  demand: 'Consumer & Demand', consumer: 'Consumer & Demand', pricing: 'Consumer & Demand', retail: 'Consumer & Demand',
  product: 'Innovation & Product', innovation: 'Innovation & Product', technology: 'Innovation & Product', launch: 'Innovation & Product',
  regulation: 'Regulatory & Compliance', compliance: 'Regulatory & Compliance', policy: 'Regulatory & Compliance', legal: 'Regulatory & Compliance',
  macro: 'Macro & Economic', economic: 'Macro & Economic', inflation: 'Macro & Economic', interest: 'Macro & Economic',
  executive: 'Leadership', ceo: 'Leadership', appointment: 'Leadership', hire: 'Leadership', resign: 'Leadership',
};

const applySignalCategoryValidation = (classification) => {
  const raw = (classification.category || '').trim();
  if (VALID_SIGNAL_CATEGORIES.includes(raw)) return classification;

  const normalized = raw.toLowerCase();
  const mappedKey = Object.keys(SIGNAL_CATEGORY_FALLBACK_MAP).find(k => normalized.includes(k));
  const mapped = mappedKey ? SIGNAL_CATEGORY_FALLBACK_MAP[mappedKey] : null;

  if (mapped) {
    console.log(`  [SignalCategory] Mapping "${classification.category}" -> "${mapped}"`);
    return { ...classification, category: mapped };
  }
  console.log(`  [SignalCategory] Unrecognized category "${classification.category}", defaulting to "Market Intelligence"`);
  return { ...classification, category: 'Market Intelligence' };
};

// NEW: Deterministic safety net — the model sometimes returns a sector
// value outside the 5 allowed values (Technology, Supply Chain, Product,
// Sustainability, Consumer), which violates the DB check constraint and
// silently drops the whole signal insert. This maps anything unexpected
// to the closest valid sector before storage, so a signal is never lost.
const VALID_SECTORS = ['Technology', 'Supply Chain', 'Product', 'Sustainability', 'Consumer'];

const SECTOR_FALLBACK_MAP = {
  finance: 'Product',
  banking: 'Product',
  fintech: 'Product',
  logistics: 'Supply Chain',
  manufacturing: 'Supply Chain',
  environment: 'Sustainability',
  environmental: 'Sustainability',
  retail: 'Consumer',
  ai: 'Technology',
  software: 'Technology',
};

const applySectorValidation = (classification) => {
  if (!classification.sector) return classification;

  if (VALID_SECTORS.includes(classification.sector)) return classification;

  const normalized = classification.sector.toLowerCase().trim();
  const mapped = SECTOR_FALLBACK_MAP[normalized];

  if (mapped) {
    console.log(`  [SectorValidation] Mapping invalid sector "${classification.sector}" -> "${mapped}"`);
    return { ...classification, sector: mapped };
  }

  console.log(`  [SectorValidation] Unrecognized sector "${classification.sector}", defaulting to "Technology"`);
  return { ...classification, sector: 'Technology' };
};

// ══════════════════════════════════════════════════════════════════════════
// CLIENT PROFILE + IMPACT (how close a news item is to THIS client)
// ══════════════════════════════════════════════════════════════════════════
// Impact is not the AI's opinion. The AI only picks, from the client's OWN
// lists, which competitors / focus products & sectors / lower-priority sectors
// an article is about. The code checks every pick and then decides:
//   Critical  names the client or a competitor, AND is about its focus OR its countries
//   High      names the client or a competitor,  OR  is about its focus IN its countries
//   Medium    is about its focus OR its countries
//   Low       anything else in the client's industry, or about a lower-priority sector
// Client data: admin.client_icp (competitors, core_sectors, focus_products_services,
// geographic_focus, sectors_to_avoid) + admin.competitors (active) + admin.clients.
// Same rule for Policy & Risk, Market Dynamics, Forward Outlook (not Competitive Radar).

const NOT_A_NAME = /^(unknown|n\/a|none|na|-|tbd)$/i;
const plain = (t) => ` ${String(t || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase()
  .replace(/[’'`´]/g, '').replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, ' ').trim()} `
  // one spelling for words written two ways, so "colour" finds "color" and "skin care" finds "skincare"
  .replace(/ colour/g, ' color').replace(/ ageing /g, ' aging ').replace(/ labour /g, ' labor ')
  .replace(/ flavour/g, ' flavor').replace(/ skin care /g, ' skincare ').replace(/ hair care /g, ' haircare ')
  .replace(/ anti aging /g, ' antiaging ').replace(/ e commerce /g, ' ecommerce ')
  .trim();
const hasPhrase = (text, phrase) => {
  const p = plain(phrase);
  return p.length >= 2 && ` ${text} `.includes(` ${p} `);
};
const sameItem = (a, b) => plain(a) === plain(b);

const profileCache = new Map();   // clientId -> { at, profile }
const getClientProfile = async (clientId) => {
  const hit = profileCache.get(clientId);
  if (hit && Date.now() - hit.at < 10 * 60e3) return hit.profile;
  let ctx = {};
  let companyName = null;
  let industry = null;
  let comps = [];
  try {
    const { data } = await supabase.schema('admin').from('client_icp').select('context_json').eq('client_id', clientId).maybeSingle();
    ctx = (data && data.context_json) || {};
  } catch (e) { /* no profile -> everything is Low */ }
  try {
    const { data } = await supabase.schema('admin').from('clients').select('company_name, industry').eq('id', clientId).maybeSingle();
    companyName = data && data.company_name;
    industry = data && data.industry;
  } catch (e) { /* ignore */ }
  try {
    const { data } = await supabase.schema('admin').from('competitors')
      .select('name, search_name, aliases').eq('client_id', clientId).eq('is_active', true);
    comps = data || [];
  } catch (e) { /* ignore */ }

  const list = (v) => (Array.isArray(v) ? v : []).map((x) => String(x || '').trim()).filter((x) => x && !NOT_A_NAME.test(x));
  const competitors = [];
  const addCompetitor = (name, others = []) => {
    if (!name || NOT_A_NAME.test(name)) return;
    const known = competitors.find((c) => sameItem(c.name, name));
    const names = [name, ...list(others)];
    if (known) names.forEach((n) => { if (!known.names.some((k) => sameItem(k, n))) known.names.push(n); });
    else competitors.push({ name, names });
  };
  for (const c of comps) addCompetitor(c.name, [c.search_name, ...(Array.isArray(c.aliases) ? c.aliases : [])]);
  for (const c of list(ctx.competitors)) addCompetitor(c);

  const profile = {
    companyName,
    industry,
    competitors,
    focus: [...list(ctx.core_sectors), ...list(ctx.focus_products_services)],
    places: standardPlaces(list(ctx.geographic_focus)),
    avoid: list(ctx.sectors_to_avoid),
  };
  profileCache.set(clientId, { at: Date.now(), profile });
  return profile;
};

/** The client profile as text for the AI prompt ({client_context}). */
const profileForPrompt = (profile) => {
  if (!profile) return null;
  const lines = [];
  if (profile.companyName) lines.push(`Client company: ${profile.companyName}`);
  lines.push(`Competitors: ${profile.competitors.map((c) => c.name).join(', ') || 'none'}`);
  lines.push(`Focus sectors and products: ${profile.focus.join(', ') || 'none'}`);
  lines.push(`Focus countries: ${profile.places.join(', ') || 'none'}`);
  lines.push(`Lower priority sectors: ${profile.avoid.join(', ') || 'none'}`);
  return lines.join('\n');
};

// Words too general to show what an article is about (plus the client's own industry
// words, added per client): a focus item like "Prestige skincare" is matched by "skincare".
const GENERAL_WORDS = new Set(['and', 'the', 'for', 'of', 'beauty', 'cosmetic', 'cosmetics', 'retail', 'retailer', 'product',
  'products', 'service', 'services', 'industry', 'market', 'markets', 'sector', 'sectors', 'solution', 'solutions', 'care',
  'personal', 'business', 'businesses', 'consumer', 'consumers', 'goods', 'specialty', 'general', 'other', 'etc',
  'treatment', 'treatments', 'prestige', 'premium', 'luxury', 'mass', 'high', 'end', 'new', 'company', 'companies']);
const mainWords = (item, extra) => plain(item).split(' ').filter((w) => w.length >= 3 && !GENERAL_WORDS.has(w) && !extra.has(w));
const hasWord = (text, w) => ` ${text} `.includes(` ${w} `) || ` ${text} `.includes(` ${w}s `);
/** an item is "in" the text when its full phrase is there, or all its main words are */
const itemInText = (text, item, extra) => {
  if (hasPhrase(text, item)) return true;
  const words = mainWords(item, extra);
  return words.length > 0 && words.every((w) => hasWord(text, w));
};

/** Works out impact_level + impact_reason from the client profile. */
const decideImpact = (classification, article, profile) => {
  if (!profile) return { impact_level: 'Low', impact_reason: 'no client profile' };
  const text = plain(`${article.title || ''} ${(article.text || '').slice(0, TEXT_TRUNCATE_LENGTH)} ${classification.signal_title || ''} ${classification.summary || ''}`);
  const headline = plain(`${article.title || ''} ${classification.signal_title || ''}`);
  const industryWords = new Set(plain(profile.industry || '').split(' ').flatMap((w) => [w, w.replace(/s$/, '')]));

  // competitor or the client itself: the name must really be in the article
  const named = profile.competitors.filter((c) => c.names.some((n) => hasPhrase(text, n))).map((c) => c.name);
  const selfNamed = profile.companyName && hasPhrase(text, profile.companyName);

  // focus: needs proof in the article's own words.
  //  - the full phrase is written ("prestige skincare"), or all its specific words are ("skincare")
  //  - an item made ONLY of general words ("Prestige Beauty", "Specialty Retail") is the client's
  //    whole industry, so it counts only when the full phrase is written
  //  - an AI pick counts only when it CHOSE (at most half the list) AND at least one specific word
  //    of the item is in the article (real run 13 Nov: the AI ticked "Prestige Beauty" for every
  //    cosmetics rule, so every rule became Medium)
  const picks = (classification.focus_matches || []).filter((m) => profile.focus.some((f) => sameItem(m, f)));
  const aiChose = picks.length > 0 && picks.length <= Math.max(1, Math.floor(profile.focus.length / 2));
  const focus = profile.focus.filter((f) => {
    if (hasPhrase(text, f)) return true;
    const words = mainWords(f, industryWords);
    if (!words.length) return false;
    if (words.every((w) => hasWord(text, w))) return true;
    return aiChose && picks.some((m) => sameItem(m, f)) && words.some((w) => hasWord(text, w));
  });

  // lower-priority sector: only when it is in the HEADLINE (the AI's picks alone are not enough)
  const avoid = profile.avoid.filter((x) => itemInText(headline, x, industryWords));

  // countries: the signal's country (or region) covers one of the client's countries
  const places = standardPlaces(classification.country)
    .filter((p) => profile.places.some((cp) => placeCovers(p, cp)));

  const who = [...(selfNamed ? [profile.companyName] : []), ...named];
  const reasons = [];
  if (who.length) reasons.push(`names ${who.join(', ')}`);
  if (focus.length) reasons.push(`about ${focus.join(', ')}`);
  if (places.length) reasons.push(`in ${places.join(', ')}`);

  let level;
  if (who.length && (focus.length || places.length)) level = 'Critical';
  else if (who.length || (focus.length && places.length)) level = 'High';
  else if (focus.length || places.length) level = 'Medium';
  else level = 'Low';
  if (avoid.length && !who.length) {
    level = 'Low';
    reasons.push(`lower-priority sector: ${avoid.join(', ')}`);
  }
  return { impact_level: level, impact_reason: reasons.join('; ') || 'general industry news, not about the client focus or countries' };
};

// ── Policy & Risk: allowed values ───────────────────────────────────────────
// One general list for every industry. The AI may only pick from these; old or
// invented names are mapped below; news that is not a policy item is rejected.
const POLICY_CATEGORIES = [
  'New Law & Legislation', 'Regulation & Guidance', 'Consultation & Proposal', 'Compliance & Reporting',
  'Licensing & Approvals', 'Enforcement & Penalties', 'Product Safety & Standards', 'Trade, Tariffs & Customs',
  'Tax & Financial Rules', 'Data, Privacy & Technology', 'Environment & Sustainability', 'Labour & Employment',
  'Sanctions & Restrictions', 'Court Rulings & Litigation', 'Government Policy & Programmes',
];
const POLICY_CATEGORY_MAP = {
  'legislative development': 'New Law & Legislation', 'executive order': 'New Law & Legislation',
  'regulatory reform': 'New Law & Legislation', 'corporate & business laws': 'New Law & Legislation',
  'regulatory change': 'Regulation & Guidance', 'regulatory development': 'Regulation & Guidance',
  'regulatory guidance': 'Regulation & Guidance', 'regulatory risk': 'Regulation & Guidance',
  'other regulatory risk': 'Regulation & Guidance', 'stablecoin & crypto regulation': 'Regulation & Guidance',
  'payments system': 'Regulation & Guidance', 'infrastructure reform': 'Government Policy & Programmes',
  'healthcare regulation': 'Regulation & Guidance', 'life insurance': 'Regulation & Guidance',
  'cross-border regulation': 'Trade, Tariffs & Customs',
  'regulatory consultation': 'Consultation & Proposal', 'regulatory proposal': 'Consultation & Proposal',
  'compliance requirement': 'Compliance & Reporting', 'regulatory requirement': 'Compliance & Reporting',
  'aml & kyc compliance': 'Compliance & Reporting', 'regulatory filing': 'Compliance & Reporting',
  'capital requirements': 'Tax & Financial Rules', 'central bank directive': 'Tax & Financial Rules',
  'federal taxation': 'Tax & Financial Rules', 'consumer financial protection': 'Tax & Financial Rules',
  'licensing change': 'Licensing & Approvals', 'regulatory enforcement': 'Enforcement & Penalties',
  'trade & tariffs': 'Trade, Tariffs & Customs', 'sanctions & embargo': 'Sanctions & Restrictions',
  'data privacy & protection': 'Data, Privacy & Technology', 'cyber & tech risk': 'Data, Privacy & Technology',
  'environmental & climate regulation': 'Environment & Sustainability', 'labor & employment law': 'Labour & Employment',
  'litigation & legal risk': 'Court Rulings & Litigation', 'government policy announcement': 'Government Policy & Programmes',
};
// words in a category that mean "this is not a policy item at all"
const NOT_POLICY = /\b(merger|mergers|acquisition|acquisitions|funding|investment|earnings|partnership|product launch|launch|appointment)\b/i;
const POLICY_SOURCES = ['Regulatory Consultation', 'Regulatory Filing', 'Enforcement Action', 'Legislative Update',
  'Court Ruling', 'Central Bank Directive', 'News Report', 'Industry Advisory', 'Government Announcement'];
const POLICY_SOURCE_MAP = {
  'regulatory update': 'Government Announcement', 'regulatory directive': 'Government Announcement',
  'government policy announcement': 'Government Announcement', 'regulatory proposal': 'Regulatory Consultation',
};

/** Policy: checks category / source type / country. Returns the fixed classification, or not-relevant. */
const applyPolicyRules = (classification) => {
  if (!classification.is_relevant) return classification;
  const fixed = { ...classification };
  const cat = String(fixed.category || '').trim();
  const exact = POLICY_CATEGORIES.find((c) => sameItem(c, cat));
  if (exact) fixed.category = exact;
  else if (POLICY_CATEGORY_MAP[cat.toLowerCase()]) {
    console.log(`  [PolicyRules] category "${cat}" -> "${POLICY_CATEGORY_MAP[cat.toLowerCase()]}"`);
    fixed.category = POLICY_CATEGORY_MAP[cat.toLowerCase()];
  } else if (NOT_POLICY.test(cat)) {
    console.log(`  [PolicyRules] category "${cat}" is not a policy item -> not relevant`);
    return { ...fixed, is_relevant: false, reason: `Not a policy or regulatory item (AI said category "${cat}")` };
  } else {
    console.log(`  [PolicyRules] unknown category "${cat}" -> "Regulation & Guidance"`);
    fixed.category = 'Regulation & Guidance';
  }
  const src = String(fixed.source_type || '').trim();
  fixed.source_type = POLICY_SOURCES.find((x) => sameItem(x, src)) || POLICY_SOURCE_MAP[src.toLowerCase()] || 'News Report';
  fixed.country = standardPlaces(fixed.country).join(', ') || 'Unknown';
  return fixed;
};

// ── Sustainability Intelligence: allowed values ─────────────────────────────
// Same idea as Policy: the AI may only pick one of the 11 tabs. A close name is
// mapped; anything else is NOT saved (it would not show in any tab).
const SUSTAINABILITY_CATEGORIES = [
  'Climate & Emissions', 'Energy Transition', 'Water Management', 'Waste Management',
  'Biodiversity & Nature', 'Sustainable Supply Chains', 'Workforce Sustainability',
  'Social Impact', 'Sustainable Innovation', 'Green Investments', 'ESG Governance',
];
const SUSTAINABILITY_CATEGORY_MAP = {
  'climate': 'Climate & Emissions', 'emissions': 'Climate & Emissions', 'climate change': 'Climate & Emissions',
  'carbon': 'Climate & Emissions', 'climate and carbon': 'Climate & Emissions',
  'energy': 'Energy Transition', 'renewable energy': 'Energy Transition', 'clean energy': 'Energy Transition',
  'energy efficiency': 'Energy Transition',
  'water': 'Water Management', 'water use': 'Water Management',
  'waste': 'Waste Management', 'packaging': 'Waste Management', 'recycling': 'Waste Management',
  'circular economy': 'Waste Management', 'packaging and plastics': 'Waste Management',
  'biodiversity': 'Biodiversity & Nature', 'nature': 'Biodiversity & Nature', 'deforestation': 'Biodiversity & Nature',
  'supply chain': 'Sustainable Supply Chains', 'supply chains': 'Sustainable Supply Chains',
  'sustainable supply chain': 'Sustainable Supply Chains', 'responsible sourcing': 'Sustainable Supply Chains',
  'workforce': 'Workforce Sustainability', 'labor': 'Workforce Sustainability', 'labor rights': 'Workforce Sustainability',
  'community': 'Social Impact', 'human rights': 'Social Impact', 'just transition': 'Social Impact',
  'innovation': 'Sustainable Innovation', 'sustainable innovations': 'Sustainable Innovation', 'green technology': 'Sustainable Innovation',
  'green investment': 'Green Investments', 'green finance': 'Green Investments', 'sustainable finance': 'Green Investments',
  'esg': 'ESG Governance', 'governance': 'ESG Governance', 'esg and governance': 'ESG Governance',
};
// same source types as Policy, plus four for standards, industry commitments, company news and reports
const SUSTAINABILITY_SOURCES = [...POLICY_SOURCES, 'Standard or Framework', 'Industry Initiative', 'Company Announcement', 'Research or Report'];

/** Sustainability: checks category / source type / country. Returns the fixed classification, or not-relevant. */
const applySustainabilityRules = (classification) => {
  if (!classification.is_relevant) return classification;
  const fixed = { ...classification };
  const cat = String(fixed.category || '').trim();
  const mapped = SUSTAINABILITY_CATEGORIES.find((c) => sameItem(c, cat)) || SUSTAINABILITY_CATEGORY_MAP[plain(cat)];
  if (!mapped) {
    console.log(`  [SustainabilityRules] category "${cat}" is not one of the 11 sustainability categories -> not relevant`);
    return { ...fixed, is_relevant: false, reason: `Not one of the 11 sustainability categories (AI said category "${cat}")` };
  }
  if (mapped !== cat) console.log(`  [SustainabilityRules] category "${cat}" -> "${mapped}"`);
  fixed.category = mapped;
  const src = String(fixed.source_type || '').trim();
  fixed.source_type = SUSTAINABILITY_SOURCES.find((x) => sameItem(x, src)) || POLICY_SOURCE_MAP[src.toLowerCase()] || 'News Report';
  fixed.country = standardPlaces(fixed.country).join(', ') || 'Unknown';
  return fixed;
};

// ── Fill prompt placeholders ─────────────────────────────────────────────────
// CHANGED: now accepts clientContext (optional) — inserted wherever the
// prompt template has a {client_context} placeholder. Prompts that don't
// have this placeholder (like Policy & Risk) are unaffected.
const fillPromptTemplate = (template, industry, title, text, clientContext = null, monitoringScope = null) => {
  const truncatedText = (text || '').slice(0, TEXT_TRUNCATE_LENGTH);
  const contextText = clientContext || 'No specific client context available. Use industry-level reasoning only.';
  const scopeText = monitoringScope || 'No monitoring scope configured.';
  // (functions, not strings: a "$&" or "$'" inside an article would otherwise be
  //  read by JavaScript as "copy part of the prompt here")
  return template
    .replace(/{industry}/g, () => industry)
    .replace(/{title}/g, () => title || '')
    .replace(/{text}/g, () => truncatedText)
    .replace(/{client_context}/g, () => contextText)
    .replace(/{monitoring_scope}/g, () => scopeText);
};

// ── Clean raw article text before synthesis ──────────────────────────────────
const cleanArticleText = (text) => {
  if (!text) return '';
  return text
    .replace(/https?:\/\/[^\s]+/g, '')
    .replace(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g, '')
    .replace(/^.{1,30}$/gm, '')
    .replace(/share\s+on\s+(twitter|facebook|linkedin|whatsapp|email)/gi, '')
    .replace(/(tweet|retweet|like|follow|subscribe|sign up|log in|sign in|register)/gi, '')
    .replace(/we use cookies.{0,200}/gi, '')
    .replace(/privacy policy.{0,100}/gi, '')
    .replace(/(read more|click here|learn more|find out more|see more|view more).{0,50}/gi, '')
    .replace(/\[image[^\]]*\]/gi, '')
    .replace(/caption:.{0,100}/gi, '')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/[ \t]{2,}/g, ' ')
    .trim();
};

// Removes markdown and the "Title:" label: "**Title:** Saudi Arabia Tightens..." -> "Saudi Arabia Tightens..."
const cleanTitle = (line) => {
  const t = String(line || '')
    .replace(/^\s*(\d{1,2}[.)]\s+)?[\s#>*_-]*/, '')   // leading list number ("1. "), markdown, bullets
    .replace(/^(\*\*|__)?\s*title\s*:\s*(\*\*|__)?/i, '')
    .replace(/[*_#`]+/g, '')
    .replace(/^["'“‘\s]+|["'”’\s]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return t.length >= 5 ? t : null;
};

// ── Synthesize article into LLM's own words ──────────────────────────────────
// Returns { title, body } — both in LLM's own words, no raw text anywhere.
const synthesizeContent = async (article, classification) => {
  try {
    const cleanedText = cleanArticleText(article.text || '');
    const promptTemplate = await getSynthesisPromptTemplate();
    const userPrompt = promptTemplate
      .replace(/{title}/g, () => article.title || '')
      .replace(/{text}/g, () => cleanedText.slice(0, TEXT_TRUNCATE_LENGTH));

    const synthesized = await callLLM([
      { role: 'user', content: userPrompt },   // CHANGED: the whole instruction is the prompt row article_synthesis_v1
    ], { temperature: 0.3, max_tokens: 1500, timeout: 180000 });
    const lines = String(synthesized || '').split('\n').filter(l => l.trim() !== '');
    // The title line can come as "Title: X", "**Title:** X", "## Title: X", "1. **Title: X**"...
    // Take the first line that says "Title:" (within the first 3 lines), else the first line.
    let titleIdx = lines.slice(0, 3).findIndex((l) => /title\s*:/i.test(l));
    if (titleIdx === -1) titleIdx = 0;
    const titleLine = cleanTitle(lines[titleIdx] || '');
    const bodyText = lines.filter((_, i) => i !== titleIdx).join('\n').trim();
    console.log(`  [Synthesize] Title: "${titleLine}" | Body: ${bodyText.length} chars`);
    return { title: titleLine, body: bodyText };

  } catch (err) {
    console.log(`  [Synthesize] Failed, falling back to summary: ${err.message}`);
    return { title: null, body: classification.summary || '' };
  }
};

// ── INDUSTRY CHECK (runs BEFORE the module prompt) ───────────────────────────
// The module prompts ask many questions at once, and the small model often lets an article through
// because it is about funding / AI / a regulation in general, even when it has nothing to do with the
// client's industry. This is ONE short, separate question: "is this article about the client's industry?"
// "No" -> the article is rejected here and never reaches the module prompt.
// Uses ONLY the client's industry (admin console) - strictly about that industry, nothing hardcoded.
// Prompt: prompts.id = 'industry_gate_v1' (database only - no copy in the code). If that row is missing or
// switched off, the check is skipped (the article is NOT blocked) and the log says so.
// Switch off with INDUSTRY_GATE=off. If the check itself fails (AI error), the article is NOT blocked.
const getIndustryGatePrompt = () => require('./promptStore').getPrompt('industry_gate_v1');

/** @returns {Promise<{pass: boolean, reason: string, main_industry?: string}>} */
const checkIndustry = async (article, industry, clientId) => {
  if (String(process.env.INDUSTRY_GATE || 'on').toLowerCase() === 'off' || !industry || /^general$/i.test(industry)) {
    return { pass: true, reason: 'industry check off' };
  }
  try {
    const tpl = await getIndustryGatePrompt();
    if (!tpl) return { pass: true, reason: 'industry check off (prompt industry_gate_v1 missing)' };
    const prompt = tpl
      .replace(/{industry}/g, industry)
      .replace(/{title}/g, () => article.title || '')
      .replace(/{text}/g, () => cleanArticleText(article.text || '').slice(0, 2500));
    const raw = await callLLM([
      { role: 'system', content: 'You are a strict classifier. You only respond with valid JSON, nothing else.' },
      { role: 'user', content: prompt },
    ], { temperature: 0, max_tokens: 150, timeout: 60000 });
    const m = String(raw || '').match(/\{[\s\S]*\}/);
    const parsed = m ? JSON.parse(m[0].replace(/[\u0000-\u001F]+/g, ' ')) : null;
    if (!parsed || typeof parsed.about_industry === 'undefined') return { pass: true, reason: 'industry check gave no answer' };
    let yes = parsed.about_industry === true || /^(true|yes)$/i.test(String(parsed.about_industry));
    const reason = String(parsed.reason || '').slice(0, 300);
    // SAFETY NET: the AI sometimes says NO while its own answer says the article IS about this industry
    // ("it is about: Regulation - the regulation of the cosmetics industry"). A subject (regulation, law, technology)
    // is not an industry. If the AI's own words name this industry and do not say "not", the article passes.
    if (!yes) {
      const stem = String(industry).toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').trim().replace(/(ies|s)$/, '');
      const said = (t) => stem.length >= 3 && String(t || '').toLowerCase().includes(stem);
      const negated = /\b(not|no|isn't|rather than|instead of|unrelated|nothing|only (briefly|in passing|once)|in passing)\b/i.test(reason);
      const mainIsSubject = /^(regulat\w*|law|legal|polic\w*|compliance|government|legislation|technology|tech|ai|finance|financial|business|economy|general|news|trade|safety|health and safety)$/i.test(String(parsed.main_industry || '').trim());
      if (said(parsed.main_industry) || (mainIsSubject && said(reason) && !negated)) {
        yes = true;
        console.log(`  [IndustryCheck] AI said NO but its own answer names the ${industry} industry - kept ("${reason.slice(0, 120)}")`);
      }
    }
    return { pass: yes, reason, main_industry: parsed.main_industry };
  } catch (e) {
    return { pass: true, reason: `industry check failed (${e.message}) - not blocked` };
  }
};

// Only a real yes counts. The small AI sometimes writes "false" as text, and
// Boolean("false") is true in JavaScript, so a NO used to be read as a YES.
const isYes = (v) => v === true || /^(true|yes)$/i.test(String(v == null ? '' : v).trim());

// ── Call LM Studio for relevance classification + signal extraction ──────────
// CHANGED: now accepts clientContext, passed through to fillPromptTemplate
const classifyArticle = async (promptTemplate, industry, article, clientContext = null, moduleId = null, monitoringScope = null) => {
  const prompt = fillPromptTemplate(promptTemplate, industry, article.title, article.text, clientContext, monitoringScope);

  try {
    const rawContent = await callLLM([
      { role: 'system', content: 'You are a strict, precise classification assistant. You only respond with valid JSON, nothing else.' },
      { role: 'user', content: prompt },
    ], { temperature: 0.1, max_tokens: 2000, timeout: 180000 });
    let cleaned = rawContent.replace(/^```json\s*/i, '').replace(/^```\s*/i, '').replace(/```\s*$/i, '').trim();

    // NEW: find the first balanced {...} object by counting braces,
    // instead of guessing with regex. Handles both a missing closing
    // brace (truncation) and an extra stray brace (model over-closing).
    const firstBrace = cleaned.indexOf('{');
    if (firstBrace !== -1) {
      let depth = 0;
      let endIndex = -1;
      for (let i = firstBrace; i < cleaned.length; i++) {
        if (cleaned[i] === '{') depth++;
        else if (cleaned[i] === '}') {
          depth--;
          if (depth === 0) {
            endIndex = i;
            break;
          }
        }
      }
      if (endIndex !== -1) {
        cleaned = cleaned.slice(firstBrace, endIndex + 1);
      }
    }

    // NEW: sanitize BEFORE any parse attempt — fixes bad unicode escapes
    // (e.g. \u00cs where 's' isn't valid hex) and raw control characters
    // (literal newlines/tabs the model puts inside string values, which
    // JSON doesn't allow unescaped)
    cleaned = cleaned
      .replace(/\\u(?![0-9a-fA-F]{4})/g, '')      // strip malformed \u escapes
      .replace(/[\u0000-\u001F]+/g, ' ')           // replace raw control chars with a space
      .replace(/\]"\s*\}/g, ']}')                  // NEW: strip stray quote between closing ] and final }
      .replace(/"\s*\}\s*\}/g, '"}');              // NEW: strip stray extra } if doubled at the very end

    let parsed;
    try {
      parsed = JSON.parse(cleaned);
    } catch (parseErr) {
      // NEW: fix the "\"value\"" pattern -- some LLM responses wrap individual
      // field values in escaped quotes (\") instead of normal quotes ("),
      // even though the rest of the JSON object is fine. This shows up most
      // on longer fields like "summary" and "business_impact".
      try {
        const unescaped = cleaned.replace(/\\"/g, '"');
        parsed = JSON.parse(unescaped);
      } catch (unescapeErr) {
        // Fall back to your existing repair attempt
        try {
          const repaired = cleaned.replace(
            /"(reason|country|summary|signal_title|category|impact_level|source_type)"\s*:\s*"((?:[^"\\]|\\.)*)"/g,
            (match, key, value) => `"${key}": "${value}"`
          );
          parsed = JSON.parse(repaired);
        } catch (repairErr) {
          // NEW: last resort — try to repair truncated JSON by closing
          // any unclosed strings/arrays/objects. Handles cases where the
          // model ran out of tokens mid-response before finishing.
          try {
            let repaired2 = cleaned;
            const quoteCount = (repaired2.match(/(?<!\\)"/g) || []).length;
            if (quoteCount % 2 !== 0) repaired2 += '"';
            const openBrackets = (repaired2.match(/\[/g) || []).length;
            const closeBrackets = (repaired2.match(/\]/g) || []).length;
            for (let i = 0; i < openBrackets - closeBrackets; i++) repaired2 += ']';
            const openBraces = (repaired2.match(/\{/g) || []).length;
            const closeBraces = (repaired2.match(/\}/g) || []).length;
            for (let i = 0; i < openBraces - closeBraces; i++) repaired2 += '}';
            parsed = JSON.parse(repaired2);
            console.log(`      [Repaired truncated JSON]`);
          } catch (finalErr) {
            console.log(`      Raw response was: ${rawContent}`);
            throw parseErr;
          }
        }
      }
    }


    if (moduleId === FORWARD_OUTLOOK_MODULE_ID) {
      return {
        is_relevant: isYes(parsed.is_relevant),
        reason: parsed.reason || 'No reason provided',
        signal_title: parsed.signal_title || article.title,
        signal_type: parsed.signal_type || 'Innovation',
        organization: parsed.organization || 'Unknown',
        sector: parsed.sector || 'Technology',
        horizon_estimate: parsed.horizon_estimate || 'mid_term',
        summary: parsed.summary || '',
      };
    }

    if (moduleId === MARKET_DYNAMICS_MODULE_ID) {
      return {
        is_relevant: isYes(parsed.is_relevant),
        reason: parsed.reason || 'No reason provided',
        topic_summary: parsed.topic_summary || null,
        signal_number: Number.isInteger(parsed.signal_number) ? parsed.signal_number : 0,
        category: parsed.category || null,
        country: parsed.country || 'Global',
        organization: parsed.organization || 'Unknown',
        signal_title: parsed.signal_title || article.title,
        summary: parsed.summary || '',
      };
    }

    const asList = (v) => (Array.isArray(v) ? v : (v ? [v] : [])).map((x) => String(x || '').trim()).filter(Boolean);
    return {
      is_relevant: isYes(parsed.is_relevant),
      reason: parsed.reason || 'No reason provided',
      signal_title: parsed.signal_title || article.title,
      category: parsed.category || null,
      source_type: parsed.source_type || null,
      country: parsed.country || 'Unknown',
      summary: parsed.summary || '',
      business_impact: Array.isArray(parsed.business_impact) ? parsed.business_impact : [],
      // the AI's picks from the client's own lists (checked by code before use)
      competitors_named: asList(parsed.competitors_named),
      focus_matches: asList(parsed.focus_matches),
      avoid_matches: asList(parsed.avoid_matches), is_official_rule: isYes(parsed.is_official_rule),
    };

  } catch (err) {
    console.log(`  [!] LLM classification failed for "${article.title}": ${err.message}`);

    if (moduleId === FORWARD_OUTLOOK_MODULE_ID) {
      return {
        is_relevant: false,
        technical_failure: true,
        reason: `Classification failed: ${err.message}`,
        signal_title: article.title,
        signal_type: 'Innovation',
        organization: 'Unknown',
        sector: 'Technology',
        horizon_estimate: 'mid_term',
        summary: '',
      };
    }

    if (moduleId === MARKET_DYNAMICS_MODULE_ID) {
      return {
        is_relevant: false,
        technical_failure: true,
        reason: `Classification failed: ${err.message}`,
        signal_number: 0,
        category: null,
        country: 'Global',
        organization: 'Unknown',
        signal_title: article.title,
        summary: '',
      };
    }

    return {
      is_relevant: false,
      technical_failure: true,
      reason: `Classification failed: ${err.message}`,
      signal_title: article.title,
      category: 'Other Regulatory Risk',
      impact_level: 'Low',
      source_type: 'News Report',
      country: 'Unknown',
      summary: '',
      business_impact: [],
    };
  }
};

// ── Chunk text ───────────────────────────────────────────────────────────────
const chunkText = (text, chunkSize = CHUNK_SIZE, overlap = CHUNK_OVERLAP) => {
  if (!text) return [];
  const words = text.split(/\s+/);
  const chunks = [];
  let start = 0;
  while (start < words.length) {
    const end = start + chunkSize;
    chunks.push(words.slice(start, end).join(' '));
    start += chunkSize - overlap;
  }
  return chunks;
};

// ── Ensure Qdrant collection exists ─────────────────────────────────────────
const setupPolicyCollection = async () => {
  const collections = await qdrant.getCollections();
  const exists = collections.collections.some(c => c.name === POLICY_COLLECTION);
  if (!exists) {
    await qdrant.createCollection(POLICY_COLLECTION, {
      vectors: { size: VECTOR_SIZE, distance: 'Cosine' },
    });
    console.log(`[LLMProcessor] Created Qdrant collection '${POLICY_COLLECTION}'`);
  }

  // Always ensure indexes exist — safe to call even if they already exist
  const indexFields = ['article_id', 'client_id', 'industry', 'module_id'];
  for (const field of indexFields) {
    try {
      await qdrant.createPayloadIndex(POLICY_COLLECTION, {
        field_name: field,
        field_schema: 'keyword',
      });
    } catch (err) {
      if (!err.message.includes('already exists')) {
        console.log(`[LLMProcessor] Index note for '${field}': ${err.message}`);
      }
    }
  }
};

// ─────────────────────────────────────────────────────────────────────────
// Post-synthesis duplicate check.
//
// After the LLM rewrites an article into its own words, syndicated copies
// of the same PR converge on the same synthesized title. If a non-duplicate
// signal with that title already exists for the same (client, module,
// submodule) within the dedup window, this article is a duplicate and the
// caller skips storage.
//
// Non-destructive: on any error, returns { isDuplicate: false } and the
// normal flow continues unchanged.
// ─────────────────────────────────────────────────────────────────────────
const DEDUP_WINDOW_DAYS = Number(process.env.SIGNAL_DEDUP_WINDOW_DAYS) || 90;

async function findExistingSignalBySynthesizedTitle(synthesizedTitle, clientId, moduleId) {
  // FIXED: this used to look only inside ONE sub-search and compared the rewritten
  // title with signal_title, which (for Policy and Forward Outlook) holds a DIFFERENT
  // title - so it almost never matched, and 3 sub-searches saved the same news 3 times.
  // Now: the whole module, compared with the rewritten titles (policy_articles_full.title).
  if (!synthesizedTitle || typeof synthesizedTitle !== 'string') return { isDuplicate: false };
  const title = synthesizedTitle.trim();
  if (title.length < 5) return { isDuplicate: false };

  const cutoffIso = new Date(Date.now() - DEDUP_WINDOW_DAYS * 24 * 60 * 60 * 1000).toISOString();
  const exactPattern = title.replace(/[\\%_]/g, (c) => `\\${c}`);   // ilike, but no wildcards

  try {
    const { data, error } = await supabase
      .from('policy_articles_full')
      .select('article_id, title, created_at')
      .eq('client_id', clientId)
      .eq('module_id', moduleId)
      .ilike('title', exactPattern)        // case-insensitive exact match
      .gte('created_at', cutoffIso)
      .order('created_at', { ascending: true })
      .limit(1)
      .maybeSingle();

    if (error) {
      console.log(`  [SynthesizedDedup] lookup error (non-fatal): ${error.message}`);
      return { isDuplicate: false };
    }
    if (data && data.article_id) {
      return { isDuplicate: true, existingSignalId: data.article_id, existingSignalTable: 'policy_articles_full' };
    }
    return { isDuplicate: false };
  } catch (err) {
    console.log(`  [SynthesizedDedup] lookup threw (non-fatal): ${err.message}`);
    return { isDuplicate: false };
  }
}

// All-or-nothing saving: if any part of saving an article fails, remove every
// part already saved (Qdrant text + Supabase rows) and throw, so the article is
// logged as failed and tried again on the next run. Before, errors were only
// printed and the article was marked done -> text in Qdrant with no signal.
const undoSave = async (articleId, signalTable) => {
  try {
    await qdrant.delete(POLICY_COLLECTION, { wait: true, filter: { must: [{ key: 'article_id', match: { value: articleId } }] } });
  } catch (e) { console.error(`  [Storage] undo: could not remove Qdrant text for ${articleId}: ${e.message}`); }
  for (const table of ['policy_articles_metadata', 'policy_articles_full', signalTable].filter(Boolean)) {
    const { error } = await supabase.from(table).delete().eq('article_id', articleId);
    if (error) console.error(`  [Storage] undo: could not remove ${table} row for ${articleId}: ${error.message}`);
  }
};

// ── Same event already saved? (Policy, no AI) ────────────────────────────────
// Two websites often tell the same event with very different headlines
// ("Strict action will be taken...": Delhi Health Minister / Delhi Raids Crack Down on
// Unlicensed Cosmetic Units). The topic check cannot see it, but the AI's own short titles
// are clean and alike ("Delhi Government Cracks Down on Unlicensed Cosmetic Manufacturing" /
// "Delhi Raids Unlicensed Cosmetic Manufacturing Units").
// So: compare the new signal title with the signals saved for this client + module in the
// signals PUBLISHED within SAME_EVENT_DAYS days of this one (copies of one event come out within
// days; the same topic months apart is new news - 16 Nov dry run: "Madras HC rejects plea" vs
// "Madras HC orders labels", "Omnibus Act IX" vs "Omnibus 2"), only those in the SAME country, with the same word rule as the
// topic check, in its STRICT form: action words count (Extends / Mandates / Delays say what
// happened), at least 3 specific words shared and 50%+, no different numbers.
// Runs BEFORE the rewrite, so a duplicate costs no extra AI call.
const SAME_EVENT_DAYS = Number(process.env.SAME_EVENT_DAYS) || 7;
const SAME_EVENT_MAX_AI = 2;   // AI questions per article, at most

// ── "Same event?" final yes/no by the AI (asked ONLY when the words already say "same") ──
// The word rule cannot see that "Mills County approves solar permit" and "Kings County approves
// solar permit" are two different events (16 Nov dry run: about 1 in 6 word matches). One tiny
// yes/no question settles it. When it is a real copy the rewrite call is skipped, so the cost is
// about the same as before. If the AI fails or is unsure: NOT the same (the article is kept).
// Prompt: prompts.id = 'same_event_check_v1' (database only - no copy in the code). If that row is missing or
// switched off, the check is skipped: the article is kept.
const getSameEventPrompt = () => require('./promptStore').getPrompt('same_event_check_v1');

/** @returns {Promise<{same: boolean, reason: string, failed?: boolean}>} */
const isSameEvent = async (a, b) => {
  try {
    const tpl = await getSameEventPrompt();
    if (!tpl) return { same: false, reason: 'prompt same_event_check_v1 missing', failed: true };
    const cut = (t) => String(t || '').replace(/\s+/g, ' ').trim().slice(0, 600);
    const prompt = tpl
      .replace(/{title_a}/g, () => cut(a.title)).replace(/{summary_a}/g, () => cut(a.summary))
      .replace(/{title_b}/g, () => cut(b.title)).replace(/{summary_b}/g, () => cut(b.summary));
    const raw = await callLLM([
      { role: 'system', content: 'You are a strict classifier. You only respond with valid JSON, nothing else.' },
      { role: 'user', content: prompt },
    ], { temperature: 0, max_tokens: 80, timeout: 60000 });
    const m = String(raw || '').match(/\{[\s\S]*\}/);
    const parsed = m ? JSON.parse(m[0].replace(/[\u0000-\u001F]+/g, ' ')) : null;
    if (!parsed || typeof parsed.same === 'undefined') return { same: false, reason: 'AI gave no answer', failed: true };
    return { same: isYes(parsed.same), reason: String(parsed.reason || '').slice(0, 200) };
  } catch (e) {
    return { same: false, reason: `AI check failed (${e.message})`, failed: true };
  }
};
// Where each module keeps its signals (the same check works for Policy and Market Dynamics)
const SIGNAL_TABLES = {
  [POLICY_MODULE_ID]: { table: 'policy_signals', dateCol: 'source_published_date', globalCounts: false },
  [SUSTAINABILITY_MODULE_ID]: { table: 'sustainability_signals', dateCol: 'source_published_date', globalCounts: false },   // NEW
  // Market Dynamics: most signals are "Global" (company and market news), so Global counts as a place there
  [MARKET_DYNAMICS_MODULE_ID]: { table: 'market_dynamics_signals', dateCol: 'published_date', globalCounts: true },
  // Forward Outlook signals have no country: every signal counts as "Global"
  [FORWARD_OUTLOOK_MODULE_ID]: { table: 'trend_signals', dateCol: 'source_published_date', globalCounts: true, noCountry: true },
};
async function findSameEventSignal(classification, clientId, moduleId, industry, article = {}) {
  const where = md2On(moduleId) ? { ...SIGNAL_TABLES[moduleId], table: require('./marketDynamics/tables').SIGNALS } : SIGNAL_TABLES[moduleId];   // NEW: MD_V2 signals table comes from modules/marketDynamics/tables.js
  if (!where) return null;
  const title = String(classification.signal_title || '').trim();
  let myPlaces = standardPlaces(classification.country).filter((p) => p !== 'Unknown' && p !== 'Global');
  if (!myPlaces.length && where.globalCounts) myPlaces = ['Global'];
  if (!title || !myPlaces.length) return null;   // no country: cannot be sure, keep it
  try {
    const myDay = new Date(article.publishedDate || Date.now()).getTime() / 864e5;
    const since = new Date(Date.now() - 90 * 864e5).toISOString();
    const { data, error } = await supabase.from(where.table)
      .select(`article_id, signal_title, summary, ${where.noCountry ? '' : 'country, '}${where.dateCol}, created_at`)
      .eq('client_id', clientId).eq('module_id', moduleId)
      .gte('created_at', since).order('created_at', { ascending: false }).limit(500);
    if (error) { console.log(`  [SameEvent] lookup error (non-fatal): ${error.message}`); return null; }
    const industryWords = new Set(plain(industry || '').split(' ').filter(Boolean).flatMap((w) => [w, w.replace(/s$/, '')]));
    let asked = 0;
    for (const row of data || []) {
      const theirDay = new Date(row[where.dateCol] || row.created_at).getTime() / 864e5;
      if (Number.isFinite(myDay) && Number.isFinite(theirDay) && Math.abs(myDay - theirDay) > SAME_EVENT_DAYS) continue;
      let theirPlaces = standardPlaces(row.country);
      if (where.globalCounts && !theirPlaces.filter((p) => p !== 'Unknown').length) theirPlaces = ['Global'];
      if (!myPlaces.some((p) => theirPlaces.includes(p))) continue;
      const h = compareHeadlines(title, row.signal_title, industryWords, { strict: true });
      if (h.same) {
        if (asked >= SAME_EVENT_MAX_AI) break;
        asked++;
        const ai = await isSameEvent({ title, summary: classification.summary }, { title: row.signal_title, summary: row.summary });
        console.log(`  [SameEvent] "${title}" ~ "${row.signal_title}" (words: ${h.shared.join(', ')}) -> AI: ${ai.same ? 'SAME' : 'DIFFERENT'} (${ai.reason})`);
        if (ai.same) return row;
      }
    }
  } catch (e) {
    console.log(`  [SameEvent] check failed (non-fatal): ${e.message}`);
  }
  return null;
}

// ── Store relevant article ───────────────────────────────────────────────────
// CHANGED: now takes moduleId and submoduleId, tags every insert + Qdrant payload with them
// 26 Dec (Govind, slide 13): an article uploaded as a custom source has no search prompt (sub-tab) of its own:
// it is saved under the sub-tab of the signal the AI picked. Fetched news: exactly as before (the prompt's sub-tab).
const subTabOf = (article, classification, submoduleId) =>
  (article && article.fromUpload && classification && classification.submodule_id ? classification.submodule_id : submoduleId);
const storeRelevantArticle = async (article, classification, clientId, industry, jobId, moduleId, submoduleId) => {
  submoduleId = subTabOf(article, classification, submoduleId);
  console.log('moduleId being inserted:', JSON.stringify(moduleId), 'length:', moduleId ? moduleId.length : 'N/A');

  // Step 0 (Policy + Market Dynamics + Forward Outlook) — the same event saved already under another headline?
  // (word rule; the AI is asked only when the words already match)
  if (SIGNAL_TABLES[moduleId]) {
    const same = await findSameEventSignal(classification, clientId, moduleId, industry, article);
    if (same) return { skipped: true, duplicateOf: same.article_id, synthesizedTitle: classification.signal_title };
  }

  // Step 1 — Synthesize content into LLM's own words
  // NEVER store raw copyrighted article text anywhere
  const synthesized = await synthesizeContent(article, classification);
  const synthesizedTitle = synthesized.title || classification.signal_title;
  const contentToChunk = synthesized.body || classification.summary || '';
  const chunks = chunkText(contentToChunk);
  const articleId = uuidv4();

    // ── Post-synthesis duplicate check ──────────────────────────────────
  // Runs AFTER synthesis (so we get the canonical semantic title) and
  // BEFORE any storage (so we don't leave orphan rows in Qdrant or
  // Supabase). If a non-duplicate signal with this synthesized title
  // already exists, this article is a syndicated copy — skip storage.
  const dupCheck = await findExistingSignalBySynthesizedTitle(synthesizedTitle, clientId, moduleId);
  if (dupCheck.isDuplicate) {
    console.log(`  [SynthesizedDedup] SKIP: "${synthesizedTitle}" already stored as ${dupCheck.existingSignalTable}/${dupCheck.existingSignalId}`);
    return { skipped: true, duplicateOf: dupCheck.existingSignalId, synthesizedTitle };
  }

  // Step 2 — Chunk synthesized body and store in Qdrant
  const points = [];
  for (let i = 0; i < chunks.length; i++) {
    const vector = await retryWithBackoff(() => embedText(chunks[i]), `embed chunk ${i}`);
    points.push({
      id: uuidv4(),
      vector,
      payload: {
        article_id: articleId,
        client_id: clientId,
        industry,
        title: synthesizedTitle,
        url: article.url,
        chunk_index: i,
        chunk_text: chunks[i],
        published_date: article.publishedDate,
        module_id: moduleId,       // CHANGED: new
        submodule_id: submoduleId, // CHANGED: new
      },
    });
  }

  if (points.length > 0) {
    await retryWithBackoff(() => qdrant.upsert(POLICY_COLLECTION, { points }), 'Qdrant upsert');
  }

  // Step 3 — Store metadata in Supabase (synthesized title, no raw text)
  const { error: metaError } = await supabase.from('policy_articles_metadata').insert({
    article_id: articleId,
    client_id: clientId,
    industry,
    title: synthesizedTitle,
    article_url: article.url,
    published_date: article.publishedDate || new Date().toISOString(),
    location: classification.country,
    is_relevant: true,
    relevance_reason: classification.reason,
    module_id: moduleId,       // CHANGED: new
    submodule_id: submoduleId, // CHANGED: new
  });
  if (metaError) {
    await undoSave(articleId);
    throw new Error(`save failed (policy_articles_metadata): ${metaError.message}`);
  }

  // Step 4 — Store synthesized content in Supabase (no raw original text)
  const { error: fullError } = await supabase.from('policy_articles_full').insert({
    article_id: articleId,
    client_id: clientId,
    industry,
    title: synthesizedTitle,
    url: article.url,
    published_date: article.publishedDate || new Date().toISOString(),
    author: article.author,
    full_text: contentToChunk,
    is_relevant: true,
    relevance_reason: classification.reason,
    location: classification.country,
    chunk_count: chunks.length,
    qdrant_collection_name: POLICY_COLLECTION,
    job_id: jobId,
    module_id: moduleId,       // CHANGED: new
    submodule_id: submoduleId, // CHANGED: new
  });
  if (fullError) {
    await undoSave(articleId);
    throw new Error(`save failed (policy_articles_full): ${fullError.message}`);
  }

  // Step 4.5 — Market Dynamics branches off here entirely: instead of a
  // policy_signals row, it stores the individual article as a
  // market_dynamics_signals row (full audit trail — title, org, date,
  // source), then creates/enriches the market_insights card, then links
  // the two together.
  if (moduleId === MARKET_DYNAMICS_MODULE_ID && md2On(moduleId)) {
    // NEW: MD_V2 saves the signal on a card (tables in modules/marketDynamics/tables.js) (modules/marketDynamics/saveCard.js)
    const md2 = await require('./marketDynamics').save({ article, classification, clientId, moduleId, industry, articleId });
    if (md2.status === 'created' || md2.status === 'enriched') return { stored: true, chunks: chunks.length };
    await undoSave(articleId);
    if (md2.status === 'duplicate') return { skipped: true, duplicateOf: 'the same news link (already saved)', synthesizedTitle };
    throw new Error(`save failed (market dynamics v2): ${md2.reason}`);
  }
  if (moduleId === MARKET_DYNAMICS_MODULE_ID) {
    // CHANGED: a failed signal row or card is no longer "saved anyway" (that left signals with no card
    // and cards without their article). Any failure undoes the whole article and it is retried next run.
    let signalRow = null;
    try {
      const { enrichOrCreateInsight } = require('./marketInsights');

      const { data: inserted, error: sigError } = await supabase
        .from('market_dynamics_signals')
        .insert({
          article_id: articleId,
          client_id: clientId,
          module_id: moduleId,
          submodule_id: classification.submodule_id,
          signal_id: classification.signal_id,
          signal_title: synthesizedTitle,
          summary: classification.summary || contentToChunk.slice(0, 300),
          organization: classification.organization || 'Unknown',
          category: classification.category,
          country: standardPlaces(classification.country).join(', ') || 'Global',   // CHANGED: one way of writing countries
          source_url: article.url,
          published_date: article.publishedDate || new Date().toISOString(),
        })
        .select()
        .single();
      if (sigError || !inserted) throw new Error(`market_dynamics_signals: ${sigError ? sigError.message : 'no row returned'}`);
      signalRow = inserted;

      const result = await enrichOrCreateInsight(
        clientId,
        moduleId,
        classification.submodule_id,
        classification.signal_id,
        articleId,
        contentToChunk,
        industry,
        classification.organization,
        { title: classification.signal_title, summary: classification.summary }
      );

      if (!result || !result.insightId) throw new Error(`card not saved: ${(result && result.error) || 'unknown error'}`);
      const { error: linkError } = await supabase.from('market_dynamics_signals').update({ insight_id: result.insightId }).eq('id', signalRow.id);
      if (linkError) throw new Error(`linking signal to card: ${linkError.message}`);
    } catch (mdErr) {
      console.error(`  [MarketDynamics] save failed for "${article.title}": ${mdErr.message} - undoing, it is tried again next run`);
      try { await require('./marketInsights').undoInsightMember(articleId); } catch (e) { console.error(`  [MarketDynamics] undo card member: ${e.message}`); }
      await undoSave(articleId, 'market_dynamics_signals');
      throw new Error(`save failed (market dynamics): ${mdErr.message}`);
    }
    return { stored: true, chunks: chunks.length };
  }

  // Step 5 — Store structured signal for frontend
  const signalInsert = {
    article_id: articleId,
    client_id: clientId,
    industry,
    source_article_url: article.url,
    source_published_date: article.publishedDate || new Date().toISOString(),
    signal_title: classification.signal_title,
    summary: classification.summary,
    job_id: jobId,
    module_id: moduleId,
    submodule_id: submoduleId,
  };

  if (moduleId === FORWARD_OUTLOOK_MODULE_ID) {
    signalInsert.signal_type = classification.signal_type;
    signalInsert.organization = classification.organization;
    signalInsert.sector = classification.sector;
    signalInsert.horizon_estimate = classification.horizon_estimate;
  } else {
    signalInsert.category = classification.category;
    signalInsert.impact_level = classification.impact_level;
    if (classification.impact_reason) signalInsert.impact_reason = classification.impact_reason;
    signalInsert.source_type = classification.source_type;
    signalInsert.country = classification.country;
    signalInsert.business_impact = classification.business_impact;
  }

  const targetSignalsTable = SIGNAL_TABLE_BY_MODULE[moduleId] || 'policy_signals';   // CHANGED: each module has its own table (Sustainability -> sustainability_signals)

  let { data: newSignal, error: signalError } = await supabase
    .from(targetSignalsTable)
    .insert(signalInsert)
    .select()
    .single();
  if (signalError && /impact_reason/i.test(signalError.message) && 'impact_reason' in signalInsert) {
    // the impact_reason column is not added yet (SQL not run): save without it
    console.error(`[Storage] ${targetSignalsTable} has no impact_reason column yet - saved without it`);
    delete signalInsert.impact_reason;
    ({ data: newSignal, error: signalError } = await supabase.from(targetSignalsTable).insert(signalInsert).select().single());
  }
  if (signalError) {
    await undoSave(articleId, targetSignalsTable);
    throw new Error(`save failed (${targetSignalsTable}): ${signalError.message}`);
  }

  // Step 6 — Forward Outlook trend matching (only runs for that module)
  if (moduleId === FORWARD_OUTLOOK_MODULE_ID && newSignal) {
    try {
      const fingerprintText = `${synthesizedTitle}. ${contentToChunk.slice(0, 400)}`;
      const fingerprintEmbedding = await embedText(fingerprintText);
      await matchSignalToTrend(newSignal.id, fingerprintEmbedding, moduleId, clientId, industry, article.publishedDate,
        { title: classification.signal_title, summary: classification.summary });
    } catch (trendErr) {
      // CHANGED (16 Nov): before, the signal stayed saved with NO trend (63 such signals). Now the whole
      // article is undone and tried again on the next run.
      console.error(`  [TrendMatch] failed for "${article.title}": ${trendErr.message} - undoing, it is tried again next run`);
      try { await require('./trendClustering').undoTrendMember(newSignal.id); } catch (e) { console.error(`  [TrendMatch] undo trend member: ${e.message}`); }
      await undoSave(articleId, 'trend_signals');
      throw new Error(`save failed (forward outlook trend): ${trendErr.message}`);
    }
  }

  return { stored: true, chunks: chunks.length };
};

// ── Main processing function ─────────────────────────────────────────────────
// CHANGED: added moduleId parameter — used to pick the right relevance prompt
// and gets passed down into storeRelevantArticle for tagging.
// CHANGED (client context): fetches client context once per batch, only for
// modules in MODULES_NEEDING_CLIENT_CONTEXT, and passes it into classifyArticle.
// CHANGED: added optional existingLogId -- only meaningful when articles
// is a single-element array from a retry. Passed through to logArticle so
// the retry updates its original row instead of creating a new one.
const processArticlesForRelevance = async (articles, clientId, industry, jobId, moduleId, submoduleId, existingLogId = null) => {
  if (!articles || articles.length === 0) return { relevant: 0, irrelevant: 0 };

  await setupPolicyCollection();
  const promptTemplate = await getRelevancePromptTemplate(moduleId); // CHANGED: now passes moduleId

  // NEW: fetch client context once per batch (not per article) — only for
  // modules that actually use it. Stays null for Policy & Risk.
  let clientContext = null;
  let sectorsToAvoid = [];
  let competitors = [];
  let enabledSignals = [];
  if (MODULES_NEEDING_CLIENT_CONTEXT.has(moduleId)) {
    clientContext = await getClientContext(clientId);
    if (clientContext) {
      console.log(`[ClientContext] Loaded context for client ${clientId}:\n${clientContext}`);
    }
    sectorsToAvoid = await getSectorsToAvoid(clientId);
    competitors = await getCompetitorsList(clientId);
  }
  // Policy & Risk: the client's profile (competitors, focus, countries) goes into the
  // prompt so the AI can pick from it, and is used by code to decide impact.
  let clientProfile = null;
  if (moduleId === POLICY_MODULE_ID || moduleId === SUSTAINABILITY_MODULE_ID) {   // CHANGED: Sustainability uses the same profile
    clientProfile = await getClientProfile(clientId);
    clientContext = profileForPrompt(clientProfile);
  }
  if (moduleId === MARKET_DYNAMICS_MODULE_ID) {
    enabledSignals = await getEnabledSignalsForClient(clientId, moduleId);
    console.log(`[MonitoringScope] Client ${clientId} has ${enabledSignals.length} enabled signal(s) for Market Dynamics`);
  }

  let relevantCount = 0;
  let irrelevantCount = 0;

  // NEW: track consecutive LLM failures so we can abort early when the
  // rate limit is clearly going to keep failing every article.
  let consecutiveTechnicalFailures = 0;

  // NEW: collect articles that failed technically, so the caller can
  // re-queue them for a future resume if the batch completes without
  // tripping the breaker (e.g. only 2 articles in the batch).
  const technicalFailureArticles = [];

  for (const article of articles) {
    console.log(`[LLMProcessor] Classifying: "${article.title}"`);

    // NEW: mark this article as actively retrying BEFORE classification starts,
    // so the frontend's 5s poll picks up "Retrying (N)" immediately instead of
    // only after the article finishes. Only matters when this is a re-run of
    // an existing job (existingLogId set, or a log row already exists for this
    // job+url) -- for a brand-new first-time run, this is a no-op update.
    try {
      const { data: existingRow } = await supabase
        .from('article_processing_log')
        .select('id')
        .eq('job_id', jobId)
        .eq('article_url', article.url)
        .limit(1)
        .maybeSingle();
      if (existingRow?.id) {
        await supabase
          .from('article_processing_log')
          .update({ status: 'retrying', processed_at: new Date().toISOString() })
          .eq('id', existingRow.id);
      }
    } catch (markErr) {
      console.log(`  [!] Failed to mark retrying (non-fatal): ${markErr.message}`);
    }

    // DUPLICATE GUARD: another sub-search may be processing (or just saved) the same news
    const claim = await claimArticle(article, clientId, moduleId);
    if (!claim.ok) {
      try {
        await logArticle(jobId, clientId, article, 'skipped', claim.reason, submoduleId, existingLogId);
        await commitUrlSeen(article, clientId, moduleId);
      } catch (claimLogErr) {
        console.log(`  [!] Failed to log duplicate (non-fatal): ${claimLogErr.message}`);
      }
      irrelevantCount++;
      consecutiveTechnicalFailures = 0;
      console.log(`  [=] ${claim.reason}`);
      continue;
    }

    try {
      // INDUSTRY CHECK first: an article that is not about the client's industry stops here
      const gate = await checkIndustry(article, industry, clientId);
      if (!gate.pass) {
        const why = `Not about the ${industry} industry${gate.main_industry ? ` (it is about: ${gate.main_industry})` : ''}: ${gate.reason}`;
        try {
          await logArticle(jobId, clientId, article, 'skipped', why, submoduleId, existingLogId);
          await commitUrlSeen(article, clientId, moduleId);
          await commitTopicSeen(article, clientId, moduleId);
        } catch (gateLogErr) {
          console.log(`  [!] Failed to log industry rejection (non-fatal): ${gateLogErr.message}`);
        }
        irrelevantCount++;
        consecutiveTechnicalFailures = 0;
        console.log(`  [✗] NOT ${industry.toUpperCase()} | ${why}`);
        continue;
      }

      try {
        let classification = await withTimeout(
          md2On(moduleId)
            ? require('./marketDynamics').classify(article, { clientId, moduleId, industry })   // NEW: MD_V2 picks dimension, then signal
            : classifyArticle(
              promptTemplate, industry, article, clientContext, moduleId,
              moduleId === MARKET_DYNAMICS_MODULE_ID ? formatScopeForPrompt(enabledSignals) : null
            ),
          PER_ARTICLE_TIMEOUT_MS,
          `classify "${(article.title || '').slice(0, 60)}"`
        );
        classification = applySectorsToAvoidOverride(classification, article, sectorsToAvoid);
        classification = applyCriticalRequiresCompetitorOverride(classification, article, competitors);
        classification = applySectorValidation(classification);

        // Policy & Risk: allowed category / source type, standard country names,
        // and impact decided by code from the client's profile.
        if ((moduleId === POLICY_MODULE_ID || moduleId === SUSTAINABILITY_MODULE_ID) && !classification.technical_failure) {
          classification = moduleId === SUSTAINABILITY_MODULE_ID
            ? applySustainabilityRules(classification)
            : applyPolicyRules(classification);
          if (classification.is_relevant) {
            classification = { ...classification, ...(moduleId === SUSTAINABILITY_MODULE_ID ? require('./sustainabilityImpact').decideSustainabilityImpact : decideImpact)(classification, article, clientProfile) };
            console.log(`  [Impact] ${classification.impact_level} - ${classification.impact_reason}`);
          }
        }

        if (moduleId === MARKET_DYNAMICS_MODULE_ID && !md2On(moduleId)) {   // MD_V2 checks its own pick (no rescue)
          classification = await applyMonitoringScopeValidation(classification, enabledSignals);
          classification = applySignalCategoryValidation(classification);
        }

        if (classification.technical_failure) {
          await logArticle(jobId, clientId, article, 'failed', classification.reason, submoduleId, existingLogId);
          irrelevantCount++;
          technicalFailureArticles.push(article);  // NEW: track for re-queue
          console.log(`  [!] FAILED | ${classification.reason}`);
          // DO NOT commit dedup state -- this article failed due to a technical
          // issue (LLM rate limit, timeout, etc.), NOT because the content was
          // judged irrelevant. Leaving it uncommitted means a future run can
          // re-fetch and re-process it.

          // NEW: increment the circuit-breaker counter here too. classifyArticle
          // catches 429s internally and returns technical_failure: true (rather
          // than throwing), so the outer catch block never sees these. Without
          // this increment, three consecutive rate-limit failures would never
          // trip the breaker.
          consecutiveTechnicalFailures++;
          if (consecutiveTechnicalFailures >= CIRCUIT_BREAKER_THRESHOLD) {
            const failedIndex = articles.indexOf(article);
            const unprocessed = articles.slice(failedIndex);
            console.log(`  [CircuitBreaker] ${consecutiveTechnicalFailures} consecutive failures — aborting batch. ${unprocessed.length} article(s) left unprocessed.`);
            throw new RateLimitAbortError(
              `${consecutiveTechnicalFailures} consecutive LLM failures`,
              unprocessed
            );
          }
        } else if (classification.is_relevant) {
          const storeResult = await storeRelevantArticle(
            article,
            classification,
            clientId,
            industry,
            jobId,
            moduleId,
            submoduleId
          );

          if (storeResult && storeResult.skipped) {
            // Duplicate of an existing signal — not stored, but fully handled.
            // Log as 'skipped' (report counts remain correct), commit dedup,
            // and DO NOT increment relevantCount.
            await logArticle(
              jobId, clientId, article, 'skipped',
              `Duplicate of existing signal ${storeResult.duplicateOf}`,
              submoduleId, existingLogId
            );
            await commitUrlSeen(article, clientId, moduleId);
            await commitTopicSeen(article, clientId, moduleId);
            irrelevantCount++;
            consecutiveTechnicalFailures = 0;
            console.log(`  [=] DUPLICATE (skipped storage) | ${storeResult.synthesizedTitle}`);
          } else {
            const chunkCount = (storeResult && storeResult.chunks) ? storeResult.chunks : 0;
            await logArticle(jobId, clientId, article, 'completed', null, submoduleId, existingLogId);
            // Article is now fully stored -- commit dedup state so future runs
            // recognize it as handled.
            await commitUrlSeen(article, clientId, moduleId);
            await commitTopicSeen(article, clientId, moduleId);
            relevantCount++;
            consecutiveTechnicalFailures = 0;  // success resets the breaker counter

            if (moduleId === FORWARD_OUTLOOK_MODULE_ID) {
              console.log(
                `  [✓] RELEVANT (${chunkCount} chunks) | ${classification.sector} | ${classification.horizon_estimate} | ${classification.reason}`
              );
            } else {
              console.log(
                `  [✓] RELEVANT (${chunkCount} chunks) | ${classification.category} | ${classification.impact_level} | ${classification.reason}`
              );
            }
          }
        } else {
          await logArticle(jobId, clientId, article, 'skipped', classification.reason, submoduleId, existingLogId);
          // LLM made a definite "irrelevant" judgement -- commit dedup state so
          // a future run doesn't waste an LLM call to get the same answer.
          await commitUrlSeen(article, clientId, moduleId);
          await commitTopicSeen(article, clientId, moduleId);
          irrelevantCount++;
          consecutiveTechnicalFailures = 0;  // success resets the breaker counter
          console.log(`  [✗] IRRELEVANT | ${classification.reason}`);
        }
      } catch (articleErr) {
        // NEW: catches anything that throws mid-processing (e.g. storeRelevantArticle's
        // embedding/Qdrant/Supabase calls) so this article always gets logged instead of
        // silently vanishing and killing the rest of the batch (previously, an uncaught
        // error here propagated up to processQueueInBatches and aborted every remaining
        // article in the batch without logging any of them).
        console.error(`  [!] Unhandled error processing "${article.title}": ${articleErr.message}`);
        try {
          await logArticle(jobId, clientId, article, 'failed', `Unhandled error: ${articleErr.message}`, submoduleId, existingLogId);
        } catch (logErr) {
          console.error(`  [!] Also failed to log the error for "${article.title}": ${logErr.message}`);
        }
        irrelevantCount++;

        // NEW: circuit breaker -- if the LLM has failed N times in a row,
        // stop trying the remaining articles. They'd just waste time on a
        // rate-limited LLM. The unprocessed articles are returned so the
        // caller can re-queue them.
        consecutiveTechnicalFailures++;
        if (consecutiveTechnicalFailures >= CIRCUIT_BREAKER_THRESHOLD) {
          const failedIndex = articles.indexOf(article);
          const unprocessed = articles.slice(failedIndex); // includes this article
          console.log(`  [CircuitBreaker] ${consecutiveTechnicalFailures} consecutive failures — aborting batch. ${unprocessed.length} article(s) left unprocessed.`);
          throw new RateLimitAbortError(
            `${consecutiveTechnicalFailures} consecutive LLM failures`,
            unprocessed
          );
        }
      }

    } finally {
      claim.release();   // the article is saved (or failed): another sub-search may now see it
    }

    // Heartbeat: bump pipeline_job_status.updated_at so the stale-job
    // watcher (10-minute threshold) doesn't mark this job failed while the
    // LLM is legitimately sleeping through a 429 retry-after wait.
    try {
      const { updateJobStage } = require('./jobStatusTracker');
      await updateJobStage(jobId, 'llm_processing', {});
    } catch (heartbeatErr) {
      console.log(`  [!] Heartbeat update failed (non-fatal): ${heartbeatErr.message}`);
    }

    await refreshLock(clientId, submoduleId);
    await sleep(DELAY_BETWEEN_CALLS_MS);
  }

  console.log(`[LLMProcessor] Done. Relevant: ${relevantCount}, Irrelevant: ${irrelevantCount}`);
  return {
    relevant: relevantCount,
    irrelevant: irrelevantCount,
    technicalFailureArticles,
  };
};

async function processQueueInBatches(queueKey, clientId, industry, jobId, moduleId, submoduleId, batchSize = LLM_BATCH_SIZE) {
  const processingKey = queueKey.replace(/^processed:/, 'processing:');

  // NEW: a module with no AI check prompt can never finish -> stop now (no endless retry)
  if (!hasRelevancePrompt(moduleId)) {
    throw new Error(`Module ${moduleId} has no AI check prompt (MODULE_RELEVANCE_PROMPTS) - this pipeline cannot run for it.`);
  }
  const MAX_FAILED_BATCHES_IN_A_ROW = 3; // NEW: stop instead of re-trying the same batch forever
  let failedBatchesInARow = 0;

  // NEW: recover anything left stranded by a previous crashed/stalled run
  // of THIS job before pulling any new work.
  await recoverProcessingList(queueKey, processingKey);

  let totalRelevant = 0;
  let totalIrrelevant = 0;
  let remaining = await getProcessedQueueLength(queueKey);
  let consecutiveEmptyProgressBatches = 0;

  console.log(`[LLMProcessor] Starting batch processing of ${queueKey} (${remaining} articles, batches of ${batchSize})`);

  let batchNumber = 1;
  while (remaining > 0) {
    console.log(`\n[LLMProcessor] --- Batch ${batchNumber} (${remaining} remaining) ---`);

    // CHANGED: reliable pull -- items move into the processing list, not
    // just removed from the queue outright.
    const pulled = await pullProcessedBatchReliable(queueKey, processingKey, batchSize);
    const batch = pulled.map(p => p.article);

    let result;
    try {
      result = await processArticlesForRelevance(batch, clientId, industry, jobId, moduleId, submoduleId);
      // Whole batch returned without throwing -- every article in it has a
      // final logged outcome (completed/skipped/failed) or was explicitly
      // re-queued below via technicalFailureArticles. Safe to clear all of
      // them from the processing list now.
      for (const p of pulled) {
        await clearFromProcessing(processingKey, p.raw);
      }
    } catch (batchErr) {
      if (batchErr.name === 'RateLimitAbortError') {
        console.log(`[LLMProcessor] Circuit breaker tripped — aborting batch processing.`);
        // Clear the whole pulled batch from processing (we're re-queueing
        // the unprocessed ones explicitly onto the main queue instead, so
        // nothing should be left claiming to be "in flight").
        for (const p of pulled) {
          await clearFromProcessing(processingKey, p.raw);
        }
        for (const article of (batchErr.unprocessedArticles || [])) {
          await redis.rpush(queueKey, JSON.stringify(article));
        }
        return {
          relevant: totalRelevant,
          irrelevant: totalIrrelevant,
          aborted: true,
          reason: batchErr.message,
        };
      }

      // Any other unexpected error: don't lose the batch -- clear it from
      // processing and push the whole thing back onto the main queue so a
      // future run retries it, then move on.
      console.error(`[LLMProcessor] Batch ${batchNumber} failed, re-queueing and skipping to next batch: ${batchErr.message}`);
      for (const p of pulled) {
        await clearFromProcessing(processingKey, p.raw);
        await redis.rpush(queueKey, p.raw);
      }
      failedBatchesInARow++;
      if (failedBatchesInARow >= MAX_FAILED_BATCHES_IN_A_ROW) {
        throw new Error(`Stopped after ${failedBatchesInARow} failed batches in a row: ${batchErr.message}`);
      }
      remaining = await getProcessedQueueLength(queueKey);
      batchNumber++;
      continue;
    }

    failedBatchesInARow = 0;
    totalRelevant += result.relevant;
    totalIrrelevant += result.irrelevant;

    if (Array.isArray(result.technicalFailureArticles) && result.technicalFailureArticles.length > 0) {
      const madeNoProgress = result.relevant === 0 && result.irrelevant === result.technicalFailureArticles.length;
      consecutiveEmptyProgressBatches = madeNoProgress ? consecutiveEmptyProgressBatches + 1 : 0;

      if (consecutiveEmptyProgressBatches >= CIRCUIT_BREAKER_THRESHOLD) {
        console.log(`[LLMProcessor] ${consecutiveEmptyProgressBatches} consecutive no-progress batches — aborting, not re-queuing.`);
        return {
          relevant: totalRelevant,
          irrelevant: totalIrrelevant,
          aborted: true,
          reason: 'Persistent LLM failure across batches',
        };
      }

      for (const article of result.technicalFailureArticles) {
        await redis.rpush(queueKey, JSON.stringify(article));
      }
      console.log(`[LLMProcessor] Re-queued ${result.technicalFailureArticles.length} technically-failed article(s) for a future resume`);
    } else {
      consecutiveEmptyProgressBatches = 0;
    }

    remaining = await getProcessedQueueLength(queueKey);
    batchNumber++;
  }

  console.log(`\n[LLMProcessor] ALL BATCHES DONE. Total relevant: ${totalRelevant}, Total irrelevant: ${totalIrrelevant}`);
  return { relevant: totalRelevant, irrelevant: totalIrrelevant, aborted: false };
}

// NEW: moved here from server.js so both the manual /retry-failed route
// and the automatic background sweep (jobRecovery.js) can use it.
const getModuleIdForSubmodule = async (submoduleId) => {
  const { data, error } = await supabase
    .schema('admin')
    .from('submodules')
    .select('module_id')
    .eq('id', submoduleId)
    .single();

  if (error || !data) {
    throw new Error(`Could not find module_id for submodule_id: ${submoduleId}`);
  }
  return data.module_id;
};

// NEW: Retries all failed articles for one client (retry_count < 3).
// Same logic that used to live inline inside the /retry-failed/:clientId
// route in server.js — now callable from anywhere (manual route AND
// the automatic background sweep in jobRecovery.js).
// CHANGED: added optional submoduleId. When provided, only retries failed
// articles for that specific submodule (used by the frontend's per-submodule
// "Retry Failed" button). When omitted, retries all of the client's failed
// articles across every submodule (used by the automatic background sweep).
// CHANGED: added optional deadlineTs (a Date.now()-style timestamp). When
// provided, the loop checks the clock before starting each article and
// stops early once the deadline passes -- used by the automatic 24h sweep
// to cap itself at 30 minutes even if not everything got retried. Manual
// clicks (no deadline passed) are unaffected and always run to completion.
const retryFailedArticles = async (clientId, submoduleId = null, deadlineTs = null) => {
  let query = supabase
    .from('article_processing_log')
    .select('*')
    .eq('client_id', clientId)
    .eq('status', 'failed')
    .lt('retry_count', 3);

  if (submoduleId) {
    query = query.eq('submodule_id', submoduleId);
  }

  const { data: failedArticles, error } = await query;

  if (error) {
    console.log(`[RetryFailed] Error fetching failed articles for client ${clientId}: ${error.message}`);
    return { attempted: 0, succeeded: 0 };
  }

  if (!failedArticles || failedArticles.length === 0) {
    return { attempted: 0, succeeded: 0 };
  }

  let succeeded = 0;
  let stoppedEarly = false;

  for (const record of failedArticles) {
    if (deadlineTs && Date.now() > deadlineTs) {
      console.log(`[RetryFailed] Time budget exceeded for client ${clientId}, stopping early (${failedArticles.length - succeeded} article(s) left for next sweep)`);
      stoppedEarly = true;
      break;
    }

    try {
      if (!record.raw_content) {
        await supabase
          .from('article_processing_log')
          .update({ status: 'permanently_failed', error_message: 'No raw content saved for retry' })
          .eq('id', record.id);
        continue;
      }

      const article = JSON.parse(record.raw_content);

      const { data: clientRow } = await supabase
        .schema('admin')
        .from('clients')
        .select('industry')
        .eq('id', clientId)
        .single();

      const industry = clientRow?.industry || 'General';
      const moduleId = await getModuleIdForSubmodule(record.submodule_id);

      // NEW: mark this row as actively retrying, and bump processed_at to now,
      // BEFORE processing it. This is what lets the frontend show a live
      // "Retrying..." spinner -- its existing 5s poll of article_processing_log
      // picks this up whether the retry was triggered by the manual button or
      // by the automatic hourly sweep in jobRecovery.js (both call this same
      // function). Bumping processed_at matters because the frontend's log
      // fetch is scoped to "today" -- without this, retrying an article that
      // originally failed on an earlier day would stay invisible even while
      // actively being retried right now.
      await supabase
        .from('article_processing_log')
        .update({
          retry_count: record.retry_count + 1,
          status: 'retrying',
          processed_at: new Date().toISOString(),
        })
        .eq('id', record.id);

      const result = await processArticlesForRelevance(
        [article], clientId, industry, record.job_id, moduleId, record.submodule_id, record.id
      );

      if (result.relevant > 0) {
        succeeded++;
      } else if (record.retry_count + 1 >= 3) {
        // logArticle already wrote 'failed' or 'skipped' for this attempt;
        // permanently_failed only applies once retries are exhausted.
        await supabase
          .from('article_processing_log')
          .update({ status: 'permanently_failed' })
          .eq('id', record.id);
      }

    } catch (err) {
      console.error(`[RetryFailed] Failed for ${record.article_url}:`, err.message);
      // NEW: if something throws after we marked this row 'retrying' but before
      // processArticlesForRelevance wrote its own final status, reset it back
      // to 'failed' so it doesn't get stuck showing "Retrying" forever, and
      // remains eligible for a future retry attempt.
      try {
        await supabase
          .from('article_processing_log')
          .update({ status: 'failed', error_message: `Retry error: ${err.message}` })
          .eq('id', record.id);
      } catch (resetErr) {
        console.error(`[RetryFailed] Also failed to reset stuck status for ${record.id}:`, resetErr.message);
      }
    }
  }

  return { attempted: failedArticles.length, succeeded, stoppedEarly };
};

   module.exports = {
     subTabOf,
     embedText,
     processArticlesForRelevance,
  processQueueInBatches,
  RateLimitAbortError, // NEW: so processQueueInBatches and callers can identify it
  setupPolicyCollection, // CHANGED: exported so ragChat.js can also ensure indexes exist
  classifyArticle,       // TEMP: exported for manual testing
  getClientContext,      // TEMP: exported for manual testing
  getRelevancePromptTemplate, // TEMP: exported for manual testing
  hasRelevancePrompt,         // NEW: pipelineRunner checks this before fetching
  fillPromptTemplate,        // TEMP: exported for Gemini comparison script
  getSectorsToAvoid,         // TEMP: exported for Gemini comparison script
  getCompetitorsList,        // TEMP: exported for Gemini comparison script
  applySectorsToAvoidOverride,             // TEMP: exported for Gemini comparison script
  applyCriticalRequiresCompetitorOverride, // TEMP: exported for Gemini comparison script
  applySignalCategoryValidation, // TEMP: exported for testing
  getModuleIdForSubmodule, // NEW: exported for retryFailedArticles + server.js
  retryFailedArticles,     // NEW: exported for server.js and jobRecovery.js
  FORWARD_OUTLOOK_MODULE_ID,
  MARKET_DYNAMICS_MODULE_ID,
  POLICY_MODULE_ID,
  SUSTAINABILITY_MODULE_ID,
  // used by scripts/testPolicyPipeline.js
  isYes,
  cleanTitle,
  decideImpact,
  applyPolicyRules,
  getClientProfile,
  profileForPrompt,
  POLICY_CATEGORIES,
  undoSave,          // used by scripts/cleanPolicyData.js (removes one article everywhere)
  checkIndustry,     // used by scripts/cleanPolicyData.js (the same industry question for old rows)
  isSameEvent,       // used by scripts/cleanPolicyData.js (the same "same event?" question for old rows)
  synthesizeContent, // 19 Dec: used by findOpportunities/oppChatIndex.js (the same rewrite, prompt article_synthesis_v1)
  chunkText,         // 19 Dec: used by findOpportunities/oppChatIndex.js (the same 300 / 50 word pieces)
};