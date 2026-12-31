/**
 * modules/dynamicRag/runWorkflow.js
 *
 * STEP 9 — run the approved list of jobs (Govind's doc, Step 9).
 *
 * Part 1 (24 Nov): the runner and the two SEARCH jobs. No AI here.
 *   - the runner takes the batches Step 8 approved, runs up to 3 jobs at
 *     the same time, each only after the jobs it needs; keeps every
 *     result under its task id (T1, T2 …) with status, time, tries and
 *     error; tries a failed job once more; a job whose input failed is
 *     "blocked" (never run on half the evidence)
 *   - retrieve_data      search by meaning in Qdrant (policy_articles),
 *                        then read each signal from Supabase
 *   - structured_search  read the newest / highest impact signals straight
 *                        from the signal tables
 * Part 2 (25 Nov): the AI jobs (extract_facts, summarise, compare, cluster,
 *   identify_patterns, identify_gaps, discover_opportunities, analyse_risks;
 *   prompts DI – 5 … DI – 12 in public.prompts) and validate_evidence (code
 *   only). How they work: see "PART 2" below.
 *
 * Rules (decided with Sneha, see claude/diChatDecisions.md 3l):
 *   - the client is ALWAYS the logged-in client from Step 1, never from
 *     the plan
 *   - only signals the user can open in a tab: Policy (not duplicate),
 *     Market Dynamics on a card, Forward Outlook in an ACTIVE trend,
 *     Competitive Radar verified
 *   - places: a region covers its countries (GCC -> UAE, Saudi …);
 *     "Global" news is never mixed into a country question, unless its
 *     own text names that country; Forward Outlook signals have no country,
 *     so their text must name it
 *   - what the user left out (not_countries / not_companies) is dropped
 *   - a company that is not on the client list and is found nowhere in the
 *     data ("K-beauty", "Gen Z") is searched by its words, never left as a
 *     filter that finds nothing (recorded)
 *   - nothing is made up: nothing found = an empty set that says so; every
 *     signal dropped is counted with its reason
 */

const { getCapability, RUN_LIMITS, isDeepQuestion } = require('./capabilityRegistry');
const { standardPlace, placeCovers, placeFromAdjective, PLACES, REGION_MEMBERS } = require('../placeNames');
const {
  MODULE_IDS, SEARCH_COLLECTION, MIN_SEARCH_SCORE, SEARCH_WIDEN, RUN_TIME_LIMIT_MS, ITEM_TEXT_CHARS,
  SEARCH_MAX_PIECES, EXACT_READ_MAX_ROWS, TAGGED_MAX_SIGNALS, RARE_WORD_MAX_SIGNALS,
  JOB_PROMPT_IDS, AI_ITEM_CHARS, AI_ITEMS_TEXT_BUDGET, AI_ITEM_CHARS_MAX, AI_MAX_FINDINGS_IN, CLUSTER_AI_MIN, ANSWER_AI_CALLS, AI_CALL_TIMEOUT_MS,
  REPORTED_LATER_DAYS, MIN_SUPPORTED, ANSWER_TEXT, POINT_SOURCES_CHECK_FROM,
  INDUSTRY_CHECK_ON, INDUSTRY_SUMMARY_MIN, INDUSTRY_ABOUT_MAX_ITEMS, INDUSTRY_ABOUT_CHARS, CUSTOM_SOURCES_ON, CUSTOM_MAX_ITEMS, CUSTOM_MIN_MEANING, CUSTOM_MAX_WORD_PLACE, CUSTOM_MODULE_NAME, CUSTOM_COVER_PIECES, CUSTOM_MAX_TO_AI, CUSTOM_ITEM_CHARS, CUSTOM_JOINED_CHARS,
  DEEP_NEWS_MAX_TO_AI, SEC_SOURCES_ON, SEC_MODULE_NAME, SEC_MAX_TO_AI, SEC_MAX_NUMBERS_TO_AI, SEC_ITEM_CHARS, SEC_FRAMEWORK_MAX_TO_AI, SEC_PICK_TOKENS,
  AI_SUMMARISE_TOKENS, AI_SUMMARISE_TOKENS_PER_HEADING, SUMMARISE_POINTS_PER_HEADING, SUMMARISE_MAX_POINTS,
  RISK_HEADINGS, RISKS_PER_HEADING, RISKS_MAX, AI_RISKS_TOKENS, COMPARE_SAME_NEWS_SHARE,
  OPP_IN_CHAT_ON, OPP_MODULE_NAME,
  SIGNAL_PRIORITY_ON, SIGNAL_MIN_SIM, SIGNAL_MARGIN, SIGNAL_GAP, SIGNAL_MAX_PICKED, SIGNAL_BACKFILL_MAX, SIGNAL_KIND_SIM, SIGNAL_CACHE_MS, SIGNAL_WAIT_MS, TAB_FIRST_MAX,
  SIGNAL_TOO_MANY, SIGNAL_TAB_NAMED_MIN, SIGNAL_TAB_MIN, SIGNAL_TAB_GAP,
} = require('./chatConfig');
const COMPARE_BY_CODE_POINT = ANSWER_TEXT.compare_by_code_point;

// ── Where each module keeps its signals ──────────────────────────────────
// (placeCol / companyCol: the column a signal's country / company is saved in;
// Policy has no company column, Forward Outlook no country column;
// titleCol: the title, read for a name the user typed, 26 Nov)
const TABLES = {
  policy: { table: 'policy_signals', dateCol: 'source_published_date', key: 'article_id', placeCol: 'country', titleCol: 'signal_title', textCols: ['summary', 'chat_text'] },
  market: { table: 'market_dynamics_signals', dateCol: 'published_date', key: 'article_id', placeCol: 'country', companyCol: 'organization', titleCol: 'signal_title', textCols: ['summary', 'chat_text'] },
  outlook: { table: 'trend_signals', dateCol: 'source_published_date', key: 'article_id', companyCol: 'organization', titleCol: 'signal_title', textCols: ['summary', 'chat_text'] },
  competitor: { table: 'competitor_changes', dateCol: 'event_date', key: 'id', placeCol: 'country', companyCol: 'organization', titleCol: 'signal_title', textCols: ['summary', 'chat_text'] },
  // NEW: Sustainability Intelligence - same shape as Policy (its own table, no company column)
  sustainability: { table: 'sustainability_signals', dateCol: 'source_published_date', key: 'article_id', placeCol: 'country', titleCol: 'signal_title', textCols: ['summary', 'chat_text'] },
  // 19 Dec: Find Opportunities - one SIGNAL (opp_signals = one news event),
  // like the other modules: its article rewritten (article_body) is in the
  // search index by pieces, keyed by the signal id. A click opens its company
  // row in the tab (open_id = opportunity_id). The company name is on the
  // row (read below), so a company is found in the title and the text.
  // Only when .env says DR_OPP_IN_CHAT=on (off = not here at all).
  ...(OPP_IN_CHAT_ON ? { opportunities: { table: 'opp_signals', dateCol: 'event_date', key: 'id', placeCol: 'country', titleCol: 'headline', textCols: ['summary', 'article_body'] } } : {}),
};
// 19 Dec: the Find Opportunities module id is looked up by its name in
// admin.modules once (the same way the OPP pipeline saves it on its search
// points). Not found = Find Opportunities is left out of the search by
// meaning (never an error); the other modules are untouched.
let oppIdLookup = null;
async function oppIdReady() {
  if (!TABLES.opportunities || MODULE_IDS.opportunities) return;
  const s = getStore();
  if (typeof s.readModuleId !== 'function') return;
  if (!oppIdLookup) {
    oppIdLookup = s.readModuleId(OPP_MODULE_NAME)
      .then((id) => { if (id) MODULE_IDS.opportunities = id; else oppIdLookup = null; })
      .catch((e) => { oppIdLookup = null; console.warn(`[DynamicRAG] Find Opportunities module id not found: ${e.message}`); });
  }
  await oppIdLookup;
}
// the module ids searched (a module with no id is never searched by meaning)
const searchIds = (modules) => modules.map((m) => MODULE_IDS[m]).filter(Boolean);
const moduleOfId = (id) => Object.keys(MODULE_IDS).find((k) => MODULE_IDS[k] === id) || null;

// ── Reading the data (one place, so tests can use fake data) ─────────────
let store = null;
function realStore() {
  // loaded here, so the tests (fake data) need neither
  const { createClient } = require('@supabase/supabase-js');
  const { QdrantClient } = require('@qdrant/js-client-rest');
  const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY);
  const qdrant = new QdrantClient({
    url: process.env.QDRANT_URL, apiKey: process.env.QDRANT_API_KEY, checkCompatibility: false, timeout: 20000,
  });
  let embedFn = null;
  const embed = async (text) => {
    if (!embedFn) {
      // the same model and settings the news pipeline used to save the text
      try {
        const shared = require('../llmRelevanceProcessor');
        if (typeof shared.embedText === 'function') embedFn = shared.embedText;
      } catch (e) { /* below */ }
      if (!embedFn) {
        const { pipeline } = require('@xenova/transformers');
        const p = pipeline('feature-extraction', 'Xenova/all-MiniLM-L6-v2');
        embedFn = async (t) => Array.from((await (await p)(t, { pooling: 'mean', normalize: true })).data);
      }
    }
    return embedFn(text);
  };
  const inChunks = async (ids, read) => {
    const out = [];
    for (let k = 0; k < ids.length; k += 100) out.push(...await read(ids.slice(k, k + 100)));
    return out;
  };
  const must = (res, what) => {
    if (res.error) throw new Error(`${what}: ${res.error.message}`);
    return res.data || [];
  };
  return {
    embed,
    // the client's own documents (modules/customSources): { results, wordSearch }
    // (with the chat's own search model, so it is not loaded twice)
    async searchCustom(args) {
      const { searchCustomSources } = require('../customSources/searchCustomSources');
      return searchCustomSources(args, { embed });
    },
    // pieces of these documents by number: [{ document_id, piece_no, page_to, text }]
    async readCustomPieces({ clientId, documentIds, pieceNos }) {
      const { data, error } = await supabase.from('custom_source_pieces').select('document_id, piece_no, page_to, text')
        .eq('client_id', clientId).in('document_id', documentIds).in('piece_no', pieceNos);
      if (error) throw new Error(error.message);
      return data || [];
    },
    // the first pieces of these documents (their cover): [{ document_id, text }]
    async readCustomCovers({ clientId, documentIds, pieces }) {
      const { data, error } = await supabase.from('custom_source_pieces').select('document_id, heading, text')
        .eq('client_id', clientId).in('document_id', documentIds).lte('piece_no', pieces);
      if (error) throw new Error(error.message);
      return (data || []).map((r) => ({ document_id: r.document_id, text: [r.heading, r.text].filter(Boolean).join(' ') }));
    },
    // 31 Dec (reportNumbers.js): the client's uploaded documents: [{ id, source_id, title }]
    async readCustomDocuments({ clientId }) {
      return must(await supabase.from('custom_source_documents').select('id, source_id, title').eq('client_id', clientId).limit(1000), 'custom_source_documents');
    },
    // the pieces of these documents whose text matches every pattern (case-insensitive)
    async matchCustomPieces({ clientId, documentIds, regexes, limit }) {
      let q = supabase.from('custom_source_pieces').select('id, document_id, source_id, piece_no, page_from, page_to, heading, text')
        .eq('client_id', clientId).in('document_id', documentIds);
      for (const r of regexes) q = q.filter('text', 'imatch', r);
      return must(await q.order('piece_no', { ascending: true }).limit(limit), 'custom_source_pieces');
    },
    // pieces by id, as the document search gives them (the name, kind and link of their document)
    async readCustomHits({ clientId, ids }) {
      const { QDRANT_COLLECTION } = require('../customSources/customSourceConfig');
      const points = await qdrant.retrieve(QDRANT_COLLECTION, { ids, with_payload: true, with_vector: false });
      return points.filter((x) => x.payload && x.payload.client_id === clientId).map(({ id, payload: x }) => ({
        meaningScore: null, wordPlace: null, sourceId: x.source_id, documentId: x.document_id, sourceName: x.source_name, title: x.title, heading: x.heading || null, sheet: x.sheet || null,
        pageFrom: x.page_from ?? null, pageTo: x.page_to ?? null, pieceNo: x.piece_no, pieceId: x.piece_id || String(id), sourceType: x.source_type || null, fileType: x.file_type || null,
        text: x.text, url: x.url || null, publishedAt: x.published_at || null, readAt: x.read_at || null,
      }));
    },
    async searchPieces({ vector, clientId, moduleIds, dateFrom, dateTo, limit, offset = 0, only = null }) {
      const base = [{ key: 'client_id', match: { value: clientId } }, { key: 'module_id', match: { any: moduleIds } }];
      // only = { articleIds, pointIds }: search by meaning among these signals only
      if (only) {
        const one = [];
        if ((only.articleIds || []).length) one.push({ key: 'article_id', match: { any: only.articleIds } });
        if ((only.pointIds || []).length) one.push({ has_id: only.pointIds });
        base.push(one.length === 1 ? one[0] : { should: one });
      }
      const dates = (dateFrom || dateTo)
        ? [{ key: 'published_date', range: { ...(dateFrom ? { gte: `${dateFrom}T00:00:00Z` } : {}), ...(dateTo ? { lte: `${dateTo}T23:59:59Z` } : {}) } }]
        : [];
      try {
        const res = await qdrant.search(SEARCH_COLLECTION, { vector, limit, offset, filter: { must: [...base, ...dates] }, with_payload: true });
        return { pieces: res, dates_in_search: dates.length > 0 };
      } catch (err) {
        if (!dates.length) throw err;
        // the date filter could not be used by Qdrant: read more without
        // it, the dates are checked on every signal below anyway
        const res = await qdrant.search(SEARCH_COLLECTION, { vector, limit, offset, filter: { must: base }, with_payload: true });
        return { pieces: res, dates_in_search: false, note: `dates checked after the search (${String(err.message).slice(0, 80)})` };
      }
    },
    // 25 Dec: the client's switched-on signals with their sub-tab
    async readClientSignals(clientId) {
      const admin = supabase.schema('admin');
      const { data, error } = await admin.from('client_signals')
        .select('signal_id, signals!inner(id, signal_name, signal_definition, submodule_id, module_id)')
        .eq('client_id', clientId).eq('is_enabled', true);
      if (error) throw new Error(`client_signals: ${error.message}`);
      const subIds = [...new Set((data || []).map((r) => r.signals && r.signals.submodule_id).filter(Boolean))];
      const subs = subIds.length ? must(await admin.from('submodules').select('id, submodule_name').in('id', subIds), 'submodules') : [];
      const subName = new Map(subs.map((x) => [x.id, x.submodule_name]));
      return (data || []).filter((r) => r.signals).map((r) => ({
        id: r.signals.id, name: r.signals.signal_name, definition: r.signals.signal_definition || '',
        submodule_id: r.signals.submodule_id, submodule: subName.get(r.signals.submodule_id) || '', module_id: r.signals.module_id,
      }));
    },
    // 25 Dec: the clients with at least one signal switched on
    async readSignalClients() {
      const rows = must(await supabase.schema('admin').from('client_signals').select('client_id').eq('is_enabled', true).limit(20000), 'client_signals');
      return [...new Set(rows.map((r) => r.client_id).filter(Boolean))];
    },
    // 25 Dec: the category names a tab shows (Policy "Court Rulings & Litigation",
    // Forward Outlook "Technology"), as saved in this client's news
    async readCategories(table, column, clientId) {
      const rows = must(await supabase.from(table).select(column).eq('client_id', clientId).not(column, 'is', null).limit(5000), table);
      return [...new Set(rows.map((r) => String(r[column] || '').trim()).filter(Boolean))];
    },
    // 25 Dec: the newest keys whose column is one of the values
    async readKeysIn(table, { clientId, keyCol, column, values, dateCol, from, to, limit }) {
      let q = supabase.from(table).select(keyCol).eq('client_id', clientId).in(column, values);
      if (from && dateCol) q = q.gte(dateCol, from);
      if (to && dateCol) q = q.lte(dateCol, `${to}T23:59:59`);
      if (dateCol) q = q.order(dateCol, { ascending: false, nullsFirst: false });
      return must(await q.limit(limit), table).map((r) => r[keyCol]);
    },
    async readRows(table, keyCol, ids, clientId) {
      return inChunks(ids, async (part) => must(await supabase.from(table).select('*').eq('client_id', clientId).in(keyCol, part), table));
    },
    // keys of the signals whose place / company column looks like one of the
    // patterns (SQL "ilike": _ = any one letter), newest first
    async readTagged(table, { clientId, keyCol, column, patterns, regex, dateCol, from, to, limit }) {
      const quote = (x) => `"${String(x).replace(/"/g, '')}"`;
      let q = supabase.from(table).select(keyCol).eq('client_id', clientId);
      // a regex (case-insensitive, "~*") or the ilike patterns
      q = regex ? q.filter(column, 'imatch', regex) : q.or(patterns.map((pt) => `${column}.ilike.${quote(`%${pt}%`)}`).join(','));
      if (from) q = q.gte(dateCol, from);
      if (to) q = q.lte(dateCol, `${to}T23:59:59`);
      return must(await q.order(dateCol, { ascending: false }).limit(limit), table).map((r) => r[keyCol]).filter(Boolean);
    },
    async readRecent(table, { clientId, dateCol, from, to, limit, offset = 0, orderCol }) {
      let q = supabase.from(table).select('*').eq('client_id', clientId);
      if (from) q = q.gte(dateCol, from);
      if (to) q = q.lte(dateCol, `${to}T23:59:59`);
      return must(await q.order(orderCol || dateCol, { ascending: false }).order('id', { ascending: false }).range(offset, offset + limit - 1), table);
    },
    async readActiveTrends(signalIds) {
      // Forward Outlook: a signal is shown only inside an ACTIVE trend
      const members = await inChunks(signalIds, async (part) => must(await supabase.from('trend_membership').select('trend_id, signal_id').in('signal_id', part), 'trend_membership'));
      const trendIds = [...new Set(members.map((m) => m.trend_id))];
      const trends = await inChunks(trendIds, async (part) => must(await supabase.from('trend_clusters').select('id, name, status').in('id', part), 'trend_clusters'));
      const active = new Map(trends.filter((t) => t.status === 'active').map((t) => [t.id, t]));
      const out = new Map();
      for (const m of members) if (active.has(m.trend_id) && !out.has(m.signal_id)) out.set(m.signal_id, { id: m.trend_id, name: active.get(m.trend_id).name });
      return out;
    },
    // Competitive Radar: the news (articles) on these change cards, as the
    // Competitive Radar tab shows them (competitor_signals_live)
    async readCardSignals(changeIds) {
      return inChunks(changeIds, async (part) => must(await supabase.from('competitor_signals_live')
        .select('id, change_id, signal_title, summary, published_date, event_date').in('change_id', part), 'competitor_signals_live'));
    },
    async readCards(cardIds) {
      const rows = await inChunks(cardIds, async (part) => must(await supabase.from('market_insights').select('*').in('id', part), 'market_insights'));
      return new Map(rows.map((r) => [r.id, r.title || r.insight_title || r.name || r.headline || '']));
    },
    // 19 Dec: a module's id by its name in admin.modules (Find Opportunities)
    async readModuleId(name) {
      const { createClient: cc } = require('@supabase/supabase-js');
      const admin = cc(process.env.SUPABASE_URL, process.env.SUPABASE_KEY, { db: { schema: 'admin' } });
      const { data, error } = await admin.from('modules').select('id').eq('module_name', name).maybeSingle();
      if (error) throw new Error(`admin.modules: ${error.message}`);
      return data ? data.id : null;
    },
    // 19 Dec: Find Opportunities signals -> Map(signal id -> { company,
    // fit, advice, country }): the company name and "why it fits" of its row
    // (opp_opportunities), the next step (the row's advice), the company's
    // country (opp_companies), as the tab shows them
    async readOppDetails(signals, clientId) {
      const rowIds = [...new Set(signals.map((s) => s.opportunity_id).filter(Boolean))];
      const companyIds = [...new Set(signals.map((s) => s.company_id).filter(Boolean))];
      const rows = await inChunks(rowIds, async (part) => must(await supabase.from('opp_opportunities').select('id, company_name, fit_reason')
        .eq('client_id', clientId).in('id', part), 'opp_opportunities'));
      const companies = await inChunks(companyIds, async (part) => must(await supabase.from('opp_companies').select('id, name, country').in('id', part), 'opp_companies'));
      const advice = await inChunks(rowIds, async (part) => must(await supabase.from('opp_signals').select('opportunity_id, advice')
        .eq('client_id', clientId).in('opportunity_id', part).not('advice', 'is', null), 'opp_signals'));
      const byRow = new Map(rows.map((r) => [r.id, r]));
      const byCompany = new Map(companies.map((c) => [c.id, c]));
      const adviceOf = new Map();
      for (const a of advice) if (!adviceOf.has(a.opportunity_id)) adviceOf.set(a.opportunity_id, a.advice);
      const out = new Map();
      for (const s of signals) {
        const r = byRow.get(s.opportunity_id) || {};
        const c = byCompany.get(s.company_id) || {};
        out.set(s.id, { company: r.company_name || c.name || null, fit: r.fit_reason || null, advice: s.advice || adviceOf.get(s.opportunity_id) || null, country: c.country || null });
      }
      return out;
    },
  };
}
// 19 Dec: a read of the Find Opportunities table that fails gives nothing
// for that table only (logged once): the other tabs' reads never fail with
// it. Switch off = the store exactly as before (no wrapper).
const softened = new WeakMap();
let oppReadWarned = false;
function softOpp(s) {
  const oppTable = TABLES.opportunities && TABLES.opportunities.table;
  if (!oppTable || !s) return s;
  if (softened.has(s)) return softened.get(s);
  const w = Object.create(s);
  for (const fn of ['readTagged', 'readRows', 'readRecent']) {
    if (typeof s[fn] !== 'function') continue;
    w[fn] = async (table, ...rest) => {
      if (table !== oppTable) return s[fn](table, ...rest);
      try {
        return await s[fn](table, ...rest);
      } catch (e) {
        if (!oppReadWarned) { oppReadWarned = true; console.warn(`[DynamicRAG] Find Opportunities read failed, left out: ${e.message}`); }
        return [];
      }
    };
  }
  softened.set(s, w);
  return w;
}
const getStore = () => { if (!store) store = realStore(); return softOpp(store); };
/** Tests give fake data here. */
function useStore(s) { store = s; }

