/**
 * modules/similarItems.js
 *
 * The "Similar ..." section under an open item in every tab:
 *   Policy & Risk        -> similar policy signals
 *   Sustainability       -> similar sustainability signals
 *   Market Dynamics      -> similar market cards
 *   Forward Outlook      -> similar ACTIVE trends
 *   Competitive Radar    -> similar competitor change cards
 *
 * Same rules for every tab:
 *   1. The client comes from the open item's own row, never from the screen.
 *      A dashboard user may only ask about an item of their own client.
 *   2. Only items the user can open in that tab are returned
 *      (not a duplicate, Market Dynamics card with a live signal,
 *       Forward Outlook trend that is ACTIVE, Competitive Radar change verified).
 *   3. "Similar" = close in meaning (same search index as the rest of the app).
 *      Only items above a closeness bar (SIMILAR_MIN_SCORE) are shown,
 *      so the list can be 0, 1, 2 or 3 long. Never filler.
 *   4. The same item, or a copy with the same title, is never shown.
 *   5. Every row has open_id = the id the tab uses to open it.
 *
 * Route: GET /similar-items/:tab/:id   (tab = policy | sustainability | market | outlook | competitor)
 * Reply: { tab, id, similar: [{ id, open_id, tab, title, date, score }], reason? }
 */

const { createClient } = require('@supabase/supabase-js');
const { QdrantClient } = require('@qdrant/js-client-rest');

const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY,
  { auth: { persistSession: false, autoRefreshToken: false } });
const qdrant = new QdrantClient({
  url: process.env.QDRANT_URL,
  apiKey: process.env.QDRANT_API_KEY,
  checkCompatibility: false,
});

// ── Settings (numbers only, one place) ───────────────────────────────────
const NEWS_COLLECTION = process.env.POLICY_QDRANT_COLLECTION || 'policy_articles';
const CARD_COLLECTION = process.env.INSIGHT_CENTROID_QDRANT_COLLECTION || 'market_insights_centroids';
const TREND_COLLECTION = process.env.TREND_QDRANT_COLLECTION || 'trend_matching';

const SHOW_MAX = 3;            // at most this many rows on screen
const LOOK_AT = 40;            // how many close items we read before the filters
const num = (v, d) => (Number.isFinite(Number(v)) ? Number(v) : d);
// closeness bar per tab (0..1). Tune with: node scripts/checkSimilarItems.js
// (set from the first check on Lumiere data, 7 Dec: news in one industry is always
//  0.7+ close, so the news tabs need a high bar; cards and trends sit lower)
const SIMILAR_MIN_SCORE = {
  policy: num(process.env.SIMILAR_MIN_NEWS, 0.7),
  sustainability: num(process.env.SIMILAR_MIN_NEWS, 0.7),
  competitor: num(process.env.SIMILAR_MIN_COMPETITOR, 0.55),
  market: num(process.env.SIMILAR_MIN_CARD, 0.6),
  outlook: num(process.env.SIMILAR_MIN_TREND, 0.47),   // trend centroids sit lower (2nd check: 0.47-0.48 = related, 0.42 and under = not)
};
// two titles that share this much of their main words tell the same story
const SAME_STORY_SHARE = 0.6;

const MODULE_IDS = {
  policy: '777a2b2e-8bb2-44ef-a4f2-1c0c1e03b960',
  market: '55c5ee19-bfca-468b-81b3-b89ca4f303c8',
  outlook: '2eb989fd-0ea0-4320-b73a-f7eb8b970473',
  competitor: '5e953748-931d-4212-99e9-08c9a050cfef',
  sustainability: 'ab5dc719-9d19-4e17-af80-5f7179d4e827',
};
const TABS = Object.keys(MODULE_IDS);

// ── Small helpers ────────────────────────────────────────────────────────
const plainTitle = (t) => String(t || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '')
  .replace(/[^a-z0-9]+/g, ' ').trim();
