/**
 * modules/findOpportunities/route.js
 *
 * In server.js (before app.listen):
 *   const { registerFindOpportunitiesRoute } = require('./modules/findOpportunities/route');
 *   registerFindOpportunitiesRoute(app);
 *
 * ADMIN (same style as Competitive Radar "Run now"):
 *   POST /find-opportunities/run/:clientId        start a run in the background  body { days? }   -> 202
 *   GET  /find-opportunities/run/:clientId        running?, the last run's summary (since the server started), totals saved in the DB,
 *                                                 the client's profile problems / warnings, and the search lines the next run sends to Exa
 *   POST /find-opportunities/highlight/:clientId  rewrite the client's Find Opportunities text on the landing page now
 *   POST /find-opportunities/industries           admin adds an industry for ONE client  body { clientId, name, meaning, searchWords? }
 *   GET  /find-opportunities/profile/:clientId    this client's Find Opportunities setup: who buys + what we sell to businesses
 *   PUT  /find-opportunities/profile/:clientId    save it  body { targetIndustries: [names], businessOfferings: "a, b" or [a, b] }
 *                                                 (kept in admin.client_icp.context_json, other keys untouched)
 *   GET  /find-opportunities/industries?clientId= the "who buys" list: shared industries + the ones added for this client (own: true)
 *
 * DAILY RUN: the shared modules/scheduler.js starts Find Opportunities at the client's normal schedule time (admin.prompts,
 *   the Source / Frequency / Schedule (IST) set on the prompt cards), when OPP_DAILY=on in .env. Clients due at the same
 *   minute run one after another (runOpp.js queueScheduledRun).
 *
 * CLIENT DASHBOARD (login token: Authorization: Bearer <token>; the client and user come ONLY from the token):
 *   GET    /find-opportunities/list               the list   ?days=14|30|60|90|all (default 90)  &type=<type name>  &search=<text>
 *   GET    /find-opportunities/item/:id           one row: the opportunity + "About" company facts (missing = null) + latest signals (6 months)
 *   POST   /find-opportunities/item/:id/opened    the user opened it (tick)
 *   DELETE /find-opportunities/item/:id/opened    "Restore status" (not opened again)
 *   GET    /find-opportunities/types              the client's ticked types (for the category filter)
 *
 * Reply: { ok: true, ... } or { ok: false, code, error }.
 */

'use strict';

const { createClient } = require('@supabase/supabase-js');
const { whoIsAsking } = require('../dynamicRag/chatAccess');   // the login token -> client + user (shared, not changed)
const { LIMITS } = require('./constants');
const { runForClient, isRunning, lastRun, clientSchedule, registerOppHighlights, refreshOppHighlights } = require('./runOpp');
const { readClientProfile, buildSearches, loadIndustries, clearIndustriesCache } = require('./collectNews');
const { regionCheck } = require('./fitCheck');
const { fillCompanyFacts, needsFacts } = require('./companyFacts');
const { coreName, countryName } = require('./readNews');

const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DAY = 864e5;

class OppError extends Error {
  constructor(httpStatus, code, message) { super(message); this.httpStatus = httpStatus; this.code = code; }
}

function handle(job) {
  return async (req, res) => {
    try {
      const who = await whoIsAsking(req);
      const result = await job(who, req);
      return res.json({ ok: true, ...result });
    } catch (err) {
      if (err && (err.name === 'ChatError' || err instanceof OppError)) {
        return res.status(err.httpStatus).json({ ok: false, code: err.code, error: err.message });
      }
      console.error('[find-opportunities] failed:', err && err.message);
      return res.status(500).json({ ok: false, code: 'SERVER_ERROR', error: 'Something went wrong. Please try again.' });
    }
  };
}

const isoDay = (d) => (d ? String(d).slice(0, 10) : null);
const clean = (v) => (v === undefined || v === null || v === '' ? null : v);

/** status for one user: opened (tick) / new / unread */
function statusOf(row, openedAt) {
  if (openedAt && new Date(openedAt) >= new Date(row.last_updated_at)) return 'opened';
  return Date.now() - new Date(row.last_updated_at).getTime() <= LIMITS.NEW_LABEL_DAYS * DAY ? 'new' : 'unread';
}

/** reads rows for a long list of ids in small batches (the database refuses very long request addresses) */
async function inBatches(ids, readPart, size = 40) {
  const all = [];
  const list = [...new Set(ids)].filter(Boolean);
  for (let i = 0; i < list.length; i += size) {
    const { data, error } = await readPart(list.slice(i, i + size));
    if (error) throw new Error(error.message);
    all.push(...(data || []));
  }
  return all;
}

