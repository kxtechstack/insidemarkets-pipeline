/**
 * scripts/checkBaseline.js
 *
 * 21 Dec (Sneha: "first we check around 100 sample questions of all kinds,
 * then after the change we check the same again, so we know if the change
 * made it better or worse"). Runs the questions of
 * scripts/baselineQuestionsAsianPaints.json through the REAL chat (the
 * laptop server, real AI), saves every answer, and compares two runs.
 * Nothing in the chat is changed by this script.
 *
 *   1. node server.js                       (in another terminal, as usual)
 *   2. node scripts/checkBaseline.js run before          -> all 100 questions
 *      node scripts/checkBaseline.js run before q1-50    -> only some (q1-50, q51-, q7)
 *      node scripts/checkBaseline.js run before p1       -> one at a time (default: 3 at a time)
 *   3. (make the change, restart the server)
 *   4. node scripts/checkBaseline.js run after
 *   5. node scripts/checkBaseline.js compare before after
 *
 * Needs in .env: DR_PLAYGROUND=on, DR_PLAYGROUND_KEY (the test key), and the
 * client and user to ask as: DR_BASELINE_CLIENT_ID, DR_BASELINE_USER_ID
 * (default: Asian Paints on TEST and the playground user).
 * A run is saved in scripts/logs/baseline_<name>.json (a second run with the
 * same name adds to it / replaces the same questions). The compare report is
 * scripts/logs/baselineCompare_<before>_vs_<after>.txt. The test chats are
 * deleted at the end of a run.
 *
 * What is compared for every question (no AI judge, only facts of the answer):
 *   - status (answered / nothing_found / asked back ...), and the expected one
 *   - how many sources, and how many of them come from the tab the question
 *     is about ("tab" in the question file), from documents (PDF) and from
 *     other tabs
 *   - the sources that came in or went out, the length of the answer
 *   - the answer text itself, both runs one under the other, to read
 */
'use strict';
require('dotenv').config();
const fs = require('fs');
const path = require('path');

const BASE_URL = process.env.DR_TEST_URL || 'http://localhost:3000';
const CLIENT_ID = process.env.DR_BASELINE_CLIENT_ID || '95ad0a1f-9048-4b60-80d7-db019b5d954b';   // Asian Paints (TEST)
const USER_ID = process.env.DR_BASELINE_USER_ID || 'f303ad3e-b134-42a3-848e-c351069fcde3';
const BANK = path.join(__dirname, 'baselineQuestionsAsianPaints.json');
// 29 Dec (Sneha: test every kind of question before calling the chat stable):
// "bank=stable" runs scripts/stableQuestions.json (default: the baseline bank)
// 30 Dec: "bank=news" runs scripts/newsQuestions.json (the news answers only, no SEC)
const BANKS = { baseline: BANK, stable: path.join(__dirname, 'stableQuestions.json'), news: path.join(__dirname, 'newsQuestions.json') };
const bankOf = (args) => {
  const b = (args || []).find((a) => /^bank=/i.test(a));
  const key = b ? b.slice(5).toLowerCase() : 'baseline';
  if (!BANKS[key]) throw new Error(`no question bank "${key}" (use bank=baseline, bank=stable or bank=news)`);
  return BANKS[key];
};
const LOGS = path.join(__dirname, 'logs');
// our AI account allows about 50 AI calls a minute; one full answer uses up to
// about 10. 22 Dec (Sneha: a full run took 1.5 hours): 3 questions at a time
// by default ("p1" = one at a time, as before; "p2", "p4" ...). The AI client
// already waits and retries when the AI says "too many calls" (429), and a
// question that still fails (error / timeout) is asked once more, alone, at
// the end, so a busy minute never shows up as "worse".
const PAUSE_MS = Number(process.env.DR_BASELINE_PAUSE_MS) || 3000;
const PARALLEL_DEFAULT = Number(process.env.DR_BASELINE_PARALLEL) || 3;
const PARALLEL_MAX = 4;
const parallelOf = (args) => {
  const p = (args || []).find((a) => /^p\d+$/i.test(a));
  return Math.min(PARALLEL_MAX, Math.max(1, p ? Number(p.slice(1)) : PARALLEL_DEFAULT));
};
const failedStatus = (st) => /^(error|http)/.test(String(st || ''));
// 22 Dec (fix10 / fix10b: the same document questions failed with 3 at a
// time and were fine alone in the playground): an answer whose search step
// did not finish ("failed" / "blocked") is not a real answer either
const failedRun = (f) => failedStatus(f && f.status) || ((f && f.limits) || []).some((l) => /did not finish \((failed|blocked)\)/.test(String(l)));
const TIMEOUT_MS = 180000;

