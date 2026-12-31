/**
 * modules/dynamicRag/followUp.js
 *
 * STEP 4 of the manager's doc: "Conversation context resolution".
 * (11 Dec 2026, plan: project doc chatFollowUpPlan.md)
 *
 * Job: a message that leans on an earlier question of the SAME chat is
 * written again as one full question, so every later step works on a
 * question that can be understood alone:
 *
 *   "What is Berger doing?"         then  "and Kansai?"
 *        -> "What is Kansai Nerolac doing?"
 *   "Paint trends in India"         then  "only last 3 months"
 *        -> "Paint trends in India in the last 3 months"
 *   chat asked back "What should I look at?..."  then  "paints"
 *        -> the first question, about paints
 *
 * Safety (Sneha: "it must not break any existing thing"):
 *   - OFF unless the .env has DR_FOLLOW_UPS=on. Off = this file is never
 *     used and the chat is exactly as before (followUpStep returns what it got).
 *   - A NEW chat: nothing is read, no AI call, the question is unchanged.
 *   - Only the user's OWN chat is read (client + user + chat id), and only
 *     the last FOLLOW_UP_TURNS questions, each as a small summary (never
 *     whole answers, never anything pasted into a search).
 *   - The AI only PROPOSES the full question. Code checks it:
 *       every meaningful word the user typed is still in it, and
 *       every new name, place or number comes from the earlier turns
 *       (or the client company names Step 2 found in the message).
 *     A failed, slow, broken or refused rewrite = the message is used AS
 *     TYPED (exactly as before Step 4 existed). Never an error for the user.
 *   - Unclear ("and that one?" after two companies) = one question back.
 *
 * Stage 2 (11 Dec): questions about the LATEST answer itself. The AI is
 * also shown that answer's points (short, numbered as on screen) and says
 * which kind the message is:
 *   new_question  (Stage 1, as above)
 *   more          "explain point 2"      -> a full question about that point (normal chat)
 *   source        "where is that from?"  -> followUpAnswer.js: its sources (no search, no AI)
 *   reword        "make it shorter"      -> followUpAnswer.js: said differently (1 AI call, checked)
 * Anything else, or a kind that cannot be done, is a new question (Stage 1).
 *
 * The AI instruction is the row FOLLOW_UP_PROMPT_ID of the prompts table
 * (no prompt text in the code).
 */

const { createClient } = require('@supabase/supabase-js');
const {
  FOLLOW_UP_PROMPT_ID, FOLLOW_UP_TURNS, FOLLOW_UP_REPLY_CHARS, FOLLOW_UP_TIMEOUT_MS,
  FOLLOW_UP_UNCLEAR_MESSAGE, MAX_QUESTION_CHARS, FOLLOW_UP_TEXT,
} = require('./chatConfig');
const answerParts = require('./followUpAnswer');
const { standardPlace, isCountry } = require('../placeNames');

// ── The table (tests give a fake store) ──────────────────────────────────
let supabase = null;
function realStore() {
  if (!supabase) supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY);
  return {
    // The newest messages of ONE chat of ONE user of ONE client: the saved
    // parts of each answer (summary, points with their source numbers,
    // sources). Only the LATEST answer's parts are ever shown to the AI.
    async earlierMessages(conversationId, clientId, userId, limit) {
      const { data, error } = await supabase.from('dr_messages')
        .select('request_id, role, content, created_at, status:payload->>status, summary:payload->>summary, turn:payload->turn, ' +
          'sections:payload->sections, sources:payload->sources, confidence:payload->confidence')
        .eq('conversation_id', conversationId).eq('client_id', clientId).eq('user_id', userId)
        .order('created_at', { ascending: false }).limit(limit);
      if (error) throw new Error(`reading the earlier messages failed: ${error.message}`);
      return data || [];
    },
  };
}
let store = null;
/** Tests: a fake store; null = the real table. */
function useFollowUpStore(s) { store = s; }
const db = () => store || realStore();

