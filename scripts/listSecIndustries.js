/**
 * scripts/listSecIndustries.js
 *
 * READ ONLY. Lists every company in our SEC data, grouped by sector and by
 * SEC industry (the SIC description SEC gives each company), with how many
 * companies each group has and which fiscal years we hold for each company.
 * Use it to see what a ranking like "top cosmetic companies" can pick from.
 *
 * Run (laptop, fresh terminal):   node scripts/listSecIndustries.js
 * Report saved to:                scripts/logs/secIndustries_<date>.txt
 *
 * Nothing is written to the database. No AI call.
 */
require('dotenv').config();
const fs = require('fs');
const path = require('path');
const sec = require('../modules/dynamicRag/secSources');

async function main() {
  const lines = [];
  const out = (t = '') => { lines.push(t); console.log(t); };

  const companies = await sec.loadCompanies();

  // the fiscal years held per company (from the filings table)
  const { createClient } = require('@supabase/supabase-js');
  const db = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY);
  const years = new Map();
  const ids = companies.map((c) => c.id);
  for (let i = 0; i < ids.length; i += 100) {
    const { data, error } = await db.from('filings').select('company_id, fiscal_year').in('company_id', ids.slice(i, i + 100));
    if (error) throw new Error(`filings read failed: ${error.message}`);
    for (const f of data || []) {
      if (!years.has(f.company_id)) years.set(f.company_id, new Set());
      years.get(f.company_id).add(f.fiscal_year);
    }
  }
  const yearsText = (c) => {
    const y = [...(years.get(c.id) || [])].sort();
    return y.length ? `${y[0]}-${y[y.length - 1]} (${y.length})` : 'no 10-K';
  };

  out(`SEC COMPANIES BY SECTOR AND SEC INDUSTRY — ${new Date().toISOString().slice(0, 16)}`);
  out(`${companies.length} companies in our SEC data`);

  // 1. sectors
  const bySector = new Map();
  for (const c of companies) {
    const s = c.sector || '(no sector)';
    if (!bySector.has(s)) bySector.set(s, []);
    bySector.get(s).push(c);
  }
  out('');
  out(`=== ${bySector.size} SECTORS (how many companies)`);
  for (const [s, list] of [...bySector.entries()].sort((a, b) => b[1].length - a[1].length)) out(`  ${String(list.length).padStart(3)}  ${s}`);

  // 2. SEC industries, inside each sector, with every company
  const byIndustry = new Map();
  for (const c of companies) {
    const k = c.sic_description || '(no SEC industry)';
    if (!byIndustry.has(k)) byIndustry.set(k, []);
    byIndustry.get(k).push(c);
  }
  out('');
  out(`=== ${byIndustry.size} SEC INDUSTRIES (how many companies)`);
  for (const [k, list] of [...byIndustry.entries()].sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]))) {
    out(`  ${String(list.length).padStart(3)}  ${k}`);
  }

  out('');
  out('=== EVERY COMPANY, BY SECTOR THEN SEC INDUSTRY (ticker · name · fiscal years held)');
  for (const [s, list] of [...bySector.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    out('');
    out(`## ${s} (${list.length})`);
    const inner = new Map();
    for (const c of list) {
      const k = c.sic_description || '(no SEC industry)';
      if (!inner.has(k)) inner.set(k, []);
      inner.get(k).push(c);
    }
    for (const [k, l] of [...inner.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
      out(`   ${k} (${l.length})`);
      for (const c of l.sort((a, b) => a.ticker.localeCompare(b.ticker))) out(`      ${c.ticker.padEnd(6)} ${sec.displayName(c)} · ${yearsText(c)}`);
    }
  }

  const dir = path.join(__dirname, 'logs');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `secIndustries_${new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-')}.txt`);
  fs.writeFileSync(file, `${lines.join('\n')}\n`, 'utf8');
  console.log(`\nReport saved: ${file}`);
}

main().catch((e) => { console.error(`listSecIndustries failed: ${e.message}`); process.exit(1); });
