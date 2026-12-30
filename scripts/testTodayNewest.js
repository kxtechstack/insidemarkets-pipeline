/**
 * scripts/testTodayNewest.js
 *
 * 23 Dec (Sneha, dashboard 23:40, "Who should I focus on today?"): the news
 * of a day comes in during that day, so "today" asked before any news of the
 * day read nothing ("Your data has no news from 23 Dec 2026 to 23 Dec 2026").
 * A ONE-day search that finds nothing because the newest news is from an
 * earlier day now reads that newest day and says so. No database, no AI.
 *
 *   node scripts/testTodayNewest.js
 */
'use strict';
require('dotenv').config();
const rw = require('../modules/dynamicRag/runWorkflow');
const ga = require('../modules/dynamicRag/generateAnswer');

let pass = 0; let fail = 0;
async function check(name, fn) {
  try { const r = await fn(); if (r === true) { pass += 1; console.log(`  ok   ${name}`); } else { fail += 1; console.log(`  FAIL ${name}\n       ${JSON.stringify(r).slice(0, 600)}`); } } catch (e) { fail += 1; console.log(`  FAIL ${name}\n       ${e.stack}`); }
}
// a fake search: news only on 2026-12-22; empty days say the newest is 22 Dec
const NEWS = [{ source_id: 'o1', title: 'Olectra wins bus order', date: '2026-12-22' }];
let calls = [];
const search = async (inputs) => {
  calls.push({ ...inputs });
  const items = NEWS.filter((n) => (!inputs.date_from || n.date >= inputs.date_from) && (!inputs.date_to || n.date <= inputs.date_to));
  return items.length ? { items } : { items: [], ...(inputs.date_from ? { newest_in_data: '2026-12-22' } : {}) };
};

