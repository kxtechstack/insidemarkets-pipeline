/**
 * scripts/checkSustainabilityChat.js
 *
 * READ-ONLY check (3 Dec): does the DI chat really reach the Sustainability
 * Intelligence signals (sustainability_signals, tab added 2 Dec)?
 *   1. the table: rows per client, its columns
 *   2. the search store: Sustainability pieces (module_id), and that each
 *      piece's signal exists (and each signal has a piece) on a sample
 *   3. the chat's own search code (no AI) for the client with the most
 *      Sustainability signals: which tabs the found news come from
 * Nothing is written. No AI call.
 *
 * Run: node scripts/checkSustainabilityChat.js
 * Report: scripts/logs/sustainabilityChatCheck.txt
 */

require('dotenv').config();
const fs = require('fs');
const path = require('path');
const { createClient } = require('@supabase/supabase-js');
const { QdrantClient } = require('@qdrant/js-client-rest');
const { MODULE_IDS, SEARCH_COLLECTION } = require('../modules/dynamicRag/chatConfig');

const db = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY);
const qdrant = new QdrantClient({ url: process.env.QDRANT_URL, apiKey: process.env.QDRANT_API_KEY, checkCompatibility: false, timeout: 30000 });
const SUS = MODULE_IDS.sustainability;

const lines = [];
const say = (t = '') => { lines.push(t); console.log(t); };

