/**
 * scripts/testNowhereName.js
 *
 * 21 Dec (Sneha, "Tesla's latest quarterly results"): Tesla is nowhere in the
 * data, but "tesla" is an English word, so the name was searched by its words
 * and 20 news about paint makers' results came back as the answer. A ONE-word
 * name that the database holds in no company, title or text field is now
 * "nowhere" (nothing found, said honestly). Fake data, no database, no AI.
 *
 *   node scripts/testNowhereName.js
 */
'use strict';
const rw = require('../modules/dynamicRag/runWorkflow');

let pass = 0; let fail = 0;
async function check(name, fn) {
  try {
    const r = await fn();
    if (r === true) { pass += 1; console.log(`  ok   ${name}`); } else { fail += 1; console.log(`  FAIL ${name}\n       ${JSON.stringify(r).slice(0, 500)}`); }
  } catch (e) { fail += 1; console.log(`  FAIL ${name}\n       ${e.stack}`); }
}
const CLIENT = 'c1';
// a fake store: a row matches when its column holds one of the patterns, or the regex
function fakeStore(rows) {
  return {
    async readTagged(table, { clientId, keyCol, column, patterns, regex, limit }) {
      return (rows[table] || []).filter((r) => r.client_id === clientId).filter((r) => {
        const v = String(r[column] || '').toLowerCase();
        if (regex) return new RegExp(regex, 'i').test(v);
        return (patterns || []).some((p) => v.includes(String(p).replace(/%/g, '').toLowerCase()));
      }).slice(0, limit || 50).map((r) => r[keyCol]);
    },
  };
}
const DATA = {
  market_dynamics_signals: [
    { client_id: CLIENT, article_id: 'm1', organization: 'Berger Paints India', signal_title: 'Berger Paints posts Q2 results', summary: 'revenue up' },
    { client_id: CLIENT, article_id: 'm2', organization: 'Olectra Greentech', signal_title: 'Olectra wins bus order', summary: 'electric buses, like the ones Ashok Leyland makes' },
  ],
  policy_signals: [
    { client_id: CLIENT, article_id: 'p1', signal_title: 'K-Beauty exports rise', summary: 'Korean beauty' },
  ],
};
const ctx = (q) => ({ clientId: CLIENT, understood: { question_typed: q, client: { company_name: 'Asian Paints', industry: 'Paints & Coatings' }, companies: [] } });
const MODS = ['market', 'policy'];

(async () => {
  rw.useStore(fakeStore(DATA));
  await check('"Tesla" (one English word, in no company, title or text) -> nowhere (nothing found, not 20 other news)', async () => {
    const r = await rw.companyInData({ companies: ['Tesla'] }, ctx("Tesla's latest quarterly results"), MODS);
    return r === 'nowhere' || r;
  });
  await check('"Tesla Inc" (a company-form word does not count as a second word) -> nowhere', async () => {
    const r = await rw.companyInData({ companies: ['Tesla Inc'] }, ctx('Tesla Inc results'), MODS);
    return r === 'nowhere' || r;
  });
  await check('must not change: a one-word name that IS in the data (Berger in a company field, Leyland only in a text) -> found', async () => {
    const a = await rw.companyInData({ companies: ['Berger'] }, ctx('Berger results'), MODS);
    const b = await rw.companyInData({ companies: ['Leyland'] }, ctx('Leyland news'), MODS);
    return (a === true && b === true) || { a, b };
  });
  await check('must not change: a name written together that the data writes with a hyphen ("kbeauty" = "K-Beauty") -> found', async () => {
    const r = await rw.companyInData({ companies: ['kbeauty'] }, ctx('updates about kbeauty'), MODS);
    return r === true || r;
  });
  await check('must not change: a name of 2+ English words found nowhere ("Gen Z") -> still searched by its words (false)', async () => {
    const r = await rw.companyInData({ companies: ['Gen Z'] }, ctx('Gen Z paint buyers'), MODS);
    return r === false || r;
  });
  await check('must not change: a name with a special word found nowhere ("Zorvalex Labs") -> nowhere, as before', async () => {
    const r = await rw.companyInData({ companies: ['Zorvalex Labs'] }, ctx('Zorvalex Labs news'), MODS);
    return r === 'nowhere' || r;
  });
  rw.useStore(null);
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