// ── Small text helpers (no AI, no database: easy to test) ────────────────
const plain = (t) => String(t || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase()
  .replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const wordsOf = (t) => plain(t).split(' ').filter(Boolean);
// "companies" = "company", "brands" = "brand" (only to compare words)
const base = (w) => (w.length > 4 && w.endsWith('ies') ? `${w.slice(0, -3)}y` : w.length > 3 && w.endsWith('s') && !w.endsWith('ss') ? w.slice(0, -1) : w);
// Words that only point back or join (small grammar set): the full question
// may replace them by what they point to ("and Kansai?" -> "What is Kansai
// Nerolac doing?", "compare them" -> "compare Saudi Arabia and UAE").
const POINTING_WORDS = new Set([
  'and', 'also', 'too', 'plus', 'what', 'about', 'how', 'same', 'again', 'now', 'then', 'next', 'instead', 'rather',
  'it', 'its', 'they', 'them', 'their', 'theirs', 'this', 'that', 'these', 'those', 'there', 'here', 'one', 'ones',
  'the', 'a', 'an', 'of', 'for', 'in', 'on', 'to', 'do', 'does', 'please', 'pls', 'ok', 'okay', 'so', 'just', 'is', 'are',
  'add', 'remove', 'drop', 'only', 'show', 'give', 'tell', 'me',
  // Stage 2: words that point at a place in the answer or ask for more
  // ("explain point 2" -> "Tell me more about the Rocland acquisition")
  'explain', 'elaborate', 'expand', 'more', 'detail', 'details', 'point', 'points', 'part', 'row', 'item', 'line',
  'first', 'second', 'third', 'last', 'above', 'previous', 'earlier', 'answer',
  // "give in a table all 3", "compare both" (11 Dec VPS)
  'all', 'both', 'each', 'every',
]);
// 23 Dec: a message that is a whole question on its own (small grammar sets)
const QUESTION_WORDS = new Set(['what', 'who', 'whom', 'whose', 'which', 'where', 'when', 'why', 'how', 'is', 'are', 'was', 'were', 'do', 'does', 'did', 'can', 'could', 'should', 'will', 'would', 'has', 'have']);
const BACK_WORDS = new Set([
  'it', 'its', 'they', 'them', 'their', 'theirs', 'this', 'that', 'these', 'those', 'he', 'she', 'his', 'her', 'him',
  'same', 'also', 'too', 'else', 'instead', 'rather', 'other', 'others', 'both', 'either', 'neither', 'one', 'ones', 'there', 'here',
  'again', 'more', 'explain', 'elaborate', 'expand', 'point', 'points', 'detail', 'details', 'above', 'previous', 'earlier', 'answer', 'part', 'row', 'item', 'line',
]);
const LEADS_BACK = /^(and|but|or|so|also|then|plus|what about|how about|and what|only|just|same)\b/;
// 24 Dec (Sneha, dashboard: "give me latest leads" asked after another
// question was reworded into "Give me the latest opportunities or leads" and
// answered from 1 lead and annual report lines; asked alone it lists the 20
// newest leads): a request that names a tab by itself ("latest leads",
// "latest policy alerts", "show competitor moves") is a whole request too,
// whatever its length or first word, when nothing in it points back.
function namesATab(typed) {
  try { return require('./buildWorkflow').modulesNamed(typed, null, true).length > 0; } catch (e) { return false; }
}
function standsAlone(typed) {
  const w = wordsOf(typed);
  if (LEADS_BACK.test(plain(typed)) || w.some((x) => BACK_WORDS.has(x))) return false;
  if (w.length >= 2 && namesATab(typed)) return true;
  return w.length >= 5 && QUESTION_WORDS.has(w[0]) && namesSomething(w);
}
// 31 Dec (Sneha, dashboard: "Should Asian Paints expand in the UAE? What are the
// risks and opportunities?" came as two messages; the second counted as a whole
// question by the 23 Dec rule, was not joined to the UAE question, and the user
// was asked "What should I look at?"): a whole question must also NAME something:
// a word that is not a question word, a small joining word, a number, a word like
// latest or key, or the KIND of answer asked (the chat's own goals and analysis
// jobs: risks, opportunities, gaps, trends, patterns ...). "my", "our", "we",
// "us", "I" name the user's own business ("What are my latest opportunities?"
// still stands alone). A question that names nothing is left to the AI and the
// checks below, as any short follow-up.
const SELF_WORDS = new Set(['i', 'my', 'mine', 'we', 'our', 'ours', 'us']);
const SIZE_AND_TIME_WORDS = new Set(['latest', 'recent', 'new', 'newest', 'current', 'key', 'main', 'top', 'biggest', 'major', 'important', 'overall', 'any', 'some', 'possible', 'potential']);
const KIND_WORDS = (() => {
  try {
    const reg = require('./capabilityRegistry');
    const goals = Object.keys(reg.GOAL_GUIDE || {}).filter((g) => !g.includes('_'));
    const jobs = (reg.CAPABILITIES || []).map((c) => c.id).filter((id) => /^(identify|discover|analyse|extract)_/.test(id)).map((id) => id.split('_').slice(1).join(' '));
    return new Set([...goals, ...jobs].map(base));
  } catch (e) { return new Set(); }
})();
function namesSomething(w) {
  if (w.some((x) => SELF_WORDS.has(x))) return true;
  return w.some((x) => !QUESTION_WORDS.has(x) && !POINTING_WORDS.has(x) && !JOINING_WORDS.has(x)
    && !SIZE_AND_TIME_WORDS.has(x) && !KIND_WORDS.has(base(x)) && !isNumber(x));
}
// Joining words the full question may add freely (small grammar set):
// "Compare Asian Paints and JSW, WITHOUT Berger", "What ARE the risks FOR Berger?"
const isNumber = (w) => /^\d/.test(w);
const JOINING_WORDS = new Set([
  ...POINTING_WORDS, 'or', 'with', 'without', 'except', 'by', 'from', 'at', 'between', 'vs', 'versus', 'compared',
  'which', 'who', 'was', 'were', 'has', 'have', 'did', 'any', 'all', 'both', 'each',
]);

/**
 * Code's check of the full question the AI wrote (no AI, no database).
 * @param typed     the message as typed (after Step 2 cleaning)
 * @param question  the full question the AI wrote
 * @param allowed   text the new words may come from: the LATEST turn and the
 *                  client company names found in the message
 * @returns { ok, problems: [] }
 *
 * 11 Dec (VPS: after "What is Berger doing?", "Nippon" became "What is the
 * REVENUE of Nippon in 2026?" from an older turn): every word the full
 * question adds must be typed, in the latest turn, or a joining word. The
 * latest turn already holds what it carried over from the turns before.
 */
// "inaugurating" = "inaugurated", "plans" = "plan" (only to compare words)
const stem = (w) => { const b = base(w); const s = b.replace(/(ing|ed|es)$/, ''); return s.length >= 4 ? s : b; };
function checkRewrite(typed, question, allowed, droppable = [], { older = '', isCommon = null } = {}) {
  const problems = [];
  const mayDrop = new Set(droppable.map(String));
  const q = String(question || '').trim();
  if (!q) return { ok: false, problems: ['the full question is empty'] };
  if (q.length > MAX_QUESTION_CHARS) problems.push(`the full question is longer than ${MAX_QUESTION_CHARS} characters`);
  const inQuestion = new Set(wordsOf(q).map(base));
  const lost = [...new Set(wordsOf(typed).filter((w) => !POINTING_WORDS.has(w) && !mayDrop.has(w) && !inQuestion.has(base(w))))];
  if (lost.length) problems.push(`words the user typed are missing: ${lost.join(', ')}`);
  const known = new Set([...wordsOf(typed), ...wordsOf(allowed)].map(stem));
  const olderWords = new Set(wordsOf(older).map(stem));
  // 11 Dec VPS: the AI words a question in its own way ("built", "plans"):
  // an ordinary English word is fine, unless it comes only from an OLDER
  // turn ("revenue" of an older question). Names and numbers must always be
  // typed or in the latest turn. (No isCommon given: every word counts.)
  const added = [...new Set(wordsOf(q).filter((w) => !known.has(stem(w)) && !JOINING_WORDS.has(w) &&
    (!isCommon || isNumber(w) || !isCommon(w) || olderWords.has(stem(w)))))];
  if (added.length) problems.push(`words that are not typed and not in the latest turn: ${added.join(', ')}`);
  return { ok: problems.length === 0, problems };
}

/**
 * Read the AI reply (no AI, no database). Wanted JSON:
 *   { "follow_up": true, "question": "...", "kept": [], "changed": [], "unclear": false, "ask": "" }
 * @returns the reply, or null when it cannot be used
 */
function readAiReply(replyText) {
  const text = String(replyText || '');
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start === -1 || end <= start) return null;
  let p;
  try { p = JSON.parse(text.slice(start, end + 1)); } catch (e) { return null; }
  if (!p || typeof p !== 'object' || Array.isArray(p)) return null;
  const yes = (v) => v === true || String(v).toLowerCase() === 'true';
  const list = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === 'string' && x.trim()).map((x) => x.trim().slice(0, 120)).slice(0, 10) : []);
  const out = {
    follow_up: yes(p.follow_up),
    question: typeof p.question === 'string' ? p.question.trim() : '',
    kept: list(p.kept),
    changed: list(p.changed),
    unclear: yes(p.unclear),
    ask: typeof p.ask === 'string' ? p.ask.trim() : '',
    // Stage 2: what kind of message it is (anything else = a new question)
    kind: ['more', 'source', 'reword'].includes(String(p.kind || '').trim().toLowerCase()) ? String(p.kind).trim().toLowerCase() : 'new_question',
    parts: (Array.isArray(p.parts) ? p.parts : p.parts ? [p.parts] : []).filter((x) => typeof x === 'string' && x.trim()).map((x) => x.trim()).slice(0, 10),
    number: typeof p.number === 'string' || typeof p.number === 'number' ? String(p.number).trim() : '',
  };
  // a full question is needed, except for "where is that from?" and "say it differently"
  if (out.follow_up && !out.unclear && !out.question && !['source', 'reword'].includes(out.kind)) return null;
  return out;
}

