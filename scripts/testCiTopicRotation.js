/**
 * scripts/testCiTopicRotation.js
 *
 * Competitive Intelligence category searches: at most CI_TOPIC_MAX_PER_DAY per competitor
 * per daily run, the next ones the next day (15 Dec, Exa credits). No Exa, no database.
 *   node scripts/testCiTopicRotation.js
 */
process.env.SUPABASE_URL = process.env.SUPABASE_URL || 'http://localhost';
process.env.SUPABASE_KEY = process.env.SUPABASE_KEY || 'x';
delete process.env.CI_TOPIC_MAX_PER_DAY;

// pretend database (admin prompts: none -> automatic searches) and pretend Exa
const empty = { select() { return empty; }, eq() { return empty; }, then(res) { return Promise.resolve({ data: [], error: null }).then(res); } };
const supaPath = require.resolve('@supabase/supabase-js');
require.cache[supaPath] = { id: supaPath, filename: supaPath, loaded: true, exports: { createClient: () => ({ schema: () => ({ from: () => empty }), from: () => empty }) } };
const webTools = require('../modules/competitiveIntelligence/webTools');
const exaCalls = [];
webTools.exaSearch = async (query, opts) => { exaCalls.push({ query, since: opts.startPublishedDate }); return []; };
const { collectTopicNews, todaysTopicSearches } = require('../modules/competitiveIntelligence/collector');
const { LIMITS } = require('../modules/competitiveIntelligence/constants');

let passed = 0; let failed = 0;
function ok(cond, name, detail) {
  if (cond) { passed++; console.log(`  ✓ ${name}`); } else { failed++; console.log(`  ✗ ${name}${detail !== undefined ? ` -> ${JSON.stringify(detail)}` : ''}`); }
}
const DAY = 864e5;
const NOW = Date.UTC(2026, 11, 15, 6);
const ago = (d, now = NOW) => new Date(now - d * DAY).toISOString();
const jobs = Array.from({ length: 47 }, (_, i) => ({ cat: `c${Math.floor(i / 4)}`, query: `q${i}` }));

console.log('\nThe daily pick');
let t = todaysTopicSearches(jobs, ago(2));
ok(t.jobs.length === 8 && t.rotating && t.of === 47, 'a daily run does 8 of the 47 searches', { n: t.jobs.length, of: t.of });
const seen = new Set();
for (let d = 0; d < 6; d++) todaysTopicSearches(jobs, ago(2, NOW + d * DAY), NOW + d * DAY).jobs.forEach((j) => seen.add(j.query));
ok(seen.size === 47, 'in 6 days (47 / 8, rounded up) every search ran', seen.size);
const d1 = todaysTopicSearches(jobs, ago(2), NOW).jobs.map((j) => j.query).join();
const d2 = todaysTopicSearches(jobs, ago(2, NOW + DAY), NOW + DAY).jobs.map((j) => j.query).join();
ok(d1 !== d2, 'the next day takes the next searches');
ok(todaysTopicSearches(jobs, ago(2), NOW + 3600e3).jobs.map((j) => j.query).join() === d1, 'the same day gives the same searches (a second run that day adds nothing new)');
ok(Math.round((NOW - new Date(t.since).getTime()) / DAY) === 7, 'they look back over the whole rotation (6 days + 1), so no news falls between two turns', t.since);
t = todaysTopicSearches(jobs, ago(LIMITS.NEWS_FIRST_RUN_DAYS));
ok(t.jobs.length === 47 && !t.rotating && t.since === ago(LIMITS.NEWS_FIRST_RUN_DAYS), 'a first run (long look-back) still does every search, look-back unchanged');
t = todaysTopicSearches(jobs.slice(0, 5), ago(2));
ok(t.jobs.length === 5 && !t.rotating && t.since === ago(2), '8 or fewer searches: all of them, look-back unchanged');
process.env.CI_TOPIC_MAX_PER_DAY = '0';
ok(todaysTopicSearches(jobs, ago(2)).jobs.length === 47, 'CI_TOPIC_MAX_PER_DAY=0: no limit (as before)');
process.env.CI_TOPIC_MAX_PER_DAY = '5';
ok(todaysTopicSearches(jobs, ago(2)).jobs.length === 5, 'CI_TOPIC_MAX_PER_DAY=5: 5 a day');
delete process.env.CI_TOPIC_MAX_PER_DAY;
const big = Array.from({ length: 200 }, (_, i) => ({ cat: 'c', query: `q${i}` }));
ok(Math.round((NOW - new Date(todaysTopicSearches(big, ago(2)).since).getTime()) / DAY) === 14, 'a very long rotation looks back at most 14 days');

(async () => {
  console.log('\nThe real collectTopicNews (pretend Exa)');
  const cats = Array.from({ length: 12 }, (_, i) => `Zeta Topic ${i}`);   // not in the file -> 1 automatic search each
  const signals = { all: cats.map((c, i) => ({ enabled: true, category: c, name: `signal ${i}`, submodule_id: null })) };
  const comp = { name: 'Berger Paints', client_id: '95ad0a1f-9048-4b60-80d7-db019b5d954b' };
  exaCalls.length = 0;
  let r = await collectTopicNews({ id: 's1' }, comp, signals, new Date(Date.now() - 2 * DAY).toISOString(), null);
  ok(exaCalls.length === 8 && r.searches === 8 && r.of === 12 && r.rotating, 'a daily run calls Exa 8 times, not 12', { calls: exaCalls.length, r: { searches: r.searches, of: r.of } });
  ok(exaCalls.every((c) => Math.round((Date.now() - new Date(c.since).getTime()) / DAY) === 3), 'the searches use the rotation look-back (2 rotation days + 1), not the 2-day one', exaCalls.map((c) => c.since));
  exaCalls.length = 0;
  r = await collectTopicNews({ id: 's1' }, comp, signals, new Date(Date.now() - 30 * DAY).toISOString(), null);
  ok(exaCalls.length === 12 && !r.rotating, 'a first run calls Exa for every search', exaCalls.length);

  console.log(`\nCI topic rotation: ${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
