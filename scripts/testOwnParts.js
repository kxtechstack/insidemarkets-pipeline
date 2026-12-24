/**
 * scripts/testOwnParts.js
 *
 * 23 Dec (q12 / q22 / q100 "latest funding rounds", "Which startups raised
 * money recently?"): the AI opened with "No funding round was found for
 * Asian Paints itself; the latest rounds in the market include NxLite ...".
 * The whole sentence was taken out (the question is not about the client),
 * then the whole AI answer, and the user got a plain list. Now only the part
 * of the sentence naming the client goes. No database, no AI.
 *
 *   node scripts/testOwnParts.js
 */
'use strict';
require('dotenv').config();
const ga = require('../modules/dynamicRag/generateAnswer');

let pass = 0; let fail = 0;
function check(name, got) {
  if (got === true) { pass += 1; console.log(`  ok   ${name}`); } else { fail += 1; console.log(`  FAIL ${name}\n       ${JSON.stringify(got).slice(0, 600)}`); }
}
const ITEMS = {
  1: { title: 'NxLite closes expanded Series A funding', text: 'NxLite closed its expanded Series A funding.', date: '2026-07-16' },
  2: { title: 'Genesis Park injects capital into Star Step', text: 'Genesis Park made a capital injection into Star Step Performance Coatings Group.', date: '2026-11-12' },
  3: { title: 'Hextar secures financing for Nobel acquisition', text: 'Hextar secured financing for the Nobel acquisition.', date: '2026-12-11' },
};
const book = { item: (n) => ITEMS[n] };
const points = [
  { text: 'NxLite closed its expanded Series A funding.', sources: [1] },
  { text: 'Genesis Park made a capital injection into Star Step.', sources: [2] },
  { text: 'Hextar secured financing for the Nobel acquisition.', sources: [3] },
];
const Q = 'What are the latest funding rounds?';
const run = (text, q = Q, own = 'Asian Paints') => ga.checkSummary(text, book, points, q, own, []);

const r1 = run('No funding round was found for Asian Paints itself; the latest funding rounds in the market include NxLite, Genesis Park and Hextar [1][2][3]. NxLite led with its expanded Series A [1].');
check('the part naming Asian Paints goes, the rest of the FIRST sentence stays: the AI answer is used (no list)',
  (r1.ok === true && /^The latest funding rounds in the market include NxLite, Genesis Park and Hextar \[1\]\[2\]\[3\]\./.test(r1.text) && !/Asian Paints/.test(r1.text) && !r1.first_out) || r1);
const r2 = run('Recent funding includes NxLite and Genesis Park [1][2], while Asian Paints did not raise money itself [1][2].');
check('", while Asian Paints ..." part goes, the first part stays', (r2.ok && /^Recent funding includes NxLite and Genesis Park \[1\]\[2\]\.$/.test(r2.text)) || r2);
const r3 = run('Asian Paints has no funding round in the news [1]. Genesis Park put capital into Star Step [2].');
check('must not change: a sentence that is ALL about Asian Paints is still taken out whole', (/^Genesis Park/.test(r3.text) && !/Asian Paints/.test(r3.text)) || r3);
const r4 = run('No funding round was found for Asian Paints itself; NxLite raised money [1].');
check('must not change: a part left with fewer than 5 words is not kept alone (the sentence goes, as before)', (!/NxLite raised money/.test(r4.text)) || r4);
const r5 = run('Asian Paints raised no money; the latest rounds include NxLite and Genesis Park [1][2].', 'Did Asian Paints raise money?');
check('must not change: a question ABOUT Asian Paints keeps the sentence whole', (/^Asian Paints raised no money; the latest rounds include NxLite and Genesis Park/.test(r5.text)) || r5);
const r6 = run('No funding round was found for Asian Paints itself; the latest round was a 13.4 million raise by NxLite in the market [1].');
check('must not change: the part kept still goes through the number check (13.4 not in the news -> taken out)', (!/13\.4/.test(r6.text || '')) || r6);
check('the words "paints and coatings market" alone do not count as naming Asian Paints (only its whole name or a non-English word of it)',
  ga.withoutOwnParts('Nothing was found for Asian Paints; the wider paints and coatings market saw NxLite and Hextar raise money [1].', 'Asian Paints', [1]) === 'The wider paints and coatings market saw NxLite and Hextar raise money [1].');

check('must not change: no part holds the whole client name (the sentence was taken out by the older wider rule) -> taken out whole, as before',
  ga.withoutOwnParts('Indian paints demand rose in the season; NxLite and Genesis Park led the funding rounds [1][2].', 'Asian Paints', [1, 2]) === null);

