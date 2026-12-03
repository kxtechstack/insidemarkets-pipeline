/**
 * scripts/checkSecIndustry.js
 *
 * READ-ONLY check (changes nothing): can we find "airline companies",
 * "cosmetic companies" ... in the SEC data from each company's OWN business
 * description (10-K Item 1), with no company list typed by hand?
 *
 * For each industry it shows, per company:
 *   search  = best meaning score of any Item 1 piece (Qdrant sec10k_chunks)
 *   opening = meaning score of the company's OPENING business text
 *             (the first 3 pieces of Item 1 of its latest filing: where a
 *             10-K says what the company is)
 *   names   = does the opening text (or the company name) use the industry word
 *
 * Run:
 *   node scripts/checkSecIndustry.js
 *       the default industries
 *   node scripts/checkSecIndustry.js "airline" "cosmetic" "semiconductor"
 *       your own industries
 * Report: scripts/logs/secIndustry_<date>.txt
 */

require('dotenv').config();
const fs = require('fs');
const path = require('path');
const { createClient } = require('@supabase/supabase-js');
const { QdrantClient } = require('@qdrant/js-client-rest');
const { embedText } = require('../modules/customSources/embedText');

const COLLECTION = process.env.SEC10K_QDRANT_COLLECTION || 'sec10k_chunks';
const SEARCH_LIMIT = 400;   // Item 1 pieces read per industry
const SHOW = 25;            // companies shown per industry (best first)
const OPENING_PIECES = 3;   // the first pieces of Item 1 = what the company says it is

const DEFAULT_INDUSTRIES = ['airline', 'cosmetic', 'beauty', 'semiconductor', 'bank', 'pharmaceutical', 'oil and gas', 'restaurant'];

const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY);
const qdrant = new QdrantClient({ url: process.env.QDRANT_URL, apiKey: process.env.QDRANT_API_KEY, checkCompatibility: false, timeout: 30000 });

const lines = [];
const say = (t = '') => { console.log(t); lines.push(t); };
const cosine = (a, b) => a.reduce((s, x, i) => s + x * b[i], 0);   // vectors are normalized
const plain = (t) => String(t || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
// the industry word as a whole word, with or without an ending ("airline" -> "airlines"),
// written together or apart ("air lines" = "airlines")
function namesWord(text, industry) {
  const t = ` ${plain(text)} `;
  const squeezed = plain(text).replace(/ /g, '');
  const w = plain(industry);
  if (new RegExp(` ${w.replace(/ /g, ' ')}[a-z]{0,3} `).test(t)) return true;
  const root = w.replace(/ /g, '');
  return root.length >= 5 && squeezed.includes(root);
}

async function companiesByTicker() {
  const { data, error } = await supabase.from('companies').select('ticker, company_name, sector');
  if (error) throw new Error(`companies: ${error.message}`);
  return new Map((data || []).map((c) => [c.ticker, c]));
}

// the first OPENING_PIECES pieces of Item 1 of the company's latest filing
async function openingOf(ticker) {
  const { data: latest, error: e1 } = await supabase.from('chunks_meta').select('fiscal_year')
    .eq('ticker', ticker).eq('item_code', 'Item 1').order('fiscal_year', { ascending: false }).limit(1);
  if (e1) throw new Error(`chunks_meta ${ticker}: ${e1.message}`);
  if (!latest || !latest.length) return null;
  const year = latest[0].fiscal_year;
  const { data, error } = await supabase.from('chunks_meta').select('chunk_text, chunk_index')
    .eq('ticker', ticker).eq('item_code', 'Item 1').eq('fiscal_year', year)
    .order('chunk_index', { ascending: true }).limit(OPENING_PIECES);
  if (error) throw new Error(`chunks_meta ${ticker}: ${error.message}`);
  return { year, text: (data || []).map((r) => r.chunk_text).join(' ') };
}

async function checkIndustry(industry, names) {
  const vector = await embedText(`${industry} company`);
  const hits = await qdrant.search(COLLECTION, {
    vector, limit: SEARCH_LIMIT, with_payload: true,
    filter: { must: [{ key: 'item_code', match: { value: 'Item 1' } }] },
  });
  // best piece per company
  const best = new Map();
  for (const h of hits) {
    const t = h.payload && h.payload.ticker;
    if (t && (!best.has(t) || h.score > best.get(t))) best.set(t, h.score);
  }
  const top = [...best.entries()].sort((a, b) => b[1] - a[1]).slice(0, SHOW);
  const rows = [];
  for (const [ticker, score] of top) {
    const c = names.get(ticker) || {};
    const opening = await openingOf(ticker);
    const openingScore = opening && opening.text ? cosine(vector, await embedText(opening.text.slice(0, 2000))) : null;
    rows.push({
      ticker, name: c.company_name || '?', sector: c.sector || '?', score, openingScore,
      year: opening ? opening.year : null,
      names: namesWord(`${c.company_name || ''} ${opening ? opening.text : ''}`, industry),
      start: opening ? plain(opening.text).slice(0, 110) : '(no Item 1 text)',
    });
  }
  rows.sort((a, b) => (b.openingScore || 0) - (a.openingScore || 0));
  say(`\n=== ${industry.toUpperCase()}  (${hits.length} Item 1 pieces read, ${best.size} companies; sorted by OPENING meaning)`);
  say('  opening search  names  ticker  company (sector)');
  for (const r of rows) {
    say(`  ${r.openingScore == null ? '  -  ' : r.openingScore.toFixed(2)}    ${r.score.toFixed(2)}   ${r.names ? 'yes' : ' - '}    ${r.ticker.padEnd(6)}  ${r.name} (${r.sector}) FY${r.year || '?'}`);
    say(`        "${r.start}..."`);
  }
}

(async () => {
  const industries = process.argv.slice(2).filter((a) => !a.startsWith('-'));
  const list = industries.length ? industries : DEFAULT_INDUSTRIES;
  say(`SEC INDUSTRY CHECK (read only) — ${new Date().toISOString()}`);
  const names = await companiesByTicker();
  for (const industry of list) {
    try { await checkIndustry(industry, names); } catch (e) { say(`\n=== ${industry}: ERROR ${e.message}`); }
  }
  const dir = path.join(__dirname, 'logs');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `secIndustry_${new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-')}.txt`);
  fs.writeFileSync(file, lines.join('\n'));
  console.log(`\nReport saved: ${file}`);
})().catch((e) => { console.error('FAILED:', e.message); process.exit(1); });
