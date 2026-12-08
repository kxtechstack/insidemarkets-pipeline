/**
 * scripts/testOppCollect.js
 *
 * Find Opportunities (OPP) - Phase 3 test: COLLECT THE NEWS for one client and write it to files.
 * Nothing is saved to the database. Only reads: the client profile (Supabase) and the news (Exa, through modules/fetcher.js).
 *
 * Run (from the kx-pipeline folder):
 *   node scripts/testOppCollect.js <clientId> --dry          shows the profile + the searches, NO Exa call (free)
 *   node scripts/testOppCollect.js <clientId>                runs the searches, last 30 days (first-run window)
 *   node scripts/testOppCollect.js <clientId> --days=3       same, last 3 days (daily-run window)
 *
 * Writes (scripts/logs is not in git):
 *   scripts/logs/oppCollect_<time>.txt    easy to read: profile, every search, every link found, what was removed and why
 *   scripts/logs/oppCollect_<time>.json   everything incl. article text (Phase 4 reads this, so Exa is not paid twice)
 */

require('dotenv').config();
const fs = require('fs');
const path = require('path');
const { collectNews } = require('../modules/findOpportunities/collectNews');
const { LIMITS } = require('../modules/findOpportunities/constants');

const args = process.argv.slice(2);
const clientId = args.find((a) => !a.startsWith('--'));
const dryRun = args.includes('--dry');
const daysArg = args.find((a) => a.startsWith('--days='));
const days = daysArg ? Number(daysArg.split('=')[1]) : LIMITS.FIRST_RUN_DAYS;

if (!clientId) {
  console.log('Usage: node scripts/testOppCollect.js <clientId> [--dry] [--days=30]');
  process.exit(1);
}

const stamp = () => new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-');
const day = (d) => (d ? String(d).slice(0, 10) : 'no date');

(async () => {
  const started = Date.now();
  const r = await collectNews(clientId, { days, dryRun });
  const p = r.profile;
  const lines = [];
  const say = (s = '') => { lines.push(s); console.log(s); };

  say('==============================================================');
  say(`FIND OPPORTUNITIES - COLLECT NEWS TEST   ${new Date().toISOString()}`);
  say(`Mode: ${dryRun ? 'DRY (searches only, no search call)' : `REAL (${r.source}, last ${days} days)`}`);
  say('==============================================================');
  say('');
  say('CLIENT PROFILE');
  say(`  Client:            ${p.companyName} (${p.clientId})`);
  say(`  OPP switched on:   ${p.enabled ? 'yes' : 'NO'}`);
  say(`  Who buys from us:  ${p.targetIndustries.join(', ') || '-'}`);
  if (p.unknownIndustries.length) say(`  Not in the list:   ${p.unknownIndustries.join(', ')}`);
  say(`  Regions:           ${p.regions.join(', ') || '- (worldwide)'}`);
  say(`  Ticked types:      ${p.types.map((t) => `${t.name} [${t.groupName}]`).join(', ') || '-'}`);
  say(`  Competitors:       ${p.competitors.join(', ') || '-'}`);
  for (const x of p.problems) say(`  PROBLEM:  ${x}`);
  for (const x of p.warnings) say(`  WARNING:  ${x}`);
  say('');

  if (p.problems.length) {
    say('STOPPED: fix the PROBLEM lines above first. Nothing was searched.');
  } else {
    say(`SEARCHES (${r.searches.length})`);
    for (const s of r.searches) {
      const outcome = dryRun ? '' : (s.error ? `  -> FAILED: ${s.error}` : `  -> ${s.found} links`);
      say(`  #${s.id}  [${s.type} | ${s.industry}]${outcome}`);
      say(`       "${s.query}"`);
    }
    say('');

    if (!dryRun) {
      const c = r.counts;
      say('NUMBERS');
      say(`  Searches sent (${r.source}):  ${r.searchCalls}`);
      say(`  Links found:               ${c.found}`);
      say(`  Removed - not a news site: ${c.droppedSocial}`);
      say(`  Removed - no proper link:  ${c.droppedNoLink}`);
      say(`  Removed - same link twice: ${c.repeats}`);
      say(`  KEPT for the next step:    ${c.kept}`);
      say(`  Kept, but with no date:    ${r.items.filter((i) => !i.publishedDate).length}   (the quality filter will drop these later)`);
      say('');

      say(`LINKS KEPT (${r.items.length}) - newest first`);
      const sorted = [...r.items].sort((a, b) => String(b.publishedDate || '').localeCompare(String(a.publishedDate || '')));
      sorted.forEach((it, i) => {
        say(`  ${String(i + 1).padStart(3)}. ${day(it.publishedDate)} | ${it.host} | found by search #${it.foundBy.join(', #')}`);
        say(`       ${it.title || '(no title)'}`);
        say(`       ${it.url}`);
        say(`       text: ${it.text.length} chars | starts: "${it.text.slice(0, 160)}${it.text.length > 160 ? '...' : ''}"`);
      });
      say('');

      if (r.dropped.length) {
        say(`LINKS REMOVED (${r.dropped.length})`);
        for (const d of r.dropped) say(`  - search #${d.search} | ${d.reason} | ${d.title || '(no title)'} | ${d.url}`);
        say('');
      }
    }
  }

  say(`Done in ${Math.round((Date.now() - started) / 1000)}s.`);

  const dir = path.join(__dirname, 'logs');
  fs.mkdirSync(dir, { recursive: true });
  const base = path.join(dir, `oppCollect_${stamp()}`);
  fs.writeFileSync(`${base}.txt`, lines.join('\n'), 'utf8');
  if (!dryRun && !p.problems.length) fs.writeFileSync(`${base}.json`, JSON.stringify(r, null, 2), 'utf8');
  console.log(`\nSaved: ${base}.txt${!dryRun && !p.problems.length ? ` and ${path.basename(base)}.json` : ''}`);
})().catch((e) => {
  console.error('TEST FAILED:', e.message);
  process.exit(1);
});
