/**
 * modules/findOpportunities/oppChatIndex.js
 *
 * Find Opportunities (OPP) -> Decision Intelligence chat (19 Dec 2026).
 *
 * Works EXACTLY like the other modules (Policy, Market Dynamics ... in llmRelevanceProcessor.js), with the same code:
 *   1. the full article text (from Exa)
 *   2. rewritten by the AI in its own words: the same function and prompt (synthesizeContent, article_synthesis_v1)
 *      (never the raw article text: the same rule as the other modules)
 *   3. the rewritten text saved on the signal (public.opp_signals.article_body)
 *   4. cut into the same pieces (chunkText: 300 words, 50 overlap)
 *   5. each piece written to the same Qdrant collection (policy_articles) with:
 *        module_id = the "Find Opportunities" id in admin.modules (looked up by name, like the OPP run)
 *        article_id = the signal id (opp_signals.id): the chat reads the signal by this key
 *        client_id, title (the signal headline), url, published_date (the event date), chunk_index, chunk_text
 *
 * One OPP SIGNAL (opp_signals = one news event) = one "article" here. The chat shows the signal and a click opens its
 * company row in the Find Opportunities tab.
 * Plus ONE more piece per signal (19 Dec, local test: "potential customers for automotive coatings" found no OPP
 * company, because the rewritten article never says what the client sells): company, headline, summary, why it fits
 * the client and the next step - what the Find Opportunities tab itself shows.
 *
 * Only when .env says DR_OPP_IN_CHAT=on. Off = nothing is rewritten or written (exactly as before).
 * Never stops an OPP run: a failure is logged, scripts/indexOppForChat.js can do it again.
 */

const crypto = require('crypto');
const { createClient } = require('@supabase/supabase-js');

const ON = () => /^(on|true|1|yes)$/i.test(String(process.env.DR_OPP_IN_CHAT || '').trim());
const COLLECTION = process.env.POLICY_QDRANT_COLLECTION || 'policy_articles';
const BATCH = 50;               // ids per database read
const AI_GAP_MS = 1500;         // the same AI pacing as the OPP reader (one call every 1.5 s)
const EXA_BATCH = 10;           // links per Exa read (old signals only)

let supabase = null;
let qdrant = null;
function clients() {
  if (!supabase) supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY);
  if (!qdrant) {
    const { QdrantClient } = require('@qdrant/js-client-rest');
    qdrant = new QdrantClient({ url: process.env.QDRANT_URL, apiKey: process.env.QDRANT_API_KEY, checkCompatibility: false, timeout: 30000 });
  }
  return { supabase, qdrant };
}
// the shared pipeline code (loaded here so the pure parts below need nothing)
const shared = () => require('../llmRelevanceProcessor');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const day = (d) => (d ? String(d).slice(0, 10) : null);

/** The "why it fits" piece of one signal (pure: tested): what the tab shows about it. Empty when there is no fit text. */
function fitPieceOf(signal, extra = {}) {
  if (!extra.fit) return '';
  const who = extra.company ? `${extra.company} is a possible customer of the client.` : '';
  return [who, signal.headline ? `${String(signal.headline).replace(/[.\s]+$/, '')}.` : '', signal.summary || '',
    `Why it fits the client: ${extra.fit}`, signal.advice ? `Next step: ${signal.advice}` : '']
    .map((x) => String(x).trim()).filter(Boolean).join(' ');
}

/** The Qdrant points of one signal from its pieces (pure: tested). newId makes the point ids. */
function pointsOf(signal, moduleId, pieces, extra = {}, newId = () => crypto.randomUUID()) {
  return pieces.filter((p) => String(p || '').trim()).map((text, i) => ({
    id: newId(),
    text,
    payload: {
      article_id: signal.id,
      opportunity_id: signal.opportunity_id || null,
      client_id: signal.client_id,
      module_id: moduleId,
      kind: 'opportunity_signal',
      company: extra.company || null,
      opportunity_type: signal.opportunity_type || null,
      country: signal.country || null,
      title: signal.headline || null,
      url: signal.url || null,
      published_date: signal.event_date ? `${day(signal.event_date)}T00:00:00.000Z` : null,
      chunk_index: i,
      chunk_text: text,
    },
  }));
}

async function readIn(table, cols, col, ids, more) {
  const { supabase: db } = clients();
  const out = [];
  for (let k = 0; k < ids.length; k += BATCH) {
    let q = db.from(table).select(cols).in(col, ids.slice(k, k + BATCH));
    if (more) q = more(q);
    const { data, error } = await q;
    if (error) throw new Error(`${table} read failed: ${error.message}`);
    out.push(...(data || []));
  }
  return out;
}

