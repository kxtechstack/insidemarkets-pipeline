/**
 * modules/cardQuestions.js
 *
 * "Explore Decision Intelligence" under an open card: 2 questions made FROM
 * THAT CARD, each one checked to have an answer in the client's own news.
 *
 * How it works (same for every tab):
 *   1. Read the open card (title, summary, country, companies). The client
 *      comes from the card's own row, never from the screen.
 *   2. Make a "stamp" of the card = a short code of its title + summary.
 *   3. Saved questions in public.card_questions with the SAME stamp -> use them
 *      (no AI). A card whose title or summary changed (new signals joined)
 *      has a new stamp -> new questions are made.
 *   4. New questions: ONE AI call (prompt card_questions_v1 in public.prompts)
 *      writes 4 questions about the card's topic.
 *   5. Code checks each question (no AI):
 *        - shape: ends with ?, not too short / long, does not name our client,
 *          not a copy of the card title, not the same as another question
 *        - DATA: the client's news is searched by meaning for the question;
 *          kept only when at least CARD_Q_MIN_ALL_NEWS news items are close
 *          (score >= CARD_Q_MIN_SCORE), the card's OWN news counted too
 *          (14 Dec: not counting it hid 48% of the cards; a card with one
 *          article had no question at all). So the DI chat can answer it.
 *        The checks of all questions run at the same time (14 Dec: one after
 *        another took about 6 s while the user waited).
 *   6. The best 2 are saved with the stamp. None passed -> saved as "none"
 *      (section hidden, no new AI call until the card changes).
 *      AI down / prompt missing -> nothing saved, section hidden, tried again next open.
 *
 * Route: GET /card-questions/:tab/:id  (tab = policy | sustainability | market | outlook | competitor)
 * Reply: { tab, id, questions: ["...", "..."] }   (empty list = hide the section)
 */

const crypto = require('crypto');
const { createClient } = require('@supabase/supabase-js');
const { QdrantClient } = require('@qdrant/js-client-rest');
const { callLLM } = require('./llmClient');
const { getPrompt, fillPrompt } = require('./promptStore');
const { sameStory, MODULE_IDS, TABS } = require('./similarItems');

const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY,
  { auth: { persistSession: false, autoRefreshToken: false } });
const qdrant = new QdrantClient({
  url: process.env.QDRANT_URL, apiKey: process.env.QDRANT_API_KEY, checkCompatibility: false, timeout: 20000,
});

// ── Settings (numbers only) ──────────────────────────────────────────────
const PROMPT_ID = 'card_questions_v1';
const NEWS_COLLECTION = process.env.POLICY_QDRANT_COLLECTION || 'policy_articles';
const num = (v, d) => (Number.isFinite(Number(v)) ? Number(v) : d);
const CARD_Q_SHOW = 2;                                              // questions on screen
const CARD_Q_MIN_SCORE = num(process.env.CARD_Q_MIN_SCORE, 0.6);    // how close a news item must be to the question (0.5 let in general news of the same industry)
const CARD_Q_MIN_NEWS = num(process.env.CARD_Q_MIN_NEWS, 2);        // before 14 Dec: news items needed NOT counting the card's own news (no longer used by the cards)
const CARD_Q_MIN_ALL_NEWS = num(process.env.CARD_Q_MIN_ALL_NEWS, 1); // close news items needed, the card's OWN news counted too (14 Dec)
// 14 Dec VPS: a short question against a whole article rarely reaches 0.6, even
// the card's own article that IS the answer (0.545). The card's own news counts
// from this closeness (the question is already checked to be about the card).
const CARD_Q_OWN_MIN_SCORE = num(process.env.CARD_Q_OWN_MIN_SCORE, 0.45);
const CARD_Q_MIN_ABOUT = num(process.env.CARD_Q_MIN_ABOUT, 0.4);    // how close the question must be to the CARD itself (2nd check: 0.4 keeps on-topic, drops drift)
const SUMMARY_CHARS = 1500;                                         // card text given to the AI
const Q_MIN_CHARS = 15;
const Q_MAX_WORDS = 20;

const TAB_LABELS = {
  policy: 'Policy and Risk signal',
  sustainability: 'Sustainability signal',
  market: 'Market Dynamics card',
  outlook: 'Forward Outlook trend',
  competitor: 'Competitor activity card',
};
const TABLES = {
  policy: 'policy_signals',
  sustainability: 'sustainability_signals',
  market: 'market_insights',
  outlook: 'trend_clusters',
  competitor: 'competitor_changes',
};

