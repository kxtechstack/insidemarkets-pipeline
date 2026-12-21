/**
 * scripts/testDescribingDates.js
 *
 * 21 Dec (baseline q48 / q49): "Berger Paints January price hike" and "JSW
 * Dulux's Q2 performance" used "January" / "Q2" as the dates of the news and
 * missed it. A month or quarter just before a thing says WHICH thing is asked;
 * it is not a date filter. "in January", "January news", "this January" stay
 * dates, as before. No database, no AI.
 *
 *   node scripts/testDescribingDates.js
 */
'use strict';
const { preprocessText } = require('../modules/dynamicRag/preprocessQuery');
const { describingDates } = require('../modules/dynamicRag/understandQuery');

let pass = 0; let fail = 0;
function check(name, r) { if (r === true) { pass += 1; console.log(`  ok   ${name}`); } else { fail += 1; console.log(`  FAIL ${name}\n       ${JSON.stringify(r)}`); } }
const run = (q) => { const d = describingDates(q, preprocessText(q).time_expressions); return { kept: d.kept.map((x) => x.text), described: d.described.map((x) => x.text) }; };

const NOT_DATES = { 'Berger Paints January price hike': 'January', "What is JSW Dulux's Q2 performance?": 'Q2', 'Q2 FY27 results of Berger': 'Q2 FY27', 'Q3 2026 results of Indigo': 'Q3 2026', 'Asian Paints Q1 margins': 'Q1' };
for (const [q, w] of Object.entries(NOT_DATES)) {
  const r = run(q);
  check(`"${q}": "${w}" says which thing is asked, not a date filter`, (r.kept.length === 0 && r.described.join() === w) || r);
}
const STILL_DATES = ['news from January', 'What happened in January?', 'January news', 'Q2 updates on Berger', 'compare Q1 and Q2 2026', 'sales in Q2',
  'this January price changes', 'Berger price hike January', 'January?', 'price hike in January 2027', 'last quarter results', 'news since March',
  'compare January and February price hikes', 'Q1 versus Q2 margins'];
for (const q of STILL_DATES) {
  const r = run(q);
  const all = preprocessText(q).time_expressions.map((x) => x.text);
  check(`must not change: "${q}" keeps its dates (${all.join(', ') || 'none'})`, (r.described.length === 0 && r.kept.join() === all.join()) || r);
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
