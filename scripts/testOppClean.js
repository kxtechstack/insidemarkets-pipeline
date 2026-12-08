/**
 * scripts/testOppClean.js
 *
 * Find Opportunities (OPP) - Phase 4.1 test: CLEAN the news collected in Phase 3, before the AI reads it.
 * Uses the saved file from scripts/testOppCollect.js, so NO new Exa search is paid.
 * Nothing is saved to the database (the same-story check only READS Qdrant).
 *
 * Run (from the kx-pipeline folder):
 *   node scripts/testOppClean.js                                    uses the newest scripts/logs/oppCollect_*.json
 *   node scripts/testOppClean.js scripts/logs/oppCollect_XXXX.json  uses that file
 *
 * Writes (scripts/logs is not in git):
 *   scripts/logs/oppClean_<time>.txt    easy to read: numbers, every date fixed, every link removed and why, every link kept
 *   scripts/logs/oppClean_<time>.json   the kept links (Phase 4.2 - the AI reader - reads this)
 */

require('dotenv').config();
const fs = require('fs');
const path = require('path');
const { cleanNews } = require('../modules/findOpportunities/cleanNews');

const logs = path.join(__dirname, 'logs');
const day = (d) => (d ? String(d).slice(0, 10) : 'no date');
const stamp = () => new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-');

function pickInputFile() {
  const given = process.argv[2];
  if (given) return path.resolve(given);
  const files = fs.readdirSync(logs).filter((f) => /^oppCollect_.*\.json$/.test(f)).sort();
  if (!files.length) throw new Error('no scripts/logs/oppCollect_*.json found - run scripts/testOppCollect.js first (without --dry)');
  return path.join(logs, files[files.length - 1]);
}

(async () => {
  const started = Date.now();
  const file = pickInputFile();
  const collected = JSON.parse(fs.readFileSync(file, 'utf8'));
  const p = collected.profile;
  const r = await cleanNews(collected.items, { clientId: p.clientId, moduleId: p.moduleId, windowDays: collected.days });

  const lines = [];
  const say = (s = '') => { lines.push(s); console.log(s); };
  say('==============================================================');
  say(`FIND OPPORTUNITIES - CLEAN NEWS TEST   ${new Date().toISOString()}`);
  say(`Input:  ${path.basename(file)}  (${p.companyName}, window ${collected.days} days)`);
  say('==============================================================');
  say('');
  const c = r.counts;
  say('NUMBERS');
  say(`  Links in:                       ${c.in}`);
  say(`  Dates fixed (date check):       ${c.dateFixed}`);
  say(`  Removed - quality / date:       ${c.droppedQuality}`);
  say(`  Removed - same story:           ${c.droppedSameStory}`);
  say(`  KEPT for the AI:                ${c.kept}`);
  say(`  Sites showing wrong dates:      ${r.untrustedSites.join(', ') || '-'}`);
  say('');

  say(`DATES FIXED (${r.dateFixes.length})`);
  for (const f of r.dateFixes) say(`  - ${day(f.from)} -> ${day(f.to)} | ${f.why} | ${f.title}`);
  say('');

  const byStep = (step) => r.dropped.filter((d) => d.step === step);
  for (const step of ['quality filter', 'same story']) {
    const list = byStep(step);
    say(`REMOVED - ${step.toUpperCase()} (${list.length})`);
    for (const d of list) say(`  - ${d.reason} | ${d.host} | ${d.title}`);
    say('');
  }

  say(`KEPT FOR THE AI (${r.kept.length}) - newest first`);
  r.kept.forEach((it, i) => {
    say(`  ${String(i + 1).padStart(3)}. ${day(it.publishedDate)} | ${it.host}${it.dateNote ? ` | date: ${it.dateNote}` : ''}`);
    say(`       ${it.title}`);
  });
  say('');
  say(`Done in ${Math.round((Date.now() - started) / 1000)}s.`);

  const base = path.join(logs, `oppClean_${stamp()}`);
  fs.writeFileSync(`${base}.txt`, lines.join('\n'), 'utf8');
  fs.writeFileSync(`${base}.json`, JSON.stringify({ profile: p, days: collected.days, source: path.basename(file), ...r }, null, 2), 'utf8');
  console.log(`\nSaved: ${base}.txt and ${path.basename(base)}.json`);
  process.exit(0);   // the embedding model and database clients keep the process open
})().catch((e) => {
  console.error('TEST FAILED:', e.message);
  process.exit(1);
});