// ── Small helpers ────────────────────────────────────────────────────────
const plain = (t) => String(t || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase()
  .replace(/[^a-z0-9]+/g, ' ').trim();
const dayOf = (d) => (d ? String(d).slice(0, 10) : null);
const cut = (t, n) => { const s = String(t || '').replace(/\s+/g, ' ').trim(); return s.length > n ? `${s.slice(0, n - 1)}…` : s; };
// cut at a space, never inside a word or a number ("338" never "3…")
const cutAtWord = (t, n) => {
  const s = String(t || '').replace(/\s+/g, ' ').trim();
  if (s.length <= n) return s;
  const head = s.slice(0, n - 1);
  const sp = head.lastIndexOf(' ');
  return `${sp > n * 0.6 ? head.slice(0, sp) : head}…`;
};
const hasWords = (text, phrase) => {
  const p = plain(phrase);
  return p.length >= 2 && ` ${plain(text)} `.includes(` ${p} `);
};
// the core of a company name: "The Estée Lauder Companies" -> "estee lauder"
// (26 Nov, question bank: "Etraveli Group AB" — the legal forms used in
// other countries too: AB, AG, GmbH, NV, BV, SpA, Pvt, Pte, Limited)
const LEGAL = new Set(['the', 'companies', 'company', 'group', 'inc', 'ltd', 'llc', 'plc', 'corp', 'corporation', 'holdings', 'co',
  'ab', 'ag', 'gmbh', 'nv', 'bv', 'spa', 'sarl', 'llp', 'limited', 'pvt', 'pte', 'private']);
const companyCore = (n) => plain(n).split(' ').filter((w) => !LEGAL.has(w)).join(' ');
// 26 Nov (browser: "updates about kbeauty" -> nothing found, "Kbeauty market"
// -> other news; the data writes "K-Beauty"): a name written together, with a
// hyphen, a space, an apostrophe or accents is the same name ("kbeauty" =
// "K-Beauty", "loreal" = "L'Oréal", "kanu fresh" = "KanuFresh"). Only WHOLE
// words count: "kbeauty" is not inside "Milk Beauty".
const squeeze = (t) => plain(t).replace(/ /g, '');
const SQUEEZE_MIN = 4;   // shorter names are compared as written
function namesWordRun(text, name) {
  const target = squeeze(companyCore(name));
  if (target.length < SQUEEZE_MIN) return false;
  const words = plain(text).split(' ').filter(Boolean);
  for (let i = 0; i < words.length; i += 1) {
    let run = '';
    for (let j = i; j < Math.min(words.length, i + 4); j += 1) {
      run += words[j];
      if (run === target) return true;
      if (run.length >= target.length) break;
    }
  }
  return false;
}
function sameCompany(a, b) {
  const x = companyCore(a);
  const y = companyCore(b);
  if (!x || !y) return false;
  if (namesWordRun(y, x) || namesWordRun(x, y)) return true;
  return x === y || ` ${x} `.includes(` ${y} `) || ` ${y} `.includes(` ${x} `);
}

// Does the text name this place (or, for a region, one of its countries)?
// Long forms as words; short forms only in CAPITALS ("UAE", "KSA"; "us" is a word).
function textNamesPlace(text, place) {
  const all = [place, ...((REGION_MEMBERS && REGION_MEMBERS[place]) || [])];
  for (const p of all) {
    for (const f of [p, ...((PLACES && PLACES[p]) || [])]) {
      const s = String(f);
      if (s.length >= 4 && hasWords(text, s)) return true;
      if (s.length >= 2 && s.length < 4 && new RegExp(`(?<![A-Za-z])${s.toUpperCase().replace(/\./g, '\\.')}(?![A-Za-z])`).test(String(text))) return true;
    }
  }
  // 26 Nov (question bank, Booking Holdings): a Global news item says
  // "European Commission", "European Union", never "Europe" -> the place's
  // adjective counts too ("European" -> Europe, "Indian" -> India), with the
  // same adjective rule Step 5 uses (placeNames.placeFromAdjective)
  const wanted = new Set(all);
  return (String(text).match(/\p{L}{4,}/gu) || []).some((w) => {
    const p = placeFromAdjective(w);
    return Boolean(p && wanted.has(p));   // the place asked or one of its countries (never a bigger region)
  });
}

// ── One row -> one evidence item (the EvidenceSet shape of the job list) ─
// 19 Dec: the text of a Find Opportunities signal: what happened (its
// summary, else its rewritten article), why it fits the client and the next
// step (the tab shows the same three)
function oppText(row, extra) {
  return [row.summary || row.article_body, extra.fit ? `Why it fits: ${extra.fit}` : '', extra.advice ? `Next step: ${extra.advice}` : '']
    .map((x) => String(x || '').trim()).filter(Boolean).join(' ');
}
function toItem(module, row, extra = {}) {
  const t = TABLES[module];
  const opp = module === 'opportunities';
  const countries = String((opp ? (row.country || extra.country) : row.country) || '').split(/[,;/]/).map((x) => x.trim()).filter(Boolean)
    .map((x) => standardPlace(x) || x);
  const org = opp ? extra.company : row.organization;
  const company = org && !/^(unknown|n\/a|none|various|multiple)$/i.test(String(org).trim()) ? org : null;
  return {
    source_id: `${module}:${row.id}`,
    module,
    signal_id: row.id,
    // 25 Dec: the signal kind and sub-tab the pipeline saved the news under
    kind_id: row.signal_id || null,
    submodule_id: row.submodule_id || null,
    category: row.category || row.signal_type || null,
    // (a Find Opportunities row has no article: its search point is keyed by the row id)
    article_id: row.article_id || (opp ? row.id : null),
    title: cut(row.signal_title || row.title || (opp ? row.headline : null), 200),
    text: cutAtWord(opp ? oppText(row, extra) : (row.summary || row.chat_text || ''), ITEM_TEXT_CHARS),
    date: dayOf(row[t.dateCol] || row.created_at),
    url: row.source_article_url || row.source_url || row.url || extra.url || null,
    countries: module === 'outlook' ? [] : countries,
    companies: company ? [company] : [],
    impact: row.impact_level || row.importance || null,
    group: extra.group || null,
    score: extra.score == null ? null : Math.round(extra.score * 1000) / 1000,
    // 19 Dec: a Find Opportunities signal opens its company row in the tab
    ...(opp && row.opportunity_id ? { open_id: row.opportunity_id } : {}),
  };
}

// Is this row one the user can see in the tab?
function visible(module, row) {
  if (row.is_duplicate === true) return false;
  if (module === 'market') return Boolean(row.insight_id);
  if (module === 'competitor') return row.status === 'verified';
  return true;   // outlook: checked against active trends separately
}

// ── The filters every search keeps (dates, places, companies, left out) ──
// Returns the items kept, and the count of dropped items per reason.
// News about a period is often written after the period ends (25 Nov:
// "How did Shiseido do in Q3 2026?" — "Shiseido returns to profitability in
// Q3 2026" is dated 30 Oct, after Q3, so it was never read). When the period
// the user typed is over, news up to REPORTED_LATER_DAYS after its end is
// read too, and kept ONLY when its text names that period as typed ("Q3
// 2026"; Q1–Q4 / H1–H2 also as "third quarter 2026": a small fixed set).
// Periods with no number ("last month", "this year") are not widened.
const PERIOD_WORDS = { q1: 'first quarter', q2: 'second quarter', q3: 'third quarter', q4: 'fourth quarter', h1: 'first half', h2: 'second half' };
const addDays = (day, n) => new Date(Date.parse(`${day}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
function reportedLater(inputs, understood) {
  const to = inputs.date_to;
  const today = new Date().toISOString().slice(0, 10);
  if (!to || to >= today) return null;
  const ranges = ((understood && understood.time && understood.time.ranges) || [])
    .filter((r) => r && r.text && /\d/.test(r.text) && r.to && r.to <= to && (!inputs.date_from || r.to >= inputs.date_from));
  if (!ranges.length) return null;
  const phrases = new Set();
  for (const r of ranges) {
    phrases.add(String(r.text));
    const m = String(r.text).match(/\b([qh][1-4])\b(?:\s*(?:of\s*)?((?:19|20)\d\d))?/i);
    const words = m && PERIOD_WORDS[m[1].toLowerCase()];
    if (words) {
      phrases.add(`${m[1]}${m[2] ? ` ${m[2]}` : ''}`);
      phrases.add(`${words}${m[2] ? ` ${m[2]}` : ''}`);
      if (m[2]) phrases.add(`${words} of ${m[2]}`);
    }
  }
  const until = addDays(to, REPORTED_LATER_DAYS);
  return { until: until < today ? until : today, phrases: [...phrases] };
}
// the last day a search reads (the period end, or later for reported-later news)
const readUntil = (inputs, understood) => { const l = reportedLater(inputs, understood); return l ? l.until : inputs.date_to; };

// inData: the database names a company asked (its company field or title,
// any date): then its filter is never dropped (26 Nov, see filterItems)
// the signal's company, or its text names the company
const namesCompany = (it, name) => it.companies.some((c) => sameCompany(name, c)) || hasWords(`${it.title} ${it.text}`, companyCore(name)) ||
  namesWordRun(`${it.title} ${it.text}`, name);
// 29 Nov (doccheck #26-35, "How much does Lumiere expect serum sales to
// grow in 2027?"): the user typed "Lumiere", Step 5 made it the client's
// full name "Lumière Beauty Group", and the client's own Word file only says
// "Lumiere", so every piece was left out as "neither the piece nor its cover
// names the company asked". The short form the user TYPED counts too, when
// it is the start of the company name (at least SQUEEZE_MIN letters):
// "Lumiere" for "Lumière Beauty Group", "Meta" for "Meta Platforms" — never a
// later word ("Beauty"). Used for document pieces only (news is unchanged).
// Only when the question does not hold the full name ("The Body Shop body
// lotion" keeps the full name only, never "body").
function typedShortNames(name, question) {
  const target = squeeze(companyCore(name));
  if (target.length < SQUEEZE_MIN || namesWordRun(question, name) || hasWords(question, companyCore(name))) return [];
  const words = plain(question).split(' ').filter(Boolean);
  const out = new Set();
  for (let i = 0; i < words.length; i += 1) {
    let run = '';
    for (let j = i; j < Math.min(words.length, i + 4); j += 1) {
      run += words[j];
      if (run.length > target.length || !target.startsWith(run)) break;
      if (run.length >= SQUEEZE_MIN && run !== target) out.add(words.slice(i, j + 1).join(' '));
    }
  }
  return [...out];
}
const namesCompanyAsTyped = (it, name, question) => namesCompany(it, name) ||
  typedShortNames(name, question).some((short) => hasWords(`${it.title} ${it.text}`, short));
// 26 Nov (DB check, "What did L'Oréal do with NVIDIA?"): two or more
// companies asked together -> the news naming ALL of them comes first (it
// was the 20 newest L'Oréal news, the NVIDIA one was older); the rest after.
function allNamesFirst(items, companies) {
  if (!companies || companies.length < 2) return items;
  const all = items.filter((it) => companies.every((c) => namesCompany(it, c)));
  if (!all.length) return items;
  const set = new Set(all);
  return [...all, ...items.filter((it) => !set.has(it))];
}

// 26 Nov (dbcheck #30): "What did L'Oréal do WITH NVIDIA?" asks about the
// companies TOGETHER: then only the news naming all of them is listed (the
// list was filled up with Coty and Estée Lauder news). Together = the
// question puts "with" between two of the names, or "between" before them
// (small grammar set). "news on Lancôme and Dior" asks for either: unchanged.
function namesTogether(question, companies) {
  if (!companies || companies.length < 2) return false;
  const q = String(question || '');
  const at = companies.map((c) => {
    const rx = squeezedRegex([c]);
    const m = rx ? new RegExp(rx, 'i').exec(q) : null;
    return m ? m.index : -1;
  });
  if (at.some((x) => x < 0)) return false;   // a name not found as typed: as before
  const first = Math.min(...at);
  const last = Math.max(...at);
  const between = q.slice(first, last);
  return /(^|[^a-z])with([^a-z]|$)/i.test(between) || /(^|[^a-z])between([^a-z]|$)/i.test(q.slice(0, first));
}
// keeps only the news naming every company when they are asked together
function onlyTogether(items, inputs, ctx, reasons, notes) {
  const companies = inputs.companies || [];
  const u = (ctx && ctx.understood) || {};
  if (!namesTogether(u.question_typed || u.question_text || '', companies)) return items;
  const all = items.filter((it) => companies.every((c) => namesCompany(it, c)));
  if (!all.length) return items;               // none names them all: as before
  const left = items.length - all.length;
  if (left) {
    reasons['did not name every company asked together'] = (reasons['did not name every company asked together'] || 0) + left;
    notes.push(`the companies were asked together: only the ${all.length} news naming all of them kept`);
  }
  return all;
}

function applyFilters(items, inputs, understood, notes, inData = false) {
  const out = filterItems(items, inputs, understood, notes, inData);
  const to = inputs.date_to;
  const keptLater = to ? out.items.filter((it) => it.date > to).length : 0;
  if (keptLater) notes.push(`${keptLater} news written after the period but naming it ("${reportedLater(inputs, understood).phrases[0]}") kept`);
  return out;
}
function filterItems(items, inputs, understood, notes, inData = false) {
  const reasons = {};
  const drop = (why) => { reasons[why] = (reasons[why] || 0) + 1; return false; };
  const from = inputs.date_from || null;
  const to = inputs.date_to || null;
  const places = (inputs.countries || []).map((p) => standardPlace(p) || p);
  const notPlaces = (inputs.not_countries || []).map((p) => standardPlace(p) || p);
  const companies = inputs.companies || [];
  const notCompanies = inputs.not_companies || [];

  const later = reportedLater(inputs, understood);
  const byDatePlaceLeftOut = items.filter((it) => {
    const text = `${it.title} ${it.text}`;
    if (from && (!it.date || it.date < from)) return drop('before the dates asked');
    if (to && (!it.date || it.date > to)) {
      if (!(later && it.date <= later.until && later.phrases.some((ph) => hasWords(text, ph)))) return drop('after the dates asked');
    }
    if (places.length) {
      // a "Global" side of a comparison reads the worldwide news (no
      // country, or tagged Global); any other place needs its own country
      // (or a region holding it), or its name in the text
      const globalAsked = places.includes('Global');
      const tagged = it.countries.filter((c) => c && !/^global$/i.test(c));
      const isGlobalItem = tagged.length === 0;
      const covered = tagged.some((c) => places.some((p) => p !== 'Global' && placeCovers(p, c))) || (globalAsked && isGlobalItem);
      // 25 Nov (playground): an Oman-tagged item came into "latest regs in
      // UAE" and a South Africa one ("SA's wellness sector") into a Saudi
      // question, because their text named the place. Only news with no
      // country (or Global) and Forward Outlook may get in by its text, as the
      // rule says; news tagged with another country stays out.
      const named = isGlobalItem && places.some((p) => p !== 'Global' && textNamesPlace(text, p));
      if (!covered && !named) return drop(tagged.length ? 'another country' : 'not about the place asked (no country / Global)');
    }
    // left out: a signal only about left-out countries goes (one tagged with
    // a region, "GCC", stays: it is about the whole region)
    const onlyLeftOut = it.countries.length > 0 && it.countries.every((c) => !REGION_MEMBERS[c] && notPlaces.some((p) => placeCovers(p, c)));
    if (notPlaces.length && onlyLeftOut) return drop('a place the user left out');
    if (notCompanies.length && (it.companies.some((c) => notCompanies.some((n) => sameCompany(n, c))) || notCompanies.some((n) => hasWords(it.title, companyCore(n))))) {
      return drop('a company the user left out');
    }
    return true;
  });
  if (!companies.length) return { items: byDatePlaceLeftOut, reasons };

  // companies: the signal's company, or its text names the company
  const fz = inputs.fuzzy_rx ? new RegExp(inputs.fuzzy_rx, 'i') : null;
  const matches = (it, n) => namesCompany(it, n) || Boolean(fz && (fz.test(`${it.title} ${it.text}`) || it.companies.some((c) => fz.test(c))));
  const kept = byDatePlaceLeftOut.filter((it) => companies.some((n) => matches(it, n)) || drop('another company'));
  if (kept.length) return { items: kept, reasons };
  if (inData === 'nowhere') {
    const note = `companies: ${companies.join(', ')} found nowhere in the data (company, title or text), so nothing was found`;
    if (!notes.includes(note)) notes.push(note);
    return { items: kept, reasons };
  }

  // Nothing matched. A company the client list does not know and the data
  // never names ("K-beauty", "Gen Z") is searched by its words: the filter
  // is dropped instead of finding nothing (recorded). A known competitor
  // stays a filter: "nothing found for Lancôme" is a true answer.
  // 26 Nov (DI tab, root cause): this was decided on ONE page of 100 news.
  // "what is the update about Catalio": Catalio is the 217th newest Market
  // Dynamics item; the first page had none, so the filter was dropped and
  // the 20 newest news of the whole data were shown. "Any news on Kanufresh":
  // the same in the search by meaning (KanuFresh is in two Forward Outlook
  // titles). Now the whole database is asked first (companyLookup): a name
  // it holds keeps its filter on every page.
  if (inData) return { items: kept, reasons };
  // 26 Nov (DI tab): "what is the update about Catalio" was an EXACT read
  // (no search words): dropping the filter there gave the 20 newest news of
  // the whole data as if they were about Catalio. An exact read has no words
  // to search by, so it keeps the filter: nothing found is the true answer.
  const known = knownCompanies(understood);
  const unknown = companies.filter((n) => !known.some((k) => sameCompany(k, n)));
  if (unknown.length === companies.length && !inputs.query) {
    const note = `companies: ${unknown.join(', ')} found nowhere in the data, so nothing was found`;
    if (!notes.includes(note)) notes.push(note);
    return { items: kept, reasons };
  }
  if (unknown.length === companies.length) {
    const note = `companies: ${unknown.join(', ')} found nowhere in the data as a company, so searched by the words only`;
    if (!notes.includes(note)) notes.push(note);
    delete reasons['another company'];
    return { items: byDatePlaceLeftOut, reasons };
  }
  return { items: kept, reasons };
}

// The companies the client list knows (own company, competitors, matched names).
function knownCompanies(understood) {
  return [
    ...((understood && understood.client && understood.client.competitors) || []),
    understood && understood.client && understood.client.company_name,
    ...((understood && understood.companies) || []).filter((c) => c && c.matched).map((c) => c.matched.name),
  ].filter(Boolean);
}

// ── Signals TAGGED with the place / company asked (25 Nov) ───────────────
// The search index has no country or company on its pieces, so a search
// read the closest pieces and checked each signal: Saudi news further from
// the words than the 600 closest pieces was never seen ("Compare Saudi
// Arabia and UAE": 5 Saudi signals, stopped at the cap). So first the
// tables say which signals are tagged with the company (any country) or,
// with no company, the place (a region: the region and its countries);
// the search by meaning then runs among those signals only. The wide
// search still runs after it, for Global news whose text names the place.
// The patterns only narrow; every signal is still checked by applyFilters.
// _ = any one letter (accents: "Estee" finds "Estée"; vowels, c and y too).
const likePattern = (name, loose) => String(name).trim()
  .replace(/[%_"]/g, '')
  .replace(loose ? /[aeiouycAEIOUYC]|[^\x00-\x7F]/g : /[^\x00-\x7F]/g, '_');
// 26 Nov: every company name asked, also one the client list does not
// know ("Catalio", "Kanufresh"): a known name loose (accents), another one
// as typed with any one letter between its words ("k beauty" finds
// "K-Beauty"), so a different word ("catalog") is not taken for it.
// The name as a regex the database reads (Postgres "~*", the same text works
// in JavaScript): its letters in order, up to 2 non-letters between them
// (space, hyphen, apostrophe, dot), accents allowed, whole words only.
// "kbeauty" finds "K-Beauty", "loreal" finds "L'Oréal".
const RX_LETTER = '[a-z0-9à-öø-ÿ]';
const RX_GAP = '[^a-z0-9à-öø-ÿ]{0,2}';
const RX_ACCENTS = { a: '[aàáâãäå]', e: '[eèéêë]', i: '[iìíîï]', o: '[oòóôõöø]', u: '[uùúûü]', c: '[cç]', n: '[nñ]', y: '[yýÿ]' };
function squeezedRegex(names) {
  const one = [...new Set(names.map((n) => squeeze(companyCore(n))).filter((x) => x.length >= SQUEEZE_MIN))]
    .map((x) => x.split('').map((ch) => RX_ACCENTS[ch] || ch).join(RX_GAP));
  return one.length ? `(^|[^a-z0-9à-öø-ÿ])(${one.join('|')})([^a-z0-9à-öø-ÿ]|$)` : null;
}
// 26 Nov (question bank): a name typed with one letter left out or one
// letter changed found nothing ("notno" = Notino, "rhamsydl" = Rhamsydil,
// "faivleytech" = FaiveleyTech). Asked only when the name as written is
// nowhere: every way of writing it with one letter more or one letter
// changed, whole words only. Not for names under FUZZY_MIN letters, and not
// for a word one letter away from an English word ("cosmtics" is a typo of
// "cosmetics", not a name).
const FUZZY_MIN = 5;
const FUZZY_MAX = 20;
const ALPHABET = 'abcdefghijklmnopqrstuvwxyz'.split('');
function nearEnglishWord(x) {
  for (let i = 0; i <= x.length; i += 1) {
    for (const ch of ALPHABET) {
      if (isEnglishWord(x.slice(0, i) + ch + x.slice(i))) return true;
      if (i < x.length && ch !== x[i] && isEnglishWord(x.slice(0, i) + ch + x.slice(i + 1))) return true;
    }
  }
  return false;
}
// 24 Dec (Sneha, dashboard: "latest trend and opportuinities in painting
// industry" got "I could not find news about opportuinities"): a typo with
// one letter TOO MANY ("opportuinities") or two letters swapped was not seen
// as near an English word, so it was checked as a special name. For that
// check only (never the company search): also one letter taken out, and two
// letters next to each other swapped.
// 25 Dec: a tab-name word typed with slips ("opoortuinities") is not a special word
const tabWordTypo = (w) => { try { return Boolean(require('./buildWorkflow').tabWordFor(w)); } catch (e) { return false; } };
function typoOfEnglishWord(x) {
  if (nearEnglishWord(x)) return true;
  for (let i = 0; i < x.length; i += 1) {
    if (isEnglishWord(x.slice(0, i) + x.slice(i + 1))) return true;
    if (i + 1 < x.length && x[i] !== x[i + 1] && isEnglishWord(x.slice(0, i) + x[i + 1] + x[i] + x.slice(i + 2))) return true;
  }
  return false;
}
function fuzzyRegex(names) {
  const alts = new Set();
  for (const n of names) {
    const x = squeeze(companyCore(n));
    if (x.length < FUZZY_MIN || x.length > FUZZY_MAX || !/^[a-z0-9]+$/.test(x) || nearEnglishWord(x)) continue;
    for (let i = 0; i <= x.length; i += 1) {
      alts.add(`${x.slice(0, i)}${RX_LETTER}${x.slice(i)}`);                 // one letter left out
      if (i < x.length) alts.add(`${x.slice(0, i)}${RX_LETTER}${x.slice(i + 1)}`);   // one letter changed
    }
  }
  return alts.size ? `(^|[^a-z0-9à-öø-ÿ])(${[...alts].join('|')})([^a-z0-9à-öø-ÿ]|$)` : null;
}
function companyPatterns(inputs, understood) {
  const known = knownCompanies(understood);
  const pats = [];
  for (const n of inputs.companies || []) {
    const core = companyCore(n);
    if (plain(core).length < 3) continue;
    pats.push(known.some((k) => sameCompany(k, n)) ? likePattern(core, true) : likePattern(core, false).replace(/ /g, '_'));
  }
  return pats.length ? { kind: 'company', patterns: [...new Set(pats)], regex: squeezedRegex(inputs.companies || []), fuzzy: fuzzyRegex(inputs.companies || []) } : null;
}
function tagPatterns(inputs, understood, kind = null) {
  if (kind !== 'place') {
    const c = companyPatterns(inputs, understood);
    if (c || kind === 'company') return c;
  }
  const places = (inputs.countries || []).map((p) => standardPlace(p) || p);
  // a "Global" side reads worldwide news: that is most of the news, no narrowing
  if (!places.length || places.includes('Global')) return null;
  const names = new Set();
  for (const p of places) {
    for (const x of [p, ...(REGION_MEMBERS[p] || [])]) {
      names.add(x);
      // other ways it is written, long ones only ("uae" would be found inside other words)
      for (const f of PLACES[x] || []) if (f.length >= 4) names.add(f);
    }
  }
  return { kind: 'place', patterns: [...names].map((n) => likePattern(n, false)) };
}
async function readTags(tag, inputs, ctx, modules, { anyDate = false, limit = TAGGED_MAX_SIGNALS } = {}) {
  const s = getStore();
  if (!tag || typeof s.readTagged !== 'function') return null;
  const only = { kind: tag.kind, articleIds: [], pointIds: [], byModule: {} };
  await Promise.all(modules.map(async (m) => {
    const t = TABLES[m];
    // a company: its company field AND its title (KanuFresh is in the title,
    // the company field says "Lucas Meyer Cosmetics by Clariant")
    const columns = tag.kind === 'company' ? [t.companyCol, t.titleCol] : [t.placeCol];
    const keys = new Set();
    for (const column of columns.filter(Boolean)) {
      const ask = { clientId: ctx.clientId, keyCol: t.key, column, patterns: tag.patterns, dateCol: t.dateCol,
        from: anyDate ? null : inputs.date_from, to: anyDate ? null : readUntil(inputs, ctx.understood), limit };
      if ((tag.patterns || []).length) (await s.readTagged(t.table, ask)).forEach((k) => keys.add(k));
      if (tag.regex) {
        try {
          (await s.readTagged(t.table, { ...ask, regex: tag.regex })).forEach((k) => keys.add(k));
        } catch (e) {
          // the names as written still work (the ilike read above)
          if (!ctx.regexNote) { ctx.regexNote = true; console.warn(`[DynamicRAG] the name read with spaces / hyphens ignored failed: ${e.message}`); }
        }
      }
    }
    only.byModule[m] = [...keys];
    (m === 'competitor' ? only.pointIds : only.articleIds).push(...keys);
  }));
  only.articleIds = [...new Set(only.articleIds)];
  only.pointIds = [...new Set(only.pointIds)];
  if (only.articleIds.length || only.pointIds.length) return only;
  // nothing as written: the company name with one letter left out / changed
  if (tag.kind === 'company' && tag.fuzzy && !tag.isFuzzy) {
    const again = await readTags({ kind: 'company', patterns: [], regex: tag.fuzzy, isFuzzy: true }, inputs, ctx, modules, { anyDate, limit });
    if (again) again.fuzzy = tag.fuzzy;
    return again;
  }
  return null;
}
// ── Rare words of a search, looked up in the news titles (26 Nov) ────────
// "updates about kbeauty": Step 5 read "kbeauty" as a topic word, and the
// search by meaning does not know "kbeauty" (the news writes "K-Beauty"),
// so it brought other beauty news. A word of the search that is not an
// English word (data/englishWords.txt, the same free list as Step 2) and
// not a place or a company asked is looked up in the TITLES, written in any
// way (squeezedRegex: hyphens, spaces, apostrophes and accents do not
// count, whole words only); also joined with the word next to it ("kanu
// fresh" = "KanuFresh"). The news whose title holds it is searched first,
// then the wide search as always. Not a filter. A word in more titles than
// RARE_WORD_MAX_SIGNALS is common in this client's news: not used. Only
// English words in the search -> nothing changes.
let englishWordSet = null;
const englishWordRank = new Map();   // the list is most-used first: its line number
function englishWords() {
  if (englishWordSet) return englishWordSet;
  englishWordSet = new Set();
  try {
    const fs = require('fs');
    const file = require('path').join(__dirname, 'data', 'englishWords.txt');
    for (const line of fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '').split('\n')) {
      const w = line.trim().split(' ')[0];
      if (w && /^[a-z]+$/.test(w)) { englishWordSet.add(w); if (!englishWordRank.has(w)) englishWordRank.set(w, englishWordRank.size + 1); }
    }
  } catch (e) { /* no word list: no word is rare, the search is as before */ }
  return englishWordSet;
}
const WORD_ENDINGS = ['s', 'es', 'ed', 'ing', 'ly', 'er', 'ers'];
function isEnglishWord(w) {
  const set = englishWords();
  if (!set.size || set.has(w)) return true;
  return WORD_ENDINGS.some((e) => w.length > e.length + 2 && w.endsWith(e) && set.has(w.slice(0, -e.length)));
}
function rareWordsOf(query, inputs, understood) {
  const words = plain(query).split(' ').filter(Boolean);
  const named = [...(inputs.companies || []), ...(inputs.countries || []), understood && understood.client && understood.client.company_name]
    .filter(Boolean).flatMap((n) => plain(n).split(' '));
  const skip = new Set(named);
  const out = new Set();
  const rare = (w) => !(w.length < 4 || !/[a-z]/.test(w) || /^\d/.test(w) || skip.has(w) || isEnglishWord(w) || PLACES[standardPlace(w)] || REGION_MEMBERS[standardPlace(w)]);
  words.forEach((w, i) => {
    if (!rare(w)) return;
    out.add(w);
    if (words[i + 1]) out.add(`${w} ${words[i + 1]}`);
    if (i > 0) out.add(`${words[i - 1]} ${w}`);
  });
  // a word typed with a dot, a hyphen or capitals inside is one name
  // ("Dr.Althea" -> "dralthea", although "althea" alone is an English word)
  for (const raw of String(query || '').split(/\s+/)) {
    const t = raw.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '');
    if (/[\p{L}\p{N}][.\-'’][\p{L}\p{N}]|\p{Ll}\p{Lu}/u.test(t) && rare(squeeze(t))) out.add(squeeze(t));
    // 27 Nov (dbcheck on Hy4, "What is Greek law 5317/2026?"): a code
    // number names one thing as surely as a rare word: "5317/2026",
    // "2026/909", "1223/2009", or 4+ digits that are not a year ("5317").
    // Years and counts are not looked up.
    if (/^\d{2,}\/\d{2,}$/.test(t)) out.add(t.replace('/', ''));
    else if (/^\d{4,}$/.test(t) && !(t.length === 4 && Number(t) >= 1900 && Number(t) <= 2099)) out.add(t);
  }
  return [...out];
}
async function rareWordSignals(rare, inputs, ctx, modules, fuzzy = false) {
  const s = getStore();
  // 26 Nov (question bank, "lg hair loss compound rhamsydl"): nothing as
  // written -> the single words once more with one letter left out / changed
  const regex = fuzzy ? fuzzyRegex(rare.filter((w) => !w.includes(' '))) : squeezedRegex(rare);
  if (!regex || typeof s.readTagged !== 'function') return null;
  const only = { kind: 'word', articleIds: [], pointIds: [], byModule: {} };
  try {
    // v86 (Sneha, "what is operation soundarya"): two news name the
    // operation, both only in their SUMMARY ("Kerala authorities seize
    // ₹9.64 lakh of counterfeit cosmetics"); the titles were read, found
    // nothing, and the search by meaning ranked one 9th and missed the
    // other. The summary is read too (the same whole-word pattern).
    await Promise.all(modules.map(async (m) => {
      const t = TABLES[m];
      if (!t.titleCol) return;
      const read = (column) => s.readTagged(t.table, {
        clientId: ctx.clientId, keyCol: t.key, column, regex, dateCol: t.dateCol,
        from: inputs.date_from, to: readUntil(inputs, ctx.understood), limit: RARE_WORD_MAX_SIGNALS + 1,
      });
      const parts = await Promise.all([t.titleCol, ...((t.textCols || []).slice(0, 1))].map(read));
      const keys = parts.flat();
      only.byModule[m] = [...new Set(keys)];
      (m === 'competitor' ? only.pointIds : only.articleIds).push(...only.byModule[m]);
    }));
  } catch (e) {
    return null;   // the database refused the read: the search as before
  }
  only.articleIds = [...new Set(only.articleIds)];
  only.pointIds = [...new Set(only.pointIds)];
  const n = only.articleIds.length + only.pointIds.length;
  if (!n) return fuzzy ? null : rareWordSignals(rare, inputs, ctx, modules, true);
  if (n > RARE_WORD_MAX_SIGNALS) return { common: n };
  if (fuzzy) only.fuzzy = true;
  return only;
}

// Step 3 (26 Nov, dbcheck "Dr.Althea 345 relief line" asked back): the rare
// words of a question that the client's news titles hold. A question naming
// something the data has is never "too vague". A failed read -> [].
async function wordsInTitles(text, clientId) {
  const rare = rareWordsOf(text, {}, null);
  const s = getStore();
  if (!rare.length || !clientId || typeof s.readTagged !== 'function') return [];
  const single = rare.filter((w) => !w.includes(' '));
  const inTitles = async (regex) => {
    if (!regex) return false;
    const hits = await Promise.all(Object.keys(TABLES).map((m) => {
      const t = TABLES[m];
      return s.readTagged(t.table, { clientId, keyCol: t.key, column: t.titleCol, regex, dateCol: t.dateCol, limit: 1 });
    }));
    return hits.some((h) => h.length);
  };
  try {
    if (await inTitles(squeezedRegex(rare))) return single;
    // 26 Nov (question bank, "notno ai decision-making"): a name typed with
    // one letter left out / changed (Notino)
    return (await inTitles(fuzzyRegex(single))) ? single : [];
  } catch (e) {
    return [];
  }
}

// the signals to search among: tagged with the company asked, else (none
// tagged, or no company) with the place asked
async function taggedSignals(inputs, ctx, modules) {
  const byCompany = await readTags(tagPatterns(inputs, ctx.understood, 'company'), inputs, ctx, modules);
  if (byCompany) return byCompany;
  return readTags(tagPatterns(inputs, ctx.understood, 'place'), inputs, ctx, modules);
}
// Does the database name a company asked, at any date (its company field or
// title)? Asked only when the dates found none: "nothing in these dates"
// must not turn into "the data never names it" (then its words are searched).
// 26 Nov (question bank): also the news TEXT (a company named only there,
// "Etraveli Group AB"), and when the database holds the name in no field
// at all and the name has a word that is not English ("Fenbelqor
// Botanics", "Trosulrix Labs"), the answer is "nothing found" ('nowhere'):
// searching its other words ("botanics", "labs") brought unrelated news as
// if it were about that name. A name of English words only ("Gen Z") is
// still searched by its words. Found only with one letter left out or
// changed: 'fuzzy' (the filter then accepts that spelling, fuzzyOf).
async function companyInData(inputs, ctx, modules, tagged) {
  const tag = tagPatterns(inputs, ctx.understood, 'company');
  if (!tag) return false;
  if (tagged && tagged.kind === 'company') return tagged.fuzzy ? 'fuzzy' : true;
  const found = await readTags(tag, inputs, ctx, modules, { anyDate: true, limit: 1 });
  if (found) return found.fuzzy ? 'fuzzy' : true;
  if (!tag.regex) return false;
  const s = getStore();
  let readOk = true;
  for (const m of modules) {
    const t = TABLES[m];
    for (const column of t.textCols || []) {
      try {
        const got = await s.readTagged(t.table, { clientId: ctx.clientId, keyCol: t.key, column, regex: tag.regex, dateCol: t.dateCol, limit: 1 });
        if (got.length) return true;
        break;   // this table has this text column: no need for the other one
      } catch (e) { readOk = false; }
    }
  }
  const rare = (inputs.companies || []).some((n) => rareWordsOf(n, {}, ctx.understood).some((w) => !w.includes(' ')));
  // 21 Dec (Sneha, "Tesla's latest quarterly results" gave 20 news about paint
  // makers' results): "tesla" is an English word, so the name was searched by
  // its words. But a ONE-word name's only word IS the name, and the database
  // was just read for it (company, title and text) and holds it nowhere, so
  // searching by it can only bring news about something else
  const oneWord = (inputs.companies || []).some((n) => companyCore(n).split(' ').filter(Boolean).length === 1);
  return readOk && (rare || oneWord) ? 'nowhere' : false;
}
// 27 Nov (bank run on Hy4, "faivleytech sustainable packaging"): the AI
// wrote the name as "FairleyTech" (one letter changed from what the user
// typed), and that spelling is two letters away from the data's
// "FaiveleyTech", so nothing was found. When a company asked is nowhere in
// the data, the user's own word that is at most 2 letters away from it is
// looked up the same way (company field, title, one letter left out or
// changed); found -> that word is the company searched (noted). Only a
// typed word that is not English and close to the name: another rare word
// of the question is never taken for the company.
const TYPED_NAME_MAX_LETTERS = 2;
function lettersApart(a, b) {
  if (Math.abs(a.length - b.length) > TYPED_NAME_MAX_LETTERS) return TYPED_NAME_MAX_LETTERS + 1;
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i += 1) {
    const cur = [i];
    for (let j = 1; j <= b.length; j += 1) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = cur;
  }
  return prev[b.length];
}
async function typedNameFor(inputs, ctx, modules) {
  const typed = (ctx.understood && ctx.understood.question_typed) || '';
  if (!typed) return null;
  const names = (inputs.companies || []).map((n) => squeeze(companyCore(n))).filter(Boolean);
  const words = rareWordsOf(typed, { countries: inputs.countries }, ctx.understood).filter((w) => !w.includes(' '));
  for (const w of words) {
    const x = squeeze(w);
    if (names.includes(x) || !names.some((n) => lettersApart(x, n) <= TYPED_NAME_MAX_LETTERS)) continue;
    const tryInputs = { ...inputs, companies: [w] };
    const found = await readTags(tagPatterns(tryInputs, ctx.understood, 'company'), tryInputs, ctx, modules, { anyDate: true, limit: 1 });
    if (found) return w;
  }
  return null;
}
// 21 Dec (baseline q17, "Tell me about the Shalimar Infra.Market share
// swap"): the AI sometimes joins two names typed side by side into ONE
// company, "Shalimar Infra.Market". No news writes that, so it was "found
// nowhere" and nothing was found (another run kept them apart and answered).
// When a company asked is nowhere in the data and its name is made of 2 or
// more special words (not English, 4+ letters: "Shalimar", "Infra.Market"),
// each found in the data ON ITS OWN, the search looks for each of them.
// A name with only one special word ("Tata Steel": "steel" is English) is
// never split, so a different company of the same first name is not taken.
async function splitNameFor(inputs, ctx, modules) {
  for (const name of inputs.companies || []) {
    const parts = String(name).split(/\s+/).filter((p) => squeeze(p).length >= 4 && rareWordsOf(p, {}, ctx.understood).some((w) => !w.includes(' ')));
    if (parts.length < 2 || parts.length > 4) continue;
    let all = true;
    for (const p of parts) {
      const tryInputs = { ...inputs, companies: [p] };
      const found = await readTags(tagPatterns(tryInputs, ctx.understood, 'company'), tryInputs, ctx, modules, { anyDate: true, limit: 1 });
      if (!found) { all = false; break; }
    }
    if (all) return { name, parts };
  }
  return null;
}
const splitNote = (sp) => `companies: "${sp.name}" found nowhere in the data as one name; its parts ${sp.parts.map((p) => `"${p}"`).join(' and ')} each are, so they are searched`;

// the filter accepts a name found only with one letter left out / changed
const fuzzyOf = (inputs, only, inData) => (inData === 'fuzzy' ? (only && only.fuzzy) || fuzzyRegex(inputs.companies || []) : null);

// ── The two search jobs ──────────────────────────────────────────────────
const modulesOf = (inputs) => (inputs.modules && inputs.modules.length ? inputs.modules : Object.keys(TABLES)).filter((m) => TABLES[m]);

// Rows already read -> items the user can open in a tab (with card / trend).
async function itemsFromRows(module, rows, hits, clientId, reasons) {
  const s = getStore();
  const t = TABLES[module];
  const seen = [];
  for (const r of rows) {
    if (r.client_id && r.client_id !== clientId) continue;   // never another client's data
    if (visible(module, r)) { seen.push(r); continue; }
    const why = r.is_duplicate === true ? 'marked duplicate'
      : module === 'market' ? 'not on a Market Dynamics card' : 'competitor change not verified';
    reasons[why] = (reasons[why] || 0) + 1;
  }
  if (!seen.length) return [];
  const groups = module === 'outlook' ? await s.readActiveTrends(seen.map((r) => r.id)) : new Map();
  // 19 Dec: Find Opportunities - the company's country / industry, the news
  // link and next step (a failed read: the rows without them, never an error)
  let opp = new Map();
  if (module === 'opportunities' && typeof s.readOppDetails === 'function') {
    try { opp = await s.readOppDetails(seen, clientId); } catch (e) { reasons['Find Opportunities details not read'] = (reasons['Find Opportunities details not read'] || 0) + 1; }
  }
  const cards = module === 'market' ? await s.readCards([...new Set(seen.map((r) => r.insight_id))]) : new Map();
  const items = [];
  for (const r of seen) {
    let group = null;
    if (module === 'outlook') {
      const g = groups.get(r.id);
      if (!g) { reasons['Forward Outlook signal not in an active trend'] = (reasons['Forward Outlook signal not in an active trend'] || 0) + 1; continue; }
      group = { type: 'trend', id: g.id, name: g.name };
    }
    if (module === 'market') group = { type: 'card', id: r.insight_id, name: cards.get(r.insight_id) || null };
    const hit = (hits && hits.get(r[t.key])) || {};
    if (module === 'opportunities') {
      const d = opp.get(r.id) || {};
      items.push(toItem(module, r, { group, score: hit.score, url: hit.url, company: d.company, fit: d.fit, advice: d.advice || r.advice, country: d.country }));
      continue;
    }
    items.push(toItem(module, r, { group, score: hit.score, url: hit.url }));
  }
  return items;
}

// Signals for these keys (one read per module, the modules at the same time).
async function rowsToItems(byModule, clientId, reasons) {
  const s = getStore();
  const parts = await Promise.all([...byModule].filter(([, keys]) => keys.size).map(async ([module, keys]) => {
    const t = TABLES[module];
    const rows = await s.readRows(t.table, t.key, [...keys.keys()], clientId);
    return itemsFromRows(module, rows, keys, clientId, reasons);
  }));
  return parts.flat();
}

function finish(items, label, reasons, notes, max) {
  // the same news twice (two pieces, or two modules with the same title) is kept once
  const out = [];
  const titles = new Set();
  for (const it of items) {
    const k = plain(it.title);
    if (k && titles.has(k)) { reasons['the same news twice'] = (reasons['the same news twice'] || 0) + 1; continue; }
    if (k) titles.add(k);
    out.push(it);
  }
  const kept = out.slice(0, max);
  if (out.length > max) reasons[`more than ${max} (the best ${max} kept)`] = out.length - max;
  const count = Object.values(reasons).reduce((a, b) => a + b, 0);
  return {
    label,
    items: kept,
    removed: { count, reasons },
    note: [...new Set([kept.length ? null : 'nothing found for this search', ...notes].filter(Boolean))].join('; '),
  };
}

// A search reads page after page until it has enough signals that pass
// every filter, the pieces get too far from the question, or a cap is
// reached (24 Nov, real-data check: "latest cosmetics regulations in the
// UAE" read only the newest 100 policy signals, none was about the UAE, so
// it found nothing; "Compare Saudi Arabia and UAE" kept only 4 Saudi
// signals of the first 200 pieces).
const addReasons = (into, from) => { for (const [k, v] of Object.entries(from)) into[k] = (into[k] || 0) + v; };

// 27 Nov (bank run on Hy4, "Should we be concerned about a competitor's
// safety issues with eyelash serums in the US?"): "a competitor" became the
// client's competitor list, the search was kept to their news, and it
// brought 4 Estee Lauder items (data breach, ads) with no word about
// eyelashes or serums; the news about the eyelash serums (an unnamed
// cosmetics company) was never read. When the companies of a search come
// only from the word "competitors" (the user named none) and NONE of the
// news found holds the RAREST word of the question's topics (past the
// COMMON_WORD_RANK most used English words, or not English at all:
// "eyelash"; "serum" alone is not enough, a serum launch is not about
// eyelash serums), the search is done again without the company filter,
// and only the news holding that word is kept (noted, the
// competitor news left out is counted). Competitor news that holds the
// topic word, or topics of common words only ("awards"): nothing changes.
const COMMON_WORD_RANK = 5000;
// a word's place in the most-used list (a word ending in s / ed / ing ... counts as its base word)
// one of the COMMON_WORD_RANK most used English words (Step 10 writes "the news suggests that more ..." only then)
function isCommonWord(w) { englishWords(); return wordRankOf(String(w || '').toLowerCase()) <= COMMON_WORD_RANK; }
function wordRankOf(w) {
  if (englishWordRank.has(w)) return englishWordRank.get(w);
  const base = WORD_ENDINGS.map((e) => (w.endsWith(e) ? w.slice(0, -e.length) : null)).filter((b) => b && englishWordRank.has(b));
  return base.length ? Math.min(...base.map((b) => englishWordRank.get(b))) : Infinity;
}
function uncommonTopicWords(inputs, understood) {
  const u = understood || {};
  const names = new Set([...(inputs.companies || []), ...(inputs.countries || []), u.client && u.client.company_name]
    .filter(Boolean).flatMap((n) => plain(n).split(' ')));
  const rankOf = (w) => { englishWords(); return wordRankOf(w); };
  const words = [...(u.topics || []), ...(u.products || [])].flatMap((t) => plain(t).split(' '));
  const rare = [...new Set(words.filter((w) => w.length >= 4 && /^[a-z]+$/.test(w) && !names.has(w) && rankOf(w) > COMMON_WORD_RANK))];
  return rare.sort((a, b) => rankOf(b) - rankOf(a)).slice(0, 1);   // the rarest one
}
const stemOf = (w) => (w.length > 5 && w.endsWith('es') ? w.slice(0, -2) : w.length > 4 && w.endsWith('s') ? w.slice(0, -1) : w);
const holdsWord = (it, words) => { const t = ` ${plain(`${it.title} ${it.text || ''}`)}`; return words.some((w) => t.includes(` ${stemOf(w)}`)); };
// ── The client's own documents (custom sources) ──────────────────────────
// 29 Nov (Sneha): the documents a client uploads in the admin console (PDF
// reports, web pages) are searched too, AFTER the news search, which runs
// exactly as before. Off unless .env DR_CUSTOM_SOURCES=on.
//   - at most CUSTOM_MAX_ITEMS pieces, only clearly related ones (meaning
//     score CUSTOM_MIN_MEANING, or the first CUSTOM_MAX_WORD_PLACE places of
//     the word search)
//   - the search's filters still count: a place / company asked must be named
//     in the piece, a place / company left out must not be; a date range
//     keeps only dated pieces inside it (undated documents are left out, noted)
//   - merged with the news by score (the same search model scored both), so
//     a close document piece is not cut off after 20 news
//   - a problem never breaks the chat: the news answer goes on, with a note
let customOn = null;
// the search of the documents by the user's question, once per question
// (key: the question's understood object, shared by all its searches)
const questionSearches = new WeakMap();
/** Tests: turn the documents search on / off; null = .env (DR_CUSTOM_SOURCES). */
function useCustomSources(on) { customOn = on; }

function customToItem(hit) {
  const { documentKind } = require('../customSources/documentKind');
  const pages = hit.pageFrom == null ? '' : hit.pageFrom === hit.pageTo || hit.pageTo == null ? `page ${hit.pageFrom}` : `pages ${hit.pageFrom}-${hit.pageTo}`;
  const name = hit.sourceName || hit.title || 'Document';
  const title = [name, hit.heading, pages].filter(Boolean).join(' · ');
  const kind = documentKind({ fileType: hit.fileType, sourceType: hit.sourceType });
  return {
    source_id: `custom:${hit.pieceId || `${hit.documentId}:${hit.pieceNo}`}`,
    module: 'custom',
    signal_id: hit.pieceId || null,
    article_id: null,
    title: cut(title, 200),
    text: cutAtWord(hit.text || '', CUSTOM_ITEM_CHARS),
    date: dayOf(hit.publishedAt),
    url: hit.url || null,
    countries: [],
    companies: [],
    impact: null,
    group: null,
    score: hit.meaningScore == null ? null : Math.round(hit.meaningScore * 1000) / 1000,
    // 29 Nov (Sneha): what the screen shows and opens: the document name as
    // the title, the kind as the badge (PDF, Website, Word ...); a click opens
    // the whole document (not a typed note)
    document: {
      source_id: hit.sourceId, document_id: hit.documentId, name,
      page_from: hit.pageFrom == null ? null : hit.pageFrom, page_to: hit.pageTo == null ? null : hit.pageTo, piece_no: hit.pieceNo,
      kind: kind.kind, kind_label: kind.label, can_open: kind.canOpen,
      // (Sneha, 29 Nov: no page on the screen, a click opens the whole document)
      short_title: name, section: hit.heading || null,
    },
  };
}

// 5 Dec (doccheck #19, "How much money did Reality Labs lose in 2021?"):
// the pages of the segment table were found, but the table was cut in two
// pieces and the loss row ("Reality Labs | (10,193)") was the first line of
// the NEXT piece; the facts step had only the header and the revenue rows,
// so it found nothing. A kept piece whose text after its last full sentence
// holds table cells ("a | b | c") is read on into the next piece of the same
// document (one piece, unless that piece is kept anyway).
function endsInTable(text) {
  const tail = String(text || '').trim().split(/[.!?]\s+(?=[A-Z])/).pop();
  return (tail.match(/\|/g) || []).length >= 2;
}
async function readOnInTables(kept, s, ctx, notes) {
  const keyOf = (docId, no) => `${docId}:${no}`;
  const have = new Set(kept.filter((it) => it.document).map((it) => keyOf(it.document.document_id, it.document.piece_no)));
  const want = kept.filter((it) => it.document && it.document.document_id && Number.isInteger(it.document.piece_no)
    && endsInTable(it.text) && !have.has(keyOf(it.document.document_id, it.document.piece_no + 1)));
  if (!want.length || typeof s.readCustomPieces !== 'function') return;
  let rows;
  try {
    rows = await s.readCustomPieces({
      clientId: ctx.clientId,
      documentIds: [...new Set(want.map((it) => it.document.document_id))],
      pieceNos: [...new Set(want.map((it) => it.document.piece_no + 1))],
    });
  } catch (e) {
    notes.push(`documents: ${want.length} piece(s) end inside a table, but the next pieces could not be read (${String(e.message).slice(0, 80)})`);
    return;
  }
  let joined = 0;
  for (const it of want) {
    const next = (rows || []).find((r) => r.document_id === it.document.document_id && r.piece_no === it.document.piece_no + 1);
    if (!next || !String(next.text || '').trim()) continue;
    it.text = cutAtWord(`${it.text} ${next.text}`, CUSTOM_JOINED_CHARS);
    it.document.read_on = true;
    if (next.page_to != null && (it.document.page_to == null || next.page_to > it.document.page_to)) it.document.page_to = next.page_to;
    joined += 1;
  }
  if (joined) notes.push(`documents: ${joined} piece(s) ending inside a table read on into the next piece of the document`);
}

// 31 Dec (Sneha, dealers again: the page was read and cited, but the number stands in a bare
// table row, and the AI may not pair a number with a label by itself): the rows that give
// the number asked are said in words on top of the page's text. The heading of the table
// with the years ("FY 2025-26 | FY 2024-25") often stands in the piece of the document
// before it: up to TABLE_PIECES_BEFORE pieces are read for it (none found, or a failed
// read: the numbers are said without a year, never with a guessed one).
const TABLE_PIECES_BEFORE = 3;
async function sayNumberRows(pageTexts, number, s, ctx) {
  const rn = require('./reportNumbers');
  const pages = [...pageTexts].map(([it, text]) => ({ it, text, rows: rn.numberRows(text, number.things) })).filter((x) => x.rows.length);
  const placeOf = (x) => x.it.document && x.it.document.document_id && Number.isInteger(x.it.document.piece_no) ? x.it.document : null;
  const noYears = pages.filter((x) => placeOf(x) && x.rows.some((r) => !r.years.length));
  if (noYears.length && typeof s.readCustomPieces === 'function') {
    const back = Array.from({ length: TABLE_PIECES_BEFORE }, (_, k) => k + 1);
    try {
      const pieces = await s.readCustomPieces({ clientId: ctx.clientId, documentIds: [...new Set(noYears.map((x) => placeOf(x).document_id))],
        pieceNos: [...new Set(noYears.flatMap((x) => back.map((k) => placeOf(x).piece_no - k)))].filter((n) => n >= 0) });
      for (const x of noYears) {
        const d = placeOf(x);
        const before = back.map((k) => (pieces.find((p) => p.document_id === d.document_id && p.piece_no === d.piece_no - k) || {}).text).filter(Boolean).reverse().join('\n');
        if (before) x.rows = rn.numberRows(x.text, number.things, before);
      }
    } catch (e) { /* the numbers are said without a year */ }
  }
  for (const x of pages) {
    x.it.number_rows = x.rows;
    x.it.text = `A table on this page gives: ${x.rows.map((r) => r.text).join('. ')}.\n${x.it.text}`;
  }
}

// Does the text name a year of the period (from .. until) as a whole number?
// (at most 10 years, a longer period checks none)
// 22 Dec (baseline q1 / q95 "today's opportunities", answered only from
// Nerolac's yearly report): an undated piece naming "2026" was taken as news
// of TODAY. A year named places a piece only somewhere in that year, so it
// counts only when the period asked takes in that whole year, or all of it
// so far ("2026", "this year", "last 2 years", "since 2024", "FY26"), never
// for a part of a year ("today", "this week", "this month", "Q3 2026",
// "November 2026", "last 30 days").
function namesYearOf(text, from, until, today) {
  const a = Number(String(from || until || '').slice(0, 4));
  const b = Number(String(until || from || '').slice(0, 4));
  if (!a || !b || b < a || b - a > 10) return false;
  const f = from ? String(from).slice(0, 10) : '0000-01-01';
  const u = until ? String(until).slice(0, 10) : '9999-12-31';
  const now = String(today || new Date().toISOString()).slice(0, 10);
  const whole = (y) => f <= `${y}-01-01` && (u >= `${y}-12-31` || u >= now);
  for (let y = a; y <= b; y += 1) if (whole(y) && new RegExp(`(?<!\\d)${y}(?!\\d)`).test(String(text))) return true;
  return false;
}

// 31 Dec (Sneha, "How many dealers does Asian Paints have?": the annual report
// says 72,873 in a table, but the pages found by meaning only talk about dealers):
// when the question asks for a number of a company and no page found gives it,
// that company's pages with a number right next to the word asked come first (at
// most NUMBER_PAGES, once per question and company). Nothing asked, nothing
// found, or a failed read: exactly as before.
const NUMBER_PAGES = 3;
const numberPageSearches = new WeakMap();
const numberQuestion = (inputs, ctx) => {
  const u = (ctx && ctx.understood) || {};
  if (!(inputs.companies || []).length) return null;
  return require('./reportNumbers').numberAsked(u.question_text || u.question_typed || '', [...inputs.companies, ...(inputs.countries || []), ...(u.places || []), (u.client && u.client.company_name) || '']);
};
async function pagesWithNumber(s, inputs, ctx, found) {
  const asked = numberQuestion(inputs, ctx);
  if (!asked || !asked.things.length || typeof s.readCustomDocuments !== 'function' || typeof s.matchCustomPieces !== 'function' || typeof s.readCustomHits !== 'function') return [];
  const rn = require('./reportNumbers');
  const gives = (text) => (asked.money ? Math.max(rn.givesNumberOf(text, asked.things), rn.givesAmountOf(text, asked.things) * 2) : rn.givesNumberOf(text, asked.things));
  if (!numberPageSearches.has(ctx.understood)) numberPageSearches.set(ctx.understood, new Map());
  const done = numberPageSearches.get(ctx.understood);
  const key = inputs.companies.join('|');
  if (!done.has(key)) {
    done.set(key, (async () => {
      const documents = await s.readCustomDocuments({ clientId: ctx.clientId });
      const u = ctx.understood || {};
      const every = [...new Set([...inputs.companies, ...knownCompanies(u).filter((k) => !inputs.companies.some((c) => sameCompany(c, k)))])];
      const byCompany = rn.documentsOfCompanies(documents, every, isCommonWord, { all: true, industry: (u.client && u.client.industry) || '' });
      const docs = inputs.companies.flatMap((c) => byCompany.get(c) || []);
      if (!docs.length) return { docs, hits: [] };
      const rows = await s.matchCustomPieces({ clientId: ctx.clientId, documentIds: docs.map((d) => d.id), regexes: [rn.databasePattern(asked.things)], limit: 200 });
      const best = rows.map((r) => ({ r, score: gives(`${r.heading || ''}. ${r.text}`) })).filter((x) => x.score >= 2).sort((a, b) => b.score - a.score).slice(0, NUMBER_PAGES);
      const hits = best.length ? await s.readCustomHits({ clientId: ctx.clientId, ids: best.map((x) => x.r.id) }) : [];
      return { docs, hits: best.map((x) => hits.find((h) => h.pieceId === x.r.id)).filter(Boolean) };
    })().catch(() => ({ docs: [], hits: [] })));
  }
  const { docs, hits } = await done.get(key);
  const mine = new Set(docs.map((d) => d.id));
  if (!hits.length || found.some((h) => mine.has(h.documentId) && gives(h.text) >= 4)) return [];
  return hits.map((h) => ({ ...h, wordPlace: 1, by_number: true }));
}

async function withCustomSources(out, inputs, ctx) {
  const on = customOn === null ? CUSTOM_SOURCES_ON : customOn;
  const s = getStore();
  if (!on || !out || !Array.isArray(out.items) || typeof s.searchCustom !== 'function') return out;
  const notes = [];
  const reasons = {};
  // 29 Nov (doccheck #19 "What capital expenditures did Meta expect for
  // 2022?"): the search words of a job leave the year out ("Meta expected
  // capital expenditures"), and the page saying "We expect 2022 capital
  // expenditures ..." was too far. The documents are searched with the
  // user's own question too (once per question, kept for every search), and
  // the two lists are taken in turn.
  const asked = ctx.understood && String(ctx.understood.question_text || ctx.understood.question_typed || '').trim();
  const search = (question) => s.searchCustom({ question, clientId: ctx.clientId, limit: CUSTOM_MAX_ITEMS * 3 });
  let byQuestion = null;
  if (asked && ctx.understood) {
    if (!questionSearches.has(ctx.understood)) questionSearches.set(ctx.understood, search(asked));
    byQuestion = questionSearches.get(ctx.understood);
  }
  const words = searchTextOf(inputs.query);
  const [qr, sr] = await Promise.allSettled([byQuestion || Promise.resolve(null), words && words !== asked ? search(words) : Promise.resolve(null)]);
  const lists = [qr, sr].filter((r) => r.status === 'fulfilled' && r.value).map((r) => r.value);
  const failed = [qr, sr].filter((r) => r.status === 'rejected');
  if (!lists.length && failed.length) {
    return { ...out, note: [out.note, `the client's documents could not be searched (${String(failed[0].reason && failed[0].reason.message).slice(0, 100)}); the answer uses the news only`].filter(Boolean).join('; ') };
  }
  if (failed.length) notes.push(`documents: one of the two searches failed (${String(failed[0].reason && failed[0].reason.message).slice(0, 80)})`);
  const off = lists.find((f) => f.wordSearch === 'off');
  if (off) notes.push(`documents: word search is off (${String(off.wordSearchProblem || '').slice(0, 80)}), meaning search only`);
  const hits = [];
  const seenHit = new Set();
  const results = lists.map((f) => f.results || []);
  const withNumber = await pagesWithNumber(s, inputs, ctx, results.flat().filter((h) => (h.meaningScore != null && h.meaningScore >= CUSTOM_MIN_MEANING) || (h.wordPlace != null && h.wordPlace <= CUSTOM_MAX_WORD_PLACE)));
  if (withNumber.length) { results.unshift([]); hits.push(...withNumber); withNumber.forEach((h) => seenHit.add(h.pieceId)); notes.push(`documents: ${withNumber.length} page(s) with the number asked put first`); }
  for (let k = 0; results.some((r) => k < r.length); k += 1) {
    for (const r of results) {
      const h = r[k];
      const key = h && (h.pieceId || `${h.documentId}:${h.pieceNo}`);
      if (!h || seenHit.has(key)) continue;
      seenHit.add(key);
      hits.push(h);
    }
  }
  if (!hits.length) return out;

  const dated = inputs.date_from || inputs.date_to;
  const until = inputs.date_to ? readUntil(inputs, ctx.understood) : null;
  // 29 Nov ("What was Meta's revenue in 2021?" on Meta's 10-K): the pages
  // say "we", only the cover says "Meta". When a company or place is asked,
  // the cover of each document (its first CUSTOM_COVER_PIECES pieces) counts too.
  const covers = new Map();
  if ((inputs.companies || []).length || (inputs.countries || []).length) {
    const ids = [...new Set(hits.map((h) => h.documentId).filter(Boolean))];
    if (ids.length && typeof s.readCustomCovers === 'function') {
      try {
        for (const r of await s.readCustomCovers({ clientId: ctx.clientId, documentIds: ids, pieces: CUSTOM_COVER_PIECES })) {
          covers.set(r.document_id, `${covers.get(r.document_id) || ''} ${r.text}`);
        }
      } catch (e) {
        notes.push(`documents: the covers could not be read (${String(e.message).slice(0, 80)}), each piece must name the company or place itself`);
      }
    }
  }
  const kept = [];
  const number = numberQuestion(inputs, ctx);
  const pageTexts = new Map();
  for (const hit of hits) {
    const close = (hit.meaningScore != null && hit.meaningScore >= CUSTOM_MIN_MEANING) || (hit.wordPlace != null && hit.wordPlace <= CUSTOM_MAX_WORD_PLACE);
    if (!close) { count(reasons, 'documents: not close enough to the question'); continue; }
    const it = customToItem(hit);
    const text = `${it.title} ${it.text}`;
    if (dated) {
      // 29 Nov ("What are the beauty market trends in 2026?"): an uploaded
      // PDF has no date, so every piece of "NIQ State of Beauty 2026" was
      // left out. An undated piece is kept when its document name or text
      // names a year of the period asked ("2026"); other undated pieces stay out.
      // 29 Nov (doccheck #26 / #30, "How much does Lumiere expect serum
      // sales to grow in 2027?"): a future period is searched in the last 12
      // months (news cannot be from the future), but a plan or forecast in
      // the client's own document names the year ASKED ("2027"). The years
      // of the period the user asked (Step 5) count too.
      const askedTime = (ctx.understood && ctx.understood.time) || null;
      const today = ctx.understood && ctx.understood.today;
      const namesAskedYear = Boolean(askedTime && (askedTime.from || askedTime.to) && namesYearOf(text, askedTime.from, askedTime.to, today));
      if (!it.date && !namesYearOf(text, inputs.date_from, until, today) && !namesAskedYear) { count(reasons, 'documents: no date, and no year of the period asked in the document'); continue; }
      if (it.date && ((inputs.date_from && it.date < String(inputs.date_from).slice(0, 10)) || (until && it.date > String(until).slice(0, 10)))) { count(reasons, 'documents: outside the dates asked'); continue; }
    }
    const cover = covers.get(hit.documentId) || '';
    const withCover = { ...it, text: `${it.text} ${cover}` };
    if ((inputs.countries || []).length && !inputs.countries.some((p) => textNamesPlace(`${text} ${cover}`, p))) { count(reasons, 'documents: neither the piece nor its cover names the place asked'); continue; }
    if ((inputs.companies || []).length && !inputs.companies.some((c) => namesCompanyAsTyped(withCover, c, asked))) { count(reasons, 'documents: neither the piece nor its cover names the company asked'); continue; }
    if ((inputs.not_countries || []).some((p) => textNamesPlace(text, p))) { count(reasons, 'documents: name a place left out'); continue; }
    if ((inputs.not_companies || []).some((c) => namesCompany(it, c))) { count(reasons, 'documents: name a company left out'); continue; }
    // 29 Nov (doccheck #21 "Where is Meta Platforms headquartered?"): page 11
    // says "Our headquarters are located in Menlo Park" and passed because
    // its cover names Meta; the facts step then removed that fact as "not
    // about Meta Platforms" (the piece says "our"). The piece is tagged with
    // the company / place it passed for, so every later check agrees.
    it.companies = (inputs.companies || []).filter((c) => namesCompanyAsTyped(withCover, c, asked));
    it.countries = (inputs.countries || []).filter((p) => textNamesPlace(`${text} ${cover}`, p));
    if (hit.by_number) it.score = 0.99;   // first among the pages the AI reads
    if (number) pageTexts.set(it, hit.text);
    kept.push(it);
    if (kept.length >= CUSTOM_MAX_ITEMS) break;
  }
  if (!kept.length) {
    const why = Object.entries(reasons).map(([k, v]) => `${k} (${v})`).join(', ');
    return { ...out, note: [out.note, ...notes, why ? `no document piece added: ${why}` : null].filter(Boolean).join('; ') };
  }

  if (number) await sayNumberRows(pageTexts, number, s, ctx);
  await readOnInTables(kept, s, ctx, notes);

  // Merge by score: a document piece goes before the first news that is less close
  const items = [...out.items];
  for (const it of kept) {
    const at = items.findIndex((n) => n.module !== 'custom' && (n.score == null || (it.score != null && n.score < it.score)));
    if (it.score == null || at === -1) items.push(it); else items.splice(at, 0, it);
  }
  const names = [...new Set(kept.map((it) => it.document.name).filter(Boolean))];
  notes.push(`${kept.length} pieces of the client's own documents added (${names.join(', ')})`);
  const removed = { ...(out.removed || { count: 0, reasons: {} }) };
  removed.reasons = { ...(removed.reasons || {}), ...reasons };
  removed.count = Object.values(removed.reasons).reduce((a, b) => a + b, 0);
  return { ...out, items, removed, documents: kept.length, note: [out.note, ...notes].filter(Boolean).join('; ') };
}

// ── SEC 10-K filings (Layer 2, part 2; design: claude/secSourceDesign.md) ──
// 3 Dec (Sneha): added after the news and the documents, ONLY when .env says
// DR_SEC_SOURCES=on and the search names a company in our SEC data. Off =
// secInChat.js is never even loaded, the result is the same object as
// before. A problem is a note only (secInChat.js never throws).
let secOn = null;
/** Tests: turn the SEC filings on / off; null = .env (DR_SEC_SOURCES). */
function useSecSources(on) { secOn = on; }
async function withSecSources(out, inputs, ctx) {
  const on = secOn === null ? SEC_SOURCES_ON : secOn;
  if (!on || !out || !Array.isArray(out.items)) return out;
  // 3 Dec (seccheck #36, "AAPL net income 2024"): a search naming no company
  // still looks at SEC when the question has a word typed like a ticker
  // (capitals, not an English word, not a place); otherwise SEC is never read
  // 4 Dec: ... or the question is a framework / risk analysis of an
  // industry whose largest companies are being picked (ctx.secIndustry)
  if (!(inputs.companies || []).length && !tickerLikeWords(ctx && ctx.understood).length) {
    if (!(ctx && ctx.secIndustry)) return out;
    return require('./secInChat').addSecSources(out, inputs, ctx, searchTextOf(inputs.query), { industryOnly: true });
  }
  return require('./secInChat').addSecSources(out, inputs, ctx, searchTextOf(inputs.query));
}
function tickerLikeWords(u) {
  const typed = String((u && (u.question_typed || u.question_text)) || '');
  return [...new Set(typed.match(/\b[A-Z]{2,5}(?:\.[A-Z])?\b/g) || [])].filter((w) => {
    const p = standardPlace(w);
    return !isEnglishWord(w.toLowerCase()) && !(p && (PLACES[p] || REGION_MEMBERS[p]));
  });
}

// The SEC ranking of a question (or null): runs next to the jobs; its one
// AI call (the companies of an industry) goes through the same AI door and
// counts in the same AI calls of the question.
// 4 Dec: the largest companies of the industry of a framework / risk
// analysis naming no company (or null): picked next to the jobs, its one AI
// call (shared 1-hour memory with rankings) counted in the question's calls
function startSecIndustry(understood, ctx) {
  const on = secOn === null ? SEC_SOURCES_ON : secOn;
  const u = understood || {};
  if (!on || !isDeepQuestion(u) || (u.companies || []).length) return null;
  const pickCtx = { ...ctx, job: { ai_calls: 0, ai_problems: [], removed_examples: [], replies: [] } };
  const askAI = ({ industry, companyList }) => askAi('sec_pick_industry', { industry, company_list: companyList }, pickCtx, needsList('tickers'), SEC_PICK_TOKENS);
  return require('./secInChat').industryLeadersForQuestion({ understood, askAI });
}
function startSecRanking(understood, ctx) {
  const on = secOn === null ? SEC_SOURCES_ON : secOn;
  if (!on) return null;
  const rankCtx = { ...ctx, job: { ai_calls: 0, ai_problems: [], removed_examples: [], replies: [] } };
  const askAI = ({ industry, companyList }) => askAi('sec_pick_industry', { industry, company_list: companyList }, rankCtx, needsList('tickers'), SEC_PICK_TOKENS);
  return require('./secInChat').rankingForQuestion({ understood, askAI });
}

// 31 Dec (Sneha, "top 5 paint companies" showed no revenue and no chart: the
// ranking came from SEC filings, US-listed companies only): the client and its
// competitors ranked by the full-year number in their uploaded reports
// (reportNumbers.js). Only when the SEC ranking is not for this client, with the
// documents search and the document charts switched on. Runs next to the jobs, one
// AI call (a second one for the companies the first one missed) counted in the
// question's calls. A problem is a note only.
let reportRankingOn = null;
/** Tests: turn the ranking from uploaded reports on / off; null = .env (DR_DOC_CHARTS). */
function useReportRanking(on) { reportRankingOn = on; }
function startReportRanking(understood, ctx) {
  const cfg = require('./chatConfig');
  if (!(customOn === null ? CUSTOM_SOURCES_ON : customOn) || !(reportRankingOn === null ? cfg.DOC_CHARTS_ON : reportRankingOn)) return null;
  const s = getStore();
  if (typeof s.readCustomDocuments !== 'function' || typeof s.matchCustomPieces !== 'function') return null;
  const run = (async () => {
    const sec = require('./secInChat');
    // ("top 5 ... companies except X": the group is read without the part left out;
    // Step 5 knows who is left out)
    const cutOut = (q) => String(q || '').split(/\b(?:except|excluding|without|other than|apart from|besides|but not)\b/i)[0];
    // two or more companies named with a number of their reports ("Compare the yearly
    // revenue of A, B and C"): the same table for exactly these companies
    const spec = require('./reportNumbers').namedAsked(understood)
      || await sec.rankingAsked({ ...understood, question_text: cutOut(understood && (understood.question_text || understood.question_typed)) }, { anyPlace: true }).catch(() => null);
    if (!spec) return null;
    if ((secOn === null ? SEC_SOURCES_ON : secOn) && sec.secFitsClient(understood)) return null;
    const ask = async (vars) => {
      const template = (await readPrompt(cfg.REPORT_NUMBER_PROMPT_ID)) || (await readPrompt(cfg.DOC_CHART_PROMPT_ID));
      if (!template) throw new Error(`the prompts ${cfg.REPORT_NUMBER_PROMPT_ID} and ${cfg.DOC_CHART_PROMPT_ID} are missing or off`);
      if (ctx.ai.used >= ctx.ai.budget) throw new Error('no AI call left');
      ctx.ai.used += 1;
      const reply = await callAi([{ role: 'user', content: fillVars(template, vars) }], { temperature: 0, max_tokens: cfg.REPORT_NUMBER_MAX_TOKENS, timeout: cfg.DOC_CHART_TIMEOUT_MS, maxRetries: 1 });
      // (a reply cut off in the middle: every whole row before the cut counts)
      const o = strictReply(reply);
      return o !== undefined ? o : readReply(reply);
    };
    return require('./reportNumbers').rankCompanies({ understood, spec, clientId: ctx.clientId, store: s, today: (understood && understood.today) || new Date().toISOString().slice(0, 10), isCommon: isCommonWord, ask, same: sameCompany });
  })();
  return withTimeout(run, cfg.REPORT_RANK_TIMEOUT_MS || 40000)
    .catch((e) => ({ ranking: null, hits: [], notes: [`the numbers of the uploaded reports: not made (${String(e.message).slice(0, 120)})`] }));
}
// 30 Dec (Sneha, dashboard: "What are today's opportunities?" said "one
// clear opportunity" while the Find Opportunities tab had 3 that day; the 3
// searches by meaning ("business opportunities", "market opportunity
// signals" ...) never picked SPML Infra's Power Grid order): a search kept to
// a short period (at most SHORT_PERIOD_DAYS days) also takes the other news
// of those days, read by date with the same filters as a structured search,
// up to the usual number per search. The news found by meaning stays first;
// a longer period is exactly as before. No AI call is added.
const SHORT_PERIOD_DAYS = 3;
const daysBetween = (a, b) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86400000);
async function wholeShortPeriod(byMeaning, byDate, inputs, ctx) {
  const out = await byMeaning(inputs, ctx);
  const from = inputs && inputs.date_from;
  const to = (inputs && inputs.date_to) || from;
  if (!out || !from || !/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to)) return out;
  const span = daysBetween(from, to);
  if (!(span >= 0 && span < SHORT_PERIOD_DAYS)) return out;
  const cap = Math.min(Number(inputs.max_items) || RUN_LIMITS.search_max_signals, RUN_LIMITS.search_max_signals);
  const have = out.items || [];
  if (have.length >= cap) return out;
  let more;
  try { more = await byDate({ ...inputs, max_items: cap }, ctx); } catch (e) { return out; }
  const seen = new Set(have.map((it) => it.source_id));
  const added = ((more && more.items) || []).filter((it) => it && it.source_id && !seen.has(it.source_id)).slice(0, cap - have.length);
  if (!added.length) return out;
  const note = `short period (${from}${to !== from ? ` to ${to}` : ''}): ${added.length} more news of those dates added (read by date)`;
  return { ...out, items: [...have, ...added], note: [out.note, note].filter(Boolean).join('; ') };
}

