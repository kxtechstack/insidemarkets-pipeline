/**
 * scripts/testBookmarks.js
 *
 * Tests for modules/bookmarks (no database, no network: a fake store in memory and
 * fake logins). Runs the real routes on a local port.
 *
 *   node scripts/testBookmarks.js
 */

'use strict';

const crypto = require('crypto');
const express = require('express');
const { registerBookmarksRoute } = require('../modules/bookmarks/route');
const { useBookmarkStore } = require('../modules/bookmarks/bookmarks');
const { useAccessStore, useAccessSettings } = require('../modules/dynamicRag/chatAccess');

let passed = 0; let failed = 0;
function ok(cond, name, extra) {
  if (cond) { passed++; console.log(`  ✓ ${name}`); } else { failed++; console.log(`  ✗ ${name}${extra !== undefined ? ` -> ${JSON.stringify(extra).slice(0, 400)}` : ''}`); }
}
const uuid = () => crypto.randomUUID();

// ── Fake clients, users and logins ───────────────────────────────────────
const C1 = uuid(); const C2 = uuid();
const A = uuid(); const B = uuid(); const X = uuid();       // A, B in client 1; X in client 2
const users = [
  { id: A, client_id: C1, email: 'a@one.com', is_active: true },
  { id: B, client_id: C1, email: 'b@one.com', is_active: true },
  { id: X, client_id: C2, email: 'x@two.com', is_active: true },
  { id: uuid(), client_id: C1, email: 'two@both.com', is_active: true },
  { id: uuid(), client_id: C2, email: 'two@both.com', is_active: true },
];
const tokens = { tA: 'a@one.com', tB: 'b@one.com', tX: 'x@two.com', tBoth: 'two@both.com' };
useAccessSettings({ on: false, key: '' });
useAccessStore({
  async userOfToken(t) { return tokens[t] ? { email: tokens[t] } : null; },
  async usersByEmail(e) { return users.filter((u) => u.email === e); },
});

// ── Fake database ────────────────────────────────────────────────────────
const P1 = uuid(); const P2 = uuid(); const P3 = uuid();    // policy: P1, P3 client 1, P2 client 2
const S1 = uuid(); const M1 = uuid(); const T1 = uuid(); const K1 = uuid(); const V1 = uuid(); const V2 = uuid();
const tables = {
  policy_signals: [
    { id: P1, client_id: C1, signal_title: 'New paint VOC limits', summary: 'The rule sets lower limits.', category: 'Regulation', impact_level: 'High', chat_text: 'long text for the chat', embedding: [1, 2] },
    { id: P2, client_id: C2, signal_title: 'Other client rule', summary: 'x', impact_level: 'Low' },
    { id: P3, client_id: C1, signal_title: 'Second rule', summary: 'y', impact_level: 'Medium' },
  ],
  sustainability_signals: [{ id: S1, client_id: C1, signal_title: 'Water reuse target', summary: 'Plants must reuse water.', category: 'Water', impact_level: 'Medium' }],
  market_insights: [{ id: M1, client_id: C1, title: 'Brands cut prices', summary: 'Three brands cut prices.', category: 'Pricing' }],
  market_insights_live: [{ id: M1, client_id: C1, relevance_level_live: 'Critical' }],
  trend_clusters: [{ id: T1, client_id: C1, name: 'Refill packs', status: 'active' }],
  trend_snapshots_latest: [{ id: uuid(), trend_id: T1, write_up: { summary: 'Refill packs are growing.', impact: 'High' } }],
  competitor_changes: [{ id: K1, client_id: C1, title: 'Rival opens plant', summary: 'A new plant in Pune.', category: 'Expansion' }],
  competitor_changes_live: [],
  vom_posts: [
    { id: V1, client_id: C1, title: 'Analyst view', body: '<p>Prices <b>will</b> rise.</p>', status: 'published' },
    { id: V2, client_id: C1, title: 'Draft view', body: '<p>Not ready</p>', status: 'draft' },
  ],
  user_bookmarks: [],
};
const brokenTables = new Set();
let raceOnce = false;
const fakeStore = {
  async readItems(table, key, ids) {
    if (brokenTables.has(table)) throw new Error('db down');
    return (tables[table] || []).filter((r) => ids.includes(String(r[key])));
  },
  async listBookmarks(userId, clientId, module) {
    return tables.user_bookmarks.filter((b) => b.user_id === userId && b.client_id === clientId && (!module || b.module === module))
      .sort((a, b) => (a.created_at < b.created_at ? 1 : -1));
  },
  async findBookmark(userId, clientId, module, itemType, itemId) {
    return tables.user_bookmarks.find((b) => b.user_id === userId && b.client_id === clientId && b.module === module && b.item_type === itemType && b.item_id === itemId) || null;
  },
  async bookmarkById(userId, clientId, id) {
    return tables.user_bookmarks.find((b) => b.id === id && b.user_id === userId && b.client_id === clientId) || null;
  },
  async insertBookmark(row) {
    if (raceOnce) {             // another click saved it a moment before
      raceOnce = false;
      tables.user_bookmarks.push({ ...row, id: uuid(), created_at: new Date().toISOString(), updated_at: new Date().toISOString() });
      const e = new Error('duplicate'); e.dbCode = '23505'; throw e;
    }
    if (row.item_id && tables.user_bookmarks.some((b) => b.user_id === row.user_id && b.module === row.module && b.item_type === row.item_type && b.item_id === row.item_id)) {
      const e = new Error('duplicate'); e.dbCode = '23505'; throw e;
    }
    const full = { ...row, id: uuid(), created_at: new Date(Date.now() + tables.user_bookmarks.length).toISOString(), updated_at: new Date().toISOString() };
    tables.user_bookmarks.push(full);
    return full;
  },
  async updateBookmark(userId, clientId, id, changes) {
    const b = tables.user_bookmarks.find((r) => r.id === id && r.user_id === userId && r.client_id === clientId);
    Object.assign(b, changes);
    return b;
  },
  async deleteBookmarks(userId, clientId, ids) {
    tables.user_bookmarks = tables.user_bookmarks.filter((b) => !(ids.includes(b.id) && b.user_id === userId && b.client_id === clientId));
  },
};
useBookmarkStore(fakeStore);

