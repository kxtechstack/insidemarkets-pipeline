/**
 * scripts/fixSecYearEnds.js
 *
 * Fixes the fiscal year of 10-K filings whose year ends in the FIRST WEEK of
 * January (52/53-week years: J&J "jnj-20230101" is J&J's fiscal 2022, not
 * 2023). Our loader saved them under the next year, so some companies have
 * two filings in one year and the numbers of that year come from the wrong
 * column (J&J "2023" revenue 94,943 = its 2022 revenue; the real 2023 is
 * 85,159 and was missing).
 *
 * What it does for each company hit (a filing ending 1-7 January, or two
 * filings in one year):
 *   1. reads the company's numbers from SEC itself (data.sec.gov company
 *      facts) to find each filing's real year end and its own numbers
 *   2. the right fiscal year = the year it ends in, or the year before for an
 *      end in the first week of January
 *   3. CHECK (default): shows every change it would make. Writes nothing.
 *      --apply: moves the filings, their text pieces (chunks_meta, and
 *      filing_sections when it has a fiscal_year) and the year stored with
 *      each text piece in Qdrant; then fixes the 3 numbers of the years
 *      touched (Revenue, NetIncome, TotalAssets).
 *
 * Safety:
 *   - Numbers: the SEC field used for each number is learnt per company from
 *     the years that are ALREADY right (the field whose value equals ours).
 *     A number with no such field is never written (shown as "unsure").
 *   - Years not touched by a move are never written.
 *   - A company that would still have two filings in one year is skipped.
 *   - Safe to run again: after --apply, a new check shows nothing to change.
 *
 * Run (laptop, fresh terminal):
 *   node scripts/fixSecYearEnds.js            check only
 *   node scripts/fixSecYearEnds.js --apply    make the changes
 *   add --all to check every company (slow: one SEC read per company)
 * Needs in .env: SEC_USER_AGENT=<your name> <your work email>
 *   (SEC asks every caller to say who they are)
 * Report saved to: scripts/logs/fixSecYearEnds_<date>.txt
 */
require('dotenv').config();
const fs = require('fs');
const path = require('path');
const { createClient } = require('@supabase/supabase-js');
const { QdrantClient } = require('@qdrant/js-client-rest');
const sec = require('../modules/dynamicRag/secSources');

const APPLY = process.argv.includes('--apply');
const ALL = process.argv.includes('--all');
const COLLECTION = process.env.SEC10K_QDRANT_COLLECTION || 'sec10k_chunks';
const SEC_WAIT_MS = 200;          // SEC allows 10 reads a second; we do 5
const PAGE = 1000;
const QDRANT_BATCH = 500;
// the SEC (XBRL) fields that can hold our 3 numbers; the one used for a
// company is the one that already matches our right years
const FIELDS = {
  Revenue: ['Revenues', 'RevenueFromContractWithCustomerExcludingAssessedTax', 'SalesRevenueNet', 'RevenueFromContractWithCustomerIncludingAssessedTax', 'SalesRevenueGoodsNet'],
  NetIncome: ['NetIncomeLoss', 'ProfitLoss', 'NetIncomeLossAvailableToCommonStockholdersBasic'],
  TotalAssets: ['Assets'],
};
const METRICS = Object.keys(FIELDS);
// source_item: a new row copies it from the same number of a right year
const FACT_COLUMNS_FILLED = new Set(['id', 'created_at', 'updated_at', 'company_id', 'ticker', 'fiscal_year', 'metric_name', 'metric_value', 'unit', 'filing_id', 'source_item']);