const withWholeShortPeriod = (inputs, ctx) => wholeShortPeriod(retrieveNews, structuredSearch, inputs, ctx);

async function retrieveData(inputs, ctx) {
  return withPinned(await withIndustryCheck(await withSecSources(await withEarlierNews(await withAreaNews(await withCustomSources(await newestDayInstead(withWholeShortPeriod, inputs, ctx), inputs, ctx), inputs, ctx), inputs, ctx), inputs, ctx), ctx, inputs), ctx);
}

// 31 Dec (Sneha, "What are our competitors doing in South India?" said there is no
// such activity, while our news name Kerala, Karnataka and Telangana): a place the
// chat does not know was only searched by its words, and news name the state or the
// city, not the area. placeParts.js asks the AI once what is inside such a place
// (any area of any country); every search of the question then puts the news that
// name one of these places first (at most AREA_FIRST, closest to the question first,
// the same filters as always), and the usual news after them. No such place in the
// question, no prompt, no AI call left, or a failed read: exactly as before.
const AREA_FIRST = 12;
const AREA_READ = 120;           // news read per tab
const AREA_CACHE_MAX = 300;
const areaCache = new Map();     // place + client country -> area, or null (not a real place)
/** Tests: forget the areas asked before. */
function clearAreas() { areaCache.clear(); }
function startAreas(understood, ctx) {
  const parts = require('./placeParts');
  const asked = parts.placesToAsk(understood);
  if (!asked.length) return null;
  const cfg = require('./chatConfig');
  const u = understood || {};
  const country = (u.client && u.client.country) || '';
  const keyOf = (name) => `${plain(name)}|${plain(country)}`;
  const holder = { list: [], note: null, ready: null, reads: new Map() };
  const ask = async () => {
    const open = asked.filter((n) => !areaCache.has(keyOf(n)));
    if (open.length) {
      const template = await readPrompt(cfg.PLACE_PARTS_PROMPT_ID);
      if (!template) { holder.note = `places: the prompt ${cfg.PLACE_PARTS_PROMPT_ID} is missing or off, so ${open.join(', ')} is searched by its words only`; return []; }
      if (ctx.ai.used >= ctx.ai.budget) { holder.note = `places: no AI call left to look up ${open.join(', ')}`; return []; }
      ctx.ai.used += 1;
      const reply = await callAi([{ role: 'user', content: fillVars(template, { question: u.question_typed || u.question_text || '', places: open.map((n) => `- ${n}`).join('\n'), country: country || 'not known' }) }],
        { temperature: 0, max_tokens: 1200, timeout: cfg.PLACE_PARTS_TIMEOUT_MS, maxRetries: 1 });
      const o = strictReply(reply);
      const got = o !== undefined ? o : readReply(reply);
      if (!got || !Array.isArray(got.places)) { holder.note = `places: what is inside ${open.join(', ')} could not be read`; return []; }
      const found = parts.readParts(got, open);
      if (areaCache.size > AREA_CACHE_MAX) areaCache.clear();
      for (const n of open) areaCache.set(keyOf(n), found.find((a) => plain(a.name) === plain(n)) || null);
    }
    return asked.map((n) => areaCache.get(keyOf(n))).filter(Boolean);
  };
  holder.ready = withTimeout(ask(), cfg.PLACE_PARTS_TIMEOUT_MS + 1000)
    .catch((e) => { holder.note = `places: what is inside ${asked.join(', ')} could not be looked up (${String(e.message).slice(0, 80)})`; return []; })
    .then((list) => { holder.list = list; return list; });
  return holder;
}
// the news that name a place inside the area: [{ it, part }], the closest first
async function newsOfArea(area, inputs, ctx, modules, notes) {
  const parts = require('./placeParts');
  const s = getStore();
  const keys = new Map(modules.map((m) => [m, new Set()]));
  const byTag = parts.countriesOf(area);
  const regex = parts.databasePattern(area);
  // (every search of the question asks the same of the database: read once)
  const read = async (m, how) => {
    const t = TABLES[m];
    const to = readUntil(inputs, ctx.understood);
    const id = [area.name, m, how.column, how.regex ? 'text' : 'tag', inputs.date_from || '', to || ''].join('|');
    if (!ctx.area.reads.has(id)) {
      ctx.area.reads.set(id, Promise.resolve(s.readTagged(t.table, { clientId: ctx.clientId, keyCol: t.key, dateCol: t.dateCol, from: inputs.date_from, to, limit: TAGGED_MAX_SIGNALS, ...how }))
        .catch(() => []));   // a failed read: this column is not read
    }
    (await ctx.area.reads.get(id)).forEach((k) => keys.get(m).add(k));
  };
  // (a group of countries: the news tagged with one of them)
  const tag = byTag.length ? tagPatterns({ countries: byTag }, ctx.understood, 'place') : null;
  const [ofCompanies] = await Promise.all([
    (inputs.companies || []).length ? readTags(tagPatterns(inputs, ctx.understood, 'company'), inputs, ctx, modules).catch(() => null) : null,
    ...modules.flatMap((m) => [TABLES[m].placeCol, TABLES[m].titleCol, (TABLES[m].textCols || [])[0]].filter(Boolean).map((column) => read(m, { column, regex }))),
    ...(tag ? modules.filter((m) => TABLES[m].placeCol).map((m) => read(m, { column: TABLES[m].placeCol, patterns: tag.patterns })) : []),
  ]);
  const toRead = new Map();
  for (const [m, found] of keys) {
    const own = new Set((ofCompanies && ofCompanies.byModule[m]) || []);
    const list = [...found].sort((a, b) => (own.has(b) ? 1 : 0) - (own.has(a) ? 1 : 0)).slice(0, AREA_READ);
    if (list.length) toRead.set(m, new Map(list.map((k) => [k, { score: null, url: null }])));
  }
  if (!toRead.size) return [];
  const items = applyFilters(await rowsToItems(toRead, ctx.clientId, {}), inputs, ctx.understood, notes, true).items;
  const inArea = items.map((it) => ({ it, part: parts.partIn(it, area) })).filter((x) => x.part);
  if (!inArea.length) return [];
  const close = await closenessToQuestion(inArea.map((x) => x.it), ctx, modules);
  const near = (x) => (close && close.has(x.it.source_id) ? close.get(x.it.source_id) : null);
  // a place holds news on every topic: one too far from the question is left out, as
  // in any search (news of a company asked stays)
  return inArea.map((x) => ({ ...x, score: near(x) })).filter((x) => (inputs.companies || []).length || x.score == null || x.score >= MIN_SEARCH_SCORE)
    .sort((a, b) => (b.score == null ? MIN_SEARCH_SCORE : b.score) - (a.score == null ? MIN_SEARCH_SCORE : a.score) || String(b.it.date || '').localeCompare(String(a.it.date || '')));
}
async function addAreaNews(out, inputs, ctx) {
  const parts = require('./placeParts');
  const areas = parts.areasFor(await ctx.area.ready, inputs.query);
  if (!areas.length) return out;
  const moved = out.moved_to_newest && out.moved_to_newest.newest;
  const at = moved ? { ...inputs, date_from: moved, date_to: moved } : inputs;
  const modules = modulesOf(inputs);
  const notes = [];
  const lists = await Promise.all(areas.map((a) => newsOfArea(a, at, ctx, modules, notes).catch(() => [])));
  const labelOf = (it) => { for (const a of areas) { const p = parts.partIn(it, a); if (p) return plain(p) === plain(a.name) ? a.name : `${a.name}: ${p}`; } return null; };
  const cap = Math.min(Number(inputs.max_items) || RUN_LIMITS.search_max_signals, RUN_LIMITS.search_max_signals);
  // several areas ("South and North"): in turns, so each has its news
  const first = [];
  const ids = new Set();
  const titles = new Set();
  // (pages of one document share its title: only news are the same by title)
  const take = (it) => { const k = isNews(it) ? plain(it.title) : ''; if (ids.has(it.source_id) || (k && titles.has(k))) return false; ids.add(it.source_id); if (k) titles.add(k); return true; };
  for (let k = 0; first.length < Math.min(AREA_FIRST, cap) && lists.some((l) => k < l.length); k += 1) {
    for (const l of lists) if (l[k] && first.length < Math.min(AREA_FIRST, cap) && take(l[k].it)) first.push({ ...l[k].it, score: l[k].score == null ? l[k].it.score : Math.round(l[k].score * 1000) / 1000 });
  }
  const rest = (out.items || []).filter(take);
  const items = [...first, ...rest.filter(labelOf), ...rest.filter((it) => !labelOf(it))].slice(0, Math.max(cap, (out.items || []).length)).map((it) => { const area = labelOf(it); return area ? { ...it, area } : it; });
  const named = [...new Set(items.filter((it) => it.area).map((it) => it.area.split(': ').pop()))];
  const what = areas.map((a) => a.name).join(', ');
  const note = named.length ? `${items.filter((it) => it.area).length} news that name a place inside ${what} put first (${named.slice(0, 8).join(', ')})` : `no news names a place inside ${what}`;
  const before = String(out.note || '').split('; ').filter((n) => n && !(items.length && n === 'nothing found for this search'));
  return { ...out, items, note: [...before, note].join('; ') };
}
async function withAreaNews(out, inputs, ctx) {
  if (!ctx.area || !out || !Array.isArray(out.items) || typeof getStore().readTagged !== 'function') return out;
  // never longer than the time this search still has
  const left = Math.min(15000, (ctx.job && ctx.job.deadline ? ctx.job.deadline - Date.now() : 15000) - 1500);
  if (left < 500) return out;
  try { return await withTimeout(addAreaNews(out, inputs, ctx), left); } catch (e) {
    return { ...out, note: [out.note, `the news of the area asked could not be read (${String(e.message).slice(0, 80)})`].filter(Boolean).join('; ') };
  }
}

// 21 Dec (Govind's review #2: "What is the latest news on FMCG industry in
// India?" for Asian Paints got paint news, written as "FMCG and coatings
// news"). The client's data has no news ABOUT FMCG: the word is only inside
// a few texts (a person's past job, a page of an annual report). The search
// by meaning then gave the closest news, which is paint news.
// General rule (any client, any industry, no word list): an INDUSTRY the
// user names in the question (Step 5 "industries", its words typed in the
// question, not the client's own industry) must be the subject of some news:
// each of its words in a news TITLE (any tab, any date), or in the SUMMARY
// of at least INDUSTRY_SUMMARY_MIN news. When no named industry passes, the
// search keeps only the client's document pieces whose title / heading names
// it, and the answer says plainly that the data has no news about it
// (output.industry_absent). A failed read, no industry named, or the
// client's own industry: nothing changes. Only when .env says
// DR_INDUSTRY_CHECK=on (off = exactly as before).
let industryOn = null;
/** Tests: turn the industry check on / off; null = .env (DR_INDUSTRY_CHECK). */
function useIndustryCheck(on) { industryOn = on; }
const industryChecks = new WeakMap();   // key: the question's understood object
// words that make a phrase an industry, not what it is about (small grammar set)
// 24 Dec (Sneha's data check, "Which port projects could be opportunities for
// us?": "port projects" was read as an industry and 19 port news that never
// write "projects" (APSEZ, Hambantota) were left out): "project(s)" is a
// kind word too, so "port projects" is checked by "port"
const INDUSTRY_KIND_WORDS = new Set(['industry', 'industries', 'sector', 'sectors', 'market', 'markets', 'segment', 'segments',
  'space', 'business', 'businesses', 'category', 'categories', 'company', 'companies', 'firms', 'players', 'trade', 'and', 'project', 'projects']);
// a word as a whole word, also with a plural ending ("paint" ~ "paints", "coating" ~ "coatings")
function industryWordRegex(w) {
  const stem = w.length > 4 && /s$/.test(w) && !/ss$/.test(w) ? w.slice(0, -1) : w;
  return `(^|[^a-z0-9])(${stem.replace(/[^a-z0-9]/g, '')})(s|es)?([^a-z0-9]|$)`;
}
// 28 Dec (Sneha's test, "Give me updates on fisheris industry": the question
// step wrote the industry as "fisheries", the user typed "fisheris", so the
// word was not "typed" and the industry was never checked; the answer was
// about ship coatings): a word of the industry also counts as typed when the
// user typed it with a small slip (5+ letters, the same first 2 letters, 1
// letter different, 2 for a word of 8+ letters)
function editDistance(a, b) {
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++) d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
  return d[a.length][b.length];
}
const typedWithSlip = (t, w) => t.length >= 5 && w.length >= 5 && t !== w && t.slice(0, 2) === w.slice(0, 2)
  && Math.abs(t.length - w.length) <= 2 && editDistance(t, w) <= (w.length >= 8 ? 2 : 1);
