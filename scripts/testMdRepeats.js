/**
 * scripts/testMdRepeats.js
 *
 * 25 Dec: a repeat of news already saved (same event, same company, within 45 days) is dropped as
 * 'duplicate' even when it is on ANOTHER card of the same signal (modules/marketDynamics/saveCard.js,
 * step 0). Real data: Shalimar CFO, KCC AI award and JSW / Akzo India were each on 2-3 cards.
 * The whole save path runs (saveSignal -> repeat check -> findCard -> writeCard -> save) on a fake
 * database with a fake AI: nothing real is read or written, no AI credit.
 *
 *   node scripts/testMdRepeats.js
 */
'use strict';
const path = require('path');
const Module = require('module');

process.env.SUPABASE_URL = process.env.SUPABASE_URL || 'http://fake';
process.env.SUPABASE_KEY = process.env.SUPABASE_KEY || 'fake';

// ── fake database ─────────────────────────────────────────────────────────
let db = {};
let failOn = {};
const rows = (n) => (db[n] = db[n] || []);
let nextId = 1;
function query(name) {
  let op = 'select'; let payload = null; let back = false; let one = false; let lim = null;
  const filters = [];
  const q = {
    select() { if (op !== 'select') back = true; return q; },
    eq(c, v) { filters.push((r) => r[c] === v); return q; },
    in(c, vs) { filters.push((r) => vs.includes(r[c])); return q; },
    gte(c, v) { filters.push((r) => String(r[c]) >= String(v)); return q; },
    lte(c, v) { filters.push((r) => String(r[c]) <= String(v)); return q; },
    order() { return q; },
    limit(n) { lim = n; return q; },
    single() { one = true; return q; },
    maybeSingle() { one = true; return q; },
    update(f) { op = 'update'; payload = f; return q; },
    delete() { op = 'delete'; return q; },
    insert(r) { op = 'insert'; payload = r; return q; },
    then(ok, bad) { return Promise.resolve(run()).then(ok, bad); },
  };
  const hit = (r) => filters.every((f) => f(r));
  function run() {
    if (failOn[`${name}:${op}`]) return { data: null, error: { message: failOn[`${name}:${op}`] } };
    let out;
    if (op === 'select') { out = rows(name).filter(hit).map((r) => ({ ...r })); if (lim !== null) out = out.slice(0, lim); }
    else if (op === 'update') { out = rows(name).filter(hit); out.forEach((r) => Object.assign(r, payload)); out = back ? out.map((r) => ({ ...r })) : null; }
    else if (op === 'delete') { db[name] = rows(name).filter((r) => !hit(r)); out = null; }
    else { const r = { id: `id${nextId++}`, created_at: new Date().toISOString(), ...payload }; rows(name).push(r); out = back ? [{ ...r }] : null; }
    return { data: one ? (out ? out[0] || null : null) : out, error: null };
  }
  return q;
}
const sb = { from: (n) => query(n), schema: () => ({ from: (n) => query(`admin.${n}`) }) };

// ── fake AI: answers by prompt kind ───────────────────────────────────────
let sameAsked = 0;
let sameSays = () => false;   // (promptText) -> true/false for md_same_event_v1
const fakeAi = {
  askJson: async (prompt) => {
    if (prompt.startsWith('SAME')) { sameAsked += 1; return { same: sameSays(prompt) }; }
    if (prompt.startsWith('MATCH')) return { same: false, reason: 'different event' };
    if (prompt.startsWith('WRITE')) return { title: 'Card', summary: 'Card summary', short_summary: 's', business_impact: [], country: 'India' };
    return null;
  },
};
const PROMPTS = { md_same_event_v1: 'SAME {{a_title}} || {{b_title}}', md_card_match_v1: 'MATCH', md_card_write_v1: 'WRITE' };
const fakePrompts = {
  getPrompt: async (k) => PROMPTS[k] || null,
  fillPrompt: (t, v) => t.replace(/\{\{(\w+)\}\}/g, (m, k) => (v[k] === undefined ? '' : String(v[k]))),
};
const origLoad = Module._load;
Module._load = function load(request, parent, ...rest) {
  if (request === '@supabase/supabase-js') return { createClient: () => sb };
  if (parent && /marketDynamics/.test(parent.filename || '')) {
    if (request === './aiJson') return fakeAi;
    if (request === '../promptStore') return fakePrompts;
    if (request === '../customSources/embedText') return { embedText: async () => [1, 0, 0] };
    if (request === '../marketInsights') return { cardImpact: async () => ({ impact_level: 'Medium', impact_reason: 'test' }) };
  }
  return origLoad.call(this, request, parent, ...rest);
};

