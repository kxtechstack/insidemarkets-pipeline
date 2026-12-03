/**
 * scripts/previewSecIndustry.js
 *
 * READ-ONLY preview (writes nothing to the database): what would industry
 * rankings ("top 10 airline companies") give if each company had SEC's own
 * industry code (SIC)?
 *
 * 1. Reads `companies` (ticker, company_name, cik, sector).
 * 2. Gets each company's SIC code and name from SEC's public company data
 *    (https://data.sec.gov/submissions/CIK##########.json, the fields "sic"
 *    and "sicDescription"). SEC asks every caller to name itself, so .env
 *    must have SEC_USER_AGENT, e.g. SEC_USER_AGENT="InsideMarkets you@company.com".
 *    The answers are kept in scripts/logs/secSicCache.json, so a second run
 *    does not ask SEC again (and a later fill script can reuse them).
 * 3. For each industry, shows the SEC industry names closest in meaning
 *    (and whether they hold the word), and the companies in them.
 *
 * Run:
 *   node scripts/previewSecIndustry.js
 *   node scripts/previewSecIndustry.js "airline" "cosmetic"
 * Report: scripts/logs/secSicPreview_<date>.txt
 */

require('dotenv').config();
const fs = require('fs');
const path = require('path');
const { createClient } = require('@supabase/supabase-js');
const { embedText } = require('../modules/customSources/embedText');

const DEFAULT_INDUSTRIES = ['airline', 'cosmetic', 'beauty', 'semiconductor', 'bank', 'pharmaceutical', 'oil and gas', 'restaurant', 'insurance', 'retail'];
const PER_SECOND = 5;          // SEC allows 10 requests a second; we stay well under
const SHOW_NAMES = 6;          // SEC industry names shown per industry

const LOG_DIR = path.join(__dirname, 'logs');
const CACHE_FILE = path.join(LOG_DIR, 'secSicCache.json');
const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY);

const lines = [];
const say = (t = '') => { console.log(t); lines.push(t); };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const cosine = (a, b) => a.reduce((s, x, i) => s + x * b[i], 0);   // vectors are normalized
const plain = (t) => String(t || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
// the industry word in the SEC name, with or without an ending ("cosmetic" -> "cosmetics")
const holdsWord = (name, industry) => new RegExp(`(^| )${plain(industry)}[a-z]{0,3}( |$)`).test(plain(name));

async function readCompanies() {
  const { data, error } = await supabase.from('companies').select('ticker, company_name, cik, sector');
  if (error) throw new Error(`companies: ${error.message}`);
  return data || [];
}

function readCache() {
  try { return JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8')); } catch { return {}; }
}

async function fetchSic(cik, agent) {
  const id = String(cik || '').replace(/\D/g, '').padStart(10, '0');
  if (!/^\d{10}$/.test(id) || id === '0000000000') return { error: 'no cik' };
  const res = await fetch(`https://data.sec.gov/submissions/CIK${id}.json`, { headers: { 'User-Agent': agent, Accept: 'application/json' } });
  if (!res.ok) return { error: `SEC answered ${res.status}` };
  const j = await res.json();
  return { sic: j.sic ? String(j.sic) : null, name: j.sicDescription || null };
}

(async () => {
  const agent = process.env.SEC_USER_AGENT;
  if (!agent) {
    console.log('Please add SEC_USER_AGENT to .env first, e.g. SEC_USER_AGENT="InsideMarkets you@company.com" (SEC asks every caller to name itself).');
    process.exit(1);
  }
  fs.mkdirSync(LOG_DIR, { recursive: true });
  const companies = await readCompanies();
  const cache = readCache();
  say(`SEC INDUSTRY CODE PREVIEW (read only, nothing saved to the database) — ${new Date().toISOString()}`);
  say(`${companies.length} companies`);

  // 1. SIC per company (from the cache, or SEC)
  let asked = 0;
  const problems = [];
  for (const c of companies) {
    if (cache[c.ticker] && cache[c.ticker].sic) continue;
    const r = await fetchSic(c.cik, agent).catch((e) => ({ error: e.message }));
    asked += 1;
    if (r.error) problems.push(`${c.ticker} (cik ${c.cik}): ${r.error}`); else cache[c.ticker] = { cik: c.cik, sic: r.sic, name: r.name };
    if (asked % PER_SECOND === 0) { await wait(1000); fs.writeFileSync(CACHE_FILE, JSON.stringify(cache, null, 1)); }
  }
  fs.writeFileSync(CACHE_FILE, JSON.stringify(cache, null, 1));
  const withSic = companies.filter((c) => cache[c.ticker] && cache[c.ticker].sic);
  say(`asked SEC for ${asked} companies; ${withSic.length} of ${companies.length} have an industry code`);
  if (problems.length) { say(`no code for ${problems.length}:`); problems.slice(0, 30).forEach((p) => say(`   ${p}`)); }

  // 2. the SEC industry names and their companies
  const byName = new Map();
  for (const c of withSic) {
    const n = cache[c.ticker].name || `SIC ${cache[c.ticker].sic}`;
    if (!byName.has(n)) byName.set(n, { sic: cache[c.ticker].sic, companies: [] });
    byName.get(n).companies.push(c);
  }
  say(`${byName.size} different SEC industry names`);
  const names = [...byName.keys()];
  const vectors = new Map();
  for (const n of names) vectors.set(n, await embedText(n));

  // 3. each industry -> closest SEC industry names -> companies
  const industries = process.argv.slice(2).filter((a) => !a.startsWith('-'));
  for (const industry of industries.length ? industries : DEFAULT_INDUSTRIES) {
    const v = await embedText(industry);
    const ranked = names.map((n) => ({ n, score: cosine(v, vectors.get(n)), word: holdsWord(n, industry) }))
      .sort((a, b) => b.score - a.score).slice(0, SHOW_NAMES);
    say(`\n=== ${industry.toUpperCase()}`);
    say('  meaning  word  SEC industry (code) -> companies');
    for (const r of ranked) {
      const g = byName.get(r.n);
      const list = g.companies.map((c) => c.ticker).join(', ');
      say(`  ${r.score.toFixed(2)}     ${r.word ? 'yes' : ' - '}   ${r.n} (${g.sic}) -> ${g.companies.length}: ${list.slice(0, 160)}`);
    }
  }

  // 4. the beauty companies we know, to check them by eye
  say('\n=== CHECK: known companies');
  for (const t of ['EL', 'ULTA', 'PG', 'KVUE', 'CL', 'KMB', 'CHD', 'NVDA', 'AMD', 'INTC', 'DAL', 'UAL', 'LUV', 'PFE', 'MRK', 'JNJ', 'BAC', 'C', 'JPM']) {
    const c = cache[t];
    say(`  ${t.padEnd(5)} ${c ? `${c.name} (${c.sic})` : '(not in companies or no code)'}`);
  }

  const file = path.join(LOG_DIR, `secSicPreview_${new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-')}.txt`);
  fs.writeFileSync(file, lines.join('\n'));
  console.log(`\nReport saved: ${file}`);
})().catch((e) => { console.error('FAILED:', e.message); process.exit(1); });
