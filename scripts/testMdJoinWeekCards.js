/**
 * scripts/testMdJoinWeekCards.js
 *
 * Tests scripts/mdJoinWeekCards.js (one-time join of OLDER Market Dynamics cards with the week rule).
 * Fake database (it deletes a card's news and versions with the card, like the real one: ON DELETE CASCADE),
 * fake AI: nothing real is read or written, no AI credit.
 *
 *   node scripts/testMdJoinWeekCards.js
 */
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('module');

process.env.SUPABASE_URL = process.env.SUPABASE_URL || 'http://fake';
process.env.SUPABASE_KEY = process.env.SUPABASE_KEY || 'fake';

// ── fake database ─────────────────────────────────────────────────────────
let db = {};
let failOn = {};     // 'table:op' -> error message
let after = {};      // 'table:op' -> function run after that op
const T = { CARDS: 'market_insights', SIGNALS: 'market_dynamics_signals', VERSIONS: 'md_card_versions', TAGS: 'md_signal_tags' };
const rows = (name) => (db[name] = db[name] || []);
function query(name) {
  let op = 'select'; let payload = null; let back = false; let rng = null; let lim = null; let orderCol = null;
  const filters = [];
  const q = {
    select() { if (op !== 'select') back = true; return q; },
    eq(c, v) { filters.push((r) => r[c] === v); return q; },
    is(c, v) { filters.push((r) => (r[c] === undefined ? null : r[c]) === v); return q; },
    in(c, vs) { filters.push((r) => vs.includes(r[c])); return q; },
    gt(c, v) { filters.push((r) => r[c] > v); return q; },
    gte(c, v) { filters.push((r) => String(r[c]) >= String(v)); return q; },
    lte(c, v) { filters.push((r) => String(r[c]) <= String(v)); return q; },
    order(c) { orderCol = c; return q; },
    range(a, b) { rng = [a, b]; return q; },
    limit(n) { lim = n; return q; },
    update(f) { op = 'update'; payload = f; return q; },
    delete() { op = 'delete'; return q; },
    insert(r) { op = 'insert'; payload = r; return q; },
    upsert(r) { op = 'upsert'; payload = r; return q; },
    then(ok, bad) { return Promise.resolve(run()).then(ok, bad); },
  };
  const hit = (r) => filters.every((f) => f(r));
  function run() {
    const key = `${name}:${op}`;
    if (failOn[key]) return { data: null, error: { message: failOn[key] } };
    let res;
    if (op === 'select') {
      let out = rows(name).filter(hit).map((r) => ({ ...r }));
      if (orderCol) out.sort((a, b) => String(a[orderCol]).localeCompare(String(b[orderCol])));
      if (rng) out = out.slice(rng[0], rng[1] + 1);
      if (lim !== null) out = out.slice(0, lim);
      res = { data: out, error: null };
    } else if (op === 'update') {
      const changed = rows(name).filter(hit);
      changed.forEach((r) => Object.assign(r, payload));
      res = { data: back ? changed.map((r) => ({ ...r })) : null, error: null };
    } else if (op === 'delete') {
      const gone = rows(name).filter(hit);
      db[name] = rows(name).filter((r) => !hit(r));
      if (name === T.CARDS) {   // ON DELETE CASCADE, like the real database
        const ids = gone.map((r) => r.id);
        db[T.SIGNALS] = rows(T.SIGNALS).filter((s) => !ids.includes(s.insight_id));
        db[T.VERSIONS] = rows(T.VERSIONS).filter((v) => !ids.includes(v.card_id));
      }
      res = { data: back ? gone : null, error: null };
    } else {
      const list = Array.isArray(payload) ? payload : [payload];
      for (const r of list) {
        const at = rows(name).findIndex((x) => x.id === r.id && r.id !== undefined);
        if (op === 'upsert' && at >= 0) rows(name)[at] = { ...r };
        else rows(name).push({ id: r.id || `${name}-${rows(name).length + 1}`, ...r });
      }
      res = { data: null, error: null };
    }
    if (after[key]) after[key]();
    return res;
  }
  return q;
}
const sb = { from: (name) => query(name), schema: () => ({ from: (name) => query(`admin.${name}`) }) };