const firstOf = (row, cols) => { for (const c of cols) if (row && row[c]) return row[c]; return null; };

async function must(q, what) {
  const { data, error } = await q;
  if (error) throw new Error(`${what}: ${error.message}`);
  return data || [];
}

async function readRow(table, id) {
  const { data, error } = await supabase.from(table).select('*').eq('id', id).maybeSingle();
  if (error) throw new Error(`${table}: ${error.message}`);
  return data;
}

/** Keep the best score per key, highest first. */
function bestPerKey(hits, keyOf) {
  const best = new Map();
  for (const h of hits) {
    const k = keyOf(h);
    if (!k) continue;
    if (!best.has(k) || best.get(k) < h.score) best.set(k, h.score);
  }
  return [...best.entries()].map(([key, score]) => ({ key, score })).sort((a, b) => b.score - a.score);
}

// small grammar words that say nothing about the story (fixed set, not a topic list)
const GRAMMAR = new Set(['a', 'an', 'the', 'and', 'or', 'of', 'in', 'on', 'for', 'to', 'by', 'with', 'at', 'from',
  'as', 'is', 'are', 'its', 'new', 'into', 'over', 'after', 'about', 'their', 'all']);
const mainWords = (t) => new Set(plainTitle(t).split(' ')
  .filter((w) => w && !GRAMMAR.has(w)).map((w) => (w.length > 3 ? w.replace(/s$/, '') : w)));

/** Do two titles tell the same story? (most of the shorter title's main words are in the other) */
function sameStory(a, b) {
  const A = mainWords(a); const B = mainWords(b);
  if (!A.size || !B.size) return false;
  let common = 0;
  for (const w of A) if (B.has(w)) common++;
  return common / Math.min(A.size, B.size) >= SAME_STORY_SHARE;
}

/**
 * Turn candidates into screen rows: above the bar, at most SHOW_MAX,
 * and never the same story twice (not the open item's story, not one already shown).
 */
function finish(tab, source, candidates) {
  const bar = SIMILAR_MIN_SCORE[tab];
  const shown = [];
  const below = [];
  for (const c of candidates) {
    if (!plainTitle(c.title)) continue;
    const row = { id: c.id, open_id: c.id, tab, title: c.title, date: c.date || null, score: Number(c.score.toFixed(3)) };
    if (sameStory(c.title, source.title)) { below.push({ ...row, why: 'same story as the open item' }); continue; }
    if (shown.some((s) => sameStory(c.title, s.title))) { below.push({ ...row, why: 'same story as a row above' }); continue; }
    if (c.score >= bar && shown.length < SHOW_MAX) shown.push(row); else below.push(row);
  }
  return { shown, below };
}

// ── Signals: Policy, Sustainability (news pieces in policy_articles) ─────
const SIGNAL_TABLES = { policy: 'policy_signals', sustainability: 'sustainability_signals' };

async function similarSignals(tab, id) {
  const table = SIGNAL_TABLES[tab];
  const row = await readRow(table, id);
  if (!row) return { notFound: true };
  const source = { clientId: row.client_id, title: row.signal_title };
  if (!row.article_id) return { source, candidates: [], reason: 'this signal has no article' };

  const filter = { must: [
    { key: 'client_id', match: { value: row.client_id } },
    { key: 'module_id', match: { value: MODULE_IDS[tab] } },
  ] };
  // the open signal's own text pieces (up to 3) are the example to match
  const own = await qdrant.scroll(NEWS_COLLECTION, {
    filter: { must: [...filter.must, { key: 'article_id', match: { value: row.article_id } }] },
    limit: 3, with_payload: false, with_vector: false,
  });
  const ownIds = (own.points || []).map((p) => p.id);
  if (!ownIds.length) return { source, candidates: [], reason: 'this signal is not in the search index' };

  const hits = await qdrant.recommend(NEWS_COLLECTION, {
    positive: ownIds, limit: LOOK_AT * 3, with_payload: true, filter,
  });
  const ranked = bestPerKey(hits, (h) => h.payload && h.payload.article_id)
    .filter((r) => r.key !== row.article_id);
  if (!ranked.length) return { source, candidates: [] };

  // the signals behind those articles, for this client only, that the tab shows
  const rows = await must(supabase.from(table)
    .select('*')   // '*': not every signal table has every column
    .eq('client_id', row.client_id)
    .in('article_id', ranked.slice(0, LOOK_AT).map((r) => r.key)), table);
  const byArticle = new Map();
  for (const r of rows) {
    if (r.is_duplicate === true || r.id === row.id) continue;
    if (!byArticle.has(r.article_id)) byArticle.set(r.article_id, r);
  }
  const candidates = ranked
    .filter((r) => byArticle.has(r.key))
    .map((r) => {
      const s = byArticle.get(r.key);
      return { id: s.id, title: s.signal_title, date: s.source_published_date || s.created_at, score: r.score };
    });
  return { source, candidates };
}