function industryWordsOf(industry, u) {
  const typed = plain((u && (u.question_typed || u.question_text)) || '').split(' ');
  const own = plain((u && u.client && u.client.company_name) || '').split(' ');
  return [...new Set(plain(industry).split(' ').filter((w) => w.length >= 3 && /[a-z]/.test(w)
    && !INDUSTRY_KIND_WORDS.has(w) && !own.includes(w) && !PLACES[standardPlace(w)] && (typed.includes(w) || typed.some((t) => typedWithSlip(t, w)))))];
}
// 21 Dec (Sneha: "not just industry, also something which is not available
// in the data, even in the paint industry"): the same check for the PRODUCTS
// the user names (Step 5 "products", typed in the question) and for the
// special words of the question (not English, not a company or a place:
// "FMCG", a brand, a code). These need less: a title or ONE summary (a
// product or a name is narrow; a passing mention is still about it). A
// special word typed with one letter wrong that the titles hold ("Ingevty")
// counts as found, as in the search; a word too short or one letter from an
// English word ("Shalimer") is not checked at all (it may be a typo). Each kind is checked on its own; when
// one kind is named and none of it is in the news, the answer says so.
const sameAs = (x, y) => plain(x) === plain(y);
// the word as the user typed it ("fmcg" -> "FMCG")
function typedForm(word, question) {
  const m = String(question || '').match(new RegExp(`(^|[^\\p{L}\\p{N}])(${word.split('').map((ch) => ch.replace(/[^a-z0-9]/g, '')).join('')})(?=$|[^\\p{L}\\p{N}])`, 'iu'));
  return m ? m[2] : word;
}
async function industryAbsent(ctx) {
  const u = ctx.understood;
  if (!u || !ctx.clientId) return null;
  if (industryChecks.has(u)) return industryChecks.get(u);
  const run = (async () => {
    const s = getStore();
    if (typeof s.readTagged !== 'function') return null;
    const question = u.question_typed || u.question_text || '';
    const ownIndustry = plain((u.client && u.client.industry) || '');
    const named = (list) => (list || []).map((x) => String(x || '').trim()).filter(Boolean)
      .filter((x) => !ownIndustry || plain(x) !== ownIndustry)
      .map((name) => ({ name, words: industryWordsOf(name, u) }))
      .filter((x) => x.words.length);
    const industries = named(u.industries);
    const products = named(u.products).filter((p) => !industries.some((i) => sameAs(i.name, p.name)));
    const covered = new Set([...industries, ...products].flatMap((x) => x.words));
    const companyNames = (u.companies || []).map((c) => (c && ((c.matched && c.matched.name) || c.name)) || c).filter((x) => typeof x === 'string');
    // 21 Dec (baseline run, 3 questions broken: "Infra.Market", "Anti-dumping",
    // "Low-VOC and bio-based" were read as the special words "inframarket",
    // "antidumping", "lowvoc" that no news writes that way): only a word the
    // user typed as ONE plain word is checked, never one joined from a dot or
    // a hyphen (those are searched as before)
    const typedWords = new Set(plain(question).split(' '));
    const special = rareWordsOf(question, { companies: companyNames, countries: u.places || [] }, u)
      // only a word that can be checked surely: 5-20 letters and not one
      // letter away from an English word (else it may be a typo of a name,
      // "Shalimer"; then nothing changes, the search goes on as before)
      .filter((w) => /^[a-z]+$/.test(w) && typedWords.has(w) && !covered.has(w) && fuzzyRegex([w]) && !typoOfEnglishWord(w) && !tabWordTypo(w))
      .map((w) => ({ name: typedForm(w, question), words: [w], special: true }));
    if (!industries.length && !products.length && !special.length) return null;
    // how many news name the word: in a title, and in summaries (up to need)
    const found = async (w, need, fuzzy) => {
      const regex = fuzzy ? fuzzyRegex([w]) : industryWordRegex(w);
      if (!regex) return false;
      const reads = Object.values(TABLES).flatMap((t) => [
        s.readTagged(t.table, { clientId: ctx.clientId, keyCol: t.key, column: t.titleCol, regex, dateCol: t.dateCol, limit: 1 }).then((k) => k.length >= 1),
        !fuzzy && (t.textCols || []).length ? s.readTagged(t.table, { clientId: ctx.clientId, keyCol: t.key, column: t.textCols[0], regex, dateCol: t.dateCol, limit: need }) : Promise.resolve([]),
      ]);
      const got = await Promise.all(reads);
      const titled = got.filter((x) => x === true).length > 0;
      const inSummaries = got.filter(Array.isArray).reduce((a, k) => a + k.length, 0);
      return titled || inSummaries >= need;
    };
    // a kind is "in the news" when one of its names has ALL its words there
    const kindAbsent = async (list, need, fuzzyToo) => {
      if (!list.length) return false;
      for (const a of list) {
        const each = await Promise.all(a.words.map(async (w) => (await found(w, need, false)) || (fuzzyToo && found(w, need, true))));
        if (each.every(Boolean)) return false;
      }
      return true;
    };
    let absent;
    try {
      absent = [
        { kind: 'industry', list: industries, out: await kindAbsent(industries, INDUSTRY_SUMMARY_MIN, false) },
        { kind: 'product', list: products, out: await kindAbsent(products, 1, false) },
        { kind: 'word', list: special, out: await kindAbsent(special, 1, true) },
      ].filter((k) => k.out);
    } catch (e) {
      return null;   // a failed read: nothing changes
    }
    if (!absent.length) return null;
    const all = absent.flatMap((k) => k.list);
    return { names: [...new Set(all.map((a) => a.name))], words: [...new Set(all.flatMap((a) => a.words))], industry: absent.some((k) => k.kind === 'industry') };
  })();
  industryChecks.set(u, run);
  return run;
}
// 21 Dec (baseline q91 / q88, "Latest cosmetics launches in Korea", "Latest
// news on the cement industry in India"): the industry IS named somewhere in
// the data ("cosmetic-grade mica", Asian Paints' white cement plant), so the
// check above passed, but most news the SEARCH found never name it (Korean
// paint launches, construction leads): the answer was about something else.
// For an industry the user names that is NOT the client's own (no word of
// the client's industry in it: "decorative paints" is the client's own, not
// checked), only the news found that name it (title or text) are kept; none
// left -> the answer says the data has no news about it. A word is matched
// with its common endings ("cosmetic" ~ "cosmetics", "waterproof" ~
// "waterproofing"; small grammar set).
const noEnding = (w) => String(w).replace(/(ings|ing|es|s|ed)$/, '');
const namesWord = (text, w) => new RegExp(`(^|[^a-z0-9])${noEnding(w).replace(/[^a-z0-9]/g, '')}`, 'i').test(text);
const namesWordsTogether = (text, words) => new RegExp(`(^|[^a-z0-9])${words.map((w) => `${noEnding(w).replace(/[^a-z0-9]/g, '')}[a-z]*`).join('\\s+(?:and\\s+)?')}($|[^a-z0-9])`, 'i').test(text);
function foreignIndustries(u) {
  if (!u) return [];
  const ownText = `${(u.client && u.client.industry) || ''} ${(u.client && u.client.company_name) || ''}`;
  const ownStems = new Set(plain(ownText).split(' ').filter((w) => w.length >= 3 && w !== 'and').map(noEnding));
  
  // 25 Dec: an "industry" that is one of the client's signals ("private
  // equity") is a kind of news, not an industry (signalsAsked marks it)
  const kinds = new Set((u.signal_kinds || []).map((x) => plain(x)));
  return (u.industries || []).map((x) => String(x || '').trim()).filter(Boolean)
    .filter((name) => !kinds.has(plain(name)))
    .map((name) => ({ name, words: industryWordsOf(name, u) }))
    .filter((x) => x.words.length && !plain(x.name).split(' ').some((w) => ownStems.has(noEnding(w))));
}
// 28 Dec (Govind slide 18, "Give me updates on clothing industry and compare
// with aerospace?"): the comparison searches each side on its own, but every
// side kept the news naming ANY of the industries (the clothing side got the
// aerospace news). A search whose own words (its query / label) name only
// some of the outside industries asked is about those only; any other search
// as before (all of them)
function foreignOfStep(u, inputs) {
  const all = foreignIndustries(u);
  if (!inputs || all.length < 2) return all;
  const text = plain(`${inputs.query || ''} ${inputs.label || ''}`);
  const mine = all.filter((ind) => ind.words.every((w) => namesWord(text, w)));
  return mine.length && mine.length < all.length ? mine : all;
}
function itemsNamingIndustry(out, u, only = null) {
  const foreign = only || foreignIndustries(u);
  if (!foreign.length) return out;
  // 23 Dec (Sneha, dashboard: "updates about Aerospace and FMCG industry in
  // India" was answered from annual report pieces that name FMCG only in
  // passing: a director's past job at P&G, a CFO award "in the FMCG sector"):
  // a client document piece counts only when its title or section heading
  // names the industry (as already when the industry is in no news at all);
  // a news item, as before, when its title or text names it
  // 25 Dec (Sneha's tab check, "any private equity deals recently?": kept
  // Berger buying "Rocland PRIVATE Limited" and Lankem paying with "debt and
  // EQUITY", left out the real private equity news): an industry of 2+
  // words must be named as written, the words next to each other ("private
  // equity", "oil and gas", "real estate"); a one-word industry as before
  const kept = out.items.filter((it) => {
    const text = plain(it.module === 'custom' ? `${it.title || ''}` : `${it.title || ''} ${it.text || ''}`);
    return foreign.some((ind) => (ind.words.length >= 2 ? namesWordsTogether(text, ind.words) : ind.words.every((w) => namesWord(text, w))));
  });
  if (kept.length === out.items.length) return out;
  const names = foreign.map((x) => x.name);
  if (!kept.length) {
    const note = `${names.join(', ')}: none of the ${out.items.length} news found names it (found only by closeness of meaning), so they were left out`;
    return { ...out, items: [], industry_absent: names, industry_absent_kind: 'industry', industry_filtered: true, note: [out.note, note].filter(Boolean).join('; ') };
  }
  const note = `${names.join(', ')}: ${out.items.length - kept.length} news found that do not name it were left out`;
  return { ...out, items: kept, industry_filtered: true, note: [out.note, note].filter(Boolean).join('; ') };
}
// 28 Dec (Govind slides 18 / 19: "compare with aerospace" was answered from a
// CEO who once led "Avantus Aerospace", "Compare FMCG and Software" from a
// JSW Dulux officer with "22 years across FMCG, telecommunications and
// paints"): a news item that NAMES an outside industry is not always ABOUT
// it. The news found that name it (not the client's documents: their title
// is checked already) are given to the AI once per search (DI – 4b.
// Industry Check), which keeps those really about the industry (a company,
// product, market, deal or rule in it). None left -> the answer says the data
// has no news about it. The prompt missing or off, no AI call left, a failed
// reply, or the client's own industry: nothing changes.
// the AI reads the first news (at most INDUSTRY_ABOUT_MAX_ITEMS) and says which
// are about the industry: { asked, yes: Set of those news } or { failed: why }
async function askAboutIndustry(news, ctx, foreign) {
  if (!ctx.ai) return { failed: 'no AI for this search' };
  const asked = news.slice(0, INDUSTRY_ABOUT_MAX_ITEMS);
  const list = asked.map((it, k) => `[${k + 1}] ${cut(it.title, 200)}. ${cut(it.text || '', INDUSTRY_ABOUT_CHARS)}`).join('\n');
  try {
    const aiCtx = { ...ctx, job: { ai_calls: 0, ai_problems: [], removed_examples: [], replies: [] } };
    const reply = await askAi('industry_about', { industries: foreign.map((x) => x.name).join(', '), items: list }, aiCtx, needsList('about'), 200);
    const nums = new Set(reply.about.map((x) => Number(String(x).replace(/[^0-9]/g, ''))).filter((k) => k >= 1 && k <= asked.length));
    return { asked, yes: new Set(asked.filter((it, k) => nums.has(k + 1))) };
  } catch (e) {
    return { failed: cut(e.message, 120) };
  }
}
async function newsAboutIndustry(out, ctx, foreign) {
  if (!foreign.length || !out || !Array.isArray(out.items) || !out.items.length || !ctx.ai) return out;
  const news = out.items.filter((it) => it.module !== 'custom');
  if (!news.length) return out;
  const names = foreign.map((x) => x.name);
  const verdict = await askAboutIndustry(news, ctx, foreign);
  if (verdict.failed) return { ...out, note: [out.note, `industry check by the AI not done (${verdict.failed})`].filter(Boolean).join('; ') };
  const drop = new Set(verdict.asked.filter((it) => !verdict.yes.has(it)));
  if (!drop.size) return out;
  const kept = out.items.filter((it) => !drop.has(it));
  if (!kept.length) {
    const note = `${names.join(', ')}: the ${drop.size} news found only name it in passing (the AI check), so they were left out`;
    return { ...out, items: [], industry_absent: names, industry_absent_kind: 'industry', industry_filtered: true, note: [out.note, note].filter(Boolean).join('; ') };
  }
  const note = `${names.join(', ')}: ${drop.size} news found that only name it in passing were left out (the AI check)`;
  return { ...out, items: kept, industry_filtered: true, note: [out.note, note].filter(Boolean).join('; ') };
}
// none of the news found names the industry (named: that result, with no
// news): the AI reads the news found by meaning; those about it are kept
async function meaningNewsAbout(out, named, ctx, mine) {
  const news = out.items.filter((it) => it.module !== 'custom');
  const verdict = news.length ? await askAboutIndustry(news, ctx, mine) : null;
  if (!verdict || verdict.failed) return named;
  if (!verdict.yes.size) return { ...named, note: `${named.note} (the AI check found none of the ${verdict.asked.length} about it)` };
  const note = `${mine.map((x) => x.name).join(', ')}: no news found names it, so the ${verdict.asked.length} news found by meaning were read by the AI (the industry check): ${verdict.yes.size} are about it`;
  return { ...out, items: out.items.filter((it) => verdict.yes.has(it)), industry_filtered: true, note: [out.note, note].filter(Boolean).join('; ') };
}
async function withIndustryCheck(out, ctx, inputs = null) {
  const on = industryOn === null ? INDUSTRY_CHECK_ON : industryOn;
  if (!on || !out || !Array.isArray(out.items)) return out;
  const absent = await industryAbsent(ctx);
  if (!absent) {
    const mine = foreignOfStep(ctx.understood, inputs);
    const named = itemsNamingIndustry(out, ctx.understood, mine);
    // 28 Dec (Sneha, "What are updates on automobile industry in India?":
    // "automobile" is in the data, but none of the 25 news this search found
    // names it; they say "automotive", "electric buses"): when NONE of the news
    // found names the industry, the AI reads them first (as for an industry
    // in no news at all, below). Some news name it, or the AI cannot be
    // asked: exactly as before.
    const r = mine.length && out.items.length && !named.items.length
      ? await meaningNewsAbout(out, named, ctx, mine)
      : await newsAboutIndustry(named, ctx, mine);
    // 28 Dec: news found about an industry that is not the client's own -> the answer adds a short note
    return mine.length && r.items.length ? { ...r, outside_industry: mine.map((x) => x.name) } : r;
  }
  const rx = new RegExp(absent.words.map(industryWordRegex).join('|'), 'i');
  // only a client document whose title / heading names the industry stays
  const kept = out.items.filter((it) => it.module === 'custom' && rx.test(plain(it.title)));
  // 28 Dec (Sneha's test, "Any updates on the shipbuilding industry?": "no
  // news about shipbuilding", but the data has the Swan Defence cargo ships
  // and Cochin Shipyard containerships orders; their titles say "cargo
  // ships", "containerships", never the word "shipbuilding"): for an
  // INDUSTRY no title names, the news found by meaning are read by the AI
  // (DI – 4b. Industry Check) before they are left out; the news really about
  // it stay (with the outside-industry note). The AI finds none, or cannot be
  // asked (prompt off, no AI call left, a failed reply): exactly as before.
  const mine = absent.industry ? foreignOfStep(ctx.understood, inputs) : [];
  const news = out.items.filter((it) => it.module !== 'custom');
  const verdict = mine.length && news.length ? await askAboutIndustry(news, ctx, mine) : null;
  if (verdict && !verdict.failed && verdict.yes.size) {
    const items = out.items.filter((it) => kept.includes(it) || verdict.yes.has(it));
    const note = `${absent.names.join(', ')}: no title names it, so the ${verdict.asked.length} news found by meaning were read by the AI (the industry check): ${verdict.yes.size} are about it`;
    return { ...out, items, industry_filtered: true, outside_industry: mine.map((x) => x.name), note: [out.note, note].filter(Boolean).join('; ') };
  }
  const read = verdict && !verdict.failed ? ` (the AI check found none of the ${verdict.asked.length} about it)` : '';
  const note = `${absent.names.join(', ')}: the subject of no news in your data (no title names it${absent.industry ? `, and fewer than ${INDUSTRY_SUMMARY_MIN} summaries` : ', and no summary'}), so ${out.items.length - kept.length} news found only by closeness of meaning were left out${read}`;
  return { ...out, items: kept, industry_absent: absent.names, industry_absent_kind: absent.industry ? 'industry' : 'topic', industry_filtered: true, note: [out.note, note].filter(Boolean).join('; ') };
}

// 11 Dec (Step 4 Stage 2, Sneha: "explain point 2" must read again the news
// that point of the answer above rests on): those news (request.pinned_sources,
// set by followUp.js) come FIRST in every search of the question. They are
// read by id with the same checks as every news (this client only, no
// duplicate, Market Dynamics on a card, Competitive Radar verified, Forward
// Outlook in an active trend). No pinned news = the search exactly as before.
function pinnedItems(ctx) {
  if (!ctx.pinned || !ctx.pinned.length) return Promise.resolve([]);
  if (!ctx.pinnedRead) {
    const byModule = new Map();
    for (const p of ctx.pinned) {
      if (!p || !TABLES[p.module] || !p.signal_id) continue;
      if (!byModule.has(p.module)) byModule.set(p.module, []);
      byModule.get(p.module).push(String(p.signal_id));
    }
    const reasons = {};
    ctx.pinnedRead = Promise.all([...byModule].map(async ([m, ids]) =>
      itemsFromRows(m, await getStore().readRows(TABLES[m].table, 'id', ids, ctx.clientId), null, ctx.clientId, reasons)))
      .then((parts) => parts.flat())
      .catch(() => []);   // a failed read: the search as before (never an error)
  }
  return ctx.pinnedRead;
}
// 31 Dec ("compare them" after an answer about each company, request.earlier_sources,
// set by followUp.js): a search kept to companies reads the news of those answers that
// pass its own filters first (its companies, its dates, what is left out), at most
// EARLIER_FIRST. Two searches of the same company take different news, so two parts of
// a comparison do not read the same. No earlier news = the search exactly as before.
const EARLIER_FIRST = 10;
async function withEarlierNews(out, inputs, ctx) {
  const e = ctx.earlier;
  if (!e || !e.list.length || !(inputs.companies || []).length || !out || !Array.isArray(out.items)) return out;
  if (!e.read) {
    const byModule = new Map();
    for (const x of e.list) if (x && TABLES[x.module] && x.signal_id) byModule.set(x.module, [...(byModule.get(x.module) || []), String(x.signal_id)]);
    const place = new Map(e.list.map((x, k) => [`${x.module}:${x.signal_id}`, k]));
    e.read = Promise.all([...byModule].map(async ([m, ids]) => itemsFromRows(m, await getStore().readRows(TABLES[m].table, 'id', ids, ctx.clientId), null, ctx.clientId, {})))
      .then((parts) => parts.flat().sort((a, b) => (place.get(`${a.module}:${a.signal_id}`) || 0) - (place.get(`${b.module}:${b.signal_id}`) || 0)))
      .catch(() => []);   // a failed read: the search as before
  }
  const passed = applyFilters(await e.read, inputs, ctx.understood, [], true).items;
  if (!passed.length) return out;
  const key = inputs.companies.map(plain).sort().join('|');
  if (!e.taken.has(key)) e.taken.set(key, new Set());
  const taken = e.taken.get(key);
  const open = passed.filter((it) => !taken.has(it.source_id));
  const first = (open.length >= 3 ? open : passed).slice(0, EARLIER_FIRST);
  first.forEach((it) => taken.add(it.source_id));
  const ids = new Set(first.map((it) => it.source_id));
  const rest = out.items.filter((it) => !ids.has(it.source_id));
  const note = `${first.length} news of the answers above about ${inputs.companies.join(', ')} are read first`;
  return { ...out, items: [...first, ...rest].slice(0, Math.max(out.items.length, first.length)), note: [String(out.note || '').split('; ').filter((n) => n && n !== 'nothing found for this search').join('; '), note].filter(Boolean).join('; ') };
}
async function withPinned(out, ctx) {
  if (!ctx.pinned || !ctx.pinned.length || !out || !Array.isArray(out.items)) return out;
  const pins = await pinnedItems(ctx);
  if (!pins.length) return out;
  const pinnedIds = new Set(pins.map((it) => it.source_id));
  const note = `the ${pins.length} news under the part of the answer asked about are read first`;
  return { ...out, items: [...pins, ...out.items.filter((it) => !pinnedIds.has(it.source_id))], note: [note, out.note].filter(Boolean).join('; ') };
}

// 24 Dec (Sneha's data check, "What has JSW Dulux launched recently?"): JSW
// Dulux has about 100 news, so only the 25 closest by meaning were kept, and
// the newest launch ("JSW Dulux launches Eonix Procut and Duco Proffix", in
// the search index, same company) lost to a postal ballot and a GST refund:
// when every news names the company, closeness by meaning is noisy. When a
// company asked has more news than fit, its newest news whose TITLE holds an
// action word the user typed ("launched" -> "launches", "prices" -> "price",
// "appointed" -> "appoints") are brought in too, up to ACTION_TITLE_MAX, and
// put first (they name the company and what was asked). Words of the
// question, the company, the place or the client's industry only; small
// grammar set; no word list about any industry.
const ACTION_TITLE_MAX = 5;
const ACTION_SKIP = new Set(['what', 'which', 'when', 'where', 'whom', 'whose', 'does', 'have', 'with', 'from', 'that', 'this', 'there', 'their',
  'about', 'into', 'over', 'under', 'latest', 'recent', 'recently', 'newly', 'today', 'week', 'weeks', 'month', 'months', 'year', 'years', 'news',
  'update', 'updates', 'give', 'tell', 'show', 'list', 'please', 'your', 'more', 'most', 'some', 'many', 'much', 'doing', 'done', 'were', 'been',
  'being', 'they', 'them', 'will', 'would', 'could', 'should', 'happening', 'happened', 'lately', 'also', 'anything', 'everything', 'know',
  'information', 'details', 'detail', 'going', 'last', 'past', 'this', 'next', 'company', 'companies', 'competitor', 'competitors', 'currently']);
function actionWordsOf(inputs, understood) {
  const typed = (understood && (understood.question_typed || understood.question_text)) || '';
  const named = [...(inputs.companies || []), ...(inputs.countries || []), understood && understood.client && understood.client.company_name,
    understood && understood.client && understood.client.industry].filter(Boolean).flatMap((n) => plain(n).split(' '));
  const skip = new Set(named);
  return [...new Set(plain(typed).split(' ').filter((w) => w.length >= 4 && /^[a-z]+$/.test(w) && !ACTION_SKIP.has(w) && !skip.has(w))
    .map(noEnding).filter((w) => w.length >= 4))];
}
// 31 Dec ("How much is Birla Opus investing?" put "CCI investigation order" first):
// after the word only its own endings, one or more ("invest": invests, investors,
// investments; "plan": planned; "digital": digitalisation), never the letters of
// another word ("investigation", "plant"). Small grammar set.
const TITLE_WORD_ENDINGS = '(e|s|d|es|ed|er|ier|or|ing|y|ies|ied|ly|al|ial|ic|ical|ive|ity|able|ible|ability|ibility|ance|ence|ment|ion|tion|ation|ition|ship|ist|ism|ness|less|ful|age|ary|ory|ery|i[sz](e|ing|ation))*';
async function companyTitleBackfill(only, inputs, ctx, modules, kept, reasons, notes, inData) {
  const none = { add: [], mark: [] };
  const words = actionWordsOf(inputs, ctx.understood);
  if (!words.length) return none;
  const s = getStore();
  if (typeof s.readTagged !== 'function') return none;
  const keyOf = (it) => `${it.module}:${it.module === 'competitor' ? it.signal_id : it.article_id}`;
  const inKept = new Map(kept.map((it) => [keyOf(it), it]));
  const regex = `(^|[^a-z0-9])(${words.map((w) => `${w}${/[bdgklmnprt]$/.test(w) ? `${w.slice(-1)}?` : ''}`).join('|')})${TITLE_WORD_ENDINGS}([^a-z0-9]|$)`;
  const matching = [];
  const toRead = new Map();
  for (const m of modules) {
    const t = TABLES[m];
    const tagged = new Set((only.byModule && only.byModule[m]) || []);
    if (!tagged.size || !t.titleCol) continue;
    let keys = [];
    try {
      keys = await s.readTagged(t.table, { clientId: ctx.clientId, keyCol: t.key, column: t.titleCol, regex, dateCol: t.dateCol,
        from: inputs.date_from, to: readUntil(inputs, ctx.understood), limit: TAGGED_MAX_SIGNALS });
    } catch (e) { continue; }   // a failed read: nothing changes
    for (const k of keys.filter((x) => tagged.has(x))) {
      // already found by the search (maybe past the places that fit): kept as it is, only put first
      if (inKept.has(`${m}:${k}`)) matching.push(inKept.get(`${m}:${k}`));
      else { if (!toRead.has(m)) toRead.set(m, new Map()); toRead.get(m).set(k, { score: null, url: null }); }
    }
  }
  if (toRead.size) {
    try {
      const items = await rowsToItems(toRead, ctx.clientId, reasons);
      matching.push(...applyFilters(items, inputs, ctx.understood, notes, inData).items.filter((it) => !inKept.has(keyOf(it))));
    } catch (e) { /* a failed read: only those already found */ }
  }
  const picked = matching.sort((a, b) => String(b.date || '').localeCompare(String(a.date || ''))).slice(0, ACTION_TITLE_MAX);
  if (!picked.length) return none;
  notes.push(`${picked.length} newest news of ${(inputs.companies || []).join(', ')} with ${words.map((w) => `"${w}"`).join(', ')} in the title put first (closeness by meaning alone could leave them out)`);
  return { add: picked.filter((it) => !inKept.has(keyOf(it))), mark: picked };
}
// 31 Dec (Sneha, "How much is Birla Opus investing?": the news "committed
// approximately 10,000 crore" was not among the 20 closest of its about 100 news,
// so the answer said no total is given): a question for a number of a company
// ("how many", "how much") puts its news that hold such a number first: a number
// right next to the word asked, and for "how much" also the news with an amount
// of money closest to the question. At most NUMBER_NEWS. No number asked, none
// found, or a failed read: exactly as before.
const NUMBER_NEWS = 6;
// a company's name without its last word(s), 2 words or more, unless another
// company we know starts with the same words
function shorterNamesOf(name, known) {
  const core = companyCore(name);
  const w = core.split(' ').filter(Boolean);
  return w.slice(2).map((_, k) => w.slice(0, k + 2).join(' ')).filter((x) => !known.some((o) => companyCore(o) !== core && ` ${companyCore(o)} `.startsWith(` ${x} `)));
}
async function numberNews(only, inputs, ctx, modules, kept, reasons, notes, inData) {
  const none = { add: [], mark: [] };
  const asked = numberQuestion(inputs, ctx);
  const s = getStore();
  if (!asked || (!asked.money && !asked.things.length) || typeof s.readTagged !== 'function') return none;
  // a share or a rate is not an amount ("how much market share ...")
  if (asked.money && asked.words.some((w) => /^(?:share|shares|percent|percentage|margin|margins|growth|faster|slower|more|less|better|worse|higher|lower)$/.test(w))) return none;
  const rn = require('./reportNumbers');
  const keyOf = (it) => `${it.module}:${it.module === 'competitor' ? it.signal_id : it.article_id}`;
  const inKept = new Map(kept.map((it) => [keyOf(it), it]));
  const found = [];
  const toRead = new Map();
  const patterns = [...(asked.things.length ? [rn.databasePattern(asked.things)] : []), ...(asked.money ? [rn.MONEY_PATTERN] : [])];
  // also the news that write the company's name shorter ("Birla Opus" for Birla Opus
  // Paints, "Berger Paints" for Berger Paints India); every news is still checked
  // by the usual filters below
  const u = ctx.understood || {};
  const shorts = [...new Set((inputs.companies || []).flatMap((n) => [...shorterNamesOf(n, knownCompanies(u)), ...typedShortNames(n, u.question_text || u.question_typed || '')]))];
  const wider = shorts.length ? await readTags({ kind: 'company', patterns: shorts.map((x) => likePattern(x, true)), regex: squeezedRegex(shorts) }, inputs, ctx, modules).catch(() => null) : null;
  for (const m of modules) {
    const t = TABLES[m];
    const tagged = new Set([...((only.byModule && only.byModule[m]) || []), ...((wider && wider.byModule[m]) || [])]);
    if (!tagged.size || !(t.textCols || []).length) continue;
    const keys = new Set();
    for (const regex of patterns) {
      try {
        (await s.readTagged(t.table, { clientId: ctx.clientId, keyCol: t.key, column: t.textCols[0], regex, dateCol: t.dateCol,
          from: inputs.date_from, to: readUntil(inputs, ctx.understood), limit: TAGGED_MAX_SIGNALS })).forEach((k) => keys.add(k));
      } catch (e) { /* a failed read: nothing from this table */ }
    }
    for (const k of [...keys].filter((x) => tagged.has(x))) {
      if (inKept.has(`${m}:${k}`)) found.push(inKept.get(`${m}:${k}`));
      else { if (!toRead.has(m)) toRead.set(m, new Map()); toRead.get(m).set(k, { score: null, url: null }); }
    }
  }
  if (toRead.size) {
    try {
      const items = await rowsToItems(toRead, ctx.clientId, reasons);
      found.push(...applyFilters(items, inputs, ctx.understood, notes, inData).items.filter((it) => !inKept.has(keyOf(it))));
    } catch (e) { /* only those already found */ }
  }
  const textOf = (it) => `${it.title}. ${it.text || ''}`;
  const newest = (a, b) => String(b.date || '').localeCompare(String(a.date || ''));
  const exact = found.map((it) => ({ it, score: asked.things.length ? Math.max(rn.givesNumberOf(textOf(it), asked.things), asked.money ? rn.givesAmountOf(textOf(it), asked.things) * 2 : 0) : 0 }))
    .filter((x) => x.score >= 2).sort((a, b) => b.score - a.score || newest(a.it, b.it)).map((x) => x.it).slice(0, NUMBER_NEWS / 2);
  const picked = [...exact];
  if (asked.money) {
    const rest = found.filter((it) => !picked.includes(it) && rn.holdsMoney(textOf(it)));
    const close = rest.length ? await closenessToQuestion(rest, ctx, modules) : null;
    const near = (it) => (close && close.has(it.source_id) ? close.get(it.source_id) : 0);
    picked.push(...rest.sort((a, b) => near(b) - near(a) || newest(a, b)).slice(0, NUMBER_NEWS - picked.length));
  }
  if (!picked.length) return none;
  notes.push(`${picked.length} news of ${(inputs.companies || []).join(', ')} that hold the number asked put first`);
  return { add: picked.filter((it) => !inKept.has(keyOf(it))), mark: picked };
}
// ── 25 Dec: the signal (sub-tab) the question is about comes first ──────────
// Sneha: "if it is mostly about funding, our tab has to be given priority
// first, but check the others too, we cannot ignore them". Each client's own
// switched-on signals (name + definition + sub-tab, from the database) are
// turned into meaning numbers by the local search model, once per client. The
// question's meaning numbers pick the signals clearly closest to it; their
// news go first and a few of their newest news are added. Nothing is left
// out. No word list: the signals are the client's own setup.
// the column holding the category a tab shows, per tab
const CATEGORY_COLS = { policy: 'category', market: 'category', competitor: 'category', sustainability: 'category', outlook: 'signal_type' };
const TAB_NAMES = { policy: 'Policy and Risk', market: 'Market Dynamics', competitor: 'Competitive Intelligence', sustainability: 'Sustainability', outlook: 'Forward Outlook', opportunities: 'Find Opportunities' };
const signalCache = new Map();   // client id -> { at, promise }
const signalPicks = new WeakMap(); // understood -> promise (one pick per question)
function closeness(a, b) {
  let dot = 0; let na = 0; let nb = 0;
  for (let i = 0; i < a.length && i < b.length; i += 1) { dot += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; }
  return na && nb ? dot / Math.sqrt(na * nb) : 0;
}
const signalText = (g) => (g.tab ? g.text : `${g.submodule ? `${g.submodule}: ` : ''}${g.name}. ${String(g.definition || '').replace(/^choose this when\s*/i, '').slice(0, 200)}`);
// 25 Dec (sig1 run): the first questions after the server starts came before
// the signals were ready (reading 5 tabs + ~200 meaning numbers takes longer
// than the wait), so nothing was put first. Now: (a) each signal text's
// meaning numbers are kept, so a reload only works out new texts; (b) when the
// list is old, the old list is used at once and a new one is read behind it;
// (c) warmAllSignals() loads every client's list when the server starts.
const signalVecs = new Map();   // signal text -> meaning numbers
async function embedSignal(s, text) {
  if (signalVecs.has(text)) return signalVecs.get(text);
  const v = await s.embed(text);
  if (v) { if (signalVecs.size > 20000) signalVecs.clear(); signalVecs.set(text, v); }
  return v;
}
function clientSignals(clientId) {
  const s = getStore();
  if (typeof s.readClientSignals !== 'function' || typeof s.embed !== 'function') return null;
  const had = signalCache.get(clientId);
  if (had && Date.now() - had.at < SIGNAL_CACHE_MS) return had.promise;
  if (had && had.list) {
    // old list: used now, a new one is read behind it (once)
    if (!had.refreshing) {
      had.refreshing = true;
      buildSignals(s, clientId).then((list) => { if (list.length) signalCache.set(clientId, { at: Date.now(), promise: Promise.resolve(list), list }); else had.refreshing = false; })
        .catch(() => { had.refreshing = false; });
    }
    return Promise.resolve(had.list);
  }
  const promise = buildSignals(s, clientId);
  const entry = { at: Date.now(), promise };
  promise.then((list) => { entry.list = list; }).catch(() => signalCache.delete(clientId));
  signalCache.set(clientId, entry);
  return promise;
}
function buildSignals(s, clientId) {
  return (async () => {
    let list = [];
    try { list = await s.readClientSignals(clientId); } catch (e) { list = []; }
    // 25 Dec (Sneha: "latest court rulings" should come mainly from the Policy
    // category Court Rulings & Litigation): the category names each tab shows,
    // as saved in this client's news, are matched too
    if (typeof s.readCategories === 'function') {
      for (const [m, col] of Object.entries(CATEGORY_COLS)) {
        if (!TABLES[m]) continue;
        let cats = [];
        try { cats = await s.readCategories(TABLES[m].table, col, clientId); } catch (e) { cats = []; }
        for (const c of cats.slice(0, 60)) list.push({ id: `cat:${m}:${plain(c)}`, name: c, definition: '', submodule: TAB_NAMES[m] || m, module: m, category: c });
      }
    }
    // 25 Dec: each tab itself, as its name and its own sub-tabs / categories
    // (from this client's data, no words written here), so "for leads" or
    // "who could buy from us" can find the Find Opportunities tab by meaning
    for (const m of Object.keys(TABLES)) {
      const parts = [...new Set(list.filter((g) => (g.module || moduleOfId(g.module_id)) === m).map((g) => g.category || g.submodule).filter(Boolean))];
      list.push({ id: `tab:${m}`, name: TAB_NAMES[m] || m, module: m, tab: true, text: `${TAB_NAMES[m] || m}${parts.length ? `: ${parts.slice(0, 15).join(', ')}` : ''}` });
    }
    const out = [];
    for (let i = 0; i < list.length; i += 8) {
      const part = list.slice(i, i + 8);
      const vecs = await Promise.all(part.map((g) => embedSignal(s, signalText(g)).catch(() => null)));
      part.forEach((g, k) => { if (vecs[k]) out.push({ ...g, vec: vecs[k] }); });
    }
    return out;
  })();
}
const orNullAfter = (p, ms) => Promise.race([p, new Promise((resolve) => setTimeout(() => resolve(null), ms))]);
// the signals clearly closest to a text; [] when none stands out (broad)
// the tab a signal or category belongs to
const tabOfSignal = (g) => g.module || moduleOfId(g.module_id) || null;
// the tab clearly closest to the question (by its name and sub-tabs), or null
function pickTab(vec, list) {
  const tabs = (list || []).filter((g) => g.tab);
  if (!vec || tabs.length < 2) return { tab: null, tabTop: [] };
  const scored = tabs.map((g) => ({ g, sim: closeness(vec, g.vec) })).sort((a, b) => b.sim - a.sim);
  const tabTop = scored.slice(0, 3).map((x) => `${x.g.name} ${x.sim.toFixed(2)}`);
  const ok = scored[0].sim >= SIGNAL_TAB_MIN && scored[0].sim - scored[1].sim >= SIGNAL_TAB_GAP;
  return { tab: ok ? scored[0].g : null, tabTop };
}
function pickSignals(vec, allList, namedTabs = []) {
  const list = (allList || []).filter((g) => !g.tab);
  if (!vec || !list || !list.length) return { picked: [], top: [] };
  const scored = list.map((g) => ({ g, sim: closeness(vec, g.vec) })).sort((a, b) => b.sim - a.sim);
  const sims = scored.map((x) => x.sim).slice().sort((a, b) => a - b);
  const middle = sims[Math.floor(sims.length / 2)];
  const best = scored[0].sim;
  const top = scored.slice(0, 5).map((x) => `${x.g.name} ${x.sim.toFixed(2)}`);
  if (best < SIGNAL_MIN_SIM || best - middle < SIGNAL_GAP) return { picked: [], top, best, middle };
  const close = scored.filter((x) => x.sim >= SIGNAL_MIN_SIM && x.sim >= best - SIGNAL_MARGIN);
  // several about equally close: nothing stands out (a broad question)
  if (close.length >= SIGNAL_TOO_MANY) return { picked: [], top, best, middle, why: 'several equally close' };
  // the question names the tab itself: the whole tab, unless a category in it is very close
  if (namedTabs.length && best < SIGNAL_TAB_NAMED_MIN && namedTabs.includes(tabOfSignal(scored[0].g))) return { picked: [], top, best, middle, why: 'the tab is named' };
  const picked = close.slice(0, SIGNAL_MAX_PICKED).map((x) => x.g);
  return { picked, top, best, middle };
}
// 25 Dec: the client's tabs with what each holds, for the question step
// (only when the list is already loaded: never waits)
function tabDescriptions(clientId) {
  const e = signalCache.get(clientId);
  if (!e || !Array.isArray(e.list)) return [];
  return e.list.filter((g) => g.tab).map((g) => ({ module: g.module, name: g.name, text: g.text }));
}
// called when a question starts, so the signals are ready when the search runs
function warmSignals(clientId) {
  if (!SIGNAL_PRIORITY_ON || !clientId) return;
  try { const p = clientSignals(clientId); if (p) p.catch(() => {}); } catch (e) { /* nothing changes */ }
}
// called once when the server starts: every client with signals switched on
// gets its list loaded, one client at a time (local model, no AI credit)
async function warmAllSignals() {
  if (!SIGNAL_PRIORITY_ON) return 0;
  const s = getStore();
  if (typeof s.readSignalClients !== 'function') return 0;
  const started = Date.now();
  let ids = [];
  try { ids = await s.readSignalClients(); } catch (e) { return 0; }
  let n = 0;
  for (const id of ids.slice(0, 200)) {
    try { const p = clientSignals(id); if (p && (await p).length) n += 1; } catch (e) { /* the next client */ }
  }
  console.log(`[dynamicRag] signals ready for ${n} client(s) in ${Math.round((Date.now() - started) / 1000)} s`);
  return n;
}
let signalFailWarned = false;
async function signalsAsked(ctx) {
  const u = ctx.understood;
  if (!SIGNAL_PRIORITY_ON || !u || !ctx.clientId) return null;
  if (signalPicks.has(u)) return signalPicks.get(u);
  const run = (async () => {
    const pending = clientSignals(ctx.clientId);
    if (!pending) return { picked: [], state: 'the data store cannot read signals' };
    const list = await orNullAfter(pending, SIGNAL_WAIT_MS);
    if (list === null) return { picked: [], notReady: true, state: 'not ready' };
    if (!list.length) return { picked: [], state: `no signals or categories for client ${ctx.clientId}` };
    const s = getStore();
    const question = u.question_text || u.question_typed || '';
    const qv = await s.embed(question);
    let namedTabs = [];
    try { namedTabs = require('./buildWorkflow').modulesNamed(question, null, true); } catch (e) { namedTabs = []; }
    const pick = pickSignals(qv, list, namedTabs);
    // an "industry" the AI wrote that is one of the client's signals is a
    // kind of news ("private equity" -> Private equity investments), not an
    // industry: it is not checked as an industry (the news need not name it)
    const kinds = [];
    for (const name of (u.industries || []).map((x) => String(x || '').trim()).filter(Boolean)) {
      const v = await s.embed(name);
      const best = list.filter((g) => !g.tab).reduce((m, g) => Math.max(m, closeness(v, g.vec)), 0);
      if (best >= SIGNAL_KIND_SIM) kinds.push(name);
    }
    if (kinds.length) u.signal_kinds = kinds;
    // no signal or category stands out, and no tab is named by its words:
    // the tab closest by meaning goes first (all tabs are still searched)
    // the tab the question step (AI) said the question is mainly about comes
    // before the closest by meaning (the small local model misses "leads")
    const tp = pickTab(qv, list);
    // (not when the question names companies: their news is what is asked,
    // in whichever tab it sits, as before. tab1 run: "What is Berger Paints
    // doing lately?" was put under Competitive Intelligence by the AI)
    const aiTab = u.about_tab && !(u.companies || []).length ? list.find((g) => g.tab && plain(g.name) === plain(u.about_tab)) || null : null;
    const tab = !pick.picked.length && !namedTabs.length ? (aiTab || tp.tab) : null;
    return {
      ...pick, kinds, state: `checked ${list.length} signals, categories and tabs`, tab, tabBy: tab ? (tab === aiTab ? 'question step' : 'meaning') : null, tabTop: tp.tabTop,
      tabs: new Set(tab ? [tab.module] : []),
      ids: new Set(pick.picked.filter((g) => !g.category).map((g) => g.id)),
      subs: new Set(pick.picked.filter((g) => !g.category).map((g) => g.submodule_id).filter(Boolean)),
      cats: new Set(pick.picked.filter((g) => g.category).map((g) => `${g.module}:${plain(g.category)}`)),
    };
  })().catch((e) => {
    if (!signalFailWarned) { signalFailWarned = true; console.warn(`[dynamicRag] signal check failed: ${e && e.message}`); }
    return { picked: [], state: `failed: ${String(e && e.message).slice(0, 150)}` };
  });
  signalPicks.set(u, run);
  return run;
}
// a news of a picked signal: its own signal kind, or (tabs that keep only the
// sub-tab) its sub-tab when the search also found it close to the question
const ofAskedSignal = (it, asked) => Boolean(
  (asked.tabs && asked.tabs.has(it.module))
  || (it.category && asked.cats && asked.cats.has(`${it.module}:${plain(it.category)}`))
  || (it.kind_id ? asked.ids.has(it.kind_id)
    : (it.submodule_id && asked.subs.has(it.submodule_id) && it.score != null && it.score >= MIN_SEARCH_SCORE)));
