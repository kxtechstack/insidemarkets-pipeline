/**
 * scripts/runHighlights.js
 *
 * Make the landing page highlights again for ONE client, from the news that is
 * already in the database (no Exa, no news fetching). Uses the AI: about 1-3
 * calls per tab + 2 for the intro and conclusion.
 *
 *   node scripts/runHighlights.js                 -> client DR_TEST_CLIENT_ID (Lumière on TEST)
 *   node scripts/runHighlights.js <clientId>
 *
 * Writes to public.daily_highlights (replaces the old rows of that client),
 * exactly as a pipeline run does. Then prints what was saved.
 */
require('dotenv').config();
const { createClient } = require('@supabase/supabase-js');
const { generateHighlight, generateBriefingFrame } = require('../modules/highlightGenerator');

const MODULES = {
  'Market Dynamics': '55c5ee19-bfca-468b-81b3-b89ca4f303c8',
  'Policy & Risk Monitor': '777a2b2e-8bb2-44ef-a4f2-1c0c1e03b960',
  'Forward Outlook': '2eb989fd-0ea0-4320-b73a-f7eb8b970473',
  'Sustainability Intelligence': 'ab5dc719-9d19-4e17-af80-5f7179d4e827',
  'Competitive Intelligence': '5e953748-931d-4212-99e9-08c9a050cfef',
  'Voice of Market': 'aadd18e1-7401-4e84-ac3c-9e9cfcc538f4',
};

(async () => {
  const clientId = process.argv[2] || process.env.DR_TEST_CLIENT_ID;
  if (!clientId) { console.error('Give a client id, or set DR_TEST_CLIENT_ID in .env'); process.exit(1); }
  const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY);

  for (const [label, id] of Object.entries(MODULES)) {
    console.log(`\n== ${label}`);
    const r = await generateHighlight(clientId, id);
    console.log('   result:', JSON.stringify(r));
  }
  console.log('\n== Intro + conclusion');
  console.log('   result:', JSON.stringify(await generateBriefingFrame(clientId)));

  const { data, error } = await supabase.from('daily_highlights')
    .select('kind, module_id, signal_date, highlight_text, signals_used, created_at')
    .eq('client_id', clientId).order('created_at', { ascending: true });
  if (error) { console.error(error.message); process.exit(1); }
  const nameOf = Object.fromEntries(Object.entries(MODULES).map(([k, v]) => [v, k]));
  console.log('\n================ SAVED ================');
  for (const r of data || []) {
    const head = r.module_id ? `${nameOf[r.module_id] || r.module_id} (news of ${r.signal_date}, ${(r.signals_used || []).length} signals)` : r.kind;
    console.log(`\n--- ${head}\n${r.highlight_text}`);
  }
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
