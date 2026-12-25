/**
 * scripts/testCustomToTabs.js
 *
 * 26 Dec (Govind, IM review slide 13): a custom source that was read fine is ALSO handed to the dashboard tabs,
 * as one article, through the SAME steps as fetched news (modules/customSources/sendToTabs.js, runSource.js,
 * pipelineRunner.js preloaded articles, competitiveIntelligence/newsRun.js given items, llmRelevanceProcessor.js
 * sub-tab of an uploaded article). Everything is faked: no database, no Redis, no search, no AI.
 *
 *   node scripts/testCustomToTabs.js
 */
'use strict';
const path = require('path');
const Module = require('module');

process.env.SUPABASE_URL = process.env.SUPABASE_URL || 'http://fake';
process.env.SUPABASE_KEY = process.env.SUPABASE_KEY || 'fake';
delete process.env.CS_TO_TABS;

// ── a small fake database: tables of rows, eq / neq / in filters, insert returns a row ──
let db = {};
const rowsOf = (t) => (db[t] = db[t] || []);
function query(table) {
  const filters = [];
  let op = 'select'; let payload = null; let one = false; let head = false; let countWanted = false;
  const q = {
    select(cols, opts) { if (opts && opts.head) head = true; if (opts && opts.count) countWanted = true; return q; },
    eq(c, v) { filters.push((r) => (c.includes('.') ? r[c.split('.')[1]] === v : r[c] === v)); return q; },
    neq(c, v) { filters.push((r) => r[c] !== v); return q; },
    in(c, v) { filters.push((r) => v.includes(r[c])); return q; },
    gte() { return q; }, lte() { return q; }, order() { return q; }, limit() { return q; }, range() { return q; },
    maybeSingle() { one = true; return q; }, single() { one = true; return q; },
    insert(p) { op = 'insert'; payload = p; return q; },
    update(p) { op = 'update'; payload = p; return q; },
    then(ok, bad) {
      let res;
      if (op === 'insert') { const r = { id: `${table}-${rowsOf(table).length + 1}`, ...payload }; rowsOf(table).push(r); res = { data: one ? r : [r], error: null }; }
      else if (op === 'update') { rowsOf(table).filter((r) => filters.every((f) => f(r))).forEach((r) => Object.assign(r, payload)); res = { data: null, error: null }; }
      else {
        const hit = rowsOf(table).filter((r) => filters.every((f) => f(r)));
        res = head || countWanted ? { data: head ? null : hit, count: hit.length, error: null } : { data: one ? hit[0] || null : hit, error: null };
      }
      return Promise.resolve(res).then(ok, bad);
    },
  };
  return q;
}
const fakeSupabase = { from: (t) => query(t), schema: (s) => ({ from: (t) => query(`${s}.${t}`) }) };