// fake AI for the real card writer (modules/marketDynamics/writeCard.js)
let writerGot = null;
let writerSays = { title: 'Joined card', summary: 'All the news of the week.', short_summary: 'Week', business_impact: ['x'], country: 'India' };
const origLoad = Module._load;
Module._load = function load(request, parent, ...rest) {
  if (request === '@supabase/supabase-js') return { createClient: () => sb };
  if (parent && /marketDynamics/.test(parent.filename || '')) {
    if (request === './aiJson') return { askJson: async (prompt) => { writerGot = prompt; return writerSays; } };
    if (request === '../customSources/embedText') return { embedText: async () => [1, 0, 0] };   // not used by the join
    if (request === '../promptStore') return { getPrompt: async () => 'WRITE {{signals}} FACTS {{facts}}', fillPrompt: (t, v) => t.replace('{{signals}}', v.signals || '').replace('{{facts}}', v.facts || '') };
  }
  return origLoad.call(this, request, parent, ...rest);
};

const J = require('./mdJoinWeekCards');
const { writeCard } = require('../modules/marketDynamics/writeCard');
const importance = async () => ({ impact_level: 'High', impact_reason: 'test' });
const deps = { writeCard, importance, industry: 'Paints', dimensionName: 'Leadership', signalName: 'CXO appointments' };

let pass = 0; let fail = 0;
async function check(name, fn) {
  try {
    const r = await fn();
    if (r === true) { pass += 1; console.log(`  ok   ${name}`); } else { fail += 1; console.log(`  FAIL ${name}\n       ${JSON.stringify(r).slice(0, 700)}`); }
  } catch (e) { fail += 1; console.log(`  FAIL ${name}\n       threw: ${e.stack}`); }
}

// ── data ─────────────────────────────────────────────────────────────────
let n = 0;
function card({ client = 'c1', signal = 'cxo', news, version = 1 }) {
  n += 1;
  const id = `card${String(n).padStart(3, '0')}`;
  const sigs = news.map((s, i) => ({
    id: `${id}-n${i}`, insight_id: id, client_id: client, signal_id: signal, created_at: `${s.date}T0${i}:00:00Z`,
    signal_title: s.title || `${s.org} news`, summary: `${s.org} did something`, organization: s.org, companies: s.companies || [],
    country: s.country === undefined ? 'India' : s.country, published_date: `${s.date}T00:00:00Z`,
  }));
  rows(T.SIGNALS).push(...sigs);
  const dates = sigs.map((s) => s.published_date).sort();
  const c = {
    id, client_id: client, signal_id: signal, submodule_id: 'dim1', category: 'Leadership', status: 'active', version,
    title: sigs[0] ? sigs[0].signal_title : 'empty', country: sigs[0] ? sigs[0].country : 'Global', seed_signal_id: sigs[0] ? sigs[0].id : null,
    first_signal_at: dates[0] || null, latest_signal_at: dates[dates.length - 1] || null, created_at: dates[0] || '2026-12-01', signal_count: sigs.length,
  };
  rows(T.CARDS).push(c);
  rows(T.VERSIONS).push({ id: `v-${id}-1`, card_id: id, version: 1, reason: 'created' });
  return c;
}
const reset = () => { db = {}; failOn = {}; after = {}; n = 0; writerGot = null; writerSays = { title: 'Joined card', summary: 'All the news of the week.', short_summary: 'Week', business_impact: ['x'], country: 'India' }; };
const plan = async () => (await J.planAll(sb, T, null)).groups;
const ids = (g) => g.cards.map((c) => c.id);
const snapshot = () => JSON.stringify(db);