// ── Competitive Radar: one search point per change card (point id = card id) ──
async function similarCompetitorCards(tab, id) {
  const row = await readRow('competitor_changes', id);
  if (!row) return { notFound: true };
  const source = { clientId: row.client_id, title: row.signal_title };
  let hits;
  try {
    hits = await qdrant.recommend(NEWS_COLLECTION, {
      positive: [id], limit: LOOK_AT, with_payload: false,
      filter: { must: [
        { key: 'client_id', match: { value: row.client_id } },
        { key: 'module_id', match: { value: MODULE_IDS.competitor } },
      ] },
    });
  } catch (e) {
    return { source, candidates: [], reason: 'this card is not in the search index' };
  }
  const ranked = bestPerKey(hits, (h) => String(h.id)).filter((r) => r.key !== String(id));
  if (!ranked.length) return { source, candidates: [] };
  const rows = await must(supabase.from('competitor_changes')
    .select('*')
    .eq('client_id', row.client_id)
    .in('id', ranked.map((r) => r.key)), 'competitor_changes');
  const ok = new Map(rows.filter((r) => r.status === 'verified' && r.is_duplicate !== true).map((r) => [String(r.id), r]));
  const candidates = ranked.filter((r) => ok.has(r.key)).map((r) => {
    const c = ok.get(r.key);
    return { id: c.id, title: c.signal_title, date: c.event_date, score: r.score };
  });
  return { source, candidates };
}

// ── Market Dynamics cards and Forward Outlook trends: centroid search ─────
async function similarByCentroid({ collection, table, id, extraFilter, keyOf, keepRow, titleOf, dateOf }) {
  const row = await readRow(table, id);
  if (!row) return { notFound: true };
  const source = { clientId: row.client_id, title: titleOf(row) };
  if (!row.centroid_point_id) return { source, candidates: [], reason: 'no centroid saved yet' };
  const own = await qdrant.retrieve(collection, { ids: [row.centroid_point_id], with_vector: true });
  if (!own || !own.length || !own[0].vector) return { source, candidates: [], reason: 'centroid not in the search index' };

  const hits = await qdrant.search(collection, {
    vector: own[0].vector, limit: LOOK_AT, with_payload: true,
    filter: { must: [
      { key: 'client_id', match: { value: row.client_id } },
      { key: 'module_id', match: { value: row.module_id } },
      ...extraFilter,
    ] },
  });
  const ranked = bestPerKey(hits, keyOf).filter((r) => String(r.key) !== String(id));
  if (!ranked.length) return { source, candidates: [] };
  const rows = await must(supabase.from(table).select('*')
    .eq('client_id', row.client_id).in('id', ranked.map((r) => r.key)), table);
  const kept = await keepRow(rows);
  const candidates = ranked.filter((r) => kept.has(String(r.key))).map((r) => {
    const c = kept.get(String(r.key));
    return { id: c.id, title: titleOf(c), date: dateOf(c), score: r.score };
  });
  return { source, candidates };
}

