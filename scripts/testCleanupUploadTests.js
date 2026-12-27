/**
 * scripts/testCleanupUploadTests.js
 *
 * Tests scripts/cleanupUploadTests.js with a fake database and fake steps:
 * nothing real is read or written, no AI credit.
 *
 *   node scripts/testCleanupUploadTests.js
 */
'use strict';
const fs = require('fs');

process.env.SUPABASE_URL = process.env.SUPABASE_URL || 'http://fake';
process.env.SUPABASE_KEY = process.env.SUPABASE_KEY || 'fake';

// ── fake database ─────────────────────────────────────────────────────────
let db = {};
let failOn = {};
let beforeOp = {};   // 'table:op' -> function run just before that op (to change data "meanwhile")
const rows = (name) => (db[name] = db[name] || []);
function query(name) {
  let op = 'select'; let payload = null; let back = false;
  const filters = [];
  const q = {
    select() { if (op !== 'select') back = true; return q; },
    eq(c, v) { filters.push((r) => r[c] === v); return q; },
    is(c, v) { filters.push((r) => (r[c] === undefined ? null : r[c]) === v); return q; },
    in(c, vs) { filters.push((r) => vs.includes(r[c])); return q; },
    like(c, p) { const pre = p.replace(/%$/, ''); filters.push((r) => String(r[c] || '').startsWith(pre)); return q; },
    order() { return q; },
    limit() { return q; },
    update(f) { op = 'update'; payload = f; return q; },
    delete() { op = 'delete'; return q; },
    insert(r) { op = 'insert'; payload = r; return q; },
    then(ok, bad) { return Promise.resolve(run()).then(ok, bad); },
  };
  const hit = (r) => filters.every((f) => f(r));
  function run() {
    const key = `${name}:${op}`;
    if (beforeOp[key]) { const f = beforeOp[key]; delete beforeOp[key]; f(); }
    if (failOn[key]) return { data: null, error: { message: failOn[key] } };
    if (op === 'select') return { data: rows(name).filter(hit).map((r) => ({ ...r })), error: null };
    if (op === 'update') {
      const changed = rows(name).filter(hit);
      changed.forEach((r) => Object.assign(r, payload));
      return { data: back ? changed.map((r) => ({ ...r })) : null, error: null };
    }
    if (op === 'delete') {
      const gone = rows(name).filter(hit);
      db[name] = rows(name).filter((r) => !hit(r));
      if (name === 'market_insights') {   // ON DELETE CASCADE, like the real tables
        const ids = gone.map((c) => c.id);
        db.market_dynamics_signals = rows('market_dynamics_signals').filter((s) => !ids.includes(s.insight_id));
        db.md_card_versions = rows('md_card_versions').filter((v) => !ids.includes(v.card_id));
      }
      return { data: back ? gone.map((r) => ({ ...r })) : null, error: null };
    }
    if (op === 'insert') { const list = Array.isArray(payload) ? payload : [payload]; list.forEach((r) => rows(name).push({ ...r })); return { data: null, error: null }; }
    return { data: null, error: null };
  }
  return q;
}
const sb = { from: (t) => query(t), schema: (s) => ({ from: (t) => query(`${s}.${t}`) }) };

// ── fake steps ─────────────────────────────────────────────────────────────
let calls;
let writerAnswer;
let ciWriter;
function fakeDeps() {
  return {
    undoSave: async (articleId, table) => {
      calls.push(['undoSave', articleId, table || null]);
      if (table) db[table] = rows(table).filter((r) => r.article_id !== articleId);
    },
    undoTrendMember: async (id) => { calls.push(['undoTrendMember', id]); },
    writeMdCard: async (args) => { calls.push(['writeMdCard', args.signals.map((s) => s.id), args.industry, args.signalName]); return writerAnswer; },
    mdImportance: async () => ({ impact_level: 'Medium', impact_reason: 'r' }),
    mdDeleteCentroid: async (id) => { calls.push(['mdDeleteCentroid', id]); },
    refreshCardCounts: async (id) => { calls.push(['refreshCardCounts', id]); },
    writeCiCard: async (id) => { calls.push(['writeCiCard', id]); return ciWriter(id); },
    qdrantDeletePoint: async (id) => { calls.push(['qdrantDeletePoint', id]); },
    generateHighlight: async (c, m, ind) => { calls.push(['generateHighlight', m, ind]); return { success: true }; },
    generateBriefingFrame: async () => { calls.push(['generateBriefingFrame']); },
  };
}