// 11 Dec (VPS, "what about nerolac" -> "Kansai Nerolac" was refused): a
// client company named by ANY uncommon word of its name ("nerolac"), not
// only by its first word as Step 2 finds it. Its full name is then known,
// so the AI may write it and the code check accepts it.
function companiesByWord(typed, companies, isCommon, placeWords = []) {
  const skip = new Set(wordsOf(placeWords.join(' ')));
  const typedWords = new Set(wordsOf(typed).filter((w) => w.length >= 4 && !skip.has(w) && !isCommon(w) && !isCommon(base(w))));
  if (!typedWords.size) return [];
  const wordsOfCompany = (c) => new Set((c.keys || [c.name]).flatMap((k) => wordsOf(k)).filter((w) => w.length >= 4));
  const lists = (companies || []).map((c) => ({ name: c.name, words: wordsOfCompany(c) }));
  // a word that is in the names of two or more companies ("paints") names none of them
  const owners = (w) => lists.filter((c) => c.words.has(w)).length;
  return lists.filter((c) => [...c.words].some((w) => typedWords.has(w) && owners(w) === 1)).map((c) => c.name).filter(Boolean);
}

// "explain point 2" -> "Tell me more about <the text of Summary 2>": the
// typed number 2 may go only when the full question holds most (60%) of the
// longer words of a part numbered 2.
// (31 Dec: also in another form: "completing" covers "completed")
const coversPart = (question) => {
  const inQ = new Set(wordsOf(question).map(stem));
  return (p) => {
    // words of 4+ letters, numbers left out: the question may describe the
    // point without copying its figures and dates
    const ws = [...new Set(wordsOf(p.main || p.text).filter((w) => w.length >= 4 && !/\d/.test(w)))];
    return ws.length > 0 && ws.filter((w) => inQ.has(stem(w))).length / ws.length >= 0.6;
  };
};
function pointNumbersCovered(typed, question, parts) {
  const covers = coversPart(question);
  return [...new Set(wordsOf(typed).filter((w) => /^\d+$/.test(w)))]
    .filter((k) => parts.some((p) => new RegExp(`\\s${k}$`).test(p.key) && covers(p)));
}

// "all 3" (11 Dec VPS): the typed number 3 may go when the full question
// names exactly 3 of the names saved with the turns read
function countOfNamesCovered(typed, question, turns) {
  const q = ` ${plain(question)} `;
  const named = new Set(namesOfTurns(turns).map(plain).filter((n) => n && q.includes(` ${n} `)));
  return [...new Set(wordsOf(typed).filter((w) => /^\d+$/.test(w)))].filter((k) => Number(k) >= 2 && Number(k) === named.size);
}

// 11 Dec (Sneha: "explain point 2" must read again the news that point rests
// on): the parts of the answer the full question is about (it holds most of
// their words), and their news, read first by the searches (runWorkflow
// pinned_sources). Only news of the client's tabs (a document or a 10-K is
// found again by the search itself).
function pinnedSourcesOf(question, parts, answer) {
  const covers = coversPart(question);
  const nums = new Set(parts.filter((p) => p.key !== 'Top paragraph' && covers(p)).flatMap((p) => p.sources || []));
  return ((answer && answer.sources) || []).filter((x) => nums.has(Number(x.n)) && x.signal_id && x.module && !['custom', 'sec'].includes(x.module))
    .map((x) => ({ module: x.module, signal_id: x.signal_id, n: Number(x.n) }));
}

// ── The earlier turns of this chat ───────────────────────────────────────
const cut = (t, n) => { const s = String(t || '').replace(/\s+/g, ' ').trim(); return s.length > n ? `${s.slice(0, n - 3)}...` : s; };
// the answer's top paragraph without its source numbers
const topParagraph = (t) => cut(String(t || '').split(/\n\s*\n/)[0].replace(/\[\d+\]/g, ''), FOLLOW_UP_REPLY_CHARS);

