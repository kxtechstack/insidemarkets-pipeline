/**
 * scripts/testSplitName.js
 *
 * 21 Dec (baseline q17): the AI joined "Shalimar" and "Infra.Market" into one
 * company "Shalimar Infra.Market", found nowhere, so nothing was found. When a
 * company asked is nowhere in the data and its name is made of 2+ special
 * words each found on its own, each is searched. Fake data, no database, no AI.
 *
 *   node scripts/testSplitName.js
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
    { client_id: CLIENT, article_id: 'm1', organization: 'Shalimar Paints Limited', signal_title: 'Shalimar Paints completes Infra.Market share swap' },
    { client_id: CLIENT, article_id: 'm2', organization: 'Tata Motors', signal_title: 'Tata Motors adds a paint shop' },
  ],
};
const ctx = (q) => ({ clientId: CLIENT, understood: { question_typed: q } });

(async () => {
  rw.useStore(fakeStore(DATA));
  await check('"Shalimar Infra.Market" (two names joined by the AI) -> its parts "Shalimar" and "Infra.Market", each found', async () => {
    const r = await rw.splitNameFor({ companies: ['Shalimar Infra.Market'] }, ctx('Tell me about the Shalimar Infra.Market share swap'), ['market']);
    return (r && r.name === 'Shalimar Infra.Market' && r.parts.join('|') === 'Shalimar|Infra.Market') || r;
  });
  await check('must not change: one special word only ("Tata Steel": "steel" is English) is never split, so Tata Motors is not taken for it', async () => {
    const r = await rw.splitNameFor({ companies: ['Tata Steel'] }, ctx('Tata Steel results'), ['market']);
    return r === null || r;
  });
  await check('must not change: two special words but one is found nowhere ("Shalimar Zorvalex") -> not split', async () => {
    const r = await rw.splitNameFor({ companies: ['Shalimar Zorvalex'] }, ctx('Shalimar Zorvalex deal'), ['market']);
    return r === null || r;
  });
  await check('must not change: a one-word name (Zorvalex) -> not split', async () => {
    const r = await rw.splitNameFor({ companies: ['Zorvalex'] }, ctx('Any news on Zorvalex?'), ['market']);
    return r === null || r;
  });
  rw.useStore(null);
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