async function companiesById(ids) {
  const rows = await inBatches(ids, (part) => supabase.from('opp_companies').select('*').in('id', part));
  return new Map(rows.map((c) => [c.id, c]));
}

async function openedByUser(userId, opportunityIds) {
  if (!userId) return new Map();
  const rows = await inBatches(opportunityIds, (part) => supabase.from('opp_read_status').select('opportunity_id, opened_at')
    .eq('user_id', userId).in('opportunity_id', part));
  return new Map(rows.map((r) => [r.opportunity_id, r.opened_at]));
}

async function ownRow(clientId, id) {
  if (!UUID.test(String(id))) throw new OppError(400, 'BAD_ID', 'Not a valid id.');
  const { data, error } = await supabase.from('opp_opportunities').select('*').eq('id', id).eq('client_id', clientId).limit(1);
  if (error) throw new Error(`opp_opportunities read failed: ${error.message}`);
  if (!data || !data.length) throw new OppError(404, 'NOT_FOUND', 'This opportunity was not found.');
  return data[0];
}

// ---------------------------------------------------------------------
// the list
// ---------------------------------------------------------------------
async function listOpportunities(who, q) {
  const daysParam = String(q.days || LIMITS.LIST_DAYS).toLowerCase();
  let query = supabase.from('opp_opportunities')
    .select('id, company_id, company_name, opportunity_type, headline, summary, fit_reason, signal_count, latest_event_date, last_updated_at')
    .eq('client_id', who.clientId)
    .order('latest_event_date', { ascending: false })
    .order('last_updated_at', { ascending: false })
    .limit(500);
  if (daysParam !== 'all') {
    const days = Math.max(1, Math.min(3650, Number(daysParam) || LIMITS.LIST_DAYS));
    query = query.gte('latest_event_date', new Date(Date.now() - days * DAY).toISOString().slice(0, 10));
  }
  if (q.type && String(q.type).toLowerCase() !== 'all') query = query.eq('opportunity_type', String(q.type));
  const { data: rows, error } = await query;
  if (error) throw new Error(`opp_opportunities read failed: ${error.message}`);

  const companies = await companiesById((rows || []).map((r) => r.company_id));
  const opened = await openedByUser(who.userId, (rows || []).map((r) => r.id));
  const search = String(q.search || '').trim().toLowerCase();

  const items = (rows || []).map((r) => {
    const c = companies.get(r.company_id) || {};
    return {
      id: r.id,
      date: isoDay(r.latest_event_date),
      company: r.company_name || c.name,
      industry: clean(c.industry),
      country: clean(c.country),
      category: r.opportunity_type,
      headline: r.headline,
      summary: r.summary,
      fitReason: clean(r.fit_reason),
      signalCount: r.signal_count || 1,
      status: statusOf(r, opened.get(r.id)),
    };
  }).filter((it) => !search || `${it.company} ${it.headline} ${it.industry || ''}`.toLowerCase().includes(search));
  return { items, total: items.length };
}

// ---------------------------------------------------------------------
// one item
// ---------------------------------------------------------------------
async function getItem(who, id) {
  const row = await ownRow(who.clientId, id);
  const companies = await companiesById([row.company_id]);
  const c = companies.get(row.company_id) || {};
  const opened = await openedByUser(who.userId, [row.id]);

  const since = new Date(Date.now() - LIMITS.HISTORY_DAYS * DAY).toISOString().slice(0, 10);
  const { data: sigs, error } = await supabase.from('opp_signals')
    .select('id, opportunity_id, opportunity_type, headline, summary, advice, event_date, url, source_domain, extra_urls')
    .eq('client_id', who.clientId).eq('company_id', row.company_id)
    .gte('event_date', since)
    .order('event_date', { ascending: false }).limit(100);
  if (error) throw new Error(`opp_signals read failed: ${error.message}`);

  const own = (sigs || []).filter((s) => s.opportunity_id === row.id);
  const advice = (own.find((s) => s.advice) || {}).advice || null;

  return {
    item: {
      kind: 'opportunity',
      id: row.id,
      status: statusOf(row, opened.get(row.id)),
      company: {
        name: row.company_name || c.name,
        overview: clean(c.description),
      },
      opportunity: {
        tag: row.opportunity_type,
        detectedDate: isoDay(row.latest_event_date),
        headline: row.headline,
        summary: row.summary,
        fitReason: clean(row.fit_reason),
        advice: clean(advice),
        signalCount: row.signal_count || own.length,
      },
      // company facts: null = not found, the screen hides it (never guessed). Filled in a later phase.
      about: aboutOf(c),
      signals: (sigs || []).map((s) => ({
        id: s.id,
        date: isoDay(s.event_date),
        tag: s.opportunity_type,
        title: s.headline,
        description: s.summary,
        url: s.url,
        source: s.source_domain,
        moreLinks: Array.isArray(s.extra_urls) ? s.extra_urls : [],
      })),
      similarCompanies: await similarCompanies(who.clientId, row, c),
    },
  };
}