/**
 * Rows of dr_messages (newest first) -> the last FOLLOW_UP_TURNS turns,
 * oldest first. The message being answered now is left out.
 */
function turnsFrom(rows, currentRequestId) {
  const byId = new Map();
  for (const r of [...rows].reverse()) {
    if (!r || !r.request_id || r.request_id === currentRequestId) continue;
    const t = byId.get(r.request_id) || { request_id: r.request_id };
    if (r.role === 'user') t.typed = String(r.content || '');
    if (r.role === 'assistant') {
      t.status = r.status || null;
      // the saved answer (Stage 2): only when it is a real answer
      if ((r.status === 'answered' || r.status === 'nothing_found') && (r.summary || Array.isArray(r.sections))) {
        t.answer = { summary: r.summary || '', sections: Array.isArray(r.sections) ? r.sections : [], sources: Array.isArray(r.sources) ? r.sources : [], confidence: r.confidence || null };
        t.text = String(r.content || '');
      }
      t.state = r.turn && typeof r.turn === 'object' ? r.turn : null;
      t.reply = r.status === 'answered' || r.status === 'nothing_found'
        ? topParagraph(r.summary || r.content) : cut(r.content, FOLLOW_UP_REPLY_CHARS);
    }
    byId.set(r.request_id, t);
  }
  return [...byId.values()].filter((t) => t.typed).slice(-FOLLOW_UP_TURNS);
}

const listText = (v) => (Array.isArray(v) ? v.filter(Boolean).join(', ') : v ? String(v) : '');
function stateText(s) {
  if (!s) return '';
  return [
    ['companies', listText(s.companies)], ['places', listText(s.places)], ['industry', listText(s.industries)],
    ['products', listText(s.products)], ['topics', listText(s.topics)], ['metrics', listText(s.metrics)],
    ['time', listText(s.time)], ['left out', listText(s.excluded)], ['goal', listText(s.goals)],
    ['about the client own business', s.about_own_business ? 'yes' : ''], ['about the client competitors in general', s.all_competitors ? 'yes' : ''],
  ].filter(([, v]) => v).map(([k, v]) => `${k}: ${v}`).join('; ');
}

// What the AI is given: the earlier turns (small) and the new message.
function userMessage(turns, typed, namesFound, parts = []) {
  const lines = ['Earlier turns of this chat, oldest first:'];
  turns.forEach((t, i) => {
    const asked = t.state && t.state.question && t.state.question !== t.typed ? `${t.typed}  (understood as: ${t.state.question})` : t.typed;
    lines.push(`Turn ${i + 1}`, `Question: ${asked}`);
    const st = stateText(t.state);
    if (st) lines.push(`Understood: ${st}`);
    if (t.reply) lines.push(t.status === 'answered' || t.status === 'nothing_found' ? `Chat answer (start): ${t.reply}` : `Chat replied (${t.status || 'reply'}): ${t.reply}`);
  });
  if (parts.length) lines.push('', 'Parts of the latest answer (the answer to the latest answered turn), as the user sees them:', answerParts.partsText(parts));
  lines.push('', 'New message:', '"""', typed, '"""');
  if (namesFound.length) lines.push(`Company names found by code in the new message: ${namesFound.join(', ')}`);
  return lines.join('\n');
}

// The text new words may come from: the LATEST turn (it already holds what
// it carried over from the turns before) and the client company names found
// in the message. A question back ("which one do you mean?") may name
// anything the AI was shown (all the turns read).
// 11 Dec (VPS): the chat's own question back ("Which company, product,
// place or topic should I make shorter?") is never a source of the user's
// question: only an ANSWER's words count from a reply.
const answered = (t) => t.status === 'answered' || t.status === 'nothing_found';
const turnText = (t) => [t.typed, answered(t) ? t.reply : null, t.state && t.state.question, stateText(t.state)];
// The turns a follow-up may lean on: the latest one, and when the latest
// got no answer (asked back, refused, failed), also the latest ANSWERED one
// ("and Kansai?" after a failed "make it shorter" still means the Berger question).
function contextTurns(turns) {
  const latest = turns[turns.length - 1];
  if (!latest || answered(latest)) return latest ? [latest] : [];
  const lastAnswered = [...turns].reverse().find(answered);
  return lastAnswered ? [lastAnswered, latest] : [latest];
}
// 11 Dec (VPS, "give in a table all 3" after Nippon, Birla Opus and JSW):
// the NAMES (companies, places) saved with any turn read may be used, so
// "all 3", "both", "all of them" can name subjects of several turns. Their
// topic words are still never carried (notCarriedText).
const namesOfTurns = (turns) => turns.flatMap((t) => (t.state ? [...(t.state.companies || []), ...(t.state.places || [])] : []));
// 31 Dec (Sneha, "explain point 2 in detail" gave a list of risks, without the amounts and
// dates): the message asks only to explain, nothing else ("what are the risks of point 2?"
// asks for risks). Small grammar set
const EXPLAIN_ASKED = new Set(['explain', 'elaborate', 'expand', 'describe', 'clarify', 'detail', 'details', 'detailed', 'more', 'mean', 'means', 'meaning']);
const EXPLAIN_FILLER = new Set(['point', 'points', 'number', 'no', 'part', 'item', 'row', 'line', 'bullet', 'first', 'second', 'third', 'fourth', 'fifth', 'last', 'one', 'two', 'three', 'four', 'five', 'tell', 'say',
  'give', 'go', 'me', 'us', 'please', 'pls', 'can', 'could', 'you', 'the', 'this', 'that', 'it', 'its', 'a', 'an', 'in', 'on', 'of', 'into', 'about', 'and', 'with', 'what', 'does', 'do', 'is', 'bit', 'little', 'further', 'deeper', 'deep',
  'full', 'fully', 'simple', 'simply', 'easy', 'plain', 'words', 'terms', 'again']);
