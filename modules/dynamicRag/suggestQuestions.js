/**
 * modules/dynamicRag/suggestQuestions.js
 *
 * 2–3 suggested next questions under a reply of the DI chat (14 Dec, Sneha):
 * "for each greeting or dead-end question and each and every answer we have
 * to show some suggestions, based on the previous questions and answers, and
 * the answer should definitely be in the database".
 *
 *   GET /dynamic-rag/conversations/:id/suggestions?requestId=...  (route in chatHistory.js)
 *   -> { questions: [{ question, kind: 'answer' | 'starter' }] }
 *
 * The dashboard asks for them AFTER the reply is shown, so the reply is never
 * slower. They are saved with the reply (payload.suggestions): asking again,
 * or reopening the chat, gives the same ones with no AI call.
 *
 * After a real ANSWER:
 *   1. ONE AI call (prompt SUGGEST_PROMPT_ID in public.prompts) gets the
 *      questions asked in this chat, the answer's parts and the client's
 *      company names, and writes a few candidate next questions.
 *   2. Code checks each one (no AI):
 *        - shape: a full question, not too short or long;
 *        - not a question already asked in this chat, not the same as another one;
 *        - names and numbers only from this chat, the answer and the client's
 *          own company list (the same check as Step 4);
 *        - DATA: the client's news really has the answer (enough close news
 *          items, as the card questions), or a client document has a close
 *          piece (when DR_CUSTOM_SOURCES=on), or SEC has the numbers asked
 *          for a company named (when DR_SEC_SOURCES=on).
 *   3. The best SUGGEST_SHOW are kept. Fewer than SUGGEST_MIN_SHOW passed:
 *      starter questions fill up (they are checked against the data too).
 * After anything else (a greeting, a question asked back, a refusal,
 * nothing found, a reply about the answer): SUGGEST_SHOW starter questions
 * (starterQuestions.js) not already asked in this chat.
 * Any failure: no suggestions (or starters only). Never an error, never a
 * change to the reply.
 */

'use strict';

const {
  SUGGEST_PROMPT_ID, SUGGEST_SHOW, SUGGEST_MIN_SHOW, SUGGEST_TIMEOUT_MS, SUGGEST_MIN_CHARS, SUGGEST_MAX_WORDS,
  SUGGEST_MIN_NEWS, SUGGEST_TURNS, CUSTOM_SOURCES_ON, SEC_SOURCES_ON, CUSTOM_MIN_MEANING,
} = require('./chatConfig');
const { turnsFrom, checkRewrite } = require('./followUp');
const answerParts = require('./followUpAnswer');
const { starterQuestions } = require('./starterQuestions');
// 14 Dec (Sneha): the suggestions under a reply follow the library's rules for
// MAJOR questions: no small-fact question, an ordinary small-letter word is fine
const { SMALL_FACT_START, smallLetterWords } = require('./libraryQuestions');

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const plain = (t) => String(t || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase()
  .replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const cut = (t, n) => { const s = String(t || '').replace(/\s+/g, ' ').trim(); return s.length > n ? `${s.slice(0, n - 3)}...` : s; };

// ── The table (tests give a fake store) ──────────────────────────────────
let supabase = null;
function realStore() {
  if (!supabase) {
    const { createClient } = require('@supabase/supabase-js');
    supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY);
  }
  return {
    // the newest messages of ONE chat of ONE user of ONE client (none = not theirs)
    async messages(conversationId, clientId, userId, limit) {
      const { data, error } = await supabase.from('dr_messages')
        .select('id, request_id, role, content, created_at, status:payload->>status, summary:payload->>summary, turn:payload->turn, ' +
          'sections:payload->sections, sources:payload->sources, confidence:payload->confidence, suggestions:payload->suggestions')
        .eq('conversation_id', conversationId).eq('client_id', clientId).eq('user_id', userId)
        .order('created_at', { ascending: false }).limit(limit);
      if (error) throw new Error(`reading the chat failed: ${error.message}`);
      return data || [];
    },
    // payload.suggestions of one reply (the rest of the payload is kept)
    async saveSuggestions(messageId, clientId, userId, suggestions) {
      const { data, error } = await supabase.from('dr_messages').select('payload')
        .eq('id', messageId).eq('client_id', clientId).eq('user_id', userId).maybeSingle();
      if (error || !data) throw new Error(`reading the reply failed: ${error ? error.message : 'not found'}`);
      const payload = { ...(data.payload || {}), suggestions, suggestions_at: new Date().toISOString() };
      const { error: e2 } = await supabase.from('dr_messages').update({ payload })
        .eq('id', messageId).eq('client_id', clientId).eq('user_id', userId);
      if (e2) throw new Error(`saving the suggestions failed: ${e2.message}`);
    },
  };
}
let store = null;
/** Tests: a fake store; null = the real table. */
function useSuggestStore(s) { store = s; }
const db = () => store || realStore();

