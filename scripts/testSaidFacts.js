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
  await check('29 Dec (Sneha): Facts and Summary lists drop what the answer gives; the MAIN parts (Trends, Opportunities, Risks, Gaps) are never shortened', async () => {
    const secs = [
      { title: 'Summary', kind: 'points', points: [{ text: FACTS[0], sources: [1] }, { text: FACTS[4], sources: [1] }] },
      { title: 'Trends', kind: 'points', points: [{ text: `Emission cuts: ${FACTS[3]}`, sources: [1] }, { text: 'Supplier audits: over 90% of high-risk suppliers will be audited.', sources: [1] }] },
      { title: 'Opportunities (ideas to test)', kind: 'points', points: [{ text: 'Offer a low-carbon primer to coatings buyers chasing the 20% raw material cut.', why: 'Based on the raw material target.', sources: [1] }] },
      { title: 'Risks', kind: 'points', points: [{ text: FACTS[1], sources: [1] }] },
      { title: 'Gaps and unmet needs', kind: 'points', points: [{ text: FACTS[2], sources: [1] }] },
    ];
    const r = answerer.withoutSaidPoints(secs, ANSWER);
    const n = (title) => (r.sections.find((x) => x.title === title) || { points: [] }).points.length;
    return (n('Summary') === 1 && n('Trends') === 2 && n('Opportunities (ideas to test)') === 1 && n('Risks') === 1 && n('Gaps and unmet needs') === 1
      && JSON.stringify(r.out) === JSON.stringify([{ n: 1, title: 'Summary' }])) || r;
  });
  await check('a list AFTER a main part does not repeat it (a Summary point that says a trend again is left out; the trend stays)', async () => {
    const secs = [
      { title: 'Trends', kind: 'points', points: [{ text: 'Retail push: Berger plans 2,500 exclusive outlets by March 2029.', sources: [1] }] },
      { title: 'Summary', kind: 'points', points: [{ text: 'Berger plans 2,500 exclusive outlets by March 2029.', sources: [1] }, { text: 'Berger acquired 100% of Rocland Private Limited.', sources: [2] }] },
    ];
    const r = answerer.withoutSaidPoints(secs, 'Berger is expanding [1].');
    return (r.sections[0].points.length === 1 && r.sections[1].points.length === 1 && /Rocland/.test(r.sections[1].points[0].text)) || r;
  });
  await check('29 Dec (Sneha): a trends answer keeps its Trends list; the detail sentence that says a trend again is left out instead', async () => {
    const { checkDetails } = require('../modules/dynamicRag/detailedAnswer');
    const secs = [{ title: 'Trends', kind: 'points', points: [{ text: 'Input cost and price hikes: Rising input costs are pushing paintmakers to take selective or further price increases, while margin pressure remains a concern.', sources: [1] }] }];
    const main = answerer.tableTextOf(secs);
    const details = [
      { heading: 'Input costs and pricing', text: 'Rising input costs are pushing paintmakers to take selective or further price increases, while margin pressure remains a concern [1].' },
      { heading: 'Berger price move', text: 'Berger Paints took a 3-4% price hike in November across products [2].' },
    ];
    const r = checkDetails(details, (t) => ({ ok: true, problems: [], text: t }), 'Paint trends point to cost pressure [1].', [], 'What are the latest paint industry trends?', main);
    return (/Input cost and price hikes/.test(main) && r.paragraphs.length === 1 && /3-4%/.test(r.paragraphs[0])) || { main, r };
  });
  await check('a point said in an EARLIER plain list is not said again in a later plain list (Facts repeats a Summary point)', async () => {
    const secs = [
      { title: 'Summary', kind: 'points', points: [{ text: 'Berger plans 2,500 exclusive outlets by March 2029 in eastern India.', sources: [1] }] },
      { title: 'Facts', kind: 'points', points: [{ text: 'Berger plans 2,500 exclusive outlets by March 2029.', sources: [1] }] },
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
  await check('29 Dec (compare answer): a detail sentence that says again what the comparison table shows is left out; a new one stays', async () => {
    const { checkDetails } = require('../modules/dynamicRag/detailedAnswer');
    const table = 'Leadership Berger confirms Abhijit Roy as MD and CEO, giving leadership continuity. Its annual report highlights customer, supplier and partner relationships. Asian Paints reports competition from more choices and a risk of market share loss.';
    const details = [
      { heading: 'Leadership and strategy', text: 'Berger confirmed Abhijit Roy as MD and CEO, giving the company leadership continuity, and its annual report stresses customer, supplier and partner relationships [1][2].' },
      { heading: 'Hindupur plant', text: 'Berger started an automated 36,000-tonne solvent-based paint plant at Hindupur [3].' },
    ];
    const r = checkDetails(details, (t) => ({ ok: true, problems: [], text: t }), 'Both are growing [1].', [], 'Compare Berger and Asian Paints', table);
    const without = checkDetails(details, (t) => ({ ok: true, problems: [], text: t }), 'Both are growing [1].', [], 'Compare Berger and Asian Paints');
    return (r.paragraphs.length === 1 && /Hindupur/.test(r.paragraphs[0]) && r.problems.some((x) => /says again what the main part below shows/.test(x)) && without.paragraphs.length === 2) || { r, without: without.paragraphs.length };
  });
  await check('tableTextOf: the cells of comparison tables (never the code row of news counts) and the points of main parts; never Facts', async () => {
    const secs = [{ kind: 'table', rows: [{ point: 'Moves', cells: [{ text: 'Berger plans outlets.' }, { text: 'Asian Paints builds VAE.' }] }, { point: 'news items found in your data', by_code: true, cells: [{ text: '25 news items found' }] }] }, { title: 'Facts', kind: 'points', points: [{ text: 'a fact' }] }, { title: 'Trends', kind: 'points', points: [{ text: 'a trend' }] }, { title: 'Opportunities (ideas to test)', kind: 'points', points: [{ text: 'an idea' }] }];
    const t = answerer.tableTextOf(secs);
    return (/Berger plans outlets/.test(t) && /Asian Paints builds VAE/.test(t) && !/25 news/.test(t) && !/a fact/.test(t) && /a trend/.test(t) && /an idea/.test(t) && answerer.tableTextOf([{ title: 'Summary', kind: 'points', points: [{ text: 'x' }] }]) === '') || t;
  });
  await check('wiring: both detailed-answer checks get the table text', async () => {
    const src = require('fs').readFileSync(require.resolve('../modules/dynamicRag/generateAnswer'), 'utf8');
    return (src.match(/summary, shown, question, tableTextOf\(sections\)(?:, mainPartsOf\(sections\))?\);/g) || []).length === 2 || 'not wired';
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
  // 29 Dec (Sneha, dashboard "what are the risks for asian paints"): the
  // paragraphs said every risk of the Risks list again, with its why line and
  // linking words ("which suggests", "points to") added
  const RISKS = [
    ['Asian Paints faces competition-law scrutiny over alleged dealer agreements, exclusive supply arrangements and resale price maintenance.', 'Investigations and adverse findings could restrict dealer practices and create legal and operational consequences.'],
    ['Asian Paints must prepare for emerging regulations, including Labour Codes and Data Privacy laws.', 'Failure to be ready could create compliance gaps and penalties.'],
    ['Asian Paints faces heightened competition in decorative paints, including from Grasim/Opus, Berger and Kansai Nerolac.', 'Competitor actions can pressure market share, pricing and revenue.'],
    ['Asian Paints faces counterfeit products in the market.', 'Counterfeits can harm brand trust, customer protection and sales.'],
    ['Asian Paints faces shifting consumer preferences.', 'Changes in demand could reduce relevance of existing products and services.'],
    ['Use of pigments, solvents, additives and other chemical substances in paint formulations could pose health, safety or environmental risks.', 'Poor handling during manufacturing, application or disposal could harm people and the environment.'],
    ['Asian Paints faces supply chain disruptions.', 'Disruptions could affect production, input availability and customer supply.'],
    ['Asian Paints faces raw material inflation and supply constraints.', 'Higher input costs and constrained supply could pressure margins and production.'],
    ['Asian Paints tracks mixed progress against FY2030 ESG targets, including a gap in renewable electricity.', 'Falling short of stated sustainability goals could weaken credibility with stakeholders.'],
    ['Asian Paints reported FY26 hazardous waste, effluent and emissions reductions below stated targets.', 'Missed environmental targets could harm ESG performance and stakeholder trust.'],
  ];
  const RISK_DETAILS = [
    { heading: 'ESG credibility', text: 'Asian Paints tracks mixed progress against FY2030 ESG targets, including a gap in renewable electricity, which suggests a risk to credibility with stakeholders if stated sustainability goals are missed [7]. FY26 hazardous waste, effluent and emissions reductions were below stated targets, pointing to possible harm to ESG performance and stakeholder trust [8].' },
    { heading: 'Regulatory and legal pressure', text: 'Asian Paints faces competition-law scrutiny over alleged dealer agreements, exclusive supply arrangements and resale price maintenance, which suggests possible limits on dealer practices and legal or operational consequences if investigations or adverse findings occur [1][2].' },
    { heading: 'Market and competitive risks', text: 'Heightened competition in decorative paints from Grasim/Opus, Berger and Kansai Nerolac points to pressure on market share, pricing and revenue [5]. Counterfeit products also suggest a risk to brand trust, customer protection and sales [4]. Shifting consumer preferences point to the possibility that existing products and services could become less relevant if demand changes [4].' },
    { heading: 'Operations and supply chain risks', text: 'Pigments, solvents, additives and other chemical substances used in paint formulations could pose health, safety or environmental risks if poorly handled during manufacturing, application or disposal [4]. Supply chain disruptions could affect production, input availability and customer supply [4]. Raw material inflation and supply constraints point to margin and production pressure if input costs rise or supply remains constrained [6].' },
  ];
  const riskSecs = [{ title: 'Risks', kind: 'points', points: RISKS.map(([text, why], i) => ({ text, why, sources: [i + 1] })) }];
  const pass1 = (t) => ({ ok: true, problems: [], text: t });
  await check('29 Dec (Sneha, risks of Asian Paints): the paragraphs that say the Risks list again (its why lines, with "which suggests" / "points to") are left out; the Risks list stays whole', async () => {
    const { checkDetails } = require('../modules/dynamicRag/detailedAnswer');
    const r = checkDetails(RISK_DETAILS, pass1, 'Asian Paints faces risks across legal, market, supply and ESG areas [1][4].', [], 'what are the risks for asian paints', answerer.tableTextOf(riskSecs));
    const kept = answerer.withoutSaidPoints(riskSecs, 'x');
    return (r.paragraphs.length === 0 && r.problems.filter((p) => /main part below/.test(p)).length >= 6 && kept.sections[0].points.length === RISKS.length) || r;
  });
  await check('tableTextOf: a main-part point gives its why line too', async () => {
    const t = answerer.tableTextOf(riskSecs);
    return (/restrict dealer practices/.test(t) && /weaken credibility with stakeholders/.test(t)) || t;
  });
  await check('must not change: a paragraph with NEW facts next to the risks (a name, a figure or other wording) stays', async () => {
    const { checkDetails } = require('../modules/dynamicRag/detailedAnswer');
    const more = [...RISK_DETAILS, { heading: 'Pricing moves', text: 'JSW Paints cut emulsion prices by 8% in Kerala to win dealers from larger brands [9]. Dealers in the north reported slower offtake during the long monsoon [10].' }];
    const r = checkDetails(more, pass1, 'Asian Paints faces risks [1].', [], 'what are the risks for asian paints', answerer.tableTextOf(riskSecs));
    return (r.paragraphs.length === 1 && /JSW Paints cut emulsion prices by 8%/.test(r.paragraphs[0]) && /slower offtake/.test(r.paragraphs[0])) || r;
  });
  await check('must not change: with no main part (no table text) the linking words are not used and the paragraphs stay', async () => {
    const { checkDetails } = require('../modules/dynamicRag/detailedAnswer');
    const r = checkDetails(RISK_DETAILS, pass1, 'Asian Paints faces risks [1].', [], 'what are the risks for asian paints');
    return (r.paragraphs.length === RISK_DETAILS.length) || r;
  });
  await check('linkingWordsOf: words used in 3+ sentences of the paragraphs (and a quarter of them); a word used in fewer is not one', async () => {
    const { linkingWordsOf } = require('../modules/dynamicRag/detailedAnswer');
    const w = linkingWordsOf(RISK_DETAILS);
    return (w.has('sugge') || w.has('point')) && !w.has('count') && !w.has('pigme') && linkingWordsOf([]).size === 0 || [...w];
  });
  // real answers from the dashboard, 29 Dec (Sneha), after v249
  const TRENDS = [
    ['Premium functional coatings growth: Paint firms are shifting toward premium, durable, waterproofing and application-specific coatings. Berger, Asian Paints and Rainbow Paints show active product innovation.', 'trend, 8 sources, 2026-04-01 to 2026-12-18'],
    ['Paint stewardship and recycling: Paint stewardship and leftover paint recycling programmes are expanding across the United States, Ireland and the United Kingdom.', 'trend, 6 sources, 2026-06-18 to 2026-12-10'],
    ['Input-cost price hikes: Indian paintmakers are raising decorative and industrial prices as input costs rise. Berger and Kansai Nerolac are taking selective or further hikes.', 'trend, 4 sources, 2026-09-07 to 2026-12-20'],
    ['Backward integration in raw materials: Asian Paints is investing in domestic VAM-VAE capacity to reduce input-cost pressure. The move strengthens raw material security and competitiveness.', 'trend, 4 sources, 2026-08-03 to 2026-12-27'],
    ['Digital and experience-led tools: Companies are adding digital colour, visualization and design tools. Asian Paints, Berger and Aqua Paints are making customer decisions more interactive.', 'trend, 4 sources, 2026-06-28 to 2026-12-23'],
    ['Low-emission safer formulations: Paint companies are launching lower-emission and safer coatings. Berger Paints India and Philippines manufacturers show movement toward low-VOC and lead-safe products.', 'trend, 3 sources, 2026-12-10 to 2026-12-20'],
  ];
  const TREND_DETAILS = [
    { heading: 'Premium functional coatings', text: 'The clearest product trend suggests a shift toward premium, durable, waterproofing and application-specific coatings rather than basic decorative paint alone [1][2][3][4][5][6]. Berger, Asian Paints and Rainbow Paints are all reported as active in product innovation in this space between 2026-04-01 and 2026-12-18, pointing to stronger demand for performance-led offerings [1][2][3][4][5][6].' },
    { heading: 'Safer low-emission paints', text: 'The industry is also moving toward lower-emission and safer formulations [17][23][24]. Berger Paints India and manufacturers in the Philippines are reported to be launching or advancing low-VOC and lead-safe products between 2026-12-10 and 2026-12-20, suggesting growing attention to health and safety attributes [17][23][24].' },
    { heading: 'Stewardship and efficiency', text: 'Paint stewardship and leftover paint recycling programmes are expanding across the United States, Ireland and the United Kingdom between 2026-06-18 and 2026-12-10, pointing to a broader push on responsible disposal and circularity [8][9][10][11][12][13].' },
  ];
  const SIDES = ['Berger Paints India', 'Asian Paints'];
  const ROWS = [
    ['Recent company moves', 'Berger launched low-emission interior coatings, agreed to acquire Rocland, deployed an AI planning platform and ran a Kerala-focused WeatherCoat campaign.', 'Asian Paints commissioned Phase 1 of its Dahej VAE manufacturing facility and began commercial production of the first phase.'],
    ['Financial and operating metrics', 'Berger reported Q2FY27 net profit of ₹217.1 crore, revenue of ₹3,240.1 crore, EBITDA of ₹410.4 crore and operating margin of 11.58%.', 'Asian Paints shares closed at ₹2710.2 after a gain of 2.73%, with trading volume of 715,239 shares.'],
    ['Partnerships and customer opportunities', 'Berger highlights enduring partnerships with customers, suppliers, dealers, applicators, builders, communities and business partners.', 'Asian Paints-linked opportunities include Jerry Oil and Gas Engineering ADNOC awards and TAQA-ADNOC Ruwais utilities infrastructure.'],
    ['Leadership and governance changes', 'Berger confirmed Abhijit Roy as MD and CEO and approved two board appointments for terms from September 1, 2026 to August 31, 2031.', 'Asian Paints reviewed Non-Executive Director commission and benchmarks MD and CEO remuneration through the NRC.'],
  ];
  const COMPARE_DETAILS = [
    { heading: 'Financials, governance and opportunities', text: 'Asian Paints items include a share price close of ₹2710.2 after a 2.73% gain, with trading volume of 715,239 shares, plus project opportunity leads linked to Jerry Oil and Gas Engineering ADNOC awards and TAQA-ADNOC Ruwais utilities infrastructure [10][14][19]. Asian Paints reviewed Non-Executive Director commission and benchmarks MD and CEO remuneration through the NRC, showing board-reviewed governance and performance-linked compensation practices [4][15][21].' },
  ];
  const trendSecs = [{ title: 'Trends', kind: 'points', points: TRENDS.map(([text, trend], i) => ({ text, trend, sources: [i + 1] })) }];
  const cmpSecs = [{ kind: 'table', sides: SIDES, rows: ROWS.map(([point, b, c]) => ({ point, cells: [{ text: b }, { text: c }] })) }];
  await check('29 Dec (Sneha, trends answer): a paragraph that says a trend again WITH its dates ("between 2026-06-18 and 2026-12-10") is left out; the Trends list stays whole', async () => {
    const { checkDetails } = require('../modules/dynamicRag/detailedAnswer');
    const r = checkDetails(TREND_DETAILS, pass1, 'Trends point to premium coatings [1].', [], 'What are the latest paint industry trends?', answerer.tableTextOf(trendSecs));
    const kept = answerer.withoutSaidPoints(trendSecs, 'x');
    return (!r.paragraphs.some((p) => /stewardship and leftover paint recycling/.test(p)) && kept.sections[0].points.length === TRENDS.length && /2026-06-18 to 2026-12-10/.test(answerer.tableTextOf(trendSecs))) || r;
  });
  await check('29 Dec (Sneha, compare answer): a sentence that says the table again with a dash name ("TAQA-ADNOC") is left out', async () => {
    const { checkDetails } = require('../modules/dynamicRag/detailedAnswer');
    const r = checkDetails(COMPARE_DETAILS, pass1, 'Both are growing [1].', [], 'Compare Berger and Asian Paints', answerer.tableTextOf(cmpSecs));
    return (!r.paragraphs.some((p) => /TAQA-ADNOC/.test(p)) && r.problems.some((p) => /main part below.*share price close/.test(p))) || r;
  });
  await check('must not change: a dash name with a NEW part ("Gujarat-Dahej": Gujarat is not in the table) keeps the sentence', async () => {
    const { checkDetails } = require('../modules/dynamicRag/detailedAnswer');
    const r = checkDetails([{ heading: 'Plant', text: 'Asian Paints commissioned Phase 1 of its Gujarat-Dahej VAE manufacturing facility [9].' }], pass1, 'Both are growing [1].', [], 'Compare Berger and Asian Paints', answerer.tableTextOf(cmpSecs));
    return (r.paragraphs.length === 1 && /Gujarat-Dahej/.test(r.paragraphs[0])) || r;
  });
  // 29 Dec 16:55 (Sneha, dashboard): a paragraph told ONE trend or ONE table
  // row again, citing exactly its sources, in its own words
  const T2 = [
    ['Premium and functional finishes: Companies are shifting toward premium, durable, weather-protective, texture and application-specific paints. Berger Paints India, Shalimar Paints and Ultratech Texture Paints show this move.', [1, 2, 3, 4, 5, 6]],
    ['Digital and AI customer tools: Paint companies are adding digital tools for shade selection, visualization and customer decisions. Asian Paints, JSW Paints and Shalimar Paints are expanding these tools.', [3, 20, 21]],
  ];
  const T2_DETAILS = [
    { heading: 'Premium finishes shift', text: 'The clearest product direction is toward higher-value paints that offer durability, weather protection, textures and application-specific performance [1][2][3][4][5][6]. This suggests that buyers are being offered more than basic decorative coverage, with product choice increasingly linked to performance and finish quality [1][2][3][4][5][6].' },
    { heading: 'Digital customer tools', text: 'Digital tools are becoming part of how paint companies support shade selection, visualization and customer decision-making [3][20][21]. This suggests that the industry is using digital interfaces to make premium and varied colour choices easier for customers to evaluate [3][20][21].' },
  ];
  const t2Secs = [{ title: 'Trends', kind: 'points', points: T2.map(([text, sources]) => ({ text, sources })) }];
  const ROWS2 = [
    { point: 'Products and premiumisation', cells: [{ text: 'Launched 108 luxury interiors line with Raseel Gujral Ansal, including paint finishes, wallpapers, thikri art and heritage colours.', sources: [3, 5] }, { text: 'Focuses on premiumisation, innovation, waterproofing, wood finishes, premium wall coatings, anti-damp emulsions and heat-resistant waterproofing.', sources: [6, 7] }] },
    { point: 'Services and customer experience', cells: [{ text: 'Promotes WeatherCoat Longlife in Kerala and Berger Express Painting, alongside differentiated decorative paint offerings.', sources: [8] }, { text: 'Builds digital tools, 3-D visualization, Colour Warranty, home solutions and dealer and contractor training.', sources: [2, 7, 9] }] },
  ];
  const cmp2 = [{ kind: 'table', sides: ['Berger Paints India', 'Asian Paints'], rows: ROWS2 }];
  const CMP2_DETAILS = [
    { heading: 'Premium products and design', text: 'Berger has pushed into luxury interiors through its 108 line created with designer Raseel Gujral Ansal, spanning paint finishes, wallpapers, thikri art and heritage colours [3][5][6][7]. This suggests Berger is using design-led premiumisation to lift its decorative brand, while Asian Paints is linking premium products with technical performance categories [3][5][6][7].' },
    { heading: 'Customer tools and service', text: 'Asian Paints is investing in digital customer tools, 3-D visualisation, Colour Warranty, home solutions, dealer and contractor training, and Eureka software for generating new product ideas [2][7][8][9][14][16].' },
  ];
  await check('29 Dec (Sneha, trends): a paragraph that tells ONE trend again with exactly its sources is left out (and its "This suggests ..." sentence with it); the Trends list stays whole', async () => {
    const { checkDetails } = require('../modules/dynamicRag/detailedAnswer');
    const r = checkDetails(T2_DETAILS, pass1, 'Trends point to premium paints [1].', [], 'what are the trends in indian paint industry', answerer.tableTextOf(t2Secs), answerer.mainPartsOf(t2Secs));
    // (30 Dec: the paragraph is left out whole: its sentences tell the main part below again)
    return (r.paragraphs.length === 0 && r.problems.filter((p) => /of its 2 sentences tell the main part below again/.test(p)).length === 2) || r;
  });
  await check('29 Dec (Sneha, compare): a paragraph that tells ONE table row again with its sources is left out; a paragraph with a NEW name (Eureka) stays', async () => {
    const { checkDetails } = require('../modules/dynamicRag/detailedAnswer');
    const r = checkDetails(CMP2_DETAILS, pass1, 'Both are growing [1].', [], 'Compare Berger and Asian paints', answerer.tableTextOf(cmp2), answerer.mainPartsOf(cmp2));
    return (r.paragraphs.length === 1 && /Eureka software/.test(r.paragraphs[0]) && !r.paragraphs.some((p) => /108 line/.test(p))) || r;
  });
  // 30 Dec (Sneha, n1 test: trend and risk answers kept 50-80 words, a
  // paragraph lost its facts one sentence at a time and empty lines were left)
  await check('30 Dec (n1): a paragraph where only ONE of three sentences tells a trend again is kept whole (a small repeat is fine), the sentence too', async () => {
    const { checkDetails } = require('../modules/dynamicRag/detailedAnswer');
    const det = [{ heading: 'Digital customer tools', text: 'Digital tools are becoming part of how paint companies support shade selection, visualization and customer decision-making [3][20][21]. Asian Paints launched its Beautiful Homes app in 120 cities in November 2026 [3]. JSW Paints added an AI colour advisor to 4,000 dealer counters [20].' }];
    const r = checkDetails(det, pass1, 'Trends point to premium paints [1].', [], 'what are the trends in indian paint industry', answerer.tableTextOf(t2Secs), answerer.mainPartsOf(t2Secs));
    return (r.paragraphs.length === 1 && /Digital tools are becoming part/.test(r.paragraphs[0]) && /4,000 dealer counters/.test(r.paragraphs[0]) && r.problems.some((p) => /kept whole \(only 1 of its 3/.test(p))) || r;
  });
  await check('must not change (30 Dec): a paragraph where two of three sentences tell a trend again (other wording too) is left out whole', async () => {
    const { checkDetails } = require('../modules/dynamicRag/detailedAnswer');
    const det = [{ heading: 'Premium finishes shift', text: `${T2_DETAILS[0].text} Ultratech opened a texture studio in Pune [4].` }];
    const r = checkDetails(det, pass1, 'Trends point to premium paints [1].', [], 'what are the trends in indian paint industry', answerer.tableTextOf(t2Secs), answerer.mainPartsOf(t2Secs));
    return (r.paragraphs.length === 0 && r.problems.some((p) => /2 of its 3 sentences/.test(p))) || r;
  });
  await check('mainPartsOf: each table row with all its cell sources, each main point with its own; never the code row, never Facts', async () => {
    const parts = answerer.mainPartsOf([...cmp2, ...t2Secs, { title: 'Facts', kind: 'points', points: [{ text: 'a fact', sources: [9] }] }, { kind: 'table', sides: ['A', 'B'], rows: [{ point: 'items found', by_code: true, cells: [{ text: '3 items found', sources: [1] }] }] }]);
    return (parts.length === 4 && JSON.stringify(parts[0].sources.sort((x, y) => x - y)) === '[3,5,6,7]' && /108 luxury/.test(parts[0].text) && JSON.stringify(parts[3].sources) === '[3,20,21]' && !parts.some((p) => /a fact|items found/.test(p.text))) || parts;
  });
  await check('must not change: a sentence with the same sources but a NEW figure, or mostly new wording, stays; one with a source the part does not have stays', async () => {
    const { restatesOnePart } = require('../modules/dynamicRag/detailedAnswer');
    const parts = answerer.mainPartsOf(t2Secs);
    const newFigure = restatesOnePart('Digital tools for shade selection, visualization and customer decisions grew 40% among paint companies [3][20][21].', parts, null);
    const otherSource = restatesOnePart('Paint companies are adding digital tools for shade selection, visualization and customer decisions [3][20][22].', parts, null);
    const same = restatesOnePart('Paint companies are adding digital tools for shade selection, visualization and customer decisions [3][20][21].', parts, null);
    const newWording = restatesOnePart('Customers now expect easier choices and quicker decisions when buying [3][20][21].', parts, null);
    const noCite = restatesOnePart('Paint companies are adding digital tools for shade selection, visualization and customer decisions.', parts, null);
    return (!newFigure && !otherSource && same && !noCite && !newWording) || { newFigure, otherSource, same, noCite, newWording };
  });
  // 30 Dec (s2 test, "top 10 pharma companies"): a ranking answer's linking
  // words are its table words; a sentence that told one row again kept only
  // 5 words and was never checked
  const RANK = [{ title: 'Top 3 pharma companies by revenue', kind: 'table', sec_ranking: true, sides: ['Company', 'SEC industry', 'Revenue', 'Fiscal year'],
    notes: ['Revenue is each company whole revenue as filed in its 10-K.'],
    rows: [
      { point: '1', cells: [{ text: 'Johnson & Johnson', sources: [] }, { text: 'Pharmaceutical Preparations', sources: [] }, { text: '94,193 million USD', sources: [1] }, { text: 'fiscal year ended December 2025', sources: [] }] },
      { point: '2', cells: [{ text: 'Lilly (Eli)', sources: [] }, { text: 'Pharmaceutical Preparations', sources: [] }, { text: '65,179 million USD', sources: [2] }, { text: 'fiscal year ended December 2025', sources: [] }] },
      { point: '3', cells: [{ text: 'Merck & Co.', sources: [] }, { text: 'Pharmaceutical Preparations', sources: [] }, { text: '65,012 million USD', sources: [3] }, { text: 'fiscal year ended December 2025', sources: [] }] },
    ] }];
  const RANK_DETAILS = [
    { heading: 'Leaders', text: 'Johnson & Johnson ranks first with 94,193 million USD in revenue for the fiscal year ended December 2025, under Pharmaceutical Preparations [1]. Lilly (Eli) is second at 65,179 million USD, while Merck & Co. is third at 65,012 million USD [2][3].' },
    { heading: 'Spread', text: 'Johnson & Johnson also earns a large share of its revenue from medical devices, not only medicines [1]. Pharmaceutical Preparations companies dominate the top of the ranking by revenue [1][2][3]. The gap between Lilly and Merck is only 167 million USD [2][3].' },
  ];
  await check('30 Dec (s2, pharma ranking): a sentence that tells one ranking row again, or two rows with the same amounts, is left out; the ranking table sides and notes count as shown', async () => {
    const { checkDetails } = require('../modules/dynamicRag/detailedAnswer');
    const r = checkDetails(RANK_DETAILS, pass1, 'Johnson & Johnson leads [1].', [], 'top 3 pharma companies by revenue', answerer.tableTextOf(RANK), answerer.mainPartsOf(RANK));
    const txt = answerer.tableTextOf(RANK);
    return (!r.paragraphs.some((p) => /ranks first|is second at/.test(p)) && /Fiscal year/.test(txt) && /whole revenue/.test(txt)) || r;
  });
  await check('30 Dec (s2, pharma ranking, the real case): the linking words of a long ranking answer leave 5 words; the sentence that tells one row again is still found', async () => {
    const { restatesOnePart } = require('../modules/dynamicRag/detailedAnswer');
    const skip = new Set(['intel', 'pharm', 'compa', 'reven', 'liste', 'ranki', 'prepa', 'with', 'each', 'indus', 'milli', 'fisca', 'year', 'ended', 'decem', 'under']);
    const parts = answerer.mainPartsOf([{ ...RANK[0], rows: [{ point: '6', cells: [{ text: 'Bristol Myers Squibb', sources: [] }, { text: 'Pharmaceutical Preparations', sources: [] }, { text: '48,194 million USD (48.2 billion USD)', sources: [6] }, { text: 'fiscal year ended December 2025', sources: [] }] }] }]);
    return restatesOnePart('Bristol Myers Squibb ranks sixth with 48,194 million USD in revenue for the fiscal year ended December 2025, under Pharmaceutical Preparations [6].', parts, skip) || 'not found';
  });
  await check('must not change (30 Dec): in the ranking answer a sentence with a NEW figure (the gap) or new wording stays', async () => {
    const { checkDetails } = require('../modules/dynamicRag/detailedAnswer');
    const r = checkDetails(RANK_DETAILS, pass1, 'Johnson & Johnson leads [1].', [], 'top 3 pharma companies by revenue', answerer.tableTextOf(RANK), answerer.mainPartsOf(RANK));
    return (r.paragraphs.some((p) => /only 167 million USD/.test(p)) && r.paragraphs.some((p) => /medical devices/.test(p))) || r;
  });
  await check('must not change (30 Dec): a long sentence whose own words are mostly new is never cut by the fallback to all words', async () => {
    const { restates } = require('../modules/dynamicRag/detailedAnswer');
    const tab = answerer.tableTextOf(RANK);
    const skip = new Set(['johns', 'pharm', 'prepa', 'reven', 'fisca', 'decem']);
    return !restates('Johnson & Johnson faces patent expiry pressure, biosimilar competition and pricing reforms that could slow growth [1].', tab, skip) || 'cut';
  });
  await check('wiring: both detailed-answer checks get the main parts with their sources', async () => {
    const src = require('fs').readFileSync(require.resolve('../modules/dynamicRag/generateAnswer'), 'utf8');
    return (src.match(/question, tableTextOf\(sections\), mainPartsOf\(sections\)\);/g) || []).length === 2 || 'not wired';
  });
  await check('wiring: only under an answer the AI wrote (summary_by "ai"), after the news list is split', async () => {
    const src = require('fs').readFileSync(require.resolve('../modules/dynamicRag/generateAnswer'), 'utf8');
    return /if \(summaryBy === 'ai'\) sections = splitUsedList\(sections, summary\);\s*\/\/[\s\S]{0,700}?if \(summaryBy === 'ai'\) \{\s*const left = withoutSaidPoints\(sections, summary\);/.test(src) || 'not wired';
  });
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
