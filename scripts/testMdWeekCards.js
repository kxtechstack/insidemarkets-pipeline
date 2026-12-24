/**
 * scripts/testMdWeekCards.js
 *
 * 25 Dec (Govind, IM review 19 Dec, Market Dynamics "CEO/CXO appointments": "Repeat signals, not combined
 * also. These are 1-2 days recent data so can be combined. Last one week etc we should combine. More than
 * that we can put as diff signal"): the WEEK rule in modules/marketDynamics/matchCard.js.
 * A new signal joins a card of the same signal (sub-category) and the same market when the card, with the
 * new signal, still covers 7 days or less. Otherwise the old rule (AI: same event as the seed) runs as before.
 *
 * Fake database, fake meaning model, fake AI: nothing real is read or written, no AI credit.
 *
 *   node scripts/testMdWeekCards.js
 */
'use strict';
const path = require('path');
const Module = require('module');

process.env.SUPABASE_URL = process.env.SUPABASE_URL || 'http://fake';
process.env.SUPABASE_KEY = process.env.SUPABASE_KEY || 'fake';

// ── fakes ────────────────────────────────────────────────────────────────
const db = { market_insights: [], market_dynamics_signals: [] };
function query(name) {
  const filters = [];
  let lim = null;
  const q = {
    select() { return q; },
    eq(col, v) { filters.push((r) => r[col] === v); return q; },
    in(col, vs) { filters.push((r) => vs.includes(r[col])); return q; },
    gte(col, v) { filters.push((r) => String(r[col]) >= String(v)); return q; },
    lte(col, v) { filters.push((r) => String(r[col]) <= String(v)); return q; },
    limit(n) { lim = n; return q; },
    then(ok, bad) {
      let rows = (db[name] || []).filter((r) => filters.every((f) => f(r)));
      if (lim !== null) rows = rows.slice(0, lim);
      return Promise.resolve({ data: rows, error: null }).then(ok, bad);
    },
  };
  return q;
}
const fakeSupabase = { createClient: () => ({ from: (name) => query(name) }) };
let aiAsked = 0;
let aiSays = false;
const fakeAi = { askJson: async () => { aiAsked += 1; return { same: aiSays, reason: aiSays ? 'same event' : 'different event' }; } };
const fakePrompts = { getPrompt: async () => 'MATCH {{seed_title}} {{new_title}}', fillPrompt: (t) => t };
const fakeEmbed = { embedText: async () => [1, 0, 0] };   // every event key "close": the old rule asks the AI

const origLoad = Module._load;
Module._load = function load(request, parent, ...rest) {
  if (request === '@supabase/supabase-js') return fakeSupabase;
  if (parent && /marketDynamics/.test(parent.filename || '')) {
    if (request === './aiJson') return fakeAi;
    if (request === '../promptStore') return fakePrompts;
    if (request === '../customSources/embedText') return fakeEmbed;
  }
  return origLoad.call(this, request, parent, ...rest);
};

const MATCH = path.join(__dirname, '..', 'modules', 'marketDynamics', 'matchCard.js');
const fresh = () => { delete require.cache[require.resolve(MATCH)]; return require(MATCH); };

let pass = 0; let fail = 0;
async function check(name, fn) {
  try {
    const r = await fn();
    if (r === true) { pass += 1; console.log(`  ok   ${name}`); } else { fail += 1; console.log(`  FAIL ${name}\n       ${JSON.stringify(r).slice(0, 700)}`); }
  } catch (e) { fail += 1; console.log(`  FAIL ${name}\n       threw: ${e.stack}`); }
}

// ── data ─────────────────────────────────────────────────────────────────
const C = 'client-1';
const SIG = 'sig-cxo';
let n = 0;
function card({ signalId = SIG, first, latest = first, country = 'India', status = 'active', signals }) {
  n += 1;
  const id = `card${n}`;
  const rows = signals.map((s, i) => ({ id: `${id}-s${i}`, insight_id: id, created_at: `2026-12-0${i + 1}T00:00:00Z`, country, ...s }));
  db.market_dynamics_signals.push(...rows);
  const c = { id, client_id: C, signal_id: signalId, status, country, title: rows[0].signal_title, seed_signal_id: rows[0].id,
    first_signal_at: `${first}T00:00:00Z`, latest_signal_at: `${latest}T00:00:00Z`, last_enriched_at: `${latest}T00:00:00Z`, version: 1 };
  db.market_insights.push(c);
  return c;
}
const reset = () => { db.market_insights = []; db.market_dynamics_signals = []; aiAsked = 0; aiSays = false; delete process.env.MD2_WEEK_GROUP; delete process.env.MD2_WEEK_DAYS; };
const sig = (o) => ({ signal_title: o.title, organization: o.org, companies: o.companies || [], country: o.country || 'India', published_date: `${o.date}T00:00:00Z`, event_action: 'appoints', event_object: 'chief financial officer' });

