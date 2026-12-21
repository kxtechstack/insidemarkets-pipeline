/**
 * scripts/testEmailNewOnly.js
 *
 * The daily email sends only news items it has not sent before (14 Dec).
 * Runs the real emailContent.js + dailyEmail.js against a pretend database
 * and a pretend mailer: nothing is read from or sent to anywhere.
 *   node scripts/testEmailNewOnly.js
 */
process.env.SUPABASE_URL = process.env.SUPABASE_URL || 'http://localhost';
process.env.SUPABASE_KEY = process.env.SUPABASE_KEY || 'x';

// ── a pretend database (only what the email code uses) ───────────────────
const tables = {};
let columnMissing = false;
function query(table) {
  const filters = []; let rows = null; let single = false; let headCount = false; let insertRow = null;
  const q = {
    select(cols, opts) { if (opts && opts.head) headCount = true; return q; },
    eq(c, v) { filters.push((r) => String(r[c]) === String(v)); return q; },
    in(c, vs) { filters.push((r) => vs.map(String).includes(String(r[c]))); return q; },
    not(c, op, v) { filters.push((r) => r[c] !== null && r[c] !== undefined); return q; },
    gte(c, v) { filters.push((r) => String(r[c]) >= String(v)); return q; },
    like(c, p) { const re = new RegExp(`^${p.replace(/%/g, '.*')}$`); filters.push((r) => re.test(String(r[c]))); return q; },
    order() { return q; },
    limit() { return q; },
    maybeSingle() { single = true; return q; },
    insert(row) { insertRow = row; return q; },
    then(res, rej) {
      try {
        if (insertRow) {
          if (columnMissing && 'item_keys' in insertRow) return Promise.resolve({ error: { message: 'column item_keys does not exist' } }).then(res, rej);
          (tables[table] = tables[table] || []).push({ ...insertRow, sent_at: new Date().toISOString(), send_type: insertRow.send_type || 'daily' });
          return Promise.resolve({ error: null }).then(res, rej);
        }
        if (columnMissing && table === 'email_alert_log' && q._cols === 'item_keys') return Promise.resolve({ data: null, error: { message: 'column item_keys does not exist' } }).then(res, rej);
        rows = (tables[table] || []).filter((r) => filters.every((f) => f(r)));
        if (headCount) return Promise.resolve({ count: rows.length, error: null }).then(res, rej);
        return Promise.resolve({ data: single ? (rows[0] || null) : rows, error: null }).then(res, rej);
      } catch (e) { return Promise.reject(e).then(res, rej); }
    },
  };
  const sel = q.select; q.select = (cols, opts) => { q._cols = cols; return sel(cols, opts); };
  return q;
}
const fakeClient = { from: query, schema: () => ({ from: query }) };
const supaPath = require.resolve('@supabase/supabase-js');
require.cache[supaPath] = { id: supaPath, filename: supaPath, loaded: true, exports: { createClient: () => fakeClient } };
const sent = [];
const mailerPath = require.resolve('../modules/emailAlerts/mailer');
require.cache[mailerPath] = { id: mailerPath, filename: mailerPath, loaded: true, exports: { sendEmail: async (m) => { sent.push(m); } } };

const { sendDailyForClient } = require('../modules/emailAlerts/dailyEmail');
const { itemKey, newOnly, useFrameWriter } = require('../modules/emailAlerts/emailContent');
const frameCalls = []; let frameFails = false;
useFrameWriter(async (args) => {
  frameCalls.push(args);
  if (frameFails) throw new Error('AI down');
  return args.promptId.includes('intro') ? 'NEW-BRIEF about today only.' : 'NEW-CLOSING about today only.';
});

let passed = 0; let failed = 0;
function ok(cond, name, detail) {
  if (cond) { passed++; console.log(`  ✓ ${name}`); } else { failed++; console.log(`  ✗ ${name}${detail !== undefined ? ` -> ${JSON.stringify(detail)}` : ''}`); }
}

const CL = '95ad0a1f-9048-4b60-80d7-db019b5d954b';
const MD = '55c5ee19-bfca-468b-81b3-b89ca4f303c8';
const POL = '777a2b2e-8bb2-44ef-a4f2-1c0c1e03b960';
const sig = (id, title) => ({ id, title, tag: 'Corporate Activity' });
function setDay({ md, pol }) {
  tables.daily_highlights = [
    { client_id: CL, kind: 'module', module_id: MD, highlight_text: 'x', signal_date: '2026-12-11', signals_used: md, created_at: new Date().toISOString() },
    { client_id: CL, kind: 'module', module_id: POL, highlight_text: 'x', signal_date: '2026-12-11', signals_used: pol, created_at: new Date().toISOString() },
    { client_id: CL, kind: 'intro', module_id: null, highlight_text: 'Coatings firms are buying rivals.', created_at: new Date().toISOString() },
  ];
}
function reset() {
  sent.length = 0; columnMissing = false;
  tables.clients = [{ id: CL, company_name: 'Asian Paints', status: 'active', email_alerts_enabled: true, enabled_modules: [MD, POL] }];
  tables.client_users = [{ client_id: CL, email: 'a@x.com', first_name: 'sneha', is_active: true }];
  tables.app_settings = [];
  tables.email_alert_log = [];
  tables.market_dynamics_signals = []; tables.policy_signals = [];
}
const mailText = () => sent.map((m) => m.text || m.html).join('\n');

