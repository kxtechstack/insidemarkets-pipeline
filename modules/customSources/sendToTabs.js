/**
 * modules/customSources/sendToTabs.js
 *
 * 26 Dec (Govind, IM review slide 13: "Added a new article on funding. It has come here [chat]. It has not come
 * here [Market Dynamics]. Same with another dummy article about JSW. Hasn't come in competitor page."):
 * the custom source pipeline, step 8. A source that was read fine (steps 1-7 as before: pieces for the chat)
 * is ALSO handed to the dashboard tabs as ONE article. This file only CALLS the steps the news pipelines
 * already share; none of them is changed (Sneha: "do not touch the current design"):
 *
 *   News tabs (Market Dynamics, Policy, Forward Outlook, Sustainability ...), one tab after another, in the
 *   order the news pipeline uses (pipelineRunner.runPipeline, without the search and the Redis queues):
 *     link check (deduplicator) -> quality check (qualityFilter) -> same-topic check (topicDedup)
 *     -> AI check for the tab + heading, summary, category, save (llmRelevanceProcessor.processArticlesForRelevance:
 *        Market Dynamics week cards and repeat check included). A job row is written like any run.
 *   Competitor tab, for each active competitor (competitiveIntelligence, as newsRun does for one article):
 *     code check (collector.precheck: a competitor the article does not name is skipped quietly)
 *     -> same-news check (changeStore) -> AI read (reader) -> save (changeStore) -> cards written (cardWriter).
 *
 * The only change outside this folder: llmRelevanceProcessor.subTabOf (one line): an uploaded article is saved
 * under the sub-tab of the signal the AI picked (it has no search prompt of its own). News from search: as before.
 *
 * Switch: CS_TO_TABS=on in .env (off or missing = nothing is sent, exactly as before).
 */

const { createClient } = require('@supabase/supabase-js');

const CI_MODULE_ID = '5e953748-931d-4212-99e9-08c9a050cfef';   // same id as pipelineRunner.js / scheduler.js
const UPLOAD_LOOKBACK_DAYS = 365;   // an uploaded article may be older than a daily run (quality check, competitor check)

const tabsOn = () => /^(on|true|1|yes)$/i.test(String(process.env.CS_TO_TABS || '').trim());

let supabase = null;
const db = () => (supabase = supabase || createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY));

// The shared steps (the real ones, or fakes from the tests)
function stepsOf(deps = {}) {
  if (deps.steps) return deps.steps;
  const ci = '../competitiveIntelligence';
  return {
    removeUrlDuplicates: require('../deduplicator').removeUrlDuplicates,
    filterLowQualityArticles: require('../qualityFilter').filterLowQualityArticles,
    removeSameTopicArticles: require('../topicDedup').removeSameTopicArticles,
    processor: require('../llmRelevanceProcessor'),
    jobs: require('../jobStatusTracker'),
    slots: require('../concurrencyLimiter'),
    highlights: require('../highlightGenerator'),
    collector: require(`${ci}/collector`),
    reader: require(`${ci}/reader`),
    store: require(`${ci}/changeStore`),
    cardWriter: require(`${ci}/cardWriter`),
    loadClient: require(`${ci}/newsRun`).loadClient,
    getOppModuleId: require('../findOpportunities/collectNews').getOppModuleId,
  };
}

/**
 * The uploaded source as one news article, in the shape the fetchers give (title, url, publishedDate, text).
 * A website or a file link keeps its own address (the link check then also knows it if search found it);
 * a typed text or an uploaded file gets an address of its own (one per read version, never a real site).
 */