const firstOf = (row, cols) => { for (const c of cols) if (row && row[c]) return String(row[c]); return ''; };
const plain = (t) => String(t || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
const stampOf = (title, summary) => crypto.createHash('sha1').update(`${title}\n${summary}`).digest('hex').slice(0, 16);

/**
 * The news the card itself is made of. A question must be answered by OTHER
 * news too, so the DI chat has more to say than the card already says.
 * (ids as the search index has them: article_id, or the point id for Competitive Radar)
 */
async function ownArticlesOf(tab, row) {
  const own = new Set();
  try {
    if (tab === 'policy' || tab === 'sustainability') {
      if (row.article_id) own.add(String(row.article_id));
    } else if (tab === 'competitor') {
      own.add(String(row.id));
    } else if (tab === 'market') {
      const { data } = await supabase.from('market_dynamics_signals').select('article_id').eq('insight_id', row.id).limit(500);
      (data || []).forEach((r) => r.article_id && own.add(String(r.article_id)));
    } else if (tab === 'outlook') {
      const { data: m } = await supabase.from('trend_membership').select('signal_id').eq('trend_id', row.id).limit(500);
      const ids = (m || []).map((r) => r.signal_id);
      for (let k = 0; k < ids.length; k += 100) {
        const { data } = await supabase.from('trend_signals').select('article_id').in('id', ids.slice(k, k + 100));
        (data || []).forEach((r) => r.article_id && own.add(String(r.article_id)));
      }
    }
  } catch (e) { /* not known: nothing is left out of the count */ }
  return own;
}

/** A card's title and summary, as the AI and the stamp see them. */
function cardTextOf(row) {
  return {
    title: firstOf(row, ['signal_title', 'title', 'insight_title', 'name', 'headline']).trim(),
    summary: firstOf(row, ['summary', 'writeup', 'description', 'insight_text', 'chat_text']).trim(),
  };
}

/** The open card as the AI and the stamp see it. */
async function readCard(tab, id) {
  const { data: row, error } = await supabase.from(TABLES[tab]).select('*').eq('id', id).maybeSingle();
  if (error) throw new Error(`${TABLES[tab]}: ${error.message}`);
  if (!row) return null;
  const { title, summary } = cardTextOf(row);
  return {
    clientId: String(row.client_id),
    ownArticles: await ownArticlesOf(tab, row),
    title,
    summary,
    country: firstOf(row, ['country', 'region']),
    companies: firstOf(row, ['organization', 'competitor_name', 'company']),
    stamp: stampOf(title, summary),
  };
}

async function clientName(clientId) {
  const { data } = await supabase.schema('admin').from('clients').select('company_name').eq('id', clientId).maybeSingle();
  return (data && data.company_name) || '';
}

// ── Saved questions ──────────────────────────────────────────────────────
async function readSaved(tab, id) {
  const { data, error } = await supabase.from('card_questions').select('*').eq('tab', tab).eq('item_id', String(id)).maybeSingle();
  if (error) throw new Error(`card_questions: ${error.message}`);
  return data;
}
/**
 * The saved questions of many cards of one tab at once (no AI): Map item_id -> { stamp, questions }.
 * Used by the DI chat's starter questions (dynamicRag/starterQuestions.js).
 */
async function readSavedMany(tab, ids) {
  const out = new Map();
  for (let k = 0; k < ids.length; k += 100) {
    const { data, error } = await supabase.from('card_questions').select('item_id, stamp, questions')
      .eq('tab', tab).in('item_id', ids.slice(k, k + 100).map(String));
    if (error) throw new Error(`card_questions: ${error.message}`);
    (data || []).forEach((r) => out.set(String(r.item_id), { stamp: r.stamp, questions: Array.isArray(r.questions) ? r.questions : [] }));
  }
  return out;
}

async function save(tab, id, card, questions) {
  const { error } = await supabase.from('card_questions').upsert({
    tab, item_id: String(id), client_id: card.clientId, stamp: card.stamp,
    questions, updated_at: new Date().toISOString(),
  }, { onConflict: 'tab,item_id' });
  if (error) console.error(`[CardQuestions] could not save questions: ${error.message}`);
}

// ── The AI writes candidate questions ────────────────────────────────────
function readQuestions(reply) {
  const text = String(reply || '');
  const a = text.indexOf('{'); const b = text.lastIndexOf('}');
  if (a >= 0 && b > a) {
    try {
      const obj = JSON.parse(text.slice(a, b + 1));
      if (obj && Array.isArray(obj.questions)) return obj.questions.map((q) => String(q || '').trim());
    } catch (e) { /* below */ }
  }
  // not clean JSON: take every quoted text that ends with ?
  return [...text.matchAll(/"([^"]{10,200}\?)"/g)].map((m) => m[1].trim());
}

async function writeCandidates(tab, card, client) {
  const template = await getPrompt(PROMPT_ID);
  if (!template) return { failed: `prompt ${PROMPT_ID} missing or switched off` };
  const prompt = fillPrompt(template, {
    tab_label: TAB_LABELS[tab],
    title: card.title,
    summary: card.summary.slice(0, SUMMARY_CHARS),
    country: card.country || 'not given',
    companies: card.companies || 'not given',
    client: client || 'the reader company',
  });
  try {
    const reply = await callLLM([{ role: 'user', content: prompt }], { temperature: 0.3, max_tokens: 400, timeout: 30000, maxRetries: 2 });
    return { questions: readQuestions(reply) };
  } catch (e) {
    return { failed: `AI call failed: ${e.message}` };
  }
}

// ── Code checks ──────────────────────────────────────────────────────────
function shapeProblem(q, card, client, kept) {
  const words = q.split(/\s+/).filter(Boolean);
  if (q.length < Q_MIN_CHARS || !q.endsWith('?')) return 'not a full question';
  if (words.length > Q_MAX_WORDS) return 'too long';
  // the client's first name word (4+ letters), e.g. "lumiere" for Lumière Beauty Group
  const clientWord = plain(client).split(/[^a-z0-9]+/).find((w) => w.length >= 4);
  if (clientWord && new RegExp(`\\b${clientWord}\\b`).test(plain(q))) return 'names our own client';
  if (sameStory(q.replace(/\?$/, ''), card.title) && plain(q).includes(plain(card.title).slice(0, 25))) return 'copies the card title';
  if (kept.some((k) => sameStory(k, q))) return 'same as another question';
  return null;
}

let embedFn = null;
async function embed(text) {
  if (!embedFn) {
    // the same model the news pipeline used to save the news
    embedFn = require('./llmRelevanceProcessor').embedText;
  }
  return embedFn(text);
}

const dot = (a, b) => { let s = 0; for (let i = 0; i < a.length; i++) s += a[i] * b[i]; return s; };   // vectors are normalised -> closeness

/** How many different news items of this client are close to the question (its vector). */
async function newsFor(vector, clientId, ownArticles = new Set()) {
  const hits = await qdrant.search(NEWS_COLLECTION, {
    vector, limit: 30, with_payload: true,
    filter: { must: [
      { key: 'client_id', match: { value: clientId } },
      { key: 'module_id', match: { any: Object.values(MODULE_IDS) } },
    ] },
  });
  const close = new Set();
  let best = 0;
  for (const h of hits) {
    if (h.score < CARD_Q_MIN_SCORE) continue;
    const key = String((h.payload && h.payload.article_id) || h.id);
    if (ownArticles.has(key)) continue;   // the card's own news does not count
    close.add(key);
    best = Math.max(best, h.score);
  }
  return { count: close.size, best };
}

/** The best closeness of the card's OWN news to the question (0 when none is known). */
async function ownNewsScore(vector, clientId, ownArticles) {
  const own = [...(ownArticles || [])];
  if (!own.length) return 0;
  const base = { key: 'client_id', match: { value: clientId } };
  // policy / sustainability / market / outlook: article ids; Competitive Radar: the point ids
  let hits = await qdrant.search(NEWS_COLLECTION, { vector, limit: 5, filter: { must: [base, { key: 'article_id', match: { any: own } }] } }).catch(() => []);
  if (!hits.length) hits = await qdrant.search(NEWS_COLLECTION, { vector, limit: 5, filter: { must: [base, { has_id: own }] } }).catch(() => []);
  return hits.reduce((m, h) => Math.max(m, h.score || 0), 0);
}

/**
 * Make, check and pick the questions for one card.
 * @returns { questions, checked: [{ q, kept, why, count, best }], failed? }
 */
async function makeQuestions(tab, card) {
  const client = await clientName(card.clientId);
  const made = await writeCandidates(tab, card, client);
  if (made.failed) return { questions: [], checked: [], failed: made.failed };
  // the card as text, and its title alone: a long or odd summary can hide what the card is about
  const [cardVec, titleVec] = await Promise.all([embed(`${card.title}. ${card.summary.slice(0, 600)}`), embed(card.title)]);
  // every question looked up at the same time (an error stops the whole card, as before: nothing is saved)
  const looks = await Promise.all(made.questions.map(async (q) => {
    const qVec = await embed(q);
    const about = Math.max(dot(qVec, cardVec), dot(qVec, titleVec));
    // the news search only for a question about this card; the card's own news counts too
    const [news, own] = about >= CARD_Q_MIN_ABOUT
      ? await Promise.all([newsFor(qVec, card.clientId), ownNewsScore(qVec, card.clientId, card.ownArticles)])
      : [null, 0];
    return { q, about, news, own };
  }));
  return pickQuestions(looks, card, client);
}

/**
 * The checks and the pick, from the looked-up closeness and news (no database, no AI).
 * @param looks [{ q, about, news: { count, best } | null, own }] in the AI's order
 *   own = the best closeness of the card's own news (counted from CARD_Q_OWN_MIN_SCORE)
 */
function pickQuestions(looks, card, client) {
  const checked = [];
  const passed = [];
  for (const { q, about, news: found, own = 0 } of looks) {
    const why = shapeProblem(q, card, client, passed.map((p) => p.q));
    if (why) { checked.push({ q, kept: false, why }); continue; }
    // 1st check: the question must be about THIS card (the AI sometimes drifts to another topic)
    if (about < CARD_Q_MIN_ABOUT || !found) { checked.push({ q, kept: false, why: 'not about this card', about }); continue; }
    // the card's own news below the general bar but above CARD_Q_OWN_MIN_SCORE counts once more
    const ownExtra = own >= CARD_Q_OWN_MIN_SCORE && own < CARD_Q_MIN_SCORE ? 1 : 0;
    const news = { count: found.count + ownExtra, best: Math.max(found.best, own >= CARD_Q_OWN_MIN_SCORE ? own : 0), own };
    // 2nd check: the client's news must hold the answer
    if (news.count < CARD_Q_MIN_ALL_NEWS) {
      checked.push({ q, kept: false, why: `only ${news.count} close news item(s) in the data (the card's own news counted)`, about, ...news });
      continue;
    }
    passed.push({ q, about, ...news });
    checked.push({ q, kept: true, about, ...news });
  }
  // best first: closest to the card + best answered by the data
  // (the count is not used to rank: most topics fill all 30 places)
  passed.sort((x, y) => (y.about + y.best) - (x.about + x.best));
  const questions = passed.slice(0, CARD_Q_SHOW).map((p) => p.q);
  for (const c of checked) if (c.kept && !questions.includes(c.q)) { c.kept = false; c.why = 'more than 2 passed'; }
  return { questions, checked };
}

// one card being made at a time (two people opening it together -> one AI call)
const making = new Map();

/** @returns { notFound } or { clientId, questions, from: 'saved' | 'new', failed? } */
async function questionsForCard(tab, id, { fresh = false } = {}) {
  if (!TABLES[tab]) throw new Error(`unknown tab "${tab}" (use ${TABS.join(', ')})`);
  const card = await readCard(tab, id);
  if (!card) return { notFound: true };
  const saved = fresh ? null : await readSaved(tab, id);
  if (saved && saved.stamp === card.stamp) {
    return { clientId: card.clientId, questions: Array.isArray(saved.questions) ? saved.questions : [], from: 'saved' };
  }
  const key = `${tab}:${id}:${card.stamp}`;
  if (!making.has(key)) {
    making.set(key, (async () => {
      const r = await makeQuestions(tab, card);
      if (!r.failed) await save(tab, id, card, r.questions);   // [] is saved too: no new AI call until the card changes
      return r;
    })().finally(() => making.delete(key)));
  }
  const r = await making.get(key);
  return { clientId: card.clientId, questions: r.questions, from: 'new', failed: r.failed || null, checked: r.checked };
}

function registerCardQuestionsRoute(app) {
  const { whoIsAsking } = require('./dynamicRag/chatAccess');
  app.get('/card-questions/:tab/:id', async (req, res) => {
    const { tab, id } = req.params;
    if (!TABLES[tab]) return res.status(400).json({ error: `Unknown tab. Use one of: ${TABS.join(', ')}` });
    try {
      const who = await whoIsAsking(req);
      const r = await questionsForCard(tab, id);
      if (r.notFound || (who.clientId && who.clientId !== r.clientId)) return res.status(404).json({ error: 'Item not found' });
      if (r.failed) console.error(`[CardQuestions] ${tab} ${id}: ${r.failed}`);
      return res.json({ tab, id, questions: r.questions });
    } catch (err) {
      if (err && err.httpStatus) return res.status(err.httpStatus).json({ error: err.message, code: err.code });
      console.error('[CardQuestions] Error:', err.message);
      return res.status(200).json({ tab, id, questions: [] });   // never break the card: the section is hidden
    }
  });
  console.log('[CardQuestions] GET /card-questions/:tab/:id ready');
}

module.exports = {
  registerCardQuestionsRoute, questionsForCard, readQuestions, CARD_Q_MIN_SCORE, CARD_Q_MIN_NEWS, CARD_Q_MIN_ALL_NEWS, CARD_Q_MIN_ABOUT, CARD_Q_OWN_MIN_SCORE,
  pickQuestions,                                // the checks and the pick (tests)
  readCard,                                     // the open card (scripts/checkCardNews.js)
  TABLES, cardTextOf, stampOf, readSavedMany,   // used by the DI chat's starter questions
  embed, newsFor,                               // used by the DI chat's suggested next questions (the same data check)
};