function onlyExplains(typed) {
  const w = plain(typed).split(' ').filter(Boolean);
  return w.some((x) => EXPLAIN_ASKED.has(x)) && w.every((x) => EXPLAIN_ASKED.has(x) || EXPLAIN_FILLER.has(x) || /^\d+$/.test(x));
}
// 31 Dec (Sneha: "What is JSW Dulux doing?", "what about Nerolac", "compare them": the
// comparison had no results of JSW Dulux and no price rise of either, although the two
// answers above had just told them): a question that compares companies asked about
// before in this chat reads the news of those answers first, each company's news for
// its own side (runWorkflow, withEarlierNews). One news of every point first, so every
// subject is there, then the others, at most EARLIER_PER_COMPANY for a company.
// No such answer above: nothing changes.
const COMPARES = /\b(?:compare[ds]?|comparing|comparison|vs\.?|versus|differ(?:s|ent|ence|ences)?)\b/i;
const EARLIER_PER_COMPANY = 16;
function earlierNewsOf(question, turns) {
  if (!COMPARES.test(String(question || ''))) return [];
  const q = ` ${plain(question)} `;
  const names = [...new Set(turns.flatMap((t) => (t.state && t.state.companies) || []))].filter((n) => plain(n) && q.includes(` ${plain(n)} `));
  if (names.length < 2) return [];
  return names.flatMap((name) => {
    // the newest answer about this company alone
    const t = [...turns].reverse().find((x) => x.answer && x.state && !x.state.about_answer && (x.state.companies || []).length === 1 && plain(x.state.companies[0]) === plain(name));
    if (!t) return [];
    const numbers = (text) => [...String(text || '').matchAll(/((?:\[\d+\]\s*)+)/g)].map((m) => (m[1].match(/\d+/g) || []).map(Number));
    const groups = [...(t.answer.sections || []).flatMap((x) => [...(x.points || []), ...(x.rows || []).flatMap((r) => r.cells || [])]).map((p) => (p.sources || []).map(Number)), ...numbers(t.answer.summary)].filter((g) => g.length);
    const byN = new Map((t.answer.sources || []).map((x) => [Number(x.n), x]));
    return [...new Set([...groups.map((g) => g[0]), ...groups.flatMap((g) => g.slice(1))])].map((n) => byN.get(n))
      .filter((x) => x && x.signal_id && x.module && !['custom', 'sec'].includes(x.module)).slice(0, EARLIER_PER_COMPANY)
      .map((x) => ({ module: x.module, signal_id: x.signal_id, company: name }));
  });
}
const allowedText = (turns, namesFound) => [...contextTurns(turns).flatMap(turnText), ...namesOfTurns(turns), ...namesFound].filter(Boolean).join(' ');
const allTurnsText = (turns, namesFound) => [...turns.flatMap((t) => [...turnText(t), t.reply]), ...namesFound].filter(Boolean).join(' ');
// words that may NOT be carried: the other (older) turns and every question
// back of the chat
const notCarriedText = (turns) => {
  const ctx = contextTurns(turns);
  return [...turns.filter((t) => !ctx.includes(t)).flatMap(turnText), ...turns.filter((t) => !answered(t)).map((t) => t.reply)].filter(Boolean).join(' ');
};

// ── Only the company (or the place) changes ──────────────────────────────
// 31 Dec (Sneha: "What is JSW Dulux doing?", "why?", "what about Nerolac" ->
// "Why is Kansai Nerolac pushing hard to scale after the Akzo Nobel India
// acquisition ... while integrating with JSW Paints?"): "why?" was written as a
// full question with the facts of the JSW answer (right), but then the next
// message took over those facts for another company (wrong: they are JSW's).
// When a message only names another company or place, and the question before
// it was filled with the facts of an answer, the question the user really
// typed ("What is JSW Dulux doing?") is asked for the new name.
const contentWords = (t) => wordsOf(t).filter((w) => !POINTING_WORDS.has(w) && !JOINING_WORDS.has(w) && !QUESTION_WORDS.has(w));
const questionOf = (t) => (t.state && t.state.question) || t.typed;
const FILLED_FROM = 3;   // this many content words from nowhere but the answer = filled with its facts
// The latest question made of the user's own words -> { question, turn }, or
// null. A follow-up ("and Kansai?") is the user's own; one filled with the
// facts of the answer before it ("why?") is not, then the one before counts.
function ownQuestion(turns) {
  for (let i = turns.length - 1; i >= 0; i--) {
    const t = turns[i];
    if (!answered(t) || (t.state && t.state.about_answer)) continue;
    const q = questionOf(t);
    if (plain(q) === plain(t.typed)) return { question: q, turn: t };
    const before = ownQuestion(turns.slice(0, i));
    const known = new Set([t.typed, before ? before.question : '', ...namesOfTurns(turns.slice(0, i + 1))].flatMap(contentWords).map(stem));
    if (contentWords(q).filter((w) => !known.has(stem(w))).length < FILLED_FROM) return { question: q, turn: t };
    return before;
  }
  return null;
}
// the longest run of words of one of the names in the text ("Berger" of "Berger
// Paints India"), with at least one word that is not ordinary English
function runOfName(text, name, isCommon) {
  const inName = new Set(wordsOf(name));
  let best = null;
  const tokens = [...String(text).matchAll(/[\p{L}\p{N}&]+/gu)];
  for (let i = 0; i < tokens.length; i++) {
    let j = i;
    while (j < tokens.length && inName.has(plain(tokens[j][0]))) j++;
    const run = tokens.slice(i, j);
    if (run.length && run.some((x) => !isCommon(plain(x[0]))) && (!best || run.length > best.length)) best = run;
  }
  return best ? { from: best[0].index, to: best[best.length - 1].index + best[best.length - 1][0].length } : null;
}
function runOfPlace(text, place) {
  const tokens = [...String(text).matchAll(/[\p{L}\p{N}.&-]+/gu)];
  for (let n = 4; n >= 1; n--) {
    for (let i = 0; i + n <= tokens.length; i++) {
      const last = tokens[i + n - 1];
      const piece = text.slice(tokens[i].index, last.index + last[0].length);
      if (piece === 'us' || piece.length < 2) continue;
      if (standardPlace(piece) === place) return { from: tokens[i].index, to: last.index + last[0].length };
    }
  }
  return null;
}
/**
 * The question for the new name, or null (then the AI's question is used, as before).
 * @param newNames { companies: [names found in the message], places: [standard names] }
 */