const C = 'client-A';
const OTHER = 'client-B';
const U = (x) => `https://custom-source.invalid/${x}/doc`;
function seed() {
  calls = [];
  failOn = {};
  beforeOp = {};
  writerAnswer = { title: 'Real only title', summary: 's', short_summary: 'ss', business_impact: ['b'], country: 'India', facts: { count: 1, first: '2026-12-01', latest: '2026-12-02', companies: [] } };
  ciWriter = () => ({ ok: true, title: 'Rewritten CI card' });
  db = {
    'admin.clients': [{ id: C, industry: 'Paints' }],
    'admin.signals': [{ id: 'sig1', signal_name: 'Funding' }],
    'admin.submodules': [{ id: 'sub1', submodule_name: 'Funding & Investment' }],
    policy_signals: [
      { id: 'p1', article_id: 'a-p1', client_id: C, signal_title: 'Fake GST putty', source_article_url: U('s1') },
      { id: 'p2', article_id: 'a-p2', client_id: C, signal_title: 'Real GST order', source_article_url: 'https://news.example/gst' },
      { id: 'p3', article_id: 'a-p3', client_id: C, signal_title: 'Real GST order copy', source_article_url: 'https://other.example/gst' },
      { id: 'p9', article_id: 'a-p9', client_id: OTHER, signal_title: 'Other client upload', source_article_url: U('s9') },
    ],
    sustainability_signals: [
      { id: 's1', article_id: 'a-s1', client_id: C, signal_title: 'Fake solar', source_article_url: U('s2') },
      { id: 's2', article_id: 'a-s2', client_id: C, signal_title: 'Real AkzoNobel', source_article_url: 'https://news.example/akzo' },
    ],
    trend_signals: [
      { id: 't1', article_id: 'a-t1', client_id: C, signal_title: 'Fake coating', source_article_url: U('s3') },
      { id: 't2', article_id: 'a-t2', client_id: C, signal_title: 'Real trend news', source_article_url: 'https://news.example/t' },
    ],
    trend_membership: [{ trend_id: 'tr1', signal_id: 't1' }],
    market_insights: [
      { id: 'card-only-test', client_id: C, title: 'Vardhan card', version: 1, signal_id: 'sig1', submodule_id: 'sub1' },
      { id: 'card-mixed', client_id: C, title: 'Mixed card', version: 3, signal_id: 'sig1', submodule_id: 'sub1' },
      { id: 'card-real', client_id: C, title: 'Real card', version: 1 },
    ],
    market_dynamics_signals: [
      { id: 'm1', article_id: 'a-m1', client_id: C, insight_id: 'card-only-test', signal_title: 'Vardhan buys Sriram', source_url: U('s4'), published_date: '2026-12-25' },
      { id: 'm2', article_id: 'a-m2', client_id: C, insight_id: 'card-mixed', signal_title: 'Fake funding', source_url: U('s5'), published_date: '2026-12-25' },
      { id: 'm3', article_id: 'a-m3', client_id: C, insight_id: 'card-mixed', signal_title: 'Real funding', source_url: 'https://news.example/f', published_date: '2026-12-02' },
      { id: 'm4', article_id: 'a-m4', client_id: C, insight_id: 'card-real', signal_title: 'Real other', source_url: 'https://news.example/o', published_date: '2026-12-01' },
    ],
    md_card_versions: [{ card_id: 'card-only-test', version: 1 }, { card_id: 'card-mixed', version: 3 }],
    competitor_changes: [
      { id: 'ci-mixed', client_id: C, signal_title: 'Berger DampGuard and 108', organization: 'Berger' },
      { id: 'ci-only-test', client_id: C, signal_title: 'Only test card', organization: 'JSW' },
      { id: 'ci-other', client_id: OTHER, signal_title: 'Other client card', organization: 'X' },
    ],
    competitor_change_evidence: [
      { id: 'e1', change_id: 'ci-mixed', url: U('s6'), signal_title: 'DampGuard' },
      { id: 'e2', change_id: 'ci-mixed', url: 'https://news.example/108', signal_title: '108 launch' },
      { id: 'e3', change_id: 'ci-only-test', url: U('s7'), signal_title: 'Zero Horizon' },
      { id: 'e9', change_id: 'ci-other', url: U('s8'), signal_title: 'Other client test' },
    ],
    competitor_ingestion_log: [{ id: 'l1', url: U('s6') }, { id: 'l2', url: 'https://news.example/108' }],
    user_bookmarks: [
      { id: 'b1', module: 'market', item_id: 'card-only-test' },
      { id: 'b2', module: 'policy', item_id: 'p1' },
      { id: 'b3', module: 'policy', item_id: 'p2' },
      { id: 'b4', module: 'competitor', item_id: 'ci-only-test' },
    ],
    daily_highlights: [{ id: 'h1', client_id: C, highlight_text: 'GST on putty' }],
  };
}