function articleFromSource({ job, read, documentId, now = new Date() }) {
  const text = ((read && read.parts) || []).map((p) => String(p.text || '').trim()).filter(Boolean).join('\n\n');
  const own = job && /^https?:\/\//i.test(String(job.url || '')) ? String(job.url) : null;
  const stated = read && read.publishedAt ? new Date(read.publishedAt) : null;
  const date = stated && Number.isFinite(stated.getTime()) && stated.getTime() <= now.getTime() ? stated : now;
  return {
    title: String((read && read.title) || (job && job.sourceName) || '').trim(),
    url: own || `https://custom-source.invalid/${job && job.sourceId}/${documentId || 'text'}`,
    publishedDate: date.toISOString(),
    text,
    author: 'Custom source',
    fromUpload: true,
    customSourceId: job && job.sourceId,
  };
}

// The news tabs this client has a search prompt for: one sub-tab per tab (the oldest active prompt whose sub-tab
// has signals switched on), as the schedule checks it. Competitor and Find Opportunities prompts are not news tabs.
async function newsTabsOf(clientId, deps = {}) {
  const s = deps.supabase || db();
  const { data: client } = await s.schema('admin').from('clients').select('industry, enabled_modules, status').eq('id', clientId).maybeSingle();
  if (!client) return { client: null, tabs: [] };
  let oppId = null;
  try { oppId = await (deps.getOppModuleId || stepsOf(deps).getOppModuleId)(); } catch (e) { oppId = null; }
  const { data: prompts } = await s.schema('admin').from('prompts').select('module_id, submodule_id, created_at')
    .eq('client_id', clientId).eq('is_active', true);
  const enabled = client.enabled_modules || [];
  const tabs = [];
  const seen = new Set();
  for (const p of [...(prompts || [])].sort((a, b) => String(a.created_at || '').localeCompare(String(b.created_at || '')))) {
    if (!p.module_id || !p.submodule_id || seen.has(p.module_id)) continue;
    if (p.module_id === CI_MODULE_ID || (oppId && p.module_id === oppId) || !enabled.includes(p.module_id)) continue;
    const { count } = await s.schema('admin').from('client_signals')
      .select('signal_id, signals!inner(submodule_id)', { count: 'exact', head: true })
      .eq('client_id', clientId).eq('is_enabled', true).eq('signals.submodule_id', p.submodule_id);
    if (!count) continue;
    seen.add(p.module_id);
    tabs.push({ moduleId: p.module_id, submoduleId: p.submodule_id });
  }
  return { client, tabs, ciOn: enabled.includes(CI_MODULE_ID) };
}

