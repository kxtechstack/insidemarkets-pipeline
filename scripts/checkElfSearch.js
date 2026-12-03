/**
 * scripts/checkElfSearch.js
 *
 * READ-ONLY (3 Dec): Sustainability questions through the chat's REAL search
 * code, with the company / place Step 5 would give (Step 5 itself needs the
 * AI, so its result is written here by hand). For each question: where the
 * Sustainability news land among all news found (the AI reads the best 25),
 * the notes, why news were dropped, and the top 10.
 * First run (no company given): the e.l.f. signal scored 0.46 for its own
 * title, below 20 general beauty news (0.48-0.50), so it was not kept.
 * Nothing is written. No AI call.
 *
 * Run (in a NEW terminal): node scripts/checkElfSearch.js
 * Report: scripts/logs/elfSearchCheck.txt
 */

require('dotenv').config();
const fs = require('fs');
const path = require('path');

const lines = [];
const say = (t = '') => { lines.push(t); console.log(t); };
const CLIENT = 'b61b4d3b-caeb-457b-9971-636c83688ee4';

// question, the job's search words, and what Step 5 would give
const ASKS = [
  { q: 'e.l.f. Beauty sets supplier clean power target', query: 'e.l.f. Beauty supplier clean power target', companies: ['e.l.f. Beauty'], note: 'the same title, WITH the company (as the chat does)' },
  { q: 'What is e.l.f. Beauty doing on clean energy?', query: 'e.l.f. Beauty clean energy', companies: ['e.l.f. Beauty'] },
  { q: "What is L'Oréal doing on sustainability?", query: "L'Oréal sustainability", companies: ["L'Oréal"] },
  { q: 'What is Estée Lauder doing to cut emissions and waste?', query: 'Estée Lauder emissions waste', companies: ['Estée Lauder'] },
  { q: 'What are the new EU green claims rules for cosmetics?', query: 'EU green claims rules cosmetics', countries: ['European Union'] },
  { q: 'Which beauty brands are working on refill and recycled packaging?', query: 'beauty brands refill recycled packaging' },
  { q: 'supplier clean power targets', query: 'supplier clean power targets', note: 'a topic, no company' },
];

(async () => {
  if (/localhost:1\b/.test(String(process.env.SUPABASE_URL || ''))) { say('STOP: fake database address in this terminal. Open a new terminal.'); return finish(1); }
  const runner = require('../modules/dynamicRag/runWorkflow');
  say(`Sustainability questions through the real search (no AI) — ${new Date().toISOString()}  client ${CLIENT}`);
  for (const a of ASKS) {
    const u = { client: { company_name: null, competitors: [] }, companies: (a.companies || []).map((name) => ({ name, matched: null })), places: a.countries || [], primary_goal: 'trends', time: null, question_text: a.q };
    const inputs = { query: a.query, ...(a.companies ? { companies: a.companies } : {}), ...(a.countries ? { countries: a.countries } : {}) };
    const tasks = [{ task_id: 'T1', capability: 'retrieve_data', inputs, depends_on: [] }];
    const out = await runner.runWorkflow({ status: 'approved', batches: [['T1']] }, { tasks }, u, { client_id: CLIENT }, { aiBudget: 1 });
    const r = out.results.T1;
    const o = r.output || {};
    const items = o.items || [];
    const susAt = items.map((it, k) => (it.module === 'sustainability' ? k + 1 : null)).filter(Boolean);
    const per = {};
    for (const it of items) per[it.module] = (per[it.module] || 0) + 1;
    say(`\n== "${a.q}"${a.note ? `  (${a.note})` : ''}`);
    say(`   search words "${a.query}"${a.companies ? `, company ${a.companies.join(', ')}` : ''}${a.countries ? `, place ${a.countries.join(', ')}` : ''}`);
    say(`   status ${r.status}${r.error ? ` (${r.error})` : ''}; found ${items.length}: ${Object.entries(per).map(([m, n]) => `${m} ${n}`).join(', ') || 'nothing'}`);
    say(`   Sustainability news at places: ${susAt.join(', ') || 'none'}`);
    say(`   notes: ${o.note || '-'}`);
    say(`   dropped: ${JSON.stringify((o.removed && o.removed.reasons) || {})}`);
    items.slice(0, 10).forEach((it, k) => say(`   ${String(k + 1).padStart(2)}. ${it.module.padEnd(14)} ${String(it.score).padEnd(6)} ${it.date} | ${String(it.title).slice(0, 95)}`));
  }
  finish();
})().catch((e) => { say(`Check stopped: ${e.message}`); finish(1); });

function finish(code = 0) {
  const out = path.join(__dirname, 'logs', 'elfSearchCheck.txt');
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, lines.join('\n'));
  console.log(`\nReport: ${out}`);
  process.exit(code);
}
