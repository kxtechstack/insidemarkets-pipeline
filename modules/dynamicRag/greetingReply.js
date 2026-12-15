/**
 * modules/dynamicRag/greetingReply.js
 *
 * 16 Dec (Sneha: "whatever we say it gives back the same reply"): "hi",
 * "how are you", "okay", "thanks" all got the one fixed GREETING_MESSAGE.
 * Now the AI writes a short natural reply to what the user actually said,
 * then invites a business question (Sneha: no switch for this). The fixed
 * message stays the fallback.
 *
 * In plain words:
 *   - Only for a message Step 3 already labelled "greeting" (small talk).
 *     Questions, rejects and asks-back are never touched.
 *   - 1 small AI call (prompt dynamic_rag_greeting_reply_v1), only for
 *     greetings (a greeting makes no other AI call).
 *   - Code checks the reply: short (at most 3 sentences, 320 letters), no
 *     numbers, no links, no source marks, never says which AI model it is.
 *     Emojis are taken off. Anything wrong, missing or slow = the fixed
 *     message as before (never an error for the user).
 */

const { GREETING_MESSAGE, GREETING_REPLY_PROMPT_ID } = require('./chatConfig');

const MIN_CHARS = 10;
const MAX_CHARS = 320;
const MAX_SENTENCES = 3;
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
 * The reply to a greeting / small talk.
 * @returns { message, by: 'ai' | 'fixed', problem? }
 */
async function greetingReply(typed, options = {}) {
  const on = options.on != null ? Boolean(options.on) : true;   // (on = false only in tests)
  if (!on) return { message: GREETING_MESSAGE, by: 'fixed' };
  const wt = require('./runWorkflow');
  try {
    const template = await wt.readPromptText(GREETING_REPLY_PROMPT_ID);
    if (!template) return { message: GREETING_MESSAGE, by: 'fixed', problem: `the prompt ${GREETING_REPLY_PROMPT_ID} is missing or off` };
    const messages = [{ role: 'user', content: wt.fillVars(template, { message: clean(typed).slice(0, 300) }) }];
    const reply = await wt.callAiText(messages, { temperature: 0.7, max_tokens: 120, timeout: 15000, maxRetries: 1 });
    const parsed = wt.readReplyText(reply);
    const ok = checkReply(parsed && parsed.reply);
    if (!ok) return { message: GREETING_MESSAGE, by: 'fixed', problem: `reply not usable: ${clean(reply).slice(0, 160)}` };
    return { message: ok, by: 'ai' };
  } catch (err) {
    return { message: GREETING_MESSAGE, by: 'fixed', problem: `AI call failed: ${clean(err.message).slice(0, 120)}` };
  }
}

module.exports = { greetingReply, checkReply };