(async () => {
  say(`Sustainability in the DI chat — read-only check — ${new Date().toISOString()}`);
  // the offline tests set a fake database address; it stays in that terminal
  if (/localhost:1\b/.test(String(process.env.SUPABASE_URL || ''))) {
    say('\n  STOP: this terminal still has the FAKE database address of the offline tests (SUPABASE_URL=http://localhost:1).');
    say('  Close this terminal, open a new one, and run the check again.');
    return finish(1);
  }

  // ── 1. The table ──────────────────────────────────────────────────────
  say('\n== 1. sustainability_signals ==');
  const { data: rows, error } = await db.from('sustainability_signals').select('id, client_id, article_id, signal_title, country, source_published_date, impact_level').limit(5000);
  if (error) {
    say(`  CANNOT READ THE TABLE: ${error.message}`);
    say(/fetch failed|ENOTFOUND|ECONNREFUSED|network/i.test(String(error.message))
      ? '  -> the database could not be reached (internet / address in .env), this says nothing about the table. Try again.'
      : '  -> the table is missing or cannot be read with this key: the chat cannot answer from the Sustainability tab on this database.');
    return finish(1);
  }
  say(`  rows: ${rows.length}${rows.length === 5000 ? ' (first 5000 read)' : ''}`);
  const byClient = new Map();
  for (const r of rows) byClient.set(r.client_id, (byClient.get(r.client_id) || 0) + 1);
  for (const [c, n] of [...byClient].sort((a, b) => b[1] - a[1])) say(`  client ${c}: ${n}`);
  const { data: one } = await db.from('sustainability_signals').select('*').limit(1);
  if (one && one[0]) say(`  columns: ${Object.keys(one[0]).join(', ')}`);
  const noArticle = rows.filter((r) => !r.article_id).length;
  const noTitle = rows.filter((r) => !r.signal_title).length;
  const noDate = rows.filter((r) => !r.source_published_date).length;
  say(`  without article_id: ${noArticle}, without title: ${noTitle}, without date: ${noDate}`);
  const dates = rows.map((r) => String(r.source_published_date || '').slice(0, 10)).filter(Boolean).sort();
  if (dates.length) say(`  dates: ${dates[0]} to ${dates[dates.length - 1]}`);
  if (!rows.length) { say('  -> no Sustainability signals yet: nothing for the chat to find.'); return finish(); }

  // ── 2. The search store ───────────────────────────────────────────────
  say(`\n== 2. Search pieces in Qdrant "${SEARCH_COLLECTION}" with the Sustainability module id ==`);
  const filter = { must: [{ key: 'module_id', match: { value: SUS } }] };
  const { count } = await qdrant.count(SEARCH_COLLECTION, { filter, exact: true });
  say(`  pieces: ${count}`);
  const scroll = await qdrant.scroll(SEARCH_COLLECTION, { filter, limit: 500, with_payload: ['article_id', 'client_id'], with_vector: false });
  const pieceArticles = new Set(scroll.points.map((p) => p.payload.article_id));
  const signalArticles = new Set(rows.map((r) => r.article_id));
  const orphanPieces = [...pieceArticles].filter((a) => !signalArticles.has(a));
  const sample = rows.slice(0, 500);
  const sampleIds = new Set(sample.map((r) => r.article_id));
  let withPiece = 0;
  for (const a of sampleIds) {
    const r = await qdrant.count(SEARCH_COLLECTION, { filter: { must: [{ key: 'article_id', match: { value: a } }, { key: 'module_id', match: { value: SUS } }] }, exact: true });
    if (r.count) withPiece += 1;
  }
  say(`  of ${pieceArticles.size} articles in the first 500 pieces: ${orphanPieces.length} have NO signal row${orphanPieces.length ? ' (the search finds them, but they cannot be shown)' : ''}`);
  say(`  of ${sampleIds.size} signals checked: ${withPiece} have search pieces, ${sampleIds.size - withPiece} have NONE (found only by the exact read / tagged reads, not by meaning)`);

  // ── 3. The chat's own search (no AI) ──────────────────────────────────
  const client = [...byClient].sort((a, b) => b[1] - a[1])[0][0];
  say(`\n== 3. The chat's search code on the real data (client ${client}, no AI) ==`);
  const runner = require('../modules/dynamicRag/runWorkflow');
  const titles = rows.filter((r) => r.client_id === client).slice(0, 3).map((r) => r.signal_title);
  const questions = [
    ...titles.map((t) => ({ q: t, why: 'the title of one of its own Sustainability signals' })),
    { q: 'sustainable packaging and plastic reduction', why: 'a topic' },
    { q: 'carbon emissions and climate targets', why: 'a topic' },
  ];
  const u = { client: { company_name: null, competitors: [] }, companies: [], primary_goal: 'trends', time: null };
  for (const { q, why } of questions) {
    const tasks = [{ task_id: 'T1', capability: 'retrieve_data', inputs: { query: q }, depends_on: [] }];
    const out = await runner.runWorkflow({ status: 'approved', batches: [['T1']] }, { tasks }, { ...u, question_text: q }, { client_id: client }, { aiBudget: 1 });
    const r = out.results.T1;
    const items = (r.output && r.output.items) || [];
    const per = {};
    for (const it of items) per[it.module] = (per[it.module] || 0) + 1;
    say(`\n  "${q.slice(0, 90)}" (${why})`);
    say(`   status ${r.status}${r.error ? ` (${r.error})` : ''}; found ${items.length}: ${Object.entries(per).map(([m, n]) => `${m} ${n}`).join(', ') || 'nothing'}`);
    for (const it of items.filter((x) => x.module === 'sustainability').slice(0, 3)) say(`   - [${it.score}] ${it.date} ${it.countries.join(', ') || '-'} | ${it.title.slice(0, 100)}`);
  }
  // exact read of the tab
  const tasks = [{ task_id: 'T1', capability: 'structured_search', inputs: { modules: ['sustainability'] }, depends_on: [] }];
  const out = await runner.runWorkflow({ status: 'approved', batches: [['T1']] }, { tasks }, { ...u, question_text: 'latest sustainability news' }, { client_id: client }, { aiBudget: 1 });
  const items = (out.results.T1.output && out.results.T1.output.items) || [];
  say(`\n  "latest sustainability news" (exact read of the tab): status ${out.results.T1.status}, ${items.length} news, newest ${items[0] ? items[0].date : '-'}`);
  for (const it of items.slice(0, 3)) say(`   - ${it.date} | ${it.title.slice(0, 100)}`);
  finish();
})().catch((e) => { say(`Check stopped: ${e.message}`); finish(1); });

function finish(code = 0) {
  const out = path.join(__dirname, 'logs', 'sustainabilityChatCheck.txt');
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, lines.join('\n'));
  console.log(`\nReport: ${out}`);
  process.exit(code);
}
