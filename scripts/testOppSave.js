/**
 * scripts/testOppSave.js
 *
 * Find Opportunities (OPP) - test of the LAST steps: region + company + industry + rows + AI fit check + SAVE TO THE DATABASE.
 * Uses a saved AI-reader result (scripts/logs/oppRead_*.json), so no Exa and no reader cost. Only the fit check calls the AI.
 * WRITES to the TEST database: opp_companies, opp_opportunities, opp_signals.
 *
 * Run (from the kx-pipeline folder):
 *   node scripts/testOppSave.js                                   newest scripts/logs/oppRead_*.json
 *   node scripts/testOppSave.js scripts/logs/oppRead_XXXX.json    that file
 *
 * Full real run instead (Exa + everything):  node scripts/testOppSave.js --full <clientId> [--days=30]
 * Company facts for a client's saved companies: node scripts/testOppSave.js --facts <clientId>
 *
 * Writes scripts/logs/oppSave_<time>.txt (what was saved, what was dropped and why).
 */

require('dotenv').config();
const fs = require('fs');
const path = require('path');
const { runForClient } = require('../modules/findOpportunities/runOpp');

const logs = path.join(__dirname, 'logs');
const stamp = () => new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-');
const arg = (name) => (process.argv.find((a) => a.startsWith(`--${name}=`)) || '').split('=')[1];

(async () => {
  let summary;
  if (process.argv.includes('--facts')) {
    const clientId = process.argv.slice(2).find((a) => !a.startsWith('--'));
    if (!clientId) throw new Error('give the client id: node scripts/testOppSave.js --facts <clientId>');
    const { fillFactsForClient } = require('../modules/findOpportunities/runOpp');
    const r = await fillFactsForClient(clientId);
    console.log(`companies: ${r.companies}, checked now: ${r.checked}, with facts: ${r.withFacts}`);
    r.results.forEach((x) => console.log(`  ${x.company}: ${x.found.length ? x.found.join(', ') : 'no facts'}${x.why ? `  (${x.why})` : ''}`));
    process.exit(0);
  }
  if (process.argv.includes('--full')) {
    const clientId = process.argv.slice(2).find((a) => !a.startsWith('--'));
    if (!clientId) throw new Error('give the client id: node scripts/testOppSave.js --full <clientId>');
    console.log('FULL run (Exa + clean + reader + fit + save)...');
    summary = await runForClient(clientId, { days: arg('days') });
  } else {
    const given = process.argv.slice(2).find((a) => !a.startsWith('--'));
    const file = given ? path.resolve(given) : path.join(logs, fs.readdirSync(logs).filter((f) => /^oppRead_.*\.json$/.test(f)).sort().pop());
    const read = JSON.parse(fs.readFileSync(file, 'utf8'));
    console.log(`Using ${path.basename(file)} (${read.kept.length} signals)...`);
    summary = await runForClient(read.clientId, { fromRead: read });
  }

  const lines = [];
  const say = (s = '') => { lines.push(s); console.log(s); };
  say('==============================================================');
  say(`FIND OPPORTUNITIES - SAVE TEST   ${new Date().toISOString()}`);
  say(`Client: ${summary.client || summary.clientId}   status: ${summary.status}${summary.error ? `   ERROR: ${summary.error}` : ''}   (${summary.seconds}s)`);
  say('==============================================================');
  say('');
  say('NUMBERS');
  Object.entries(summary.counts).forEach(([k, v]) => say(`  ${k.padEnd(16)} ${v}`));
  say('');
  say(`SAVED ROWS (${summary.saved.length}) - check by hand: does it really fit this client?`);
  summary.saved.forEach((s, i) => {
    say(`  ${String(i + 1).padStart(3)}. ${s.company} | ${s.type} | ${s.date} | ${s.newRow ? 'NEW row' : 'joined a row'} | ${s.signals} signal(s)`);
    say(`       ${s.headline}`);
    say(`       why it fits: ${s.fitReason}`);
  });
  say('');
  const byStep = {};
  summary.dropped.forEach((d) => { byStep[d.step] = (byStep[d.step] || 0) + 1; });
  say('DROPPED BY STEP');
  Object.entries(byStep).forEach(([k, n]) => say(`  ${String(n).padStart(4)}  ${k}`));
  say('');
  say(`DROPPED (${summary.dropped.length})`);
  summary.dropped.filter((d) => !d.step.startsWith('clean')).forEach((d) => say(`  - [${d.step}] ${d.company || ''} | ${d.why} | ${String(d.title || '').slice(0, 90)}`));

  const out = path.join(logs, `oppSave_${stamp()}.txt`);
  fs.writeFileSync(out, lines.join('\n'), 'utf8');
  console.log(`\nSaved: ${out}`);
  process.exit(summary.status === 'done' ? 0 : 1);
})().catch((e) => { console.error('TEST FAILED:', e.message); process.exit(1); });
