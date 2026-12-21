/**
 * scripts/testNoTopicDates.js
 *
 * 21 Dec (baseline q75): "Summarise this week's important news" found
 * nothing: the AI's goal was not "list", so the week's news was searched by
 * meaning for "important news items". A question with no topic at all but
 * with dates reads the news of those dates (the exact read, as "latest news"
 * already does). No database, no AI.
 *
 *   node scripts/testNoTopicDates.js
 */
'use strict';
const bw = require('../modules/dynamicRag/buildWorkflow');

let pass = 0; let fail = 0;
function check(name, r) { if (r === true) { pass += 1; console.log(`  ok   ${name}`); } else { fail += 1; console.log(`  FAIL ${name}\n       ${JSON.stringify(r)}`); } }
const base = { places: [], companies: [], client: { industry: 'Paints & Coatings', company_name: 'Asian Paints', competitors: [] } };
const plan = (goal) => ({ requirements: [{ requirement_id: 'IR1', goal, priority: 'essential' }] });
const week = { ranges: [{ text: 'this week', from: '2026-12-15', to: '2026-12-21' }] };
const job = (q, goal, time, words = 'news') => bw.searchTask({ words, for: ['IR1'] }, plan(goal), { ...base, time }, q);

check('"Summarise this week\'s important news" (goal: trends) -> the exact read of the week, by impact', (() => {
  const r = job("Summarise this week's important news", 'trends', week, 'important news items');
  return (r.capability === 'structured_search' && r.inputs.order === 'impact') || r;
})());
check('"What happened last week?" (goal: summary) -> the exact read', (() => {
  const r = job('What happened last week?', 'summarise', { ranges: [{ text: 'last week', from: '2026-12-08', to: '2026-12-14' }] });
  return r.capability === 'structured_search' || r;
})());
check('must not change: "latest news" (goal list, no dates) -> the exact read, newest first', (() => {
  const r = job('latest news', 'list', null);
  return (r.capability === 'structured_search' && r.inputs.order === 'newest') || r;
})());
check('must not change: a topic with dates ("price increases this week") -> searched by meaning', (() => {
  const r = job('price increases this week', 'trends', week, 'price increases');
  return r.capability === 'retrieve_data' || r;
})());
check('must not change: no topic and NO dates, not a list ("Summarise the important news") -> searched by meaning as before', (() => {
  const r = job('Summarise the important news', 'trends', null, 'important news');
  return r.capability === 'retrieve_data' || r;
})());
check('must not change: a list with a topic and dates ("policy signals about packaging last month") -> searched by meaning', (() => {
  const r = job('policy signals about packaging last month', 'list', { ranges: [{ text: 'last month', from: '2026-11-01', to: '2026-11-30' }] }, 'packaging');
  return r.capability === 'retrieve_data' || r;
})());
// 21 Dec: "this week" asked on a Monday was only that day
const understand = require('../modules/dynamicRag/understandQuery');
const { preprocessText } = require('../modules/dynamicRag/preprocessQuery');
const dates = (q, day) => { const t = understand.resolveTime(preprocessText(q).time_expressions, new Date(`${day}T00:00:00Z`)); return t ? t.ranges.map((r) => `${r.from}..${r.to}`).join(' | ') : 'none'; };
check('"this week" on a Monday / Tuesday -> the last 7 days', (dates('this week', '2026-12-21') === '2026-12-15..2026-12-21' && dates('this week', '2026-12-22') === '2026-12-16..2026-12-22') || [dates('this week', '2026-12-21'), dates('this week', '2026-12-22')]);
check('"this month" in its first 6 days -> the last 30 days', dates('this month', '2026-12-03') === '2026-11-04..2026-12-03' || dates('this month', '2026-12-03'));
check('must not change: "this week" from Wednesday, "this month" from the 7th, quarter, today -> as before', (dates('this week', '2026-12-23') === '2026-12-21..2026-12-23'
  && dates('this week, this month and this quarter', '2026-11-12') === '2026-11-09..2026-11-12 | 2026-11-01..2026-11-12 | 2026-10-01..2026-11-12'
  && dates('this month', '2026-12-07') === '2026-12-01..2026-12-07' && dates('this quarter', '2026-10-02') === '2026-10-01..2026-10-02'
  && dates('today', '2026-12-21') === '2026-12-21..2026-12-21' && dates('last week', '2026-12-21') === '2026-12-14..2026-12-20') || 'changed');
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
