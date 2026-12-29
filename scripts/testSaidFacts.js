/**
 * scripts/testSaidFacts.js
 *
 * 29 Dec (Govind slide 22, "Whats Surventis 2030 targets?", "Repetitive
 * Information"): the answer gave the 6 targets with their numbers, and the
 * Facts list under it gave the same 6 again, number for number. Now, under an
 * answer the AI wrote, the Facts list keeps only the facts the answer has not
 * already given (same figures, names and most of the wording). A fact with no
 * figure is never left out; when every fact was given, there is no Facts list.
 * Code's own answer (no AI answer) keeps the whole list, as before.
 * No server, no database, no real AI.
 *
 *   node scripts/testSaidFacts.js
 */
'use strict';
require('dotenv').config();
const answerer = require('../modules/dynamicRag/generateAnswer');
const { saidAbove } = require('../modules/dynamicRag/detailedAnswer');
const wt = require('../modules/dynamicRag/runWorkflow');

let pass = 0; let fail = 0;
async function check(name, fn) {
  try {
    const r = await fn();
    if (r === true) { pass += 1; console.log(`  ok   ${name}`); } else { fail += 1; console.log(`  FAIL ${name}\n       ${JSON.stringify(r).slice(0, 700)}`); }
  } catch (e) { fail += 1; console.log(`  FAIL ${name}\n       threw: ${e.stack}`); }
}

const ANSWER = 'Surventis 2030 targets include cutting operational and purchased-energy emissions by 50%, getting more than 90% of electricity from renewables, reducing purchased raw materials carbon footprint by 20%, lowering energy intensity by 30%, and sourcing over 35% of assessed sales from sustainable solutions [1][2]. Operational and purchased-energy emissions were already down 45% from 2018 [1].';
const FACTS = [
  'Surventis aims for a 50% reduction in operational and purchased-energy emissions by 2030.',
  'Surventis has a goal of exceeding 90% renewable electricity by 2030.',
  'Surventis has a 30 percent reduction goal for energy intensity.',
  'Surventis reported operational and purchased-energy emissions down 45% since 2018.',
  'More than 70% of global electricity need is met from renewable sources.',
  'Surventis has a 2030 roadmap guiding future work.',
];
const TEXT = 'Surventis aims for a 50% reduction by 2030, more than 90% renewable electricity (70% now), a 20% raw material cut, a 30% energy intensity goal and over 35% sustainable sales. Emissions are down 45% since 2018. A 2030 roadmap guides future work.';

console.log('\n29 Dec: a fact the answer already gives is not said again in the Facts list');
check('saidAbove: the facts whose figures, names and wording are in the answer -> said; a new figure (70%) or no figure (roadmap) -> not said', async () => {
  const got = FACTS.map((f) => saidAbove(f, ANSWER));
  return JSON.stringify(got) === JSON.stringify([true, true, true, true, false, false]) || got;
});
check('saidAbove must not: the same number about something else (Berger 30% price cut) is not said; an empty answer says nothing', async () =>
  (!saidAbove('Berger Paints cut prices by 30% in Kerala.', ANSWER) && !saidAbove(FACTS[0], '') && !saidAbove('Up 45%.', ANSWER)) || 'wrong');
check('saidAbove must not: the same figure with mostly other words ("emissions prices rose 45% last month") is not said', async () =>
  !saidAbove('Emissions prices rose 45% last month.', ANSWER) || 'said');
check('saidAbove, a point with NO figure: said only when it is nearly a copy (6+ words, 80% of its wording above); new words -> not said', async () =>
  (saidAbove('Surventis is sourcing assessed sales from sustainable solutions and lowering energy intensity.', ANSWER)
    && !saidAbove('Surventis joined Together for Sustainability to audit its chemical suppliers.', ANSWER)
    && !saidAbove('Sustainable solutions matter.', ANSWER)) || 'wrong');
check('saidAbove: a name with a short first part ("VAM-VAE") that is in the answer counts as there', async () =>
  saidAbove('Asian Paints commissioned VAM-VAE Phase 1 with 150,000 MT capacity.', 'Asian Paints commissioned VAM-VAE Phase 1 with 150,000 MT annual VAE capacity [2].') || 'not said');
check('saidAbove: "by half" is not "50%": a fact written with another figure stays in the list', async () =>
  !saidAbove(FACTS[0], ANSWER.replace('by 50%', 'by half')) || 'said');