// the newest news of the picked signals not found yet (tabs that keep the signal)
async function signalBackfill(asked, inputs, ctx, modules, seen, reasons, notes, inData) {
  const s = getStore();
  const tabs = asked.tabs || new Set();
  if (typeof s.readKeysIn !== 'function' || (!asked.ids.size && !(asked.cats && asked.cats.size) && !tabs.size)) return [];
  const catsOf = (m) => asked.picked.filter((g) => g.category && g.module === m).map((g) => g.category);
  const byModule = new Map();
  for (const m of modules) {
    if (!TABLES[m]) continue;
    const t = TABLES[m];
    // signals kept by signal (Competitive Intelligence, Market Dynamics, Find
    // Opportunities) and categories as a tab shows them (every tab with one)
    const reads = [];
    if (['competitor', 'market', 'opportunities'].includes(m) && asked.ids.size) reads.push(['signal_id', [...asked.ids]]);
    if (CATEGORY_COLS[m] && catsOf(m).length) reads.push([CATEGORY_COLS[m], catsOf(m)]);
    for (const [column, values] of reads) {
      let keys = [];
      try {
        keys = await s.readKeysIn(t.table, { clientId: ctx.clientId, keyCol: t.key, column, values, dateCol: t.dateCol,
          from: inputs.date_from, to: readUntil(inputs, ctx.understood), limit: SIGNAL_BACKFILL_MAX });
      } catch (e) { continue; }   // a failed read: nothing changes
      const fresh = keys.filter((k) => !seen.has(`${m}:${k}`));
      if (!fresh.length) continue;
      if (!byModule.has(m)) byModule.set(m, new Map());
      fresh.forEach((k) => byModule.get(m).set(k, { score: null, url: null }));
    }
    // 25 Dec: the tab picked by meaning: its newest news
    if (tabs.has(m) && typeof s.readRecent === 'function') {
      let rows = [];
      try {
        rows = await s.readRecent(t.table, { clientId: ctx.clientId, dateCol: t.dateCol, from: inputs.date_from, to: readUntil(inputs, ctx.understood), limit: SIGNAL_BACKFILL_MAX });
      } catch (e) { rows = []; }
      const fresh = rows.map((r) => r[t.key]).filter((k) => k != null && !seen.has(`${m}:${k}`));
      if (fresh.length) {
        if (!byModule.has(m)) byModule.set(m, new Map());
        fresh.forEach((k) => byModule.get(m).set(k, { score: null, url: null }));
      }
    }
  }
  if (!byModule.size) return [];
  let items = [];
  try { items = await rowsToItems(byModule, ctx.clientId, reasons); } catch (e) { return []; }
  const f = applyFilters(items, inputs, ctx.understood, notes, inData);
  return f.items.filter((it) => ofAskedSignal(it, asked))
    .sort((a, b) => String(b.date || '').localeCompare(String(a.date || ''))).slice(0, SIGNAL_BACKFILL_MAX);
}
async function retrieveNews(inputs, ctx) {
  const out = await retrieveDataOnce(inputs, ctx);
  const u = ctx.understood || {};
  if (!u.all_competitors || (u.companies || []).length || !(inputs.companies || []).length || !out.items) return out;
  const words = uncommonTopicWords(inputs, u);
  if (!words.length || out.items.some((it) => holdsWord(it, words))) return out;
  const wide = await retrieveDataOnce({ ...inputs, companies: [] }, ctx);
  const onTopic = (wide.items || []).filter((it) => holdsWord(it, words));
  if (!onTopic.length) return out;
  const note = `none of the ${out.items.length} news of the competitors (${inputs.companies.join(', ')}) holds ${words.map((w) => `"${w}"`).join(', ')}, so they are left out and the news of other companies holding it is shown`;
  const reasons = { ...((wide.removed && wide.removed.reasons) || {}) };
  if (out.items.length) reasons['competitor news not about the topic'] = out.items.length;
  if (wide.items.length > onTopic.length) reasons['other news not about the topic'] = wide.items.length - onTopic.length;
  const count = Object.values(reasons).reduce((a, b) => a + b, 0);
  return { ...wide, items: onTopic, removed: { count, reasons }, note: [note, wide.note].filter(Boolean).join('; ') };
}
// 27 Nov (dbcheck #70 "cosmetic rules in indonesia"): 51 Indonesia news
// were close to the question (0.78 to about 0.5); the best 20 by closeness
// were kept, and the news saying the halal deadline was moved to 2028 (the
// newest, 12 Nov, 0.51) was left out, less close than ten older copies of
// "halal by October 2026": the answer gave a deadline that had passed.
// Closeness alone cannot pick it: junk ("BASF partnership", "Japanese
// skincare", 0.53-0.55) is closer (I, v58, let junk in and pushed the
// expected news of #58 "mercury in face creams" out). What makes it count:
// it UPDATES the top news. So (I2): when a search has more news than fit,
// a news of the rest takes one of the last NEWEST_PLACES places only when
//   - its closeness is within NEWEST_BAND of the last place,
//   - its title shares an uncommon word (past the COMMON_WORD_RANK most used
//     English words) with at least 2 titles of the best ones, a word that is
//     not a word of the question, a place or a company asked, or the client's
//     industry (those are what every news found shares: "cosmetic",
//     "indonesia"),
//   - and it is NEWER than every one of the best news holding that word.
// Newest first; noted. Nothing updates the top news -> nothing changes.
const NEWEST_PLACES = 5;
const NEWEST_BAND = 0.15;
function uncommonTitleWords(title) {
  englishWords();
  return new Set(plain(title).split(' ').filter((w) => w.length >= 4 && /^[a-z]+$/.test(w) && wordRankOf(w) > COMMON_WORD_RANK).map(stemOf));
}
// The closeness is the search's own rank (news found by a rare word of its
// title stays ahead of the wide search: a newer wide-search news never takes
// its place).
function newestShare(kept, max, notes, rankOf = null, asked = []) {
  const seen = new Set();
  const uniq = [];
  const copies = [];
  for (const it of kept) {
    const k = plain(it.title);
    if (k && seen.has(k)) { copies.push(it); continue; }
    if (k) seen.add(k);
    uniq.push(it);
  }
  if (uniq.length <= max || max <= NEWEST_PLACES) return kept;
  const score = rankOf || ((it) => (it.score == null ? MIN_SEARCH_SCORE : it.score));
  const bar = score(uniq[max - 1]) - NEWEST_BAND;
  const head = uniq.slice(0, max - NEWEST_PLACES);
  const rest = uniq.slice(max - NEWEST_PLACES);
  const askedWords = new Set(asked.filter(Boolean).flatMap((t) => plain(t).split(' ')).filter(Boolean).map(stemOf));
  const words = new Map(uniq.map((it) => [it, new Set([...uncommonTitleWords(it.title)].filter((w) => !askedWords.has(w)))]));
  // the topic words of the best news, and the newest date of each
  const newestOf = new Map();
  const inHead = new Map();
  for (const it of head) {
    for (const w of words.get(it)) {
      inHead.set(w, (inHead.get(w) || 0) + 1);
      const d = String(it.date || '');
      if (!newestOf.has(w) || d > newestOf.get(w)) newestOf.set(w, d);
    }
  }
  const topic = new Set([...inHead].filter(([, n]) => n >= 2).map(([w]) => w));
  const updates = (it) => [...words.get(it)].filter((w) => topic.has(w) && String(it.date || '') > newestOf.get(w));
  const newest = rest.filter((it) => score(it) >= bar && updates(it).length)
    .sort((a, b) => String(b.date || '').localeCompare(String(a.date || '')))
    .slice(0, NEWEST_PLACES);
  const moved = newest.filter((it) => rest.indexOf(it) >= NEWEST_PLACES).length;
  if (!moved) return kept;
  const picked = new Set(newest);
  const on = [...new Set(newest.flatMap(updates))].slice(0, 3).map((w) => `"${w}"`).join(', ');
  notes.push(`${moved} newer news on the topic of the best news (${on}) put in place of closer older ones`);
  return [...head, ...newest, ...rest.filter((it) => !picked.has(it)), ...copies];
}
// 27 Nov (dbcheck #74 "power grid news", Q): the plan searched "power grid
// news headlines source links"; words about the FORM of the answer pulled
// the search by meaning toward news about the news business (Kentucky
// media, ITV and Sky, Penske Media). They say what the user wants back,
// not what it is about, so they are left out of the text searched by
// meaning (a small grammar set, like the tab names). A search of only such
// words ("news updates") is searched as written. Titles, rare words and
// filters still use the search as written.
// v85 (dbcheck #57: "operation soundarya definition purpose key facts" put
// the expected news 9th, after "AI autonomy" and "drone maker" news): the
// words asking for the shape of the answer are left out too.
const ANSWER_FORM_WORDS = /\b(news|headlines?|sources?|links?|articles?|reports?|updates?|definitions?|purposes?|key facts?|details?|overview|summary|summaries)\b/gi;
function searchTextOf(query) {
  const q = String(query || '');
  const t = q.replace(ANSWER_FORM_WORDS, ' ').replace(/\s+/g, ' ').trim();
  return /[a-z]{3,}/i.test(t) ? t : q;
}
async function retrieveDataOnce(inputs, ctx) {
  const s = getStore();
  const notes = [];
  const reasons = {};
  const timing = {};
  const modules = modulesOf(inputs);
  const max = RUN_LIMITS.search_max_signals;
  const codeFilters = (inputs.countries || []).length || (inputs.companies || []).length ||
    (inputs.not_countries || []).length || (inputs.not_companies || []).length;
  // places and companies are not in the search index, they are checked on
  // each signal: so a search with them reads more pieces per page
  const page = RUN_LIMITS.search_pieces * (codeFilters ? SEARCH_WIDEN : 1);
  await oppIdReady();
  let t0 = Date.now();
  const meaningText = searchTextOf(inputs.query);
  if (meaningText !== inputs.query) timing.search_text = meaningText;
  const vector = await s.embed(meaningText);
  timing.embed_ms = Date.now() - t0;
  let useDates = true;
  const ask = (offset, only) => s.searchPieces({
    vector, clientId: ctx.clientId, moduleIds: searchIds(modules),
    dateFrom: useDates ? inputs.date_from : null, dateTo: useDates ? readUntil(inputs, ctx.understood) : null, limit: page, offset, only,
  });
  const seen = new Set();          // signals already looked at (over all pages)
  let kept = [];
  let inData = false;              // the database names a company asked (set below)
  const wordTitled = new Set();    // news found by a rare word of its title (first)
  const actionTitled = new Set();  // 24 Dec: a company's newest news with the asked action word in the title
  const numberFirst = new Map();   // 31 Dec: a company's news that hold the number asked -> their place
  timing.search_ms = 0;
  timing.rows_ms = 0;
  let pages = 0;
  const readPages = async (only) => {
    for (let offset = 0; offset < SEARCH_MAX_PIECES; offset += page) {
      t0 = Date.now();
      let found = await ask(offset, only);
      // Nothing at all inside the dates on the first page: maybe the saved
      // dates are written in a way the search index cannot compare. Read
      // without the date limit; the dates are checked on every signal (a real
      // "nothing in those dates" still ends empty).
      if (offset === 0 && found.dates_in_search && !(found.pieces || []).length && useDates) {
        useDates = false;
        found = await ask(0, only);
        notes.push('nothing inside the dates in the search index, so the dates were checked on each signal');
      }
      timing.search_ms += Date.now() - t0;
      if (found.note && !notes.includes(found.note)) notes.push(found.note);
      pages += 1;
      const pieces = found.pieces || [];
      // pieces -> signals (best piece score per signal)
      const byModule = new Map(modules.map((m) => [m, new Map()]));
      let lastScore = null;
      for (const p of pieces) {
        const pl = p.payload || {};
        lastScore = p.score;
        if (pl.client_id && pl.client_id !== ctx.clientId) continue;   // never another client's data
        const module = moduleOfId(pl.module_id);
        if (!module || !byModule.has(module)) continue;
        if (p.score != null && p.score < MIN_SEARCH_SCORE) { reasons['too far from the question'] = (reasons['too far from the question'] || 0) + 1; continue; }
        const key = module === 'competitor' ? (pl.change_id || p.id) : pl.article_id;
        if (!key || seen.has(`${module}:${key}`)) continue;
        const m = byModule.get(module);
        const prev = m.get(key);
        if (!prev || (p.score || 0) > prev.score) m.set(key, { score: p.score || 0, url: pl.url || null });
      }
      for (const [module, keys] of byModule) for (const k of keys.keys()) seen.add(`${module}:${k}`);
      t0 = Date.now();
      const items = await rowsToItems(byModule, ctx.clientId, reasons);
      timing.rows_ms += Date.now() - t0;
      const f = applyFilters(items, inputs, ctx.understood, notes, inData);
      addReasons(reasons, f.reasons);
      kept = kept.concat(f.items);
      // stop: enough signals, the index has no more, or the rest is too far
      if (kept.length >= max || pieces.length < page || (lastScore != null && lastScore < MIN_SEARCH_SCORE)) break;
    }
  };
  // 1) among the signals tagged with the company / place asked
  t0 = Date.now();
  let only = codeFilters ? await taggedSignals(inputs, ctx, modules) : null;
  inData = (inputs.companies || []).length ? await companyInData(inputs, ctx, modules, only) : false;
  if (inData === 'nowhere') {
    const w = await typedNameFor(inputs, ctx, modules);
    if (w) {
      notes.push(`companies: ${inputs.companies.join(', ')} found nowhere in the data; the word as typed, "${w}", is, so it is searched`);
      inputs = { ...inputs, companies: [w] };
      only = codeFilters ? await taggedSignals(inputs, ctx, modules) : null;
      inData = await companyInData(inputs, ctx, modules, only);
    }
  }
  if (inData === 'nowhere') {
    const sp = await splitNameFor(inputs, ctx, modules);
    if (sp) {
      notes.push(splitNote(sp));
      inputs = { ...inputs, companies: [...(inputs.companies || []).filter((n) => n !== sp.name), ...sp.parts] };
      only = codeFilters ? await taggedSignals(inputs, ctx, modules) : null;
      inData = await companyInData(inputs, ctx, modules, only);
    }
  }
  const fz = fuzzyOf(inputs, only, inData);
  if (fz) { inputs = { ...inputs, fuzzy_rx: fz }; notes.push(`companies: ${inputs.companies.join(', ')} found in the data with one letter more or changed`); }
  // no company / place tag: the rare words of the search, in the titles
  if (!only) {
    const rare = rareWordsOf(inputs.query, inputs, ctx.understood);
    const r = rare.length ? await rareWordSignals(rare, inputs, ctx, modules) : null;
    if (r && r.common) {
      timing.rare_words_common = r.common;
    } else if (r) {
      only = r;
      timing.rare_words = rare.filter((w) => !w.includes(' '));
      notes.push(`words not in the English word list looked up in the titles and summaries: ${timing.rare_words.join(', ')} (${r.articleIds.length + r.pointIds.length} news)`);
    }
  }
  if (only) {
    timing.tagged_ms = Date.now() - t0;
    timing.tagged_signals = only.articleIds.length + only.pointIds.length;
    if (timing.tagged_signals <= max) {
      // 26 Nov (DB check, "Did Ghana seize cosmetic products?"): 8 news are
      // tagged Ghana, the search by meaning among them gave 7 and missed
      // "FDA seizes 4,504 unregistered cosmetic products" (Ghana). When the
      // database says no more than 20 are tagged, they are ALL read (no
      // closeness needed to choose among so few), then checked as always.
      const byModule = new Map(modules.map((m) => [m, new Map(((only.byModule && only.byModule[m]) || []).map((k) => [k, { score: null, url: null }]))]));
      for (const [m, keys] of byModule) for (const k of keys.keys()) seen.add(`${m}:${k}`);
      t0 = Date.now();
      let items = await rowsToItems(byModule, ctx.clientId, reasons);
      timing.rows_ms += Date.now() - t0;
      // 26 Nov (question bank, "south africn cloud market growth"): the 14
      // news tagged South Africa were read whole with no closeness, so they
      // all came first and beauty news beat the cloud news. Now they get
      // their closeness from the search index too (the search among them).
      // A place holds news on every topic: one too far from the question is
      // dropped like in any search. A company or a rare title word is
      // narrow, so its news stays. News with nothing in the search index
      // (Ghana "FDA seizes 4,504 …") stays, after the close ones (rank).
      t0 = Date.now();
      try {
        const got = await ask(0, only);
        const best = new Map();
        for (const pc of got.pieces || []) {
          const pl = pc.payload || {};
          const m = moduleOfId(pl.module_id);
          const k = `${m}:${m === 'competitor' ? (pl.change_id || pc.id) : pl.article_id}`;
          if (pc.score != null && (!best.has(k) || pc.score > best.get(k))) best.set(k, pc.score);
        }
        items = items.map((it) => {
          const k = `${it.module}:${it.module === 'competitor' ? it.signal_id : it.article_id}`;
          return best.has(k) ? { ...it, score: Math.round(best.get(k) * 1000) / 1000 } : it;
        }).filter((it) => {
          if (only.kind !== 'place' || it.score == null || it.score >= MIN_SEARCH_SCORE) return true;
          reasons['too far from the question'] = (reasons['too far from the question'] || 0) + 1;
          return false;
        });
      } catch (e) { /* no closeness: the order as read */ }
      timing.search_ms += Date.now() - t0;
      const f = applyFilters(items, inputs, ctx.understood, notes, inData);
      addReasons(reasons, f.reasons);
      kept = kept.concat(f.items);
      timing.tagged_read_all = true;
    } else {
      await readPages(only);
      if (only.kind === 'company') {
        const extra = await companyTitleBackfill(only, inputs, ctx, modules, kept, reasons, notes, inData);
        extra.mark.forEach((it) => actionTitled.add(it.source_id));
        extra.add.forEach((it) => seen.add(`${it.module}:${it.module === 'competitor' ? it.signal_id : it.article_id}`));
        kept = kept.concat(extra.add);
      }
    }
    timing.tagged_pages = pages;
    // 26 Nov (dbcheck #63 "updates about kbeauty"): the news whose TITLE holds
    // the rare word stays ahead of the wide search, which brought closer-
    // scoring news about other things (telecoms, KKR) above the K-Beauty news
    if (only.kind === 'word') kept.forEach((it) => wordTitled.add(it.source_id));
    // 31 Dec: a number asked: the company's news that hold it
    if (only.kind === 'company') {
      const extra = await numberNews(only, inputs, ctx, modules, kept, reasons, notes, inData);
      extra.mark.forEach((it, k) => numberFirst.set(it.source_id, 40 - 2 * k));
      extra.add.forEach((it) => seen.add(`${it.module}:${it.module === 'competitor' ? it.signal_id : it.article_id}`));
      kept = kept.concat(extra.add);
    }
  }
  // 2) the wide search (Global news whose text names the place, Policy news
  // naming a company, Forward Outlook): at least one page, more only while
  // there are fewer than 20 signals
  await readPages(null);
  timing.pages = pages;
  // 25 Dec: the signal (sub-tab) the question is about: its news first, a few
  // of its newest news added; every other news stays (after them)
  const signalFirst = new Set();
  const asked = await signalsAsked(ctx);
  if (asked && (asked.picked.length || (asked.tabs && asked.tabs.size))) {
    const extra = await signalBackfill(asked, inputs, ctx, modules, seen, reasons, notes, inData);
    extra.forEach((it) => seen.add(`${it.module}:${it.module === 'competitor' ? it.signal_id : it.article_id}`));
    kept = kept.concat(extra);
    const ofAsked = kept.filter((it) => ofAskedSignal(it, asked));
    // 26 Dec: only a whole tab (no signal or category picked): its best TAB_FIRST_MAX news go first, the
    // rest compete by meaning with every tab, so a wrong tab guess cannot fill all the places
    const tabOnly = !asked.picked.length;
    const cut = (s) => (s == null ? MIN_SEARCH_SCORE : s);
    const firstOnes = tabOnly ? [...ofAsked].sort((a, b) => cut(b.score) - cut(a.score)).slice(0, TAB_FIRST_MAX) : ofAsked;
    firstOnes.forEach((it) => signalFirst.add(it.source_id));
    const whatAsked = asked.picked.length ? asked.picked.map((g) => g.name).join(', ') : `the tab ${asked.tab.name}`;
    if (signalFirst.size) notes.push(`${signalFirst.size} news of the signal asked put first (${whatAsked}${tabOnly && ofAsked.length > firstOnes.length ? `, the best ${TAB_FIRST_MAX} of ${ofAsked.length}` : ''}), the other news after them`);
  } else if (asked && asked.notReady) {
    notes.push('the signal list was not ready yet, so no signal was put first');
  }
  // 25 Dec (sig4): what the signal check did, for the test logs only (never shown in the answer)
  timing.signal = asked ? [asked.state, asked.picked && asked.picked.length ? `picked: ${asked.picked.map((g) => g.name).join(', ')}` : `picked none${asked.why ? ` (${asked.why})` : ''}`,
    asked.best != null ? `best ${asked.best.toFixed(2)}, middle ${asked.middle.toFixed(2)}` : null, asked.kinds && asked.kinds.length ? `kinds: ${asked.kinds.join(', ')}` : null,
    asked.tab ? `tab: ${asked.tab.name} (by ${asked.tabBy})` : null, asked.tabTop && asked.tabTop.length ? `tabs: ${asked.tabTop.join(' | ')}` : null, `put first: ${signalFirst.size}`].filter(Boolean).join('; ') : 'not run (off, or no client)';
  // closest first; news with nothing in the search index (no score) just
  // after the close ones; news found by a rare word of its title first
  const rank = (x) => (numberFirst.get(x.source_id) || 0) + (wordTitled.has(x.source_id) ? 10 : 0) + (actionTitled.has(x.source_id) ? 5 : 0) + (signalFirst.has(x.source_id) ? 2 : 0) + (x.score == null ? MIN_SEARCH_SCORE : x.score);
  kept.sort((a, b) => rank(b) - rank(a));
  kept = onlyTogether(allNamesFirst(kept, inputs.companies), inputs, ctx, reasons, notes);
  kept = newestShare(kept, max, notes, rank, [inputs.query, ctx.understood && (ctx.understood.question_text || ctx.understood.question_typed),
    ...(inputs.countries || []), ...(inputs.companies || []), ctx.understood && ctx.understood.client && ctx.understood.client.industry]);
  const out = await noteNewest(finish(kept, inputs.label || inputs.query, reasons, notes, max), inputs, ctx, modules);
  // the news found by a rare word of its title (Step 10 shows it when the AI fails)
  if (wordTitled.size) out.titled = out.items.filter((it) => wordTitled.has(it.source_id)).map((it) => it.source_id);
  out.timing = timing;
  return out;
}

const IMPACT_RANK = { critical: 4, high: 3, medium: 2, low: 1 };

// Newest first over several modules, but every module gets its fair share
// of the places (25 Nov: "What changed in my market this month?" showed 20
// competitor changes only, because they were the newest dates). Each module
// with news gets max / modules places; places a module cannot fill go to the
// newest news left. The chosen ones come first (newest first), the rest
// after them (counted as "more than 20").
function fairShare(perModule, max, reasons) {
  const newest = (a, b) => String(b.date).localeCompare(String(a.date));
  const titles = new Set();
  const lists = perModule.map((list) => list.slice().sort(newest).filter((it) => {
    const k = plain(it.title);
    if (k && titles.has(k)) { reasons['the same news twice'] = (reasons['the same news twice'] || 0) + 1; return false; }
    if (k) titles.add(k);
    return true;
  })).filter((l) => l.length);
  if (lists.length < 2) return lists.flat();
  const share = Math.floor(max / lists.length);
  const chosen = lists.flatMap((l) => l.slice(0, share));
  const rest = lists.flatMap((l) => l.slice(share)).sort(newest);
  const fill = rest.slice(0, Math.max(0, max - chosen.length));
  return [...chosen, ...fill].sort(newest).concat(rest.slice(fill.length));
}
// 27 Nov (dbcheck on Hy4, "UK cosmetics regulation changes in 2026": the
// 19 newest news were all from 3-4 November, so 11 months were shown as 2
// days): a list over a LONG period (more than SPREAD_AFTER_DAYS) takes the
// news in turns from each month, newest month first and newest first inside
// a month (modules in turns too), so the whole period is covered. The
// chosen ones are shown newest first; the rest after them ("more than 20").
const SPREAD_AFTER_DAYS = 62;
// 27 Nov (C2, "UK cosmetics regulation changes in 2026": "UK SAG-CS Final
// Safety Opinions" was the oldest of a busy September, so newest-first
// inside the month left it out; "Lush parental leave" got its place): when
// a long-period list has more news than fit, each news item gets its
// closeness to the QUESTION from the search index (the same index as a
// search by meaning, only among these news; no AI call). News with nothing
// in the index counts as just at the bar (kept, after the close ones).
// A failed read changes nothing (newest first, as before).
async function closenessToQuestion(items, ctx, modules) {
  const s = getStore();
  const text = (ctx.understood && (ctx.understood.question_text || ctx.understood.question_typed)) || '';
  if (!String(text).trim() || typeof s.embed !== 'function') return null;
  const only = { articleIds: [], pointIds: [] };
  for (const it of items) (it.module === 'competitor' ? only.pointIds : only.articleIds).push(it.module === 'competitor' ? it.signal_id : it.article_id);
  try {
    await oppIdReady();
    const vector = await s.embed(text);
    const got = await s.searchPieces({ vector, clientId: ctx.clientId, moduleIds: searchIds(modules), limit: Math.min(items.length * 5, SEARCH_MAX_PIECES), offset: 0, only });
    const byKey = new Map();
    for (const pc of got.pieces || []) {
      const pl = pc.payload || {};
      const m = moduleOfId(pl.module_id);
      const k = `${m}:${m === 'competitor' ? (pl.change_id || pc.id) : pl.article_id}`;
      if (pc.score != null && (!byKey.has(k) || pc.score > byKey.get(k))) byKey.set(k, pc.score);
    }
    const out = new Map();
    for (const it of items) {
      const k = `${it.module}:${it.module === 'competitor' ? it.signal_id : it.article_id}`;
      if (byKey.has(k)) out.set(it.source_id, byKey.get(k));
    }
    return out;
  } catch (e) {
    return null;
  }
}
// 27 Nov (Sneha, frontend Key Signals): a key signal opens the ONE news
// it is in its tab. Forward Outlook, Market Dynamics and Policy news are one
// article each already. A Competitive Radar news is a whole change card
// (the search index holds one piece per card, its own text written from
// all its articles), so the chat never knew which article. For each card
// found, its articles are read and the one closest to the question gets
// open_id (the article id the tab opens inside the card): the article
// holding the most words of the question, a rarer word counting more (its
// place in the most-used English words list), the newest on a tie. A failed
// read is noted; those cards open as the card (as before).
const wordWeight = (w) => { const r = wordRankOf(w); return Math.log(Math.min(Number.isFinite(r) ? r : 100000, 100000) + 1); };
async function openSignalsOf(items, ctx, inputs, output) {
  const cards = items.filter((it) => it.module === 'competitor' && it.signal_id && !it.open_id);
  const s = getStore();
  if (!cards.length || typeof s.readCardSignals !== 'function') return;
  const u = ctx.understood || {};
  englishWords();
  const words = [...new Set(plain([u.question_text || u.question_typed, inputs && inputs.query].filter(Boolean).join(' '))
    .split(' ').filter((w) => w.length >= 3).map(stemOf))];
  let rows;
  try {
    rows = await s.readCardSignals([...new Set(cards.map((it) => it.signal_id))]);
  } catch (e) {
    output.note = [output.note, `the articles of ${cards.length} Competitive Radar cards could not be read, they open as the card (${String(e.message).slice(0, 80)})`].filter(Boolean).join('; ');
    return;
  }
  const fit = (r) => { const t = ` ${plain(`${r.signal_title || ''} ${r.summary || ''}`)}`; return words.filter((w) => t.includes(` ${w}`)).reduce((a, w) => a + wordWeight(w), 0); };
  const day = (r) => String(r.published_date || r.event_date || '');
  for (const it of cards) {
    const mine = (rows || []).filter((r) => r.change_id === it.signal_id && r.id);
    if (!mine.length) continue;
    const best = mine.map((r) => ({ r, f: fit(r) })).sort((a, b) => b.f - a.f || day(b.r).localeCompare(day(a.r)))[0].r;
    it.open_id = best.id;
    it.open_title = best.signal_title || null;   // (the test tool prints it)
  }
}
function periodDays(inputs) {
  if (!inputs.date_from) return 0;
  const to = inputs.date_to ? new Date(inputs.date_to) : new Date();
  return (to - new Date(inputs.date_from)) / 86400000;
}
function spreadOverMonths(perModule, max, reasons, closeness = null) {
  const newest = (a, b) => String(b.date || '').localeCompare(String(a.date || ''));
  // (C2) inside a month: the news closest to the question first, then newest
  const score = (it) => (closeness && closeness.has(it.source_id) ? closeness.get(it.source_id) : MIN_SEARCH_SCORE);
  const inMonth = closeness ? (a, b) => score(b) - score(a) || newest(a, b) : newest;
  const titles = new Set();
  const all = perModule.flat().slice().sort(newest).filter((it) => {
    const k = plain(it.title);
    if (k && titles.has(k)) { reasons['the same news twice'] = (reasons['the same news twice'] || 0) + 1; return false; }
    if (k) titles.add(k);
    return true;
  });
  const byMonth = new Map();
  for (const it of all) {
    const m = String(it.date || '').slice(0, 7) || 'none';
    if (!byMonth.has(m)) byMonth.set(m, []);
    byMonth.get(m).push(it);
  }
  // inside a month: the modules in turns, each newest first
  const queues = [...byMonth.keys()].sort((a, b) => (a === 'none') - (b === 'none') || b.localeCompare(a)).map((m) => {
    const mods = new Map();
    for (const it of byMonth.get(m)) { if (!mods.has(it.module)) mods.set(it.module, []); mods.get(it.module).push(it); }
    const lists = [...mods.values()].map((l) => l.sort(inMonth));
    const out = [];
    for (let i = 0; lists.some((l) => l[i]); i += 1) lists.forEach((l) => { if (l[i]) out.push(l[i]); });
    return out;
  });
  const chosen = [];
  for (let i = 0; chosen.length < max && queues.some((q) => q[i]); i += 1) {
    for (const q of queues) { if (q[i] && chosen.length < max) chosen.push(q[i]); }
  }
  const picked = new Set(chosen.map((it) => it.source_id));
  return { items: [...chosen.sort(newest), ...all.filter((it) => !picked.has(it.source_id))], months: queues.length };
}
// 31 Dec (Sneha, "What happened in the paint industry between 1 and 15 December 2026?":
// all the news were of 15 December, the last day): a period that is OVER and has more
// news than fit is covered whole. It is cut into at most PERIOD_PARTS parts and the news
// are taken in turns from each; inside a part the tabs take turns, the most important
// first (impact level), then the closest to the question, then the newest. A period that
// still runs ("this month"), a period of up to SHORT_PERIOD_DAYS days, a long one (by
// month, above) and a question for the newest news are exactly as before. The list stays
// newest first; "turn" remembers the order the news were taken in, so an AI step that
// can read only some of them still gets every part of the period (pickItems).
const PERIOD_PARTS = 5;
const NEWEST_ASKED = /\b(?:latest|newest|most recent|recent(?:ly)?)\b/i;
const isOver = (inputs, understood) => Boolean(inputs.date_from && inputs.date_to && inputs.date_to < ((understood && understood.today) || new Date().toISOString().slice(0, 10)));
function spreadOverPeriod(perModule, max, reasons, closeness, from, to) {
  const newest = (a, b) => String(b.date || '').localeCompare(String(a.date || ''));
  const score = (it) => (closeness && closeness.has(it.source_id) ? closeness.get(it.source_id) : MIN_SEARCH_SCORE);
  const weight = (it) => IMPACT_RANK[String(it.impact || '').toLowerCase()] || IMPACT_RANK.medium;
  const best = (a, b) => weight(b) - weight(a) || score(b) - score(a) || newest(a, b);
  const titles = new Set();
  const all = perModule.flat().slice().sort(newest).filter((it) => {
    const k = plain(it.title);
    if (k && titles.has(k)) { reasons['the same news twice'] = (reasons['the same news twice'] || 0) + 1; return false; }
    if (k) titles.add(k);
    return true;
  });
  const size = Math.max(1, Math.ceil((daysBetween(from, to) + 1) / PERIOD_PARTS));
  const byPart = new Map();
  for (const it of all) {
    const k = it.date ? Math.min(PERIOD_PARTS - 1, Math.max(0, Math.floor(daysBetween(from, String(it.date).slice(0, 10)) / size))) : PERIOD_PARTS - 1;
    if (!byPart.has(k)) byPart.set(k, []);
    byPart.get(k).push(it);
  }
  const queues = [...byPart.keys()].sort((a, b) => b - a).map((k) => {
    const mods = new Map();
    for (const it of byPart.get(k)) { if (!mods.has(it.module)) mods.set(it.module, []); mods.get(it.module).push(it); }
    const lists = [...mods.values()].map((l) => l.sort(best));
    const out = [];
    for (let i = 0; lists.some((l) => l[i]); i += 1) lists.map((l) => l[i]).filter(Boolean).sort(best).forEach((it) => out.push(it));
    return out;
  });
  const chosen = [];
  for (let i = 0; chosen.length < max && queues.some((q) => q[i]); i += 1) for (const q of queues) if (q[i] && chosen.length < max) chosen.push(q[i]);
  chosen.forEach((it, k) => { it.turn = k; });
  const picked = new Set(chosen.map((it) => it.source_id));
  return { items: [...chosen.sort(newest), ...all.filter((it) => !picked.has(it.source_id))], parts: queues.length };
}
// 26 Nov (browser: "recent regulatory filings in last 3 days" -> nothing
// found; the newest news in the data was 17 Nov): an empty search with
// dates says when the newest news it could have read is from, so the answer
// can tell the user the dates are the reason, not a broken chat. Only the
// news a user can open counts. A read that fails changes nothing.
async function newestInData(modules, ctx) {
  const s = getStore();
  try {
    const dates = await Promise.all(modules.map(async (m) => {
      const t = TABLES[m];
      const rows = await s.readRecent(t.table, { clientId: ctx.clientId, dateCol: t.dateCol, limit: 20, offset: 0 });
      const items = await itemsFromRows(m, rows, null, ctx.clientId, {});
      return items.map((it) => it.date).filter(Boolean).sort().pop() || null;
    }));
    return dates.filter(Boolean).sort().pop() || null;
  } catch (e) {
    return null;
  }
}
// 23 Dec (Sneha, dashboard 23:40: "Who should I focus on today?" -> "Your
// data has no news from 23 Dec 2026 to 23 Dec 2026"): the news of a day
// comes in during that day, so "today" (one single day) asked before any
// news of that day is in, read nothing. A one-day search that finds nothing
// because the newest news in the data is from an earlier day is run again on
// that newest day, and says so (moved_to_newest; the answer tells the user).
// A longer period, or a day with news, is exactly as before.
async function newestDayInstead(fn, inputs, ctx) {
  const out = await fn(inputs, ctx);
  const day = inputs && inputs.date_from;
  if (!out || (out.items || []).length || !out.newest_in_data || !day) return out;
  if (inputs.date_to && inputs.date_to !== day) return out;
  const again = await fn({ ...inputs, date_from: out.newest_in_data, date_to: out.newest_in_data }, ctx);
  if (!again || !(again.items || []).length) return out;
  again.moved_to_newest = { asked: day, newest: out.newest_in_data };
  again.note = [again.note, `no news yet for ${day}: the newest day with news (${out.newest_in_data}) is read instead`].filter(Boolean).join('; ');
  return again;
}
async function noteNewest(out, inputs, ctx, modules) {
  if (out.items.length || !inputs.date_from) return out;
  const newest = await newestInData(modules, ctx);
  if (newest && newest < inputs.date_from) out.newest_in_data = newest;
  return out;
}