// old signals: the article text read again from Exa (by link)
async function fetchTexts(urls) {
  const Exa = require('exa-js').default;
  const exa = new Exa(process.env.EXA_API_KEY);
  const out = new Map();
  for (let k = 0; k < urls.length; k += EXA_BATCH) {
    const part = urls.slice(k, k + EXA_BATCH);
    try {
      const res = await exa.getContents(part, { text: true });
      for (const r of (res && res.results) || []) {
        const u = part.find((x) => x === r.url || x === r.id) || r.url;
        if (r.text) out.set(u, { title: r.title || '', text: r.text });
      }
    } catch (e) {
      console.error(`[OPP chat index] Exa could not read ${part.length} links: ${e.message}`);
    }
  }
  return out;
}

/**
 * Rewrites (when needed) and writes this client's OPP signals to the chat's search.
 * @param clientId
 * @param opts.articles  Map(url -> { title, text }) of this run (the run passes the articles it read)
 * @param opts.refetch   true = signals with no rewritten text get their article from Exa again (old signals)
 * @param opts.again     true = also signals already rewritten are written again (their saved text, no AI call)
 * @returns { on, signals, rewritten, fallbackSummary, written, pieces, failed }
 */
async function indexForChat(clientId, opts = {}) {
  const res = { on: ON(), signals: 0, rewritten: 0, fallbackSummary: 0, written: 0, pieces: 0, failed: 0 };
  if (!res.on) return res;
  const { supabase: db, qdrant: q } = clients();
  const moduleId = await require('./collectNews').getOppModuleId();
  const articles = opts.articles || new Map();

  let query = db.from('opp_signals')
    .select('id, client_id, company_id, opportunity_id, opportunity_type, headline, summary, advice, url, event_date, country, article_body')
    .eq('client_id', clientId).order('event_date', { ascending: false }).limit(5000);
  if (!opts.again) query = query.is('article_body', null);
  const { data, error } = await query;
  if (error) throw new Error(`opp_signals read failed: ${error.message}`);
  // a run: only the signals of the articles it read; the script: every one
  let signals = data || [];
  if (opts.articles && !opts.refetch && !opts.again) signals = signals.filter((s) => articles.has(s.url));
  res.signals = signals.length;
  if (!signals.length) return res;

  // old signals: their article from Exa again
  const texts = new Map(articles);
  if (opts.refetch) {
    const missing = signals.filter((s) => !s.article_body && !texts.has(s.url)).map((s) => s.url).filter(Boolean);
    for (const [u, t] of await fetchTexts(missing)) texts.set(u, t);
  }

  const rows = await readIn('opp_opportunities', 'id, company_name, fit_reason', 'id', [...new Set(signals.map((s) => s.opportunity_id).filter(Boolean))]);
  const rowOf = new Map(rows.map((r) => [r.id, r]));
  const { synthesizeContent, chunkText, embedText } = shared();

  for (const s of signals) {
    try {
      // 1-3: the rewritten text (the same rewrite as the other modules), saved on the signal
      let body = s.article_body;
      if (!body) {
        const art = texts.get(s.url);
        if (art && art.text) {
          const out = await synthesizeContent({ title: art.title || s.headline, text: art.text }, { summary: s.summary || '' });
          await sleep(AI_GAP_MS);
          body = String((out && out.body) || '').trim();
          if (body && body !== String(s.summary || '').trim()) res.rewritten++; else res.fallbackSummary++;
        } else {
          res.fallbackSummary++;   // no article text: the summary, like the other modules when the rewrite fails
        }
        if (!body) body = String(s.summary || s.headline || '').trim();
        const { error: uErr } = await db.from('opp_signals').update({ article_body: body }).eq('id', s.id);
        if (uErr) throw new Error(`opp_signals update failed: ${uErr.message}`);
      }
      // 4-5: the same pieces, written to the same collection (the signal's old pieces removed first)
      const row = rowOf.get(s.opportunity_id) || {};
      const extra = { company: row.company_name, fit: row.fit_reason };
      const pts = pointsOf(s, moduleId, [...chunkText(body), fitPieceOf(s, extra)], extra);
      if (!pts.length) continue;
      const withVectors = [];
      for (const p of pts) withVectors.push({ id: p.id, vector: await embedText(p.text), payload: p.payload });
      await q.delete(COLLECTION, { wait: true, filter: { must: [{ key: 'article_id', match: { value: s.id } }, { key: 'module_id', match: { value: moduleId } }] } });
      await q.upsert(COLLECTION, { wait: true, points: withVectors });
      res.written++;
      res.pieces += withVectors.length;
    } catch (e) {
      res.failed++;
      console.error(`[OPP chat index] signal ${s.id} failed: ${e.message}`);
    }
  }
  return res;
}

/** After a run: never throws, never holds the run (like the highlight refresh). */
function indexForChatSoon(clientId, articles) {
  if (!ON()) return;
  indexForChat(clientId, { articles })
    .then((r) => console.log(`[OPP chat index] ${clientId}: ${r.written}/${r.signals} signals written to the chat search (${r.pieces} pieces, ${r.rewritten} rewritten, ${r.fallbackSummary} summary only${r.failed ? `, ${r.failed} failed` : ''})`))
    .catch((e) => console.error(`[OPP chat index] ${clientId} failed: ${e.message}`));
}

module.exports = { indexForChat, indexForChatSoon, pointsOf, fitPieceOf };
