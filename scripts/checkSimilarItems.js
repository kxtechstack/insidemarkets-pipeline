/**
 * scripts/checkSimilarItems.js
 *
 * Check the "Similar ..." lists without the dashboard.
 *
 *   node scripts/checkSimilarItems.js                 -> 4 random items of every tab (client DR_TEST_CLIENT_ID)
 *   node scripts/checkSimilarItems.js policy          -> 4 random items of one tab
 *   node scripts/checkSimilarItems.js policy <id>     -> one item
 *
 * Prints, for each open item: what WOULD show (above the bar) and the
 * next ones under the bar, with their closeness score. Use it to see if
 * the bar (SIMILAR_MIN_SCORE in modules/similarItems.js) is right:
 *   - shown rows that are NOT really alike  -> raise the bar
 *   - good rows just under the bar          -> lower the bar
 * Report: scripts/logs/similarItems_<time>.txt
 */
require('dotenv').config();
const fs = require('fs');
const path = require('path');
const { createClient } = require('@supabase/supabase-js');
const { findSimilarItems, SIMILAR_MIN_SCORE, TABS } = require('../modules/similarItems');

const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY);
const CLIENT = process.env.DR_TEST_CLIENT_ID;
const PICK = 4;

const lines = [];
const out = (s = '') => { console.log(s); lines.push(s); };

// items a user can open in each tab, for the test client
async function randomIds(tab) {
  let q;
  if (tab === 'policy') q = supabase.from('policy_signals').select('*').eq('client_id', CLIENT);
  if (tab === 'sustainability') q = supabase.from('sustainability_signals').select('*').eq('client_id', CLIENT);
  if (tab === 'competitor') q = supabase.from('competitor_changes').select('*').eq('client_id', CLIENT).eq('status', 'verified');
  if (tab === 'market') q = supabase.from('market_insights').select('*').eq('client_id', CLIENT);
  if (tab === 'outlook') q = supabase.from('trend_clusters').select('*').eq('client_id', CLIENT).eq('status', 'active');
  const { data, error } = await q.limit(300);
  if (error) throw new Error(`${tab}: ${error.message}`);
  const rows = (data || []).filter((r) => r.is_duplicate !== true);
  for (let i = rows.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [rows[i], rows[j]] = [rows[j], rows[i]]; }
  return rows.slice(0, PICK).map((r) => r.id);
}

async function showOne(tab, id) {
  const t0 = Date.now();
  const r = await findSimilarItems(tab, id);
  if (r.notFound) { out(`  [${tab}] ${id}: NOT FOUND`); return; }
  out(`\n[${tab}] OPEN: ${r.title}   (${Date.now() - t0} ms, bar ${SIMILAR_MIN_SCORE[tab]})`);
  if (!r.shown.length) out(`   shown: none${r.reason ? ` (${r.reason})` : ''}`);
  r.shown.forEach((s) => out(`   SHOWN  ${s.score.toFixed(3)}  ${s.title}`));
  r.below.slice(0, 4).forEach((s) => out(`   under  ${s.score.toFixed(3)}  ${s.title}${s.why ? `   <- ${s.why}` : ''}`));
}

(async () => {
  const [tabArg, idArg] = process.argv.slice(2);
  if (!CLIENT && !idArg) { console.error('Set DR_TEST_CLIENT_ID in .env, or give a tab and an id.'); process.exit(1); }
  const tabs = tabArg ? [tabArg] : TABS;
  for (const tab of tabs) {
    if (!TABS.includes(tab)) { console.error(`Unknown tab ${tab}. Use: ${TABS.join(', ')}`); process.exit(1); }
    const ids = idArg ? [idArg] : await randomIds(tab);
    if (!ids.length) out(`\n[${tab}] no items for this client`);
    for (const id of ids) {
      try { await showOne(tab, id); } catch (e) { out(`  [${tab}] ${id}: ERROR ${e.message}`); }
    }
  }
  const dir = path.join(__dirname, 'logs');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `similarItems_${new Date().toISOString().replace(/[:.]/g, '-').slice(0, 16)}.txt`);
  fs.writeFileSync(file, lines.join('\n'));
  console.log(`\nReport: ${file}`);
})().catch((e) => { console.error(e); process.exit(1); });
