/**
 * scripts/testGreetingReply.js
 *
 * Tests for the natural reply to small talk (modules/dynamicRag/greetingReply.js
 * and its hook in validateQuery.js). No server, no database, no real AI.
 *
 * Run: node scripts/testGreetingReply.js
 */
require('dotenv').config();
const path = require('path');

// fake database (the Step 3 prompt) and fake Step 3 AI, before validateQuery is loaded
let step3Label = 'greeting';
const supabasePath = require.resolve('@supabase/supabase-js');
require.cache[supabasePath] = { id: supabasePath, filename: supabasePath, loaded: true, exports: {
  createClient: () => ({ from: () => { const q = { select: () => q, eq: () => q, maybeSingle: async () => ({ data: { prompt_template: 'STEP3' }, error: null }) }; return q; } }),
} };
const llmPath = require.resolve(path.join(__dirname, '../modules/llmClient'));
let step3Calls = 0;
require.cache[llmPath] = { id: llmPath, filename: llmPath, loaded: true, exports: {
  callLLM: async () => { step3Calls += 1; return JSON.stringify({ status: step3Label, reason: 'test', clarification_question: step3Label === 'clarification' ? 'Which market do you mean?' : '' }); },
} };

const wt = require('../modules/dynamicRag/runWorkflow');
const gr = require('../modules/dynamicRag/greetingReply');
const { validateQuery } = require('../modules/dynamicRag/validateQuery');
const { GREETING_MESSAGE, REJECT_MESSAGE } = require('../modules/dynamicRag/chatConfig');

let pass = 0;
let fail = 0;
async function check(name, fn) {
  try {
    const r = await fn();
    if (r === true) { pass += 1; console.log(`  ok   ${name}`); } else { fail += 1; console.log(`  FAIL ${name}\n       ${JSON.stringify(r).slice(0, 600)}`); }
  } catch (e) { fail += 1; console.log(`  FAIL ${name}\n       threw: ${e.stack}`); }
}

let asked = [];
const prompts = { dynamic_rag_greeting_reply_v1: 'GREET [{{kind}}] {{message}} CHAT: {{chat}}' };
let history = [];
gr.useHistory(async () => history);
wt.usePrompts(async (id) => prompts[id] || null);
const fakeAi = (reply) => { asked = []; wt.useAi(async (m, o) => { asked.push({ m, o }); if (reply instanceof Error) throw reply; return typeof reply === 'string' ? reply : JSON.stringify(reply); }); };
const cleaned = (q) => ({ preprocessed_query: q, companies_named: [], places_named: [] });