function sameQuestionForNewName(typed, aiQuestion, turns, newNames, isCommon) {
  const latest = [...turns].reverse().find((t) => answered(t) && !(t.state && t.state.about_answer));
  const own = latest && ownQuestion(turns);
  if (!own || own.turn === latest) return null;                       // not filled with facts: as before
  const left = (words) => contentWords(typed).filter((w) => !words.has(w));
  const companies = newNames.companies || [];
  const places = newNames.places || [];
  let company = companies.length === 1 && !left(new Set(wordsOf(companies[0]))).length ? companies[0] : null;
  // a company that is not on the client's list ("what about Sherwin-Williams"):
  // the typed words, as the AI's question writes them as a name
  if (!company && !companies.length && !places.length && contentWords(typed).length) {
    const run = runOfName(String(aiQuestion), contentWords(typed).join(' '), isCommon);
    const name = run ? String(aiQuestion).slice(run.from, run.to) : '';
    if (/^\p{Lu}/u.test(name) && !left(new Set(wordsOf(name))).length) company = name;
  }
  const isCompany = Boolean(company);
  const isPlace = !isCompany && !companies.length && places.length === 1 && standardPlace(contentWords(typed).join(' ')) === places[0];
  if (!isCompany && !isPlace) return null;
  // "explain point 2" then "what about Berger": the point's subject is meant
  // ("raising prices"), so the AI's question stays, unless it carries another
  // company's name over
  const aboutAPart = wordsOf(latest.typed).some((w) => /^(point|points|part|row|item|line|explain|elaborate|expand|detail|details|more)$/.test(w));
  // names carried over: a word of an earlier turn's company, or a word written
  // as a name (a capital, 4+ letters, not ordinary English, not a place)
  const fine = new Set([typed, own.question, company || '', ...places].flatMap(wordsOf));
  const oldNames = new Set(turns.flatMap((t) => (t.state && t.state.companies) || []).flatMap(wordsOf).filter((w) => !isCommon(w) && !isCommon(base(w))));
  const carried = [...String(aiQuestion).matchAll(/[\p{L}\p{N}]+/gu)].slice(1).map((m) => m[0]).filter((x) => {
    const w = plain(x);
    if (!w || fine.has(w) || isNumber(w)) return false;
    return oldNames.has(w) || (/^\p{Lu}/u.test(x) && w.length >= 4 && !isCommon(w) && !isCommon(base(w)) && !isCountry(standardPlace(x)));
  });
  if (!carried.length && (aboutAPart || contentWords(latest.typed).length)) return null;
  const q = own.question;
  if (isCompany) {
    const runs = [...new Set((own.turn.state && own.turn.state.companies) || [])].filter((c) => plain(c) !== plain(company))
      .map((c) => runOfName(q, c, isCommon)).filter(Boolean);
    if (runs.length !== 1) return null;
    return `${q.slice(0, runs[0].from)}${company}${q.slice(runs[0].to)}`;
  }
  const old = [...new Set((own.turn.state && own.turn.state.places) || [])].filter((p) => p !== places[0]).map((p) => runOfPlace(q, p)).filter(Boolean);
  return old.length === 1 ? `${q.slice(0, old[0].from)}${places[0]}${q.slice(old[0].to)}` : null;
}

// ── Step 4 main ──────────────────────────────────────────────────────────
/**
 * @param request  what Step 1 returned
 * @param cleaned  what Step 2 returned for the message as typed
 * @param deps     tests: { askAI(messages), getPrompt(id), isCommon(word) }
 * @returns {
 *   status: 'new_chat' | 'no_earlier_turns' | 'stand_alone' | 'follow_up' | 'unclear' | 'as_typed',
 *   question  the question the later steps work on (typed, or the full question)
 *   message   (unclear) what the user is asked
 *   kept, changed, turns_read, attempts (AI calls), why
 * }
 * Never throws: any problem = the message as typed.
 */
