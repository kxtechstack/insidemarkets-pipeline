/**
 * scripts/testAnswerRetry.js
 *
 * 22 Dec (baseline q22 "Which startups raised money recently?"): the AI's
 * first sentence had a number not in the news ("13.4"), the check took it out,
 * the rest leaned on it, so the whole AI answer was thrown away and the user
 * got a plain list of 24 news. An answer that fails the check is now asked for
 * ONCE more, while an AI call is left, with the problems found (prompt
 * dynamic_rag_answer_fix_v1). No server, no database, no real AI.
 *
 *   node scripts/testAnswerRetry.js
 */
'use strict';
require('dotenv').config();
const answerer = require('../modules/dynamicRag/generateAnswer');
const wt = require('../modules/dynamicRag/runWorkflow');

let pass = 0; let fail = 0;
async function check(name, fn) {
  try {
    const r = await fn();
    if (r === true) { pass += 1; console.log(`  ok   ${name}`); } else { fail += 1; console.log(`  FAIL ${name}\n       ${JSON.stringify(r).slice(0, 700)}`); }
  } catch (e) { fail += 1; console.log(`  FAIL ${name}\n       threw: ${e.stack}`); }
}
const NX = 'NxLite closed its Series A at just over 9,000,000 dollars, and the total raise reached roughly 13,000,000 dollars, led by Crabtree Lane Alt.';
const GP = 'Genesis Park made a capital injection into Star Step Performance Coatings Group to refinance debt and fund bolt-on purchases.';
const run = (ai = { budget: 10, used: 3, kept_for_answer: 1 }) => ({
  results: { s1: { capability: 'retrieve_data', status: 'done', output: { items: [
    { source_id: 'n1', title: 'NxLite closes expanded Series A funding', module: 'market', date: '2026-07-16', text: NX },
    { source_id: 'n2', title: 'Genesis Park injects capital into Star Step', module: 'market', date: '2026-11-12', text: GP },
  ] } } },
  sources: {
    n1: { module: 'market', title: 'NxLite closes expanded Series A funding', date: '2026-07-16', text: NX },
    n2: { module: 'market', title: 'Genesis Park injects capital into Star Step', date: '2026-11-12', text: GP },
  },
  ai,
});
const wf = { tasks: [{ id: 's1', capability: 'retrieve_data', inputs: { query: 'startup funding rounds' } }] };
const und = { question_text: 'Which startups raised money recently?', client: { company_name: 'Asian Paints', industry: 'Paints & Coatings' } };
const BAD = 'NxLite raised 13.4 million dollars in its expanded Series A [1]. It was the clearest startup round [1][2].';
const GOOD = 'NxLite raised roughly 13,000,000 dollars in its expanded Series A, the clearest startup round [1]. Genesis Park also put capital into Star Step [2].';
let asked = [];
const useReplies = (...replies) => { asked = []; wt.useAi(async (messages, opts) => { asked.push({ messages: messages.map((m) => ({ ...m })), opts }); const r = replies[Math.min(asked.length - 1, replies.length - 1)]; return JSON.stringify(r); }); };
let prompts = {};
const setPrompts = (fix) => { prompts = { dynamic_rag_answer_v1: 'SHORT {{question}} {{points}}', dynamic_rag_answer_detailed_v1: 'DETAILED {{question}} {{points}}', ...(fix ? { dynamic_rag_answer_fix_v1: 'FIX THESE\n{{problems}}' } : {}) }; };
wt.usePrompts(async (id) => prompts[id] || null);
const ask = (r = run(), detailed = true) => answerer.generateAnswer(r, wf, und, { request_id: 'r', original_query: und.question_text }, { save: false, detailed });

