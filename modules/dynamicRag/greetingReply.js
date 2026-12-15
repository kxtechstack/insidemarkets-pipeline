/**
 * modules/dynamicRag/greetingReply.js
 *
 * 16 Dec (Sneha: "whatever we say it gives back the same reply"): "hi",
 * "how are you", "okay", "thanks" all got the one fixed GREETING_MESSAGE.
 * Now the AI writes a short natural reply to what the user actually said
 * (Sneha: no switch for this). The fixed message stays the fallback.
 *
 * 16 Dec round 2 (Sneha: "still feels hardcoded, every reply ends with the
 * same list"): the AI now also sees the last few messages of THIS chat, so
 * it can say "hi again" and never repeats its own earlier wording, and the
 * prompt no longer gives it a list of topics to copy. A message of random
 * letters ("wrgfuhdncfrhs") that Step 3 refused gets a light "looks like a
 * typo" reply instead of "That is outside what I can help with".
 *
 * In plain words:
 *   - Only for a message Step 3 labelled "greeting" (small talk), or random
 *     letters Step 3 refused. Real questions are never touched.
 *   - 1 small AI call (prompt dynamic_rag_greeting_reply_v1). Only if the
 *     reply is the same as one of its earlier replies in this chat, it is
 *     asked once more.
 *   - Code checks the reply: short (at most 3 sentences, 320 letters), no
 *     numbers, no links, no source marks, never says which AI model it is.
 *     Emojis are taken off. Anything wrong, missing or slow = the fixed
 *     message (never an error for the user).
 */

const { GREETING_MESSAGE, GREETING_REPLY_PROMPT_ID } = require('./chatConfig');

const MIN_CHARS = 10;
const MAX_CHARS = 320;
const MAX_SENTENCES = 3;
const HISTORY_MESSAGES = 6;   // the last messages of the chat the AI sees
const clean = (t) => String(t == null ? '' : t).replace(/\s+/g, ' ').trim();
const EMOJI = /[\p{Extended_Pictographic}\u{FE0F}\u{200D}]/gu;
// never: a number (a made-up fact), a link, a source mark, markdown, or the model's own name
const NOT_ALLOWED = /\d|https?:|www\.|\[|\]|#|\*|\b(?:chatgpt|openai|llama|meta ai|gpt|language model|large language)\b/i;

/** Code's check of the AI's reply: the reply to show, or null. */
function checkReply(text) {
  const t = clean(String(text == null ? '' : text).replace(EMOJI, '')).replace(/\s+([.!?,])/g, '$1');
  if (t.length < MIN_CHARS || t.length > MAX_CHARS) return null;
  if (NOT_ALLOWED.test(t)) return null;
  const sentences = t.split(/(?<=[.!?])\s+/).filter(Boolean);
  if (sentences.length > MAX_SENTENCES) return null;
  return t;
}

/**
 * Random letters, not words: at most 3 words, no digits, and no word is an
 * ordinary English word ("wrgfuhdncfrhs", "byfvhjnfm"). A refused request in
 * real words ("write me a poem") is never this.
 */
function looksLikeTypo(text, isCommon = (w) => require('./runWorkflow').isCommonWord(w)) {
  const t = clean(text);
  if (!t || /\d/.test(t)) return false;
  const words = t.toLowerCase().split(' ').map((w) => w.replace(/[^\p{L}]/gu, '')).filter(Boolean);
  if (!words.length || words.length > 3) return false;
  return words.every((w) => w.length >= 4 && !isCommon(w));
}

// the last messages of this chat (newest last); tests give their own
let historyFn = null;
function useHistory(fn) { historyFn = fn; }
async function chatHistory(conversationId) {
  if (historyFn) return historyFn(conversationId);
  if (!conversationId) return [];
  const { createClient } = require('@supabase/supabase-js');
  const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY);
  const { data, error } = await supabase.from('dr_messages').select('role, content, created_at')
    .eq('conversation_id', conversationId).order('created_at', { ascending: false }).limit(HISTORY_MESSAGES);
  if (error) throw new Error(error.message);
  return (data || []).reverse();
}
const sameText = (a, b) => clean(a).toLowerCase().replace(/[^\p{L} ]/gu, '') === clean(b).toLowerCase().replace(/[^\p{L} ]/gu, '');

/**
 * The reply to small talk (or random letters).
 * @param typed    what the user wrote
 * @param options  { conversationId, kind: 'greeting' | 'typo', fallback, on (tests only) }
 * @returns { message, by: 'ai' | 'fixed', problem? }
 */
async function greetingReply(typed, options = {}) {
  const on = options.on != null ? Boolean(options.on) : true;   // (on = false only in tests)
  const fallback = options.fallback || GREETING_MESSAGE;
  if (!on) return { message: fallback, by: 'fixed' };
  const wt = require('./runWorkflow');
  try {
    const template = await wt.readPromptText(GREETING_REPLY_PROMPT_ID);
    if (!template) return { message: fallback, by: 'fixed', problem: `the prompt ${GREETING_REPLY_PROMPT_ID} is missing or off` };
    let history = [];
    try { history = await chatHistory(options.conversationId); } catch (e) { history = []; }   // no history = still a reply
    const earlier = history.filter((m) => m && m.role === 'assistant').map((m) => clean(m.content)).filter(Boolean);
    const vars = {
      message: clean(typed).slice(0, 300),
      kind: options.kind === 'typo' ? 'random letters, probably a typo' : 'small talk',
      chat: history.length ? history.map((m) => `${m.role === 'user' ? 'User' : 'You'}: ${clean(m.content).slice(0, 200)}`).join('\n') : 'nothing yet, this is the first message',
    };
    const messages = [{ role: 'user', content: wt.fillVars(template, vars) }];
    let ok = null;
    let last = '';
    for (const temperature of [0.9, 1.0]) {
      const reply = await wt.callAiText(messages, { temperature, max_tokens: 120, timeout: 15000, maxRetries: 1 });
      last = reply;
      const parsed = wt.readReplyText(reply);
      ok = checkReply(parsed && parsed.reply);
      if (!ok) break;
      if (!earlier.some((e) => sameText(e, ok))) break;   // new wording: done
      ok = null;                                           // the same words as before: asked once more
    }
    if (!ok) return { message: fallback, by: 'fixed', problem: `reply not usable: ${clean(last).slice(0, 160)}` };
    return { message: ok, by: 'ai' };
  } catch (err) {
    return { message: fallback, by: 'fixed', problem: `AI call failed: ${clean(err.message).slice(0, 120)}` };
  }
}

module.exports = { greetingReply, checkReply, looksLikeTypo, useHistory };