(async () => {
  console.log('\nThe helpers');
  ok(itemKey(MD, { id: 'a1', title: 'T' }) === `${MD}:a1`, 'an item = the tab + the news id');
  ok(newOnly(MD, [sig('a1', 'A'), sig('a2', 'B')], new Set([`${MD}:a1`])).map((s) => s.id).join() === 'a2', 'items sent before are left out');
  ok(newOnly(MD, [sig('a1', 'A')], null).length === 1, 'no memory given (landing page, preview, test email): everything');

  console.log('\nDay 1: first email, everything is new');
  reset();
  setDay({ md: [sig('m1', 'PRO-SET acquires ATL Composites'), sig('m2', 'VD Horst buys CP Phenolics')], pol: [sig('p1', 'Delhi Police seize counterfeit paint unit')] });
  let r = await sendDailyForClient(CL);
  ok(r.sent === 1 && /PRO-SET/.test(mailText()) && /Delhi Police/.test(mailText()), 'sent with every item', r);
  ok(frameCalls.length === 0 && /Coatings firms are buying rivals/.test(mailText()), 'nothing left out: the landing page opening is used, no AI call', frameCalls.length);
  const keysSaved = (tables.email_alert_log.find((l) => l.status === 'sent') || {}).item_keys || [];
  ok(keysSaved.length === 3, 'the 3 items sent are remembered', keysSaved);

  console.log('\nDay 2: the same news (12-14 Dec): no email');
  sent.length = 0; tables.email_alert_log.forEach((l) => { l.send_date = '2026-12-01'; });
  setDay({ md: [sig('m1', 'PRO-SET acquires ATL Composites'), sig('m2', 'VD Horst buys CP Phenolics')], pol: [sig('p1', 'Delhi Police seize counterfeit paint unit')] });
  r = await sendDailyForClient(CL);
  ok(r.sent === 0 && sent.length === 0 && /no new news items/.test(r.reason), 'nothing new = no email', r);
  ok(tables.email_alert_log.some((l) => l.status === 'skipped' && /no new news items/.test(l.reason)), 'the skip is logged (the day is done, not tried again every minute)');

  console.log('\nDay 3: one tab has new news');
  sent.length = 0; tables.email_alert_log = tables.email_alert_log.filter((l) => l.status === 'sent');
  setDay({ md: [sig('m1', 'PRO-SET acquires ATL Composites'), sig('m3', 'Teknos acquires Kemiflora')], pol: [sig('p1', 'Delhi Police seize counterfeit paint unit')] });
  r = await sendDailyForClient(CL);
  const t = mailText();
  ok(r.sent === 1 && /Teknos/.test(t), 'the new item is sent', r);
  ok(!/PRO-SET/.test(t) && !/Delhi Police/.test(t), 'items sent before are not repeated; a tab with nothing new is left out', t.slice(0, 400));
  ok(/1 new update/.test(t), '"new updates" counts only the new items');
  ok(/Teknos/.test(sent[0].subject), 'the subject is the newest story', sent[0].subject);
  ok(frameCalls.length === 2 && frameCalls.every((c) => /Teknos/.test(c.sourceBlock) && !/PRO-SET|Delhi Police/.test(c.sourceBlock)), 'the opening and closing are written from the NEW items only (2 AI calls)', frameCalls.map((c) => c.sourceBlock));
  ok(/NEW-BRIEF/.test(t) && /NEW-CLOSING/.test(t) && !/Coatings firms are buying rivals/.test(t), 'the email shows them, not the landing page text about older news');
  const day3Keys = (tables.email_alert_log.filter((l) => l.status === 'sent').pop() || {}).item_keys || [];
  ok([`${MD}:m1`, `${MD}:m3`, `${POL}:p1`].every((k) => day3Keys.includes(k)), 'every item the tabs hold is remembered, also the ones not shown', day3Keys);

  console.log('\nThe AI fails while writing the opening');
  sent.length = 0; frameCalls.length = 0; frameFails = true;
  tables.email_alert_log.forEach((l) => { l.send_date = '2026-12-02'; });
  setDay({ md: [sig('m1', 'PRO-SET acquires ATL Composites'), sig('m3', 'Teknos acquires Kemiflora'), sig('m4', 'Rodda Paint acquires Miller Paint')], pol: [sig('p1', 'Delhi Police seize counterfeit paint unit')] });
  r = await sendDailyForClient(CL);
  const t4 = mailText();
  ok(r.sent === 1 && /Rodda/.test(t4) && !/Today in brief/i.test(t4) && !/Coatings firms are buying rivals/.test(t4), 'the email still goes, without the two paragraphs (never the old text)', t4.slice(0, 300));
  frameFails = false;

  console.log('\nSafety');
  reset(); columnMissing = true;
  setDay({ md: [sig('m1', 'PRO-SET acquires ATL Composites')], pol: [sig('p1', 'Delhi Police seize counterfeit paint unit')] });
  r = await sendDailyForClient(CL);
  ok(r.sent === 1 && tables.email_alert_log.some((l) => l.status === 'sent'), 'SQL not run yet (no item_keys column): the email works as before', r);
  reset(); process.env.EMAIL_ALERTS_SKIP_IF_NO_NEW = 'false';
  setDay({ md: [sig('m1', 'PRO-SET acquires ATL Composites')], pol: [sig('p1', 'Delhi Police seize counterfeit paint unit')] });
  tables.email_alert_log = [{ client_id: CL, email: 'a@x.com', status: 'sent', send_type: 'daily', send_date: '2026-12-01', sent_at: new Date().toISOString(), item_keys: [`${MD}:m1`, `${POL}:p1`] }];
  r = await sendDailyForClient(CL);
  ok(r.sent === 1 && /PRO-SET/.test(mailText()), 'EMAIL_ALERTS_SKIP_IF_NO_NEW=false: everything every day, as before', r);
  delete process.env.EMAIL_ALERTS_SKIP_IF_NO_NEW;

  console.log(`\nEmail new-only: ${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