(async () => {
  console.log('Market Dynamics: one-time join of older cards (week rule)');

  // ── planning ──
  await check('real case: JSW Dulux x3 (17 Dec) + Shalimar x2 (18-19 Dec), India, same signal -> ONE group of 5, the oldest kept', async () => {
    reset();
    const a = card({ news: [{ org: 'JSW Dulux', date: '2026-12-17' }] });
    card({ news: [{ org: 'JSW Dulux', date: '2026-12-17' }] });
    card({ news: [{ org: 'JSW Dulux', date: '2026-12-18' }] });
    card({ news: [{ org: 'Shalimar Paints', date: '2026-12-18' }] });
    card({ news: [{ org: 'Shalimar Paints', date: '2026-12-19' }] });
    const g = await plan();
    return (g.length === 1 && g[0].cards.length === 5 && g[0].keep.id === a.id) || g.map(ids);
  });

  await check('real case: Global news 10-16 Dec (Valence, INX, Nippon, Axanzo) -> one Global group, separate from an India card of the same week', async () => {
    reset();
    card({ news: [{ org: 'Valence', date: '2026-12-10', country: 'Global' }] });
    card({ news: [{ org: 'INX', date: '2026-12-12', country: 'Global' }] });
    card({ news: [{ org: 'Nippon', date: '2026-12-14', country: '' }] });
    card({ news: [{ org: 'Axanzo', date: '2026-12-16', country: 'Global' }] });
    const india = card({ news: [{ org: 'Berger Paints', date: '2026-12-13' }] });
    const g = await plan();
    return (g.length === 1 && g[0].cards.length === 4 && !ids(g[0]).includes(india.id)) || g.map(ids);
  });

  await check('strict market: an India card and a Bangladesh card of the same week, different companies -> not joined', async () => {
    reset();
    card({ news: [{ org: 'JSW Dulux', date: '2026-12-17' }] });
    card({ news: [{ org: 'Berger Bangladesh', date: '2026-12-18', country: 'Bangladesh' }] });
    return (await plan()).length === 0 || 'joined';
  });

  await check('same company in another market (story) -> joined, like the live rule', async () => {
    reset();
    card({ news: [{ org: 'JSW Dulux', date: '2026-12-17' }] });
    card({ news: [{ org: 'JSW Dulux', date: '2026-12-18', country: 'Global' }] });
    const g = await plan();
    return (g.length === 1 && g[0].cards.length === 2) || g.map(ids);
  });

  await check('a joining card with one news in another market and no shared company -> the whole card is not joined', async () => {
    reset();
    card({ news: [{ org: 'JSW Dulux', date: '2026-12-17' }] });
    card({ news: [{ org: 'Indigo Paints', date: '2026-12-18' }, { org: 'Brillux', date: '2026-12-18', country: 'Germany' }] });
    return (await plan()).length === 0 || 'joined';
  });

  await check('another signal (sub-category) or another client in the same week -> never joined', async () => {
    reset();
    card({ news: [{ org: 'JSW Dulux', date: '2026-12-17' }] });
    card({ signal: 'mna', news: [{ org: 'Shalimar Paints', date: '2026-12-17' }] });
    card({ client: 'c2', news: [{ org: 'Kansai', date: '2026-12-17' }] });
    return (await plan()).length === 0 || 'joined';
  });

  await check('week cap: cards on 1, 5 and 9 Dec -> 1+5 joined (4 days), 9 Dec stays alone (would cover 8 days)', async () => {
    reset();
    const a = card({ news: [{ org: 'A Paints', date: '2026-12-01' }] });
    const b = card({ news: [{ org: 'B Paints', date: '2026-12-05' }] });
    const c = card({ news: [{ org: 'C Paints', date: '2026-12-09' }] });
    const g = await plan();
    return (g.length === 1 && ids(g[0]).join() === [a.id, b.id].join() && !ids(g[0]).includes(c.id)) || g.map(ids);
  });

  await check('must not change: cards 9 days apart -> not joined', async () => {
    reset();
    card({ news: [{ org: 'A Paints', date: '2026-12-01' }] });
    card({ news: [{ org: 'B Paints', date: '2026-12-10' }] });
    return (await plan()).length === 0 || 'joined';
  });

  await check('must not change: a card already covering 20 days (old story rule) is never joined with anything', async () => {
    reset();
    card({ news: [{ org: 'A Paints', date: '2026-11-25' }, { org: 'A Paints', date: '2026-12-15' }] });
    card({ news: [{ org: 'B Paints', date: '2026-12-15' }] });
    return (await plan()).length === 0 || 'joined';
  });

  await check('a card with no news is never touched; single cards -> nothing to do', async () => {
    reset();
    card({ news: [] });
    card({ news: [{ org: 'A Paints', date: '2026-12-01' }] });
    return (await plan()).length === 0 || 'joined';
  });

  await check('archived cards are not read (only active / fading, like the live rule)', async () => {
    reset();
    card({ news: [{ org: 'A Paints', date: '2026-12-01' }] });
    const b = card({ news: [{ org: 'B Paints', date: '2026-12-02' }] });
    b.status = 'archived';
    return (await plan()).length === 0 || 'joined';
  });

  // ── joining ──
  async function fiveCards() {
    reset();
    card({ news: [{ org: 'JSW Dulux', date: '2026-12-17' }] });
    card({ news: [{ org: 'JSW Dulux', date: '2026-12-17' }] });
    card({ news: [{ org: 'JSW Dulux', date: '2026-12-18' }, { org: 'JSW Dulux', date: '2026-12-18' }] });
    card({ news: [{ org: 'Shalimar Paints', date: '2026-12-19' }] });
    rows('user_bookmarks').push({ id: 'b1', user_id: 'u1', client_id: 'c1', module: 'market', item_type: 'card', item_id: 'card002' });
    rows('user_bookmarks').push({ id: 'b2', user_id: 'u1', client_id: 'c1', module: 'policy', item_type: 'signal', item_id: 'card002' });
    return (await plan())[0];
  }

  await check('join: all 5 news on the kept card, NO news lost, card written from all 5, version +1, emptied cards deleted', async () => {
    const g = await fiveCards();
    const r = await J.joinGroup(sb, T, g, deps);
    const keep = rows(T.CARDS).find((c) => c.id === 'card001');
    const onKeep = rows(T.SIGNALS).filter((s) => s.insight_id === 'card001').length;
    return (r.ok && rows(T.CARDS).length === 1 && rows(T.SIGNALS).length === 5 && onKeep === 5 && keep.signal_count === 5
      && keep.version === 2 && keep.title === 'Joined card' && keep.relevance_level === 'High'
      && keep.first_signal_at.startsWith('2026-12-17') && keep.latest_signal_at.startsWith('2026-12-19')
      && /Shalimar/.test(writerGot) && /Number of signals: 5/.test(writerGot)) || { r, cards: rows(T.CARDS).length, signals: rows(T.SIGNALS).length, keep };
  });

  await check('join: a version 2 of the kept card is saved; the market bookmark moves to the kept card, a bookmark of another tab is not touched', async () => {
    const g = await fiveCards();
    await J.joinGroup(sb, T, g, deps);
    const v = rows(T.VERSIONS).find((x) => x.card_id === 'card001' && x.version === 2);
    const b1 = rows('user_bookmarks').find((b) => b.id === 'b1');
    const b2 = rows('user_bookmarks').find((b) => b.id === 'b2');
    return (v && v.card.signal_ids.length === 5 && b1.item_id === 'card001' && b2.item_id === 'card002') || { v, b1, b2 };
  });

  await check('card writer gives no answer -> NOTHING changed', async () => {
    const g = await fiveCards();
    const before = snapshot();
    writerSays = null;
    const r = await J.joinGroup(sb, T, g, deps);
    return (!r.ok && snapshot() === before) || r;
  });

  await check('a card changed since the plan (a new MD run) -> group skipped, NOTHING changed', async () => {
    const g = await fiveCards();
    rows(T.CARDS).find((c) => c.id === 'card003').version = 5;
    const before = snapshot();
    const r = await J.joinGroup(sb, T, g, deps);
    return (!r.ok && /changed since the plan/.test(r.why) && snapshot() === before) || r;
  });

  await check('moving the news fails -> NOTHING changed', async () => {
    const g = await fiveCards();
    const before = snapshot();
    failOn[`${T.SIGNALS}:update`] = 'boom';
    const r = await J.joinGroup(sb, T, g, deps);
    return (!r.ok && snapshot() === before) || r;
  });

  await check('saving the kept card fails -> the news are put back on their own cards, no card deleted, no news lost', async () => {
    const g = await fiveCards();
    const before = JSON.stringify(rows(T.SIGNALS).map((s) => [s.id, s.insight_id]));
    failOn[`${T.CARDS}:update`] = 'boom';
    const r = await J.joinGroup(sb, T, g, deps);
    return (!r.ok && /put back/.test(r.why) && rows(T.CARDS).length === 4
      && JSON.stringify(rows(T.SIGNALS).map((s) => [s.id, s.insight_id])) === before) || r;
  });

  await check('a news arrives on a joining card during the join -> that card is NOT deleted (its news is not lost)', async () => {
    const g = await fiveCards();
    after[`${T.VERSIONS}:insert`] = () => { rows(T.SIGNALS).push({ id: 'late', insight_id: 'card004', published_date: '2026-12-19T00:00:00Z' }); };
    const r = await J.joinGroup(sb, T, g, deps);
    return (r.ok && rows(T.CARDS).some((c) => c.id === 'card004') && rows(T.SIGNALS).some((s) => s.id === 'late') && /arrived meanwhile/.test(r.why)) || r;
  });

  await check('an older card with no version number is still joined', async () => {
    reset();
    card({ news: [{ org: 'A Paints', date: '2026-12-01' }], version: null });
    card({ news: [{ org: 'B Paints', date: '2026-12-02' }], version: null });
    const g = (await plan())[0];
    const r = await J.joinGroup(sb, T, g, deps);
    return (r.ok && rows(T.CARDS).length === 1 && rows(T.CARDS)[0].version === 1 && rows(T.SIGNALS).length === 2) || r;
  });

  // ── backup + undo ──
  await check('backup -> join -> undo: cards, news, versions and bookmarks are exactly as before', async () => {
    const g = await fiveCards();
    const { byCard } = await J.planAll(sb, T, null);
    const before = JSON.stringify({ c: [...rows(T.CARDS)].sort((a, b) => a.id.localeCompare(b.id)), s: rows(T.SIGNALS), v: [...rows(T.VERSIONS)].sort((a, b) => a.id.localeCompare(b.id)), b: rows('user_bookmarks') });
    const file = path.join(os.tmpdir(), `mdJoinTest-${Date.now()}.json`);
    const backup = await J.makeBackup(sb, T, [g], byCard, file);
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    await J.joinGroup(sb, T, g, deps);
    const joinedCount = rows(T.CARDS).length;
    await J.undo(sb, T, saved);
    const sortS = (l) => [...l].sort((a, b) => a.id.localeCompare(b.id));
    const now = JSON.stringify({ c: sortS(rows(T.CARDS)), s: sortS(rows(T.SIGNALS)), v: sortS(rows(T.VERSIONS)), b: rows('user_bookmarks') });
    const beforeSorted = JSON.stringify((() => { const o = JSON.parse(before); o.s = sortS(o.s); return o; })());
    fs.unlinkSync(file);
    return (joinedCount === 1 && backup.groups[0].bookmarks.length === 1 && saved.groups[0].signals.length === 5 && now === beforeSorted) || { joinedCount, now: now.slice(0, 300), before: beforeSorted.slice(0, 300) };
  });

  await check('the backup holds every card, news, version and the market bookmark of the group', async () => {
    const g = await fiveCards();
    const { byCard } = await J.planAll(sb, T, null);
    const file = path.join(os.tmpdir(), `mdJoinTest2-${Date.now()}.json`);
    const b = await J.makeBackup(sb, T, [g], byCard, file);
    fs.unlinkSync(file);
    const x = b.groups[0];
    return (x.keep_id === 'card001' && x.cards.length === 4 && x.signals.length === 5 && x.versions.length === 4 && x.bookmarks.map((y) => y.id).join() === 'b1') || x;
  });

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
