/**
 * modules/findOpportunities/runOpp.js
 *
 * ONE FULL FIND OPPORTUNITIES RUN FOR ONE CLIENT:
 *   1 collect (Exa)  ->  2 clean (code)  ->  links already saved for this client are skipped
 *   3 AI reader      ->  4 region check (code)  ->  5 one company per name (database)
 *   6 company industry must be a "who buys" industry (code)  ->  7 join repeats into rows (code)
 *   8 AI fit check per row ("could they buy what this client sells?")  ->  9 save rows + signals
 *
 * runForClient(clientId, { days?, source?, fromRead? }) -> summary (also kept in memory for the status route)
 *   days      how far back. Default: 30 on the client's first run (no rows yet), else 3.
 *   fromRead  (tests) an oppRead_*.json result: steps 1-3 are skipped, no Exa and no reader cost.
 */

const { createClient } = require('@supabase/supabase-js');
const { LIMITS } = require('./constants');
const { collectNews, readClientProfile, getOppModuleId } = require('./collectNews');
const { cleanNews } = require('./cleanNews');
const { readNews } = require('./readNews');
const { regionCheck, industryCheck, askFit, loadFitPrompt } = require('./fitCheck');
const { groupByCompany, findOrAddCompany, mostUsed, cleanName } = require('./companyMatch');
const { rowsOfCompany, saveRow } = require('./saveOpportunities');
const { fillCompanyFacts, needsFacts } = require('./companyFacts');
const { indexForChatSoon } = require('./oppChatIndex');

const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY);

const running = new Map();     // clientId -> started at
const lastRuns = new Map();    // clientId -> last summary

const isRunning = (clientId) => running.has(clientId);
const lastRun = (clientId) => lastRuns.get(clientId) || null;

/** links this client already has saved (so a daily run never reads or saves them again) */
async function savedUrlsOf(clientId, urls) {
  const found = new Set();
  // small batches: the database refuses very long request addresses ("URI too long")
  for (let i = 0; i < urls.length; i += 15) {
    const part = urls.slice(i, i + 15);
    const { data, error } = await supabase.from('opp_signals').select('url').eq('client_id', clientId).in('url', part);
    if (error) throw new Error(`opp_signals read failed: ${error.message}`);
    (data || []).forEach((r) => found.add(r.url));
  }
  return found;
}

async function hasRows(clientId) {
  const { count } = await supabase.from('opp_opportunities').select('id', { count: 'exact', head: true }).eq('client_id', clientId);
  return (count || 0) > 0;
}