// One news tab: the steps of pipelineRunner.runPipeline after the search, for this one article.
async function toNewsTab({ clientId, industry, label, tab, article }, st) {
  const jobId = `job_custom_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const { moduleId, submoduleId } = tab;
  if (st.processor.hasRelevancePrompt && !st.processor.hasRelevancePrompt(moduleId)) return { moduleId, outcome: 'no AI check prompt for this tab' };
  await st.jobs.startJobTracking(jobId, clientId, label, submoduleId);
  if (st.jobs.recordJobContext) await st.jobs.recordJobContext(jobId, industry, moduleId);
  let stage = 'url_dedup';
  try {
    await st.jobs.updateJobStage(jobId, 'fetching', { fetched: 1 });
    const afterUrl = await st.removeUrlDuplicates([article], clientId, moduleId);
    await st.jobs.updateJobStage(jobId, 'url_dedup', { afterUrlCheck: afterUrl.length });
    stage = 'quality_filter';
    const good = afterUrl.length ? await st.filterLowQualityArticles(afterUrl, { lookbackDays: UPLOAD_LOOKBACK_DAYS }) : [];
    stage = 'topic_dedup';
    const fresh = good.length ? await st.removeSameTopicArticles(good, clientId, moduleId) : [];
    await st.jobs.updateJobStage(jobId, 'topic_dedup', { afterTopicDedup: fresh.length, afterQualityFilter: fresh.length });
    let result = { relevant: 0, irrelevant: 0 };
    if (fresh.length) {
      stage = 'llm_processing';
      await st.slots.acquireLLMSlot(jobId);
      try {
        result = await st.processor.processArticlesForRelevance(fresh, clientId, industry, jobId, moduleId, submoduleId);
      } finally {
        st.slots.releaseLLMSlot(jobId);
      }
      if (result.relevant) {
        try { st.highlights.refreshHighlightsSoon(clientId, moduleId); } catch (e) { /* highlights are never needed for the save */ }
      }
    }
    await st.jobs.updateJobStage(jobId, 'llm_processing', { afterLlm: result.relevant, storedFinal: result.relevant });
    await st.jobs.markFullyCompleted(jobId);
    const outcome = !afterUrl.length ? 'already seen (same link)' : !good.length ? 'left out by the quality check'
      : !fresh.length ? 'same topic as news already saved' : result.relevant ? 'saved' : 'not for this tab (AI)';
    return { moduleId, jobId, outcome };
  } catch (e) {
    await st.jobs.failJobTracking(jobId, stage, e.message).catch(() => {});
    throw e;
  }
}

// One competitor: what newsRun.runNewsForCompetitor does for one collected news article.
async function toCompetitor({ clientId, comp, article, client, signals, otherNames }, st, s) {
  const terms = st.collector.brandTerms(comp);
  const it = { url: article.url, title: article.title, text: article.text, publishedDate: article.publishedDate, section: 'news', sourceId: null, via: 'custom_source' };
  const since = new Date(Date.now() - UPLOAD_LOOKBACK_DAYS * 864e5).toISOString();
  const pre = st.collector.precheck(it, comp, terms, since, {});
  if (pre) return { competitor: comp.name, outcome: `skipped: ${pre}` };   // not named -> no run row, no log
  // the same link already looked at for this competitor (a source run twice)
  const { data: seen } = await s.from('competitor_ingestion_log').select('url').eq('client_id', clientId).eq('competitor_id', comp.id).eq('url', it.url).neq('outcome', 'failed').limit(1);
  if ((seen || []).length) return { competitor: comp.name, outcome: 'already seen (same link)' };

  const { data: run } = await s.from('competitor_runs')
    .insert({ client_id: clientId, competitor_id: comp.id, section: 'news', triggered_by: 'custom_source', status: 'running' }).select('id').single();
  const runId = run && run.id;
  const counts = { look_back_days: UPLOAD_LOOKBACK_DAYS, fetched: 1, after_url_check: 1, read_by_ai: 0, saved: 0, merged: 0, dropped: 0, failed: 0 };
  const base = { run_id: runId, client_id: clientId, competitor_id: comp.id, source_id: null, source_kind: 'news', url: it.url, title: String(it.title || '').slice(0, 300) || null };
  const log = async (row) => { const { error } = await s.from('competitor_ingestion_log').insert({ ...base, ...row }); if (error) console.log(`[CustomSources] competitor log write failed: ${error.message}`); };
  let outcome;
  try {
    const known = await st.store.loadKnownNews(clientId, comp).catch(() => []);
    const same = await st.store.findSameNews(it, known, comp).catch(() => null);
    if (same) {
      counts.dropped += 1;
      outcome = 'same news as an article already saved';
      await log({ outcome: 'dropped', reason: outcome, details: { via: it.via, step: 'same news check', same_as: same.url } });
    } else {
      counts.read_by_ai += 1;
      let read;
      try { read = await st.reader.readArticle(it, { client, comp, otherCompetitors: otherNames, signals, terms }); } catch (e) { read = { outcome: 'failed', reason: String(e.message).slice(0, 200) }; }
      if (read.outcome !== 'keep') {
        counts[read.outcome === 'failed' ? 'failed' : 'dropped'] += 1;
        outcome = `not kept (AI): ${read.reason || read.outcome}`;
        await log({ outcome: read.outcome === 'failed' ? 'failed' : 'dropped', reason: read.reason, details: { via: it.via, step: 'AI', ai: read.ai || null } });
      } else {
        const c = read.change;
        const saved = await st.store.saveChange({ clientId, comp, item: it, change: c, runId, country: client.country });
        counts[saved.outcome] = (counts[saved.outcome] || 0) + 1;
        outcome = saved.outcome;
        await log({ outcome: saved.outcome, change_id: saved.changeId, reason: saved.outcome === 'merged' ? `same event as an existing change (${saved.mergedBy})` : null,
          details: { via: it.via, signal: c.signal && c.signal.name, importance: c.importance, event_date: c.event_date, in_chat: saved.verified } });
        await st.store.joinSplitCards(clientId, comp).catch(() => null);
        await st.cardWriter.writeDueCards(clientId, { competitorId: comp.id }).catch(() => null);
      }
    }
    if (runId) await s.from('competitor_runs').update({ status: 'completed', counts, finished_at: new Date().toISOString() }).eq('id', runId);
  } catch (e) {
    if (runId) await s.from('competitor_runs').update({ status: 'failed', counts, error_message: String(e.message).slice(0, 500), finished_at: new Date().toISOString() }).eq('id', runId);
    throw e;
  }
  return { competitor: comp.name, outcome };
}

/**
 * Hands one uploaded article to every news tab and to the Competitor tab. One after another (never side by
 * side). A tab or competitor that breaks never stops the others. Returns what happened, for the log.
 */
async function sendToTabs({ clientId, article, sourceName }, deps = {}) {
  const out = { tabs: [], competitors: [], notes: [] };
  if (!clientId || !article || !article.text) { out.notes.push('nothing to send'); return out; }
  const st = stepsOf(deps);
  const s = deps.supabase || db();
  const { client, tabs, ciOn } = await newsTabsOf(clientId, { ...deps, getOppModuleId: deps.getOppModuleId || st.getOppModuleId });
  if (!client) { out.notes.push('client not found'); return out; }
  const industry = client.industry || 'Unknown';
  const label = `Custom source: ${sourceName || article.title}`.slice(0, 300);

  for (const tab of tabs) {
    try {
      out.tabs.push(await toNewsTab({ clientId, industry, label, tab, article }, st));
    } catch (e) {
      out.notes.push(`tab ${tab.moduleId}: ${e.message}`);
    }
  }

  if (ciOn) {
    try {
      const { data: comps } = await s.schema('admin').from('competitors').select('*').eq('client_id', clientId).eq('is_active', true);
      const ready = (comps || []).filter((c) => !['pending', 'finding'].includes(c.discovery_status));
      const signals = ready.length ? await st.reader.loadSignals(clientId) : null;
      if (ready.length && signals && signals.enabledCount) {
        const ciClient = await st.loadClient(clientId);
        for (const comp of ready) {
          try {
            const otherNames = ready.filter((o) => o.id !== comp.id).map((o) => o.name);
            out.competitors.push(await toCompetitor({ clientId, comp, article, client: ciClient, signals, otherNames }, st, s));
          } catch (e) {
            out.notes.push(`competitor ${comp.name}: ${e.message}`);
          }
        }
      } else if (ready.length) {
        out.notes.push('no Competitive Intelligence signals ticked for this client');
      }
    } catch (e) {
      out.notes.push(`competitors: ${e.message}`);
    }
  }
  const told = [...out.tabs.map((t) => `${t.moduleId}: ${t.outcome}`), ...out.competitors.filter((c) => !/^skipped: competitor not named/.test(c.outcome)).map((c) => `${c.competitor}: ${c.outcome}`)];
  console.log(`[CustomSources] "${sourceName}" to the tabs: ${told.join(' | ') || 'no tab'}${out.notes.length ? ` | ${out.notes.join(' | ')}` : ''}`);
  return out;
}

module.exports = { sendToTabs, articleFromSource, newsTabsOf, tabsOn, toNewsTab, toCompetitor, CI_MODULE_ID, UPLOAD_LOOKBACK_DAYS };