/**
 * 22 Dec: open a SIMILAR company like a row of the list.
 *  - this client has an opportunity of that company (older than the list window) -> exactly that opportunity (getItem)
 *  - none -> the same item shape, kind 'company': name, overview, facts, its own similar companies; no headline, no
 *    signals, no status (the screen hides those parts, and the bookmark).
 * Only this client's rows are read; company facts are public facts about the company (the company table is shared).
 */
const OPEN_FACTS_WAIT_MS = 25000;
const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));
async function getCompany(who, companyId) {
  if (!UUID.test(String(companyId))) throw new OppError(400, 'BAD_ID', 'Not a valid id.');
  const companies = await companiesById([companyId]);
  const c = companies.get(companyId);
  if (!c) throw new OppError(404, 'NOT_FOUND', 'This company was not found.');
  const { data: own, error } = await supabase.from('opp_opportunities').select('id, latest_event_date')
    .eq('client_id', who.clientId).eq('company_id', companyId)
    .order('latest_event_date', { ascending: false }).limit(1);
  if (error) throw new Error(`opp_opportunities read failed: ${error.message}`);
  if (own && own.length) return getItem(who, own[0].id);
  // no details yet: look them up now (wait at most OPEN_FACTS_WAIT_MS; if slower they show next time)
  let c2 = c;
  if (needsFacts(c)) {
    const done = await Promise.race([fillCompanyFacts(c).then(() => true).catch(() => false), sleepMs(OPEN_FACTS_WAIT_MS).then(() => false)]);
    if (done) { const again = await companiesById([companyId]); c2 = again.get(companyId) || c; }
  }
  return {
    item: {
      kind: 'company',
      id: c.id,
      status: 'opened',
      company: { name: c2.name, overview: clean(c2.description) },
      opportunity: { tag: null, detectedDate: null, headline: null, summary: null, fitReason: null, advice: null, signalCount: 0 },
      about: aboutOf(c2),
      signals: [],
      similarCompanies: await similarCompanies(who.clientId, null, c2),
    },
  };
}

// the "About the company" facts (same for the opened company and for each similar company)
function aboutOf(c) {
  return {
    hq: clean(c.hq_city) || clean(countryName(c.country)),
    revenue: clean(c.revenue_estimate),
    employees: clean(c.employees),
    ceo: clean(c.ceo),
    website: clean(c.domain),
    founded: clean(c.founded_year),
    industry: clean(c.industry),
    companyType: clean(c.company_type),
  };
}

/**
 * Similar companies (no AI) - Govind, 24 Dec: every company shown must have PROPER DETAILS and SIGNALS;
 * companies without them are left out.
 * Signals exist only where an opportunity was saved, so: this client's own opportunities (last HISTORY_DAYS) of
 * OTHER companies in the same industry, whose company has at least SIMILAR_MIN_FACTS details. Newest first, one line
 * per company, not the client or a competitor, up to 12. opportunityId opens its normal page (details + signals).
 * A lead whose company has no details yet is skipped now and its details are filled in the background
 * (first SIMILAR_FACTS_AHEAD), so it shows next time.
 */
