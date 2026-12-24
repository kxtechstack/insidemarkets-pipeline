/**
 * modules/dynamicRag/validateQuery.js
 *
 * STEP 3 of the manager's doc — "Query validation".
 * This is the first step that uses the AI.
 *
 * Job: decide if the chat should work on this question at all.
 *
 *   accept         a business / market question, clear enough  -> go on
 *   reject         not our job (poem, code, recipe, "hi")      -> polite reply, stop
 *   clarification  maybe our job, but too vague to work on     -> ask ONE question, stop
 *
 * How it works:
 *   0. A message with no letters or numbers at all ("...", "?!") is asked
 *      back straight away, without the AI.
 *   1. Load the instruction (prompt) from the prompts table.
 *   2. Ask the AI to label the question. The AI only SUGGESTS a label.
 *   3. Check the AI's reply here in code. If it is broken, ask once more.
 *      If it is still broken, tell the user to try again. Never guess.
 *   4. Code (not the AI) turns the label into the final result and picks
 *      the message the user sees.
 *   5. "Ask back" means the question has NO topic. If Step 2 found a client
 *      company, a competitor, a place or the word "competitors" in it, it
 *      has a topic, so code turns the AI's "ask back" into "accept" (and
 *      says so in the reason). Code never turns a reject into an accept.
 *
 * What Step 3 does NOT do: check if we have data for the question,
 * search anything, or answer the question.
 */

const { createClient } = require('@supabase/supabase-js');
const { callLLM } = require('../llmClient');
const { ChatError } = require('./chatError');
const {
  VALIDATE_PROMPT_ID,
  PROMPT_REFRESH_MS,
  REJECT_MESSAGE,
  GREETING_MESSAGE,
  CLARIFICATION_FALLBACK_MESSAGE,
} = require('./chatConfig');

const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY);

// The four labels the AI may use. "greeting" is our own extra label: for
// the user it is a reject, but with a friendlier message than "not our job".
const AI_LABELS = ['accept', 'clarification', 'greeting', 'reject'];

// How many times we ask the AI before giving up.
const MAX_ATTEMPTS = 2;

// A clarification question written by the AI is only used if it looks sane.
const MIN_QUESTION_CHARS = 10;
const MAX_QUESTION_CHARS = 300;

// ── 1. The instruction, from the prompts table ───────────────────────────
let promptCache = { text: null, loadedAt: 0 };
const DB_RETRY_MS = 1500;   // wait before reading the database once more

async function loadPrompt() {
  if (promptCache.text && Date.now() - promptCache.loadedAt < PROMPT_REFRESH_MS) {
    return promptCache.text;
  }

  // A short database hiccup ("fetch failed": 23 questions in a row on 20 Nov)
  // must not stop the chat: try once more after a moment, and if it still
  // fails keep using the last good text (a prompt changes rarely).
  const read = () => supabase.from('prompts').select('prompt_template')
    .eq('id', VALIDATE_PROMPT_ID).eq('is_active', true).maybeSingle()
    .then((r) => r, (e) => ({ data: null, error: e }));
  let { data, error } = await read();
  if (error) {
    await new Promise((r) => setTimeout(r, DB_RETRY_MS));
    ({ data, error } = await read());
  }
  if (error && promptCache.text) {
    console.error(`[DynamicRAG] could not reload prompt ${VALIDATE_PROMPT_ID} (${error.message}): the last good text is used`);
    return promptCache.text;
  }
  if (error) throw new Error(`could not load prompt ${VALIDATE_PROMPT_ID}: ${error.message}`);
  if (!data || !data.prompt_template) {
    throw new Error(`prompt ${VALIDATE_PROMPT_ID} is missing or switched off in the prompts table`);
  }

  promptCache = { text: data.prompt_template, loadedAt: Date.now() };
  return promptCache.text;
}

// ── 2. Read the AI's reply (no AI, no database — easy to test) ───────────
/**
 * The AI was told to reply with only this JSON:
 *   { "status": "...", "reason": "...", "clarification_question": "..." }
 *
 * Small models sometimes wrap it in ``` marks or add a sentence around it,
 * so we take the text from the first "{" to the last "}".
 *
 * @returns { label, reason, question }  or  null if the reply cannot be used
 */
function readAiReply(replyText) {
  const text = String(replyText || '');
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start === -1 || end <= start) return null;

  let parsed;
  try {
    parsed = JSON.parse(text.slice(start, end + 1));
  } catch (err) {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;

  const label = String(parsed.status || '').trim().toLowerCase();
  if (!AI_LABELS.includes(label)) return null;

  return {
    label,
    reason: typeof parsed.reason === 'string' ? parsed.reason.trim() : '',
    question: typeof parsed.clarification_question === 'string' ? parsed.clarification_question.trim() : '',
  };
}