// ── The real helpers (tests give fakes through deps) ─────────────────────
function realDeps() {
  return {
    getPrompt: (id) => require('../promptStore').getPrompt(id),
    askAI: (messages) => require('../llmClient').callLLM(messages, { temperature: 0.3, max_tokens: 500, timeout: SUGGEST_TIMEOUT_MS, maxRetries: 2 }),
    isCommon: (w) => require('./runWorkflow').isCommonWord(w),
    loadClient: (id) => require('./preprocessQuery').loadClient(id),
    starters: (clientId) => starterQuestions(clientId, 'library'),
    // how many different news items of the client are close to the question
    async newsFor(question, clientId) {
      const cq = require('../cardQuestions');
      return cq.newsFor(await cq.embed(question), clientId);
    },
    // the best meaning score of a client document piece (null = none)
    async docsFor(question, clientId) {
      const { searchCustomSources } = require('../customSources/searchCustomSources');
      const r = await searchCustomSources({ question, clientId, limit: 3 });
      const best = Math.max(0, ...r.results.map((x) => x.meaningScore || 0));
      return best || null;
    },
    // SEC: a company named in the question with stored numbers for what it asks
    async secFor(question, names) {
      const sec = require('./secSources');
      const metrics = sec.metricsOf([question]);
      if (!metrics.length || !names.length) return false;
      const found = await sec.findCompanies(names);
      const tickers = found.found.map((f) => f.company.ticker).filter(Boolean);
      if (!tickers.length) return false;
      const { rows } = await sec.readNumbers({ tickers, metrics });
      return rows.length > 0;
    },
  };
}

// ── Reading the AI reply ─────────────────────────────────────────────────
function readSuggestions(reply) {
  const text = String(reply || '');
  const a = text.indexOf('{'); const b = text.lastIndexOf('}');
  if (a >= 0 && b > a) {
    try {
      const obj = JSON.parse(text.slice(a, b + 1));
      if (obj && Array.isArray(obj.questions)) return obj.questions.filter((q) => typeof q === 'string').map((q) => q.trim());
    } catch (e) { /* below */ }
  }
  return [...text.matchAll(/"([^"]{10,200}\?)"/g)].map((m) => m[1].trim());
}

// ── What the AI is given ─────────────────────────────────────────────────
function aiMessage(turns, latest, parts, clientName, companies) {
  const lines = ['Questions asked in this chat, oldest first:'];
  turns.forEach((t, i) => lines.push(`${i + 1}. ${t.state && t.state.question && t.state.question !== t.typed ? `${t.typed} (understood as: ${t.state.question})` : t.typed}`));
  lines.push('', `Latest question: ${(latest.state && latest.state.question) || latest.typed}`);
  lines.push('', 'Parts of the answer, as the user sees them:', answerParts.partsText(parts));
  if (clientName) lines.push('', `Reader company: ${clientName}`);
  if (companies.length) lines.push(`Known companies: ${companies.join(', ')}`);
  return lines.join('\n');
}

