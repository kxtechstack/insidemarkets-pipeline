/**
 * scripts/testWordingReview.js
 *
 * 22 Dec, Govind's review slides 9, 11 and 12 (wording):
 *   #9  "Where is Ingevity U.K. Ltd based?": "I could not write a checked
 *       summary" over a news text cut with "subject…"
 *   #11 "The user need not know which step etc.": "The facts step found
 *       nothing to report", "No news found for <our own search words>"
 *   #12 "Essar Ports Ltd": "I could not write a checked summary, so here are
 *       the 26 news items" (no answer at all)
 * No server, no database, no real AI.
 *
 *   node scripts/testWordingReview.js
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
const ING = 'On 2026-12-16, Pacific Avenue Capital Partners announced that an affiliate entered into a definitive agreement to acquire the Advanced Polymer Technologies business operated by Ingevity U.K. Ltd from Ingevity Corporation and its affiliate. The transaction is valued at up to $200 million, subject to customary closing conditions and regulatory approvals, and is expected to close in the first quarter.';
const cut = answerer.cutAtSentence;

(async () => {
  console.log('\n#9 a news text in a list ends at a whole sentence');
  await check('the Ingevity text ends at "...and its affiliate." (no "subject…")', async () => {
    const t = cut(ING, 300);
    return (/its affiliate\.$/.test(t) && !/…/.test(t) && !/subject/.test(t)) || t;
  });
  await check('"U.K." and "Ltd." inside a sentence are not sentence ends', async () => {
    const t = cut('Ingevity U.K. Ltd. sold a unit to Pacific Avenue for a large sum of money in a long deal that took many months to agree. More text follows here after that.', 140);
    return (/agree\.$/.test(t)) || t;
  });
  await check('a text whose only dot in reach is in "U.K." is NOT cut there (cut at a word instead)', async () => {
    const txt = 'The unit was sold by its owner after a long sale process that lasted many months to the buyer Ingevity U.K. Ltd and other partners in the deal that closed late.';
    const t = cut(txt, txt.indexOf(' and other') + 2);
    return (!/U\.K\.$/.test(t) && /…$/.test(t)) || t;
  });
  await check('must not change: a short text stays whole; a text with no sentence end in reach is cut at a word ("…")', async () => {
    const a = cut('Short text.', 300);
    const b = cut('word '.repeat(100), 50);
    return (a === 'Short text.' && /…$/.test(b) && b.length <= 52) || [a, b];
  });

  console.log('\n#9 / #12 news naming the company but no checked point: the AI writes the answer (detailed on)');
  const run = () => ({
    results: {
      T1: { capability: 'retrieve_data', status: 'done', output: { items: [{ source_id: 'm1', title: 'Pacific Avenue agrees to acquire Ingevity APT business', module: 'market', date: '2026-12-16', text: ING, companies: ['Ingevity'] }] } },
      T2: { capability: 'extract_facts', status: 'done', output: { facts: [], note: 'nothing found' } },
    },
    sources: { m1: { module: 'market', title: 'Pacific Avenue agrees to acquire Ingevity APT business', date: '2026-12-16', text: ING } },
    ai: { budget: 10, used: 3, kept_for_answer: 1 },
  });
  const wf = { tasks: [{ task_id: 'T1', capability: 'retrieve_data', inputs: { query: 'Ingevity headquarters', companies: ['Ingevity'] } }, { task_id: 'T2', capability: 'extract_facts', inputs: { evidence: ['T1.output'] }, depends_on: ['T1'] }] };
  const und = { question_text: 'Where is Ingevity U.K. Ltd based?', client: { company_name: 'Asian Paints', industry: 'Paints & Coatings' } };
  let calls = 0;
  wt.usePrompts(async (id) => ({ dynamic_rag_answer_v1: 'SHORT {{question}} {{points}}', dynamic_rag_answer_detailed_v1: 'DETAILED {{question}} {{points}}' }[id] || null));
  const ask = (reply, detailed) => { calls = 0; wt.useAi(async () => { calls += 1; return JSON.stringify(reply); }); return answerer.generateAnswer(run(), wf, und, { request_id: 'r', original_query: und.question_text }, { save: false, detailed }); };
  const PARTLY = { covers_question: 'partly', answer: 'The news does not say where Ingevity U.K. Ltd is based, but it reports that Pacific Avenue agreed to acquire its Advanced Polymer Technologies business [1].' };
  await check('detailed on: ONE AI call, the AI answer on top (no "I could not write a checked summary")', async () => {
    const a = await ask(PARTLY, true);
    return (calls === 1 && a.summary_by === 'ai' && /does not say where Ingevity/.test(a.summary) && !/could not write/.test(a.answer_text) && a.status === 'answered') || { calls, s: a.summary, c: a.check };
  });
  await check('detailed on, the AI says the news does not cover it -> the honest message', async () => {
    const a = await ask({ covers_question: 'no', answer: 'Not covered [1].' }, true);
    return (a.status === 'nothing_found' && a.summary === ANSWER_TEXT.nothing_answers) || { st: a.status, s: a.summary };
  });
  await check('must not change (detailed off): code\'s list, NO AI call, with the new plain intro', async () => {
    const a = await ask(PARTLY, false);
    return (calls === 0 && a.summary_by === 'code' && /^Our intelligence has no direct answer to this question\. Here is the 1 item that names it/.test(a.summary) && !/could not write/.test(a.answer_text)) || { calls, s: a.summary };
  });

  console.log('\n#11 our own steps and search words are not shown');
  await check('"The facts step found nothing to report" and "No news found for ..." are not in the answer text or body; kept in hidden_limits', async () => {
    const r = run();
    r.results.T4 = { capability: 'validate_evidence', status: 'done', output: { status: 'partial', limitations: ['the search T3 "Ingevity UK office address" found nothing', 'T2 (extract_facts) found nothing to report'] } };
    const wf2 = { tasks: [...wf.tasks, { task_id: 'T4', capability: 'validate_evidence', inputs: { findings: ['T2.output'] } }] };
    wt.useAi(async () => JSON.stringify(PARTLY));
    const a = await answerer.generateAnswer(r, wf2, und, { request_id: 'r', original_query: und.question_text }, { save: false, detailed: true });
    const all = [...a.limits, ...(a.hidden_limits || [])];
    return (!/step found nothing|No news found for/.test(a.answer_text) && !/step found nothing|No news found for/.test(a.body || '') && !a.limits.some((l) => /step found nothing|No news found for/.test(l))
      && all.some((l) => /No news found for "Ingevity UK office address"/.test(l))) || { limits: a.limits, hidden: a.hidden_limits, t: a.answer_text };
  });
  await check('must not change: a line that matters to the user (dates with no news, different numbers, no comparison table) is still shown', async () => {
    const shown = ['Some sources give different numbers for the same thing (see the facts)', 'No comparison table is shown: the news gave both sides on too few points'];
    const t = answerer.renderAnswer('Answer [1].', [], { level: 'some', label: 'Some evidence.' }, shown, []);
    return (shown.every((l) => t.includes(l))) || t;
  });
  await check('the "nothing found" sentence no longer points to "the searches below"', async () => !/searches below/.test(ANSWER_TEXT.nothing_found) || ANSWER_TEXT.nothing_found);

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