// ── 3. Turn the label into the final result ──────────────────────────────
/**
 * @returns {
 *   status   : 'accept' | 'reject' | 'clarification'
 *   reason   : the AI's short reason (for our logs, not shown to the user)
 *   message  : what the user sees (null when status is 'accept')
 *   ai_label : the raw label the AI gave
 * }
 */
// What the question clearly names, found by code in Step 2 (no AI).
function topicsFound(cleaned) {
  const found = [];
  for (const c of cleaned.companies_named || []) found.push(`${c.name} (${c.kind})`);
  for (const p of cleaned.places_named || []) found.push(`${p} (place)`);
  if (/\b(competitors?|rivals?|competition)\b/i.test(String(cleaned.preprocessed_query || ''))) found.push('competitors of the client');
  // 27 Nov (DI tab, "what is midterm product future outlook? what are
  // expected changes" -> asked back "electric vehicles, coffee, or
  // smartphones?"): a question naming one of the client's own tabs is about
  // that tab's news, like "competitors" above. The tab names are the plan's
  // own (buildWorkflow modulesNamed, tab names only: "outlook", "policy",
  // "market dynamics", "competitive radar"); topic words like "rules" do
  // not count here.
  const TAB_NAMES = { policy: 'Policy and Risk', competitor: 'Competitive Radar', market: 'Market Dynamics', outlook: 'Forward Outlook', sustainability: 'Sustainability Intelligence', opportunities: 'Find Opportunities' };
  for (const m of require('./buildWorkflow').modulesNamed(cleaned.preprocessed_query, null, true)) {
    if (m !== 'competitor' || !found.includes('competitors of the client')) found.push(`the client's ${TAB_NAMES[m] || m} news`);
  }
  return found;
}

function decide(ai, cleaned = {}) {
  // "ask back" = no topic. A question naming a company, a place or the
  // client's competitors HAS a topic: code decides accept.
  const found = topicsFound(cleaned);
  if (ai.label === 'clarification' && found.length) {
    return {
      status: 'accept',
      reason: `code: the AI asked back (${ai.reason || 'no reason'}), but the question names ${found.join(', ')}, so it has a topic`,
      message: null,
      ai_label: ai.label,
      changed_by_code: true,
    };
  }

  if (ai.label === 'accept') {
    return { status: 'accept', reason: ai.reason, message: null, ai_label: ai.label };
  }

  if (ai.label === 'greeting') {
    return { status: 'reject', reason: ai.reason, message: GREETING_MESSAGE, ai_label: ai.label };
  }

  if (ai.label === 'reject') {
    return { status: 'reject', reason: ai.reason, message: REJECT_MESSAGE, ai_label: ai.label };
  }

  // clarification: use the AI's question only if it looks like a real,
  // short question. Otherwise use our own fixed one.
  const q = ai.question;
  const usable = q.length >= MIN_QUESTION_CHARS && q.length <= MAX_QUESTION_CHARS && q.includes('?');
  return {
    status: 'clarification',
    reason: ai.reason,
    message: usable ? q : CLARIFICATION_FALLBACK_MESSAGE,
    ai_label: ai.label,
  };
}

// ── Step 3 main ──────────────────────────────────────────────────────────
/**
 * @param {object} cleaned  what Step 2 returned (needs cleaned.preprocessed_query)
 * @returns the result from decide(), plus attempts (how many AI calls it took)
 * @throws ChatError 503 if the AI could not give a usable reply
 */
// The question, plus what code already found in it. The client's industry
// is NOT sent: the AI took it as a limit and rejected business questions
// about other industries ("Apple's revenue" -> "a different industry").
// Users may ask about any industry, company or country.
// 25 Dec (tab2 run: "give me some prospects", "who can I sell to" were asked
// back): the client's tabs, each with what it holds (from the database), go
// under the question too, so a question asking for what a tab holds has a
// topic whatever words are used. No list loaded = as before.
function userMessage(cleaned, tabs = []) {
  const lines = [`Question to label:\n"""\n${cleaned.preprocessed_query}\n"""`];
  const found = topicsFound(cleaned);
  if (found.length) lines.push(`Named in the question (found by code): ${found.join(', ')}`);
  let block = '';
  try { block = require('./understandQuery').tabsBlock(tabs || []); } catch (e) { block = ''; }
  return lines.join('\n') + block;
}
function clientTabs(clientId) {
  if (!clientId) return [];
  try { return require('./runWorkflow').tabDescriptions(clientId) || []; } catch (e) { return []; }
}