const SIMILAR_FACTS_AHEAD = 4;
const SIMILAR_MIN_FACTS = 3;
const FACT_FIELDS = ['hq_city', 'ceo', 'employees', 'revenue_estimate', 'founded_year', 'domain', 'company_type', 'description'];
const factCount = (p) => FACT_FIELDS.filter((k) => clean(p[k])).length;
const dayText = (d) => {
  const m = String(d || '').match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!m) return '';
  return `${Number(m[3])} ${['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][Number(m[2]) - 1]} ${m[1]}`;
};
async function similarCompanies(clientId, row, company) {
  if (!company || !company.industry) return [];
  let profile;
  try { profile = await readClientProfile(clientId); } catch (e) { return []; }
  const blocked = [profile.companyName, ...profile.competitors].map(coreName).filter(Boolean);
  const since = new Date(Date.now() - LIMITS.HISTORY_DAYS * DAY).toISOString().slice(0, 10);
  const { data: leads, error } = await supabase.from('opp_opportunities')
    .select('id, company_id, company_name, opportunity_type, latest_event_date')
    .eq('client_id', clientId).neq('company_id', company.id).gte('latest_event_date', since)
    .order('latest_event_date', { ascending: false }).limit(500);
  if (error || !leads || !leads.length) return [];
  const companies = await companiesById([...new Set(leads.map((l) => l.company_id))]);
  const out = [];
  const noDetails = [];
  const seen = new Set([coreName(company.name)]);                                 // one line per company (newest lead)
  for (const l of leads) {
    const p = companies.get(l.company_id);
    if (!p || p.industry !== company.industry) continue;                          // same industry only
    const key = coreName(p.name || l.company_name);
    if (!key || seen.has(key)) continue;
    if (blocked.some((b) => key === b || key.startsWith(`${b} `))) continue;
    seen.add(key);
    if (factCount(p) < SIMILAR_MIN_FACTS) {                                       // no proper details: not shown
      if (needsFacts(p)) noDetails.push(p);
      continue;
    }
    const country = countryName(p.country);
    out.push({
      id: p.id,
      name: l.company_name || p.name,
      industry: p.industry,
      country,
      reason: `Also in ${p.industry}${country ? `, based in ${country}` : ''}. Latest signal: ${l.opportunity_type}${l.latest_event_date ? `, ${dayText(l.latest_event_date)}` : ''}`,
      overview: clean(p.description),
      about: aboutOf(p),
      opportunityId: l.id,
    });
    if (out.length >= 12) break;
  }
  // details for leads that have none yet, in the background (never slows this answer)
  const fillNow = noDetails.slice(0, SIMILAR_FACTS_AHEAD);
  if (fillNow.length) {
    (async () => { for (const p of fillNow) { try { await fillCompanyFacts(p); } catch (e) { /* next */ } } })();
  }
  return out;
}

async function markOpened(who, id) {
  if (!who.userId) throw new OppError(400, 'NO_USER', 'No user in the login.');
  const row = await ownRow(who.clientId, id);
  const { error } = await supabase.from('opp_read_status')
    .upsert({ user_id: who.userId, opportunity_id: row.id, opened_at: new Date().toISOString() }, { onConflict: 'user_id,opportunity_id' });
  if (error) throw new Error(`opp_read_status save failed: ${error.message}`);
  return { status: 'opened' };
}

async function restoreStatus(who, id) {
  if (!who.userId) throw new OppError(400, 'NO_USER', 'No user in the login.');
  const row = await ownRow(who.clientId, id);
  const { error } = await supabase.from('opp_read_status').delete().eq('user_id', who.userId).eq('opportunity_id', row.id);
  if (error) throw new Error(`opp_read_status delete failed: ${error.message}`);
  return { status: statusOf(row, null) };
}