(async () => {
  await check('"today" (23 Dec, one day) with no news yet -> the newest day (22 Dec) is read, and says so', async () => {
    calls = [];
    const out = await rw.newestDayInstead(search, { date_from: '2026-12-23', date_to: '2026-12-23', query: 'opportunities' }, {});
    return (out.items.length === 1 && out.moved_to_newest.asked === '2026-12-23' && out.moved_to_newest.newest === '2026-12-22' && calls.length === 2 && calls[1].date_from === '2026-12-22' && calls[1].date_to === '2026-12-22') || { out, calls };
  });
  await check('the answer tells the user first: "Our intelligence has nothing yet for 23 Dec 2026, so this answer uses the newest, from 22 Dec 2026."', async () => {
    const limits = ga.limitsOf({ results: { T1: { capability: 'retrieve_data', status: 'done', output: { items: NEWS, moved_to_newest: { asked: '2026-12-23', newest: '2026-12-22' } } } } }, { limitations: [] });
    return (limits[0] === 'Our intelligence has nothing yet for 23 Dec 2026, so this answer uses the newest, from 22 Dec 2026.') || limits;
  });
  await check('must not change: a day WITH news -> read once, no note', async () => {
    calls = [];
    const out = await rw.newestDayInstead(search, { date_from: '2026-12-22', date_to: '2026-12-22' }, {});
    return (out.items.length === 1 && !out.moved_to_newest && calls.length === 1) || { out, calls };
  });
  await check('must not change: a longer period with nothing ("this week" 16-23 Dec but news only before) -> not moved, the dates message stays', async () => {
    calls = [];
    const s2 = async (inputs) => { calls.push(inputs); return { items: [], newest_in_data: '2026-12-10' }; };
    const out = await rw.newestDayInstead(s2, { date_from: '2026-12-16', date_to: '2026-12-23' }, {});
    return (out.items.length === 0 && !out.moved_to_newest && calls.length === 1) || { out, calls };
  });
  await check('must not change: no dates asked -> read once', async () => {
    calls = [];
    const out = await rw.newestDayInstead(search, { query: 'x' }, {});
    return (calls.length === 1 && !out.moved_to_newest) || { out, calls };
  });
  // 30 Dec (Sneha, dashboard: "What are today's opportunities?" -> "one clear
  // opportunity" while the tab had 3 that day; the searches by meaning never
  // picked the third): a short period also takes the other news of its days
  const DAY = [
    { source_id: 'opportunities:a', title: 'Metro EPC contracts won', date: '2026-12-29' },
    { source_id: 'opportunities:b', title: 'Electric scooter maker enters market', date: '2026-12-29' },
    { source_id: 'opportunities:c', title: 'Substation order from the grid company', date: '2026-12-29' },
  ];
  const byMeaning = async () => ({ items: [DAY[0]], note: 'by meaning' });
  let dateCalls = [];
  const byDate = async (inputs) => { dateCalls.push(inputs); return { items: DAY.filter((n) => n.date >= inputs.date_from && n.date <= (inputs.date_to || inputs.date_from)) }; };
  await check('30 Dec: a one-day search found 1 of the 3 news of that day by meaning -> the other 2 of that day are added (by date), the one found by meaning stays first', async () => {
    dateCalls = [];
    const out = await rw.wholeShortPeriod(byMeaning, byDate, { date_from: '2026-12-29', date_to: '2026-12-29', modules: ['opportunities'] }, {});
    return (out.items.map((i) => i.source_id).join(',') === 'opportunities:a,opportunities:b,opportunities:c' && /2 more news of those dates added/.test(out.note) && dateCalls.length === 1) || { out, dateCalls };
  });
  await check('30 Dec: a 3-day period ("last 3 days") is short too', async () => {
    const out = await rw.wholeShortPeriod(byMeaning, byDate, { date_from: '2026-12-27', date_to: '2026-12-29' }, {});
    return out.items.length === 3 || out;
  });
  await check('must not change (30 Dec): a longer period ("this week", 7 days) and no dates -> read by meaning only, exactly as before', async () => {
    dateCalls = [];
    const week = await rw.wholeShortPeriod(byMeaning, byDate, { date_from: '2026-12-23', date_to: '2026-12-29' }, {});
    const none = await rw.wholeShortPeriod(byMeaning, byDate, { query: 'opportunities' }, {});
    return (week.items.length === 1 && none.items.length === 1 && week.note === 'by meaning' && dateCalls.length === 0) || { week, none, dateCalls };
  });
  await check('must not change (30 Dec): a search already full (20 news) reads nothing more; a read by date that fails keeps the search as it was', async () => {
    dateCalls = [];
    const full = Array.from({ length: 20 }, (_, i) => ({ source_id: `x:${i}`, date: '2026-12-29' }));
    const a = await rw.wholeShortPeriod(async () => ({ items: full }), byDate, { date_from: '2026-12-29' }, {});
    const b = await rw.wholeShortPeriod(byMeaning, async () => { throw new Error('db down'); }, { date_from: '2026-12-29' }, {});
    return (a.items.length === 20 && dateCalls.length === 0 && b.items.length === 1 && b.note === 'by meaning') || { a: a.items.length, b, dateCalls };
  });
  await check('must not change: the newest day is empty too -> the first result (the dates message) is kept', async () => {
    const s3 = async (inputs) => ({ items: [], newest_in_data: '2026-12-22' });
    const out = await rw.newestDayInstead(s3, { date_from: '2026-12-23', date_to: '2026-12-23' }, {});
    return (out.items.length === 0 && !out.moved_to_newest && out.newest_in_data === '2026-12-22') || out;
  });
  // 23 Dec: every search failed (too slow) -> "the search could not finish", never "no news in your data"
  const { ANSWER_TEXT } = require('../modules/dynamicRag/chatConfig');
  const und = { question_text: 'what are our competitors doing?', client: { company_name: 'Asian Paints', industry: 'Paints & Coatings' } };
  const wf = { tasks: [{ task_id: 'T1', capability: 'retrieve_data', inputs: {} }, { task_id: 'T2', capability: 'retrieve_data', inputs: {} }, { task_id: 'T3', capability: 'validate_evidence', inputs: { findings: ['T1.output', 'T2.output'] } }] };
  const answerOf = (st1, st2) => ga.generateAnswer({ results: { T1: { capability: 'retrieve_data', status: st1, error: 'took longer than 20 s', output: st1 === 'done' ? { items: [] } : null }, T2: { capability: 'retrieve_data', status: st2, error: 'took longer than 20 s', output: st2 === 'done' ? { items: [] } : null }, T3: { capability: 'validate_evidence', status: 'done', output: { status: 'insufficient', limitations: [] } } }, sources: {}, ai: { budget: 10, used: 3, kept_for_answer: 1 } }, wf, und, { request_id: 'r', original_query: und.question_text }, { save: false });
  await check('every search failed -> "The search could not finish this time ... Please ask again", not "I could not find news"', async () => {
    const a = await answerOf('failed', 'failed');
    return (a.summary === ANSWER_TEXT.search_failed && !/could not find news/.test(a.answer_text)) || a.summary;
  });
  await check('must not change: one search came back empty, one failed -> the usual "no news" message', async () => {
    const a = await answerOf('done', 'failed');
    return (a.summary !== ANSWER_TEXT.search_failed) || a.summary;
  });
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