const SAVE = path.join(__dirname, '..', 'modules', 'marketDynamics', 'saveCard.js');
const { saveSignal } = require(SAVE);

let pass = 0; let fail = 0;
async function check(name, fn) {
  try {
    const r = await fn();
    if (r === true) { pass += 1; console.log(`  ok   ${name}`); } else { fail += 1; console.log(`  FAIL ${name}\n       ${JSON.stringify(r).slice(0, 600)}`); }
  } catch (e) { fail += 1; console.log(`  FAIL ${name}\n       threw: ${e.stack}`); }
}

// ── data ─────────────────────────────────────────────────────────────────
const C = 'client-1';
const SIG = 'sig-cxo';
const T = { CARDS: 'market_insights', SIGNALS: 'market_dynamics_signals' };
function savedCard({ id, signal = SIG, country = 'India', news }) {
  const sigs = news.map((n, i) => ({
    id: `${id}-n${i}`, insight_id: id, client_id: C, signal_id: signal, created_at: `${n.date}T00:00:00Z`,
    signal_title: n.title, summary: n.title, organization: n.org, companies: [], country, published_date: `${n.date}T00:00:00Z`,
    event_action: n.action || 'appoints', event_object: n.object || 'chief financial officer',
  }));
  rows(T.SIGNALS).push(...sigs);
  const dates = sigs.map((s) => s.published_date).sort();
  rows(T.CARDS).push({ id, client_id: C, signal_id: signal, status: 'active', version: 1, title: news[0].title, country, seed_signal_id: sigs[0].id,
    first_signal_at: dates[0], latest_signal_at: dates[dates.length - 1], last_enriched_at: dates[dates.length - 1] });
}
let link = 0;
const input = ({ title, org, date, signal = SIG, country = 'India', action = 'appoints', object = 'chief financial officer' }) => ({
  clientId: C, moduleId: 'md', industry: 'Paints', articleId: `art${++link}`,
  article: { url: `https://news/${link}`, publishedDate: `${date}T00:00:00Z` },
  pick: { signal: { id: signal, name: 'CEO/CXO appointments' }, dimension: { id: 'dim', name: 'Talent' }, tag: 'Appointment',
    signal_title: title, summary: title, organization: org, country, companies: [], event_action: action, event_object: object },
});
const reset = () => { db = {}; failOn = {}; sameAsked = 0; sameSays = () => false; delete process.env.MD2_DUP_ALL_CARDS; };
const newsCount = () => rows(T.SIGNALS).length;