async function structuredSearch(inputs, ctx) {
  const s = getStore();
  const notes = [];
  const reasons = {};
  const timing = { rows_ms: 0, pages: 0 };
  const max = Math.min(Number(inputs.max_items) || RUN_LIMITS.search_max_signals, RUN_LIMITS.search_max_signals);
  const impact = (inputs.impact || []).map((x) => String(x).toLowerCase());
  const page = max * SEARCH_WIDEN;
  const keep = (items, inData = false) => {
    let out = items;
    if (impact.length) {
      const before = out.length;
      out = out.filter((it) => it.impact && impact.includes(String(it.impact).toLowerCase()));
      if (before > out.length) reasons[`not ${inputs.impact.join(' / ')} impact (or no impact level)`] = (reasons[`not ${inputs.impact.join(' / ')} impact (or no impact level)`] || 0) + before - out.length;
    }
    if (inputs.sub_category) {
      const before = out.length;
      out = out.filter((it) => hasWords(`${it.title} ${it.text}`, inputs.sub_category));
      if (before > out.length) reasons['not about the sub-category'] = (reasons['not about the sub-category'] || 0) + before - out.length;
    }
    const f = applyFilters(out, inputs, ctx.understood, notes, inData);
    addReasons(reasons, f.reasons);
    return f.items;
  };
  // 26 Nov: a company asked -> first the news the database says names it
  // (its company field or title, inside the dates), however old: Catalio was
  // the 217th newest Market Dynamics item, KanuFresh the 813th Forward
  // Outlook one. The newest pages are still read after it (news naming the
  // company only in its text).
  const started = Date.now();
  const modules = modulesOf(inputs);
  let named = (inputs.companies || []).length ? await readTags(tagPatterns(inputs, ctx.understood, 'company'), inputs, ctx, modules) : null;
  let inData = (inputs.companies || []).length ? await companyInData(inputs, ctx, modules, named) : false;
  if (inData === 'nowhere') {
    const w = await typedNameFor(inputs, ctx, modules);
    if (w) {
      notes.push(`companies: ${inputs.companies.join(', ')} found nowhere in the data; the word as typed, "${w}", is, so it is searched`);
      inputs = { ...inputs, companies: [w] };
      named = await readTags(tagPatterns(inputs, ctx.understood, 'company'), inputs, ctx, modules);
      inData = await companyInData(inputs, ctx, modules, named);
    }
  }
  if (inData === 'nowhere') {
    const sp = await splitNameFor(inputs, ctx, modules);
    if (sp) {
      notes.push(splitNote(sp));
      inputs = { ...inputs, companies: [...(inputs.companies || []).filter((n) => n !== sp.name), ...sp.parts] };
      named = await readTags(tagPatterns(inputs, ctx.understood, 'company'), inputs, ctx, modules);
      inData = await companyInData(inputs, ctx, modules, named);
    }
  }
  const fz = fuzzyOf(inputs, named, inData);
  if (fz) { inputs = { ...inputs, fuzzy_rx: fz }; notes.push(`companies: ${inputs.companies.join(', ')} found in the data with one letter more or changed`); }
  if (named) timing.named_signals = named.articleIds.length + named.pointIds.length;
  // a long period is read whole (like "by impact"), then spread over its months
  const spread = inputs.order !== 'impact' && periodDays(inputs) > SPREAD_AFTER_DAYS;
  // (31 Dec: so is a shorter period that is over, spread over its days)
  const parted = !spread && inputs.order !== 'impact' && isOver(inputs, ctx.understood) && periodDays(inputs) + 1 > SHORT_PERIOD_DAYS
    && !NEWEST_ASKED.test(String((ctx.understood && (ctx.understood.question_typed || ctx.understood.question_text)) || ''));
  const readWhole = inputs.order === 'impact' || spread || parted;
  // the modules are read at the same time (each page after page)
  const perModule = await Promise.all(modules.map(async (module) => {
    const t = TABLES[module];
    let got = [];
    const done = new Set();
    const keys = (named && named.byModule[module]) || [];
    if (keys.length) {
      const rows = (await s.readRows(t.table, t.key, keys, ctx.clientId))
        .sort((a, b) => String(b[t.dateCol] || '').localeCompare(String(a[t.dateCol] || '')));
      rows.forEach((r) => done.add(r.id));
      got = keep(await itemsFromRows(module, rows, null, ctx.clientId, reasons), inData);
    }
    for (let offset = 0; offset < EXACT_READ_MAX_ROWS; offset += page) {
      if (!readWhole && got.length >= max) break;
      const rows = await s.readRecent(t.table, {
        clientId: ctx.clientId, dateCol: t.dateCol, from: inputs.date_from, to: readUntil(inputs, ctx.understood), limit: page, offset,
      });
      got = got.concat(keep(await itemsFromRows(module, rows.filter((r) => !done.has(r.id)), null, ctx.clientId, reasons), inData));
      timing.pages += 1;
      // newest first: once this module has enough, older pages are not
      // needed; by impact, the whole period is read (up to the cap)
      if (rows.length < page || (!readWhole && got.length >= max)) break;
      if (offset + page >= EXACT_READ_MAX_ROWS) notes.push(`${module}: only the newest ${EXACT_READ_MAX_ROWS} signals were read`);
    }
    // the named news (read first) and the pages in one newest-first order
    if (inputs.order !== 'impact') got.sort((a, b) => String(b.date || '').localeCompare(String(a.date || '')));
    return got;
  }));
  timing.rows_ms = Date.now() - started;
  let items = perModule.flat();
  if (inputs.order === 'impact') {
    items.sort((a, b) => (IMPACT_RANK[String(b.impact || '').toLowerCase()] || 0) - (IMPACT_RANK[String(a.impact || '').toLowerCase()] || 0) || String(b.date).localeCompare(String(a.date)));
  } else if (spread) {
    const all = perModule.flat();
    const closeness = all.length > max ? await closenessToQuestion(all, ctx, modules) : null;
    const sp = spreadOverMonths(perModule, max, reasons, closeness);
    items = sp.items;
    if (sp.months > 1) notes.push(`the period is long: the news is taken in turns from each of its ${sp.months} months (${closeness ? 'closest to the question' : 'newest'} first inside a month)`);
  } else if (parted && perModule.flat().length > max) {
    const all = perModule.flat();
    const sp = spreadOverPeriod(perModule, max, reasons, await closenessToQuestion(all, ctx, modules), inputs.date_from, inputs.date_to);
    items = sp.items;
    notes.push(`the period is over: its news are taken in turns from ${sp.parts} parts of it, the most important first`);
  } else {
    items = fairShare(perModule, max, reasons);
  }
  if ((inputs.companies || []).length > 1) {
    const all = allNamesFirst(perModule.flat(), inputs.companies).filter((it) => inputs.companies.every((c) => namesCompany(it, c)));
    const set = new Set(all.map((it) => it.source_id));
    if (all.length) items = [...all.sort((a, b) => String(b.date || '').localeCompare(String(a.date || ''))), ...items.filter((it) => !set.has(it.source_id))];
    items = onlyTogether(items, inputs, ctx, reasons, notes);
  }
  const out = await noteNewest(finish(items, inputs.label || 'newest signals', reasons, notes, max), inputs, ctx, modules);
  out.timing = timing;
  return out;
}

// ═════════════════════════════════════════════════════════════════════════
// PART 2 (25 Nov): the AI jobs, and the evidence check (code only)
// ═════════════════════════════════════════════════════════════════════════
// How every AI job works (Sneha OK 25 Nov):
//   - its inputs (earlier results) become numbered items: news S1, S2 …
//     (A1, B1 … for the sides of a comparison) and earlier findings F1, F2 …
//     at most 25 news items (the best of each search in turn), the rest is
//     counted as left out
//   - no news and no findings -> no AI call, an empty result that says so
//   - the prompt lives in public.prompts (DI – 5 … DI – 12), never in code
//   - the AI answers in a fixed JSON shape and names the items it used;
//     code turns the numbers back into the real signals (an earlier
//     finding F2 -> the signals F2 was based on)
//   - code removes (and counts, with the reason): a point with no source,
//     a point naming an item it was not given, a comparison cell using
//     another side's news, a point with a number that is not in its
//     sources (counts below 10 are allowed: "3 brands")
//   - code, not the AI, decides: the kind of each point (fact /
//     interpretation / hypothesis, by the job), the risk level (from the
//     impact level saved on the signals), trend or one-off event (2 or more
//     sources on different dates), the groups that already exist
//   - a reply that cannot be read: asked once more (counts as an AI call);
//     still not readable -> the job fails, never guessed
//   - the AI calls of the whole question stay within 15: Step 9 may use
//     what Steps 3–7 left, minus 1 kept for the answer (Step 10). A job that
//     would go over is "skipped" (recorded), the jobs that need it blocked.
let aiFn = null;
let promptFn = null;
/** Tests: a fake AI (messages, options) -> reply text. null = the real one. */
function useAi(fn) { aiFn = fn; }
/** Tests: fake prompt texts (id) -> text. null = public.prompts. */
function usePrompts(fn) { promptFn = fn; }
const callAi = (messages, opts) => (aiFn || require('../llmClient').callLLM)(messages, opts);
const readPrompt = async (id) => (promptFn ? promptFn(id) : require('../promptStore').getPrompt(id));
// 5 Dec (doccheck #19, the facts step returned nothing): a test switch, off
// unless .env DR_SHOW_AI_INPUT names jobs ("extract_facts,summarise"): what
// the AI got and wrote is saved in scripts/logs/aiInput_<job>.txt (never committed)
const showAiInput = (job) => String(process.env.DR_SHOW_AI_INPUT || '').split(',').map((x) => x.trim()).includes(job);
function saveAiInput(job, messages, reply) {
  try {
    const fs = require('fs');
    const dir = require('path').join(__dirname, '..', '..', 'scripts', 'logs');
    fs.mkdirSync(dir, { recursive: true });
    const text = `===== ${new Date().toISOString()} ${job}\n${messages.map((m) => `--- ${m.role}\n${m.content}`).join('\n')}\n--- AI reply\n${reply}\n\n`;
    fs.appendFileSync(require('path').join(dir, `aiInput_${job}.txt`), text, 'utf8');
  } catch (err) { /* a test aid never breaks the chat */ }
}

class AiLimitError extends Error {}
const failNoRetry = (msg) => { const e = new Error(msg); e.noRetry = true; return e; };

const KINDS = ['fact', 'interpretation', 'hypothesis'];
const weaker = (a, b) => (KINDS.indexOf(a) >= KINDS.indexOf(b) ? a : b);
const MODULE_NAMES = { policy: 'Policy and Risk', market: 'Market Dynamics', outlook: 'Forward Outlook', competitor: 'Competitive Radar', sustainability: 'Sustainability Intelligence', custom: CUSTOM_MODULE_NAME, sec: SEC_MODULE_NAME, opportunities: OPP_MODULE_NAME };
const count = (reasons, why, n = 1) => { reasons[why] = (reasons[why] || 0) + n; };

// "T3.output" -> the done result of T3 (or null)
function resultOf(ref, ctx) {
  const id = String(ref || '').split('.')[0];
  const r = ctx.results[id];
  return r && r.status === 'done' && r.output ? { id, ...r } : null;
}

// An earlier AI result as findings (text, sources, kind) for the next job.
function findingsOf(r) {
  const o = r.output || {};
  if (Array.isArray(o.findings)) {
    return o.findings.map((f) => ({
      text: [f.heading ? `${f.heading}: ` : '', f.text, f.why ? ` (based on: ${f.why})` : '', f.why_it_matters ? ` (why it matters: ${f.why_it_matters})` : '', f.level ? ` (level ${f.level})` : ''].join(''),
      sources: f.sources, kind: f.kind,
    }));
  }
  if (Array.isArray(o.patterns)) {
    return o.patterns.map((p) => ({
      text: `${p.name}: ${p.description} (${p.kind === 'trend' ? 'trend' : 'one-off event'}, ${p.source_count} sources, ${p.first_date || '?'} to ${p.last_date || '?'})`,
      sources: p.sources, kind: 'interpretation',
    }));
  }
  if (Array.isArray(o.rows)) {
    const rows = o.rows.map((row) => ({
      text: `${row.point}: ${Object.entries(row.cells).map(([label, c]) => `${label}: ${c.text || 'no news'}`).join(' | ')}`,
      sources: [...new Set(Object.values(row.cells).flatMap((c) => c.sources))], kind: 'fact',
      parts: Object.entries(row.cells).filter(([, c]) => c.text).map(([label, c]) => ({ label, text: c.text, sources: c.sources })),
    }));
    // a difference: its news by side (the side whose cells use them)
    const newsOfSide = new Map();
    for (const row of o.rows) for (const [label, c] of Object.entries(row.cells)) newsOfSide.set(label, new Set([...(newsOfSide.get(label) || []), ...(c.sources || [])]));
    return rows.concat((o.differences || []).map((d) => ({ text: `difference: ${d.text}`, sources: d.sources, kind: d.kind || 'interpretation',
      parts: [...newsOfSide].map(([label, ids]) => ({ label, text: '', sources: (d.sources || []).filter((x) => ids.has(x)) })) })));
  }
  if (Array.isArray(o.groups)) {
    return o.groups.map((g) => ({ text: `group "${g.name}": ${g.sources.length} news items`, sources: g.sources, kind: 'fact' }));
  }
  return [];
}

// Several searches -> at most max items: the best of each search in turn
// (each search is already ordered best first), every signal once.
function pickItems(lists, max) {
  const seen = new Set();
  const out = [];
  let total = 0;
  const all = new Set(lists.flat().map((it) => it.source_id));
  total = all.size;
  // (31 Dec: a search spread over a finished period, and not all of its news fit: in the
  // order they were taken, so the cut keeps every part of the period)
  const turn = (it) => (it.turn == null ? Infinity : it.turn);
  if (total > max) lists = lists.map((l) => (l.some((it) => it.turn != null) ? l.map((it, k) => ({ it, k })).sort((a, b) => (turn(a.it) === turn(b.it) ? a.k - b.k : turn(a.it) - turn(b.it))).map((x) => x.it) : l));
  for (let k = 0; out.length < max && lists.some((l) => k < l.length); k++) {
    for (const l of lists) {
      const it = l[k];
      if (!it || seen.has(it.source_id) || out.length >= max) continue;
      seen.add(it.source_id);
      out.push(it);
    }
  }
  return { items: out, left_out: total - out.length };
}

// News items as before (the best of each search, at most max), and the
// client's document pieces in their OWN places after them (at most docMax):
// a document never takes a news item's place (29 Nov).
// 3 Dec: SEC filings the same way, after the documents: the stored numbers
// (short lines) in their own places, then at most secMax filing text
// pieces. No SEC item (switch off) = exactly the result as before.
const isSecNumber = (it) => it.module === 'sec' && it.sec && it.sec.kind === 'number';
// 4 Dec (seccheck q96, PESTLE for pharma: the 10-Ks of J&J, Lilly and Merck
// were read but only J&J reached the AI): a search lists one company's
// pieces after the other's, so the places went to the first company. The
// companies now take turns (1st piece of each, then the 2nd ...), each
// company's own order kept. One company = the same order as before.
function companiesInTurn(items) {
  const byCompany = new Map();
  for (const it of items) {
    const key = (it.sec && it.sec.ticker) || '';
    if (!byCompany.has(key)) byCompany.set(key, []);
    byCompany.get(key).push(it);
  }
  if (byCompany.size < 2) return items;
  const groups = [...byCompany.values()];
  const out = [];
  for (let k = 0; out.length < items.length; k++) for (const g of groups) if (k < g.length) out.push(g[k]);
  return out;
}
function pickWithDocs(lists, max, docMax = CUSTOM_MAX_TO_AI, secMax = SEC_MAX_TO_AI) {
  const news = pickItems(lists.map((l) => l.filter((it) => it.module !== 'custom' && it.module !== 'sec')), max);
  const docs = pickItems(lists.map((l) => l.filter((it) => it.module === 'custom')), docMax);
  const out = { items: news.items.concat(docs.items), left_out: news.left_out + docs.left_out };
  if (!lists.some((l) => l.some((it) => it.module === 'sec'))) return out;
  const secNumbers = pickItems(lists.map((l) => l.filter(isSecNumber)), SEC_MAX_NUMBERS_TO_AI);
  const secText = pickItems(lists.map((l) => companiesInTurn(l.filter((it) => it.module === 'sec' && !isSecNumber(it)))), secMax);
  return { items: out.items.concat(secNumbers.items, secText.items), left_out: out.left_out + secNumbers.left_out + secText.left_out };
}

// 4 Dec: a risk analysis too (isDeepQuestion)
const secMaxFor = (understood) => (isDeepQuestion(understood) ? SEC_FRAMEWORK_MAX_TO_AI : SEC_MAX_TO_AI);
// 5 Dec (dbcheck #21): a deep question gives the AI more news items too
const newsMaxFor = (understood) => (isDeepQuestion(understood) ? DEEP_NEWS_MAX_TO_AI : RUN_LIMITS.max_items_to_ai);

// The inputs of a job -> news items + earlier findings (nothing missing
// silently: refs that did not finish are listed).
function gather(refs, ctx, opts = {}) {
  const lists = [];
  const findings = [];
  const missing = [];
  // opts.skipModules: items of these modules are not given to this job, nor a
  // point that rests ONLY on such items (31 Dec, gaps: see identifyGaps)
  const skip = new Set(opts.skipModules || []);
  const skipped = (it) => skip.has(it && it.module);
  const isSkippedSource = (sid) => skip.has(((ctx && ctx.sources && ctx.sources.get(sid)) || {}).module);
  // 31 Dec (2nd run: an "EV coatings gap" came from a trend resting on 1 market
  // source and 3 leads): a point resting MOSTLY (half or more) on such items is
  // left out too, and a point kept loses those sources, so the job cannot cite them
  const withoutSkipped = (f) => {
    const src = f.sources || [];
    if (!skip.size || !src.length) return f;
    const keep = src.filter((sid) => !isSkippedSource(sid));
    if (keep.length * 2 <= src.length) return null;
    return keep.length === src.length ? f : { ...f, sources: keep };
  };
  for (const ref of [].concat(refs || [])) {
    const r = resultOf(ref, ctx);
    if (!r) { missing.push(String(ref).split('.')[0]); continue; }
    if (Array.isArray(r.output.items)) lists.push(skip.size ? r.output.items.filter((it) => !skipped(it)) : r.output.items);
    else findings.push(...findingsOf(r).map(withoutSkipped).filter(Boolean));
  }
  // 3 Dec: a framework question (SWOT / PESTLE / Five Forces) gives the AI
  // more 10-K text pieces (no SEC item = exactly as before)
  const newsMax = newsMaxFor(ctx && ctx.understood);
  const picked = pickWithDocs(lists, newsMax, CUSTOM_MAX_TO_AI, secMaxFor(ctx && ctx.understood));
  return { items: picked.items, left_out: picked.left_out, news_max: newsMax, findings: findings.slice(0, AI_MAX_FINDINGS_IN), findings_left_out: Math.max(0, findings.length - AI_MAX_FINDINGS_IN), missing };
}

// 29 Nov (Sneha: no page numbers anywhere the client reads): the AI gets a
// document piece as "document name · section", without its page, so an
// answer never says "page 10" (the page stays in it.title for the run log
// and in it.document.pages for the tests).
// 3 Dec: an SEC filing piece reads "Estée Lauder Companies · 10-K fiscal year
// ended June 2025 · Risk Factors" (the section helps the AI, not the screen)
const aiTitleOf = (it) => (it.module === 'custom' && it.document
  ? [it.document.name, it.document.section].filter(Boolean).join(' · ') || it.title
  : it.module === 'sec' && it.sec && it.sec.kind === 'text' ? [it.title, it.sec.section_name].filter(Boolean).join(' · ')
    : it.title);
// a news item: its share of AI_ITEMS_TEXT_BUDGET (newsCount = news items given to the job)
const newsCharsFor = (newsCount) => Math.max(AI_ITEM_CHARS, Math.min(AI_ITEM_CHARS_MAX, Math.floor(AI_ITEMS_TEXT_BUDGET / Math.max(1, newsCount))));
const isNews = (it) => it.module !== 'custom' && it.module !== 'sec';
const textCharsOf = (it, newsCount = Infinity) => (it.module === 'custom' ? (it.document && it.document.read_on ? CUSTOM_JOINED_CHARS : CUSTOM_ITEM_CHARS) : it.module === 'sec' ? SEC_ITEM_CHARS : newsCharsFor(newsCount));
// 28 Dec (Govind slide 21, "What is peer documents"): every uploaded
// document was called "client's own document", also another company's
// annual report (JSW Dulux, Nerolac), so the AI named them "peer documents".
// It is now "uploaded document": the AI names it by its own title.
function itemLine(code, it, newsCount = Infinity) {
  const where = it.countries && it.countries.length ? it.countries.join(', ')
    : (it.module === 'outlook' ? 'no country' : it.module === 'custom' ? 'uploaded document' : it.module === 'sec' ? 'SEC filing (US-listed company)'
      : it.module === 'opportunities' ? 'country not known' : 'Global');
  // 19 Dec: what a Find Opportunities company is, said in the label (not in the
  // news text, where the answer repeated it as a fact: "The item says Tata
  // Projects is a possible customer"; before, with no word, it was called "a competitor")
  const label = it.module === 'opportunities' ? `${MODULE_NAMES.opportunities} (a possible customer of the client)` : (MODULE_NAMES[it.module] || it.module);
  return [`[${code}] ${it.date || 'no date'}`, label, it.area ? `${where} (in ${it.area})` : where,
    ...(it.companies && it.companies.length ? [it.companies.join(', ')] : []),
    ...(it.impact ? [`impact ${it.impact}`] : []),
    `${cut(aiTitleOf(it), 200)}. ${cutAtWord(it.text, textCharsOf(it, newsCount))}`].join(' | ');
}
// numbered items: code -> { sources (signal ids), kind }
function numbered(items, findings, letter = 'S') {
  const map = new Map();
  const lines = [];
  const newsCount = items.filter(isNews).length;
  items.forEach((it, k) => { const code = `${letter}${k + 1}`; map.set(code, { sources: [it.source_id], kind: 'fact' }); lines.push(itemLine(code, it, newsCount)); });
  (findings || []).forEach((f, k) => { const code = `F${k + 1}`; map.set(code, { sources: f.sources || [], kind: f.kind || 'fact', ...(f.parts ? { parts: f.parts } : {}) }); lines.push(`[${code}] earlier finding: ${cut(f.text, 400)}`); });
  return { map, text: lines.join('\n') };
}

// the client, the question and today, for every prompt
function baseVars(ctx) {
  const u = ctx.understood || {};
  const c = u.client || {};
  const client = c.company_name ? `${c.company_name}${c.industry ? ` (${c.industry} industry)` : ''}` : 'the client';
  return { client, question: u.question_typed || u.question_text || '', today: u.today || new Date().toISOString().slice(0, 10) };
}
// fills {{name}} once (text put in is never read again for placeholders)
const fillVars = (text, vars) => String(text).replace(/\{\{(\w+)\}\}/g, (m, k) => (vars[k] !== undefined ? String(vars[k]) : m));

// the reply as it is (only the text around the object taken off), or undefined
function strictReply(text) {
  const t = String(text || '');
  const start = t.indexOf('{');
  const end = t.lastIndexOf('}');
  if (start < 0 || end <= start) return undefined;
  try { const o = JSON.parse(t.slice(start, end + 1)); return o && typeof o === 'object' ? o : undefined; } catch (err) { return undefined; }
}
function readReply(text) {
  const { parseJsonLoose } = require('./planTasks');
  const t = String(text || '');
  const start = t.indexOf('{');
  const end = t.lastIndexOf('}');
  if (start < 0) return undefined;
  return parseJsonLoose(t.slice(start, end > start ? end + 1 : undefined)) || parseJsonLoose(t.slice(start));
}

// A reply that is not one clean JSON object is read item by item (25 Nov:
// both comparisons of the real run failed twice with "it is not one JSON
// object"; a long reply cut off in the middle loses every row). Every whole
// object inside the list "key": [ … ] is kept; a half-written last one is
// left out. Same idea as Step 7's searchItemsFrom.
function salvageList(text, key) {
  const t = String(text || '');
  const at = t.search(new RegExp(`"${key}"\\s*:\\s*\\[`));
  if (at < 0) return [];
  const { parseJsonLoose } = require('./planTasks');
  const out = [];
  let i = t.indexOf('[', at) + 1;
  let depth = 0;
  let start = -1;
  let inString = false;
  for (; i < t.length; i++) {
    const ch = t[i];
    if (inString) { if (ch === '\\') i += 1; else if (ch === '"') inString = false; continue; }
    if (ch === '"') { inString = true; continue; }
    if (ch === '{') { if (depth === 0) start = i; depth += 1; }
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0 && start >= 0) { const o = parseJsonLoose(t.slice(start, i + 1)); if (o && typeof o === 'object') out.push(o); start = -1; }
      if (depth < 0) break;
    } else if (ch === ']' && depth === 0) break;
  }
  return out;
}

// One AI job's call(s): the prompt from the table, the reply checked;
// asked once more when it cannot be used.
async function askAi(job, vars, ctx, check, maxTokens) {
  const id = JOB_PROMPT_IDS[job];
  const template = await readPrompt(id);
  if (!template) throw failNoRetry(`the prompt ${id} is missing or switched off in the prompts table`);
  // (31 Dec: a place the AI had to explain: "South India means Karnataka, ..."; only in
  // the text the AI reads, never in the checks, which use the question as typed)
  const base = baseVars(ctx);
  if (ctx.area && ctx.area.list.length) base.question += require('./placeParts').areaNote(ctx.area.list);
  const messages = [{ role: 'user', content: fillVars(template, { ...base, ...vars }) }];
  let conversation = messages;
  let problem = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    if (ctx.ai.used >= ctx.ai.budget) throw new AiLimitError(`not run: the AI calls for this question are used up (${ctx.ai.used} of ${ctx.ai.budget} for the jobs, 1 kept for the answer)`);
    ctx.ai.used += 1;
    ctx.job.ai_calls += 1;
    // (the second try is a little less fixed, so a reply that went round in
    // circles the first time does not do it again word for word)
    const reply = await callAi(conversation, { temperature: attempt === 0 ? 0 : 0.3, max_tokens: maxTokens, timeout: AI_CALL_TIMEOUT_MS, maxRetries: 2 });
    const r0 = String(reply || '');
    ctx.job.replies.push({ letters: r0.length, end: r0.slice(-160) });
    if (showAiInput(job)) saveAiInput(job, conversation, r0);
    // 25 Nov (third real report): "Compare Lancôme and Estée Lauder" came
    // back empty: a reply cut off at its end was "repaired" by closing the
    // brackets, which turned the half-written last row into a row with no
    // cells. Now: a clean reply is used as it is; a reply that is not clean
    // is read item by item (whole items only); only when no whole item is
    // there is the repair tried.
    let parsed = strictReply(reply);
    const clean = parsed !== undefined;
    if (!clean && check.keys) {
      const saved = {};
      for (const k of check.keys) saved[k] = salvageList(reply, k);
      if (saved[check.keys[0]].length) {
        parsed = saved;
        ctx.job.ai_problems.push(`not one clean JSON object (${r0.length} letters): read item by item, ${check.keys.map((k) => `${saved[k].length} ${k}`).join(', ')} kept`);
      }
    }
    // 25 Nov (Step 10 report): "Compare Lancôme and Estée Lauder" went round
    // in circles ("and 4 new products, and 2 new products, …", 6666 letters)
    // until it was cut off; the repair kept nothing. A reply with no whole
    // item is now asked again first; the repair is only tried on the last try.
    let noWholeItem = false;
    if (parsed === undefined) {
      if (attempt === 0 && check.keys) {
        noWholeItem = true;
      } else {
        parsed = readReply(reply);
        if (parsed !== undefined && parsed !== null && typeof parsed === 'object') ctx.job.ai_problems.push(`not one clean JSON object (${r0.length} letters): repaired`);
      }
    }
    problem = noWholeItem ? 'it is not one JSON object and has no whole item'
      : parsed === undefined || parsed === null || typeof parsed !== 'object' ? 'it is not one JSON object' : check(parsed);
    if (!problem) return parsed;
    // the start and the end of the reply (a cut-off reply shows at its end)
    const r = String(reply || '');
    ctx.job.ai_problems.push(`${problem} (${r.length} letters): ${cut(r.slice(0, 200), 200)}${r.length > 400 ? ` … ${r.slice(-200)}` : ''}`);
    conversation = [...messages, { role: 'assistant', content: String(reply).slice(0, 4000) },
      { role: 'user', content: `That reply cannot be used because ${problem}. Reply again with ONLY the JSON object.` }];
  }
  throw failNoRetry(`the AI reply could not be used twice (${problem})`);
}
// the reply must hold this list; keys = the lists read item by item when
// the reply is not one clean object
const needsList = (key, ...more) => Object.assign((p) => (Array.isArray(p[key]) ? null : `it has no "${key}" list`), { keys: [key, ...more] });

// the item numbers of a point, under the names the AI uses for them
// (25 Nov real run: 5 facts of "How did Shiseido do in Q3 2026?" removed as
// "no source")
const rawSources = (x) => (x ? (x.sources ?? x.source ?? x.items ?? x.ids ?? x.refs ?? x.evidence ?? x.citations ?? null) : null);
// a removed point, kept as an example for the report (at most 3 per job)
const example = (ctx, why, raw) => { if (ctx.job && ctx.job.removed_examples.length < 3) ctx.job.removed_examples.push(`${why}: ${cut(JSON.stringify(raw), 200)}`); };

// 31 Dec (Sneha, "compare them" after JSW Dulux and Nerolac: "Kansai Nerolac
// completed the Nerofix amalgamation ... [1][2][14][22][23]", where [1], [14] and
// [22] are JSW news): a comparison row goes to the next job as ONE finding with
// the news of every side, so a point about one side also got the other side's
// news. The finding now knows whose news is whose (parts); a point keeps only the
// news of the side(s) it is about. What the AI reads is not changed.
// The names a text may use for each side: the whole name, the name without
// Inc / Ltd, its first words, and a word only that side has that is not ordinary
// English ("Nerolac" for Kansai Nerolac Paints).
function sideNamesOf(labels) {
  const wordsOf = (l) => companyCore(l).split(' ').filter(Boolean);
  return new Map(labels.map((l) => {
    const w = wordsOf(l);
    const only = w.filter((x) => x.length >= 3 && !isCommonWord(x) && !labels.some((o) => o !== l && wordsOf(o).includes(x)));
    const firstWords = w.slice(0, -1).map((_, k) => w.slice(0, k + 1).join(' ')).filter((x) => x.includes(' ') && !labels.some((o) => o !== l && ` ${wordsOf(o).join(' ')} `.includes(` ${x} `)));
    return [l, [...new Set([plain(l), companyCore(l), ...firstWords, ...only])].filter((x) => x.length >= 2)];
  }));
}
const amountsIn = (t) => (String(t || '').match(/(?<![A-Za-z\d.,])\d[\d,]*(?:\.\d+)?%?/g) || []).filter((x) => /[%.,]/.test(x) || Number(x) >= 10).map((x) => x.replace(/%$/, '').replace(/,/g, ''));
/**
 * The parts (sides) of a comparison row a text is about.
 * One side named: that side. Both or none named: the sides whose text shares a
 * word or a number with it, when at least one side clearly does; else all.
 */
function partsAbout(text, parts) {
  const all = (parts || []).filter((p) => (p.sources || []).length);
  if (all.length < 2) return all;
  const names = sideNamesOf(all.map((p) => p.label));
  const placeOf = (label) => { const p = standardPlace(label); return p && (PLACES[p] || REGION_MEMBERS[p]) ? p : null; };
  const isNamed = (p) => names.get(p.label).some((x) => hasWords(text, x)) || Boolean(placeOf(p.label) && textNamesPlace(text, placeOf(p.label)));
  const named = all.filter(isNamed);
  if (named.length) return named.length < all.length ? named : all;
  if (!all.every((p) => p.text)) return all;
  const sideWords = new Set(all.flatMap((p) => plainWords(p.label)));
  const words = new Set(plainWords(text).filter((w) => !sideWords.has(w)));
  const nums = new Set(amountsIn(text));
  const shared = all.map((p) => new Set(plainWords(p.text).filter((w) => words.has(w))).size + amountsIn(p.text).filter((x) => nums.has(x)).length);
  return Math.max(...shared) >= 3 ? all.filter((_, k) => shared[k] > 0) : all;
}
// item codes the AI named -> real signal ids (side letter checked)
// about (the point's text): "other" = the ids that only a side the point is not
// about gave
function sourcesFrom(raw, n, reasons, letter = null, about = null) {
  const codes = (Array.isArray(raw) ? raw : [raw]).flatMap((x) => String(x || '').toUpperCase().match(/[A-Z]\d+/g) || []);
  const ids = new Set();
  const mine = new Set();
  let kind = 'fact';
  for (const code of new Set(codes)) {
    if (letter && code[0] !== letter && code[0] !== 'F') { count(reasons, 'used another side\'s news'); continue; }
    const hit = n.map.get(code);
    if (!hit) { count(reasons, 'named an item it was not given'); continue; }
    const about1 = about && hit.parts ? new Set(partsAbout(about, hit.parts).flatMap((p) => p.sources)) : null;
    const ofASide = about1 && new Set(hit.parts.flatMap((p) => p.sources || []));
    hit.sources.forEach((s) => { ids.add(s); if (!about1 || about1.has(s) || !ofASide.has(s)) mine.add(s); });
    kind = weaker(kind, hit.kind);
  }
  return { ids: [...ids], kind, other: [...ids].filter((s) => !mine.has(s)) };
}
// the news of the other side taken off a point (never all of them, and never one
// that alone holds a number the point writes)
function withoutOtherSide(ids, other, texts, ctx, reasons) {
  const drop = new Set(other || []);
  let kept = ids.filter((id) => !drop.has(id));
  if (!drop.size || !kept.length || kept.length === ids.length) return ids;
  if (!numbersOk(texts, kept, ctx)) kept = ids.filter((id) => !drop.has(id) || texts.join(' ').match(/\d+(?:[.,]\d+)*%?/g).some((x) => !numbersOk([x], kept, ctx) && numbersOk([x], [id], ctx)));
  if (kept.length < ids.length) count(reasons, 'news of the other side of the comparison taken off a point', ids.length - kept.length);
  return kept;
}

