/**
 * scripts/testNotCovered.js
 *
 * 22 Dec (baseline q88 "Latest news on the cement industry in India" answered
 * from the chairman's letter of an annual report, the answer itself saying
 * "this is not a cement-industry update"): the answer prompt now says whether
 * the points cover the question (covers_question: yes / partly / no). "no" ->
 * the honest "the news in your data does not answer this question" message.
 * No field, "yes" or "partly" -> exactly as before. No server, no database,
 * no real AI.
 *
 *   node scripts/testNotCovered.js
 */
'use strict';
require('dotenv').config();
const answerer = require('../modules/dynamicRag/generateAnswer');
const wt = require('../modules/dynamicRag/runWorkflow');
const { ANSWER_TEXT } = require('../modules/dynamicRag/chatConfig');

let pass = 0; let fail = 0;
async function check(name, fn) {
  try {
    const r = await fn();
    if (r === true) { pass += 1; console.log(`  ok   ${name}`); } else { fail += 1; console.log(`  FAIL ${name}\n       ${JSON.stringify(r).slice(0, 700)}`); }
  } catch (e) { fail += 1; console.log(`  FAIL ${name}\n       threw: ${e.stack}`); }
}
const LETTER = 'India is on an extraordinary trajectory and is brimming with bold reforms. We step into the new financial year with renewed momentum and thank our stakeholders.';
const run = () => ({
  results: { s1: { capability: 'retrieve_data', status: 'done', output: { items: [
    { source_id: 'd1', title: 'Asian Paints Annual Report FY25-26', module: 'custom', date: null, text: LETTER },
    { source_id: 'n2', title: 'Berger plans Rs 2,000 crore plants', module: 'competitor', date: '2026-12-10', text: 'Berger Paints plans Rs 2,000 crore of new plants in West Bengal and Odisha.' },
  ] } } },
  sources: {
    d1: { module: 'custom', title: 'Asian Paints Annual Report FY25-26', date: null, text: LETTER },
    n2: { module: 'competitor', title: 'Berger plans Rs 2,000 crore plants', date: '2026-12-10', text: 'Berger Paints plans Rs 2,000 crore of new plants in West Bengal and Odisha.' },
  },
  ai: { budget: 10, used: 3, kept_for_answer: 1 },
});
const wf = { tasks: [{ id: 's1', capability: 'retrieve_data' }] };
const und = { question_text: 'Latest news on the cement industry in India', client: { company_name: 'Asian Paints', industry: 'Paints & Coatings' } };
const ANSWER = 'Berger Paints plans Rs 2,000 crore of new plants in West Bengal and Odisha [2].';
let asked = [];
const useFake = (reply) => { asked = []; wt.useAi(async (messages, opts) => { asked.push({ messages, opts }); return JSON.stringify(reply); }); };
wt.usePrompts(async (id) => ({ dynamic_rag_answer_v1: 'SHORT {{question}} {{points}}', dynamic_rag_answer_detailed_v1: 'DETAILED {{question}} {{points}}' }[id] || null));
const ask = (detailed) => answerer.generateAnswer(run(), wf, und, { request_id: 'r', original_query: und.question_text }, { save: false, detailed });

(async () => {
  for (const detailed of [true, false]) {
    const tag = detailed ? 'detailed' : 'short';
    await check(`${tag}: covers_question "no" -> nothing_found, the honest message, no sources, one AI call only`, async () => {
      useFake({ covers_question: 'no', answer: 'The supplied news does not cover the cement industry [1].', details: [] });
      const a = await ask(detailed);
      return (a.status === 'nothing_found' && a.summary === ANSWER_TEXT.nothing_answers && a.sources.length === 0 && a.sections.length === 0
        && a.confidence.level === 'not_enough' && a.ai_calls === 1 && asked.length === 1 && a.check.not_covered && a.answer_text.startsWith(ANSWER_TEXT.nothing_answers)) || { st: a.status, s: a.summary, c: a.check, n: a.ai_calls };
    });
    await check(`${tag}: "No" with capitals or spaces counts the same`, async () => {
      useFake({ covers_question: ' No ', answer: 'Not covered [1].' });
      const a = await ask(detailed);
      return a.status === 'nothing_found' || a.status;
    });
    await check(`${tag} must not change: covers_question "partly" or "yes" -> answered as before`, async () => {
      useFake({ covers_question: 'partly', answer: ANSWER });
      const a = await ask(detailed);
      useFake({ covers_question: 'yes', answer: ANSWER });
      const b = await ask(detailed);
      return (a.status === 'answered' && /Rs 2,000 crore/.test(a.summary) && b.status === 'answered' && !a.check.not_covered) || { a: [a.status, a.summary], b: b.status };
    });
    await check(`${tag} must not change: no covers_question field (older prompt) -> answered as before`, async () => {
      useFake({ answer: ANSWER });
      const a = await ask(detailed);
      return (a.status === 'answered' && a.summary_by === 'ai' && /Rs 2,000 crore/.test(a.summary)) || { st: a.status, s: a.summary };
    });
    await check(`${tag} must not change: any other value ("not sure") -> answered as before`, async () => {
      useFake({ covers_question: 'not sure', answer: ANSWER });
      const a = await ask(detailed);
      return a.status === 'answered' || a.status;
    });
  }
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