(async () => {
  console.log('Market Dynamics: a repeat already saved on ANY card is not saved again');

  await check('real case: Shalimar CFO (17 Dec, card A) re-reported 22 Dec -> dropped as duplicate, even though it is 5+ days away on another card', async () => {
    reset();
    savedCard({ id: 'A', news: [{ title: 'Shalimar Paints names CEO and CFO', org: 'Shalimar Paints', date: '2026-12-10' }] });
    sameSays = (p) => /Shalimar Paints names CEO and CFO/.test(p);
    const before = newsCount();
    const r = await saveSignal(input({ title: 'Shalimar Paints appoints Souvik Sengupta as CFO', org: 'Shalimar Paints', date: '2026-12-22' }));
    return (r.status === 'duplicate' && /already saved/.test(r.reason) && newsCount() === before) || { r, n: newsCount() };
  });

  await check('real case: KCC AI award (10 Dec) repeated 22 Dec while a Korean week card exists -> dropped, not added to the week card', async () => {
    reset();
    savedCard({ id: 'KCC', country: 'South Korea', news: [{ title: 'KCC AI system recreates car paint colors', org: 'KCC', date: '2026-12-10', action: 'wins award', object: 'AI color system' }] });
    savedCard({ id: 'WEEK', country: 'South Korea', news: [{ title: 'NOROO Paint launches AI color preview', org: 'NOROO Paint', date: '2026-12-21', action: 'launches', object: 'AI color preview' }] });
    sameSays = (p) => /KCC AI system/.test(p);
    const r = await saveSignal(input({ title: 'KCC wins award for AI color matching', org: 'KCC', date: '2026-12-22', country: 'South Korea', action: 'wins award', object: 'AI color system' }));
    return (r.status === 'duplicate' && !rows(T.SIGNALS).some((s) => s.insight_id === 'WEEK' && /KCC/.test(s.signal_title))) || r;
  });

  await check('must not change: the SAME company with a DIFFERENT event (AI says not the same) is saved', async () => {
    reset();
    savedCard({ id: 'A', news: [{ title: 'JSW Dulux appoints CFO', org: 'JSW Dulux', date: '2026-12-01' }] });
    const before = newsCount();
    const r = await saveSignal(input({ title: 'JSW Dulux appoints new CEO', org: 'JSW Dulux', date: '2026-12-20', object: 'chief executive' }));
    return (['created', 'enriched'].includes(r.status) && newsCount() === before + 1 && sameAsked >= 1) || { r, sameAsked };
  });

  await check('must not change: another company -> no repeat question at all, saved', async () => {
    reset();
    savedCard({ id: 'A', news: [{ title: 'JSW Dulux appoints CFO', org: 'JSW Dulux', date: '2026-12-01' }] });
    const r = await saveSignal(input({ title: 'Indigo Paints names CFO', org: 'Indigo Paints', date: '2026-12-20' }));
    return (['created', 'enriched'].includes(r.status) && sameAsked === 0) || { r, sameAsked };
  });

  await check('must not change: same company, more than 45 days earlier -> not compared, saved', async () => {
    reset();
    savedCard({ id: 'A', news: [{ title: 'Hempel appoints Eric Alstrom CEO', org: 'Hempel', date: '2026-07-06' }] });
    sameSays = () => true;
    const r = await saveSignal(input({ title: 'Hempel appoints Eric Alstrom group chief executive', org: 'Hempel', date: '2026-12-08' }));
    return (['created', 'enriched'].includes(r.status) && sameAsked === 0) || { r, sameAsked };
  });

  await check('must not change: same company and same words but ANOTHER signal (sub-category) -> not compared, saved', async () => {
    reset();
    savedCard({ id: 'A', signal: 'sig-mna', news: [{ title: 'Shalimar Paints takes control of Infra.Market', org: 'Shalimar Paints', date: '2026-12-17' }] });
    sameSays = () => true;
    const r = await saveSignal(input({ title: 'Shalimar Paints names CFO', org: 'Shalimar Paints', date: '2026-12-18' }));
    return (['created', 'enriched'].includes(r.status) && sameAsked === 0) || { r, sameAsked };
  });

  await check('must not change: another client\'s same news is never compared', async () => {
    reset();
    savedCard({ id: 'A', news: [{ title: 'Shalimar Paints names CFO', org: 'Shalimar Paints', date: '2026-12-17' }] });
    rows(T.SIGNALS).forEach((s) => { s.client_id = 'client-2'; });
    rows(T.CARDS).forEach((c) => { c.client_id = 'client-2'; });
    sameSays = () => true;
    const r = await saveSignal(input({ title: 'Shalimar Paints names CFO again', org: 'Shalimar Paints', date: '2026-12-18' }));
    return (r.status !== 'duplicate' && sameAsked === 0) || { r, sameAsked };
  });

  await check('MD2_DUP_ALL_CARDS=off -> only the old check (the card it joins); a repeat on another card is saved as before', async () => {
    reset();
    process.env.MD2_DUP_ALL_CARDS = 'off';
    savedCard({ id: 'A', news: [{ title: 'Shalimar Paints names CEO and CFO', org: 'Shalimar Paints', date: '2026-12-01' }] });
    sameSays = (p) => /Shalimar Paints names CEO and CFO/.test(p);
    // 21 days later: the week rule does not join card A; the old rule's AI says "different event" -> new card, saved
    const r = await saveSignal(input({ title: 'Shalimar Paints appoints Souvik Sengupta as CFO', org: 'Shalimar Paints', date: '2026-12-22' }));
    return (['created', 'enriched'].includes(r.status)) || r;
  });

  await check('the card it joins is not asked about twice (the same saved news is compared once, not again in the old check)', async () => {
    reset();
    savedCard({ id: 'A', news: [{ title: 'JSW Dulux appoints CFO', org: 'JSW Dulux', date: '2026-12-15' }] });
    const r = await saveSignal(input({ title: 'JSW Dulux appoints CBO', org: 'JSW Dulux', date: '2026-12-16', object: 'chief business officer' }));
    return (r.status === 'enriched' && sameAsked === 1) || { r, sameAsked };
  });

  await check('at most 3 repeat questions per news (5 news of the same company in 45 days)', async () => {
    reset();
    for (let i = 1; i <= 5; i++) savedCard({ id: `C${i}`, news: [{ title: `AkzoNobel news ${i}`, org: 'AkzoNobel', date: `2026-11-0${i}` }] });
    const r = await saveSignal(input({ title: 'AkzoNobel new thing', org: 'AkzoNobel', date: '2026-12-01' }));
    return (r.status !== 'duplicate' && sameAsked === 3) || { r, sameAsked };
  });

  await check('closest date asked first: the repeat 10 days away is found even with 4 older same-company news (only 3 questions)', async () => {
    reset();
    for (let i = 1; i <= 4; i++) savedCard({ id: `C${i}`, news: [{ title: `AkzoNobel old ${i}`, org: 'AkzoNobel', date: `2026-11-1${i}` }] });
    savedCard({ id: 'NEAR', country: 'Global', news: [{ title: 'AkzoNobel agrees Axalta merger', org: 'AkzoNobel', date: '2026-11-30' }] });   // 10 days away (no week card) and the old rule's AI says no: only the repeat check can find it
    sameSays = (p) => /Axalta merger/.test(p);
    const r = await saveSignal(input({ title: 'AkzoNobel agrees takeover of Axalta', org: 'AkzoNobel', date: '2026-12-10' }));
    return (r.status === 'duplicate') || { r, sameAsked };
  });

  await check('the repeat check cannot be read (database error) -> the news is saved as before, never lost', async () => {
    reset();
    savedCard({ id: 'A', news: [{ title: 'Shalimar Paints names CFO', org: 'Shalimar Paints', date: '2026-12-17' }] });
    let reads = 0;
    const origFrom = sb.from;
    sb.from = (n) => { const q = origFrom(n); if (n === T.SIGNALS) { const sel = q.select; q.select = (...a) => { reads += 1; if (reads === 1) failOn[`${T.SIGNALS}:select`] = 'boom'; else delete failOn[`${T.SIGNALS}:select`]; return sel(...a); }; } return q; };
    const r = await saveSignal(input({ title: 'Indigo Paints names CFO', org: 'Indigo Paints', date: '2026-12-18' }));
    sb.from = origFrom;
    return (['created', 'enriched'].includes(r.status)) || r;
  });

  await check('two copies of the same news arriving at the same moment: the second is dropped (saved one at a time, then the repeat check sees the first)', async () => {
    reset();
    sameSays = () => true;
    const [a, b] = await Promise.all([
      saveSignal(input({ title: 'Lankem completes Lanka Paints acquisition', org: 'Lankem Ceylon', date: '2026-12-22', object: 'acquisition of Lanka Paints' })),
      saveSignal(input({ title: 'Lankem Ceylon acquires Lanka Paints', org: 'Lankem Ceylon', date: '2026-12-22', object: 'acquisition of Lanka Paints' })),
    ]);
    return (a.status === 'created' && b.status === 'duplicate' && rows(T.CARDS).length === 1) || { a, b, cards: rows(T.CARDS).length };
  });

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