const fileOf = (name) => path.join(LOGS, `baseline_${String(name).replace(/[^\w-]/g, '_')}.json`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// "q1-50", "q51-", "q7", "q3 q9-12" -> which question numbers to run
function wanted(args) {
  const parts = args.filter((a) => /^q\d+(-\d*)?$/i.test(a));
  if (!parts.length) return () => true;
  const ranges = parts.map((p) => { const m = p.match(/^q(\d+)(?:-(\d*))?$/i); const a = Number(m[1]); return [a, m[2] === undefined ? a : m[2] === '' ? Infinity : Number(m[2])]; });
  return (k) => ranges.some(([a, b]) => k >= a && k <= b);
}

async function askChat(question) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  const t0 = Date.now();
  try {
    const res = await fetch(`${BASE_URL}/dynamic-rag/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(process.env.DR_PLAYGROUND_KEY ? { 'x-playground-key': process.env.DR_PLAYGROUND_KEY } : {}) },
      body: JSON.stringify({ question, clientId: CLIENT_ID, userId: USER_ID }),
      signal: ctrl.signal,
    });
    let json = null;
    try { json = await res.json(); } catch (e) { /* not JSON */ }
    return { http: res.status, json, ms: Date.now() - t0 };
  } catch (e) {
    return { http: 0, json: null, ms: Date.now() - t0, error: String(e.message || e) };
  } finally {
    clearTimeout(timer);
  }
}

function whyOf(debug) {
  if (!debug) return null;
  const a = debug.generateAnswer && debug.generateAnswer.check;
  const v = debug.validateQuery;
  const out = {};
  if (a) {
    if ((a.problems || []).length) out.answer_check = a.problems.slice(0, 12).map((x) => String(x).slice(0, 220));
    if (a.asked_again) out.asked_again = a.asked_again;
    if (a.asked_again_result) out.asked_again_result = a.asked_again_result;
    if (a.not_covered) out.not_covered = String(a.not_covered).slice(0, 220);
    if ((a.hidden_limits || []).length) out.hidden_limits = a.hidden_limits.slice(0, 6);
  }
  if (v && v.status && v.status !== 'accept') out.asked_back = `${v.ai_label || v.status}: ${String(v.reason || '').slice(0, 200)}`;
  // 24 Dec (Sneha's 18 check questions: "What did RBI do with the repo rate?"
  // was answered from an annual report, the 20 Dec RBI news was not used):
  // how the chat understood the question and what each search found, so a
  // wrong pick can be traced without asking again
  const u = debug.understandQuery;
  if (u) {
    const names = (l) => (l || []).map((c) => (c && ((c.matched && c.matched.name) || c.name)) || c).filter((x) => typeof x === 'string');
    out.understood = { companies: names(u.companies), industries: u.industries || [], products: u.products || [], places: u.places || [], time: u.time || u.time_range || null, modules: u.modules || u.module_hints || null, about_tab: u.about_tab || undefined };
  }
  const rw = debug.runWorkflow && debug.runWorkflow.results;
  const tasks = (debug.buildWorkflow && debug.buildWorkflow.tasks) || [];
  if (rw) {
    out.searches = tasks.map((t) => {
      const tid = t.task_id || t.id;
      const r = rw[tid] || {};
      const o = r.output || {};
      const i = t.inputs || {};
      return {
        id: tid, capability: t.capability, status: r.status,
        inputs: JSON.stringify({ query: i.query, modules: i.modules, companies: i.companies, countries: i.countries, from: i.from || i.date_from, to: i.to || i.date_to }).slice(0, 400),
        found: Array.isArray(o.items) ? o.items.length : Array.isArray(o.findings) ? o.findings.length : null,
        first: Array.isArray(o.items) ? o.items.slice(0, 30).map((it) => `${it.module}: ${String(it.title || '').slice(0, 70)} (${it.date || 'no date'})`) : undefined,
        note: o.note ? String(o.note).slice(0, 300) : undefined,
        signal: o.timing && o.timing.signal ? String(o.timing.signal).slice(0, 300) : undefined,
        error: r.error ? String(r.error).slice(0, 200) : undefined,
      };
    });
  }
  return Object.keys(out).length ? out : null;
}

// only the facts of the answer that are compared (kept small)
function factsOf(item, r) {
  const j = r.json || {};
  const det = j.answer_details || {};
  const src = (list) => (list || []).map((s) => ({ module: s.module, title: String(s.title || '').slice(0, 140), id: s.source_id }));
  return {
    q: item.q, kind: item.kind, tab: item.tab, expect: item.status || 'answered',
    status: det.status || j.status || (r.error ? `error: ${r.error}` : `http ${r.http}`),
    evidence: det.confidence ? det.confidence.level : null,
    ms: r.ms,
    sources: src(det.sources),
    other_sources: src(det.other_sources),
    limits: [...(det.limits || []), ...(det.hidden_limits || [])].slice(0, 6),
    answer: String((typeof j.answer === 'string' ? j.answer : (det.summary || '')) || '').slice(0, 6000),
    conversation_id: j.conversation_id || null,
    // 22 Dec (Sneha: no extra playground questions just to see why): the
    // check of the AI answer and the ask-back reason, from the test reply's
    // debug part (sent only with the playground key), kept small
    why: whyOf(j.debug),
  };
}

async function deleteChats(ids) {
  if (!ids.length || !process.env.SUPABASE_URL || !process.env.SUPABASE_KEY) return;
  try {
    const { createClient } = require('@supabase/supabase-js');
    const db = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY);
    for (let i = 0; i < ids.length; i += 50) await db.from('dr_conversations').delete().in('id', ids.slice(i, i + 50));
    console.log(`Test chats deleted: ${ids.length}`);
  } catch (e) {
    console.log(`Test chats NOT deleted (${e.message}); they are in dr_conversations for the test user.`);
  }
}

async function run(name, args) {
  if (!name) throw new Error('give a name for the run: node scripts/checkBaseline.js run before');
  const bank = JSON.parse(fs.readFileSync(bankOf(args), 'utf8')).questions;
  const want = wanted(args);
  fs.mkdirSync(LOGS, { recursive: true });
  const file = fileOf(name);
  const saved = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : { name, client_id: CLIENT_ID, started: new Date().toISOString(), answers: {} };
  try { await fetch(BASE_URL); } catch (e) { throw new Error(`the chat server is not running at ${BASE_URL}. Start it first: node server.js`); }
  const chats = [];
  const todo = bank.map((item, i) => ({ item, k: i + 1 })).filter((x) => want(x.k));
  const parallel = parallelOf(args);
  const t0 = Date.now();
  console.log(`Run "${name}": ${todo.length} questions, client ${CLIENT_ID} (${parallel} at a time)`);
  let done = 0;
  const askOne = async ({ item, k }, again = false) => {
    const r = await askChat(item.q);
    const f = factsOf(item, r);
    if (f.conversation_id) chats.push(f.conversation_id);
    saved.answers[`q${k}`] = f;
    saved.updated = new Date().toISOString();
    fs.writeFileSync(file, JSON.stringify(saved, null, 2), 'utf8');   // saved after every question (a stop loses nothing)
    if (!again) done += 1;
    const onTab = f.sources.filter((s) => s.module === f.tab).length;
    console.log(`  q${k} [${again ? 'asked again' : `${done}/${todo.length}`}] ${f.status} · ${f.sources.length} sources${['any', 'none'].includes(f.tab) ? '' : ` (${onTab} from ${f.tab})`} · ${Math.round(f.ms / 1000)} s · ${item.q}`);
  };
  let next = 0;
  const worker = async (w) => {
    await sleep(w * 2000);   // the workers start a little apart
    while (next < todo.length) {
      const t = todo[next]; next += 1;
      await askOne(t);
      if (next < todo.length) await sleep(PAUSE_MS);
    }
  };
  await Promise.all(Array.from({ length: Math.min(parallel, todo.length) }, (_, w) => worker(w)));
  // a question that failed (error / timeout / not an answer) is asked once more, alone
  const failed = todo.filter(({ k }) => failedRun(saved.answers[`q${k}`]));
  if (failed.length) console.log(`Asking again, one at a time: ${failed.map(({ k }) => `q${k}`).join(' ')}`);
  for (const t of failed) { await sleep(PAUSE_MS); await askOne(t, true); }
  const still = failed.filter(({ k }) => failedRun(saved.answers[`q${k}`]));
  if (still.length) console.log(`STILL NOT FINISHED when asked alone (a real problem, look at the server terminal): ${still.map(({ k }) => `q${k}`).join(' ')}`);
  await deleteChats(chats);
  console.log(`Done in ${Math.round((Date.now() - t0) / 60000)} min.`);
  console.log(`Saved: ${file}`);
}

function compare(a, b) {
  if (!a || !b) throw new Error('give two run names: node scripts/checkBaseline.js compare before after');
  const A = JSON.parse(fs.readFileSync(fileOf(a), 'utf8')).answers;
  const B = JSON.parse(fs.readFileSync(fileOf(b), 'utf8')).answers;
  const keys = Object.keys(A).filter((k) => B[k]).sort((x, y) => Number(x.slice(1)) - Number(y.slice(1)));
  const L = [];
  const out = (s = '') => L.push(s);
  const share = (f) => (f.sources.length ? f.sources.filter((s) => s.module === f.tab).length / f.sources.length : 0);
  const docs = (f) => f.sources.filter((s) => s.module === 'custom').length;
  const okStatus = (f) => (f.expect === 'nothing_found' ? f.status === 'nothing_found' : f.status === 'answered');
  const sum = { better: 0, worse: 0, same: 0, statusFixed: 0, statusBroken: 0 };
  const rows = [];
  for (const k of keys) {
    const x = A[k]; const y = B[k];
    const notes = [];
    let score = 0;
    if (okStatus(x) !== okStatus(y)) { if (okStatus(y)) { score += 2; sum.statusFixed += 1; notes.push(`status now right (${x.status} -> ${y.status})`); } else { score -= 2; sum.statusBroken += 1; notes.push(`status now WRONG (${x.status} -> ${y.status})`); } } else if (x.status !== y.status) notes.push(`status ${x.status} -> ${y.status}`);
    if (!['any', 'none'].includes(x.tab) && y.sources.length && x.sources.length) {
      const d = share(y) - share(x);
      if (Math.abs(d) >= 0.15) { score += d > 0 ? 1 : -1; notes.push(`sources from ${x.tab}: ${Math.round(share(x) * 100)}% -> ${Math.round(share(y) * 100)}%`); }
    }
    if (docs(x) !== docs(y)) notes.push(`document (PDF) sources ${docs(x)} -> ${docs(y)}`);
    if (x.sources.length && !y.sources.length && y.expect !== 'nothing_found') { score -= 1; notes.push('no sources any more'); }
    const verdict = score > 0 ? 'BETTER' : score < 0 ? 'WORSE' : 'same';
    sum[verdict === 'BETTER' ? 'better' : verdict === 'WORSE' ? 'worse' : 'same'] += 1;
    rows.push({ k, x, y, verdict, notes });
  }
  out(`Baseline compare: "${a}" (before) vs "${b}" (after), ${keys.length} questions`);
  out(`Better ${sum.better} · worse ${sum.worse} · same ${sum.same} · status fixed ${sum.statusFixed} · status broken ${sum.statusBroken}`);
  out('("same" = no change in status, in the share of sources from the expected tab, or in sources found. Read the answers below too: wording is not scored.)');
  out('');
  out('BY KIND:');
  const kinds = [...new Set(rows.map((r) => r.x.kind))];
  for (const kd of kinds) {
    const rs = rows.filter((r) => r.x.kind === kd);
    out(`  ${kd}: better ${rs.filter((r) => r.verdict === 'BETTER').length}, worse ${rs.filter((r) => r.verdict === 'WORSE').length}, same ${rs.filter((r) => r.verdict === 'same').length}`);
  }
  for (const order of ['WORSE', 'BETTER', 'same']) {
    const rs = rows.filter((r) => r.verdict === order);
    if (!rs.length) continue;
    out(`\n════ ${order} (${rs.length}) ════`);
    for (const { k, x, y, notes } of rs) {
      out(`\n${k} [${x.kind}] ${x.q}`);
      if (notes.length) out(`   ${notes.join(' · ')}`);
      const gone = x.sources.filter((s) => !y.sources.some((t) => t.id === s.id));
      const came = y.sources.filter((s) => !x.sources.some((t) => t.id === s.id));
      for (const s of gone.slice(0, 6)) out(`   - out: [${s.module}] ${s.title}`);
      for (const s of came.slice(0, 6)) out(`   + in:  [${s.module}] ${s.title}`);
      if (order !== 'same') {
        out(`   BEFORE (${x.status}, ${x.sources.length} sources): ${x.answer.split('\n')[0].slice(0, 700)}`);
        out(`   AFTER  (${y.status}, ${y.sources.length} sources): ${y.answer.split('\n')[0].slice(0, 700)}`);
      }
    }
  }
  fs.mkdirSync(LOGS, { recursive: true });
  const report = path.join(LOGS, `baselineCompare_${a}_vs_${b}.txt`.replace(/[^\w.-]/g, '_'));
  fs.writeFileSync(report, `${L.join('\n')}\n`, 'utf8');
  console.log(L.slice(0, 3 + kinds.length + 2).join('\n'));
  console.log(`\nFull report: ${report}`);
}

// 29 Dec (Sneha: "every kind of question correct, relevant, no big
// repetition, no news / documents words"): a quality look at ONE run, with
// facts of the answer only (no AI judge). Every flag shows the words, so a
// person decides. Report: scripts/logs/quality_<name>.txt
const WORDS_NOT_WANTED = /\b(?:news(?:\s+items?)?|documents?|your data)\b/gi;
const BROKEN_WORDING = /\b(?:limited our intelligence|our intelligence our|based on limited|the (?:provided|supplied) (?:figures|numbers|points|documents|information|sources))\b/gi;
const isListLine = (l) => /^\s*(?:[-*•]|\d+[.)]|\|)/.test(l);
const isHeading = (l) => /^\s*#{1,6}\s/.test(l) || /^\s*\*\*[^*]+\*\*\s*$/.test(l);
const sentencesOf = (t) => String(t).split(/(?<=[.!?](?:\s*\[\d+\])*)\s+(?=[A-Z])/).map((x) => x.trim()).filter((x) => x.length > 25);
const normal = (t) => String(t).toLowerCase().replace(/\[\d+\]/g, '').replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim();
function qualityOf(f) {
  const flags = [];
  const okStatus = f.expect === 'nothing_found' ? f.status === 'nothing_found' : f.status === 'answered';
  if (failedRun(f)) flags.push(`NOT FINISHED: ${f.status}`);
  else if (!okStatus) flags.push(f.expect === 'nothing_found' ? `should say "does not cover" but status is ${f.status}` : `not answered (status ${f.status})`);
  // the lists of sources at the end ("News used in the answer", "News found",
  // "Other news found") are not on the dashboard screen: not looked at
  const text = String(f.answer || '').split(/\n#{1,6}\s+(?:News used in the answer|News found|Other news found)\b/)[0];
  const lines = text.split('\n');
  for (const m of text.matchAll(WORDS_NOT_WANTED)) flags.push(`word "${m[0]}": …${text.slice(Math.max(0, m.index - 50), m.index + m[0].length + 40).replace(/\s+/g, ' ')}…`);
  for (const m of text.matchAll(BROKEN_WORDING)) flags.push(`odd wording "${m[0]}": …${text.slice(Math.max(0, m.index - 40), m.index + m[0].length + 60).replace(/\s+/g, ' ')}…`);
  if (f.status === 'answered') {
    if (!/\[\d+\]/.test(text)) flags.push('no source numbers [n] in the answer');
    if (text.length < 250) flags.push(`very short answer (${text.length} characters)`);
  }
  // a heading with nothing under it
  for (let i = 0; i < lines.length; i += 1) {
    if (!isHeading(lines[i])) continue;
    const next = lines.slice(i + 1).find((l) => l.trim());
    if (!next || isHeading(next)) flags.push(`empty heading: ${lines[i].trim()}`);
  }
  // repetition: a paragraph sentence that says a list / table line again, and the same sentence twice
  let restates = null;
  try { ({ restates } = require('../modules/dynamicRag/detailedAnswer')); } catch (e) { /* not there */ }
  const paraText = lines.filter((l) => l.trim() && !isListLine(l) && !isHeading(l)).join(' ');
  const listText = lines.filter((l) => isListLine(l)).join(' ');
  const seen = new Map();
  for (const snt of sentencesOf(paraText)) {
    if (restates && listText && restates(snt, listText, null, 0.6)) flags.push(`REPEAT of the list/table below: ${snt.slice(0, 160)}`);
    const n = normal(snt);
    if (seen.has(n)) flags.push(`SAME SENTENCE twice: ${snt.slice(0, 160)}`);
    seen.set(n, true);
  }
  return flags;
}
function quality(name) {
  if (!name) throw new Error('give the run name: node scripts/checkBaseline.js quality stable1');
  const A = JSON.parse(fs.readFileSync(fileOf(name), 'utf8')).answers;
  const keys = Object.keys(A).sort((x, y) => Number(x.slice(1)) - Number(y.slice(1)));
  const L = [];
  const rows = keys.map((k) => ({ k, f: A[k], flags: qualityOf(A[k]) }));
  const bad = rows.filter((r) => r.flags.length);
  L.push(`Quality of run "${name}": ${rows.length} questions, ${rows.length - bad.length} with no flag, ${bad.length} with flags`);
  const kinds = [...new Set(rows.map((r) => r.f.kind))];
  for (const kd of kinds) { const rs = rows.filter((r) => r.f.kind === kd); L.push(`  ${kd}: ${rs.filter((r) => !r.flags.length).length}/${rs.length} clean`); }
  L.push('(A flag is a hint to look at, not always a mistake: a company or report NAME with "news" in it is fine.)');
  for (const { k, f, flags } of rows) {
    L.push('');
    L.push(`${k} [${f.kind}] ${f.q}`);
    L.push(`   ${f.status}${f.expect !== 'answered' ? ` (expected ${f.expect})` : ''} · ${f.sources.length} sources · ${Math.round((f.ms || 0) / 1000)} s`);
    for (const fl of flags) L.push(`   ! ${fl}`);
    L.push(`   ANSWER: ${String(f.answer || '').replace(/\n+/g, ' ¶ ').slice(0, 1500)}`);
  }
  fs.mkdirSync(LOGS, { recursive: true });
  const report = path.join(LOGS, `quality_${String(name).replace(/[^\w-]/g, '_')}.txt`);
  fs.writeFileSync(report, `${L.join('\n')}\n`, 'utf8');
  console.log(L.slice(0, 2 + kinds.length).join('\n'));
  console.log(`\nFull report: ${report}`);
}

// a short look at one run: status and sources per question
function show(name) {
  const A = JSON.parse(fs.readFileSync(fileOf(name), 'utf8')).answers;
  for (const [k, f] of Object.entries(A).sort((x, y) => Number(x[0].slice(1)) - Number(y[0].slice(1)))) {
    const byTab = {};
    for (const s of f.sources) byTab[s.module] = (byTab[s.module] || 0) + 1;
    console.log(`${k} ${f.status}${f.expect !== 'answered' ? ` (expected ${f.expect})` : ''} · ${Object.entries(byTab).map(([m, n]) => `${m} ${n}`).join(', ') || 'no sources'} · ${f.q}`);
  }
}

module.exports = { wanted, factsOf, parallelOf, failedStatus, failedRun, whyOf, qualityOf, bankOf };

if (require.main === module) {
  const [cmd, ...rest] = process.argv.slice(2);
  const go = cmd === 'run' ? run(rest[0], rest.slice(1)) : cmd === 'compare' ? Promise.resolve(compare(rest[0], rest[1])) : cmd === 'show' ? Promise.resolve(show(rest[0])) : cmd === 'quality' ? Promise.resolve(quality(rest[0])) : null;
  if (!go) {
    console.log('Use: node scripts/checkBaseline.js run <name> [bank=stable|news] [q1-50] [p1-p4]   |   compare <before> <after>   |   show <name>   |   quality <name>');
    process.exit(1);
  }
  go.catch((e) => { console.error(`STOPPED: ${e.message}`); process.exit(1); });
}