(async () => {
  console.log('\n1. The old fixed message');
  await check('turned off (tests only): "how are you" gets the fixed message, no extra AI call', async () => {
    fakeAi({ reply: 'I am doing well, thanks for asking. What would you like to look into today?' });
    step3Label = 'greeting';
    const r = await validateQuery(cleaned('how are you'), { greetingReplies: false });
    return (r.status === 'reject' && r.message === GREETING_MESSAGE && asked.length === 0) || r;
  });
  await check('on by default (no switch): the AI reply', async () => {
    fakeAi({ reply: 'Doing well, thank you. What can I look into for you?' });
    const r = await validateQuery(cleaned('how are you'), {});
    return (r.message === 'Doing well, thank you. What can I look into for you?' && asked.length === 1) || r;
  });

  console.log('\n2. The reply');
  await check('"how are you" -> the AI reply to what was said (1 extra call, the typed text in the prompt)', async () => {
    fakeAi({ reply: 'I am doing well, thanks for asking. What would you like to look into today?' });
    step3Label = 'greeting';
    const r = await validateQuery(cleaned('how are you'), { greetingReplies: true });
    return (r.status === 'reject' && r.ai_label === 'greeting' && r.message === 'I am doing well, thanks for asking. What would you like to look into today?' && r.greeting_by === 'ai'
      && asked.length === 1 && /GREET \[small talk\] how are you/.test(asked[0].m[0].content)) || { r, asked: asked.length };
  });
  await check('only greetings: a question (accept), a reject and an ask-back never get the AI reply', async () => {
    fakeAi({ reply: 'Hello there, happy to help with your question.' });
    step3Label = 'accept';
    const a = await validateQuery(cleaned('What is Berger doing?'), { greetingReplies: true });
    step3Label = 'reject';
    const b = await validateQuery(cleaned('write me a poem'), { greetingReplies: true });
    step3Label = 'clarification';
    const c = await validateQuery(cleaned('tell me something'), { greetingReplies: true });
    step3Label = 'greeting';
    return (a.status === 'accept' && a.message === null && b.message === REJECT_MESSAGE && c.status === 'clarification' && asked.length === 0) || { a, b, c, asked: asked.length };
  });
  const fallback = async (name, reply) => check(`the fixed message when ${name}`, async () => {
    fakeAi(reply);
    const r = await validateQuery(cleaned('okay'), { greetingReplies: true });
    return (r.status === 'reject' && r.message === GREETING_MESSAGE && r.greeting_by === 'fixed') || r;
  });
  await fallback('the AI call fails', new Error('timeout'));
  await fallback('the reply is not readable', 'sorry');
  await fallback('the reply has a number (could be a made-up fact)', { reply: 'Great. Berger grew 13% this quarter, want to know more?' });
  await fallback('the reply names the AI model', { reply: 'Hi, I am ChatGPT. What can I do for you?' });
  await fallback('the reply is too long (more than 3 sentences)', { reply: 'Okay. Sure. Fine. Great. What next?' });
  await fallback('the reply is empty', { reply: '' });
  await check('the fixed message when the prompt is missing or off', async () => {
    const keep = prompts.dynamic_rag_greeting_reply_v1;
    delete prompts.dynamic_rag_greeting_reply_v1;
    fakeAi({ reply: 'Okay, glad that helps. What would you like to look at next?' });
    const r = await validateQuery(cleaned('okay'), { greetingReplies: true });
    prompts.dynamic_rag_greeting_reply_v1 = keep;
    return (r.message === GREETING_MESSAGE && asked.length === 0) || r;
  });

  console.log('\n2b. Round 2: the chat so far, no repeats, random letters');
  await check('the AI sees the last messages of this chat (to say "hi again" and not repeat itself)', async () => {
    history = [{ role: 'user', content: 'hi' }, { role: 'assistant', content: 'Hi there, what can I help you with today?' }, { role: 'user', content: 'hi' }];
    fakeAi({ reply: 'Hi again! What would you like to look into?' });
    const r = await validateQuery(cleaned('hi'), {});
    history = [];
    return (r.message === 'Hi again! What would you like to look into?' && /CHAT: User: hi\nYou: Hi there, what can I help you with today\?\nUser: hi/.test(asked[0].m[0].content)) || { r, p: asked[0] && asked[0].m[0].content };
  });
  await check('a reply the same as an earlier one in the chat: asked once more, the new one used', async () => {
    history = [{ role: 'assistant', content: 'Hi there, what can I help you with today?' }];
    let n = 0;
    asked = [];
    wt.useAi(async (m, o) => { asked.push({ m, o }); n += 1; return JSON.stringify({ reply: n === 1 ? 'Hi there, what can I help you with today?' : 'Hello again, anything I can dig into for you?' }); });
    const r = await validateQuery(cleaned('hi'), {});
    history = [];
    return (r.message === 'Hello again, anything I can dig into for you?' && asked.length === 2 && asked[1].o.temperature > asked[0].o.temperature) || { r, n };
  });
  await check('random letters refused by Step 3 -> the light typo reply (kind "typo" in the prompt)', async () => {
    fakeAi({ reply: 'Looks like a small typo there. What did you mean to ask?' });
    step3Label = 'reject';
    const r = await validateQuery(cleaned('wrgfuhdncfrhs'), {});
    step3Label = 'greeting';
    return (r.status === 'reject' && r.message === 'Looks like a small typo there. What did you mean to ask?' && /\[random letters/.test(asked[0].m[0].content)) || r;
  });
  await check('a real refused request ("write me a poem") keeps the reject message, no AI reply; a typo whose AI reply fails keeps the reject message', async () => {
    fakeAi({ reply: 'Looks like a typo, what did you mean?' });
    step3Label = 'reject';
    const a = await validateQuery(cleaned('write me a poem'), {});
    const aCalls = asked.length;
    fakeAi(new Error('down'));
    const b = await validateQuery(cleaned('wrgfuhdncfrhs'), {});
    step3Label = 'greeting';
    return (a.message === REJECT_MESSAGE && aCalls === 0 && b.message === REJECT_MESSAGE) || { a, b, aCalls };
  });
  await check('looksLikeTypo(): random letters yes; real words, numbers or long messages no', async () => {
    const r = ['wrgfuhdncfrhs', 'byfvhjnfm', 'write me a poem', 'asdf 123', 'hello', 'this is a long message of words'].map((x) => gr.looksLikeTypo(x));
    return JSON.stringify(r) === JSON.stringify([true, true, false, false, false, false]) || r;
  });

  console.log('\n3. Code check of the reply');
  await check('emojis are taken off, a good reply kept as it is', async () => {
    const r = [gr.checkReply('Hi there 😊 What would you like to know today?'), gr.checkReply('You are welcome. Happy to help with anything else on your market.')];
    return (r[0] === 'Hi there What would you like to know today?' && r[1] === 'You are welcome. Happy to help with anything else on your market.') || r;
  });
  await check('refused: a link, a source mark, markdown, too short', async () => {
    const r = [gr.checkReply('See https://x.com for more.'), gr.checkReply('Hi [1] there, what next?'), gr.checkReply('**Hi** there, what next?'), gr.checkReply('Hi')];
    return r.every((x) => x === null) || r;
  });

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
