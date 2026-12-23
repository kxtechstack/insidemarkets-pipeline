/**
 * scripts/testNumberScale.js
 *
 * 22 Dec night (q12 "What are the latest funding rounds?": both AI answers
 * thrown away, the user got a plain list): the AI wrote "about 13 million
 * dollars" and "a 3.5 million dollar credit line", the news says
 * "13,000,000 dollars" and "3,500,000 dollar". The number check now reads
 * an amount with a scale word as the number it stands for (both ways).
 * No database, no AI.
 *
 *   node scripts/testNumberScale.js
 */
'use strict';
require('dotenv').config();
const { numbersIn } = require('../modules/dynamicRag/generateAnswer');

let pass = 0; let fail = 0;
function check(name, got) {
  if (got === true) { pass += 1; console.log(`  ok   ${name}`); } else { fail += 1; console.log(`  FAIL ${name}\n       ${JSON.stringify(got)}`); }
}
const ITEMS = {
  1: { title: 'NxLite closes expanded Series A funding', text: 'NxLite closed its Series A at just over 9,000,000 dollars, and the total raise reached roughly 13,000,000 dollars. It also got a 3,500,000 dollar credit line.', date: '2026-07-16' },
  2: { title: 'Berger posts results', text: 'Revenue of Rs 2,534 crore and 25.3 billion yen in Japan; 12 lakh litres sold.', date: '2026-12-01' },
};
const book = { item: (n) => ITEMS[n] };
const bad = (s, ns) => numbersIn(s, ns, book, [], '');
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

check('"13 million" and "3.5 million" = 13,000,000 and 3,500,000 in the news -> kept', same(bad('NxLite raised about 13 million dollars and got a 3.5 million dollar credit line [1].', [1]), []));
check('"$13M" = 13,000,000 -> kept', same(bad('NxLite raised $13M in total [1].', [1]), []));
check('the other way: news "25.3 billion yen", answer "25,300 million yen" -> kept; "1,200,000 litres" = "12 lakh" -> kept', same(bad('Revenue was 25,300 million yen and 1,200,000 litres were sold [2].', [2]), []));
check('must not change: a different amount ("13.4 million" for 13,000,000) is still taken out', same(bad('NxLite raised 13.4 million dollars [1].', [1]), ['13.4']));
check('must not change: "14 million" (not in the news) is still taken out', same(bad('NxLite raised 14 million [1].', [1]), ['14']));
check('must not change: a percent not in the news ("13%") is still taken out, even though 13,000,000 is there', same(bad('Growth of 13% [1].', [1]), ['13%']));
check('must not change: an amount written as in the news ("Rs 2,534 crore") is kept', same(bad('Berger revenue was Rs 2,534 crore [2].', [2]), []));
check('must not change: a scaled amount only counts against its OWN sources (13 million with source [2]) -> taken out', same(bad('NxLite raised 13 million [2].', [2]), ['13']));

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