// A number in a point must be in its sources (or the question). Counts
// below 10 are allowed ("3 brands"); a % or a decimal never is.
function numbersOk(texts, sourceIds, ctx) {
  const nums = texts.join(' ').match(/\d+(?:[.,]\d+)*%?/g) || [];
  const check = nums.filter((x) => /[%.,]/.test(x) || Number(x) >= 10).map((x) => x.replace(/%$/, '').replace(/,/g, ''));
  if (!check.length) return true;
  const hay = [baseVars(ctx).question, ...sourceIds.map((id) => { const it = ctx.sources.get(id); return it ? `${it.title} ${it.text} ${it.date}` : ''; })].join(' ').replace(/(\d),(\d)/g, '$1$2');
  return check.every((x) => new RegExp(`(?<![\\d.])${x.replace(/\./g, '\\.')}(?![\\d])`).test(hay));
}

// facts about the same thing with different numbers (the evidence check)
function factConflicts(findings) {
  const conflicts = [];
  const byAbout = new Map();
  for (const f of findings || []) {
    if (!f.about) continue;
    const nums = (f.text.match(/\d+(?:[.,]\d+)*/g) || []).join(',');
    if (!nums) continue;
    if (!byAbout.has(f.about)) byAbout.set(f.about, []);
    byAbout.get(f.about).push({ nums, f });
  }
  // a conflict = two facts saying the SAME thing (the same words apart
  // from the numbers) with different numbers, from different sources.
  // 25 Nov: "Lancôme launched 4 new products: …" and "Lancôme launched 2
  // new products: …" are two launches, not a conflict.
  const words = (t) => new Set(plain(String(t).replace(/\d+(?:[.,]\d+)*/g, ' ')).split(' ').filter((w) => w.length >= 2));
  const yearsOf = (t) => [...new Set(String(t).match(/\b(?:19|20)\d\d\b/g) || [])].sort().join();
  const sameYears = (a, b) => yearsOf(a) === yearsOf(b);
  const alike = (a, b) => { const A = words(a); const B = words(b); const both = [...A].filter((w) => B.has(w)).length; return both / Math.max(1, new Set([...A, ...B]).size) >= 0.6; };
  for (const [about, list] of byAbout) {
    for (let a = 0; a < list.length; a++) {
      for (let b = a + 1; b < list.length; b++) {
        const x = list[a];
        const y = list[b];
        // 3 Dec (seccheck #2): "net income in June 2024 was 409 million" and
        // "in June 2023 was 1,010 million" are two years, not a conflict
        if (x.nums !== y.nums && alike(x.f.text, y.f.text) && x.f.sources.join() !== y.f.sources.join() && sameYears(x.f.text, y.f.text)) {
          conflicts.push({ about, facts: [x, y].map((z) => ({ text: z.f.text, sources: z.f.sources })) });
        }
      }
    }
  }

  return conflicts;
}

// One point of a reply -> a clean point, or null (reason counted).
// ── The words of a text (also used by Step 10) ───────────────────────────
// (small fixed set of grammar words, not a topic list)
const GRAMMAR_WORDS = new Set(['with', 'that', 'this', 'from', 'have', 'been', 'also', 'into', 'their', 'they', 'these', 'those', 'which',
  'while', 'will', 'would', 'could', 'should', 'there', 'about', 'more', 'most', 'some', 'such', 'than', 'then', 'them', 'were', 'what',
  'when', 'where', 'other', 'over', 'very', 'based', 'news', 'limited', 'suggests', 'suggest', 'including', 'both', 'each', 'many', 'being']);