// 25 Dec (opp1): an answer reply cut off before its JSON closed is read up to its last whole sentence
{
  const cutReply = '{"covers_question":"yes","answer":"The strongest pipeline comes from EV bus orders and EPC awards across India and its ports [1][3].\\n\\n#### EV vehicle demand\\n\\nJBM Auto won a Delhi EV bus order with an order book of 10,000 buses [3]. Olectra won a Rs 62.8 crore order for forty buses [15].\\n\\n#### Large construction\\n\\nKalpataru Projects won a Rs 2,995 crore confirmed wo';
  const a = ga.salvageAnswer(cutReply);
  const b = ga.salvageAnswer('{"covers_question":"yes","answer":"A whole answer with real line breaks [1].\n\n#### Head\n\nMore text here that ends without a source"}');
  const c = ga.salvageAnswer('{"covers_question":"no","answer":"Too short [1].');
  const d = ga.salvageAnswer('no json at all');
  const e = ga.salvageAnswer('{"covers_question":"no","answer":"The news found is about cement plants and power lines, not about what was asked here [1]. Other items cover');
  check('25 Dec: a cut-off answer keeps its whole sentences (the half sentence and the empty heading go); a whole answer with real line breaks is read whole; a too short one and no JSON give null; covers_question is kept',
    (a && /buses \[15\]\.$/.test(a.answer) && !/Large construction|confirmed wo/.test(a.answer) && a.covers_question === 'yes' && a.cut_off === true && b && b.cut_off === false && /More text here that ends without a source$/.test(b.answer) && /#### Head/.test(b.answer) && c === null && d === null && e && e.covers_question === 'no') || { a, b, c, d, e });
}
// 25 Dec (tab3): a reason ending with a joining word loses it
{
  const a = ga.whyText("Youdha's new EV three-wheeler launch and");
  const b = ga.whyText('Kalpataru Water EPC and Building & Facility orders, and');
  const c = ga.whyText('Demand for sand and gravel');
  const d = ga.whyText('Brand');
  check('25 Dec: "... launch and" / "... orders, and" lose the last word; "sand and gravel", "Brand" stay', (a === "Youdha's new EV three-wheeler launch" && b === 'Kalpataru Water EPC and Building & Facility orders' && c === 'Demand for sand and gravel' && d === 'Brand') || { a, b, c, d });
}
// 25 Dec (sig5 "latest funding news"): a trailing ", with ... Asian Paints" piece goes, the main part stays
{
  const a = ga.withoutOwnParts('The latest funding news in the paints and coatings market is led by acquisition financing and private equity activity, with no new round reported for Asian Paints itself [1][2].', 'Asian Paints', [1, 2]);
  check('25 Dec: "..., with no new round for Asian Paints itself" -> that piece goes, the main part stays',
    a === 'The latest funding news in the paints and coatings market is led by acquisition financing and private equity activity [1][2].' || a);
  const b = ga.withoutOwnParts('Recent funding was led by NxLite and Genesis Park, although Asian Paints itself raised nothing [1][2].', 'Asian Paints', [1, 2]);
  check('25 Dec: ", although Asian Paints ..." piece goes', b === 'Recent funding was led by NxLite and Genesis Park [1][2].' || b);
  const c = ga.withoutOwnParts('Asian Paints raised no new money, with NxLite and Genesis Park leading recent rounds [1][2].', 'Asian Paints', [1, 2]);
  check('must not change (25 Dec): the MAIN part names Asian Paints -> its ", with ..." piece never stays alone (null: taken out whole)', c === null || c);
  const d = ga.withoutOwnParts('Recent funding was led by NxLite, with Genesis Park adding capital to Star Step [1][2].', 'Asian Paints', [1, 2]);
  check('must not change (25 Dec): nothing names Asian Paints -> null (the sentence is not touched)', d === null || d);
  const r = run('The latest funding news is led by acquisition financing and private equity activity, with no new round reported for Asian Paints itself [1][2][3]. It includes NxLite and Hextar [1][3].');
  check('25 Dec: in the whole check, the first sentence keeps its main part, so the AI answer is used (no plain list)',
    (r.ok === true && /^The latest funding news is led by acquisition financing and private equity activity \[1\]\[2\]\[3\]\./.test(r.text) && !/Asian Paints/.test(r.text)) || r);
}
// 24 Dec (Sneha, dashboard): an idea's reason starting with "Plus" / "And" loses that word
{
  const a = ga.whyText('Plus Birla Opus expanding digital platforms');
  const b = ga.whyText('And NOROO Paint’s Smart Color Interior AI Service');
  check('24 Dec: reason "Plus Birla Opus ..." / "And NOROO ..." -> starts with the name', (a === 'Birla Opus expanding digital platforms' && b === 'NOROO Paint’s Smart Color Interior AI Service') || { a, b });
  const c = ['Low per capita paint consumption', 'Andhra Pradesh demand', 'Plus', 'Alsoan Paints growth'].map(ga.whyText);
  check('must not change (24 Dec): other reasons, "Andhra Pradesh", a lone "Plus" stay; empty -> null', (c.join('|') === 'Low per capita paint consumption|Andhra Pradesh demand|Plus|Alsoan Paints growth' && ga.whyText('') === null && ga.whyText(null) === null) || c);
}
// 24 Dec (dbg6): a reason ending with ";" / "," / ":" loses it
{
  const a = ga.whyText('Based on APSEZ capacity additions and terminal investments;');
  const b = ga.whyText('Based on repeated Essar Dadri awards and coordinated coating supply across phases; ');
  const c = ga.whyText('Based on Dadri hub suggesting warehouse floor coating demand.');
  check('24 Dec: a reason ending with ";" loses it; one ending with "." stays as it was', (a === 'Based on APSEZ capacity additions and terminal investments' && /across phases$/.test(b) && c === 'Based on Dadri hub suggesting warehouse floor coating demand.') || { a, b, c });
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
