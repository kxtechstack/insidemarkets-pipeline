/**
 * scripts/testOppRead.js
 *
 * Find Opportunities (OPP) - Phase 4.2 test: the AI READS the cleaned news, then the code checks each answer.
 * Uses the saved file from scripts/testOppClean.js, so NO new Exa search is paid. Nothing is saved to the database.
 * The client profile (ticks, who buys, competitors) is read FRESH from the database.
 *
 * Run (from the kx-pipeline folder):
 *   node scripts/testOppRead.js                                   newest scripts/logs/oppClean_*.json, all articles
 *   node scripts/testOppRead.js --limit=20                        only the first 20 articles (cheap first look)
 *   node scripts/testOppRead.js scripts/logs/oppClean_XXXX.json   that file
 *
 * Writes (scripts/logs is not in git):
 *   scripts/logs/oppRead_<time>.txt    easy to read: every signal kept (to check by hand) + every article dropped and why
 *   scripts/logs/oppRead_<time>.json   the kept signals (the next phase reads this)
 */

require('dotenv').config();
const fs = require('fs');
const path = require('path');
const { readClientProfile } = require('../modules/findOpportunities/collectNews');
const { readNews } = require('../modules/findOpportunities/readNews');

const logs = path.join(__dirname, 'logs');
const stamp = () => new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-');
const arg = (name) => (process.argv.find((a) => a.startsWith(`--${name}=`)) || '').split('=')[1];

function pickInputFile() {
  const given = process.argv.slice(2).find((a) => !a.startsWith('--'));
  if (given) return path.resolve(given);
  const files = fs.readdirSync(logs).filter((f) => /^oppClean_.*\.json$/.test(f)).sort();
  if (!files.length) throw new Error('no scripts/logs/oppClean_*.json found - run scripts/testOppClean.js first');
  return path.join(logs, files[files.length - 1]);
}

/** the day the news was collected, from the name "oppCollect_2026-12-06-17-47.json" (else today) */
function collectDay(sourceName) {
  const m = String(sourceName || '').match(/(\d{4})-(\d{2})-(\d{2})-(\d{2})-(\d{2})/);
  return m ? new Date(Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5])) : new Date();
}

(async () => {
  const started = Date.now();
  const file = pickInputFile();
  const cleaned = JSON.parse(fs.readFileSync(file, 'utf8'));
  const limit = Number(arg('limit')) || cleaned.kept.length;
  const items = cleaned.kept.slice(0, limit);
  const runDate = collectDay(cleaned.source);

  const profile = await readClientProfile(cleaned.profile.clientId);
  if (profile.problems.length) throw new Error(`client profile problems: ${profile.problems.join(' | ')}`);

  console.log(`Reading ${items.length} articles with the AI (3 at a time)...`);
  const r = await readNews(items, profile, {
    windowDays: cleaned.days,
    runDate,
    onProgress: (done, all) => { if (done % 10 === 0 || done === all) console.log(`  ${done}/${all}`); },
  });

  const lines = [];
  const say = (s = '') => { lines.push(s); console.log(s); };
  say('==============================================================');
  say(`FIND OPPORTUNITIES - AI NEWS READER TEST   ${new Date().toISOString()}`);
  say(`Input:  ${path.basename(file)}  (${profile.companyName}, window ${cleaned.days} days, collected ${runDate.toISOString().slice(0, 10)})`);
  say(`Types:  ${profile.types.map((t) => t.name).join(', ')}`);
  say(`Buyers: ${profile.targetIndustries.join(', ')}`);
  say('==============================================================');
  say('');
  const c = r.counts;
  say('NUMBERS');
  say(`  Articles read:      ${c.in}`);
  say(`  KEPT as signals:    ${c.kept}`);
  say(`  Dropped:            ${c.dropped}`);
  say(`  AI call failed:     ${c.failed}`);
  say(`  Needed a 2nd try:   ${r.kept.filter((k) => k.tries > 1).length} of the kept`);
  say('');

  const byType = {};
  r.kept.forEach((k) => { byType[k.type] = (byType[k.type] || 0) + 1; });
  say('KEPT BY TYPE');
  Object.entries(byType).forEach(([t, n]) => say(`  ${String(n).padStart(3)}  ${t}`));
  say('');

  say(`KEPT SIGNALS (${r.kept.length}) - check each one by hand: right company? right type? headline true?`);
  r.kept.forEach((k, i) => {
    say(`  ${String(i + 1).padStart(3)}. ${k.company}${k.website ? ` (${k.website})` : ''} | ${k.industry} | ${k.companyCountry || 'country ?'}`);
    say(`       type:     ${k.type}   date: ${k.eventDate} (${k.dateFrom})   where: ${k.eventCountry || '-'}`);
    say(`       headline: ${k.headline}`);
    say(`       summary:  ${k.summary}`);
    say(`       article:  ${k.title}`);
    say(`       link:     ${k.url}`);
  });
  say('');

  const reasons = {};
  r.dropped.forEach((d) => { const key = d.reason.split(' - ')[0].replace(/\(.*\)/, '').trim(); reasons[key] = (reasons[key] || 0) + 1; });
  say('DROPPED - REASONS');
  Object.entries(reasons).sort((a, b) => b[1] - a[1]).forEach(([k, n]) => say(`  ${String(n).padStart(3)}  ${k}`));
  say('');
  say(`DROPPED (${r.dropped.length})`);
  r.dropped.forEach((d) => say(`  - ${d.reason} | ${d.host} | ${d.title}`));
  say('');
  if (r.failed.length) {
    say(`AI CALL FAILED (${r.failed.length})`);
    r.failed.forEach((d) => say(`  - ${d.reason} | ${d.title}`));
    say('');
  }
  say(`Done in ${Math.round((Date.now() - started) / 1000)}s.`);

  const base = path.join(logs, `oppRead_${stamp()}`);
  fs.writeFileSync(`${base}.txt`, lines.join('\n'), 'utf8');
  fs.writeFileSync(`${base}.json`, JSON.stringify({ clientId: profile.clientId, days: cleaned.days, runDate, source: path.basename(file), ...r }, null, 2), 'utf8');
  console.log(`\nSaved: ${base}.txt and ${path.basename(base)}.json`);
  process.exit(0);
})().catch((e) => {
  console.error('TEST FAILED:', e.message);
  process.exit(1);
});
