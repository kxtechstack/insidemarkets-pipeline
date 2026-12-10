/**
 * scripts/rebuildMarketDynamicsV2.js
 *
 * Builds the NEW Market Dynamics cards and signals (tables in modules/marketDynamics/tables.js) for ONE client from the
 * Market Dynamics articles ALREADY SAVED (policy_articles_full). Each article first goes through the
 * shared industry check (prompt industry_gate_v1), exactly like a live run, then MD_V2. No Exa, no news fetching, the dashboard
 * is not touched (it still reads the old tables). Uses the AI: 2 calls per article to pick the signal,
 * plus up to 2 for the card (fit + write), sometimes 1 more for a same-event check.
 *
 * Articles are done oldest first, so cards grow in the same order the news came out.
 * It can be stopped and started again: an article whose link is already saved is skipped.
 *
 *   node scripts/rebuildMarketDynamicsV2.js <clientId>                 all saved MD articles of the client
 *   node scripts/rebuildMarketDynamicsV2.js <clientId> --limit 20      only the 20 oldest not done yet (a quick test)
 *   node scripts/rebuildMarketDynamicsV2.js <clientId> --pick-only     only shows which signal each article gets (saves nothing)
 *   node scripts/rebuildMarketDynamicsV2.js <clientId> --fresh         first deletes this client's md_ cards and signals, then builds again
 *
 * Note: articles saved before 10 Dec 2026 were rewritten with "numbers in words" (old rule of
 * article_synthesis_v1), so their signals can still say "three thousand crore". New articles keep exact numbers.
 */
require('dotenv').config();
const { createClient } = require('@supabase/supabase-js');
const { classify } = require('../modules/marketDynamics');
const { saveSignal } = require('../modules/marketDynamics/saveCard');
const T = require('../modules/marketDynamics/tables');
// the shared industry check, the same function live runs use (llmRelevanceProcessor.checkIndustry)
const industryCheck = (article, industry, clientId) => require('../modules/llmRelevanceProcessor').checkIndustry(article, industry, clientId);

const MARKET_DYNAMICS_MODULE_ID = '55c5ee19-bfca-468b-81b3-b89ca4f303c8';
const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY);

const args = process.argv.slice(2);
const clientId = args.find((a) => !a.startsWith('--'));
const limitAt = args.indexOf('--limit');
const limit = limitAt >= 0 ? Number(args[limitAt + 1]) || 0 : 0;
const pickOnly = args.includes('--pick-only');
const fresh = args.includes('--fresh');

async function readAll(build) {
  const rows = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await build().range(from, from + 999);
    if (error) throw new Error(error.message);
    rows.push(...(data || []));
    if (!data || data.length < 1000) return rows;
  }
}

(async () => {
  if (!clientId) { console.error('Give the client id: node scripts/rebuildMarketDynamicsV2.js <clientId> [--limit N] [--pick-only] [--fresh]'); process.exit(1); }
  const { data: client, error: cErr } = await supabase.schema('admin').from('clients').select('id, company_name, industry').eq('id', clientId).maybeSingle();
  if (cErr || !client) { console.error(`Client ${clientId} not found ${cErr ? cErr.message : ''}`); process.exit(1); }
  console.log(`Client: ${client.company_name} | industry: ${client.industry} | ${pickOnly ? 'PICK ONLY (nothing saved)' : 'building md_ tables'}`);

  if (fresh && !pickOnly) {
    const { error: e1 } = await supabase.from(T.SIGNALS).delete().eq('client_id', clientId);
    // the cards table holds every module's cards, so clear ONLY Market Dynamics (versions go with the cards)
    const { error: e2 } = await supabase.from(T.CARDS).delete().eq('client_id', clientId).eq('module_id', MARKET_DYNAMICS_MODULE_ID);
    if (e1 || e2) { console.error(`Could not clear: ${(e1 || e2).message}`); process.exit(1); }
    console.log('Cleared this client\'s cards, signals and card versions.');
  }

  const articles = await readAll(() => supabase.from('policy_articles_full')
    .select('article_id, title, full_text, url, published_date')
    .eq('client_id', clientId).eq('module_id', MARKET_DYNAMICS_MODULE_ID)
    .order('published_date', { ascending: true }));
  const done = new Set((await readAll(() => supabase.from(T.SIGNALS).select('source_url').eq('client_id', clientId))).map((r) => r.source_url));
  let todo = articles.filter((a) => a.url && !done.has(a.url));
  if (limit) todo = todo.slice(0, limit);
  console.log(`Saved MD articles: ${articles.length} | already saved: ${articles.length - articles.filter((a) => !done.has(a.url)).length} | to do now: ${todo.length}\n`);

  const count = {};
  const add = (k) => { count[k] = (count[k] || 0) + 1; };
  for (const [i, a] of todo.entries()) {
    const article = { title: a.title, text: a.full_text, url: a.url, publishedDate: a.published_date };
    console.log(`[${i + 1}/${todo.length}] ${String(a.published_date).slice(0, 10)} | ${a.title}`);
    const gate = await industryCheck(article, client.industry, clientId);
    if (!gate.pass) { add('skipped (not the client industry)'); console.log(`   - not ${client.industry}: ${gate.reason}`); continue; }
    const c = await classify(article, { clientId, moduleId: MARKET_DYNAMICS_MODULE_ID, industry: client.industry });
    if (!c.is_relevant) {
      add(c.technical_failure ? 'failed (AI/database, try again)' : 'skipped (fits no signal)');
      console.log(`   ${c.technical_failure ? '!' : '-'} ${c.reason}`);
      continue;
    }
    console.log(`   ${c.reason} | tag: ${c.category}\n   signal: ${c.signal_title}`);
    if (pickOnly) { add(`picked: ${c.md2Pick.dimension.name} / ${c.md2Pick.signal.name}`); continue; }
    const r = await saveSignal({ clientId, moduleId: MARKET_DYNAMICS_MODULE_ID, industry: client.industry, articleId: a.article_id, article, pick: c.md2Pick });
    add(r.status);
    if (r.status === 'error' || r.status === 'duplicate') console.log(`   ${r.status}: ${r.reason}`);
  }

  console.log('\n== Result');
  for (const [k, n] of Object.entries(count).sort()) console.log(`   ${k}: ${n}`);
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
