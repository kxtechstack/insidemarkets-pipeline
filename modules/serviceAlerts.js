/**
 * modules/serviceAlerts.js
 *
 * SERVICE PROBLEM ALERTS (20 Dec 2026): when a paid outside service we depend on stops working because of the
 * ACCOUNT (no credits left, or the API key is not accepted), the admins must know at once - otherwise runs just
 * finish with "0 found" and nobody can tell why.
 *
 * Services watched (same rule for every client):
 *   'exa' = Exa news search (modules/fetcher.js and competitiveIntelligence/webTools.js)
 *   'ai'  = the AI service in llmClient.js (provider from .env LLM_API_URL, never written here)
 *
 * What happens when a call fails with such a problem:
 *   1. a clear line in the logs,
 *   2. the problem is saved in admin.app_settings (key 'service_problem_exa' / 'service_problem_ai'),
 *      so the admin console can show it (GET /service-alerts),
 *   3. ONE email to the admins (admin.app_settings 'service_alert_emails' = comma list, else every admin.admin_users
 *      email), at most once every ALERT_EMAIL_HOURS per service (the time is saved in the DB, so a restart does not
 *      send again).
 * The first successful call of that service afterwards removes the saved problem (the console warning disappears).
 *
 * Other failures (rate limits, timeouts, a bad request) are NOT service problems: nothing here changes for them.
 * Nothing in this file ever throws or slows down the caller: saving and emailing run in the background.
 */

const { createClient } = require('@supabase/supabase-js');

const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY);
const admin = () => supabase.schema('admin');

const KEY_PREFIX = 'service_problem_';
const ALERT_EMAIL_HOURS = 12;

const hostOf = (url) => { try { return new URL(url).hostname.replace(/^www\.|^api\./, ''); } catch (e) { return ''; } };
function labelOf(service) {
  if (service === 'exa') return 'Exa (news search)';
  if (service === 'ai') {
    const host = hostOf(process.env.LLM_API_URL || 'https://api.novita.ai');
    return host ? `The AI service (${host})` : 'The AI service';
  }
  return service;
}

const CREDITS_RE = /no (api )?credits|NO_MORE_CREDITS|out of credits|credits? (limit|exhausted)|insufficient[ _](credits?|balance|funds|quota)|not enough (balance|credits?)|NOT_ENOUGH_BALANCE|credit balance is too low|exceeded your current quota|insufficient_quota|top ?up|add a card|payment required|billing/i;
const KEY_RE = /invalid (api )?key|api[ _-]?key (is )?(invalid|missing|not valid)|incorrect api key|unauthori[sz]ed|authentication failed|invalid authentication/i;

/** the HTTP status of an error from axios, exa-js or fetch ("Exa HTTP 402: ...") */
function statusOf(err) {
  const s = Number(err && (err.statusCode || err.status || (err.response && err.response.status)));
  if (s) return s;
  const m = String((err && err.message) || '').match(/HTTP (\d{3})\b/);
  return m ? Number(m[1]) : 0;
}

/** { kind: 'credits'|'key' } when the failure is the ACCOUNT's fault, else null */
function classify(err) {
  if (!err) return null;
  const status = statusOf(err);
  let body = '';
  try { body = err.response && err.response.data ? JSON.stringify(err.response.data) : ''; } catch (e) { body = ''; }
  const text = `${String(err.message || '')} ${body}`;
  if (status === 429 && !/quota|credit|balance/i.test(text)) return null;      // plain rate limit: not an account problem
  if (status === 402 || CREDITS_RE.test(text)) return { kind: 'credits' };
  if ((status === 401 || status === 403) && KEY_RE.test(text)) return { kind: 'key' };
  if (status === 401) return { kind: 'key' };
  return null;
}

/** the sentence the admins read (console + email). Starts with "Service problem:" so the console can recognise it. */
function friendlyText(service, kind) {
  const label = labelOf(service);
  if (kind === 'credits') return `Service problem: ${label} has no credits left, so nothing new can be collected. Please top up the account.`;
  return `Service problem: ${label} did not accept the API key, so nothing new can be collected. Please check the key in the server .env.`;
}

// ---- saved state ------------------------------------------------------------------------------------------
const active = new Map();          // service -> saved problem (in memory, so a working call does not read the DB)
let loaded = null;
function loadActive() {
  if (!loaded) {
    loaded = (async () => {
      try {
        const { data } = await admin().from('app_settings').select('key, value').like('key', `${KEY_PREFIX}%`);
        for (const r of data || []) {
          try { active.set(r.key.slice(KEY_PREFIX.length), JSON.parse(r.value)); } catch (e) { /* not ours */ }
        }
      } catch (e) { /* the DB is not reachable: start empty */ }
    })();
  }
  return loaded;
}

async function adminEmails() {
  try {
    const { data: setting } = await admin().from('app_settings').select('value').eq('key', 'service_alert_emails').maybeSingle();
    const listed = String((setting && setting.value) || '').split(/[,;\s]+/).map((e) => e.trim().toLowerCase()).filter((e) => e.includes('@'));
    if (listed.length) return [...new Set(listed)];
    const { data } = await admin().from('admin_users').select('email');
    return [...new Set((data || []).map((u) => String(u.email || '').trim().toLowerCase()).filter((e) => e.includes('@')))];
  } catch (e) {
    return [];
  }
}