// ── The checks (no AI) ───────────────────────────────────────────────────
const askedIn = (turns) => turns.flatMap((t) => [t.typed, t.state && t.state.question]).filter(Boolean);

function shapeProblem(q) {
  const words = q.split(/\s+/).filter(Boolean);
  if (q.length < SUGGEST_MIN_CHARS || !q.endsWith('?')) return 'not a full question';
  if (words.length > SUGGEST_MAX_WORDS) return 'too long';
  if (SMALL_FACT_START.test(q)) return 'a small-fact question (one number, date or amount)';
  return null;
}

// Two questions are the same when they share nearly all their content words.
// (Not "the same story" of two news titles: two questions about the same
// company are NOT the same question: "What is Berger doing?" and "Where is
// Berger building new plants?".) Question and joining words do not count
// (small grammar set).
const QUESTION_WORDS = new Set(['what', 'which', 'who', 'whom', 'whose', 'where', 'when', 'why', 'how', 'is', 'are', 'was', 'were',
  'be', 'been', 'did', 'does', 'do', 'has', 'have', 'had', 'can', 'could', 'will', 'would', 'should', 'the', 'a', 'an', 'of', 'in',
  'on', 'for', 'to', 'about', 'and', 'or', 'with', 'by', 'from', 'at', 'this', 'that', 'these', 'those', 'its', 'their', 'there',
  'any', 'tell', 'me', 'more', 'give', 'show', 'please', 'all', 'our', 'we', 'us', 'my']);
const stemOf = (w) => (w.length > 4 && w.endsWith('ies') ? `${w.slice(0, -3)}y` : w.length > 3 && w.endsWith('s') && !w.endsWith('ss') ? w.slice(0, -1) : w);
const contentWords = (t) => new Set(plain(t).split(' ').filter((w) => w && !QUESTION_WORDS.has(w)).map(stemOf));
const SAME_QUESTION_SHARE = 0.75;
function sameQuestion(a, b) {
  const A = contentWords(a); const B = contentWords(b);
  if (!A.size || !B.size) return plain(a) === plain(b);
  let shared = 0;
  A.forEach((w) => { if (B.has(w)) shared += 1; });
  return shared / Math.max(A.size, B.size) >= SAME_QUESTION_SHARE;
}
function sameAsAny(q, list) {
  return list.some((x) => sameQuestion(x, q));
}

// The text the names and numbers of a suggestion may come from
function allowedText(turns, latest, parts, companyKeys, industry) {
  const sourceTitles = ((latest.answer && latest.answer.sources) || []).map((s) => s && (s.title || s.name)).filter(Boolean);
  const states = turns.map((t) => t.state).filter(Boolean)
    .flatMap((s) => [s.question, ...(s.companies || []), ...(s.places || []), ...(s.industries || []), ...(s.products || []), ...(s.topics || []), ...(s.metrics || []), ...(s.time || [])]);
  return [...askedIn(turns), ...states, ...parts.map((p) => p.text), ...sourceTitles, ...companyKeys, industry]
    .filter((x) => typeof x === 'string' && x.trim()).join(' ');
}

/** Does the data hold an answer? { ok, why, score } */
async function dataFor(q, clientId, names, deps) {
  try {
    const news = await deps.newsFor(q, clientId);
    if (news && news.count >= SUGGEST_MIN_NEWS) return { ok: true, why: `${news.count} close news items`, score: news.best || 0 };
    if (CUSTOM_SOURCES_ON) {
      const doc = await deps.docsFor(q, clientId).catch(() => null);
      if (doc && doc >= CUSTOM_MIN_MEANING) return { ok: true, why: 'a close piece of a client document', score: doc };
    }
    if (SEC_SOURCES_ON) {
      const inQ = names.filter((n) => plain(q).includes(plain(n)));
      const sec = await deps.secFor(q, inQ).catch(() => false);
      if (sec) return { ok: true, why: 'SEC numbers for a company named', score: 0.5 };
    }
    return { ok: false, why: `only ${news ? news.count : 0} close news item(s), no document or SEC numbers` };
  } catch (e) {
    return { ok: false, why: `the data could not be checked (${e.message})` };
  }
}