// ── fakes for the pipeline steps (recorded calls) ──
const calls = [];
const rec = (name) => (...args) => { calls.push({ name, args }); return undefined; };
let fetchCalls = 0;
const fakes = {
  '@supabase/supabase-js': { createClient: () => fakeSupabase },
  './fetcher': { fetchArticles: async () => { fetchCalls += 1; return [{ title: 'From search', url: 'https://news.example/a', text: 'x'.repeat(300), publishedDate: '2026-12-20' }]; } },
  './queueManager': { sortByNewest: (a) => a, pushToQueue: async (a) => { calls.push({ name: 'pushToQueue', args: [a] }); db.__queue = a; return 'raw:q'; }, readBatch: async (k, s, n) => (db.__queue || []).slice(s, s + n), getQueueLength: async () => (db.__queue || []).length, setStatus: async () => {}, redis: { expire: async () => {} }, refreshLock: async () => {} },
  './deduplicator': { removeUrlDuplicates: async (a, c, m) => { calls.push({ name: 'removeUrlDuplicates', args: [a, c, m] }); return a; }, commitUrlSeen: async () => {} },
  './topicDedup': { removeSameTopicArticles: async (a) => { calls.push({ name: 'removeSameTopicArticles', args: [a] }); return a; }, commitTopicSeen: async () => {}, claimArticle: async () => ({}), compareHeadlines: () => 0 },
  './qualityFilter': { filterLowQualityArticles: async (a, o) => { calls.push({ name: 'filterLowQualityArticles', args: [a, o] }); return a; } },
  './processedQueue': { pushToProcessedQueue: async (a) => { db.__processed = a; return 'processed:q'; }, pullProcessedBatch: async () => [], getProcessedQueueLength: async () => 0, pullProcessedBatchReliable: async () => [], clearFromProcessing: async () => {}, recoverProcessingList: async () => {} },
  './jobStatusTracker': { startJobTracking: rec('startJobTracking'), updateJobStage: async () => {}, markFullyCompleted: rec('markFullyCompleted'), failJobTracking: rec('failJobTracking'), recordJobContext: async () => {}, getJobResumeAttempts: async () => 0, markJobPaused: async () => {} },
  './concurrencyLimiter': { acquireLLMSlot: async () => {}, releaseLLMSlot: () => {} },
  './highlightGenerator': { refreshHighlightsSoon: () => {} },
  './trendClustering': { runPromotionCheck: async () => {}, runWeeklyScoring: async () => {}, matchSignalToTrend: async () => null },
};
const fakeProcessor = {
  processQueueInBatches: async (key, clientId, industry, jobId, moduleId, submoduleId) => { calls.push({ name: 'processQueueInBatches', args: [key, clientId, industry, jobId, moduleId, submoduleId, db.__processed] }); return { relevant: 1, irrelevant: 0 }; },
  hasRelevancePrompt: () => true, FORWARD_OUTLOOK_MODULE_ID: 'mod-fo', MARKET_DYNAMICS_MODULE_ID: 'mod-md',
};
// the competitor run's own steps
const ciSaved = [];
const ciFakes = {
  './constants': { CI_MODULE_ID: 'mod-ci', LIMITS: { MAX_FIRECRAWL_PER_NEWS_RUN: 1, MAX_AI_READS_FIRST_RUN: 5, MAX_AI_READS_PER_SECTION: 5, NEWS_MAX_DAYS: 30, NEWS_MIN_DAYS: 2, NEWS_FIRST_RUN_DAYS: 30, RETRY_FAILED_DAYS: 7, MIN_ARTICLE_CHARS: 200 } },
  './webTools': { clean: (t, n) => String(t || '').slice(0, n || 9999), hostOf: (u) => { try { return new URL(u).hostname; } catch (e) { return ''; } }, rootDomain: (h) => h, makeCounter: () => ({ exa: 0, firecrawl: 0 }), countryProfileFor: () => ({ name: 'India' }) },
  './collector': {
    brandTerms: (c) => [c.name.toLowerCase()],
    collectNews: async () => { calls.push({ name: 'collectNews' }); return []; },
    collectTopicNews: async () => { calls.push({ name: 'collectTopicNews' }); return { items: [] }; },
    readArticle: async () => { calls.push({ name: 'readArticle' }); return {}; },
    precheck: (it, comp) => (String(it.text).toLowerCase().includes(comp.name.toLowerCase()) ? null : 'competitor not named'),
  },
  './reader': { loadSignals: async () => ({ enabledCount: 3 }), readArticle: async (it) => ({ outcome: 'keep', change: { signal: { name: 'Leadership changes', category: 'People' }, title: it.title, summary: 's', importance: 'High' } }) },
  './changeStore': { loadKnownNews: async () => [], findSameNews: async () => null, rememberNews: () => {}, saveChange: async (x) => { ciSaved.push(x); return { outcome: 'saved', changeId: 'chg1', verified: true }; }, joinSplitCards: async () => ({ joined: 0 }) },
  './cardWriter': { writeDueCards: async () => ({ written: 0 }) },
  './activity': {}, '../highlightGenerator': { refreshHighlightsSoon: () => {} },
};
const origLoad = Module._load;
Module._load = function load(request, parent, ...rest) {
  const from = (parent && parent.filename) || '';
  if (request === '@supabase/supabase-js') return fakes[request];
  if (/competitiveIntelligence[\\/]newsRun\.js$/.test(from) && ciFakes[request]) return ciFakes[request];
  if (/pipelineRunner\.js$/.test(from)) {
    if (request === './llmRelevanceProcessor') return fakeProcessor;
    if (fakes[request]) return fakes[request];
    if (request === './competitiveIntelligence/newsRun' || request === './competitiveIntelligence/pageWatch') return {};
  }
  if (/llmRelevanceProcessor\.js$/.test(from)) {
    const stub = {
      '@qdrant/js-client-rest': { QdrantClient: function Q() {} }, '@xenova/transformers': { pipeline: async () => async () => ({ data: [] }) },
      uuid: { v4: () => 'u' }, axios: {}, './llmClient': {}, './marketDynamics': {}, './marketDynamics/tables': {}, './marketInsights': {},
      './placeNames': { standardPlaces: () => [], placeCovers: () => false }, './promptStore': { getPrompt: async () => null, fillPrompt: (t) => t },
      './sustainabilityImpact': {}, './jobStatusTracker': fakes['./jobStatusTracker'], './processedQueue': fakes['./processedQueue'],
      './queueManager': fakes['./queueManager'], './trendClustering': fakes['./trendClustering'], './deduplicator': fakes['./deduplicator'], './topicDedup': fakes['./topicDedup'],
    };
    if (request in stub) return stub[request];
  }
  if (/customSources[\\/]runSource\.js$/.test(from) && runSourceFakes[request]) return runSourceFakes[request];
  return origLoad.call(this, request, parent, ...rest);
};
let report = [];
let runSourceFakes = {};