async function runForClient(clientId, opts = {}) {
  if (running.has(clientId)) throw new Error('a Find Opportunities run is already going for this client');
  running.set(clientId, new Date().toISOString());
  const t0 = Date.now();
  const log = (m) => console.log(`[OPP ${clientId.slice(0, 8)}] ${m}`);
  const summary = {
    clientId, startedAt: new Date().toISOString(), finishedAt: null, status: 'running', error: null,
    days: null, counts: {}, dropped: [], saved: [],
  };
  lastRuns.set(clientId, summary);
  const drop = (step, item, why) => summary.dropped.push({ step, url: item.url, title: item.title || item.headline, company: item.company, why });

  try {
    // ---- profile ----
    const profile = await readClientProfile(clientId);
    if (profile.problems.length) throw new Error(`client profile problems: ${profile.problems.join(' | ')}`);
    summary.client = profile.companyName;

    let signals;
    const articleByUrl = new Map();   // DI chat (DR_OPP_IN_CHAT=on): the articles read, rewritten later for the chat search
    if (opts.fromRead) {
      signals = opts.fromRead.kept || [];
      summary.days = opts.fromRead.days;
      summary.counts.readKept = signals.length;
      log(`test mode: ${signals.length} signals from a saved reader result`);
    } else {
      const days = Number(opts.days) || ((await hasRows(clientId)) ? LIMITS.DAILY_RUN_DAYS : LIMITS.FIRST_RUN_DAYS);
      summary.days = days;

      // ---- 1 collect ----
      log(`collect: last ${days} days`);
      const col = await collectNews(clientId, { days, source: opts.source || 'Exa' });
      summary.counts.searches = col.searches.length;
      // links found per search line (shown under each line in the admin console)
      summary.searchResults = col.searches.map((s) => ({ query: s.query, found: s.found || 0, error: s.error || null }));
      summary.counts.linksFound = col.counts.found;
      summary.counts.linksKept = col.items.length;

      // ---- 2 clean ----
      const moduleId = profile.moduleId;
      const cl = await cleanNews(col.items, { clientId, moduleId, windowDays: days });
      cl.dropped.forEach((d) => drop(`clean: ${d.step}`, d, d.reason));
      summary.counts.afterClean = cl.kept.length;

      // links already saved for this client: not read again
      const known = await savedUrlsOf(clientId, cl.kept.map((i) => i.url));
      const toRead = cl.kept.filter((i) => !known.has(i.url));
      summary.counts.alreadySaved = cl.kept.length - toRead.length;
      toRead.forEach((i) => { if (i.url && i.text) articleByUrl.set(i.url, { title: i.title, text: i.text }); });

      // ---- 3 AI reader ----
      log(`AI reader: ${toRead.length} articles`);
      const rd = await readNews(toRead, profile, { windowDays: days });
      rd.dropped.forEach((d) => drop('AI reader', d, d.reason));
      rd.failed.forEach((d) => drop('AI reader (failed)', d, d.reason));
      summary.counts.readKept = rd.kept.length;
      summary.counts.readFailed = rd.failed.length;
      signals = rd.kept;
    }

    // ---- 4 region (code) ----
    const inRegion = [];
    for (const s of signals) {
      const r = regionCheck(s, profile);
      if (r.ok) inRegion.push(s); else drop('region', s, r.why);
    }
    summary.counts.inRegion = inRegion.length;

    // links this client already has saved (a re-run of the same news): not checked or saved again
    const savedBefore = await savedUrlsOf(clientId, inRegion.map((x) => x.url));
    const fresh = inRegion.filter((x) => { if (savedBefore.has(x.url)) { drop('already saved', x, 'link already saved for this client'); return false; } return true; });
    summary.counts.newLinks = fresh.length;

    // ---- 5 + 6 + 7 company, industry, rows ----
    const fitPrompt = await loadFitPrompt();
    const groups = groupByCompany(fresh);
    let rowsChecked = 0;
    let rowsFit = 0;
    let rowsAdded = 0;
    let rowsJoined = 0;
    let signalsAdded = 0;
    let fitFailed = 0;
    const savedCompanies = new Map();
    log(`${groups.size} companies to check`);
    for (const g of groups.values()) {
      // 22 Dec: look the company up WITHOUT adding it; it is added only when one of its rows is saved (below),
      // so companies that fail the industry or fit check are not left in opp_companies.
      let company = await findOrAddCompany(g, { addIfMissing: false });
      const known = company || { name: cleanName(g), industry: mostUsed(g.signals.map((s) => s.industry)) };
      const ind = industryCheck(known.industry, profile);
      if (!ind.ok) { g.signals.forEach((s) => drop('industry', s, ind.why)); continue; }

      for (const row of rowsOfCompany(g.signals)) {
        const main = row.events[0].main;
        rowsChecked++;
        // ---- 8 AI fit ----
        const fit = await askFit({
          companyName: known.name, industry: known.industry, type: row.type,
          headline: main.headline, summary: main.summary, title: main.title,
        }, profile, fitPrompt);
        if (fit.failed) fitFailed++;
        if (!fit.fits) { row.events.forEach((e) => drop('fit', e.main, fit.why)); continue; }
        rowsFit++;
        // ---- 9 save ---- (the company is added now, the first time one of its rows is saved)
        if (!company) company = await findOrAddCompany(g);
        const res = await saveRow(clientId, company, row, fit);
        if (res.added) rowsAdded++; else if (res.signalsAdded || res.linksAdded) rowsJoined++;
        signalsAdded += res.signalsAdded;
        savedCompanies.set(company.id, company);
        summary.saved.push({ company: company.name, type: row.type, date: row.latestDate, headline: main.headline, fitReason: fit.fitReason, newRow: res.added, signals: res.signalsAdded });
      }
    }
    Object.assign(summary.counts, { companies: groups.size, rowsChecked, rowsFit, rowsAdded, rowsJoined, signalsAdded, fitFailed });

    // ---- 10 company facts (once per company, never guessed) ----
    let factsChecked = 0;
    let factsFound = 0;
    if (!opts.skipFacts) {
      const toCheck = [...savedCompanies.values()].filter(needsFacts);
      log(`company facts: ${toCheck.length} companies`);
      for (const c of toCheck) {
        const f = await fillCompanyFacts(c);
        if (f.checked) factsChecked++;
        if (f.found.length) factsFound++;
      }
    }
    Object.assign(summary.counts, { factsChecked, factsFound });
    summary.status = 'done';
    log(`done: ${rowsAdded} new rows, ${rowsJoined} rows updated, ${signalsAdded} signals saved`);
    // landing page "Latest Highlights": rewrite this module's text when something new was saved (like the other modules do)
    if (rowsAdded || rowsJoined) refreshOppHighlights(clientId);
    // DI chat: the rows added / updated in this run go to the chat's search (only when DR_OPP_IN_CHAT=on; never stops the run)
    if (rowsAdded || rowsJoined) indexForChatSoon(clientId, articleByUrl);
  } catch (e) {
    summary.status = 'failed';
    summary.error = e.message;
    log(`FAILED: ${e.message}`);
  } finally {
    summary.finishedAt = new Date().toISOString();
    summary.seconds = Math.round((Date.now() - t0) / 1000);
    running.delete(clientId);
  }
  return summary;
}