// ── Calling the real routes ──────────────────────────────────────────────
let base = '';
async function call(method, path, token, body) {
  const headers = { 'content-type': 'application/json' };
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await fetch(`${base}${path}`, { method, headers, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, body: await res.json() };
}
const mine = (u) => tables.user_bookmarks.filter((b) => b.user_id === u);

async function main() {
  const app = express();
  app.use(express.json());
  const quiet = console.log; console.log = () => {};
  registerBookmarksRoute(app);
  console.log = quiet;
  const server = app.listen(0);
  base = `http://127.0.0.1:${server.address().port}`;
  const warn = console.warn; console.warn = () => {};

  try {
    console.log('\nLogin');
    let r = await call('GET', '/bookmarks');
    ok(r.status === 401 && r.body.code === 'LOGIN_NEEDED', 'no token -> 401', r);
    r = await call('GET', '/bookmarks', 'bad');
    ok(r.status === 401, 'unknown token -> 401', r);
    r = await call('GET', '/bookmarks', 'tBoth');
    ok(r.status === 403 && r.body.code === 'MORE_THAN_ONE_WORKSPACE', 'one email in two clients -> 403', r);
    r = await call('POST', '/bookmarks?clientId=' + C2 + '&userId=' + X, 'tA', { module: 'policy', itemId: P2, clientId: C2, userId: X });
    ok(r.status === 404 && mine(X).length === 0, 'clientId / userId sent by the screen are ignored', r);

    console.log('\nSave');
    r = await call('POST', '/bookmarks', 'tA', { module: 'policy', itemId: P1 });
    ok(r.status === 200 && r.body.created === true && mine(A).length === 1, 'A saves a policy signal', r);
    ok(r.body.bookmark && r.body.bookmark.title === 'New paint VOC limits' && r.body.bookmark.tab === 'policy_risk_monitor', 'reply has title and tab', r.body.bookmark);
    r = await call('POST', '/bookmarks', 'tA', { module: 'policy', itemType: 'signal', itemId: P1 });
    ok(r.status === 200 && r.body.created === false && mine(A).length === 1, 'saving again keeps one row', r);
    r = await call('POST', '/bookmarks', 'tA', { module: 'policy', itemId: P2 });
    ok(r.status === 404 && r.body.code === 'ITEM_NOT_FOUND' && mine(A).length === 1, "another client's signal cannot be saved", r);
    r = await call('POST', '/bookmarks', 'tA', { module: 'policy', itemId: uuid() });
    ok(r.status === 404, 'an item that does not exist cannot be saved', r);
    r = await call('POST', '/bookmarks', 'tA', { module: 'policy', itemId: 'abc' });
    ok(r.status === 400 && r.body.code === 'BAD_ITEM', 'a bad id -> 400', r);
    for (const [m, t] of [['opp', undefined], ['find_opportunities', 'opportunity'], ['competitor', 'shift'], ['decision_intelligence', 'answer'], ['note', 'note'], ['', undefined]]) {
      r = await call('POST', '/bookmarks', 'tA', { module: m, itemType: t, itemId: P1 });
      ok(r.status === 400 && r.body.code === 'BAD_MODULE', `not bookmarkable: ${m || '(empty)'}${t ? `/${t}` : ''}`, r);
    }

    console.log('\nEvery module');
    r = await call('POST', '/bookmarks', 'tA', { module: 'sustainability', itemId: S1 });
    ok(r.status === 200 && r.body.bookmark.label === 'Sustainability Intelligence', 'sustainability signal', r);
    r = await call('POST', '/bookmarks', 'tA', { module: 'market', itemId: M1 });
    ok(r.status === 200 && r.body.bookmark.impact === 'Critical' && r.body.bookmark.tab === 'market_dynamics', 'market card (impact from the live view)', r.body.bookmark);
    r = await call('POST', '/bookmarks', 'tA', { module: 'outlook', itemId: T1 });
    ok(r.status === 200 && r.body.bookmark.summary === 'Refill packs are growing.' && r.body.bookmark.impact === 'High' && r.body.bookmark.title === 'Refill packs', 'outlook trend (summary and impact from the snapshot)', r.body.bookmark);
    ok(r.body.bookmark.item.id === T1 && r.body.bookmark.itemId === T1, 'item keeps its own id (not the snapshot row id)', r.body.bookmark.item);
    r = await call('POST', '/bookmarks', 'tA', { module: 'competitor', itemId: K1 });
    ok(r.status === 200 && r.body.bookmark.title === 'Rival opens plant' && r.body.bookmark.tab === 'competitive_radar', 'competitor card (no live row: base table)', r.body.bookmark);
    r = await call('POST', '/bookmarks', 'tA', { module: 'vom', itemId: V1 });
    ok(r.status === 200 && r.body.bookmark.summary === 'Prices will rise.', 'published Voice of Market post (summary as plain text)', r.body.bookmark);
    r = await call('POST', '/bookmarks', 'tA', { module: 'vom', itemId: V2 });
    ok(r.status === 404, 'a draft post cannot be saved', r);

    console.log('\nList');
    r = await call('GET', '/bookmarks', 'tA');
    ok(r.status === 200 && r.body.bookmarks.length === 6, 'A sees 6 bookmarks', r.body.bookmarks && r.body.bookmarks.length);
    ok(r.body.bookmarks[0].module === 'vom', 'newest first', r.body.bookmarks.map((b) => b.module));
    const pol = r.body.bookmarks.find((b) => b.module === 'policy');
    ok(pol && pol.item && pol.item.signal_title && !('chat_text' in pol.item) && !('embedding' in pol.item), 'item sent without internal columns', pol && pol.item);
    r = await call('GET', '/bookmarks?module=market', 'tA');
    ok(r.status === 200 && r.body.bookmarks.length === 1 && r.body.bookmarks[0].module === 'market', 'one module only', r.body);
    r = await call('GET', '/bookmarks?module=opp', 'tA');
    ok(r.status === 400, 'unknown module filter -> 400', r);
    r = await call('GET', '/bookmarks?idsOnly=1&module=policy', 'tA');
    ok(r.status === 200 && r.body.itemIds.length === 1 && r.body.itemIds[0].itemId === P1 && !r.body.bookmarks, 'idsOnly gives only ids', r.body);
    r = await call('GET', '/bookmarks/modules', 'tA');
    ok(r.status === 200 && r.body.modules.map((m) => m.module).join() === 'policy,sustainability,market,outlook,competitor,vom', 'module list', r.body);

    console.log('\nEach user sees only their own');
    r = await call('GET', '/bookmarks', 'tB');
    ok(r.status === 200 && r.body.bookmarks.length === 0, 'B (same client) sees none of A', r.body);
    const aPolicy = mine(A).find((b) => b.module === 'policy');
    r = await call('DELETE', `/bookmarks/${aPolicy.id}`, 'tB');
    ok(r.status === 200 && r.body.removed === false && mine(A).some((b) => b.id === aPolicy.id), "B cannot delete A's bookmark", r);
    r = await call('PUT', `/bookmarks/${aPolicy.id}/note`, 'tB', { note: 'hack' });
    ok(r.status === 404 && !aPolicy.note, "B cannot change A's note", r);
    r = await call('DELETE', '/bookmarks/item', 'tB', { module: 'policy', itemId: P1 });
    ok(r.status === 200 && r.body.removed === false && mine(A).some((b) => b.id === aPolicy.id), "B cannot remove A's bookmark by item", r);
    r = await call('POST', '/bookmarks', 'tB', { module: 'policy', itemId: P1 });
    ok(r.status === 200 && r.body.created === true && mine(B).length === 1 && mine(A).length === 6, 'B saves the same signal: own row', r);
    r = await call('GET', '/bookmarks', 'tX');
    ok(r.status === 200 && r.body.bookmarks.length === 0, 'X (other client) sees nothing', r.body);

    console.log('\nNotes');
    r = await call('PUT', `/bookmarks/${aPolicy.id}/note`, 'tA', { note: '<p onclick="steal()">Check <b>this</b></p><script>alert(1)</script><img src=x onerror=alert(1)>' });
    ok(r.status === 200 && aPolicy.note === '<p>Check <b>this</b></p>', 'note saved, unsafe parts removed', aPolicy.note);
    r = await call('POST', '/bookmarks', 'tA', { module: 'policy', itemId: P1, note: '<p>New note</p>' });
    ok(r.status === 200 && r.body.created === false && aPolicy.note === '<p>New note</p>' && r.body.bookmark.note === '<p>New note</p>', 'saving with a note updates the note', aPolicy.note);
    r = await call('POST', '/bookmarks', 'tA', { module: 'policy', itemId: P1 });
    ok(aPolicy.note === '<p>New note</p>', 'saving without a note keeps the note', aPolicy.note);
    r = await call('POST', '/bookmarks', 'tA', { module: 'policy', itemId: P3, note: '<p>  </p>' });
    ok(r.status === 200 && mine(A).find((b) => b.item_id === P3).note === null, 'a blank note is stored as no note', mine(A).find((b) => b.item_id === P3));
    r = await call('PUT', `/bookmarks/${aPolicy.id}/note`, 'tA', { note: '' });
    ok(r.status === 200 && aPolicy.note === null && mine(A).some((b) => b.id === aPolicy.id), 'empty note removes the note, keeps the bookmark', aPolicy);
    r = await call('PUT', `/bookmarks/${aPolicy.id}/note`, 'tA', { note: 'x'.repeat(20001) });
    ok(r.status === 400 && r.body.code === 'NOTE_TOO_LONG', 'too long note -> 400', r);
    r = await call('PUT', `/bookmarks/${aPolicy.id}/note`, 'tA', { note: { a: 1 } });
    ok(r.status === 400 && r.body.code === 'BAD_NOTE', 'a note that is not text -> 400', r);
    r = await call('POST', '/bookmarks/notes', 'tA', { note: '<p>Call the distributor. Then plan.</p>' });
    ok(r.status === 200 && r.body.bookmark.module === 'note' && r.body.bookmark.itemId === null && r.body.bookmark.title === 'Call the distributor.', 'general note added', r.body);
    const gen = r.body.bookmark.id;
    r = await call('POST', '/bookmarks/notes', 'tA', { note: '<p></p>' });
    ok(r.status === 400 && r.body.code === 'EMPTY_NOTE', 'empty general note -> 400', r);
    r = await call('GET', '/bookmarks?module=note', 'tA');
    ok(r.status === 200 && r.body.bookmarks.length === 1 && r.body.bookmarks[0].id === gen, 'general notes listed', r.body);
    r = await call('GET', '/bookmarks', 'tB');
    ok(!r.body.bookmarks.some((b) => b.id === gen), "B does not see A's general note", r.body);
    r = await call('PUT', `/bookmarks/${gen}/note`, 'tA', { note: '<p>Edited</p>' });
    ok(r.status === 200 && r.body.bookmark.note === '<p>Edited</p>', 'general note edited', r.body);
    r = await call('PUT', `/bookmarks/${gen}/note`, 'tA', { note: '' });
    ok(r.status === 200 && r.body.removed === true && !mine(A).some((b) => b.id === gen), 'emptying a general note removes it', r.body);

    console.log('\nRemove');
    r = await call('DELETE', '/bookmarks/item', 'tA', { module: 'sustainability', itemId: S1 });
    ok(r.status === 200 && r.body.removed === true && !mine(A).some((b) => b.module === 'sustainability'), 'remove by item (icon in a tab)', r);
    r = await call('DELETE', `/bookmarks/item?module=market&itemId=${M1}`, 'tA');
    ok(r.status === 200 && r.body.removed === true && !mine(A).some((b) => b.module === 'market'), 'remove by item, input in the address', r);
    const kRow = mine(A).find((b) => b.module === 'competitor');
    r = await call('DELETE', `/bookmarks/${kRow.id}`, 'tA');
    ok(r.status === 200 && r.body.removed === true && !mine(A).some((b) => b.id === kRow.id), 'remove by bookmark id (Bookmarks page)', r);
    r = await call('DELETE', '/bookmarks/not-an-id', 'tA');
    ok(r.status === 400, 'bad bookmark id -> 400', r);

    console.log('\nDeleted, hidden and unreadable items');
    tables.vom_posts.find((p) => p.id === V1).status = 'draft';
    r = await call('GET', '/bookmarks', 'tA');
    ok(!r.body.bookmarks.some((b) => b.module === 'vom') && mine(A).some((b) => b.module === 'vom'), 'unpublished post: hidden, bookmark kept', r.body.bookmarks.map((b) => b.module));
    tables.vom_posts.find((p) => p.id === V1).status = 'published';
    r = await call('GET', '/bookmarks', 'tA');
    ok(r.body.bookmarks.some((b) => b.module === 'vom'), 'published again: shown again', r.body.bookmarks.map((b) => b.module));
    brokenTables.add('trend_clusters');
    r = await call('GET', '/bookmarks', 'tA');
    ok(r.status === 200 && !r.body.bookmarks.some((b) => b.module === 'outlook') && mine(A).some((b) => b.module === 'outlook') && r.body.removed === 0, 'table cannot be read: not shown, nothing deleted', r.body);
    brokenTables.delete('trend_clusters');
    brokenTables.add('trend_snapshots_latest');
    r = await call('GET', '/bookmarks', 'tA');
    const o = r.body.bookmarks.find((b) => b.module === 'outlook');
    ok(o && o.title === 'Refill packs', 'extra table cannot be read: still shown from the main table', r.body.bookmarks.map((b) => b.module));
    brokenTables.delete('trend_snapshots_latest');
    tables.policy_signals = tables.policy_signals.filter((p) => p.id !== P3);
    r = await call('GET', '/bookmarks', 'tA');
    ok(r.body.removed === 1 && !mine(A).some((b) => b.item_id === P3) && mine(B).length === 1, 'deleted item: its bookmark removed (only this user)', r.body);
    brokenTables.add('policy_signals');
    r = await call('POST', '/bookmarks', 'tA', { module: 'policy', itemId: P1 });
    ok(r.status === 500 && r.body.code === 'SERVER_ERROR', 'save when the table cannot be read -> 500, no row', r);
    brokenTables.delete('policy_signals');

    console.log('\nTwo clicks at once');
    tables.user_bookmarks = tables.user_bookmarks.filter((b) => !(b.user_id === A && b.module === 'competitor'));
    raceOnce = true;
    r = await call('POST', '/bookmarks', 'tA', { module: 'competitor', itemId: K1 });
    ok(r.status === 200 && mine(A).filter((b) => b.module === 'competitor').length === 1, 'second save at the same moment: one row, no error', r);
  } finally {
    console.warn = warn;
    server.close();
  }
  console.log(`\nBookmarks: ${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
