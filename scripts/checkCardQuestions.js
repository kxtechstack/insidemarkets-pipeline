/**
 * scripts/checkCardQuestions.js
 *
 * Check the "Explore Decision Intelligence" questions without the dashboard.
 *
 *   node scripts/checkCardQuestions.js                  -> 2 random cards of every tab (client DR_TEST_CLIENT_ID)
 *   node scripts/checkCardQuestions.js policy           -> 2 random cards of one tab
 *   node scripts/checkCardQuestions.js policy <id>      -> one card
 *
 * Always makes NEW questions (ignores the saved ones, uses 1 AI call per card)
 * and saves them, so the dashboard shows the same. Prints every question the AI
 * wrote: KEPT or dropped with the reason, and how many close news items it has.
 * Report: scripts/logs/cardQuestions_<time>.txt
 */
require('dotenv').config();
const fs = require('fs');
const path = require('path');
const { createClient } = require('@supabase/supabase-js');
const { questionsForCard, CARD_Q_MIN_SCORE, CARD_Q_MIN_ALL_NEWS, CARD_Q_MIN_ABOUT, CARD_Q_OWN_MIN_SCORE } = require('../modules/cardQuestions');
const { TABS } = require('../modules/similarItems');

const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY);
const CLIENT = process.env.DR_TEST_CLIENT_ID;
const PICK = 2;

const lines = [];
const out = (s = '') => { console.log(s); lines.push(s); };

async function randomIds(tab) {
  const q = {
    policy: () => supabase.from('policy_signals').select('*').eq('client_id', CLIENT),
    sustainability: () => supabase.from('sustainability_signals').select('*').eq('client_id', CLIENT),
    competitor: () => supabase.from('competitor_changes').select('*').eq('client_id', CLIENT).eq('status', 'verified'),
    market: () => supabase.from('market_insights').select('*').eq('client_id', CLIENT),
    outlook: () => supabase.from('trend_clusters').select('*').eq('client_id', CLIENT).eq('status', 'active'),
  }[tab]();
  const { data, error } = await q.limit(300);
  if (error) throw new Error(`${tab}: ${error.message}`);
  const rows = (data || []).filter((r) => r.is_duplicate !== true);
  for (let i = rows.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [rows[i], rows[j]] = [rows[j], rows[i]]; }
  return rows.slice(0, PICK).map((r) => ({ id: r.id, title: r.signal_title || r.title || r.name || '' }));
}

(async () => {
  const [tabArg, idArg] = process.argv.slice(2);
  if (!CLIENT && !idArg) { console.error('Set DR_TEST_CLIENT_ID in .env, or give a tab and an id.'); process.exit(1); }
  out(`Bar: question-to-card closeness >= ${CARD_Q_MIN_ABOUT}, and ${CARD_Q_MIN_ALL_NEWS}+ news items with closeness >= ${CARD_Q_MIN_SCORE} (the card's own news counted from ${CARD_Q_OWN_MIN_SCORE})`);
  for (const tab of tabArg ? [tabArg] : TABS) {
    if (!TABS.includes(tab)) { console.error(`Unknown tab ${tab}. Use: ${TABS.join(', ')}`); process.exit(1); }
    const items = idArg ? [{ id: idArg, title: '' }] : await randomIds(tab);
    for (const it of items) {
      const t0 = Date.now();
      try {
        const r = await questionsForCard(tab, it.id, { fresh: true });
        if (r.notFound) { out(`\n[${tab}] ${it.id}: NOT FOUND`); continue; }
        out(`\n[${tab}] CARD: ${it.title || it.id}   (${Date.now() - t0} ms)`);
        if (r.failed) out(`   FAILED: ${r.failed}`);
        for (const c of r.checked || []) {
          const card = c.about !== undefined ? `  [card ${c.about.toFixed(2)}` : '';
          const data = card ? `${card}${c.count !== undefined ? `, ${c.count} news, best ${c.best.toFixed(2)}${c.own ? `, own ${c.own.toFixed(2)}` : ''}` : ''}]` : '';
          out(`   ${c.kept ? 'KEPT   ' : 'dropped'} ${c.q}${data}${c.kept ? '' : `   <- ${c.why}`}`);
        }
        if (!r.failed && !r.questions.length) out('   -> section hidden (no question passed)');
      } catch (e) { out(`\n[${tab}] ${it.id}: ERROR ${e.message}`); }
    }
  }
  const dir = path.join(__dirname, 'logs');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `cardQuestions_${new Date().toISOString().replace(/[:.]/g, '-').slice(0, 16)}.txt`);
  fs.writeFileSync(file, lines.join('\n'));
  console.log(`\nReport: ${file}`);
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
