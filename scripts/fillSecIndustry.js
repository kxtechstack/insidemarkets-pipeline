/**
 * scripts/fillSecIndustry.js
 *
 * Fills companies.sic and companies.sic_description (SEC's own industry code
 * and name) from scripts/logs/secSicCache.json, which
 * scripts/previewSecIndustry.js made from SEC's public company data.
 * No SEC calls here.
 *
 * Needs the 2 columns first (SQL run by Sneha):
 *   alter table public.companies
 *     add column if not exists sic text,
 *     add column if not exists sic_description text;
 *
 * Run:
 *   node scripts/fillSecIndustry.js          shows what it WOULD write (nothing saved)
 *   node scripts/fillSecIndustry.js --save   writes it
 * Only companies whose code is missing or different are written.
 */

require('dotenv').config();
const fs = require('fs');
const path = require('path');
const { createClient } = require('@supabase/supabase-js');

const CACHE_FILE = path.join(__dirname, 'logs', 'secSicCache.json');
const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY);

(async () => {
  const save = process.argv.includes('--save');
  let cache;
  try { cache = JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8')); } catch (e) {
    console.log(`No ${CACHE_FILE}: run node scripts/previewSecIndustry.js first.`);
    process.exit(1);
  }
  const { data: companies, error } = await supabase.from('companies').select('id, ticker, company_name, sic, sic_description');
  if (error) {
    console.log(`Could not read companies: ${error.message}`);
    if (/sic/.test(error.message)) console.log('The 2 columns are missing: run the ALTER TABLE in the header of this file first.');
    process.exit(1);
  }

  const toWrite = [];
  const noCode = [];
  for (const c of companies || []) {
    const s = cache[c.ticker];
    if (!s || !s.sic) { noCode.push(c.ticker); continue; }
    if (String(c.sic || '') === String(s.sic) && (c.sic_description || '') === (s.name || '')) continue;
    toWrite.push({ id: c.id, ticker: c.ticker, sic: String(s.sic), sic_description: s.name || null });
  }
  console.log(`${(companies || []).length} companies: ${toWrite.length} to write, ${(companies || []).length - toWrite.length - noCode.length} already right, ${noCode.length} with no code${noCode.length ? ` (${noCode.join(', ')})` : ''}`);
  toWrite.slice(0, 15).forEach((r) => console.log(`   ${r.ticker.padEnd(6)} ${r.sic}  ${r.sic_description}`));
  if (toWrite.length > 15) console.log(`   ... and ${toWrite.length - 15} more`);

  if (!save) { console.log('\nNothing saved. Run again with --save to write.'); return; }

  let done = 0;
  const failed = [];
  for (const r of toWrite) {
    const { error: e } = await supabase.from('companies').update({ sic: r.sic, sic_description: r.sic_description }).eq('id', r.id);
    if (e) failed.push(`${r.ticker}: ${e.message}`); else done += 1;
  }
  console.log(`\nSaved ${done} of ${toWrite.length}.${failed.length ? ` Failed ${failed.length}:` : ''}`);
  failed.forEach((f) => console.log(`   ${f}`));
})().catch((e) => { console.error('FAILED:', e.message); process.exit(1); });