(async () => {
  console.log('Market Dynamics: the week rule (same kind of news within 7 days -> one card)');

  await check('JSW Dulux appoints CFO (17 Dec) then Shalimar names CEO and CFO (18 Dec), same signal, India -> ONE card (same_week), no AI question', async () => {
    reset();
    const c = card({ first: '2026-12-17', signals: [{ signal_title: 'JSW Dulux appoints CFO and CBO', organization: 'JSW Dulux', published_date: '2026-12-17T00:00:00Z' }] });
    const r = await fresh().findCard(sig({ title: 'Shalimar Paints names CEO and CFO', org: 'Shalimar Paints', date: '2026-12-18' }), { clientId: C, signalId: SIG });
    return (r.card && r.card.id === c.id && r.match === 'same_week' && aiAsked === 0) || { r, aiAsked };
  });

  await check('the repeat of the same news 0 days later (JSW Dulux appoints Ritesh Bhansali CFO) joins that card too (saveCard then drops it as the same event)', async () => {
    reset();
    const c = card({ first: '2026-12-17', signals: [{ signal_title: 'JSW Dulux appoints CFO and CBO', organization: 'JSW Dulux', published_date: '2026-12-17T00:00:00Z' }] });
    const r = await fresh().findCard(sig({ title: 'JSW Dulux appoints Ritesh Bhansali CFO', org: 'JSW Dulux', date: '2026-12-17' }), { clientId: C, signalId: SIG });
    return (r.card && r.card.id === c.id && r.match === 'same_week' && /company already on the card/.test(r.reason)) || r;
  });

  await check('an older news of the same week (backfilled, 3 days BEFORE the card\'s first news) joins too', async () => {
    reset();
    const c = card({ first: '2026-12-17', latest: '2026-12-19', signals: [{ signal_title: 'A', organization: 'JSW Dulux', published_date: '2026-12-17T00:00:00Z' }] });
    const r = await fresh().findCard(sig({ title: 'Asian rival names CFO', org: 'Indigo Paints', date: '2026-12-14' }), { clientId: C, signalId: SIG });
    return (r.card && r.card.id === c.id && r.match === 'same_week') || r;
  });

  await check('an older news far before the card (card 17-20 Dec, news 11 Dec: would cover 9 days) -> not the week rule', async () => {
    reset();
    card({ first: '2026-12-17', latest: '2026-12-20', signals: [{ signal_title: 'A', organization: 'JSW Dulux', published_date: '2026-12-17T00:00:00Z' }] });
    const r = await fresh().findCard(sig({ title: 'B', org: 'Indigo Paints', date: '2026-12-11' }), { clientId: C, signalId: SIG });
    return (!r.card || r.match !== 'same_week') || r;
  });

  await check('must not change: news 9 days after the card -> NOT the week rule; the old rule asks the AI ("different event") -> new card', async () => {
    reset();
    card({ first: '2026-12-08', signals: [{ signal_title: 'JSW Dulux appoints CFO', organization: 'JSW Dulux', published_date: '2026-12-08T00:00:00Z' }] });
    const r = await fresh().findCard(sig({ title: 'Shalimar names CFO', org: 'Shalimar Paints', date: '2026-12-17' }), { clientId: C, signalId: SIG });
    return (!r.card && r.match === 'new' && aiAsked >= 1) || { r, aiAsked };
  });

  await check('a card already covering 6 days does not grow past 7: news 2 days after its newest -> not the week rule', async () => {
    reset();
    card({ first: '2026-12-10', latest: '2026-12-16', signals: [{ signal_title: 'X', organization: 'Berger Paints', published_date: '2026-12-10T00:00:00Z' }] });
    const r = await fresh().findCard(sig({ title: 'Y', org: 'Nippon Paint', date: '2026-12-18' }), { clientId: C, signalId: SIG });
    return (!r.card && aiAsked >= 1) || { r, aiAsked };
  });

  await check('different market (Bangladesh vs India), different company -> not joined by the week rule', async () => {
    reset();
    card({ first: '2026-12-17', signals: [{ signal_title: 'JSW Dulux appoints CFO', organization: 'JSW Dulux', published_date: '2026-12-17T00:00:00Z' }] });
    const r = await fresh().findCard(sig({ title: 'Berger Bangladesh names CEO', org: 'Berger Paints Bangladesh', country: 'Bangladesh', date: '2026-12-18' }), { clientId: C, signalId: SIG });
    return (!r.card || r.match !== 'same_week') || r;
  });

  await check('strict market (real data 25 Dec): an India news does NOT join a Global card, a Global news does NOT join an India card; Global joins Global', async () => {
    reset();
    card({ first: '2026-12-17', country: 'Global', signals: [{ signal_title: 'Axanzo names COO and CTO', organization: 'Axanzo', published_date: '2026-12-17T00:00:00Z' }] });
    const a = await fresh().findCard(sig({ title: 'JSW Dulux appoints CFO', org: 'JSW Dulux', date: '2026-12-18' }), { clientId: C, signalId: SIG });
    reset();
    card({ first: '2026-12-17', country: 'India', signals: [{ signal_title: 'JSW Dulux appoints CFO', organization: 'JSW Dulux', published_date: '2026-12-17T00:00:00Z' }] });
    const b = await fresh().findCard(sig({ title: 'Sudarshan agrees to acquire Heubach', org: 'Sudarshan', country: 'Global', date: '2026-12-18' }), { clientId: C, signalId: SIG });
    reset();
    const g = card({ first: '2026-12-15', country: 'Global', signals: [{ signal_title: 'INX names CEO', organization: 'INX', published_date: '2026-12-15T00:00:00Z' }] });
    const c = await fresh().findCard(sig({ title: 'Axanzo names COO', org: 'Axanzo', country: 'Global', date: '2026-12-16' }), { clientId: C, signalId: SIG });
    reset();
    const u = card({ first: '2026-12-15', country: 'Global', signals: [{ signal_title: 'INX names CEO', organization: 'INX', published_date: '2026-12-15T00:00:00Z' }] });
    const d = await fresh().findCard(sig({ title: 'Someone names CEO', org: 'Minnetonka maker', country: 'Unknown', date: '2026-12-16' }), { clientId: C, signalId: SIG });
    return ((!a.card || a.match !== 'same_week') && (!b.card || b.match !== 'same_week') && c.card && c.card.id === g.id && c.match === 'same_week' && d.card && d.card.id === u.id)
      || { a: a.match, b: b.match, c: c.match, d: d.match };
  });

  await check('must not change: another signal (sub-category) never joins, even the same day', async () => {
    reset();
    card({ signalId: 'sig-price', first: '2026-12-17', signals: [{ signal_title: 'Berger raises prices', organization: 'Berger Paints', published_date: '2026-12-17T00:00:00Z' }] });
    const r = await fresh().findCard(sig({ title: 'JSW Dulux appoints CFO', org: 'JSW Dulux', date: '2026-12-17' }), { clientId: C, signalId: SIG });
    return (!r.card && r.match === 'new') || r;
  });

  await check('two week cards: the one already naming the new signal\'s company first, then the newest', async () => {
    reset();
    card({ first: '2026-12-18', signals: [{ signal_title: 'Newest other', organization: 'Indigo Paints', published_date: '2026-12-18T00:00:00Z' }] });
    const mine = card({ first: '2026-12-16', signals: [{ signal_title: 'Shalimar CFO', organization: 'Shalimar Paints', published_date: '2026-12-16T00:00:00Z' }] });
    const r = await fresh().findCard(sig({ title: 'Shalimar names CEO', org: 'Shalimar Paints', date: '2026-12-19' }), { clientId: C, signalId: SIG });
    reset();
    const old = card({ first: '2026-12-15', signals: [{ signal_title: 'Older', organization: 'Indigo Paints', published_date: '2026-12-15T00:00:00Z' }] });
    const newer = card({ first: '2026-12-18', signals: [{ signal_title: 'Newer', organization: 'Berger Paints', published_date: '2026-12-18T00:00:00Z' }] });
    const r2 = await fresh().findCard(sig({ title: 'Nippon names CFO', org: 'Nippon Paint', date: '2026-12-19' }), { clientId: C, signalId: SIG });
    return (r.card && r.card.id === mine.id && r2.card && r2.card.id === newer.id && r2.card.id !== old.id) || { r: r.card && r.card.id, r2: r2.card && r2.card.id };
  });

  await check('must not change: MD2_WEEK_GROUP=off -> the old rule only (the AI decides, "different event" -> new card)', async () => {
    reset();
    process.env.MD2_WEEK_GROUP = 'off';
    card({ first: '2026-12-17', signals: [{ signal_title: 'JSW Dulux appoints CFO', organization: 'JSW Dulux', published_date: '2026-12-17T00:00:00Z' }] });
    const r = await fresh().findCard(sig({ title: 'Shalimar names CFO', org: 'Shalimar Paints', date: '2026-12-18' }), { clientId: C, signalId: SIG });
    return (!r.card && aiAsked >= 1) || { r, aiAsked };
  });

  await check('must not change: the old rule still joins the same deal months later when the AI says same event (week rule does not apply)', async () => {
    reset();
    aiSays = true;
    const c = card({ first: '2026-09-01', latest: '2026-09-01', signals: [{ signal_title: 'JSW agrees Akzo India deal', organization: 'JSW Paints', companies: ['Akzo Nobel India'], published_date: '2026-09-01T00:00:00Z' }] });
    const r = await fresh().findCard(sig({ title: 'JSW completes Akzo India deal', org: 'JSW Paints', date: '2026-12-01' }), { clientId: C, signalId: SIG });
    return (r.card && r.card.id === c.id && r.match === 'same_story' && aiAsked >= 1) || { r, aiAsked };
  });

  await check('MD2_WEEK_DAYS sets the window (3 days: news 5 days later is not joined)', async () => {
    reset();
    process.env.MD2_WEEK_DAYS = '3';
    card({ first: '2026-12-10', signals: [{ signal_title: 'X', organization: 'Berger Paints', published_date: '2026-12-10T00:00:00Z' }] });
    const r = await fresh().findCard(sig({ title: 'Y', org: 'Nippon Paint', date: '2026-12-15' }), { clientId: C, signalId: SIG });
    return (!r.card || r.match !== 'same_week') || r;
  });

  // ── saveCard.js: news of the same client and signal saved one at a time ──
  const SAVE = path.join(__dirname, '..', 'modules', 'marketDynamics', 'saveCard.js');
  let inside = 0; let most = 0; const order = [];
  const fakeMatch = { findCard: async (signal) => { inside += 1; most = Math.max(most, inside); order.push(`start ${signal.signal_title}`); await new Promise((ok) => setTimeout(ok, 30)); order.push(`end ${signal.signal_title}`); inside -= 1; return { card: null, match: 'new', reason: 'test' }; } };
  const fakeWrite = { writeCard: async () => null, companyKey: (x) => String(x || '').toLowerCase() };
  const loadSave = () => {
    delete require.cache[require.resolve(SAVE)];
    const prev = Module._load;
    Module._load = function load(request, parent, ...rest) {
      if (parent && /saveCard\.js$/.test(parent.filename || '')) {
        if (request === './matchCard') return fakeMatch;
        if (request === './writeCard') return fakeWrite;
      }
      return prev.call(this, request, parent, ...rest);
    };
    try { return require(SAVE); } finally { Module._load = prev; }
  };
  const input = (title, signalId, clientId = C) => ({ clientId, moduleId: 'm', industry: 'Paints', articleId: title, article: { title, url: `u-${title}`, publishedDate: '2026-12-22T00:00:00Z' },
    pick: { signal_title: title, summary: 's', organization: 'Lankem', country: 'Sri Lanka', signal: { id: signalId, name: 'M&A' }, dimension: { id: 'd', name: 'Industry' }, companies: [] } });

  await check('two news of the SAME client and signal at the same moment (Lankem x2, 1 second apart) are saved one after the other, never side by side', async () => {
    inside = 0; most = 0; order.length = 0;
    const sv = loadSave();
    await Promise.all([sv.saveSignal(input('Lankem acquires Lanka Paints', 'sig-ma')), sv.saveSignal(input('Lankem acquires Koggala facility', 'sig-ma'))]);
    return (most === 1 && order.join('|') === 'start Lankem acquires Lanka Paints|end Lankem acquires Lanka Paints|start Lankem acquires Koggala facility|end Lankem acquires Koggala facility') || { most, order };
  });

  await check('must not change: another signal, or another client, still runs side by side', async () => {
    inside = 0; most = 0; order.length = 0;
    const sv = loadSave();
    await Promise.all([sv.saveSignal(input('A', 'sig-ma')), sv.saveSignal(input('B', 'sig-pe')), sv.saveSignal(input('C', 'sig-ma', 'client-2'))]);
    return most === 3 || { most, order };
  });

  await check('a save that fails (throws) never blocks the next one of the same signal', async () => {
    const sv = loadSave();
    const first = sv.oneAtATime('k', async () => { throw new Error('boom'); });
    const second = sv.oneAtATime('k', async () => 'second ran');
    let firstFailed = false;
    try { await first; } catch (e) { firstFailed = /boom/.test(e.message); }
    return (firstFailed && (await second) === 'second ran') || { firstFailed };
  });

  console.log(`\nMarket Dynamics week rule: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