const lines = [];
const out = (t = '') => { lines.push(t); console.log(t); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const same = (a, b) => Math.abs(Number(a) - Number(b)) < 1;
const money = (v) => (v === null || v === undefined ? '-' : `${Math.round(Number(v) / 1e6).toLocaleString('en-US')} million`);
const days = (a, b) => (new Date(b) - new Date(a)) / 86400000;

function rightYear(end) {
  const e = sec.earlyJanuaryEnd(end);
  return e ? e.year : Number(String(end).slice(0, 4));
}
function accessionOf(f) {
  const a = String(f.accession_number || '').replace(/-/g, '');
  if (/^\d{18}$/.test(a)) return `${a.slice(0, 10)}-${a.slice(10, 12)}-${a.slice(12)}`;
  const m = String(f.source_url || '').match(/\/data\/\d+\/(\d{18})\//);
  return m ? `${m[1].slice(0, 10)}-${m[1].slice(10, 12)}-${m[1].slice(12)}` : null;
}

async function readAll(db, table, columns, apply = (q) => q) {
  const rows = [];
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await apply(db.from(table).select(columns)).range(from, from + PAGE - 1);
    if (error) throw new Error(`${table} read failed: ${error.message}`);
    rows.push(...(data || []));
    if (!data || data.length < PAGE) return rows;
  }
}

async function secFacts(cik) {
  const url = `https://data.sec.gov/api/xbrl/companyfacts/CIK${String(cik).padStart(10, '0')}.json`;
  for (let tryNo = 1; tryNo <= 2; tryNo += 1) {
    await sleep(SEC_WAIT_MS);
    try {
      const res = await fetch(url, { headers: { 'User-Agent': process.env.SEC_USER_AGENT, Accept: 'application/json' } });
      if (res.ok) return (await res.json()).facts || {};
      if (tryNo === 2) throw new Error(`SEC answered ${res.status}`);
    } catch (err) {
      if (tryNo === 2) throw err;
    }
    await sleep(2000);
  }
  return {};
}
// the entries of one SEC field filed with one filing
function entries(facts, field, accn) {
  const units = ((facts['us-gaap'] || {})[field] || {}).units || {};
  return (units.USD || []).filter((x) => x.accn === accn);
}
// the filing's own year end: the latest end among its yearly numbers
function secYearEnd(facts, accn) {
  let end = null;
  for (const field of Object.values(FIELDS).flat()) {
    for (const x of entries(facts, field, accn)) {
      const yearly = x.start ? days(x.start, x.end) >= 350 && days(x.start, x.end) <= 380 : true;
      if (yearly && String(x.form || '').startsWith('10-K') && (!end || x.end > end)) end = x.end;
    }
  }
  return end;
}
// one number of one filing for its own year end
function valueOf(facts, field, accn, end, metric) {
  const hit = entries(facts, field, accn).find((x) => x.end === end
    && (metric === 'TotalAssets' ? !x.start : x.start && days(x.start, x.end) >= 350 && days(x.start, x.end) <= 380));
  return hit ? Number(hit.val) : null;
}

async function main() {
  if (!process.env.SEC_USER_AGENT) {
    console.log('Add SEC_USER_AGENT=<your name> <your work email> to .env first (SEC asks every caller to say who they are).');
    process.exit(1);
  }
  const db = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY);
  const qdrant = new QdrantClient({ url: process.env.QDRANT_URL, apiKey: process.env.QDRANT_API_KEY, checkCompatibility: false, timeout: 60000 });
  out(`FIX SEC YEAR ENDS — ${new Date().toISOString().slice(0, 16)} — ${APPLY ? 'APPLY (writes)' : 'CHECK ONLY (writes nothing)'}`);

  const companies = await sec.loadCompanies();
  const filings = await readAll(db, 'filings', 'id, company_id, fiscal_year, accession_number, source_url, filing_date');
  const byCompany = new Map();
  for (const f of filings) {
    if (!byCompany.has(f.company_id)) byCompany.set(f.company_id, []);
    byCompany.get(f.company_id).push(f);
  }
  const hit = companies.filter((c) => {
    const fs_ = byCompany.get(c.id) || [];
    if (ALL) return fs_.length > 0;
    const years = fs_.map((f) => f.fiscal_year);
    return fs_.some((f) => sec.earlyJanuaryEnd(sec.periodEndOf(f.source_url))) || new Set(years).size < years.length;
  });
  out(`${hit.length} companies to check${ALL ? ' (all)' : ' (a year ending 1-7 January, or two filings in one year)'}: ${hit.map((c) => c.ticker).join(', ')}`);

  // the text-piece tables and the Qdrant payload
  const { data: factSample } = await db.from('financial_facts').select('*').limit(1);
  const unknownFactCols = Object.keys((factSample || [])[0] || {}).filter((k) => !FACT_COLUMNS_FILLED.has(k));
  if (unknownFactCols.length) out(`NOTE: financial_facts has columns this script does not fill (${unknownFactCols.join(', ')}): numbers are SHOWN but never written. Send this report to Claude.`);
  const { data: sectionSample, error: sectionError } = await db.from('filing_sections').select('*').limit(1);
  const sectionsHaveYear = !sectionError && sectionSample && sectionSample[0] && 'fiscal_year' in sectionSample[0] && 'filing_id' in sectionSample[0];

  const totals = { filings: 0, pieces: 0, points: 0, numbers: 0, skipped: 0 };
  for (const c of hit) {
    out('');
    out(`=== ${c.ticker} ${sec.displayName(c)} (CIK ${c.cik})`);
    let facts;
    try {
      facts = await secFacts(c.cik);
    } catch (err) {
      out(`   SKIPPED: SEC could not be read (${err.message})`);
      totals.skipped += 1;
      continue;
    }
    const fs_ = (byCompany.get(c.id) || []).map((f) => {
      const accn = accessionOf(f);
      const end = (accn && secYearEnd(facts, accn)) || sec.periodEndOf(f.source_url);
      return { ...f, accn, end, right: end ? rightYear(end) : null };
    }).sort((a, b) => String(a.end).localeCompare(String(b.end)));
    for (const f of fs_) {
      out(`   filing ${f.id}: ${String(f.source_url).split('/').pop()} ends ${f.end || '?'} -> year ${f.right ?? '?'} (ours ${f.fiscal_year})${f.right !== null && f.right !== f.fiscal_year ? '  << MOVE' : ''}`);
    }
    if (fs_.some((f) => f.right === null)) { out('   SKIPPED: a filing has no known year end'); totals.skipped += 1; continue; }
    const rightYears = fs_.map((f) => f.right);
    if (new Set(rightYears).size < rightYears.length) { out('   SKIPPED: two filings would still be in one year (send this to Claude)'); totals.skipped += 1; continue; }

    const moves = fs_.filter((f) => f.right !== f.fiscal_year);
    const oldYears = fs_.map((f) => f.fiscal_year);
    const dupYears = oldYears.filter((y, i) => oldYears.indexOf(y) !== i);
    const touched = new Set([...moves.flatMap((f) => [f.fiscal_year, f.right]), ...dupYears]);
    if (!touched.size) { out('   nothing to change'); continue; }
    out(`   years touched: ${[...touched].sort().join(', ')}`);

    // the numbers we hold and the SEC field that matches our right years
    const { data: ours, error: factsError } = await db.from('financial_facts').select('*').eq('ticker', c.ticker);
    if (factsError) throw new Error(`financial_facts read failed: ${factsError.message}`);
    const fieldFor = {};
    for (const m of METRICS) {
      const score = FIELDS[m].map((field) => fs_.filter((f) => !touched.has(f.fiscal_year)).filter((f) => {
        const row = ours.find((r) => r.metric_name === m && r.fiscal_year === f.fiscal_year);
        const v = valueOf(facts, field, f.accn, f.end, m);
        return row && v !== null && same(row.metric_value, v);
      }).length);
      const best = Math.max(...score);
      fieldFor[m] = best > 0 ? FIELDS[m][score.indexOf(best)] : null;
      out(`   ${m}: SEC field ${fieldFor[m] || 'UNSURE (no right year matches, never written)'}${best ? ` (matches ${best} right year${best > 1 ? 's' : ''})` : ''}`);
    }
    // the numbers of the touched years, worked out on a copy first:
    // 1. a filing that moves takes its own rows with it (rows of that filing
    //    in its old year), as stored (source_item kept); checked in step 2.
    //    4 Dec check: Trimble's 2024 revenue (3,683, no SEC field matches)
    //    was removed with year 2025 and never written back.
    // 2. each touched year then gets its filing's SEC number: a wrong or
    //    missing one is set (a new row copies source_item from the same
    //    number of a right year); a second copy goes; a year with no filing
    //    after the fix loses its rows. No matching SEC field = kept as it is.
    const sim = ours.map((r) => ({ ...r }));
    const plan = [];
    const taken = (y, m, self) => sim.some((r) => r !== self && r.metric_name === m && r.fiscal_year === y);
    for (const f of [...moves].sort((a, b) => a.right - b.right)) {
      for (const r of sim.filter((x) => x.filing_id === f.id && x.fiscal_year === f.fiscal_year)) {
        if (taken(f.right, r.metric_name, r)) continue;
        plan.push({ act: 'move', r, from: r.fiscal_year, y: f.right, m: r.metric_name });
        r.fiscal_year = f.right;
      }
    }
    const drop = (r, y, m, why) => { plan.push({ act: 'delete', r, y, m, why }); sim.splice(sim.indexOf(r), 1); };
    for (const y of [...touched].sort()) {
      const f = fs_.find((x) => x.right === y);
      for (const m of METRICS) {
        const rows = sim.filter((r) => r.metric_name === m && r.fiscal_year === y);
        if (!f) { rows.forEach((r) => drop(r, y, m, 'no filing for this year after the fix')); continue; }
        rows.sort((a, b) => Number(b.filing_id === f.id) - Number(a.filing_id === f.id));
        const [keep, ...extra] = rows;
        extra.forEach((r) => drop(r, y, m, 'a second copy'));
        const want = fieldFor[m] ? valueOf(facts, fieldFor[m], f.accn, f.end, m) : null;
        if (want === null) { out(`   ${y} ${m}: UNSURE (no SEC field), kept as it is: ${keep ? `${money(keep.metric_value)} (filing ${keep.filing_id})` : 'none'}`); continue; }
        if (!keep) {
          const like = ours.find((r) => r.metric_name === m && !touched.has(r.fiscal_year));
          plan.push({ act: 'insert', y, m, want, f, source_item: like && 'source_item' in like ? like.source_item : undefined });
        } else if (!same(keep.metric_value, want) || keep.filing_id !== f.id) {
          plan.push({ act: 'update', r: keep, y, m, want, f });
        }
      }
    }
    for (const p of plan) {
      if (p.act === 'move') out(`   ${p.from} ${p.m}: ${money(p.r.metric_value)} (filing ${p.r.filing_id}) moves to ${p.y} with its filing`);
      if (p.act === 'update') out(`   ${p.y} ${p.m}: ${money(p.r.metric_value)} (filing ${p.r.filing_id}) -> ${money(p.want)} (filing ${p.f.id})`);
      if (p.act === 'insert') out(`   ${p.y} ${p.m}: none -> ${money(p.want)} (filing ${p.f.id})  NEW${p.source_item !== undefined ? ` (source_item ${JSON.stringify(p.source_item)})` : ''}`);
      if (p.act === 'delete') out(`   ${p.y} ${p.m}: ${money(p.r.metric_value)} (filing ${p.r.filing_id}) removed (${p.why})`);
    }

    // text pieces of the filings that move
    const pieces = {};
    for (const f of moves) {
      const { count } = await db.from('chunks_meta').select('id', { count: 'exact', head: true }).eq('filing_id', f.id);
      pieces[f.id] = count || 0;
      out(`   filing ${f.id}: ${pieces[f.id]} text pieces move ${f.fiscal_year} -> ${f.right}`);
    }
    if (!APPLY) continue;

    // ── writes ──
    for (const f of moves) {
      let r = await db.from('filings').update({ fiscal_year: f.right }).eq('id', f.id);
      if (r.error) throw new Error(`filings ${f.id}: ${r.error.message}`);
      r = await db.from('chunks_meta').update({ fiscal_year: f.right }).eq('filing_id', f.id);
      if (r.error) throw new Error(`chunks_meta ${f.id}: ${r.error.message}`);
      if (sectionsHaveYear) {
        r = await db.from('filing_sections').update({ fiscal_year: f.right }).eq('filing_id', f.id);
        if (r.error) throw new Error(`filing_sections ${f.id}: ${r.error.message}`);
      }
      const ids = (await readAll(db, 'chunks_meta', 'qdrant_point_id', (q) => q.eq('filing_id', f.id))).map((x) => x.qdrant_point_id)
        .filter(Boolean).map((x) => (/^\d+$/.test(String(x)) ? Number(x) : String(x)));
      for (let i = 0; i < ids.length; i += QDRANT_BATCH) {
        await qdrant.setPayload(COLLECTION, { payload: { fiscal_year: f.right }, points: ids.slice(i, i + QDRANT_BATCH), wait: true });
      }
      totals.filings += 1;
      totals.pieces += pieces[f.id];
      totals.points += ids.length;
      out(`   DONE filing ${f.id}: year ${f.right}, ${pieces[f.id]} text pieces, ${ids.length} Qdrant points`);
    }
    if (unknownFactCols.length) { out('   numbers NOT written (see NOTE at the top)'); continue; }
    for (const p of plan) {
      let r;
      if (p.act === 'move') r = await db.from('financial_facts').update({ fiscal_year: p.y }).eq('id', p.r.id);
      if (p.act === 'update') r = await db.from('financial_facts').update({ metric_value: p.want, filing_id: p.f.id }).eq('id', p.r.id);
      if (p.act === 'delete') r = await db.from('financial_facts').delete().eq('id', p.r.id);
      if (p.act === 'insert') {
        const row = { ticker: c.ticker, fiscal_year: p.y, metric_name: p.m, metric_value: p.want, unit: 'USD', filing_id: p.f.id };
        if (factSample && factSample[0] && 'company_id' in factSample[0]) row.company_id = c.id;
        if (p.source_item !== undefined) row.source_item = p.source_item;
        r = await db.from('financial_facts').insert(row);
      }
      if (r && r.error) throw new Error(`financial_facts ${p.act} ${p.y} ${p.m}: ${r.error.message}`);
      totals.numbers += 1;
    }
    if (plan.length) out(`   DONE ${plan.length} number changes`);
  }

  out('');
  out(APPLY
    ? `APPLIED: ${totals.filings} filings moved, ${totals.pieces} text pieces, ${totals.points} Qdrant points, ${totals.numbers} number changes; ${totals.skipped} companies skipped. Run again without --apply: it should show nothing to change. Restart the server.`
    : `CHECK ONLY: nothing was written. ${totals.skipped} companies skipped. Send this report to Claude before running with --apply.`);
  const dir = path.join(__dirname, 'logs');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `fixSecYearEnds_${new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-')}.txt`);
  fs.writeFileSync(file, lines.join('\n'));
  console.log(`\nReport saved: ${file}`);
}

main().catch((err) => { console.error(`FAILED: ${err.message}`); process.exit(1); });