const ROOT = path.join(__dirname, '..', 'modules');
const tabs = require(path.join(ROOT, 'customSources', 'sendToTabs.js'));

let pass = 0; let fail = 0;
async function check(name, fn) {
  try {
    const r = await fn();
    if (r === true) { pass += 1; console.log(`  ok   ${name}`); } else { fail += 1; console.log(`  FAIL ${name}\n       ${JSON.stringify(r).slice(0, 700)}`); }
  } catch (e) { fail += 1; console.log(`  FAIL ${name}\n       threw: ${e.stack}`); }
}
const LONG = 'Rival Paints closes a 50 million dollar funding round led by a growth investor to expand its plants. '.repeat(4);

(async () => {
  console.log('Custom sources to the dashboard tabs (slide 13)');

  // ── the article made from the source ──
  await check('a typed text / uploaded file becomes ONE article: all its text, its name as title, today as date, an address of its own (one per read version), marked as uploaded', async () => {
    const now = new Date('2026-12-26T03:00:00Z');
    const a = tabs.articleFromSource({ job: { sourceId: 's1', sourceName: 'Funding note', kind: 'text' }, read: { title: 'Funding note', parts: [{ text: 'First part.' }, { text: '  Second part. ' }, { text: '' }] }, documentId: 'd9', now });
    return (a.text === 'First part.\n\nSecond part.' && a.title === 'Funding note' && a.publishedDate === now.toISOString()
      && a.url === 'https://custom-source.invalid/s1/d9' && a.fromUpload === true && a.customSourceId === 's1') || a;
  });
  await check('a website keeps its own address and the date the page states; a future date or no date -> today', async () => {
    const now = new Date('2026-12-26T03:00:00Z');
    const web = tabs.articleFromSource({ job: { sourceId: 's2', sourceName: 'x', url: 'https://news.example/jsw' }, read: { title: 'JSW Dulux names CFO', parts: [{ text: 'T' }], publishedAt: '2026-12-16T10:00:00Z' }, documentId: 'd1', now });
    const future = tabs.articleFromSource({ job: { sourceId: 's3', url: 'https://a.example/x' }, read: { parts: [{ text: 'T' }], publishedAt: '2027-05-01' }, now });
    const bad = tabs.articleFromSource({ job: { sourceId: 's4' }, read: { parts: [{ text: 'T' }], publishedAt: 'not a date' }, now });
    return (web.url === 'https://news.example/jsw' && web.title === 'JSW Dulux names CFO' && web.publishedDate === '2026-12-16T10:00:00.000Z'
      && future.publishedDate === now.toISOString() && bad.publishedDate === now.toISOString()) || { web, future, bad };
  });

  // ── which news tabs ──
  function clientData() {
    db = {};
    rowsOf('admin.clients').push({ id: 'c1', industry: 'Paints & Coatings', enabled_modules: ['mod-md', 'mod-policy', 'mod-ci', 'mod-opp', 'mod-fo'] });
    rowsOf('admin.prompts').push(
      { client_id: 'c1', is_active: true, module_id: 'mod-md', submodule_id: 'sub-md2', created_at: '2026-02-01' },
      { client_id: 'c1', is_active: true, module_id: 'mod-md', submodule_id: 'sub-md1', created_at: '2026-01-01' },
      { client_id: 'c1', is_active: true, module_id: 'mod-policy', submodule_id: 'sub-pol-off', created_at: '2026-01-01' },
      { client_id: 'c1', is_active: true, module_id: 'mod-policy', submodule_id: 'sub-pol', created_at: '2026-01-02' },
      { client_id: 'c1', is_active: true, module_id: tabs.CI_MODULE_ID, submodule_id: 'sub-ci', created_at: '2026-01-01' },
      { client_id: 'c1', is_active: true, module_id: 'mod-opp', submodule_id: 'sub-opp', created_at: '2026-01-01' },
      { client_id: 'c1', is_active: true, module_id: 'mod-sus', submodule_id: 'sub-sus', created_at: '2026-01-01' },
      { client_id: 'c1', is_active: false, module_id: 'mod-fo', submodule_id: 'sub-fo', created_at: '2026-01-01' });
    rowsOf('admin.client_signals').push(...['sub-md1', 'sub-md2', 'sub-pol', 'sub-ci', 'sub-opp', 'sub-sus', 'sub-fo'].map((s) => ({ client_id: 'c1', is_enabled: true, submodule_id: s })));
    rowsOf('admin.competitors').push({ id: 'k1', client_id: 'c1', is_active: true, name: 'JSW Dulux' }, { id: 'k2', client_id: 'c1', is_active: true, name: 'Berger' }, { id: 'k3', client_id: 'c1', is_active: false, name: 'Old Co' });
    // the client's CI module id is the real one in the list
    rowsOf('admin.clients')[0].enabled_modules.push(tabs.CI_MODULE_ID);
  }
  const deps = () => ({ supabase: fakeSupabase, getOppModuleId: async () => 'mod-opp' });

  await check('news tabs: one per tab the client has an active prompt for (the oldest prompt whose sub-tab has signals on); never Competitor or Find Opportunities; a tab switched off for the client or with no active prompt is left out', async () => {
    clientData();
    const r = await tabs.newsTabsOf('c1', deps());
    const got = r.tabs.map((t) => `${t.moduleId}/${t.submoduleId}`).join(',');
    return (got === 'mod-md/sub-md1,mod-policy/sub-pol' && r.ciOn === true && r.client.industry === 'Paints & Coatings') || { got, ciOn: r.ciOn };
  });

  // fake shared steps (the real ones are only CALLED by the custom source pipeline)
  function fakeSteps2(opts = {}) {
    const log = [];
    const st = {
      removeUrlDuplicates: async (a, c, m) => { log.push(`url:${m}`); return opts.seenLink ? [] : a; },
      filterLowQualityArticles: async (a, o) => { log.push(`quality:${o.lookbackDays}`); return opts.lowQuality ? [] : a; },
      removeSameTopicArticles: async (a, c, m) => { log.push(`topic:${m}`); return opts.sameTopic ? [] : a; },
      processor: {
        hasRelevancePrompt: (m) => m !== 'mod-noprompt',
        processArticlesForRelevance: async (a, c, ind, jobId, m, sub) => { log.push(`ai:${m}:${sub}:${a.length}:${a[0].fromUpload}`); if (opts.aiThrows === m) throw new Error('ai down'); return { relevant: opts.irrelevant ? 0 : 1, irrelevant: opts.irrelevant ? 1 : 0 }; },
      },
      jobs: {
        startJobTracking: async (jobId, c, label, sub) => { log.push(`job:${label}:${sub}`); },
        recordJobContext: async () => {}, updateJobStage: async () => {},
        markFullyCompleted: async () => { log.push('done'); }, failJobTracking: async (j, stage) => { log.push(`failed:${stage}`); },
      },
      slots: { acquireLLMSlot: async () => { log.push('slot'); }, releaseLLMSlot: () => { log.push('release'); } },
      highlights: { refreshHighlightsSoon: (c, m) => { log.push(`highlights:${m}`); } },
      collector: { brandTerms: (c) => [c.name.toLowerCase()], precheck: (it, comp) => (String(it.text).toLowerCase().includes(comp.name.toLowerCase()) ? null : 'competitor not named') },
      reader: { loadSignals: async () => ({ enabledCount: opts.noCiSignals ? 0 : 3 }), readArticle: async (it, ctx) => { log.push(`read:${ctx.comp.name}`); return opts.aiDrops ? { outcome: 'drop', reason: 'not an action' } : { outcome: 'keep', change: { signal: { name: 'Leadership changes' }, title: it.title, importance: 'High' } }; } },
      store: { loadKnownNews: async () => [], findSameNews: async () => (opts.sameNews ? { url: 'https://x.example/a' } : null), saveChange: async (x) => { log.push(`save:${x.comp.name}:${x.item.via}`); return { outcome: 'saved', changeId: 'chg1', verified: true }; }, joinSplitCards: async () => { log.push('join'); } },
      cardWriter: { writeDueCards: async (c, o) => { log.push(`cards:${o.competitorId}`); } },
      loadClient: async () => ({ id: 'c1', country: 'India' }),
      getOppModuleId: async () => 'mod-opp',
    };
    return { st, log };
  }
  const article1 = () => ({ title: 'JSW Dulux names Ritesh Bhansali CFO', url: 'https://custom-source.invalid/s1/d1', text: `JSW Dulux appointed Ritesh Bhansali as CFO. ${LONG}`, publishedDate: '2026-12-26T00:00:00Z', fromUpload: true });
  const send = (st, article = article1()) => tabs.sendToTabs({ clientId: 'c1', article, sourceName: 'Funding note' }, { supabase: fakeSupabase, steps: st });

  await check('news tab: the SAME steps as fetched news, in the same order (link check -> quality check with 365 days -> same-topic check -> AI check and save with this tab and sub-tab, inside an AI slot), a job row labelled "Custom source: <name>"; no search is called', async () => {
    clientData();
    const { st, log } = fakeSteps2();
    const out = await send(st);
    const md = log.slice(0, log.indexOf('done') + 1).join(' > ');
    return (md === 'job:Custom source: Funding note:sub-md1 > url:mod-md > quality:365 > topic:mod-md > slot > ai:mod-md:sub-md1:1:true > release > highlights:mod-md > done'
      && out.tabs.map((t) => `${t.moduleId}=${t.outcome}`).join() === 'mod-md=saved,mod-policy=saved') || { md, tabs: out.tabs };
  });
  await check('news tab: a link already seen, left out by the quality check, or the same topic as saved news -> stops there, NO AI call (as for fetched news), job still completed; AI says no -> "not for this tab"', async () => {
    const res = {};
    for (const o of ['seenLink', 'lowQuality', 'sameTopic', 'irrelevant']) {
      clientData();
      const { st, log } = fakeSteps2({ [o]: true });
      const out = await send(st);
      res[o] = { outcome: out.tabs[0].outcome, ai: log.filter((l) => l.startsWith('ai:')).length, done: log.filter((l) => l === 'done').length };
    }
    return (res.seenLink.outcome === 'already seen (same link)' && res.seenLink.ai === 0 && res.lowQuality.outcome === 'left out by the quality check' && res.lowQuality.ai === 0
      && res.sameTopic.outcome === 'same topic as news already saved' && res.sameTopic.ai === 0 && res.irrelevant.outcome === 'not for this tab (AI)' && res.irrelevant.ai === 2
      && Object.values(res).every((r) => r.done === 2)) || res;
  });
  await check('a tab whose AI step breaks: its job is marked failed, the AI slot is given back, and the next tab and the competitors still run', async () => {
    clientData();
    const { st, log } = fakeSteps2({ aiThrows: 'mod-md' });
    const out = await send(st);
    return (log.includes('failed:llm_processing') && log.filter((l) => l === 'release').length === 2 && out.tabs.length === 1 && out.tabs[0].moduleId === 'mod-policy'
      && /ai down/.test(out.notes.join()) && out.competitors.length === 2) || { log, out };
  });
  await check('Competitor tab: the competitor the article NAMES gets the same-news check, AI read and save (and its cards written); a competitor it does not name is skipped quietly (no run row, no log row, no AI); a switched-off competitor is never checked', async () => {
    clientData();
    const { st, log } = fakeSteps2();
    const out = await send(st);
    const jsw = out.competitors.find((c) => c.competitor === 'JSW Dulux');
    const berger = out.competitors.find((c) => c.competitor === 'Berger');
    return (jsw.outcome === 'saved' && /competitor not named/.test(berger.outcome) && log.includes('read:JSW Dulux') && !log.includes('read:Berger')
      && log.includes('save:JSW Dulux:custom_source') && log.includes('cards:k1') && rowsOf('competitor_runs').length === 1 && rowsOf('competitor_runs')[0].status === 'completed'
      && rowsOf('competitor_ingestion_log').length === 1 && rowsOf('competitor_ingestion_log')[0].outcome === 'saved' && !out.competitors.some((c) => c.competitor === 'Old Co'))
      || { out, log, runs: rowsOf('competitor_runs'), logs: rowsOf('competitor_ingestion_log') };
  });
  await check('Competitor tab: same news already saved -> dropped, no AI read; AI says no -> dropped and logged; the same link a 2nd time -> already seen, nothing read', async () => {
    clientData();
    const a = fakeSteps2({ sameNews: true });
    const o1 = await send(a.st);
    clientData();
    const b = fakeSteps2({ aiDrops: true });
    const o2 = await send(b.st);
    const c = fakeSteps2();
    const o3 = await send(c.st);
    const j = (o) => o.competitors.find((x) => x.competitor === 'JSW Dulux').outcome;
    return (/same news/.test(j(o1)) && !a.log.some((l) => l.startsWith('read:')) && /not kept \(AI\)/.test(j(o2)) && j(o3) === 'already seen (same link)' && !c.log.some((l) => l.startsWith('read:')))
      || { o1: j(o1), o2: j(o2), o3: j(o3) };
  });
  await check('no Competitive Intelligence module for the client, or no CI signals ticked -> no competitor is checked; no text -> nothing sent at all', async () => {
    clientData();
    rowsOf('admin.clients')[0].enabled_modules = ['mod-md'];
    const o1 = await send(fakeSteps2().st);
    clientData();
    const o2 = await send(fakeSteps2({ noCiSignals: true }).st);
    const c = fakeSteps2();
    const o3 = await send(c.st, { ...article1(), text: '' });
    return (o1.competitors.length === 0 && o2.competitors.length === 0 && /no Competitive Intelligence signals/.test(o2.notes.join()) && c.log.length === 0 && /nothing to send/.test(o3.notes.join())) || { o1, o2, o3 };
  });

  // ── the sub-tab an uploaded article is saved under ──
  const proc = require(path.join(ROOT, 'llmRelevanceProcessor.js'));
  await check('save step: an uploaded article is saved under the sub-tab of the signal the AI picked; fetched news keeps the prompt sub-tab, as before; no AI sub-tab -> the prompt sub-tab', async () => {
    const up = proc.subTabOf({ fromUpload: true }, { submodule_id: 'sub-ai' }, 'sub-prompt');
    const fetched = proc.subTabOf({ url: 'https://news.example/a' }, { submodule_id: 'sub-ai' }, 'sub-prompt');
    const none = proc.subTabOf({ fromUpload: true }, { submodule_id: null }, 'sub-prompt');
    return (up === 'sub-ai' && fetched === 'sub-prompt' && none === 'sub-prompt') || { up, fetched, none };
  });

  await check('save step wiring: the first line of storeRelevantArticle uses that rule (the sub-tab is decided before anything is saved)', async () => {
    const src = require('fs').readFileSync(path.join(ROOT, 'llmRelevanceProcessor.js'), 'utf8');
    const at = src.indexOf('const storeRelevantArticle = async (article, classification, clientId, industry, jobId, moduleId, submoduleId) => {');
    const next = src.slice(at).split('\n')[1] || '';
    return (at > 0 && next.trim() === 'submoduleId = subTabOf(article, classification, submoduleId);') || { at, next };
  });

  // ── runSource: after the run, in the background ──
  function fakeSteps(status = 'ok') {
    report = [];
    runSourceFakes = {
      './receiveSource': { receiveSource: async (id) => ({ sourceId: id, clientId: 'c1', sourceName: 'Funding note', kind: 'text' }) },
      './fetchSource': { fetchSource: async () => ({ fileType: null }) },
      './readText': { readText: async () => ({ title: 'Funding note', parts: [{ text: LONG }] }) },
      './checkText': { checkText: () => ({ status, message: status === 'failed' ? 'Too little text.' : 'Read fine.' }) },
      './cutPieces': { cutPieces: () => ({ pieces: [1], notes: [] }) },
      './saveSource': { saveSource: async () => ({ documentId: 'doc1', pieceCount: 1, notes: [] }) },
      './reportRun': { reportRun: async (r) => { report.push(r.status); } },
    };
    delete require.cache[require.resolve(path.join(ROOT, 'customSources', 'runSource.js'))];
    return require(path.join(ROOT, 'customSources', 'runSource.js'));
  }

  await check('runSource with the switch on: a source read fine is sent to the tabs AFTER the admin console got its tick, as one article marked uploaded', async () => {
    const { runSource } = fakeSteps('ok');
    const sent = [];
    const r = await runSource('s1', { tabsOn: () => true, sendToTabs: async (x) => { sent.push({ ...x, reportsBefore: report.length }); return { tabs: 2 }; } });
    const out = await r.toTabs;
    return (r.status === 'ok' && sent.length === 1 && sent[0].reportsBefore === 1 && sent[0].clientId === 'c1' && sent[0].article.fromUpload === true
      && sent[0].article.url === 'https://custom-source.invalid/s1/doc1' && sent[0].article.text === LONG.trim() && out.tabs === 2) || { r, sent };
  });
  await check('must not change: switch off (CS_TO_TABS not on) -> nothing sent; a source that FAILED is never sent', async () => {
    let sent = 0;
    const a = await fakeSteps('ok').runSource('s1', { sendToTabs: async () => { sent += 1; } });
    const b = await fakeSteps('failed').runSource('s1', { tabsOn: () => true, sendToTabs: async () => { sent += 1; } });
    return (a.status === 'ok' && !a.toTabs && b.status === 'failed' && !b.toTabs && sent === 0) || { a, b, sent };
  });
  await check('a failure while sending to the tabs never changes the source result (tick stays, error only logged)', async () => {
    const r = await fakeSteps('ok').runSource('s1', { tabsOn: () => true, sendToTabs: async () => { throw new Error('pipeline down'); } });
    const out = await r.toTabs;
    return (r.status === 'ok' && out === null && report.join() === 'ok') || { r, out, report };
  });
  await check('the switch: CS_TO_TABS=on / true / 1 -> on; missing or anything else -> off', async () => {
    const vals = {};
    for (const v of ['on', 'true', '1', 'ON', '', 'off', 'no', undefined]) {
      if (v === undefined) delete process.env.CS_TO_TABS; else process.env.CS_TO_TABS = v;
      vals[String(v)] = tabs.tabsOn();
    }
    delete process.env.CS_TO_TABS;
    return (vals.on && vals.true && vals['1'] && vals.ON && !vals[''] && !vals.off && !vals.no && !vals.undefined) || vals;
  });

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