async function resolveFollowUp(request, cleaned, deps = {}) {
  const typed = String((cleaned && cleaned.preprocessed_query) || (request && request.original_query) || '').trim();
  const asTyped = (status, why, extra = {}) => ({ status, question: typed, why, kept: [], changed: [], turns_read: 0, attempts: 0, ...extra });
  if (!request || request.is_new_conversation || !request.conversation_id) return asTyped('new_chat', 'a new chat: nothing earlier to lean on');

  let turns;
  try {
    const rows = await db().earlierMessages(request.conversation_id, request.client_id, request.user_id, FOLLOW_UP_TURNS * 2 + 4);
    turns = turnsFrom(rows, request.request_id);
  } catch (err) {
    return asTyped('as_typed', `the earlier messages could not be read (${err.message})`);
  }
  if (!turns.length) return asTyped('no_earlier_turns', 'no earlier question in this chat');

  const getPrompt = deps.getPrompt || require('../promptStore').getPrompt;
  const askAI = deps.askAI || ((messages) => require('../llmClient').callLLM(messages, { temperature: 0, max_tokens: 400, timeout: FOLLOW_UP_TIMEOUT_MS, maxRetries: 2 }));
  const isCommon = deps.isCommon || ((w) => require('./runWorkflow').isCommonWord(w));
  const loadClient = deps.loadClient || ((id) => require('./preprocessQuery').loadClient(id));
  let byWord = [];
  try { byWord = companiesByWord(typed, (await loadClient(request.client_id)).companies, isCommon, (cleaned && cleaned.places_named) || []); } catch (e) { byWord = []; }
  const namesFound = [...new Set([...(cleaned && cleaned.companies_named || []).map((c) => c && c.name), ...byWord].filter(Boolean))];
  const read = { turns_read: turns.length };

  let prompt = null;
  try { prompt = await getPrompt(FOLLOW_UP_PROMPT_ID); } catch (e) { prompt = null; }
  if (!prompt) return asTyped('as_typed', `the prompt ${FOLLOW_UP_PROMPT_ID} is missing or switched off`, read);

  // the latest ANSWER (11 Dec VPS: "where is point 3 from?" after a failed
  // or asked-back message still means the last real answer)
  // A reply about an answer ("where is it from?", "make it shorter") is never
  // itself "the answer" (11 Dec VPS: "make it shorter" after "where is
  // point 3 from?" shortened the sources reply)
  const latest = [...turns].reverse().find((t) => t.answer && !(t.state && t.state.about_answer)) || turns[turns.length - 1];
  // 31 Dec (Sneha: "give me in 3 points", then "explain point 2" explained point 2
  // of the long answer): the points the user sees are those of the newest short
  // version of that answer, when there is one after it
  const isShort = (t) => t.answer && t.state && t.state.about_answer === 'reword';
  const short = [...turns.slice(turns.indexOf(latest))].reverse().filter(isShort).map((t) => ({ answer: answerParts.shortAnswerParts(t.answer), text: t.text })).find((t) => t.answer) || null;
  const shown = short || latest;
  const parts = shown.answer ? answerParts.partsOf(shown.answer) : [];
  let reply;
  try {
    reply = await askAI([{ role: 'system', content: prompt }, { role: 'user', content: userMessage(turns, typed, namesFound, parts) }]);
  } catch (err) {
    return asTyped('as_typed', `the AI call failed (${err.message})`, { ...read, attempts: 1 });
  }
  const ai = readAiReply(reply);
  const used = { ...read, attempts: 1 };
  if (!ai) return asTyped('as_typed', `the AI reply could not be used: ${cut(reply, 200)}`, used);

  if (ai.unclear) {
    // the question back may only name things from the earlier turns
    const askOk = ai.ask.length >= 10 && ai.ask.length <= 300 && ai.ask.includes('?') &&
      checkRewrite('', ai.ask, `${allTurnsText(turns, namesFound)} ${typed} which one do you mean`).ok;
    return { status: 'unclear', question: typed, message: askOk ? ai.ask : FOLLOW_UP_UNCLEAR_MESSAGE, why: 'the message points back, but not clearly to what', kept: [], changed: [], ...used };
  }
  // ── Stage 2: about the latest answer itself ──
  const before = latest.state || { typed: latest.typed, question: latest.typed };
  if (ai.kind === 'source' && parts.length) {
    const found = answerParts.findParts(parts, { keys: ai.parts, numbers: [typed, ai.number] });
    if (!found.length) return { status: 'unclear', question: typed, message: FOLLOW_UP_TEXT.source_not_found, why: 'asked where something of the answer is from, but it is not in the answer', kept: [], changed: [], ...used };
    return { status: 'about_answer', kind: 'source', question: typed, why: `the sources of ${found.map((p) => p.key).join(', ')} of the answer above`,
      // (a short version has only its points: "Point 1", not "Summary 1")
      answer: answerParts.sourceAnswer(latest.answer, short ? found.map((p) => ({ ...p, key: p.key.replace(/^Summary /, 'Point ') })) : found), before_state: before, kept: [], changed: [], ...used };
  }
  if (ai.kind === 'reword' && parts.length) {
    const askReword = deps.askReword || ((messages) => require('../llmClient').callLLM(messages, { temperature: 0, max_tokens: 1500, timeout: FOLLOW_UP_TIMEOUT_MS, maxRetries: 2 }));
    // ("make it shorter" twice: the short version is made shorter; points, a table
    // or simple words are made from the whole answer)
    const from = short && answerParts.onlyShorter(typed) ? short : latest;
    const r = await answerParts.rewordAnswer(from.answer, from.text, typed, { getPrompt, askReword, isCommon });
    if (r.unchanged) return { status: 'stand_alone', question: typed, why: r.why, kept: [], changed: [], ...used, attempts: 2 };
    // (31 Dec: how the short version was made is saved with it, for the logs only)
    return { status: 'about_answer', kind: 'reword', question: typed, why: r.why, answer: { ...r.answer, check: { reworded: r.why } }, before_state: before, kept: [], changed: [], ...used, attempts: 1 + r.attempts };
  }
  if (!ai.follow_up || plain(ai.question) === plain(typed)) {
    return { status: 'stand_alone', question: typed, why: 'the message stands alone', kept: [], changed: [], ...used };
  }
  // 23 Dec (Sneha, dashboard: "What are my latest opportunities?" right after
  // "Who should I focus on today?" was rewritten "Who should I focus on today
  // for the latest opportunities for my own business?"): a whole question
  // (a question word first, 5+ words, no word pointing back) is never joined
  // to the one before; it is used as typed
  if (ai.kind !== 'more' && standsAlone(typed)) {
    return { status: 'stand_alone', question: typed, why: `a whole question on its own: not joined to the one before ("${cut(ai.question, 160)}" not used)`, kept: [], changed: [], ...used };
  }
  // 31 Dec: only another company or place is named, after a question filled
  // with the facts of an answer ("why?"): the question typed before that, for
  // the new name (code, no extra AI call)
  if (ai.kind !== 'more') {
    const swapped = sameQuestionForNewName(typed, ai.question, turns, { companies: namesFound, places: (cleaned && cleaned.places_named) || [] }, isCommon);
    if (swapped) {
      return { status: 'follow_up', question: swapped, why: `only the name changed: the question typed before, for the new name ("${cut(ai.question, 160)}" carried facts of the other answer)`, kept: [], changed: ai.changed, ...used };
    }
  }
  // The latest answer's points are part of the latest turn: their words may
  // always be used (11 Dec VPS: "explain point 2" was refused when the AI
  // did not label it "more"). A typed number may go only when the full
  // question really covers the point with that number ("2" of "point 2"),
  // never otherwise ("only last 3 months" keeps its 3).
  const more = ai.kind === 'more' && parts.length > 0;
  const longParts = short && latest.answer ? answerParts.partsOf(latest.answer) : [];
  const allowed = parts.length ? `${allowedText(turns, namesFound)} ${[...parts, ...longParts].map((p) => p.text).join(' ')}` : allowedText(turns, namesFound);
  const droppable = [...pointNumbersCovered(typed, ai.question, parts), ...countOfNamesCovered(typed, ai.question, turns)];
  const check = checkRewrite(typed, ai.question, allowed, droppable, { older: notCarriedText(turns), isCommon });
  if (!check.ok) return asTyped('as_typed', `the full question was refused (${check.problems.join('; ')}): "${cut(ai.question, 200)}"`, used);
  // (31 Dec: a question that compares companies of earlier answers is about those answers,
  // never about one point of the last one)
  const earlier = more ? [] : earlierNewsOf(ai.question, turns);
  const pinned = parts.length && !earlier.length ? pinnedSourcesOf(ai.question, parts, latest.answer) : [];
  return {
    status: 'follow_up', question: ai.question, why: more || pinned.length ? 'more about a part of the answer above' : 'the message leans on an earlier turn',
    kept: ai.kept, changed: ai.changed, ...used, ...(more || pinned.length ? { kind: 'more' } : {}), ...(pinned.length ? { pinned } : {}), ...(earlier.length ? { earlier } : {}),
  };
}