// ── test runner ────────────────────────────────────────────────────────────
let passed = 0; let failed = 0;
const quiet = async (fn) => { const log = console.log; console.log = () => {}; try { return await fn(); } finally { console.log = log; } };
async function test(name, fn) {
  seed();
  try { await fn(); passed++; console.log(`PASS ${name}`); } catch (e) { failed++; console.log(`FAIL ${name}: ${e.message}`); }
}
const ok = (c, m) => { if (!c) throw new Error(m); };
const has = (name, ...args) => calls.some((c) => c[0] === name && args.every((a, i) => c[i + 1] === a));
const ids = (t) => rows(t).map((r) => r.id);

const S = require('./cleanupUploadTests');

(async () => {
  await test('plan: only upload stories of THIS client, never real news', async () => {
    const plan = await S.findPlan(sb, C);
    ok(plan.policy.map((r) => r.id).join() === 'p1', `policy ${plan.policy.map((r) => r.id)}`);
    ok(plan.sustainability.map((r) => r.id).join() === 's1', 'sustainability');
    ok(plan.forwardOutlook.map((r) => r.id).join() === 't1', 'forward outlook');
    ok(plan.mdCards.length === 2, `md cards ${plan.mdCards.length}`);
    ok(plan.ciCards.length === 2 && !plan.ciCards.some((g) => g.card.id === 'ci-other'), 'ci cards');
  });

  await test('plan: card with only test news -> delete, with real news -> rewrite', async () => {
    const plan = await S.findPlan(sb, C);
    const only = plan.mdCards.find((g) => g.card.id === 'card-only-test');
    const mixed = plan.mdCards.find((g) => g.card.id === 'card-mixed');
    ok(only.action === 'delete' && mixed.action === 'rewrite', `${only.action} ${mixed.action}`);
    ok(mixed.real.map((s) => s.id).join() === 'm3', 'real news of mixed card');
    const ciMixed = plan.ciCards.find((g) => g.card.id === 'ci-mixed');
    ok(ciMixed.action === 'rewrite' && plan.ciCards.find((g) => g.card.id === 'ci-only-test').action === 'delete', 'ci actions');
  });

  await test('dry run changes nothing and calls no step', async () => {
    const before = JSON.stringify(db);
    const r = await quiet(() => S.main(['--client', C], sb, fakeDeps()));
    ok(r.ok && !r.applied, 'not applied');
    ok(JSON.stringify(db) === before, 'database changed');
    ok(calls.length === 0, `steps called: ${calls.length}`);
  });

  await test('no --client: usage, nothing done', async () => {
    const err = console.error; console.error = () => {};
    const r = await S.main([], sb, fakeDeps());
    console.error = err;
    ok(!r.ok && calls.length === 0, 'should stop');
  });

  await test('apply: Policy / Sustainability / Forward Outlook use the existing undo steps', async () => {
    await quiet(() => S.main(['--client', C, '--apply', '--no-highlights'], sb, fakeDeps()));
    ok(has('undoSave', 'a-p1', 'policy_signals'), 'policy undo');
    ok(has('undoSave', 'a-s1', 'sustainability_signals'), 'sustainability undo');
    ok(has('undoTrendMember', 't1') && has('undoSave', 'a-t1', 'trend_signals'), 'forward outlook undo');
    ok(ids('policy_signals').join() === 'p2,p3,p9', `policy left ${ids('policy_signals')}`);
    ok(ids('sustainability_signals').join() === 's2', 'real sustainability kept');
    ok(ids('trend_signals').join() === 't2', 'real trend news kept');
    ok(!ids('user_bookmarks').includes('b2') && ids('user_bookmarks').includes('b3'), 'only the test bookmark removed');
  });

  await test('apply: Market Dynamics card with only test news is deleted (news + versions + bookmark)', async () => {
    await quiet(() => S.main(['--client', C, '--apply', '--no-highlights'], sb, fakeDeps()));
    ok(!ids('market_insights').includes('card-only-test'), 'card still there');
    ok(!ids('market_dynamics_signals').includes('m1'), 'news still there');
    ok(!rows('md_card_versions').some((v) => v.card_id === 'card-only-test'), 'versions still there');
    ok(!ids('user_bookmarks').includes('b1'), 'bookmark still there');
    ok(has('undoSave', 'a-m1', null) && has('mdDeleteCentroid', 'card-only-test'), 'search text not removed');
  });

  await test('apply: mixed card keeps real news and is written again from the real news only', async () => {
    await quiet(() => S.main(['--client', C, '--apply', '--no-highlights'], sb, fakeDeps()));
    const card = rows('market_insights').find((c) => c.id === 'card-mixed');
    ok(card && card.title === 'Real only title' && card.version === 4, `card ${JSON.stringify(card)}`);
    ok(calls.find((c) => c[0] === 'writeMdCard')[1].join() === 'm3', 'writer got test news');
    ok(calls.find((c) => c[0] === 'writeMdCard')[2] === 'Paints' && calls.find((c) => c[0] === 'writeMdCard')[3] === 'Funding', 'names');
    ok(!ids('market_dynamics_signals').includes('m2') && ids('market_dynamics_signals').includes('m3'), 'news');
    ok(rows('md_card_versions').some((v) => v.card_id === 'card-mixed' && v.version === 4 && v.reason === 'enriched'), 'version row');
    ok(has('undoSave', 'a-m2', null), 'search text of test news');
    ok(rows('market_insights').find((c) => c.id === 'card-real').title === 'Real card', 'unrelated card changed');
  });

  await test('MD: card writer gives no answer -> mixed card left exactly as it was', async () => {
    writerAnswer = null;
    await quiet(() => S.main(['--client', C, '--apply', '--no-highlights'], sb, fakeDeps()));
    const card = rows('market_insights').find((c) => c.id === 'card-mixed');
    ok(card.title === 'Mixed card' && card.version === 3, 'card changed');
    ok(ids('market_dynamics_signals').includes('m2'), 'test news removed although card not written');
    ok(!has('undoSave', 'a-m2', null), 'search text removed');
  });

  await test('MD: card changed meanwhile -> not saved, test news left in place', async () => {
    beforeOp['market_insights:update'] = () => { rows('market_insights').find((c) => c.id === 'card-mixed').version = 9; };
    const r = await quiet(() => S.main(['--client', C, '--apply', '--no-highlights'], sb, fakeDeps()));
    ok(ids('market_dynamics_signals').includes('m2'), 'test news removed');
    ok(r.lines.some((l) => /changed meanwhile/.test(l)), r.lines.join(' | '));
  });

  await test('MD: real news arrived on a test-only card meanwhile -> card kept', async () => {
    beforeOp['market_dynamics_signals:select'] = () => {};
    const plan = await S.findPlan(sb, C);
    rows('market_dynamics_signals').push({ id: 'm5', insight_id: 'card-only-test', source_url: 'https://news.example/new', client_id: C });
    const out = await S.cleanMdCard(sb, plan.mdCards.find((g) => g.card.id === 'card-only-test'), fakeDeps());
    ok(/SKIPPED/.test(out) && ids('market_insights').includes('card-only-test'), out);
  });

  await test('Competitor: card with real signals -> test proof removed, counted and written again', async () => {
    await quiet(() => S.main(['--client', C, '--apply', '--no-highlights'], sb, fakeDeps()));
    ok(!ids('competitor_change_evidence').includes('e1') && ids('competitor_change_evidence').includes('e2'), 'proof rows');
    ok(has('refreshCardCounts', 'ci-mixed') && has('writeCiCard', 'ci-mixed'), 'not rewritten');
    ok(ids('competitor_changes').includes('ci-mixed'), 'mixed card deleted');
    ok(!ids('competitor_ingestion_log').includes('l1') && ids('competitor_ingestion_log').includes('l2'), 'ingestion log');
  });

  await test('Competitor: card with only test signals -> deleted with its chat copy and bookmark', async () => {
    await quiet(() => S.main(['--client', C, '--apply', '--no-highlights'], sb, fakeDeps()));
    ok(!ids('competitor_changes').includes('ci-only-test'), 'card still there');
    ok(has('qdrantDeletePoint', 'ci-only-test') && !has('writeCiCard', 'ci-only-test'), 'chat copy');
    ok(!ids('user_bookmarks').includes('b4'), 'bookmark');
    ok(ids('competitor_changes').includes('ci-other') && ids('competitor_change_evidence').includes('e9'), 'other client touched');
  });

  await test('Competitor: card writer fails -> test proof still removed, message says next run writes it', async () => {
    ciWriter = () => ({ ok: false, reason: 'AI down' });
    const r = await quiet(() => S.main(['--client', C, '--apply', '--no-highlights'], sb, fakeDeps()));
    ok(!ids('competitor_change_evidence').includes('e1'), 'proof row');
    ok(r.lines.some((l) => /NOT written again \(AI down\)/.test(l)), r.lines.join(' | '));
  });

  await test('one failing card does not stop the others', async () => {
    failOn['competitor_change_evidence:delete'] = 'boom';
    const r = await quiet(() => S.main(['--client', C, '--apply', '--no-highlights'], sb, fakeDeps()));
    ok(r.lines.some((l) => /test signal not removed \(boom\)/.test(l)), 'error not reported');
    ok(!ids('market_insights').includes('card-only-test') && !ids('policy_signals').includes('p1'), 'others not done');
  });

  await test('--extra-policy removes ONE real duplicate of this client only', async () => {
    await quiet(() => S.main(['--client', C, '--apply', '--no-highlights', '--extra-policy', 'a-p3'], sb, fakeDeps()));
    ok(has('undoSave', 'a-p3', 'policy_signals'), 'not removed');
    ok(ids('policy_signals').join() === 'p2,p9', `left ${ids('policy_signals')}`);
  });

  await test('--extra-policy of another client: note, nothing done for it', async () => {
    const plan = await S.findPlan(sb, C, { extraPolicy: 'a-p9' });
    ok(!plan.extraPolicy && plan.problems.length === 1, 'should be refused');
    await quiet(() => S.main(['--client', C, '--apply', '--no-highlights', '--extra-policy', 'a-p9'], sb, fakeDeps()));
    ok(ids('policy_signals').includes('p9') && !has('undoSave', 'a-p9', 'policy_signals'), 'other client touched');
  });

  await test('highlights: written again for the changed tabs only, then the frame', async () => {
    db.trend_signals = rows('trend_signals').filter((r) => r.id !== 't1');   // no Forward Outlook test story
    await quiet(() => S.main(['--client', C, '--apply'], sb, fakeDeps()));
    const mods = calls.filter((c) => c[0] === 'generateHighlight').map((c) => c[1]);
    ok(mods.length === 4 && !mods.includes(S.MODULES.forwardOutlook), `modules ${mods}`);
    ok(calls.filter((c) => c[0] === 'generateHighlight').every((c) => c[2] === 'Paints'), 'industry');
    ok(has('generateBriefingFrame'), 'frame');
  });

  await test('--no-highlights: no highlight step', async () => {
    await quiet(() => S.main(['--client', C, '--apply', '--no-highlights'], sb, fakeDeps()));
    ok(!has('generateHighlight') && !has('generateBriefingFrame'), 'highlights written');
  });

  await test('backup file keeps every row before anything changes', async () => {
    const r = await quiet(() => S.main(['--client', C, '--apply', '--no-highlights'], sb, fakeDeps()));
    const b = JSON.parse(fs.readFileSync(r.file, 'utf8'));
    ok(b.policy.length === 1 && b.md_signals.length === 2 && b.ci_proof_rows.length === 2 && b.trend_membership.length === 1, 'backup rows');
    ok(b.md_cards.some((c) => c.id === 'card-mixed' && c.title === 'Mixed card'), 'card as it was');
    fs.unlinkSync(r.file);
  });

  await test('nothing to clean: says so, no backup, no step', async () => {
    db.policy_signals = []; db.sustainability_signals = []; db.trend_signals = []; db.market_dynamics_signals = []; db.competitor_change_evidence = [];
    const r = await quiet(() => S.main(['--client', C, '--apply'], sb, fakeDeps()));
    ok(!r.applied && calls.length === 0, 'did something');
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