// one form for a word and its endings ("launched" / "launches" -> "launch",
// "acquired" / "acquires" -> "acquir", "companies" -> "company")
const stemEnd = (w) => {
  if (w.length > 5 && /ies$/.test(w)) return w.replace(/ies$/, 'y');
  if (w.length > 5 && /(?:ss|x|z|ch|sh)es$/.test(w)) return w.replace(/es$/, '');
  if (w.length > 5 && /ing$/.test(w)) return w.replace(/ing$/, '');
  if (w.length > 5 && /ed$/.test(w)) return w.replace(/ed$/, '');
  if (w.length > 5 && /[^aeiou]es$/.test(w) && !/[^aeiou]ses$/.test(w)) return w.replace(/s$/, '');
  if (/[^s]s$/.test(w)) return w.replace(/s$/, '');
  return w;
};
const stem = (w) => { const x = stemEnd(w); return x.length > 4 ? x.replace(/e$/, '') : x; };
const plainWords = (t) => String(t || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
  .replace(/[^a-z0-9 ]+/g, ' ').split(' ').filter((w) => w.length >= 4 && !GRAMMAR_WORDS.has(w)).map(stem);

// 26 Nov (DI tab, "Halal cosmetics opportunities in Indonesia and Malaysia"):
// two ideas cited ALL 25 news items they were given (mercury raids, Korea
// news …): the AI named every item, or the idea took every source of the
// earlier point it was built on, and the evidence looked strong. A point
// with more than POINT_SOURCES_CHECK_FROM sources keeps only the sources
// whose TITLE shares at least 2 words with it; none -> the point goes.
function sourcesAboutPoint(ids, texts, ctx, reasons) {
  if (ids.length <= POINT_SOURCES_CHECK_FROM) return ids;
  const pw = new Set(texts.flatMap((t) => plainWords(t)));
  const kept = ids.filter((id) => {
    const it = ctx.sources.get(id);
    return it && [...new Set(plainWords(it.title))].filter((w) => pw.has(w)).length >= 2;
  });
  if (kept.length < ids.length) count(reasons, 'a source not about the point (the point cited many news items)', ids.length - kept.length);
  return kept;
}

// 27 Nov (Sneha, "Should Lumière enter the Indonesian market?", fix 1): the
// AI wrote the codes of the items it was given into its text ("Based on F1,
// F9 and S4: mandatory halal certification ..."), and the user read them.
// A code is taken out of what the user reads only when it is one of the
// codes the job was given: with the words pointing to it ("based on",
// "from", "see", "per", "according to") or in round brackets; alone only
// the item, finding and point codes (S, F, P), never a side letter alone
// (a vitamin "D3", dyes "K10" stay).
const CODE_RX = '[A-Z]\\d{1,3}';
const CODE_LIST = `${CODE_RX}(?:\\s*(?:,|and|&|/)\\s*${CODE_RX})*`;
function withoutCodes(text, codes) {
  const t = String(text == null ? '' : text);
  if (!t || !codes || !codes.size) return t;
  const known = (m, letters = null) => {
    const cs = String(m).match(/[A-Z]\d{1,3}/g) || [];
    return cs.length > 0 && cs.every((c) => codes.has(c) && (!letters || letters.includes(c[0])));
  };
  let out = t.replace(new RegExp(`\\(\\s*(?:(?:based on|from|see|per|according to)\\s*)?:?\\s*(${CODE_LIST})\\s*\\)`, 'gi'), (m, l) => (known(l) ? '' : m));
  out = out.replace(new RegExp(`\\b(?:based on|from|see|per|according to)\\s+(?:(?:items?|findings?|points?)\\s+)?(${CODE_LIST})\\s*[:,;.-]?\\s*`, 'gi'), (m, l) => (known(l) ? '' : m));
  out = out.replace(new RegExp(`(^|[\\s,;])(${CODE_LIST})(?=[\\s,;:.]|$)`, 'g'), (m, pre, l) => (known(l, 'SFP') ? pre : m));
  if (out === t) return t;
  return out.replace(/\s+([,.;:])/g, '$1').replace(/\s{2,}/g, ' ').replace(/^[\s,;:.\-—]+/, '').trim()
    .replace(/[,;:]$/, '.').replace(/^\p{Ll}/u, (c) => c.toUpperCase());
}
const codesOf = (n) => new Set(n && n.map ? n.map.keys() : []);
function makePoint(raw, n, ctx, reasons, { text, kind, extra = {}, letter = null }) {
  const codes = codesOf(n);
  const t = withoutCodes(cut(text, 400), codes);
  for (const k of Object.keys(extra)) if (typeof extra[k] === 'string') extra = { ...extra, [k]: withoutCodes(extra[k], codes) };
  if (!t) { count(reasons, 'empty point'); example(ctx, 'empty point', raw); return null; }
  // a point must say something: at least 2 words ("4" or "5" alone, 25 Nov)
  if ((t.match(/\p{L}{2,}/gu) || []).length < 2) { count(reasons, 'too short to mean anything'); example(ctx, 'too short', raw); return null; }
  const s = sourcesFrom(rawSources(raw), n, reasons, letter, t);
  if (!s.ids.length) { count(reasons, 'no source'); example(ctx, 'no source', raw); return null; }
  s.ids = sourcesAboutPoint(s.ids, [t, ...Object.values(extra).filter((v) => typeof v === 'string')], ctx, reasons);
  if (!s.ids.length) { count(reasons, 'cited many news items, none really about it'); example(ctx, 'many sources, none about it', raw); return null; }
  if (!numbersOk([t, ...Object.values(extra).filter((v) => typeof v === 'string')], s.ids, ctx)) { count(reasons, 'a number that is not in its sources'); example(ctx, 'number not in sources', raw); return null; }
  s.ids = withoutOtherSide(s.ids, s.other, [t, ...Object.values(extra).filter((v) => typeof v === 'string')], ctx, reasons);
  return { text: t, kind: weaker(kind, s.kind), sources: s.ids, ...extra };
}

// The same point twice (25 Nov: "Net sales of ¥741.1 billion" and "Net
// sales of ¥741.1 billion and core operating profit of $426.7 million", both
// from the same article): a point whose words sit inside another point's
// words, with its sources inside the other's sources, is kept once (the
// longer one).
function withoutRepeats(points, reasons) {
  const kept = [];
  const inside = (a, b) => a.every((x) => b.includes(x));
  for (const f of points) {
    const t = plain(f.text);
    // (25 Nov, playground: "The new regulations, GSO 1943, include …" and
    // "The regulations, GSO 1943, include …" — all the words of one inside
    // the other, same source — were both kept; only a run of the same words
    // was checked)
    const tw = t.split(' ').filter(Boolean);
    const k = kept.findIndex((x) => {
      const u = plain(x.text);
      const uw = u.split(' ').filter(Boolean);
      const same = u.includes(t) || t.includes(u) || inside(tw, uw) || inside(uw, tw);
      return same && (inside(f.sources, x.sources) || inside(x.sources, f.sources));
    });
    if (k < 0) { kept.push(f); continue; }
    count(reasons, 'the same point twice');
    if (plain(f.text).length > plain(kept[k].text).length) kept[k] = { ...f, sources: [...new Set([...f.sources, ...kept[k].sources])] };
  }
  return kept;
}

// 26 Nov (dbcheck #26 "What are cosmetotextiles?", #32 "LG AI hair loss
// discovery"): facts from news about something else got into the answer
// (a funding round, Clarins serum). When the question names a company or a
// rare word (not in the English word list), a fact or summary point whose
// news does not name any of them is removed — only when at least one point
// does (else nothing changes: safe). Not for summaries under headings (a
// SWOT's threats are market news). The client's own company is not used.
function namedInQuestion(ctx) {
  const u = ctx.understood || {};
  const own = plain((u.client && u.client.company_name) || '');
  const companies = (u.companies || []).map((c) => (c.matched && c.matched.name) || c.name).filter((x) => x && plain(x) !== own);
  const words = rareWordsOf(baseVars(ctx).question, { companies }, u).filter((w) => !w.includes(' '));
  return { companies, words };
}
// 26 Nov (question bank, "Should we be concerned about Estée Lauder's
// increased presence in India?" -> India crackdown risks first; Rhamsydil ->
// trends about the whole industry): also for trends, gaps, ideas and risks
// (withText: a point whose own words name it counts too).
function onlyAboutAsked(findings, ctx, reasons, withText = false) {
  const { companies, words } = namedInQuestion(ctx);
  if (!findings.length || (!companies.length && !words.length)) return findings;
  const rx = words.length ? new RegExp(squeezedRegex(words), 'i') : null;
  const names = (text) => companies.some((c) => hasWords(text, companyCore(c)) || namesWordRun(text, c)) || Boolean(rx && rx.test(text));
  const about = (f) => (withText && names([f.text, f.name, f.why, f.why_it_matters].filter(Boolean).join(' '))) || f.sources.some((id) => {
    const it = ctx.sources.get(id);
    return it && (companies.some((c) => namesCompany(it, c)) || (rx && rx.test(`${it.title} ${it.text}`)));
  });
  const kept = findings.filter(about);
  if (!kept.length || kept.length === findings.length) return findings;
  count(reasons, `not about what the question names (${[...companies, ...words].join(', ')})`, findings.length - kept.length);
  return kept;
}

function finishAi(base, reasons, notes, g) {
  if (Array.isArray(base.findings)) base = { ...base, findings: withoutRepeats(base.findings, reasons) };
  const c = Object.values(reasons).reduce((a, b) => a + b, 0);
  // 25 Nov (final real run): the AI wrote points but every one was removed;
  // the limit said "found nothing: 15 more news items …", which hid why.
  if (Array.isArray(base.findings) && !base.findings.length && c > 0) notes.unshift(NOTHING_PASSED);
  if (g && g.left_out) notes.push(`${g.left_out} more news items than the ${g.news_max || RUN_LIMITS.max_items_to_ai} one AI job may read (the best of each search were given)`);
  if (g && g.findings_left_out) notes.push(`${g.findings_left_out} earlier findings left out (at most ${AI_MAX_FINDINGS_IN})`);
  return { ...base, removed: { count: c, reasons }, note: [...new Set(notes)].join('; ') };
}
const nothingToWorkOn = (g) => !g.items.length && !g.findings.length;
const NO_EVIDENCE = 'no evidence to work on (the searches before it found nothing), so no AI call';
const NOTHING_PASSED = 'nothing the AI wrote passed the checks';

// ── DI – 5. extract_facts ────────────────────────────────────────────────
// 26 Nov (DB check): the AI often writes a fact as a bare value or name —
// "$210 million", "Skims Beauty", "nearly ₹10 lakh" — or as a label that
// is not news at all ("Market Dynamics", "not specified"). A bare value was
// removed (25 Nov), so "How much was the Estée Lauder settlement?" lost its
// answer. Now a short fact (2 or 3 words or numbers) is replaced by the NEWS'S OWN
// sentence that holds all its words and numbers (never the AI's words, so
// the 25 Nov "€5.7 million in refills" can not come back: the sentence says
// "water infrastructure"). No such sentence in its sources -> removed.
const SHORT_FACT_WORDS = 4;   // fewer than this (and at least 2) = a short fact
// small joining words a name or a title may hold ("Packaging and Packaging
// Waste Regulation", "Bank of America") — a small fixed grammar set
const LABEL_GLUE = new Set(['and', 'of', 'the', 'for', 'in', 'on', 'at', 'to', 'a', 'an', 'by', 'with', 'de', 'la', 'le', 'du', 'des', 'et']);
const factTokens = (t) => plain(t).split(' ').filter((w) => w && (/\d/.test(w) || (w.length >= 3 && !GRAMMAR_WORDS.has(w) && !['the', 'and', 'for', 'not'].includes(w)))).map(stem);
function newsSentence(text, sourceIds, ctx) {
  const need = [...new Set(factTokens(text))];
  if (!need.length) return null;
  for (const id of sourceIds) {
    const it = ctx.sources.get(id);
    if (!it) continue;
    const sentences = `${it.title}. ${it.text}`.replace(/…$/, '').split(/(?<=[.!?])\s+(?=[A-Z0-9"'])/);
    for (const sn of sentences) {
      const have = new Set(factTokens(sn));
      if (need.every((w) => have.has(w))) return sn.trim().replace(/\.$/, '');
    }
  }
  return null;
}

// The words that only name a source: its title, badge, dates, and words
// that talk about a source ("source", "report", "filed", "title", "date")
const SOURCE_TALK = new Set(['source', 'sources', 'report', 'reports', 'filed', 'filing', 'title', 'date', 'dated', 'shown', 'document', 'sec', 'the', 'is', 'was', 'in', 'of', 'on', 'and', 'a', 'an', 'its', 'for', 'by', 'as']);
// (every word, short ones too: plainWords drops and stems them)
const allWords = (t) => String(t || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
function onlyAboutItsSource(text, raw, n, ctx) {
  const words = allWords(text);
  if (!words.length || !words.some((w) => ['source', 'report', 'filed', 'title', 'date'].includes(w))) return false;
  const ids = sourcesFrom(raw, n, {}, null).ids;
  if (!ids.length) return false;
  const known = new Set(SOURCE_TALK);
  for (const id of ids) {
    const it = ctx.sources.get(id) || {};
    const meta = [it.title, it.date, it.module, it.sec && it.sec.filing_date, it.sec && it.sec.company, it.document && it.document.name].filter(Boolean).join(' ');
    allWords(meta).forEach((w) => known.add(w));
  }
  return words.every((w) => known.has(w));
}
// amounts with a unit, in units of one ("2,235 million" -> 2235000000, with
// how close a rounded copy may be); bare numbers and years are not amounts
function amountsOf(text) {
  const out = [];
  const re = /(-?\d[\d,]*(?:\.(\d+))?)\s*(billion|million|thousand|bn|mn)\b/gi;
  let m;
  while ((m = re.exec(String(text || '')))) {
    const unit = { billion: 1e9, bn: 1e9, million: 1e6, mn: 1e6, thousand: 1e3 }[m[3].toLowerCase()];
    out.push({ value: Number(m[1].replace(/,/g, '')) * unit, slack: 0.5 * 10 ** -(m[2] || '').length * unit, raw: m[0] });
  }
  return out;
}
function sameAmountsAs(a, b) {
  if (!a || !b || !(a.sources || []).some((s) => (b.sources || []).includes(s))) return false;
  const mine = amountsOf(a.text);
  const theirs = amountsOf(b.text);
  if (!mine.length || !theirs.length) return false;
  // a's own other numbers (a percent, a count) are news: then it is kept
  let rest = String(a.text || '');
  mine.forEach((x) => { rest = rest.replace(x.raw, ' '); });
  if ((rest.match(/\d[\d,.]*/g) || []).some((d) => !/^(19|20)\d\d$/.test(d))) return false;
  // a must be the ROUNDED copy (fewer digits), so the full one is kept
  return mine.every((x) => theirs.some((y) => Math.abs(x.value - y.value) <= x.slack && y.slack < x.slack));
}
function dropRoundedTwins(findings, reasons) {
  for (let k = findings.length - 1; k >= 0; k--) {
    const twin = findings.find((o, j) => j !== k && sameAmountsAs(findings[k], o));
    if (twin) { count(reasons, 'the same number as another fact'); findings.splice(k, 1); }
  }
  return findings;
}
// The fact made by code from the table row with the number asked ("Asian Paints, number of
// dealers/distributors to whom sales are made: 72,873 in FY 2025-26 and 75,793 in
// FY 2024-25"), when the AI wrote none with that number. Same checks as any other point.
function numberRowFact(items, findings, n, ctx) {
  const pages = items.map((it, k) => ({ it, code: `S${k + 1}` })).filter((x) => (x.it.number_rows || []).length);
  if (!pages.length) return null;
  const digits = (t) => String(t).replace(/(\d),(?=\d)/g, '$1');
  if (pages.some((x) => x.it.number_rows.some((r) => findings.some((f) => digits(f.text).includes(digits(r.values[0])))))) return null;
  const { it, code } = pages[0];
  const row = it.number_rows[0];
  const label = row.label.replace(/^\p{Lu}(?=\p{Ll})/u, (c) => c.toLowerCase());
  const values = row.years.length ? row.values.map((v, k) => `${v} in ${row.years[k]}`) : row.values;
  const list = values.length > 1 ? `${values.slice(0, -1).join(', ')} and ${values[values.length - 1]}` : values[0];
  const who = (it.companies || []).length === 1 ? `${it.companies[0]}, ${label}` : row.label;
  return makePoint({ sources: [code] }, n, ctx, {}, { text: `${who}: ${list}${row.years.length || values.length < 2 ? '' : ' (the page does not say which year each is for)'}`, kind: 'fact', extra: { about: null } });
}
async function extractFacts(inputs, ctx) {
  const reasons = {};
  const notes = [];
  const g = gather(inputs.evidence, ctx);
  if (nothingToWorkOn(g)) return finishAi({ findings: [] }, reasons, [NO_EVIDENCE], g);
  const asked = [].concat(inputs.what_to_find || []);
  const n = numbered(g.items, g.findings);
  const p = await askAi('extract_facts', { what_to_find: asked.join(', '), evidence: n.text }, ctx, needsList('facts'), 1200);
  const findings = p.facts.slice(0, 10).map((f) => {
    const about = asked.find((a) => plain(a) === plain(f && f.about)) || null;
    // (25 Nov: a bare value "€100 million" is NOT joined with the AI's
    // "about". Tried in v28 and taken back: "Amount of money invested in
    // refills: €5.7 million" was made from a water-plant article — the number
    // was real, but the AI's "about" made a claim the news does not make.)
    let text = f && f.text;
    // (26 Nov, question bank: "144.5" is one number, it was counted as two,
    // so "Rs 144.5 crore" passed as a 4-word fact)
    const words = String(text || '').match(/\p{L}{2,}|\d+(?:[.,]\d+)*/gu) || [];
    const wordCount = words.length;
    // 26 Nov (question bank): a LABEL is not a fact either — only names and
    // numbers ("LG Household & Health Care", "The European Union's Packaging
    // and Packaging Waste Regulation"); nor a PIECE cut from a sentence
    // ("65, replacing the dates …"). Both are replaced by the news sentence
    // holding them, or removed. A fact starting with a small letter ("adds
    // migration limits …") is replaced when the news has that sentence,
    // else kept as written.
    const label = wordCount >= 2 && words.every((w) => /^\d/.test(w) || /^\p{Lu}/u.test(w) || LABEL_GLUE.has(w.toLowerCase()));
    const piece = /^\s*\d[\d.,]*\s*[,;)]/.test(String(text || ''));
    const small = /^\s*\p{Ll}/u.test(String(text || ''));
    const must = wordCount >= 2 && (wordCount < SHORT_FACT_WORDS || label || piece);
    // (one word or none: removed as "too short" by makePoint, as before;
    // no real source: makePoint says why, as before)
    const ids = must || small ? sourcesFrom(rawSources(f), n, {}, null).ids : [];
    if (ids.length) {
      const sentence = newsSentence(text, ids, ctx);
      if (!sentence && must) {
        const why = wordCount < SHORT_FACT_WORDS ? 'a short fact the news does not say in a sentence' : label ? 'a label (names only) the news does not say in a sentence' : 'a piece of a sentence the news does not say whole';
        count(reasons, why); example(ctx, why, f); return null;
      }
      if (sentence) {
        count(reasons, must ? 'a short fact, label or piece written as the news sentence holding it' : 'a fact starting in the middle written as the news sentence holding it');
        text = sentence;
      }
    }
    // 4 Dec (Sneha, "what does the NIQ state of beauty report say"): a fact
    // written as a document item's whole title ("NIQ-State-of-Beauty-2026 ·
    // Skin & Scent Drive Industry Growth › Momentum shifts to skin care … ·
    // page 14") keeps only the finding: its last heading
    const docTitle = String(text || '').match(/›\s*([^›]+?)\s*·\s*page\s+\d+\s*\.?\s*$/i);
    if (docTitle) { text = docTitle[1]; count(reasons, 'a fact written as a document title, kept as its heading'); }
    // 4 Dec (Sneha, "johnson & johnson revenue in 2023": "Source: SEC 10-K,
    // Johnson & Johnson, 10-K fiscal year ended December 2023", "SEC 10-K
    // filed 2024-02-16"; NIQ: "The report date shown in the title is 2026"):
    // a "fact" that only says what its source is, is no fact
    if (onlyAboutItsSource(text, rawSources(f), n, ctx)) { count(reasons, 'only says what its source is'); example(ctx, 'only says what its source is', f); return null; }
    return makePoint(f, n, ctx, reasons, { text, kind: 'fact', extra: { about } });
  }).filter(Boolean);
  // 31 Dec: the number asked is in a table row of a page, and no fact of the AI has it
  const row = numberRowFact(g.items, findings, n, ctx);
  if (row) { findings.unshift(row); notes.push('the number asked was taken from a table row of the document by code'); }
  // 4 Dec (Sneha, "how has boeing's net income changed": every year twice,
  // "was 2,235 million USD" and "was also stated as 2.2 billion USD"): a fact
  // whose only numbers are amounts another fact of the same source already
  // gives (rounded) is the same fact
  dropRoundedTwins(findings, reasons);
  return finishAi({ findings: onlyAboutAsked(findings, ctx, reasons) }, reasons, notes, g);
}

// ── DI – 6. summarise ────────────────────────────────────────────────────
// 31 Dec: the AI's mark of a summary point is "fact" (any letter case, a dot
// or spaces around it are fine; "fact or view" is not a mark)
const markedFact = (raw) => String((raw && raw.kind) || '').toLowerCase().replace(/[^a-z]/g, '') === 'fact';
async function summarise(inputs, ctx) {
  const reasons = {};
  const notes = [];
  const g = gather(inputs.input, ctx);
  const headings = [].concat(inputs.headings || []);
  if (nothingToWorkOn(g)) return finishAi({ findings: [], empty_headings: headings }, reasons, [NO_EVIDENCE], g);
  const n = numbered(g.items, g.findings);
  // 3 Dec: room for up to 4 points under each fixed heading (a SWOT / PESTLE /
  // Five Forces reply was cut off after 1 or 2 headings at 1200)
  const maxTokens = headings.length ? Math.max(AI_SUMMARISE_TOKENS, headings.length * AI_SUMMARISE_TOKENS_PER_HEADING) : AI_SUMMARISE_TOKENS;
  const p = await askAi('summarise', { focus: inputs.focus || 'the question', headings: headings.length ? headings.join(', ') : 'none', evidence: n.text }, ctx, needsList('points'), maxTokens);
  // "Strengths" for the heading "SWOT: Strengths" is the same heading
  const headingOf = (h) => {
    const x = plain(h);
    if (!x) return null;
    return headings.find((k) => plain(k) === x || plain(k).endsWith(` ${x}`) || x.endsWith(` ${plain(k)}`)) || undefined;
  };
  const perHeading = {};
  const findings = [];
  // 4 Dec (Sneha): "very less points": all the points were cut at 12 for the
  // whole answer (PESTLE = about 2 per heading). Now up to
  // SUMMARISE_POINTS_PER_HEADING under EACH heading; each point may carry a
  // line on why it matters ("why"), checked like the point (sources, numbers)
  const most = headings.length ? headings.length * SUMMARISE_POINTS_PER_HEADING : SUMMARISE_MAX_POINTS;
  for (const raw of p.points.slice(0, most)) {
    let heading = '';
    if (headings.length) {
      heading = headingOf(raw && raw.heading);
      if (!heading) { count(reasons, 'under a heading that was not asked'); continue; }
      if ((perHeading[heading] || 0) >= SUMMARISE_POINTS_PER_HEADING) { count(reasons, `more than ${SUMMARISE_POINTS_PER_HEADING} points under one heading`); continue; }
    }
    const why = cut(raw && (raw.why || raw.why_it_matters), 300);
    const extra = { ...(heading ? { heading } : {}), ...(why ? { why } : {}) };
    const pt = makePoint(raw, n, ctx, reasons, { text: raw && raw.text, kind: 'fact', extra });
    if (!pt) continue;
    // 31 Dec (Sneha, "Should Asian Paints expand in the UAE?": all 7 summary
    // points were "interpretation", also plain facts such as an investment in a
    // second plant, so a fact with one source counted as weak -> "Some
    // evidence"): a point takes the kind of the earlier findings it cites (a
    // trend, risk or gap = interpretation), also when it only repeats a fact
    // they carry. The AI marks each point "fact" (the items report it as it
    // is) or "view" (its own conclusion): a point it marks "fact" is a fact
    // again. Only interpretation -> fact: an idea stays an idea, a fact stays
    // a fact, and no mark (the older prompt) = exactly as before.
    if (pt.kind === 'interpretation' && markedFact(raw)) pt.kind = 'fact';
    if (heading) perHeading[heading] = (perHeading[heading] || 0) + 1;
    findings.push(pt);
  }
  const empty = headings.filter((h) => !perHeading[h]);
  // 3 Dec: a reply that was cut off (read item by item) says nothing about
  // the headings after the cut: they are "not covered", never "no news found"
  const cutOff = ctx.job.ai_problems.some((x) => /read item by item|repaired/.test(String(x)));
  if (empty.length) notes.push(cutOff ? `not covered (the AI reply was cut off): ${empty.join(', ')}` : `no news found for: ${empty.join(', ')}`);
  return finishAi({ findings: headings.length ? findings : onlyAboutAsked(findings, ctx, reasons), empty_headings: cutOff ? [] : empty,
    ...(cutOff && empty.length ? { cut_headings: empty } : {}) }, reasons, notes, g);
}

// ── DI – 7. compare ──────────────────────────────────────────────────────
async function compare(inputs, ctx) {
  const reasons = {};
  const notes = [];
  const letters = ['A', 'B', 'C', 'D'];
  const raw = [].concat(inputs.sides || []).slice(0, 4).map((sd) => {
    const r = resultOf(sd.ref, ctx);
    const all = r && Array.isArray(r.output.items) ? r.output.items : [];
    // how many news items the side's search found in the data: the ones it
    // kept and the ones over its limit (26 Nov: "Which competitor is the
    // busiest?" — the AI said Lancôme, 8 news items, while Estée Lauder had
    // 62; the AI cannot count, code does)
    // 28 Dec (Govind slide 18: "14 news items found for clothing" next to "no
    // clothing news found"): a side whose news were left out by the industry
    // check counts only the news it kept (the ones over the limit were never
    // checked)
    const overLimit = r && r.output && !r.output.industry_filtered && r.output.removed && r.output.removed.reasons
      ? Object.entries(r.output.removed.reasons).filter(([why]) => /^more than \d+ \(the best \d+ kept\)$/.test(why)).reduce((a, [, v]) => a + v, 0) : 0;
    return { label: sd.label, own: all, overLimit };
  });
  // 5 Dec (Sneha, "What did L'Oréal do with NVIDIA?": the L'Oréal column said
  // "no news found" for the partnership, because the partnership news came
  // from the NVIDIA side's search only): when every side is a company the
  // question names, a news item naming ALL the sides belongs to every side,
  // and comes first (it is the most on topic). Places, channels and other
  // sides are not touched.
  const askedCompanies = (ctx.understood && ctx.understood.companies) || [];
  const shareJoint = raw.length >= 2 && raw.every((x) => askedCompanies.some((c) => sameCompany(c, x.label)));
  const namesSide = (it, label) => (it.companies || []).some((c) => sameCompany(label, c))
    || namesWordRun(`${it.title || ''} ${it.text || ''}`, label) || hasWords(`${it.title || ''} ${it.text || ''}`, companyCore(label));
  let sharedCount = 0;
  const sideLists = raw.map((x) => {
    if (!shareJoint) return x.own;
    const joint = (it) => raw.every((y) => namesSide(it, y.label));
    const seen = new Set(x.own.map((it) => it.source_id));
    const fromOthers = [];
    for (const y of raw) {
      if (y === x) continue;
      for (const it of y.own) if (!seen.has(it.source_id) && joint(it)) { seen.add(it.source_id); fromOthers.push(it); }
    }
    sharedCount += fromOthers.length;
    return [...x.own.filter(joint), ...fromOthers, ...x.own.filter((it) => !joint(it))];
  });
  if (sharedCount) notes.push(`${sharedCount} news item(s) naming ${raw.map((x) => x.label).join(' and ')} together given to every side`);
  let sides = raw.map((x, k) => {
    const all = sideLists[k];
    const picked = pickWithDocs([all], Math.floor(RUN_LIMITS.max_items_to_ai / Math.max(2, raw.length)), Math.floor(CUSTOM_MAX_TO_AI / Math.max(2, raw.length)));
    return { label: x.label, letter: letters[k], items: picked.items, left_out: picked.left_out, found: x.own.length + x.overLimit, all, own: x.own };
  });
  // 4 Dec (Sneha, "estee lauder revenue vs net income": the row "news items
  // found: 104 / 102" was shown): the count says something only when the
  // sides found DIFFERENT news (companies, places); sides that found mostly
  // the same news (two numbers of one company) get no count row
  const idsOf = (sd) => new Set(sd.own.map((it) => it.source_id));
  const sameNews = sides.length >= 2 && sides.every((a, i) => sides.every((b, j) => {
    if (j <= i) return true;
    const A = idsOf(a);
    const B = idsOf(b);
    const small = Math.min(A.size, B.size);
    return small > 0 && [...A].filter((x) => B.has(x)).length / small >= COMPARE_SAME_NEWS_SHARE;
  }));
  const out = (rows, differences) => ({
    sides: sides.map((sd) => ({ label: sd.label, letter: sd.letter, items: sd.items.length, left_out: sd.left_out })),
    // made by code, never the AI: how many news items each side's search
    // found (with the side's best news as its sources); Step 10 shows it as
    // a row of the table and gives it to the short answer
    found: sameNews ? [] : sides.map((sd) => ({ label: sd.label, count: sd.found, sources: sd.own.slice(0, 3).map((it) => it.source_id) })),
    rows, differences, empty_sides: sides.filter((sd) => !sd.items.length).map((sd) => sd.label),
    ...(ownNotCompared ? { own_not_compared: ownNotCompared } : {}),
  });
  // 26 Nov (question bank, "What does Estée Lauder's Skin Longevity
  // Institute mean for Lumière?"): the side "Lumière" had no news (the data
  // is news about the market, not about the client), every cell said "no
  // news found" and the answer read it as a fact ("Lumière has no news
  // items, so it may be missing opportunities"). The client's own side with
  // no news is not compared (said in plain words); the other side's news
  // goes on as it is.
  const ownName = ctx.understood && ctx.understood.client && ctx.understood.client.company_name;
  // 27 Nov (Sneha, "What are our competitors doing on sustainability", fix
  // 3): the side "Lumière Beauty Group" was searched by its topic words and
  // filled with industry news (a CCIP meeting, EU green-claims rules); the
  // answer said "Lumière's industry meeting". A side that IS the client
  // keeps only news that names the client (its company field or its words);
  // the rest is left out (counted), so a side with none is not compared.
  if (ownName) {
    for (const sd of sides) {
      if (!sameCompany(ownName, sd.label) || !sd.items.length) continue;
      const namesUs = (it) => (it.companies || []).some((c) => sameCompany(ownName, c)) || namesWordRun(`${it.title} ${it.text || ''}`, ownName) || hasWords(`${it.title} ${it.text || ''}`, companyCore(ownName));
      const ours = sd.items.filter(namesUs);
      if (ours.length === sd.items.length) continue;
      count(reasons, `news on the ${ownName} side that does not name ${ownName}`, sd.items.length - ours.length);
      sd.items = ours;
      sd.all = sd.all.filter(namesUs);
      sd.own = sd.own.filter(namesUs);
      sd.found = sd.own.length;
    }
  }
  const ownEmpty = ownName ? sides.filter((sd) => !sd.items.length && sameCompany(ownName, sd.label)) : [];
  let ownNotCompared = null;
  if (ownEmpty.length && sides.some((sd) => sd.items.length)) {
    sides = sides.filter((sd) => !ownEmpty.includes(sd));
    ownNotCompared = ownName;
    notes.push(`no news about ${ownName} itself in the data, so it is not compared`);
    if (sides.length < 2) {
      // one side left: its main news (3 best, by title), made by code
      const cells = {};
      for (const sd of sides) { const top = sd.items.slice(0, 3); cells[sd.label] = { text: top.map((it) => cut(it.title, 120)).join('; '), sources: top.map((it) => it.source_id) }; }
      return finishAi({ ...out([{ point: COMPARE_BY_CODE_POINT, cells }], []) }, reasons, notes);
    }
  }
  const emptySides = sides.filter((sd) => !sd.items.length).map((sd) => sd.label);
  if (emptySides.length) notes.push(`no news found for: ${emptySides.join(', ')} (its cells stay empty)`);
  if (emptySides.length === sides.length) return finishAi(out([], []), reasons, [NO_EVIDENCE, ...notes]);
  const n = { map: new Map(), text: '' };
  const blocks = sides.map((sd) => {
    const part = numbered(sd.items, [], sd.letter);
    for (const [k, v] of part.map) n.map.set(k, v);
    return `SIDE ${sd.letter} = ${sd.label} (${sd.found} news items found in the data)\n${part.text || '(no news items for this side)'}`;
  });
  // The points to compare must not carry a side's name (25 Nov: "beauty
  // market trends in Saudi Arabia" and "... in UAE" became two rows, each
  // with one side empty, so nothing was compared). The side names (and
  // their other spellings: UAE, KSA) and the joining word left hanging are
  // taken out; points that become the same are one point.
  const sideNames = sides.flatMap((sd) => {
    const std = standardPlace(sd.label);
    return [sd.label, companyCore(sd.label), ...(std && PLACES[std] ? PLACES[std] : []), ...(std ? [std] : [])];
  }).map((x) => plain(x)).filter((x) => x.length >= 2).sort((a, b) => b.length - a.length);
  const JOIN = /^(?:in|for|of|by|at|on|from|between|and|vs|versus|the)\s+|\s+(?:in|for|of|by|at|on|from|between|and|vs|versus|the)$/;
  const dims = [];
  for (const d of [].concat(inputs.dimensions || [])) {
    let x = ` ${plain(d)} `;
    for (const nm of sideNames) x = x.split(` ${nm} `).join(' ');
    x = x.replace(/\s+/g, ' ').trim();
    for (let k = 0; k < 4; k++) x = x.replace(JOIN, '').trim();
    if (x && !dims.includes(x)) dims.push(x);
  }
  // 25 Nov (second Step 10 report): "Compare Lancôme and Estée Lauder"
  // went round in circles twice ("Absolue Longevity MD skincare range,
  // Absolue Longevity MD skincare range, …") and the comparison was lost.
  // When the AI's reply cannot be used twice, code shows the main news of
  // each side side by side (its 3 best news items, by title), said so in the
  // answer — never an empty comparison, never a made-up one.
  // The same side-by-side view when the AI's reply was read but nothing in
  // it passed the checks (25 Nov, final real run: "Compare Lancôme and
  // Estée Lauder" — the last try was repaired into one half row, that row
  // was removed, and the comparison was lost although both sides had news).
  const sideBySide = (why, differences) => {
    const cells = {};
    for (const sd of sides) {
      const top = sd.items.slice(0, 3);
      cells[sd.label] = top.length ? { text: top.map((it) => cut(it.title, 120)).join('; '), sources: top.map((it) => it.source_id) } : { text: '', sources: [] };
    }
    notes.push(`${why}; the main news of each side is shown side by side instead`);
    return finishAi({ ...out([{ point: COMPARE_BY_CODE_POINT, cells }], differences || []), made_by: 'code' }, reasons, notes);
  };
  let p;
  try {
    p = await askAi('compare', {
      sides: sides.map((sd) => `${sd.letter} = ${sd.label}`).join(', '),
      dimensions: dims.length ? dims.join(', ') : 'the up to 6 points that matter most for the question',
      evidence: blocks.join('\n\n'),
    }, ctx, needsList('rows', 'differences'), 2000);
  } catch (err) {
    if (err instanceof AiLimitError || !err.noRetry || /prompt .* is missing/.test(err.message)) throw err;
    return sideBySide(`the AI comparison could not be used (${cut(err.message, 120)})`);
  }
  const rows = [];
  for (const raw of p.rows.slice(0, 8)) {
    const point = cut(raw && raw.point, 120);
    if (!point) { count(reasons, 'empty point'); continue; }
    const cells = {};
    let any = false;
    for (const sd of sides) {
      const c = (raw.cells && (raw.cells[sd.letter] || raw.cells[sd.label])) || {};
      const text = withoutCodes(cut(c.text, 300), codesOf(n));
      if (!text) { cells[sd.label] = { text: '', sources: [] }; continue; }
      const s = sourcesFrom(rawSources(c), n, reasons, sd.letter);
      if (!s.ids.length) { count(reasons, 'a cell with no source of its own side (left empty)'); cells[sd.label] = { text: '', sources: [] }; continue; }
      if (!numbersOk([text], s.ids, ctx)) { count(reasons, 'a number that is not in its sources'); cells[sd.label] = { text: '', sources: [] }; continue; }
      cells[sd.label] = { text, sources: s.ids };
      any = true;
    }
    if (!any) { count(reasons, 'a row with no news for any side'); continue; }
    rows.push({ point, cells });
  }
  const differences = [].concat(p.differences || []).slice(0, 3)
    .map((d) => makePoint(d, n, ctx, reasons, { text: d && d.text, kind: 'interpretation' })).filter(Boolean);
  if (!rows.length) return sideBySide('no row of the AI comparison passed the checks', differences);
  return finishAi(out(joinSameRows(rows, sides.map((sd) => sd.label), reasons), differences), reasons, notes);
}

// 11 Dec (Govind, Asian Paints: "Revenue of Asian Paints vs Berger"): the
// AI wrote two rows, "Revenue" (Berger's cell: no news found) and "Berger
// revenue" (Berger's revenue on the right, Asian Paints news ABOUT Berger
// on the left), so Berger's revenue looked missing. A row is about a point;
// the side names in its label do not make another point. Rows whose labels
// are the same once the side names (the whole name, the name without
// Inc / Ltd, and its first word) and the joining words are taken out are
// one row: each side keeps its first filled cell, the label without a side
// name is shown. Labels that stay different are never joined.
function rowKey(point, nameParts) {
  let x = ` ${plain(point)} `;
  for (const nm of nameParts) x = x.split(` ${nm} `).join(' ');
  x = x.replace(/ (?:s|s's)? /g, ' ').replace(/\s+/g, ' ').trim();
  for (let k = 0; k < 4; k++) x = x.replace(/^(?:in|for|of|by|at|on|from|between|and|vs|versus|the|s)\s+|\s+(?:in|for|of|by|at|on|from|between|and|vs|versus|the|s)$/, '').trim();
  return x;
}
// 31 Dec (Sneha, "Compare Asian Paints and Berger Paints": a row "Company profile"
// AND a row "Berger Paints company profile" with Asian Paints "not covered"): a
// side name is also taken out in its shorter forms ("Berger Paints" for "Berger
// Paints India"), not only whole or as its first word
const sideNameParts = (l) => {
  const core = companyCore(l);
  const words = core.split(' ').filter(Boolean);
  const first = words[0];
  const shorter = words.slice(0, -1).map((_, k) => words.slice(0, k + 1).join(' ')).filter((x) => x.includes(' '));
  return [plain(l), core, ...shorter, ...(first && first.length >= 3 ? [first] : [])].filter((x) => x && x.length >= 2);
};
function joinSameRows(rows, sideLabels, reasons = {}) {
  const parts = [...new Set(sideLabels.flatMap(sideNameParts))].sort((a, b) => b.length - a.length);
  const namesSide = (point, l) => rowKey(point, sideNameParts(l).sort((a, b) => b.length - a.length)) !== rowKey(point, []);
  const out = [];
  const byKey = new Map();
  for (const row of rows) {
    const key = rowKey(row.point, parts);
    const named = key !== rowKey(row.point, []);
    const have = key ? byKey.get(key) : null;
    if (!have) {
      const kept = { point: row.point, cells: { ...row.cells }, named, key, joined: false };
      out.push(kept);
      if (key) byKey.set(key, kept);
      continue;
    }
    count(reasons, 'a row about the same point as another row (joined)');
    have.joined = true;
    for (const l of sideLabels) {
      const c = row.cells[l];
      if (c && c.text && !(have.cells[l] && have.cells[l].text)) { have.cells[l] = c; continue; }
      // both rows have text for the side the second row is NAMED after: both are
      // kept (nothing that side said is lost); other sides keep the first text
      const h = have.cells[l];
      if (c && c.text && h && h.text && namesSide(row.point, l) && !h.text.includes(c.text)) {
        have.cells[l] = { ...h, text: `${h.text.replace(/\s+$/, '')} ${c.text}`, sources: [...new Set([...(h.sources || []), ...(c.sources || [])])] };
      }
    }
    if (have.named && !named) { have.point = row.point; have.named = false; }
  }
  // two joined labels that both carry a side name ("Asian Paints market
  // share", "Berger's market share") are shown without it ("Market share")
  return out.map(({ named, key, joined, ...r }) => (joined && named ? { ...r, point: key.charAt(0).toUpperCase() + key.slice(1) } : r));
}

// ── DI – 8. cluster ──────────────────────────────────────────────────────
// The groups that already exist first: a Market Dynamics card, a Forward
// Outlook trend, one competitor. The AI only groups what is left, and only
// when at least CLUSTER_AI_MIN items are left.
async function cluster(inputs, ctx) {
  const reasons = {};
  const notes = [];
  const lists = [];
  for (const ref of [].concat(inputs.evidence || [])) { const r = resultOf(ref, ctx); if (r && Array.isArray(r.output.items)) lists.push(r.output.items); }
  const items = pickItems(lists, Infinity).items;
  if (!items.length) return finishAi({ groups: [], ungrouped: [] }, reasons, [NO_EVIDENCE]);
  const byKey = new Map();
  for (const it of items) {
    let key = null;
    let name = null;
    let from = null;
    if (it.group && it.group.id) { key = `${it.group.type}:${it.group.id}`; name = it.group.name || (it.group.type === 'card' ? 'Market Dynamics card' : 'Forward Outlook trend'); from = it.group.type; }
    else if (it.module === 'competitor' && it.companies && it.companies[0]) { key = `competitor:${plain(it.companies[0])}`; name = `${it.companies[0]} moves`; from = 'competitor'; }
    if (!key) continue;
    if (!byKey.has(key)) byKey.set(key, { name, from, sources: [] });
    byKey.get(key).sources.push(it.source_id);
  }
  const groups = [...byKey.values()].filter((gr) => gr.sources.length >= 2);
  const used = new Set(groups.flatMap((gr) => gr.sources));
  let left = items.filter((it) => !used.has(it.source_id));
  if (left.length >= CLUSTER_AI_MIN) {
    left = left.slice(0, RUN_LIMITS.max_items_to_ai);
    const n = numbered(left, []);
    const p = await askAi('cluster', { evidence: n.text }, ctx, needsList('groups'), 600);
    for (const raw of p.groups.slice(0, 8)) {
      const name = cut(raw && raw.name, 80);
      const s = sourcesFrom(rawSources(raw), n, reasons);
      const fresh = s.ids.filter((id) => !used.has(id));
      if (fresh.length < s.ids.length) count(reasons, 'an item put in two groups', s.ids.length - fresh.length);
      if (!name || fresh.length < 2) { count(reasons, 'a group with fewer than 2 items (or no name)'); continue; }
      fresh.forEach((id) => used.add(id));
      groups.push({ name, from: 'ai', sources: fresh });
    }
  } else if (left.length) {
    notes.push(`${left.length} items in no existing group (too few to ask the AI)`);
  }
  const ungrouped = items.filter((it) => !used.has(it.source_id)).map((it) => it.source_id);
  return finishAi({ groups, ungrouped }, reasons, notes);
}

// ── DI – 9. identify_patterns ────────────────────────────────────────────
// The AI names the patterns; code works out the dates, how many sources,
// and trend (2 or more sources on different dates) or one-off event.
async function identifyPatterns(inputs, ctx) {
  const reasons = {};
  const notes = [];
  const g = gather(inputs.evidence, ctx);
  if (nothingToWorkOn(g)) return finishAi({ patterns: [] }, reasons, [NO_EVIDENCE], g);
  const n = numbered(g.items, g.findings);
  const p = await askAi('identify_patterns', { topic: inputs.topic || 'the question', evidence: n.text }, ctx, needsList('patterns'), 1000);
  const patterns = [];
  for (const raw of p.patterns.slice(0, 8)) {
    const name = cut(raw && raw.name, 100);
    const pt = makePoint(raw, n, ctx, reasons, { text: raw && raw.description, kind: 'interpretation', extra: { name } });
    if (!pt || !name) { if (pt) count(reasons, 'empty point'); continue; }
    const dates = pt.sources.map((id) => (ctx.sources.get(id) || {}).date).filter(Boolean).sort();
    const days = new Set(dates);
    patterns.push({
      name, description: pt.text, sources: pt.sources, source_count: pt.sources.length,
      first_date: dates[0] || null, last_date: dates[dates.length - 1] || null,
      kind: pt.sources.length >= 2 && days.size >= 2 ? 'trend' : 'one_off',
    });
  }
  patterns.sort((a, b) => (a.kind === b.kind ? b.source_count - a.source_count : a.kind === 'trend' ? -1 : 1));
  return finishAi({ patterns: onlyAboutAsked(patterns.map((x) => ({ ...x, text: x.description })), ctx, reasons, true).map(({ text, ...x }) => x) }, reasons, notes, g);
}

// ── DI – 10 / 11 / 12. gaps, opportunities, risks ────────────────────────
async function identifyGaps(inputs, ctx) {
  const reasons = {};
  // 31 Dec (Sneha, "What gaps exist in the Indian paint market?": 16 of 19
  // sources were Find Opportunities leads, and the gaps were contract wins of
  // single companies): a lead (a possible customer winning an order) is not a
  // market gap, so the gaps job reads the other news and documents only. The
  // leads still go to the opportunities job (ideas to test), as before.
  const g = gather(inputs.inputs, ctx, { skipModules: ['opportunities'] });
  if (nothingToWorkOn(g)) return finishAi({ findings: [] }, reasons, [NO_EVIDENCE], g);
  const n = numbered(g.items, g.findings);
  const p = await askAi('identify_gaps', { evidence: n.text }, ctx, needsList('gaps'), 800);
  const findings = p.gaps.slice(0, 6).map((x) => makePoint(x, n, ctx, reasons, { text: x && x.text, kind: 'interpretation' })).filter(Boolean)
    .map((f) => ({ ...f, kind: weaker(f.kind, 'interpretation') }));
  return finishAi({ findings: onlyAboutAsked(findings, ctx, reasons, true) }, reasons, [], g);
}

async function discoverOpportunities(inputs, ctx) {
  const reasons = {};
  const g = gather(inputs.inputs, ctx);
  if (nothingToWorkOn(g)) return finishAi({ findings: [] }, reasons, [NO_EVIDENCE], g);
  const n = numbered(g.items, g.findings);
  const p = await askAi('discover_opportunities', { focus: inputs.focus || 'the question', evidence: n.text }, ctx, needsList('opportunities'), 900);
  const findings = p.opportunities.slice(0, 6)
    .map((x) => makePoint(x, n, ctx, reasons, { text: x && x.text, kind: 'hypothesis', extra: { why: cut(x && x.why, 300) } })).filter(Boolean)
    .map((f) => ({ ...f, kind: 'hypothesis' }));
  return finishAi({ findings: onlyAboutAsked(findings, ctx, reasons, true) }, reasons, [], g);
}

const IMPACT_ORDER = ['Critical', 'High', 'Medium', 'Low'];
async function analyseRisks(inputs, ctx) {
  const reasons = {};
  const g = gather(inputs.evidence, ctx);
  if (nothingToWorkOn(g)) return finishAi({ findings: [] }, reasons, [NO_EVIDENCE], g);
  const n = numbered(g.items, g.findings);
  // 4 Dec (Sneha): more risks (8 at most before), each under a risk heading
  const p = await askAi('analyse_risks', { topic: inputs.topic || 'the question', evidence: n.text, risk_headings: RISK_HEADINGS.join(', ') }, ctx, needsList('risks'), AI_RISKS_TOKENS);
  const perHeading = {};
  const findings = p.risks.slice(0, RISKS_MAX).map((x) => {
    const heading = riskHeadingOf(x && (x.heading || x.type || x.category));
    if (heading && (perHeading[heading] || 0) >= RISKS_PER_HEADING) { count(reasons, `more than ${RISKS_PER_HEADING} risks under one heading`); return null; }
    const f = makePoint(x, n, ctx, reasons, { text: x && x.risk, kind: 'interpretation', extra: { why_it_matters: cut(x && x.why_it_matters, 300), ...(heading ? { heading } : {}) } });
    if (!f) return null;
    if (heading) perHeading[heading] = (perHeading[heading] || 0) + 1;
    // the level: the highest impact saved on its signals (never the AI's)
    const levels = f.sources.map((id) => String((ctx.sources.get(id) || {}).impact || '')).map((v) => IMPACT_ORDER.find((l) => l.toLowerCase() === v.toLowerCase())).filter(Boolean);
    const level = IMPACT_ORDER.find((l) => levels.includes(l)) || null;
    return { ...f, kind: weaker(f.kind, 'interpretation'), level };
  }).filter(Boolean);
  const rank = (l) => (l ? IMPACT_ORDER.indexOf(l) : IMPACT_ORDER.length);
  // the fixed headings in their order, then the ones the AI named (as they came), then by level
  const named = [...new Set(findings.map((f) => f.heading).filter((h) => h && !RISK_HEADINGS.includes(h)))];
  const headingRank = (h) => (!h ? -1 : RISK_HEADINGS.includes(h) ? RISK_HEADINGS.indexOf(h) : RISK_HEADINGS.length + named.indexOf(h));
  findings.sort((a, b) => headingRank(a.heading) - headingRank(b.heading) || rank(a.level) - rank(b.level));
  const kept = onlyAboutAsked(findings, ctx, reasons, true);
  // a fixed heading with no risk: said, never shown as an empty heading
  // (only when the risks came with headings: the prompt asks for them)
  const quiet = kept.some((f) => f.heading) ? RISK_HEADINGS.filter((h) => !kept.some((f) => f.heading === h)) : [];
  return finishAi({ findings: kept, ...(quiet.length ? { quiet_headings: quiet } : {}) }, reasons, [], g);
}
// The heading of a risk: one of RISK_HEADINGS ("legal" or "Regulatory" is
// "Regulatory and legal"; "Cyber" is "Technology and cyber"), else the
// AI's own short name (letters only, at most 40 characters); none = ''
function riskHeadingOf(raw) {
  const x = plain(raw);
  if (!x) return '';
  const words = x.split(' ').filter((w) => w.length >= 3 && w !== 'and' && w !== 'risk' && w !== 'risks');
  const fixed = RISK_HEADINGS.find((h) => plain(h) === x)
    || RISK_HEADINGS.find((h) => { const hw = plain(h).split(' ').filter((w) => w.length >= 3 && w !== 'and'); return words.length > 0 && words.every((w) => hw.includes(w)); });
  if (fixed) return fixed;
  const own = cut(String(raw).replace(/[^\p{L}\p{N} &,'-]+/gu, ' ').replace(/\s+/g, ' ').trim(), 40);
  return own ? own.charAt(0).toUpperCase() + own.slice(1) : '';
}

// ── validate_evidence (code only, no AI) ─────────────────────────────────
// Runs on whatever finished (a job that failed or was blocked is listed as a
// limitation, never hidden). Each point: its sources must be real signals
// of this run; 2 or more sources = supported, 1 = weak; a source dated
// outside the dates asked is flagged; two facts about the same thing with
// different numbers = a conflict. Then: sufficient / partial / insufficient.
async function validateEvidence(inputs, ctx) {
  const supported = [];
  const weak = [];
  const limitations = [];
  const conflicts = [];
  const removedByJobs = {};
  const reasons = {};
  const time = (ctx.understood && ctx.understood.time) || null;
  const signalsSeen = new Set();   // a signal found by two searches counts once
  for (const ref of [].concat(inputs.findings || [])) {
    const id = String(ref).split('.')[0];
    const r = ctx.results[id];
    if (!r || r.status !== 'done' || !r.output) {
      limitations.push(`${id} (${r ? r.capability : 'a job'}) did not finish: ${r ? r.status : 'not run'}${r && r.error ? ` (${cut(r.error, 120)})` : ''}`);
      continue;
    }
    const o = r.output;
    for (const [k, v] of Object.entries((o.removed && o.removed.reasons) || {})) if (r.capability !== 'retrieve_data' && r.capability !== 'structured_search') removedByJobs[k] = (removedByJobs[k] || 0) + v;
    if (Array.isArray(o.items)) {
      // a search given straight to the check: its signals are the points
      if (!o.items.length) continue;
      // (a list answer: each signal stands on its own source)
      const fresh = o.items.map((it) => it.source_id).filter((x) => !signalsSeen.has(x));
      fresh.forEach((x) => signalsSeen.add(x));
      if (fresh.length) supported.push({ task_id: id, text: `${fresh.length} news items for "${o.label || 'the search'}"`, sources: fresh, weight: fresh.length });
      continue;
    }
    const points = findingsOf(r);
    // 31 Dec (Sneha, SWOT for JSW with 19 sources said "Some evidence: the answer
    // rests on a few sources"): a summary under headings (SWOT, PESTLE, Five
    // Forces) gives one news story per point, so a point with ONE real source
    // counts as supported there, as in a list answer. Other answers: as before.
    const underHeadings = r.capability === 'summarise' && (o.findings || []).some((f) => f && f.heading);
    if (!points.length) limitations.push(`${id} (${r.capability}) found nothing${o.note ? `: ${cut(o.note, 160)}` : ''}`);
    for (const pt of points) {
      const real = (pt.sources || []).filter((s) => ctx.sources.has(s));
      if (real.length < (pt.sources || []).length) count(reasons, 'a source that is not a signal of this run', (pt.sources || []).length - real.length);
      if (!real.length) { count(reasons, 'a point with no real source'); continue; }
      // 25 Nov (playground): "Which EU cosmetics rules will affect formulas
      // in 2027?" — the search read the last 12 months (2027 is in the
      // future), but this check used 2027 itself and removed all 9 sources,
      // so the answer said "nothing found". A source now counts when it is
      // inside the dates of a search that found it (the same dates the
      // search used); the question's own dates only for a source no search
      // recorded.
      const until = time && time.to ? readUntil({ date_from: time.from, date_to: time.to }, ctx.understood) : null;
      const inside = (s) => {
        const d = (ctx.sources.get(s) || {}).date;
        if (!d) return true;
        // 4 Dec: a 10-K was chosen by its FISCAL year for the period asked
        // ("the last 4 years" = the 4 latest fiscal years we hold), so its
        // date (the end of that fiscal year) is never "outside the dates"
        if ((ctx.sources.get(s) || {}).module === 'sec') return true;
        const wins = (ctx.windows && ctx.windows.get(s)) || null;
        if (wins && wins.length) return wins.some((w) => !(w.from && d < w.from) && !(w.until && d > w.until));
        return !(time && time.from && d < time.from) && !(until && d > until);
      };
      if (!real.some(inside)) { count(reasons, 'every source is outside the dates asked'); continue; }
      // 31 Dec (Sneha, "What is Berger doing?": 15 sources, 9 points, each one fact
      // from one news item -> "Some evidence: the answer rests on a few sources"):
      // a FACT needs one real source; an interpretation (trend, gap, risk) or an
      // idea still needs two, except under headings (above)
      (real.length >= 2 || underHeadings || pt.kind === 'fact' ? supported : weak).push({ task_id: id, text: cut(pt.text, 200), sources: real });
    }
    for (const h of o.empty_headings || []) limitations.push(`no news found for ${h}`);
    if ((o.quiet_headings || []).length) limitations.push(`no risks found in our intelligence for: ${o.quiet_headings.join(', ')}`);
    for (const h of o.cut_headings || []) limitations.push(`${h} was not covered (the AI reply was cut off)`);
    for (const sd of o.empty_sides || []) limitations.push(`no news found for ${sd} (comparison side)`);
    // facts about the same thing with different numbers
    if (r.capability === 'extract_facts') conflicts.push(...factConflicts(o.findings));
  }
  // searches of the whole run that found nothing
  for (const [id, r] of Object.entries(ctx.results)) {
    if (['retrieve_data', 'structured_search'].includes(r.capability) && r.status === 'done' && r.output && !r.output.items.length) {
      limitations.push(`the search ${id} "${cut(r.output.label, 80)}" found nothing`);
    }
  }
  // 25 Nov: a list of 9 UAE signals was "partial" (one search = one point);
  // now each signal of a search counts, and "sufficient" needs at least
  // MIN_SUPPORTED supported points
  const nSupported = supported.reduce((a, x) => a + (x.weight || 1), 0);
  const total = nSupported + weak.length;
  const anyMissing = limitations.some((l) => / did not finish/.test(l));
  const status = total === 0 ? 'insufficient'
    : (nSupported >= MIN_SUPPORTED && nSupported >= total / 2 && !anyMissing) ? 'sufficient' : 'partial';
  return { status, counts: { supported: nSupported, weak: weak.length }, supported, weak, limitations: [...new Set(limitations)], conflicts, removed_by_jobs: removedByJobs, removed: { count: Object.values(reasons).reduce((a, b) => a + b, 0), reasons } };
}

// The jobs written so far (filter_data: never planned, the searches filter
// themselves; forecast: not in Layer 1).
const JOBS = {
  retrieve_data: retrieveData, structured_search: async (inputs, ctx) => withIndustryCheck(await newestDayInstead(structuredSearch, inputs, ctx), ctx, inputs),
  extract_facts: extractFacts, summarise, compare, cluster, identify_patterns: identifyPatterns,
  identify_gaps: identifyGaps, discover_opportunities: discoverOpportunities, analyse_risks: analyseRisks,
  validate_evidence: validateEvidence,
};
// runs on whatever finished before it (and lists what did not)
const RUNS_ON_WHAT_FINISHED = ['validate_evidence'];

// ── The runner ───────────────────────────────────────────────────────────
const withTimeout = (p, ms) => new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error(`took longer than ${Math.round(ms / 1000)} s`)), ms);
  p.then((v) => { clearTimeout(timer); resolve(v); }, (e) => { clearTimeout(timer); reject(e); });
});

/**
 * @param {object} checked     what Step 8 returned (status approved, batches)
 * @param {object} workflow    what Step 7 returned (tasks)
 * @param {object} understood  what Step 5 returned (client, companies)
 * @param {object} request     what Step 1 returned (client_id: the logged-in client)
 * @returns { status, results: { T1: { status, capability, output, error, ms, tries } }, counts, notes, ms }
 */
async function runWorkflow(checked, workflow, understood, request, options = {}) {
  const started = Date.now();
  const clientId = request && request.client_id;
  if (!clientId) throw new Error('runWorkflow: no client id from Step 1');
  if (!checked || checked.status !== 'approved') throw new Error('runWorkflow: the plan is not approved by Step 8');
  const tasks = new Map((workflow.tasks || []).map((t) => [t.task_id, t]));
  const results = {};
  const notes = [];
  // AI calls Step 9 may use: what Steps 3–7 left (workflow.ai_budget), minus
  // the one kept for the answer (Step 10)
  const left = options.aiBudget != null ? options.aiBudget
    : Math.max(0, (workflow.ai_budget != null ? workflow.ai_budget : RUN_LIMITS.max_ai_calls_per_question) - ANSWER_AI_CALLS);
  const ctx = { clientId, understood, results, sources: new Map(), windows: new Map(), ai: { budget: left, used: 0 },
    // 11 Dec (Step 4 Stage 2): the news of the point asked about ("explain point 2")
    pinned: Array.isArray(request && request.pinned_sources) ? request.pinned_sources.slice(0, 10) : [],
    // 31 Dec: the news of the earlier answers a comparison is about ("compare them")
    earlier: { list: Array.isArray(request && request.earlier_sources) ? request.earlier_sources.slice(0, 64) : [], read: null, taken: new Map() } };
  const timeLimit = options.timeLimitMs || RUN_TIME_LIMIT_MS;
  // 3 Dec: an SEC company ranking ("top 10 airline companies") runs NEXT TO
  // the jobs, only with DR_SEC_SOURCES=on (off: null, nothing is loaded)
  const secRanking = startSecRanking(understood, ctx);
  const reportRanking = startReportRanking(understood, ctx);
  ctx.area = startAreas(understood, ctx);
  ctx.secIndustry = startSecIndustry(understood, ctx);

  async function runOne(id) {
    const t = tasks.get(id);
    const r = { status: 'pending', capability: t.capability, output: null, error: null, ms: 0, tries: 0, ai_calls: 0, depends_on: t.depends_on || [] };
    results[id] = r;
    const waiting = (t.depends_on || []).filter((d) => !results[d] || results[d].status !== 'done');
    if (waiting.length && !RUNS_ON_WHAT_FINISHED.includes(t.capability)) {
      r.status = 'blocked';
      r.error = `needs ${waiting.map((d) => `${d} (${results[d] ? results[d].status : 'not run'})`).join(', ')}`;
      return;
    }
    const job = JOBS[t.capability];
    if (!job) { r.status = 'not_built'; r.error = 'this job is not built yet (Step 9 part 2)'; return; }
    if (Date.now() - started > timeLimit) { r.status = 'failed'; r.error = 'the whole run took too long'; return; }
    const cap = getCapability(t.capability);
    const limits = (cap && cap.limits) || { timeout_ms: 20000, retries: 1 };
    const t0 = Date.now();
    const jobCtx = { ...ctx, job: { ai_calls: 0, ai_problems: [], removed_examples: [], replies: [] } };
    for (let attempt = 0; attempt <= (limits.retries || 0); attempt++) {
      r.tries = attempt + 1;
      try {
        const jobMs = options.jobTimeoutMs || limits.timeout_ms || 20000;
        // 4 Dec (dbcheck #30): the time the job must end by (the SEC read
        // inside a search gets only what is left)
        jobCtx.job.deadline = Date.now() + jobMs;
        r.output = await withTimeout(job(t.inputs || {}, jobCtx), jobMs);
        r.status = 'done';
        r.error = null;
        break;
      } catch (err) {
        r.status = err instanceof AiLimitError ? 'skipped' : 'failed';
        r.error = String(err && err.message ? err.message : err).slice(0, 300);
        // a job that ran out of time is still running: trying it again
        // would only double the load on a slow database. No more AI calls
        // left, a missing prompt or an AI reply that could not be used
        // twice: trying again cannot help (and would cost AI calls).
        if (/^took longer than/.test(r.error) || err instanceof AiLimitError || err.noRetry) break;
      }
    }
    r.ai_calls = jobCtx.job.ai_calls;
    if (jobCtx.job.ai_problems.length) r.ai_problems = jobCtx.job.ai_problems;
    if (jobCtx.job.removed_examples.length) r.removed_examples = jobCtx.job.removed_examples;
    // every AI reply: its length and its end (a cut-off reply shows at its end)
    if (jobCtx.job.replies.length) r.ai_replies = jobCtx.job.replies;
    // the signals of a search: every later job and the answer cite them
    if (r.status === 'done' && r.output && Array.isArray(r.output.items)) {
      // the dates this search really read (a future period reads the last
      // 12 months; "today" meaning "now" reads all dates): the evidence
      // check uses these, never other dates (25 Nov, playground)
      const inp = t.inputs || {};
      const moved = r.output.moved_to_newest;   // 23 Dec: "today" read the newest day instead
      const win = moved ? { from: moved.newest, until: moved.newest } : { from: inp.date_from || null, until: inp.date_to ? readUntil(inp, ctx.understood) : null };
      await openSignalsOf(r.output.items, ctx, inp, r.output);
      for (const it of r.output.items) {
        // 29 Nov: a client document piece found by two searches (one for a
        // company, one without) keeps the companies / places of both
        const before = it.module === 'custom' ? ctx.sources.get(it.source_id) : null;
        if (before) {
          it.companies = [...new Set([...(before.companies || []), ...(it.companies || [])])];
          it.countries = [...new Set([...(before.countries || []), ...(it.countries || [])])];
        }
        ctx.sources.set(it.source_id, it);
        if (!ctx.windows.has(it.source_id)) ctx.windows.set(it.source_id, []);
        ctx.windows.get(it.source_id).push(win);
      }
    }
    r.ms = Date.now() - t0;
  }

  for (const batch of checked.batches || []) {
    await Promise.all(batch.filter((id) => tasks.has(id)).map((id) => runOne(id)));
  }
  // a task Step 8 put in no batch would be a Step 8 bug: never silently skipped
  for (const id of tasks.keys()) {
    if (!results[id]) { results[id] = { status: 'failed', capability: tasks.get(id).capability, error: 'not in any batch from Step 8', output: null, ms: 0, tries: 0 }; }
  }

  // the SEC ranking (its own time limit; a problem is a note only): its
  // number rows become sources the answer can cite
  let secRankingOut = null;
  if (secRanking) {
    const got = await secRanking;
    for (const it of got.items || []) ctx.sources.set(it.source_id, it);
    if (got.ranking) secRankingOut = got.ranking;
    notes.push(...(got.notes || []));
  }
  // the ranking from uploaded reports: its report pages become sources too
  let reportRankingOut = null;
  if (reportRanking && !secRankingOut) {
    const got = await reportRanking;
    if (got) {
      for (const it of (got.hits || []).map(customToItem)) if (!ctx.sources.has(it.source_id)) ctx.sources.set(it.source_id, it);
      if (got.ranking) reportRankingOut = { ...got.ranking, rows: got.ranking.rows.map((r) => ({ ...r, source_id: `custom:${r.piece_id}` })) };
      notes.push(...(got.notes || []));
    }
  }

  if (ctx.area && ctx.area.note) notes.push(ctx.area.note);
  const all = Object.values(results);
  const counts = {
    done: all.filter((r) => r.status === 'done').length,
    failed: all.filter((r) => r.status === 'failed').length,
    blocked: all.filter((r) => r.status === 'blocked').length,
    not_built: all.filter((r) => r.status === 'not_built').length,
    skipped: all.filter((r) => r.status === 'skipped').length,
    signals: all.filter((r) => r.status === 'done' && r.output && Array.isArray(r.output.items)).reduce((n, r) => n + r.output.items.length, 0),
  };
  const searches = all.filter((r) => ['retrieve_data', 'structured_search'].includes(r.capability));
  const searchesEmpty = searches.filter((r) => r.status === 'done' && !r.output.items.length).length;
  if (searchesEmpty) notes.push(`${searchesEmpty} of ${searches.length} searches found nothing`);
  if (counts.skipped) notes.push(`${counts.skipped} job(s) not run: the AI calls for this question were used up`);
  const status = counts.failed ? 'failed_jobs' : (counts.blocked || counts.not_built || counts.skipped) ? 'partial' : 'done';
  return {
    status, results, counts, notes, ms: Date.now() - started,
    ai: { used: ctx.ai.used, budget: ctx.ai.budget, kept_for_answer: options.aiBudget != null ? 0 : ANSWER_AI_CALLS },
    // every signal a job may cite, by its source id (for the answer, Step 10)
    sources: Object.fromEntries(ctx.sources),
    // 3 Dec: only when an SEC ranking was made (else the result is as before)
    ...(secRankingOut ? { sec_ranking: secRankingOut } : {}),
    // 31 Dec: only when a ranking from uploaded reports was made
    ...(reportRankingOut ? { report_ranking: reportRankingOut } : {}),
    // 31 Dec: only when the question names a place the AI had to explain ("South India")
    ...(ctx.area && ctx.area.list.length ? { areas: ctx.area.list } : {}),
  };
}

module.exports = {
  gather, identifyGaps,
  wholeShortPeriod, SHORT_PERIOD_DAYS,
  companyInData, namesYearOf, newestDayInstead,
  runWorkflow, typoOfEnglishWord, actionWordsOf, namesWordsTogether, pickSignals, pickTab, tabDescriptions, signalsAsked, signalText, warmSignals, warmAllSignals, signalCache, factConflicts, useStore, useAi, usePrompts, useCustomSources, useSecSources, useIndustryCheck, industryAbsent, industryWordsOf, typedWithSlip, withIndustryCheck, typedForm, splitNameFor, foreignIndustries, itemsNamingIndustry, foreignOfStep, newsAboutIndustry, meaningNewsAbout, askAboutIndustry, compare, pickWithDocs, companiesInTurn, joinSameRows, secMaxFor, newsMaxFor, riskHeadingOf, sameAmountsAs, amountsOf, dropRoundedTwins, customToItem, applyFilters, toItem, visible, sameCompany, textNamesPlace, numbersOk, pickItems, salvageList, TABLES, plainWords, cutAtWord, squeezedRegex, fuzzyRegex, wordsInTitles, rareWordsOf, namesTogether,
  partsAbout, useReportRanking, clearAreas, newestShare, isCommonWord, endsInTable, searchTextOf, withoutCodes, itemLine, typedShortNames, newsCharsFor, numbered,
  // shared with Step 10 (generateAnswer.js): the same AI door, prompt reader and reply reader (and the same test fakes)
  callAiText: callAi, readPromptText: readPrompt, fillVars,
  readReplyText: (text) => { const o = strictReply(text); return o !== undefined ? o : readReply(text); },
};