// ---------------------------------------------------------------------
// Admin: the "who buys" list and each client's Find Opportunities setup
// ---------------------------------------------------------------------
// plain words only (they go into search lines and AI instructions)
const cleanWords = (s, max) => String(s || '').replace(/[^A-Za-z0-9 &,()\/.\-]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
const toNameList = (v) => (Array.isArray(v) ? v : String(v || '').split(',')).map((x) => String(x || '').trim()).filter(Boolean);

const industryList = (map) => Object.entries(map).map(([n, v]) => ({ name: n, meaning: v.meaning, own: Boolean(v.own) }));

// an industry added from a client's setup belongs to that client only (client_id set)
async function addIndustry(body) {
  const clientId = String(body.clientId || '');
  if (!UUID.test(clientId)) throw new OppError(400, 'BAD_CLIENT', 'clientId is needed: an added industry belongs to one client.');
  const name = cleanWords(body.name, 60);
  if (name.length < 2) throw new OppError(400, 'BAD_NAME', 'Give the industry a name (at least 2 letters).');
  const meaning = cleanWords(body.meaning, 200) || name;
  const searchWords = cleanWords(body.searchWords, 120) || `${name.toLowerCase()} companies`;
  const now = await loadIndustries(clientId);
  const same = Object.keys(now).find((n) => n.toLowerCase() === name.toLowerCase());
  if (same) return { added: false, name: same, industries: industryList(now) };
  const { data: last } = await supabase.from('opp_industries').select('sort_order').order('sort_order', { ascending: false }).limit(1);
  const sortOrder = ((last && last[0] && last[0].sort_order) || 0) + 1;
  const { error } = await supabase.from('opp_industries')
    .insert({ name, meaning, search_words: searchWords, not_for: [], sort_order: sortOrder, is_active: true, client_id: clientId });
  if (error) throw new Error(`opp_industries insert failed: ${error.message}`);
  clearIndustriesCache();
  const list = await loadIndustries(clientId);
  console.log(`[Find Opportunities] industry added for client ${clientId.slice(0, 8)}: ${name} (search words: ${searchWords})`);
  return { added: true, name, industries: industryList(list) };
}

async function readIcp(clientId) {
  const { data, error } = await supabase.schema('admin').from('client_icp').select('client_id, context_json').eq('client_id', clientId).maybeSingle();
  if (error) throw new Error(`admin.client_icp read failed: ${error.message}`);
  return data;
}

async function getOppProfile(clientId) {
  const icp = await readIcp(clientId);
  const ctx = (icp && icp.context_json) || {};
  return {
    targetIndustries: toNameList(ctx.target_customer_industries),
    businessOfferings: toNameList(ctx.business_offerings),
    focusProducts: toNameList(ctx.focus_products_services),     // shown as a hint: used when businessOfferings is empty
  };
}

async function saveOppProfile(clientId, body) {
  const list = await loadIndustries(clientId);
  const wanted = toNameList(body.targetIndustries);
  const unknown = wanted.filter((n) => !list[n]);
  if (unknown.length) throw new OppError(400, 'UNKNOWN_INDUSTRY', `Not in the industry list: ${unknown.join(', ')}`);
  const offerings = toNameList(body.businessOfferings).map((x) => cleanWords(x, 120)).filter(Boolean);
  const icp = await readIcp(clientId);
  const ctx = { ...((icp && icp.context_json) || {}), target_customer_industries: [...new Set(wanted)], business_offerings: offerings };
  const q = icp
    ? supabase.schema('admin').from('client_icp').update({ context_json: ctx }).eq('client_id', clientId)
    : supabase.schema('admin').from('client_icp').insert({ client_id: clientId, context_json: ctx });
  const { error } = await q;
  if (error) throw new Error(`admin.client_icp save failed: ${error.message}`);
  return getOppProfile(clientId);
}

// ---------------------------------------------------------------------
function registerFindOpportunitiesRoute(app) {
  // ---- admin ----
  app.post('/find-opportunities/run/:clientId', (req, res) => {
    const { clientId } = req.params;
    if (!UUID.test(clientId)) return res.status(400).json({ ok: false, error: 'Not a valid client id.' });
    if (isRunning(clientId)) return res.status(409).json({ ok: false, error: 'A run is already going for this client.' });
    const days = (req.body && req.body.days) || req.query.days;
    setImmediate(async () => {
      try {
        const sched = await clientSchedule(clientId).catch(() => null);        // same news source as the client's schedule
        await runForClient(clientId, { days, source: (sched && sched.source) || 'Exa' });
      } catch (e) { console.error('[OPP] run failed:', e.message); }
    });
    return res.status(202).json({ ok: true, started: true, clientId });
  });

  app.get('/find-opportunities/run/:clientId', async (req, res) => {
    const { clientId } = req.params;
    if (!UUID.test(clientId)) return res.status(400).json({ ok: false, error: 'Not a valid client id.' });
    try {
      const { count: rows } = await supabase.from('opp_opportunities').select('id', { count: 'exact', head: true }).eq('client_id', clientId);
      const { count: signals } = await supabase.from('opp_signals').select('id', { count: 'exact', head: true }).eq('client_id', clientId);
      const { data: latest } = await supabase.from('opp_opportunities').select('last_updated_at').eq('client_id', clientId)
        .order('last_updated_at', { ascending: false }).limit(1);
      let profile = null;
      let searches = [];
      try {
        const p = await readClientProfile(clientId);
        profile = { problems: p.problems, warnings: p.warnings };
        // the search lines this client's next run will send to Exa (built from the profile, read-only in the admin console)
        if (!p.problems.length) {
          const last = lastRun(clientId);
          const found = new Map(((last && last.searchResults) || []).map((r) => [r.query, r]));
          searches = buildSearches(p).map((s) => ({
            type: s.type,
            industry: s.industry,
            query: s.query,
            lastFound: found.has(s.query) ? found.get(s.query).found : null,
            lastError: found.has(s.query) ? found.get(s.query).error : null,
          }));
        }
      } catch (e) { profile = { problems: [e.message], warnings: [] }; }
      return res.json({
        ok: true,
        running: isRunning(clientId),
        lastRun: lastRun(clientId),
        totals: { rows: rows || 0, signals: signals || 0, lastSavedAt: (latest && latest[0] && latest[0].last_updated_at) || null },
        profile,
        searches,
        schedule: await clientSchedule(clientId).catch(() => null),   // the client's normal schedule (admin.prompts) - read only here
      });
    } catch (e) {
      return res.status(500).json({ ok: false, error: e.message });
    }
  });

  // the industry list for the admin "Who buys from this client" chips (from public.opp_industries)
  // rewrite this client's Find Opportunities text on the landing page now (from the rows already saved, no search)
  app.post('/find-opportunities/highlight/:clientId', (req, res) => {
    const { clientId } = req.params;
    if (!UUID.test(clientId)) return res.status(400).json({ ok: false, error: 'Not a valid client id.' });
    refreshOppHighlights(clientId);
    return res.status(202).json({ ok: true, started: true, clientId });
  });

  // admin adds an industry to the shared "who buys" list (public.opp_industries) - used by every client
  app.post('/find-opportunities/industries', async (req, res) => {
    try {
      const out = await addIndustry(req.body || {});
      return res.json({ ok: true, added: out.added, name: out.name, industries: out.industries });
    } catch (e) {
      return res.status(e.httpStatus || 500).json({ ok: false, error: e.message });
    }
  });

  // this client's Find Opportunities setup (who buys + what we sell to businesses), shown in Data Collection
  app.get('/find-opportunities/profile/:clientId', async (req, res) => {
    const { clientId } = req.params;
    if (!UUID.test(clientId)) return res.status(400).json({ ok: false, error: 'Not a valid client id.' });
    try { return res.json({ ok: true, ...(await getOppProfile(clientId)) }); } catch (e) { return res.status(500).json({ ok: false, error: e.message }); }
  });
  app.put('/find-opportunities/profile/:clientId', async (req, res) => {
    const { clientId } = req.params;
    if (!UUID.test(clientId)) return res.status(400).json({ ok: false, error: 'Not a valid client id.' });
    try { return res.json({ ok: true, ...(await saveOppProfile(clientId, req.body || {})) }); } catch (e) { return res.status(e.httpStatus || 500).json({ ok: false, error: e.message }); }
  });

  app.get('/find-opportunities/industries', async (req, res) => {
    try {
      const clientId = UUID.test(String(req.query.clientId || '')) ? String(req.query.clientId) : '';
      return res.json({ ok: true, industries: industryList(await loadIndustries(clientId)) });   // shared + this client's own
    } catch (e) {
      return res.status(500).json({ ok: false, error: e.message });
    }
  });

  // ---- dashboard ----
  app.get('/find-opportunities/list', handle(async (who, req) => listOpportunities(who, req.query || {})));
  app.get('/find-opportunities/types', handle(async (who) => {
    const p = await readClientProfile(who.clientId);
    return { types: p.types.map((t) => t.name) };
  }));
  app.get('/find-opportunities/item/:id', handle(async (who, req) => getItem(who, req.params.id)));
  app.get('/find-opportunities/company/:id', handle(async (who, req) => getCompany(who, req.params.id)));   // 22 Dec: a similar company
  app.post('/find-opportunities/item/:id/opened', handle(async (who, req) => markOpened(who, req.params.id)));
  app.delete('/find-opportunities/item/:id/opened', handle(async (who, req) => restoreStatus(who, req.params.id)));

  // landing page highlights: add Find Opportunities to the shared highlight list at start (so the intro and
  // conclusion include it even before this server's first run)
  registerOppHighlights().catch((e) => console.error('[Find Opportunities] highlights not added:', e.message));

  // the daily run is started by modules/scheduler.js (same time as the client's other modules)
  console.log(`[Find Opportunities] daily run ${String(process.env.OPP_DAILY || '').toLowerCase() === 'on' ? 'ON' : 'OFF'} - at each client's schedule time (admin.prompts)`);

  console.log('[Find Opportunities] /find-opportunities routes ready');
}

module.exports = { registerFindOpportunitiesRoute };