/**
 * What is saved with the answer for the next turn (payload.turn): the
 * question worked on and what Step 5 understood. Small, no answer text.
 */
function turnState(typed, follow, understood) {
  const u = understood || {};
  const names = (list) => (list || []).map((c) => (c && typeof c === 'object' ? (c.matched && c.matched.name) || c.name : c)).filter(Boolean);
  const time = u.time && Array.isArray(u.time.ranges) ? u.time.ranges.map((r) => r.text || `${r.from} to ${r.to}`).filter(Boolean) : [];
  const ex = u.excluded || {};
  return {
    typed: String(typed || ''),
    question: (follow && follow.question) || String(typed || ''),
    ...(follow && follow.status === 'follow_up' ? { kept: follow.kept, changed: follow.changed } : {}),
    ...(understood ? {
      goals: [u.primary_goal, ...(u.secondary_goals || [])].filter(Boolean),
      companies: names(u.companies), places: u.places || [], industries: u.industries || [], products: u.products || [],
      topics: u.topics || [], metrics: u.metrics || [], time,
      excluded: [...(ex.places || []), ...(ex.companies || []), ...(ex.other || [])],
      about_own_business: Boolean(u.about_own_business), all_competitors: Boolean(u.all_competitors),
    } : {}),
  };
}

/**
 * Step 4 as the route uses it.
 * @param on          FOLLOW_UPS_ON: false = nothing happens (exactly as before)
 * @param preprocess  Step 2 (run again on the full question)
 * @returns { asked, cleaned, follow }  asked/cleaned = what Steps 3-10 work on
 */
async function followUpStep({ on, request, cleaned, preprocess, deps }) {
  if (!on) return { asked: request, cleaned, follow: null };
  const follow = await resolveFollowUp(request, cleaned, deps);
  const asked = { ...request, turn: turnState(request.original_query, follow, null) };
  if (follow.status === 'about_answer') {
    // Stage 2: answered from the answer above, no new search. The saved turn
    // keeps the topic of the question before, so "and Kansai?" after
    // "where is that from?" still works.
    const before = follow.before_state || {};
    const withTurn = { ...asked, turn: { ...before, typed: asked.turn.typed, question: before.question || asked.turn.question, about_answer: follow.kind } };
    const save = (deps && deps.save) || require('./generateAnswer').saveAnswer;
    try { await save(withTurn, follow.answer.status, follow.answer.answer_text, follow.answer); } catch (e) { /* saveAnswer records a failed save; it never breaks the reply */ }
    return { asked: withTurn, cleaned, follow };
  }
  if (follow.status !== 'follow_up') return { asked, cleaned, follow };
  try {
    const full = { ...asked, original_query: follow.question, answered_as: follow.question,
      // "explain point 2": the news under point 2 are read first (runWorkflow)
      ...((follow.pinned || []).length ? { pinned_sources: follow.pinned } : {}),
      // "compare them": the news of the two answers above are read first
      ...((follow.earlier || []).length ? { earlier_sources: follow.earlier } : {}) };
    let again = await preprocess(full);
    // 11 Dec VPS ("explain point 2" -> "... by 2029-30 ... by March 2029"
    // became two periods to compare, and the plan was refused): in a question
    // about a point of the answer, the dates copied from the answer are what
    // the point says, not the time to search in. Only dates the user typed
    // count as the period.
    if (follow.kind === 'more' && again && Array.isArray(again.time_expressions) && again.time_expressions.length) {
      const typedText = ` ${plain(request.original_query)} `;
      const kept = again.time_expressions.filter((t) => t && typedText.includes(` ${plain(t.text)} `));
      if (kept.length !== again.time_expressions.length) {
        again = { ...again, time_expressions: kept,
          dates_left_out: again.time_expressions.filter((t) => !kept.includes(t)).map((t) => t.text) };
      }
    }
    // (Step 7: a point is explained, never turned into a comparison)
    if (follow.kind === 'more' && again) again = { ...again, about_a_point: true, ...(onlyExplains(request.original_query) ? { explain_only: true } : {}) };
    return { asked: full, cleaned: again, follow };
  } catch (err) {
    // Step 2 failed on the full question: the message as typed (recorded)
    return { asked, cleaned, follow: { ...follow, status: 'as_typed', question: cleaned.preprocessed_query, why: `Step 2 failed on the full question (${err.message})` } };
  }
}

module.exports = {
  standsAlone, namesSomething, ownQuestion, sameQuestionForNewName,
  followUpStep, resolveFollowUp, turnState, useFollowUpStore,
  // parts, exported for the test file
  checkRewrite, readAiReply, turnsFrom, userMessage, companiesByWord, pointNumbersCovered, pinnedSourcesOf, earlierNewsOf, onlyExplains, POINTING_WORDS,
};