const cardTitle = (r) => firstOf(r, ['title', 'insight_title', 'name', 'headline']);
const cardDate = (r) => firstOf(r, ['last_updated_at', 'updated_at', 'created_at']);

async function similarMarketCards(tab, id) {
  return similarByCentroid({
    collection: CARD_COLLECTION, table: 'market_insights', id, extraFilter: [],
    keyOf: (h) => h.payload && h.payload.insight_id,
    titleOf: cardTitle, dateOf: cardDate,
    // a card is shown only when it still holds at least one signal the tab shows
    keepRow: async (rows) => {
      const ids = rows.map((r) => r.id);
      if (!ids.length) return new Map();
      const sig = await must(supabase.from('market_dynamics_signals')
        .select('*').in('insight_id', ids), 'market_dynamics_signals');
      const live = new Set(sig.filter((s) => s.is_duplicate !== true).map((s) => String(s.insight_id)));
      return new Map(rows.filter((r) => live.has(String(r.id)) && cardTitle(r)).map((r) => [String(r.id), r]));
    },
  });
}

async function similarTrends(tab, id) {
  return similarByCentroid({
    collection: TREND_COLLECTION, table: 'trend_clusters', id,
    extraFilter: [{ key: 'type', match: { value: 'centroid' } }],
    keyOf: (h) => h.payload && h.payload.trend_id,
    titleOf: (r) => r.name, dateOf: cardDate,
    // never a candidate trend, never an unnamed one
    keepRow: async (rows) => new Map(rows
      .filter((r) => r.status === 'active' && r.name && !/^(unnamed trend|unknown)$/i.test(r.name))
      .map((r) => [String(r.id), r])),
  });
}

const FINDERS = {
  policy: similarSignals,
  sustainability: similarSignals,
  competitor: similarCompetitorCards,
  market: similarMarketCards,
  outlook: similarTrends,
};

/**
 * @returns { notFound } or { clientId, shown, below, reason }
 *   shown = rows for the screen; below = the rest (for the check script)
 */
async function findSimilarItems(tab, id) {
  const finder = FINDERS[tab];
  if (!finder) throw new Error(`unknown tab "${tab}" (use ${TABS.join(', ')})`);
  const r = await finder(tab, id);
  if (r.notFound) return { notFound: true };
  const { shown, below } = finish(tab, r.source, r.candidates || []);
  return { clientId: String(r.source.clientId), title: r.source.title, shown, below, reason: r.reason || null };
}

function registerSimilarItemsRoute(app) {
  const { whoIsAsking } = require('./dynamicRag/chatAccess');
  app.get('/similar-items/:tab/:id', async (req, res) => {
    const { tab, id } = req.params;
    if (!FINDERS[tab]) return res.status(400).json({ error: `Unknown tab. Use one of: ${TABS.join(', ')}` });
    try {
      const who = await whoIsAsking(req);   // login token (dashboard) or a test tool
      const r = await findSimilarItems(tab, id);
      // another client's item looks the same as a missing one
      if (r.notFound || (who.clientId && who.clientId !== r.clientId)) {
        return res.status(404).json({ error: 'Item not found' });
      }
      return res.json({ tab, id, similar: r.shown, reason: r.shown.length ? null : (r.reason || 'nothing close enough') });
    } catch (err) {
      if (err && err.httpStatus) return res.status(err.httpStatus).json({ error: err.message, code: err.code });
      console.error('[SimilarItems] Error:', err.message);
      // never break the card: the screen just hides the section
      return res.status(200).json({ tab, id, similar: [], reason: 'similar items could not be read' });
    }
  });
  console.log('[SimilarItems] GET /similar-items/:tab/:id ready');
}

module.exports = { registerSimilarItemsRoute, findSimilarItems, sameStory, SIMILAR_MIN_SCORE, MODULE_IDS, TABS };
