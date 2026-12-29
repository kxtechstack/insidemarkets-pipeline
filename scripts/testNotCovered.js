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

    // 29 Dec (Govind slide 22, "Whats Surventis 2030 targets?": the AI said "The news does not
    // cover Surventis 2030 targets for Asian Paints ... the points are only about Surventis")
    const useSeq = (replies) => { asked = []; let k = 0; wt.useAi(async (messages, opts) => { asked.push({ messages, opts }); return JSON.stringify(replies[Math.min(k++, replies.length - 1)]); }); };
    const askQ = (q, extra = {}) => answerer.generateAnswer(run(), wf, { ...und, question_text: q, ...extra }, { request_id: 'r', original_query: q }, { save: false, detailed });
    const MISREAD = { covers_question: 'no', answer: 'The news does not cover Berger 2030 targets for Asian Paints in the Paints & Coatings industry; the points are only about Berger [2].' };
    await check(`${tag} 29 Dec: a question about ANOTHER company, the AI says "no" only because the news is not about the client -> not taken, asked once more, the second answer is shown`, async () => {
      useSeq([MISREAD, { covers_question: 'yes', answer: ANSWER }]);
      const a = await askQ('Whats Berger 2030 targets?');
      return (a.status === 'answered' && a.summary_by === 'ai' && /Rs 2,000 crore/.test(a.summary) && asked.length === 2 && !a.check.not_covered
        && a.check.problems.some((x) => /not about Asian Paints, which the question does not ask: not taken/.test(x))) || { st: a.status, by: a.summary_by, n: asked.length, c: a.check };
    });
    await check(`${tag} 29 Dec: both tries misread the same way -> code's own short answer from the points, never "the news does not answer"`, async () => {
      useSeq([MISREAD, MISREAD]);
      const a = await askQ('Whats Berger 2030 targets?');
      return (a.status !== 'nothing_found' && a.summary !== ANSWER_TEXT.nothing_answers && a.summary_by === 'code' && asked.length === 2 && a.sources.length > 0) || { st: a.status, s: a.summary, n: asked.length };
    });
    await check(`${tag} must not change (29 Dec): the question names the client -> "no" stays the honest message`, async () => {
      useSeq([MISREAD]);
      const a = await askQ('What are Asian Paints 2030 targets?');
      return (a.status === 'nothing_found' && asked.length === 1) || { st: a.status, n: asked.length };
    });
    await check(`${tag} must not change (29 Dec): the question says "our" / "we" -> "no" stays the honest message`, async () => {
      useSeq([MISREAD]);
      const a1 = await askQ('What are our 2030 targets?');
      useSeq([MISREAD]);
      const a2 = await askQ('How do we compare on 2030 targets?');
      return (a1.status === 'nothing_found' && a2.status === 'nothing_found') || [a1.status, a2.status];
    });
    await check(`${tag} must not change (29 Dec): about the client's own business (Step 5) -> "no" stays the honest message`, async () => {
      useSeq([MISREAD]);
      const a = await askQ('Whats the 2030 target situation?', { about_own_business: true });
      return (a.status === 'nothing_found' && asked.length === 1) || { st: a.status, n: asked.length };
    });
    await check(`${tag} must not change (29 Dec): a "no" whose reason does not name the client -> the honest message, one call`, async () => {
      useSeq([{ covers_question: 'no', answer: 'The points do not give any 2030 targets for Berger [2].' }]);
      const a = await askQ('Whats Berger 2030 targets?');
      return (a.status === 'nothing_found' && asked.length === 1) || { st: a.status, n: asked.length };
    });
  }
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
