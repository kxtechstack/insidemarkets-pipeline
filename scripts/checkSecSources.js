/**
 * scripts/checkSecSources.js
 *
 * READ-ONLY check of modules/dynamicRag/secSources.js on the REAL SEC data
 * (companies, financial_facts, filings, chunks_meta, Qdrant sec10k_chunks).
 * Nothing is written. Nothing in the chat is touched.
 *
 * Run: node scripts/checkSecSources.js
 * Report: scripts/logs/secSourcesCheck.txt
 */

require('dotenv').config();
const fs = require('fs');
const path = require('path');
const sec = require('../modules/dynamicRag/secSources');
const { embedText } = require('../modules/customSources/embedText');

const lines = [];
const say = (t = '') => { lines.push(t); console.log(t); };

(async () => {
  say(`SEC sources check (read only) — ${new Date().toISOString()}`);

  // 1. Companies
  say('\n== 1. Company names -> SEC companies ==');
  const names = ['Estée Lauder', 'estee lauder', 'EL', 'Ulta', 'Ulta Beauty', 'Procter and Gamble', 'Delta', 'Alphabet', 'General', 'Coty', 'Lumière Beauty Group', 'Kenvue'];
  const r = await sec.findCompanies(names);
  for (const f of r.found) say(`  found     "${f.asked}" -> ${f.company.ticker} ${sec.displayName(f.company)} (${f.how}${f.tickers.length > 1 ? `, tickers ${f.tickers.join('+')}` : ''})`);
  for (const a of r.ambiguous) say(`  ambiguous "${a.asked}" -> ${a.candidates.join(' | ')}`);
  for (const n of r.notFound) say(`  not SEC   "${n}"`);

  // 2. Numbers
  say('\n== 2. Estée Lauder numbers (all years) ==');
  const el = (await sec.findCompanies(['Estée Lauder'])).found[0];
  if (el) {
    const nums = await sec.readNumbers({ tickers: [el.company.ticker] });
    const filings = await sec.readFilings({ companies: [el.company] });
    nums.rows.sort((a, b) => a.fiscal_year - b.fiscal_year || a.metric_name.localeCompare(b.metric_name));
    for (const n of nums.rows) {
      const f = filings.get(`${n.ticker}:${n.fiscal_year}`);
      say(`  ${n.fiscal_year}  ${n.metric_name.padEnd(12)} ${sec.formatMoney(n.metric_value, n.metric_name).padEnd(34)} ${sec.fiscalLabel(n.fiscal_year, f && f.period_end)}  ${f && f.url ? 'link ok' : 'NO LINK'}`);
    }
    say(`  stored twice: ${nums.duplicates}`);
  }

  // 3. Filing text
  say('\n== 3. Filing text search ==');
  const asks = [
    { q: 'What are the main risks for Estée Lauder?', goal: 'risks', year: 2025 },
    { q: 'Where is Estée Lauder headquartered?', goal: 'company_profile', year: 2025 },
    { q: 'How did travel retail and China affect Estée Lauder sales?', goal: 'trends', year: 2025 },
  ];
  for (const a of asks) {
    const v = await embedText(a.q);
    const t = await sec.searchFilingText({ vector: v, ticker: el ? el.company.ticker : 'EL', year: a.year, goal: a.goal });
    say(`\n  Q: ${a.q}  (year ${a.year}, goal ${a.goal})`);
    say(`  kept ${t.pieces.length}, too far ${t.tooFar}, no text ${t.missingText}`);
    for (const p of t.pieces.slice(0, 6)) say(`   ${p.score.toFixed(2)}  ${String(p.section).padEnd(8)} ${p.mostlyNumbers ? '[numbers] ' : ''}${p.text.replace(/\s+/g, ' ').slice(0, 150)}`);
  }

  // 4. Industry groups + 5. Rankings
  say('\n== 4/5. Industry groups and rankings by revenue ==');
  for (const ind of ['airline', 'cosmetic', 'semiconductors', 'banking', 'consumer staples', 'technology', 'pharmaceutical', 'restaurant', 'beauty', 'oil and gas']) {
    const g = await sec.industryGroups(ind);
    say(`\n  "${ind}" -> ${g.kind}${g.closest ? ` (closest: ${g.closest.name} ${g.closest.score.toFixed(2)})` : ''}`);
    for (const grp of g.groups) {
      const rank = await sec.rankCompanies({ companies: grp.companies, metric: 'Revenue', top: 5 });
      say(`   ${grp.how}${grp.score ? ` ${grp.score.toFixed(2)}` : ''}: ${grp.companies.length} companies, year ${rank.year}, no number ${rank.missing.length}`);
      for (const row of rank.rows) say(`     ${row.rank}. ${row.company} (${row.ticker})  ${row.money}`);
    }
  }

  const out = path.join(__dirname, 'logs', 'secSourcesCheck.txt');
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, lines.join('\n'));
  console.log(`\nReport: ${out}`);
  process.exit(0);
})().catch((e) => { console.error('Check stopped:', e.message); process.exit(1); });
