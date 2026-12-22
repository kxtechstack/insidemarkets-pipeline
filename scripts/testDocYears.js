/**
 * scripts/testDocYears.js
 *
 * 22 Dec (baseline q1 / q95 "today's opportunities"): the only source of the
 * answer was Nerolac's yearly report, because the report has no date and
 * names "2026". An undated document piece now counts by a year it names only
 * when the period asked takes in that whole year, or all of it so far.
 * No database, no AI.
 *
 *   node scripts/testDocYears.js
 */
'use strict';
const rw = require('../modules/dynamicRag/runWorkflow');

let pass = 0; let fail = 0;
function check(name, got) {
  if (got === true) { pass += 1; console.log(`  ok   ${name}`); } else { fail += 1; console.log(`  FAIL ${name}\n       ${JSON.stringify(got).slice(0, 400)}`); }
}
const TODAY = '2026-12-22';
const report = 'Nerolac Paints Annual Report FY 25-26: in 2026 projects and construction chemicals grew.';
const y = (from, to, text = report) => rw.namesYearOf(text, from, to, TODAY);

check('"today" (22 Dec 2026 only) -> a report naming 2026 does NOT count', y('2026-12-22', '2026-12-22') === false);
check('"this week" / "this month" / "last 30 days" -> does NOT count', !y('2026-12-16', '2026-12-22') && !y('2026-12-01', '2026-12-22') && !y('2026-11-23', '2026-12-22'));
check('"Q3 2026" / "November 2026" / "H1 2026" -> does NOT count', !y('2026-07-01', '2026-09-30') && !y('2026-11-01', '2026-11-30') && !y('2026-01-01', '2026-06-30'));
check('must not change: "2026" / "FY26" (the whole year) -> counts', y('2026-01-01', '2026-12-31') === true);
check('must not change: "this year" / "year to date" (1 Jan to today) -> counts', y('2026-01-01', TODAY) === true);
check('must not change: "since 2024" -> a report naming 2026 or 2025 counts', y('2024-01-01', TODAY) === true && y('2024-01-01', TODAY, 'sales in 2025') === true);
check('must not change: "last 2 years" (23 Dec 2024 to today) -> 2025 and 2026 count, 2024 does not', y('2024-12-23', TODAY, 'in 2025') === true && y('2024-12-23', TODAY, 'in 2026') === true && y('2024-12-23', TODAY, 'in 2024') === false);
check('must not change: a future year asked ("2027", doccheck #26) -> a plan naming 2027 counts', y('2027-01-01', '2027-12-31', 'serum sales to rise 14% in 2027') === true);
check('must not change: a year outside the period never counts ("2026" asked, text says 2019; 20260 is not 2026)', y('2026-01-01', '2026-12-31', 'In 2019 sales were small') === false && y('2026-01-01', '2026-12-31', 'grew 20260 units') === false);
check('"this year" asked early in the year (1 Jan to 10 Feb, today 10 Feb) -> still counts', rw.namesYearOf(report, '2026-01-01', '2026-02-10', '2026-02-10') === true);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