(async () => {
  setPrompts(true);
  await check('a first answer with a made-up number (13.4) -> asked once more WITH the problems; the good second answer is used', async () => {
    useReplies({ answer: BAD }, { answer: GOOD });
    const a = await ask();
    const second = asked[1] && asked[1].messages;
    return (asked.length === 2 && a.ai_calls === 2 && a.summary_by === 'ai' && /13,000,000/.test(a.summary) && !/13\.4/.test(a.summary)
      && second.length === 3 && second[1].role === 'assistant' && /13\.4/.test(second[1].content) && second[2].role === 'user' && /^FIX THESE/.test(second[2].content) && /13/.test(second[2].content)
      && asked[1].opts.temperature === 0.3 && a.check.asked_again === 'with the problems found' && a.status === 'answered') || { n: asked.length, s: a.summary, c: a.check };
  });
  await check('25 Dec (opp1): a reply cut off before its JSON closed -> its whole sentences are used as the AI answer (not the plain list), with a note; a reply that is not JSON at all is still not used', async () => {
    const cutRaw = '{"covers_question":"yes","answer":"NxLite raised roughly 13,000,000 dollars in its expanded Series A, the clearest startup round [1].\n\nGenesis Park also put capital into Star Step [2]. It also plann';
    asked = []; wt.useAi(async (messages, opts) => { asked.push({ messages, opts }); return cutRaw; });
    const a = await ask();
    asked = []; wt.useAi(async (messages, opts) => { asked.push({ messages, opts }); return 'sorry, I cannot'; });
    const b = await ask();
    return (a.summary_by === 'ai' && /Star Step \[2\]\.$/.test(a.summary) && !/plann/.test(a.summary) && (a.check.problems || []).some((x) => /cut off/.test(x)) && !/\n/.test(a.summary.replace(/\n\n/g, ' '))
      && b.summary_by !== 'ai') || { a: a.summary, by: a.summary_by, p: a.check.problems, b: b.summary_by };
  });
  await check('the second answer fails too -> code\'s answer (as before), no third call', async () => {
    useReplies({ answer: BAD }, { answer: BAD });
    const a = await ask();
    return (asked.length === 2 && a.summary_by === 'code' && a.status === 'answered') || { n: asked.length, by: a.summary_by };
  });
  await check('the fix prompt missing -> the same prompt asked again (no words written by code)', async () => {
    setPrompts(false);
    useReplies({ answer: BAD }, { answer: GOOD });
    const a = await ask();
    setPrompts(true);
    return (asked.length === 2 && asked[1].messages.length === 1 && a.summary_by === 'ai' && /missing or off/.test(a.check.asked_again)) || { n: asked.length, m: asked[1] && asked[1].messages.length, c: a.check.asked_again };
  });
  await check('24 Dec: a summary sentence that says itself "not a new announcement" is taken out, no extra AI call, the rest stays', async () => {
    useReplies({ answer: `${GOOD} Genesis Park also appears in an older report, not a new funding announcement [2].` });
    const a = await ask();
    return (asked.length === 1 && a.summary_by === 'ai' && /NxLite raised/.test(a.summary) && /Star Step/.test(a.summary) && !/older report/.test(a.summary) && a.check.problems.some((x) => /says itself it is not what was asked/.test(x))) || { n: asked.length, s: a.summary, c: a.check };
  });
  await check('must not change (24 Dec, short answer too): the same good answer without such a line is shown whole', async () => {
    useReplies({ answer: GOOD });
    const a = await ask(run(), false);
    return (asked.length === 1 && a.summary_by === 'ai' && /Star Step/.test(a.summary) && !a.check.problems.some((x) => /says itself/.test(x))) || { s: a.summary, c: a.check };
  });
  await check('must not change: a good first answer -> ONE AI call, nothing asked again', async () => {
    useReplies({ answer: GOOD }, { answer: BAD });
    const a = await ask();
    return (asked.length === 1 && a.ai_calls === 1 && a.summary_by === 'ai' && !a.check.asked_again) || { n: asked.length, c: a.check };
  });
  await check('must not change: only ONE AI call left for the answer -> not asked again, code\'s answer', async () => {
    useReplies({ answer: BAD }, { answer: GOOD });
    const a = await ask(run({ budget: 4, used: 4, kept_for_answer: 1 }));
    return (asked.length === 1 && a.summary_by === 'code' && !a.check.asked_again) || { n: asked.length, c: a.check };
  });
  await check('must not change: covers_question "no" -> the honest message after ONE call (never asked again)', async () => {
    useReplies({ covers_question: 'no', answer: 'Not covered [1].' }, { answer: GOOD });
    const a = await ask();
    return (asked.length === 1 && a.status === 'nothing_found') || { n: asked.length, st: a.status };
  });
  await check('the short answer (detailed off) is asked again the same way', async () => {
    useReplies({ answer: BAD }, { answer: GOOD });
    const a = await ask(run(), false);
    return (asked.length === 2 && /^SHORT/.test(asked[0].messages[0].content) && a.summary_by === 'ai' && /13,000,000/.test(a.summary)) || { n: asked.length, s: a.summary };
  });
  // 22 Dec (Govind review #10): the first sentence alone was taken out, the rest stood on its own
  const LOST_FIRST = 'NxLite raised 13.4 million dollars in its Series A [1]. Genesis Park put capital into Star Step Performance Coatings Group [2].';
  const DET = [{ heading: 'Star Step capital', text: 'Genesis Park made a capital injection into Star Step Performance Coatings Group to refinance debt and fund bolt-on purchases [2].' }];
  await check('#10: only the FIRST sentence taken out -> asked once more (with that problem); a good second answer is used', async () => {
    useReplies({ answer: LOST_FIRST, details: DET }, { answer: GOOD });
    const a = await ask();
    return (asked.length === 2 && /13,000,000/.test(a.summary) && /direct answer\) was taken out/.test(asked[1].messages[2].content) && a.check.passed === true) || { n: asked.length, s: a.summary, c: a.check };
  });
  await check('#10 must not get worse: the second answer fails completely -> the FIRST answer without its first sentence, with its details (as before 22 Dec)', async () => {
    useReplies({ answer: LOST_FIRST, details: DET }, { answer: 'NxLite raised 13.4 million dollars [1].' });
    const a = await ask();
    return (asked.length === 2 && a.summary_by === 'ai' && /^Genesis Park put capital/.test(a.summary) && /refinance debt/.test(a.summary) && /first one is shown/.test(a.check.asked_again_result) && a.status === 'answered') || { n: asked.length, s: a.summary, c: a.check };
  });
  await check('#10 must not get worse: the second AI call fails -> the first answer without its first sentence', async () => {
    let n = 0;
    asked = [];
    wt.useAi(async (messages) => { n += 1; asked.push({ messages }); if (n === 2) throw new Error('timeout'); return JSON.stringify({ answer: LOST_FIRST, details: DET }); });
    const a = await ask();
    return (n === 2 && a.summary_by === 'ai' && /^Genesis Park put capital/.test(a.summary) && /refinance debt/.test(a.summary)) || { n, s: a.summary, c: a.check };
  });
  await check('#10 must not change: only ONE AI call left -> the answer without its first sentence, as before, one call', async () => {
    useReplies({ answer: LOST_FIRST }, { answer: GOOD });
    const a = await ask(run({ budget: 4, used: 4, kept_for_answer: 1 }));
    return (asked.length === 1 && a.summary_by === 'ai' && /^Genesis Park put capital/.test(a.summary)) || { n: asked.length, s: a.summary };
  });
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
