/**
 * scripts/checkSecWords.js
 *
 * READ-ONLY evidence for the filing text search (29 Nov, after
 * secSearchCheck.txt): without the company name the right pieces come up,
 * but scores fall to 0.34-0.47 and "headquartered" / "employees" find
 * nothing useful. Tried here:
 *   1. a WORD search inside ONE filing (chunks_meta, ticker + year): does
 *      it find the pieces holding the question's own words, and how fast?
 *   2. the meaning of each of those pieces for the question with the name
 *      taken out, and with the name replaced by "the company"
 *   3. numbers per word of each piece (0.30 or more = a money table)
 * Nothing is written. Nothing in the chat is touched.
 *
 * Run: node scripts/checkSecWords.js
 * Report: scripts/logs/secWordsCheck.txt
 */

require('dotenv').config();
const fs = require('fs');
const path = require('path');
const { createClient } = require('@supabase/supabase-js');
const { QdrantClient } = require('@qdrant/js-client-rest');
const { embedText } = require('../modules/customSources/embedText');

const db = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY);
const qdrant = new QdrantClient({ url: process.env.QDRANT_URL, apiKey: process.env.QDRANT_API_KEY, checkCompatibility: false, timeout: 20000 });
const COLLECTION = process.env.SEC10K_QDRANT_COLLECTION || 'sec10k_chunks';

const lines = [];
const say = (t = '') => { lines.push(t); console.log(t); };
const cosine = (a, b) => a.reduce((t, x, i) => t + x * b[i], 0);
const ratioOf = (text) => {
  const words = (String(text).match(/\p{L}{3,}/gu) || []).length;
  const numbers = (String(text).match(/\d[\d,.]*/g) || []).length;
  return words ? numbers / words : 99;
};

// test questions: the name out, the name as "the company", and the words to look for
const ASKS = [
  { noName: 'where is headquartered', company: 'where is the company headquartered', words: ['headquarter'] },
  { noName: 'how many employees does have', company: 'how many employees does the company have', words: ['employees'] },
  { noName: 'what is doing about tariffs', company: 'what is the company doing about tariffs', words: ['tariff'] },
  { noName: 'who are competitors', company: 'who are the company competitors', words: ['competitor'] },
  { noName: 'how did travel retail and china affect sales', company: 'how did travel retail and china affect the company sales', words: ['travel retail', 'china'] },
  { noName: 'what are main risks for', company: 'what are the main risks for the company', words: ['risk'] },
];

(async () => {
  say(`SEC word search evidence (read only) — ${new Date().toISOString()}`);
  const TICKER = 'EL';
  const YEAR = 2025;
  // size of one filing
  const t0 = Date.now();
  const { count, error: cErr } = await db.from('chunks_meta').select('qdrant_point_id', { count: 'exact', head: true }).eq('ticker', TICKER).eq('fiscal_year', YEAR);
  say(`\nEL fiscal 2025: ${cErr ? `count failed: ${cErr.message}` : `${count} pieces`} (${Date.now() - t0} ms)`);

  for (const a of ASKS) {
    say(`\n== "${a.noName}"  words: ${a.words.join(', ')} ==`);
    const started = Date.now();
    const orText = a.words.map((w) => `chunk_text.ilike.%${w}%`).join(',');
    const { data, error } = await db.from('chunks_meta')
      .select('qdrant_point_id, item_code, chunk_text')
      .eq('ticker', TICKER).eq('fiscal_year', YEAR)
      .or(orText)
      .limit(200);
    const ms = Date.now() - started;
    if (error) { say(`  word search FAILED (${ms} ms): ${error.message}`); continue; }
    say(`  word search: ${data.length} pieces hold a word (${ms} ms)`);
    if (!data.length) continue;

    // meaning of each piece (its own vector from Qdrant)
    const ids = data.map((r) => r.qdrant_point_id);
    let points = [];
    try { points = await qdrant.retrieve(COLLECTION, { ids, with_vector: true, with_payload: false }); } catch (e) { say(`  vectors FAILED: ${e.message}`); }
    const vecOf = new Map(points.map((p) => [String(p.id), p.vector]));
    const vNo = await embedText(a.noName);
    const vCo = await embedText(a.company);
    const rows = data.map((r) => {
      const held = a.words.filter((w) => r.chunk_text.toLowerCase().includes(w)).length;
      const v = vecOf.get(String(r.qdrant_point_id));
      return { ...r, held, sNo: v ? cosine(vNo, v) : null, sCo: v ? cosine(vCo, v) : null, ratio: ratioOf(r.chunk_text) };
    }).sort((x, y) => y.held - x.held || (y.sCo || 0) - (x.sCo || 0));
    say('  held  noName  theCo  ratio  section   text (around the word)');
    for (const r of rows.slice(0, 8)) {
      const low = r.chunk_text.toLowerCase();
      const at = Math.max(0, low.indexOf(a.words[0]) - 60);
      const around = r.chunk_text.slice(at, at + 150).replace(/\s+/g, ' ');
      say(`   ${r.held}    ${r.sNo == null ? ' -  ' : r.sNo.toFixed(2)}    ${r.sCo == null ? ' -  ' : r.sCo.toFixed(2)}   ${r.ratio.toFixed(2)}   ${String(r.item_code).padEnd(8)}  …${around}…`);
    }
  }

  // the same questions searched by meaning, name as "the company" (whole filing, top 6)
  say('\n== Meaning search, the name as "the company" (whole filing, top 6) ==');
  for (const a of ASKS) {
    const v = await embedText(a.company);
    const hits = await qdrant.search(COLLECTION, { vector: v, limit: 6, with_payload: true, filter: { must: [{ key: 'ticker', match: { value: TICKER } }, { key: 'fiscal_year', match: { value: YEAR } }] } });
    const { data } = await db.from('chunks_meta').select('qdrant_point_id, chunk_text').in('qdrant_point_id', hits.map((h) => String(h.id)));
    const text = new Map((data || []).map((r) => [String(r.qdrant_point_id), r.chunk_text]));
    say(`\n  "${a.company}"`);
    for (const h of hits) {
      const t = text.get(String(h.id)) || '';
      say(`   ${h.score.toFixed(2)}  ${String(h.payload.item_code).padEnd(8)} ${ratioOf(t).toFixed(2)}  ${t.replace(/\s+/g, ' ').slice(0, 120)}`);
    }
  }

  const out = path.join(__dirname, 'logs', 'secWordsCheck.txt');
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, lines.join('\n'));
  console.log(`\nReport: ${out}`);
  process.exit(0);
})().catch((e) => { console.error('Check stopped:', e.message); process.exit(1); });