const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

async function sendAlertEmail(service, problem) {
  const { sendEmail, isConfigured } = require('./emailAlerts/mailer');
  if (!isConfigured()) { console.warn('[ServiceAlerts] email not set up (SMTP_* in .env) - alert only shown in the console'); return false; }
  const to = await adminEmails();
  if (!to.length) { console.warn('[ServiceAlerts] no admin email found (admin.admin_users / service_alert_emails) - alert not emailed'); return false; }
  const label = labelOf(service);
  const what = problem.kind === 'credits' ? 'has no credits left' : 'did not accept the API key';
  const todo = problem.kind === 'credits'
    ? `Please top up the ${label} account (or add a card for automatic top-up).`
    : 'Please check the API key in the server .env and restart the app.';
  const since = new Date(problem.since).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' });
  const subject = `Action needed: ${label} ${what}`;
  const lines = [
    `${label} ${what}.`,
    'Until this is fixed, the scheduled runs cannot collect new news for any client, so dashboards, highlights and daily emails will have nothing new.',
    todo,
    'After that, use "Run now" in the admin console for the clients that missed today\'s run.',
    `First seen: ${since} (India time)`,
    `Error from the service: ${problem.raw}`,
  ];
  const html = `<div style="font-family:Arial,sans-serif;font-size:14px;color:#1e293b;line-height:1.5">${lines.map((l, i) => (i === 0 ? `<p><b>${esc(l)}</b></p>` : `<p>${esc(l)}</p>`)).join('')}<p style="color:#64748b;font-size:12px">This alert is sent at most once every ${ALERT_EMAIL_HOURS} hours while the problem lasts.</p></div>`;
  for (const address of to) {
    try { await sendEmail({ to: address, subject, html, text: lines.join('\n\n') }); } catch (e) { console.warn(`[ServiceAlerts] email to ${address} failed: ${e.message}`); }
  }
  console.log(`[ServiceAlerts] alert email sent to ${to.length} admin(s): ${subject}`);
  return true;
}

let saving = Promise.resolve();
function inBackground(fn) {
  saving = saving.then(fn).catch((e) => console.warn(`[ServiceAlerts] ${e.message}`));
  return saving;
}

/**
 * Call when a call to the service FAILED. Never throws.
 * @returns the friendly sentence when it is a service (account) problem, else null
 */
function reportProblem(service, err) {
  let p;
  try { p = classify(err); } catch (e) { p = null; }
  if (!p) return null;
  const text = friendlyText(service, p.kind);
  const raw = String((err && err.message) || '').replace(/\s+/g, ' ').slice(0, 300);
  inBackground(async () => {
    await loadActive();
    const now = new Date().toISOString();
    const prev = active.get(service);
    const isNew = !prev || prev.kind !== p.kind;
    const problem = { kind: p.kind, text, raw, since: isNew ? now : prev.since, last_seen: now, emailed_at: isNew ? null : prev.emailed_at };
    if (isNew) console.error(`[ServiceAlerts] ${text} (${raw})`);
    const due = !problem.emailed_at || Date.now() - new Date(problem.emailed_at).getTime() > ALERT_EMAIL_HOURS * 3600e3;
    active.set(service, problem);
    if (due) {
      problem.emailed_at = now;           // set first, so many failing calls at the same moment send one email
      await admin().from('app_settings').upsert({ key: KEY_PREFIX + service, value: JSON.stringify(problem) }, { onConflict: 'key' });
      await sendAlertEmail(service, problem);
    } else if (isNew || !prev.last_seen || Date.now() - new Date(prev.last_seen).getTime() > 10 * 60e3) {
      await admin().from('app_settings').upsert({ key: KEY_PREFIX + service, value: JSON.stringify(problem) }, { onConflict: 'key' });
    }
  });
  return text;
}

/** Call when a call to the service WORKED. Removes a saved problem (only touches the DB when there was one). */
function noteOk(service) {
  if (loaded && !active.has(service)) return;
  inBackground(async () => {
    await loadActive();
    if (!active.has(service)) return;
    active.delete(service);
    await admin().from('app_settings').delete().eq('key', KEY_PREFIX + service);
    console.log(`[ServiceAlerts] ${labelOf(service)} works again - warning removed`);
  });
}

/** the problems now saved (for the admin console) */
async function getProblems() {
  try {
    const { data } = await admin().from('app_settings').select('key, value').like('key', `${KEY_PREFIX}%`);
    return (data || []).map((r) => {
      try {
        const v = JSON.parse(r.value);
        const service = r.key.slice(KEY_PREFIX.length);
        return { service, label: labelOf(service), kind: v.kind, text: v.text, since: v.since, lastSeen: v.last_seen };
      } catch (e) { return null; }
    }).filter(Boolean);
  } catch (e) {
    return [];
  }
}

/** GET /service-alerts -> { problems: [...] }  (empty list = everything works) */
function registerServiceAlertsRoute(app) {
  app.get('/service-alerts', async (req, res) => {
    res.json({ problems: await getProblems() });
  });
  loadActive();
}

module.exports = { reportProblem, noteOk, classify, friendlyText, getProblems, registerServiceAlertsRoute };