const run = () => ({
  results: {
    s1: { capability: 'retrieve_data', status: 'done', output: { items: [
      { source_id: 'n1', title: 'Surventis report 1', module: 'sustainability', date: '2026-10-15', text: TEXT },
      { source_id: 'n2', title: 'Surventis report 2', module: 'sustainability', date: '2026-10-19', text: TEXT },
    ] } },
    f1: { capability: 'extract_facts', status: 'done', output: { findings: FACTS.map((t) => ({ text: t, kind: 'fact', sources: ['n1', 'n2'] })) } },
  },
  sources: {
    n1: { module: 'sustainability', title: 'Surventis report 1', date: '2026-10-15', text: TEXT },
    n2: { module: 'sustainability', title: 'Surventis report 2', date: '2026-10-19', text: TEXT },
  },
  ai: { budget: 10, used: 3, kept_for_answer: 1 },
});
const wf = { tasks: [{ id: 's1', task_id: 's1', capability: 'retrieve_data' }, { id: 'f1', task_id: 'f1', capability: 'extract_facts', inputs: { evidence: ['s1.output'] } }], final_outputs: { IR1: ['f1.output'] } };
const und = { question_text: 'Whats Surventis 2030 targets?', client: { company_name: 'Asian Paints', industry: 'Paints & Coatings' } };
const useFake = (reply) => wt.useAi(async () => JSON.stringify(reply));
wt.usePrompts(async (id) => ({ dynamic_rag_answer_v1: 'SHORT {{question}} {{points}}', dynamic_rag_answer_detailed_v1: 'DETAILED {{question}} {{points}}' }[id] || null));
const factsOf = (a) => (a.sections.find((x) => x.title === 'Facts') || { points: [] }).points.map((p) => p.text);

