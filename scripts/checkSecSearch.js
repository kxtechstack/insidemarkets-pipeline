/**
 * scripts/checkSecSearch.js
 *
 * READ-ONLY evidence for 3 open rules of the SEC part (29 Nov report):
 *   A. Filing text: does the company NAME in the question pull in pieces
 *      that only repeat the name (intro, money tables)? Each question is
 *      searched as typed and without the name; risks also inside Item 1A.
 *   B. Money tables: word / number counts of every piece, to set the
 *      "mostly numbers" rule from real pieces.
 *   C. Industries: the closest SEC industry names AND sectors in meaning,
 *      for the word alone and with "companies" / "industry" after it
 *      ("oil and gas" missed Exxon, "beauty" got Real Estate 0.26).
 * Nothing is written. Nothing in the chat is touched.
 *
 * Run: node scripts/checkSecSearch.js
 * Report: scripts/logs/secSearchCheck.txt
 */

require('dotenv').config();
const fs = require('fs');
const path = require('path');
const sec = require('../modules/dynamicRag/secSources');
const { embedText } = require('../modules/customSources/embedText');

const lines = [];
const say = (t = '') => { lines.push(t); console.log(t); };
const plain = (t) => String(t || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const cosine = (a, b) => a.reduce((t, x, i) => t + x * b[i], 0);

// the question without the company's name (experiment only)
function withoutName(question, names) {
  const drop = new Set(names.flatMap((n) => plain(n).split(' ')).filter((w) => w.length > 1));
  return plain(question).split(' ').filter((w) => !drop.has(w) && w !== 's').join(' ');
}
function counts(text) {
  const words = (String(text).match(/\p{L}{3,}/gu) || []).length;
  const numbers = (String(text).match(/\d[\d,.]*/g) || []).length;
  return { words, numbers, ratio: words ? numbers / words : 99 };
}

(async () => {
  say(`SEC search evidence (read only) — ${new Date().toISOString()}`);
  const el = (await sec.findCompanies(['Estée Lauder'])).found[0].company;
  const names = ['Estée Lauder', el.company_name, 'Estee Lauder Companies'];

  // ── A + B ─────────────────────────────────────────────────────────────
  say('\n== A/B. Filing text: as typed vs without the name (Estée Lauder, fiscal 2025) ==');
  say('   score  section   words/numbers/ratio  text');
  const asks = [
    { q: 'What are the main risks for Estée Lauder?', goal: 'risks' },
    { q: 'Where is Estée Lauder headquartered?', goal: 'company_profile' },
    { q: 'How did travel retail and China affect Estée Lauder sales?', goal: 'trends' },
    { q: 'What is Estée Lauder doing about tariffs?', goal: 'trends' },
    { q: 'How many employees does Estée Lauder have?', goal: 'company_profile' },
    { q: 'Who are Estée Lauder competitors?', goal: 'company_profile' },
  ];
  for (const a of asks) {
    const variants = [['as typed', a.q], ['no name', withoutName(a.q, names)]];
    for (const [label, text] of variants) {
      const v = await embedText(text);
      const t = await sec.searchFilingText({ vector: v, ticker: el.ticker, year: 2025, goal: a.goal, minMeaning: 0.3 });
      const sorted = [...t.pieces].sort((x, y) => y.score - x.score);
      say(`\n  Q (${label}): "${text}"   pieces ${t.pieces.length}, no text ${t.missingText}`);
      for (const p of sorted.slice(0, 8)) {
        const c = counts(p.text);
        say(`   ${p.score.toFixed(2)}   ${String(p.section).padEnd(8)}  ${String(c.words).padStart(4)}/${String(c.numbers).padStart(4)}/${c.ratio.toFixed(2)}    ${p.text.replace(/\s+/g, ' ').slice(0, 130)}`);
      }
    }
  }
  // risks inside Item 1A only (no name)
  {
    const text = withoutName(asks[0].q, names);
    const v = await embedText(text);
    const t = await sec.searchFilingText({ vector: v, ticker: el.ticker, year: 2025, goal: 'risks', minMeaning: 0.2 });
    const inRisk = t.pieces.filter((p) => p.section === 'Item 1A').sort((x, y) => y.score - x.score);
    say(`\n  Item 1A pieces only, "${text}": ${inRisk.length}`);
    for (const p of inRisk.slice(0, 8)) say(`   ${p.score.toFixed(2)}   ${p.text.replace(/\s+/g, ' ').slice(0, 150)}`);
  }

  // ── C ─────────────────────────────────────────────────────────────────
  say('\n== C. Industries: closest SEC industry names and sectors in meaning ==');
  const companies = await sec.loadCompanies();
  const sicNames = [...new Set(companies.map((c) => c.sic_description).filter(Boolean))];
  const sectors = [...new Set(companies.map((c) => c.sector).filter(Boolean))];
  const vec = new Map();
  for (const n of [...sicNames, ...sectors]) vec.set(n, await embedText(n));
  const howMany = (field, n) => companies.filter((c) => c[field] === n).length;
  for (const ind of ['airline', 'beauty', 'cosmetic', 'oil and gas', 'restaurant', 'retail', 'automobile', 'insurance', 'food', 'personal care', 'skincare']) {
    for (const form of [ind, `${ind} companies`, `${ind} industry`]) {
      const v = await embedText(form);
      const s = sicNames.map((n) => ({ n, s: cosine(v, vec.get(n)) })).sort((x, y) => y.s - x.s).slice(0, 6);
      const t = sectors.map((n) => ({ n, s: cosine(v, vec.get(n)) })).sort((x, y) => y.s - x.s).slice(0, 2);
      say(`\n  "${form}"`);
      say(`   industries: ${s.map((x) => `${x.n} (${howMany('sic_description', x.n)}) ${x.s.toFixed(2)}`).join(' | ')}`);
      say(`   sectors:    ${t.map((x) => `${x.n} ${x.s.toFixed(2)}`).join(' | ')}`);
    }
  }
  // where the big names really sit
  say('\n  Where some companies sit (sector / SEC industry):');
  for (const t of ['XOM', 'CVX', 'COP', 'EOG', 'SLB', 'ECL', 'CL', 'PG', 'EL', 'KVUE', 'ULTA', 'BA', 'DAL', 'UAL', 'LUV', 'SBUX']) {
    const c = companies.find((x) => x.ticker === t);
    if (c) say(`   ${t.padEnd(5)} ${String(c.sector).padEnd(24)} ${c.sic} ${c.sic_description}`);
  }

  const out = path.join(__dirname, 'logs', 'secSearchCheck.txt');
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, lines.join('\n'));
  console.log(`\nReport: ${out}`);
  process.exit(0);
})().catch((e) => { console.error('Check stopped:', e.message); process.exit(1); });