// 26 Nov (dbcheck: "Dr.Althea 345 relief line" -> "What should I look at?"):
// the AI asked back, code found no company or place, but a rare word of the
// question (not an English word: "Dr.Althea", "cosmetotextiles", "kbeauty")
// is in the client's news titles -> it names something real: accept.
// lookup(text) gives the words found (runWorkflow.wordsInTitles).
// 26 Nov (question bank: "lg hair loss compound rhamsydil", "humble bee bio
// elastrix discovery", "notno ai decision-making" were REJECTED as not
// business): the same check when the AI says no — a question naming
// something the client's own news titles hold is about that news. A
// greeting is never changed; nothing found -> the AI's answer stands.
async function decideWithData(ai, cleaned, lookup) {
  const d = decide(ai, cleaned);
  const askedBack = d.status === 'clarification' && ai.label === 'clarification';
  const saidNo = d.status === 'reject' && ai.label === 'reject';
  if ((!askedBack && !saidNo) || typeof lookup !== 'function') return d;
  let words = [];
  try { words = await lookup(cleaned.preprocessed_query); } catch (e) { words = []; }
  if (!words.length) return d;
  return {
    status: 'accept',
    reason: `code: the AI ${askedBack ? 'asked back' : 'said no'} (${ai.reason || 'no reason'}), but the question names ${words.join(', ')}, found in the news titles`,
    message: null,
    ai_label: ai.label,
    changed_by_code: true,
  };
}

async function validateQuery(cleaned, options = {}) {
  // A message with no letters and no numbers at all ("...", "?!", "👍") has
  // nothing to label. No need to ask the AI: ask the user what they need.
  if (!/[\p{L}\p{N}]/u.test(cleaned.preprocessed_query)) {
    return {
      status: 'clarification',
      reason: 'The message has no words in it.',
      message: CLARIFICATION_FALLBACK_MESSAGE,
      ai_label: 'clarification',
      attempts: 0,
    };
  }

  const prompt = await loadPrompt();

  const messages = [
    { role: 'system', content: prompt },
    // The question is sent as separate text, fenced with """ marks, so the
    // AI treats it as something to label and not as an instruction.
    { role: 'user', content: userMessage(cleaned, clientTabs(options.clientId)) },
  ];

  let lastProblem = '';
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    let reply;
    try {
      // temperature 0 = the same question gets the same label every time.
      reply = await callLLM(messages, { temperature: 0, max_tokens: 200, timeout: 30000, maxRetries: 2 });
    } catch (err) {
      lastProblem = `AI call failed: ${err.message}`;
      console.log(`[DynamicRAG] validateQuery attempt ${attempt}: ${lastProblem}`);
      continue;
    }

    const ai = readAiReply(reply);
    if (ai) {
      const lookup = options.clientId ? (text) => require('./runWorkflow').wordsInTitles(text, options.clientId) : null;
      const result = { ...(await decideWithData(ai, cleaned, lookup)), attempts: attempt };
      // 16 Dec: small talk gets a natural reply to what was said (greetingReply.js;
      // the fixed message when the prompt is missing or the reply is not usable)
      // 16 Dec round 2: random letters Step 3 refused ("wrgfuhdncfrhs") get a
      // light "looks like a typo" reply, not "outside what I can help with"
      const gr = require('./greetingReply');
      const small = result.ai_label === 'greeting' && result.status === 'reject';
      const typo = result.ai_label === 'reject' && result.status === 'reject' && gr.looksLikeTypo(cleaned.preprocessed_query);
      if (small || typo) {
        const g = await gr.greetingReply(cleaned.preprocessed_query, {
          on: options.greetingReplies, conversationId: options.conversationId, kind: typo ? 'typo' : 'greeting', fallback: typo ? result.message : undefined,
        });
        result.message = g.message;
        result.greeting_by = g.by;
        if (g.problem) console.log(`[DynamicRAG] greeting reply: ${g.problem} (the fixed message is used)`);
      }
      return result;
    }

    lastProblem = `AI reply could not be used: ${String(reply).slice(0, 200)}`;
    console.log(`[DynamicRAG] validateQuery attempt ${attempt}: ${lastProblem}`);
  }

  // We do NOT guess "accept" here. A wrong guess would send a poem request
  // through the whole chat, or block a real question with no reason.
  console.error(`[DynamicRAG] validateQuery gave up after ${MAX_ATTEMPTS} attempts. ${lastProblem}`);
  throw new ChatError(503, 'AI_UNAVAILABLE', 'I could not process your question right now. Please try again in a moment.');
}

module.exports = { validateQuery, readAiReply, decide, decideWithData, userMessage, topicsFound };