// ---------------------------------------------------------------------
// Landing page highlights (shared modules/highlightGenerator.js). Find Opportunities adds itself there with its own
// table and fields; the same AI prompt (daily_highlight_v1), the same "newest day only" rule and number check are used.
// ---------------------------------------------------------------------
const OPP_HIGHLIGHT_CONFIG = {
  label: 'Find Opportunities',
  table: 'opp_opportunities',            // one row = one company + type for this client (what the tab lists)
  titleField: 'headline',
  tagField: 'opportunity_type',
  dateField: 'latest_event_date',        // the event date, like the news date the other modules use
  fieldLabels: {                         // what the AI is told about each row
    company_name: 'Company',
    opportunity_type: 'Type',
    headline: 'Title',
    summary: 'Summary',
    fit_reason: 'Why it fits the client',
  },
};
let oppModuleIdForHighlights = null;
async function registerOppHighlights() {
  if (oppModuleIdForHighlights) return oppModuleIdForHighlights;
  const id = await getOppModuleId();
  require('../highlightGenerator').registerModule(id, OPP_HIGHLIGHT_CONFIG);
  oppModuleIdForHighlights = id;
  return id;
}
function refreshOppHighlights(clientId) {
  registerOppHighlights()
    .then((id) => require('../highlightGenerator').refreshHighlightsSoon(clientId, id))
    .catch((e) => console.error('[OPP] highlight refresh failed:', e.message));   // never stops the run
}

/**
 * The daily run: every client with Find Opportunities switched on and a complete profile, one after another
 * (one at a time, so the AI limit of the whole account is never passed). Clients with profile problems are skipped.
 */
async function runAllClients() {
  const { data: clients, error } = await supabase.schema('admin').from('clients').select('id, company_name');
  if (error) throw new Error(`admin.clients read failed: ${error.message}`);
  const results = [];
  for (const c of clients || []) {
    let profile;
    try { profile = await readClientProfile(c.id); } catch (e) { results.push({ client: c.company_name, skipped: e.message }); continue; }
    if (profile.problems.length) { results.push({ client: c.company_name, skipped: profile.problems.join(' | ') }); continue; }
    if (isRunning(c.id)) { results.push({ client: c.company_name, skipped: 'already running' }); continue; }
    const r = await runForClient(c.id, {});
    results.push({ client: c.company_name, status: r.status, error: r.error, counts: r.counts });
  }
  console.log('[OPP] daily run finished:', JSON.stringify(results.map((r) => ({ client: r.client, status: r.status || 'skipped', why: r.skipped || r.error || null }))));
  return results;
}