/**
 * Starter questions not already asked (and not already kept).
 * 14 Dec (Sneha): after "hi" and then "thanks" the same 3 came twice. So the
 * ones already SUGGESTED in this chat are left out too, and the list is read
 * from a different place for each reply (offset = the number of questions so
 * far). Only when every starter was already suggested may they come again.
 */
async function startersFor(clientId, notThese, n, deps, { shownBefore = [], offset = 0 } = {}) {
  if (n <= 0) return [];
  let list = [];
  try { list = await deps.starters(clientId); } catch (e) { list = []; }
  const qs = list.map((s) => s && s.question).filter(Boolean);
  if (!qs.length) return [];
  const start = offset % qs.length;
  const turned = [...qs.slice(start), ...qs.slice(0, start)];
  const out = [];
  for (const avoidShown of [true, false]) {
    for (const q of turned) {
      if (out.length >= n) break;
      if (sameAsAny(q, [...notThese, ...out]) || (avoidShown && sameAsAny(q, shownBefore))) continue;
      out.push(q);
    }
  }
  return out;
}

/**
 * The suggestions for one reply. Never throws for a problem of the AI or the data.
 * @returns { questions: [{ question, kind }], from: 'saved' | 'new', checked, why }
 */
async function suggestionsFor(who, conversationId, requestId, deps = {}) {
  const d = { ...realDeps(), ...deps };
  const none = (why) => ({ questions: [], from: 'new', checked: [], why });
  if (!who || !who.clientId || !who.userId) return none('no login');
  if (!UUID.test(String(conversationId || '')) || !String(requestId || '').trim()) return none('no chat or reply named');

  const rows = await db().messages(String(conversationId), who.clientId, who.userId, SUGGEST_TURNS * 2 + 6);
  const reply = rows.find((r) => r.request_id === requestId && r.role === 'assistant');
  if (!reply) return none('the reply is not in this chat (or not saved yet)');
  if (Array.isArray(reply.suggestions)) return { questions: reply.suggestions, from: 'saved', checked: [], why: 'saved before' };

  // the turns of the chat up to this reply (oldest first), the replied one last
  const upTo = rows.filter((r) => r.created_at <= reply.created_at);
  const turns = turnsFrom(upTo, null).slice(-SUGGEST_TURNS);
  const latest = turns.find((t) => t.request_id === requestId);
  if (!latest) return none('the question of this reply was not found');
  const asked = askedIn(turns);
  // suggestions already shown under earlier replies of this chat
  const shownBefore = upTo.filter((r) => r.role === 'assistant' && r.id !== reply.id && Array.isArray(r.suggestions))
    .flatMap((r) => r.suggestions.map((x) => x && x.question)).filter(Boolean);
  const starterOpts = { shownBefore, offset: upTo.filter((r) => r.role === 'user').length };
  const realAnswer = latest.status === 'answered' && latest.answer && !(latest.state && latest.state.about_answer);

  const finish = async (questions, why, checked = [], save = true) => {
    if (save) {
      try { await db().saveSuggestions(reply.id, who.clientId, who.userId, questions); } catch (e) {
        console.warn(`[DynamicRAG] suggestions not saved: ${e.message}`);
      }
    }
    return { questions, from: 'new', checked, why };
  };

  if (!realAnswer) {
    const qs = await startersFor(who.clientId, asked, SUGGEST_SHOW, d, starterOpts);
    return finish(qs.map((question) => ({ question, kind: 'starter' })), `not an answer (${latest.status || 'reply'}): starter questions`, [], qs.length > 0);
  }

  // ── After an answer: the AI writes, code checks ──
  let client = { names: [], companies: [], industry: null };
  try { client = await d.loadClient(who.clientId); } catch (e) { /* no names: the names check is only stricter */ }
  const own = (client.companies || []).find((c) => c.kind === 'own company');
  const companyNames = (client.companies || []).map((c) => c.name).filter(Boolean);
  const companyKeys = client.names || companyNames;
  const parts = answerParts.partsOf(latest.answer);
  const turnNames = turns.flatMap((t) => (t.state ? [...(t.state.companies || []), ...(t.state.places || [])] : []));

  let candidates = [];
  let aiFailed = null;
  try {
    const prompt = await d.getPrompt(SUGGEST_PROMPT_ID);
    if (!prompt) aiFailed = `the prompt ${SUGGEST_PROMPT_ID} is missing or switched off`;
    else {
      const replyText = await d.askAI([{ role: 'system', content: prompt }, { role: 'user', content: aiMessage(turns, latest, parts, own && own.name, companyNames) }]);
      candidates = readSuggestions(replyText);
      if (!candidates.length) aiFailed = `the AI reply could not be used: ${cut(replyText, 200)}`;
    }
  } catch (e) {
    aiFailed = `the AI call failed (${e.message})`;
  }

  const allowed = allowedText(turns, latest, parts, companyKeys, client.industry || '');
  const names = [...new Set([...companyKeys, ...turnNames])];
  const checked = [];
  const passed = [];
  for (const raw of candidates) {
    let q = String(raw || '').replace(/\s+/g, ' ').trim();
    // the AI sometimes copies the words of the prompt: "the reader company" -> its name
    if (own && own.name) q = q.replace(/\b(the )?reader company\b/gi, own.name);
    const shape = shapeProblem(q);
    if (shape) { checked.push({ q, kept: false, why: shape }); continue; }
    if (sameAsAny(q, asked)) { checked.push({ q, kept: false, why: 'already asked in this chat' }); continue; }
    if (sameAsAny(q, passed.map((p) => p.q))) { checked.push({ q, kept: false, why: 'the same as another suggestion' }); continue; }
    const small = smallLetterWords(q);
    const nameCheck = checkRewrite('', q, allowed, [], { isCommon: (w) => small.has(String(w).toLowerCase()) || d.isCommon(w) });
    if (!nameCheck.ok) { checked.push({ q, kept: false, why: nameCheck.problems.join('; ') }); continue; }
    const data = await dataFor(q, who.clientId, names, d);
    if (!data.ok) { checked.push({ q, kept: false, why: data.why }); continue; }
    passed.push({ q, score: data.score, why: data.why });
    checked.push({ q, kept: true, why: data.why });
  }
  // the AI's order is kept among those the data answers about as well
  const kept = passed.slice(0, SUGGEST_SHOW).map((p) => ({ question: p.q, kind: 'answer' }));
  for (const c of checked) if (c.kept && !kept.some((k) => k.question === c.q)) { c.kept = false; c.why = `more than ${SUGGEST_SHOW} passed`; }

  let fill = [];
  if (kept.length < SUGGEST_MIN_SHOW) {
    fill = (await startersFor(who.clientId, [...asked, ...kept.map((k) => k.question)], SUGGEST_SHOW - kept.length, d, starterOpts))
      .map((question) => ({ question, kind: 'starter' }));
  }
  const questions = [...kept, ...fill];
  // an AI that is down is tried again next time (nothing saved); a used AI reply is saved
  return finish(questions, aiFailed || `${kept.length} from the answer, ${fill.length} starter`, checked, !aiFailed && questions.length > 0);
}

// one reply at a time (the screen asking twice -> one AI call)
const making = new Map();
async function suggestionsForOnce(who, conversationId, requestId, deps) {
  const key = `${who && who.userId}:${conversationId}:${requestId}`;
  if (!making.has(key)) making.set(key, suggestionsFor(who, conversationId, requestId, deps).finally(() => making.delete(key)));
  return making.get(key);
}

module.exports = { suggestionsFor: suggestionsForOnce, useSuggestStore, readSuggestions, aiMessage, sameQuestion };