(async () => {
  for (const detailed of [true, false]) {
    const tag = detailed ? 'detailed' : 'short';
    await check(`${tag}: the AI answer gives 4 of the 6 facts -> the Facts list shows only the other 2 (70% now, the roadmap), and says why`, async () => {
      useFake({ covers_question: 'yes', answer: ANSWER, details: [] });
      const a = await answerer.generateAnswer(run(), wf, und, { request_id: 'r', original_query: und.question_text }, { save: false, detailed });
      const f = factsOf(a);
      return (a.summary_by === 'ai' && f.length === 2 && /70%/.test(f[0]) && /roadmap/.test(f[1]) && a.check.problems.some((x) => /left out, already given above: 4 in Facts/.test(x))
        && !/50% reduction in operational/.test(a.answer_text.split('### Facts')[1] || '')) || { by: a.summary_by, f, p: a.check.problems };
    });
    await check(`${tag}: the AI answer gives every fact -> no Facts list at all, the sources are still listed`, async () => {
      const all = `${ANSWER} More than 70% of global electricity need is met from renewable sources [1]. Surventis has a 2030 roadmap guiding future work [1].`;
      useFake({ covers_question: 'yes', answer: all, details: [] });
      const r = run();
      r.results.f1.output.findings = FACTS.slice(0, 5).map((t) => ({ text: t, kind: 'fact', sources: ['n1', 'n2'] }));
      const a = await answerer.generateAnswer(r, wf, und, { request_id: 'r', original_query: und.question_text }, { save: false, detailed });
      return (a.summary_by === 'ai' && !a.sections.some((x) => x.title === 'Facts') && a.sources.length > 0 && !/### Facts/.test(a.answer_text)) || { s: a.sections.map((x) => x.title), n: a.sources.length };
    });
    await check(`${tag} must not change: code's own answer (the AI answer failed its check) -> the whole Facts list, as before`, async () => {
      useFake({ covers_question: 'yes', answer: 'Surventis has a 99% target [7].', details: [] });
      const a = await answerer.generateAnswer(run(), wf, und, { request_id: 'r', original_query: und.question_text }, { save: false, detailed });
      return (a.summary_by === 'code' && factsOf(a).length === 6) || { by: a.summary_by, n: factsOf(a).length };
    });
  }
  await check('29 Dec (Sneha): EVERY list of points is cleaned the same way: Summary, Trends, Opportunities -> only the new points stay', async () => {
    const secs = [
      { title: 'Summary', kind: 'points', points: [{ text: FACTS[0], sources: [1] }, { text: FACTS[4], sources: [1] }] },
      { title: 'Trends', kind: 'points', points: [{ text: `Emission cuts: ${FACTS[3]}`, sources: [1] }, { text: 'Supplier audits: over 90% of high-risk suppliers will be audited.', sources: [1] }] },
      { title: 'Opportunities (ideas to test)', kind: 'points', points: [{ text: 'Offer a low-carbon primer to coatings buyers chasing the 20% raw material cut.', why: 'Based on the raw material target.', sources: [1] }] },
    ];
    const r = answerer.withoutSaidPoints(secs, ANSWER);
    const t = (title) => (r.sections.find((x) => x.title === title) || { points: [] }).points.map((p) => p.text);
    return (t('Summary').length === 1 && /70%/.test(t('Summary')[0]) && t('Trends').length === 1 && /Supplier audits/.test(t('Trends')[0]) && t('Opportunities (ideas to test)').length === 1
      && JSON.stringify(r.out) === JSON.stringify([{ n: 1, title: 'Summary' }, { n: 1, title: 'Trends' }])) || r;
  });
  await check('a point said in an EARLIER list is not said again in a later one (Trends repeats a Summary point)', async () => {
    const secs = [
      { title: 'Summary', kind: 'points', points: [{ text: 'Berger plans 2,500 exclusive outlets by March 2029 in eastern India.', sources: [1] }] },
      { title: 'Trends', kind: 'points', points: [{ text: 'Retail push: Berger plans 2,500 exclusive outlets by March 2029.', sources: [1] }] },
    ];
    const r = answerer.withoutSaidPoints(secs, 'Berger is expanding [1].');
    return (r.sections.length === 1 && r.sections[0].title === 'Summary' && r.sections[0].points.length === 1) || r;
  });
  await check('a comparison table is never shortened, but the lines under it and the lists after it drop what the table already gives', async () => {
    const table = { title: 'Comparison', kind: 'table', sides: ['Berger', 'Asian Paints'], rows: [{ point: 'Recent moves', cells: [{ text: 'Berger plans 2,500 outlets by March 2029 and Rs 2,000 crore capacity.', sources: [1] }, { text: 'Asian Paints commissioned VAM-VAE Phase 1.', sources: [2] }] }],
      differences: [{ text: 'Berger plans 2,500 outlets by March 2029 and Rs 2,000 crore capacity.', sources: [1] }, { text: 'Berger leans on retail, Asian Paints on raw material security.', sources: [1, 2] }] };
    const secs = [table, { title: 'Summary', kind: 'points', points: [{ text: 'Berger plans 2,500 outlets by March 2029 and Rs 2,000 crore of capacity in the east.', sources: [1] }, { text: 'Berger acquired 100% of Rocland Private Limited.', sources: [3] }] }];
    const r = answerer.withoutSaidPoints(secs, 'Both are expanding [1][2].');
    const tb = r.sections[0];
    return (tb.rows.length === 1 && tb.rows[0].cells.length === 2 && tb.differences.length === 1 && /retail/.test(tb.differences[0].text)
      && r.sections[1].points.length === 1 && /Rocland/.test(r.sections[1].points[0].text)) || r;
  });
  await check('must not change: news lists (search results) are never shortened', async () => {
    const secs = [{ title: 'News used in the answer', kind: 'list', items: [{ title: 'x', text: FACTS[0], sources: [1] }] }];
    const r = answerer.withoutSaidPoints(secs, ANSWER);
    return (r.out.length === 0 && r.sections[0].items.length === 1) || r;
  });
  await check('must not change: a Facts list with empty headings (a fixed-heading answer) is never shortened', async () => {
    const secs = [{ title: 'Facts', kind: 'points', points: [{ text: FACTS[0], sources: [1] }], empty_headings: ['Prices'] }];
    const r = answerer.withoutSaidPoints(secs, ANSWER);
    return (r.out.length === 0 && r.sections[0].points.length === 1) || r;
  });
  await check('wiring: only under an answer the AI wrote (summary_by "ai"), after the news list is split', async () => {
    const src = require('fs').readFileSync(require.resolve('../modules/dynamicRag/generateAnswer'), 'utf8');
    return /if \(summaryBy === 'ai'\) sections = splitUsedList\(sections, summary\);\s*\/\/[\s\S]{0,700}?if \(summaryBy === 'ai'\) \{\s*const left = withoutSaidPoints\(sections, summary\);/.test(src) || 'not wired';
  });
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