/** Company facts for every company this client already has rows for (those never checked, or older than 30 days). */
async function fillFactsForClient(clientId) {
  const { data: rows, error } = await supabase.from('opp_opportunities').select('company_id').eq('client_id', clientId);
  if (error) throw new Error(`opp_opportunities read failed: ${error.message}`);
  const ids = [...new Set((rows || []).map((r) => r.company_id))];
  const out = { companies: ids.length, checked: 0, withFacts: 0, results: [] };
  for (let i = 0; i < ids.length; i += 40) {
    const { data: comps } = await supabase.from('opp_companies').select('*').in('id', ids.slice(i, i + 40));
    for (const c of (comps || []).filter(needsFacts)) {
      const f = await fillCompanyFacts(c);
      if (f.checked) out.checked++;
      if (f.found.length) out.withFacts++;
      out.results.push({ company: c.name, found: f.found, why: f.why });
    }
  }
  return out;
}

// ---------------------------------------------------------------------
// The client's schedule = the SAME schedule as its other modules (admin.prompts: schedule_time, source, frequency,
// set on any prompt card in Data Collection - saving the time there updates every prompt of the client).
// ---------------------------------------------------------------------
async function clientSchedule(clientId) {
  const { data, error } = await supabase.schema('admin').from('prompts')
    .select('schedule_time, source, frequency, is_active').eq('client_id', clientId)
    .not('schedule_time', 'is', null).limit(1).maybeSingle();
  if (error) throw new Error(`admin.prompts read failed: ${error.message}`);
  return data ? { scheduleTime: String(data.schedule_time).slice(0, 5), source: data.source || 'Exa', frequency: data.frequency || 'daily', isActive: data.is_active !== false } : null;
}

// scheduled runs (from modules/scheduler.js) wait in one line: one OPP run at a time, so clients due at the same
// minute do not fight over the AI limit
const queue = [];
let queueBusy = false;
function queueScheduledRun(clientId, source) {
  if (queue.some((j) => j.clientId === clientId) || isRunning(clientId)) return false;
  queue.push({ clientId, source: source || 'Exa' });
  setImmediate(runQueue);
  return true;
}
// the other modules' jobs still going (pipeline_job_status, the shared job table of all modules). A row not updated
// for 30 minutes is treated as stuck, not running, so a crashed job never blocks Find Opportunities.
const BUSY_STATUSES = ['running', 'paused_rate_limited'];
async function otherJobsRunning() {
  const { data, error } = await supabase.from('pipeline_job_status').select('*').in('status', BUSY_STATUSES).limit(500);
  if (error) { console.error('[OPP] could not read pipeline_job_status:', error.message); return 0; }
  const fresh = Date.now() - 30 * 60 * 1000;
  return (data || []).filter((r) => {
    const t = new Date(r.updated_at || r.created_at || r.started_at || 0).getTime();
    return t >= fresh;
  }).length;
}

// waits until the other modules of this schedule are finished (or the max wait has passed)
async function waitForOtherModules() {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  await sleep(60 * 1000);                                   // give the other jobs of this minute time to register
  const until = Date.now() + LIMITS.WAIT_FOR_OTHERS_MAX_MINUTES * 60 * 1000;
  for (;;) {
    const n = await otherJobsRunning();
    if (!n) return true;
    if (Date.now() >= until) { console.log(`[OPP] still ${n} other job(s) running after ${LIMITS.WAIT_FOR_OTHERS_MAX_MINUTES} min - starting anyway`); return false; }
    console.log(`[OPP] waiting: ${n} job(s) of other modules still running`);
    await sleep(LIMITS.WAIT_CHECK_EVERY_MINUTES * 60 * 1000);
  }
}

async function runQueue() {
  if (queueBusy) return;
  queueBusy = true;
  try {
    while (queue.length) {
      await waitForOtherModules();                        // Find Opportunities starts only after the other modules finish
      const job = queue.shift();
      if (isRunning(job.clientId)) continue;
      try {
        const p = await readClientProfile(job.clientId);
        if (p.problems.length) { console.log(`[OPP] scheduled run skipped for ${p.companyName}: ${p.problems.join(' | ')}`); continue; }
        console.log(`[OPP] scheduled run starting for ${p.companyName} (${job.source})`);
        await runForClient(job.clientId, { source: job.source });
      } catch (e) {
        console.error(`[OPP] scheduled run failed for ${job.clientId.slice(0, 8)}:`, e.message);
      }
    }
  } finally {
    queueBusy = false;
  }
}

module.exports = { runForClient, runAllClients, fillFactsForClient, isRunning, lastRun, clientSchedule, queueScheduledRun, registerOppHighlights, refreshOppHighlights };
