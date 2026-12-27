#!/usr/bin/env node
/**
 * scripts/cleanupUploadTests.js
 *
 * ONE-TIME cleanup of the test stories made while testing "custom sources to the tabs" (slide 13).
 * A story made from an uploaded file or typed text has a link that starts with
 *   https://custom-source.invalid/
 * Only those stories are removed. Normal news is NEVER touched (its link is a real web address).
 *
 * What it does, tab by tab (it only CALLS the code's own existing steps, nothing new is written by hand):
 *   Policy, Sustainability  -> llmRelevanceProcessor.undoSave (search text, article rows, signal row)
 *   Forward Outlook         -> trendClustering.undoTrendMember (trend membership, trend vector,
 *                              trend centre) + undoSave
 *   Market Dynamics         -> a card with ONLY test news is deleted (its news and versions go with it),
 *                              a card that ALSO has real news keeps them and is written again by the
 *                              Market Dynamics card writer (same as a normal card update) + undoSave
 *   Competitor              -> the test proof row is removed; a card with real signals left is counted
 *                              again (changeStore.refreshCardCounts) and written again (cardWriter.writeCard);
 *                              a card with nothing left is deleted (and its chat copy)
 *   Highlights              -> written again for every tab that changed (highlightGenerator)
 *   --extra-policy <article_id>: also removes ONE Policy story by its article_id (slide 16: the second
 *                              copy of the GST order). Only a story of this client, only from policy_signals.
 *
 * Use (from the project folder, with the TEST .env):
 *   node scripts/cleanupUploadTests.js --client <client_id>                 DRY RUN: shows the plan, changes nothing
 *   node scripts/cleanupUploadTests.js --client <client_id> --apply         does it (a backup of every row first)
 *   node scripts/cleanupUploadTests.js --client <id> --extra-policy <article_id> [--apply]
 *   --no-highlights   skip writing the highlights again (they are then refreshed by the next run)
 *
 * The backup (scripts/logs/uploadCleanupBackup-<time>.json) keeps every row that is removed or changed,
 * for the record. The search text in Qdrant cannot be put back from it: the stories are test data.
 */
'use strict';

require('dotenv').config();
const fs = require('fs');
const path = require('path');

const MARK = 'https://custom-source.invalid/';
const MODULES = {
  policy: '777a2b2e-8bb2-44ef-a4f2-1c0c1e03b960',
  sustainability: 'ab5dc719-9d19-4e17-af80-5f7179d4e827',
  marketDynamics: '55c5ee19-bfca-468b-81b3-b89ca4f303c8',
  forwardOutlook: '2eb989fd-0ea0-4320-b73a-f7eb8b970473',
  competitor: '5e953748-931d-4212-99e9-08c9a050cfef',
};
const MD = { CARDS: 'market_insights', SIGNALS: 'market_dynamics_signals', VERSIONS: 'md_card_versions' };

const cut = (t, n = 90) => String(t || '').replace(/\s+/g, ' ').trim().slice(0, n);
async function must(p, what) {
  const { data, error } = await p;
  if (error) throw new Error(`${what}: ${error.message}`);
  return data || [];
}
const atVersion = (q, v) => (v === null || v === undefined ? q.is('version', null) : q.eq('version', v));

// ── 1. find everything (read only) ─────────────────────────────────────────
async function findPlan(sb, clientId, { extraPolicy = null } = {}) {
  const plan = { clientId, policy: [], sustainability: [], forwardOutlook: [], mdCards: [], ciCards: [], extraPolicy: null, problems: [] };

  plan.policy = await must(sb.from('policy_signals').select('id, article_id, signal_title, source_article_url')
    .eq('client_id', clientId).like('source_article_url', `${MARK}%`), 'policy_signals');
  plan.sustainability = await must(sb.from('sustainability_signals').select('id, article_id, signal_title, source_article_url')
    .eq('client_id', clientId).like('source_article_url', `${MARK}%`), 'sustainability_signals');
  plan.forwardOutlook = await must(sb.from('trend_signals').select('id, article_id, signal_title, source_article_url')
    .eq('client_id', clientId).like('source_article_url', `${MARK}%`), 'trend_signals');

  // Market Dynamics: test news, grouped by their card, with the card's real news
  const mdTest = await must(sb.from(MD.SIGNALS).select('id, article_id, insight_id, signal_title, source_url')
    .eq('client_id', clientId).like('source_url', `${MARK}%`), 'market_dynamics_signals');
  const mdCardIds = [...new Set(mdTest.map((s) => s.insight_id).filter(Boolean))];
  const mdCards = mdCardIds.length ? await must(sb.from(MD.CARDS).select('*').in('id', mdCardIds).eq('client_id', clientId), 'market_insights') : [];
  const mdAll = mdCardIds.length ? await must(sb.from(MD.SIGNALS).select('*').in('insight_id', mdCardIds), 'card news') : [];
  for (const card of mdCards) {
    const test = mdTest.filter((s) => s.insight_id === card.id);
    const real = mdAll.filter((s) => s.insight_id === card.id && !String(s.source_url || '').startsWith(MARK));
    plan.mdCards.push({ card, test, real, action: real.length ? 'rewrite' : 'delete' });
  }
  const noCard = mdTest.filter((s) => !s.insight_id || !mdCards.some((c) => c.id === s.insight_id));
  if (noCard.length) plan.mdCards.push({ card: null, test: noCard, real: [], action: 'signals only' });

  // Competitor: test proof rows of this client's cards, grouped by card
  const ciCards = await must(sb.from('competitor_changes').select('id, signal_title, signal_count, organization')
    .eq('client_id', clientId), 'competitor_changes');
  const ciIds = ciCards.map((c) => c.id);
  const ciTest = ciIds.length ? await must(sb.from('competitor_change_evidence').select('id, change_id, url, signal_title')
    .in('change_id', ciIds).like('url', `${MARK}%`), 'competitor_change_evidence') : [];
  const testCardIds = [...new Set(ciTest.map((e) => e.change_id))];
  const ciAll = testCardIds.length ? await must(sb.from('competitor_change_evidence').select('id, change_id, url, signal_title')
    .in('change_id', testCardIds), 'card proof rows') : [];
  for (const id of testCardIds) {
    const card = ciCards.find((c) => c.id === id);
    const test = ciTest.filter((e) => e.change_id === id);
    const real = ciAll.filter((e) => e.change_id === id && !String(e.url || '').startsWith(MARK));
    plan.ciCards.push({ card, test, real, action: real.length ? 'rewrite' : 'delete' });
  }

  if (extraPolicy) {
    const rows = await must(sb.from('policy_signals').select('id, article_id, signal_title, source_article_url')
      .eq('client_id', clientId).eq('article_id', extraPolicy), 'extra policy story');
    if (!rows.length) plan.problems.push(`--extra-policy ${extraPolicy}: no Policy story of this client has that article_id (nothing will be done for it)`);
    else plan.extraPolicy = rows[0];
  }
  return plan;
}

function touchedModules(plan) {
  const m = [];
  if (plan.policy.length || plan.extraPolicy) m.push(MODULES.policy);
  if (plan.sustainability.length) m.push(MODULES.sustainability);
  if (plan.mdCards.length) m.push(MODULES.marketDynamics);
  if (plan.forwardOutlook.length) m.push(MODULES.forwardOutlook);
  if (plan.ciCards.length) m.push(MODULES.competitor);
  return m;
}

function describe(plan) {
  const L = [];
  const list = (name, rows) => {
    L.push(`\n${name}: ${rows.length} test ${rows.length === 1 ? 'story' : 'stories'}`);
    rows.forEach((r) => L.push(`  - ${cut(r.signal_title)}`));
  };
  list('Policy', plan.policy);
  list('Sustainability', plan.sustainability);
  list('Forward Outlook', plan.forwardOutlook);
  L.push(`\nMarket Dynamics: ${plan.mdCards.reduce((n, g) => n + g.test.length, 0)} test stories on ${plan.mdCards.filter((g) => g.card).length} cards`);
  for (const g of plan.mdCards) {
    if (!g.card) { L.push(`  - ${g.test.length} test stories with no card: rows removed`); continue; }
    L.push(`  - card "${cut(g.card.title)}": ${g.test.length} test, ${g.real.length} real -> ${g.action === 'delete' ? 'card DELETED (only test news)' : 'test news removed, card WRITTEN AGAIN from its real news'}`);
  }
  L.push(`\nCompetitor: ${plan.ciCards.reduce((n, g) => n + g.test.length, 0)} test signals on ${plan.ciCards.length} cards`);
  for (const g of plan.ciCards) {
    L.push(`  - card "${cut(g.card && g.card.signal_title)}" (${g.card && g.card.organization}): ${g.test.length} test, ${g.real.length} real -> ${g.action === 'delete' ? 'card DELETED (only test signals)' : 'test signal removed, card WRITTEN AGAIN'}`);
  }
  if (plan.extraPolicy) L.push(`\nExtra Policy story (real duplicate) removed: "${cut(plan.extraPolicy.signal_title)}" (${plan.extraPolicy.source_article_url})`);
  plan.problems.forEach((p) => L.push(`\nNOTE: ${p}`));
  L.push(`\nHighlights written again for ${touchedModules(plan).length} tab(s), then the briefing frame.`);
  return L.join('\n');
}

// ── 2. backup ──────────────────────────────────────────────────────────────
async function makeBackup(sb, plan, file) {
  const ids = (rows) => rows.map((r) => r.id);
  const read = (t, col, v) => (v.length ? must(sb.from(t).select('*').in(col, v), `backup ${t}`) : Promise.resolve([]));
  const backup = {
    made_at: new Date().toISOString(),
    client_id: plan.clientId,
    policy: await read('policy_signals', 'id', ids(plan.policy).concat(plan.extraPolicy ? [plan.extraPolicy.id] : [])),
    sustainability: await read('sustainability_signals', 'id', ids(plan.sustainability)),
    forward_outlook: await read('trend_signals', 'id', ids(plan.forwardOutlook)),
    trend_membership: await read('trend_membership', 'signal_id', ids(plan.forwardOutlook)),
    md_cards: plan.mdCards.filter((g) => g.card).map((g) => g.card),
    md_signals: await read(MD.SIGNALS, 'id', plan.mdCards.flatMap((g) => ids(g.test))),
    ci_cards: await read('competitor_changes', 'id', plan.ciCards.map((g) => g.card && g.card.id).filter(Boolean)),
    ci_proof_rows: await read('competitor_change_evidence', 'id', plan.ciCards.flatMap((g) => ids(g.test))),
    highlights: await must(sb.from('daily_highlights').select('*').eq('client_id', plan.clientId), 'backup daily_highlights'),
  };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(backup, null, 1));
  const back = JSON.parse(fs.readFileSync(file, 'utf8'));   // read it back: the backup must be complete
  if (back.md_signals.length !== backup.md_signals.length || back.policy.length !== backup.policy.length) throw new Error('backup file did not save completely');
  return backup;
}

// ── 3. do it ───────────────────────────────────────────────────────────────
async function names(sb, card) {
  const one = async (p) => { try { const r = await must(p, 'names'); return r[0] || null; } catch (e) { return null; } };
  const client = await one(sb.schema('admin').from('clients').select('industry').eq('id', card.client_id));
  const signal = card.signal_id ? await one(sb.schema('admin').from('signals').select('signal_name').eq('id', card.signal_id)) : null;
  const dim = card.submodule_id ? await one(sb.schema('admin').from('submodules').select('submodule_name').eq('id', card.submodule_id)) : null;
  return { industry: (client && client.industry) || '', signalName: (signal && signal.signal_name) || '', dimensionName: (dim && dim.submodule_name) || card.category || '' };
}

/** One Market Dynamics card. Nothing is changed before the card writer has answered. */
async function cleanMdCard(sb, g, deps) {
  const testIds = g.test.map((s) => s.id);
  if (!g.card) {
    const { error } = await sb.from(MD.SIGNALS).delete().in('id', testIds);
    if (error) return `test rows not removed (${error.message})`;
    for (const s of g.test) await deps.undoSave(s.article_id);
    return `${g.test.length} test rows with no card removed`;
  }
  const card = g.card;
  if (g.action === 'delete') {
    const left = await must(sb.from(MD.SIGNALS).select('id, source_url').eq('insight_id', card.id), 'news left');
    if (left.some((s) => !String(s.source_url || '').startsWith(MARK))) return `card "${cut(card.title)}" SKIPPED: real news arrived meanwhile - run again`;
    await sb.from('user_bookmarks').delete().eq('module', 'market').eq('item_id', card.id);
    const { data: gone, error } = await atVersion(sb.from(MD.CARDS).delete().eq('id', card.id), card.version).select('id');
    if (error) return `card "${cut(card.title)}" not deleted (${error.message})`;
    if (!gone || !gone.length) return `card "${cut(card.title)}" not deleted (changed meanwhile - run again)`;
    for (const s of g.test) await deps.undoSave(s.article_id);   // news + versions went with the card
    try { await deps.mdDeleteCentroid(card.id); } catch (e) { /* only older cards have one */ }
    return `card "${cut(card.title)}" deleted`;
  }
  // rewrite from the real news
  const n = await names(sb, card);
  const writeup = await deps.writeMdCard({ industry: n.industry, dimensionName: n.dimensionName, signalName: n.signalName, card, signals: g.real });
  if (!writeup) return `card "${cut(card.title)}" SKIPPED: the card writer gave no usable answer - nothing changed`;
  const imp = await deps.mdImportance(card.client_id, writeup);
  const fields = {
    title: writeup.title,
    summary: writeup.summary,
    short_summary: writeup.short_summary,
    business_impact: writeup.business_impact,
    country: writeup.country,
    signal_count: writeup.facts.count,
    relevance_level: imp.impact_level,
    impact_reason: imp.impact_reason,
    first_signal_at: writeup.facts.first,
    latest_signal_at: writeup.facts.latest,
    last_enriched_at: new Date().toISOString(),
    version: (card.version || 0) + 1,
  };
  const { data: saved, error: uErr } = await atVersion(sb.from(MD.CARDS).update(fields).eq('id', card.id), card.version).select();
  if (uErr || !saved || !saved.length) return `card "${cut(card.title)}" not saved (${uErr ? uErr.message : 'changed meanwhile - run again'}) - test news left in place`;
  const { error: dErr } = await sb.from(MD.SIGNALS).delete().in('id', testIds);
  if (dErr) return `card "${cut(card.title)}" written again, but test news not removed (${dErr.message}) - run again`;
  const newest = [...g.real].sort((a, b) => String(b.published_date).localeCompare(String(a.published_date)))[0];
  await sb.from(MD.VERSIONS).insert({ card_id: card.id, version: saved[0].version, reason: 'enriched', added_signal_id: newest ? newest.id : null,
    card: { ...saved[0], signal_ids: g.real.map((s) => s.id), removed_test_signals: testIds } });
  for (const s of g.test) await deps.undoSave(s.article_id);
  return `card "${cut(card.title)}" -> "${cut(writeup.title)}" (${writeup.facts.count} real news)`;
}

/** One Competitor card. */
async function cleanCiCard(sb, g, deps) {
  const id = g.card ? g.card.id : (g.test[0] && g.test[0].change_id);
  const title = cut(g.card && g.card.signal_title);
  const { error } = await sb.from('competitor_change_evidence').delete().in('id', g.test.map((e) => e.id));
  if (error) return `card "${title}": test signal not removed (${error.message})`;
  const urls = g.test.map((e) => e.url);
  await sb.from('competitor_ingestion_log').delete().in('url', urls);   // so the same upload could be tested again (no error if none)
  const left = await must(sb.from('competitor_change_evidence').select('id').eq('change_id', id), 'proof rows left');
  if (!left.length) {
    await sb.from('user_bookmarks').delete().eq('module', 'competitor').eq('item_id', id);
    const { error: dErr } = await sb.from('competitor_changes').delete().eq('id', id);
    if (dErr) return `card "${title}": not deleted (${dErr.message})`;
    try { await deps.qdrantDeletePoint(id); } catch (e) { /* the timer repair removes a stale chat copy */ }
    return `card "${title}" deleted (it had only test signals)`;
  }
  await deps.refreshCardCounts(id);
  const w = await deps.writeCiCard(id).catch((e) => ({ ok: false, reason: e.message }));
  return w && w.ok ? `card "${title}" -> "${cut(w.title)}" (${left.length} signals)` : `card "${title}": test signal removed, card NOT written again (${w && w.reason}) - the next competitor run writes it`;
}

async function applyPlan(sb, plan, deps, { highlights = true } = {}) {
  const out = [];
  for (const r of plan.policy) { await deps.undoSave(r.article_id, 'policy_signals'); await sb.from('user_bookmarks').delete().eq('module', 'policy').eq('item_id', r.id); out.push(`Policy: removed "${cut(r.signal_title)}"`); }
  if (plan.extraPolicy) { await deps.undoSave(plan.extraPolicy.article_id, 'policy_signals'); await sb.from('user_bookmarks').delete().eq('module', 'policy').eq('item_id', plan.extraPolicy.id); out.push(`Policy: removed the duplicate "${cut(plan.extraPolicy.signal_title)}"`); }
  for (const r of plan.sustainability) { await deps.undoSave(r.article_id, 'sustainability_signals'); await sb.from('user_bookmarks').delete().eq('module', 'sustainability').eq('item_id', r.id); out.push(`Sustainability: removed "${cut(r.signal_title)}"`); }
  for (const r of plan.forwardOutlook) {
    try { await deps.undoTrendMember(r.id); } catch (e) { out.push(`Forward Outlook: trend step for "${cut(r.signal_title)}" failed (${e.message})`); }
    await deps.undoSave(r.article_id, 'trend_signals');
    out.push(`Forward Outlook: removed "${cut(r.signal_title)}"`);
  }
  for (const g of plan.mdCards) out.push(`Market Dynamics: ${await cleanMdCard(sb, g, deps).catch((e) => `error: ${e.message}`)}`);
  for (const g of plan.ciCards) out.push(`Competitor: ${await cleanCiCard(sb, g, deps).catch((e) => `error: ${e.message}`)}`);

  if (highlights) {
    const industry = (await must(sb.schema('admin').from('clients').select('industry').eq('id', plan.clientId), 'client').catch(() => []))[0];
    for (const m of touchedModules(plan)) {
      const r = await deps.generateHighlight(plan.clientId, m, (industry && industry.industry) || '').catch((e) => ({ success: false, error: e.message }));
      out.push(`Highlight ${m}: ${r && r.success ? 'written again' : `not written (${r && r.error}) - the next run writes it`}`);
    }
    const f = await Promise.resolve().then(() => deps.generateBriefingFrame(plan.clientId)).then(() => 'written again').catch((e) => `not written (${e.message})`);
    out.push(`Briefing frame: ${f}`);
  }
  return out;
}

function realDeps() {
  const lrp = require('../modules/llmRelevanceProcessor');
  const tc = require('../modules/trendClustering');
  const { writeCard } = require('../modules/marketDynamics/writeCard');
  const store = require('../modules/competitiveIntelligence/changeStore');
  const cardWriter = require('../modules/competitiveIntelligence/cardWriter');
  const hg = require('../modules/highlightGenerator');
  return {
    undoSave: lrp.undoSave,
    undoTrendMember: tc.undoTrendMember,
    writeMdCard: writeCard,
    mdImportance: async (clientId, writeup) => {
      try { return await require('../modules/marketInsights').cardImpact(clientId, writeup, writeup.facts.companies); } catch (e) { return { impact_level: 'Low', impact_reason: 'importance check failed' }; }
    },
    mdDeleteCentroid: (id) => require('../modules/marketInsights').deleteInsightCentroid(id),
    refreshCardCounts: store.refreshCardCounts,
    writeCiCard: cardWriter.writeCard,
    qdrantDeletePoint: async (id) => {
      const { QdrantClient } = require('@qdrant/js-client-rest');
      const q = new QdrantClient({ url: process.env.QDRANT_URL, apiKey: process.env.QDRANT_API_KEY });
      await q.delete(process.env.POLICY_QDRANT_COLLECTION || 'policy_articles', { wait: true, points: [id] });
    },
    generateHighlight: hg.generateHighlight,
    generateBriefingFrame: hg.generateBriefingFrame,
  };
}

async function main(argv = process.argv.slice(2), sbIn = null, depsIn = null) {
  const opt = (name) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : null; };
  const clientId = opt('--client');
  if (!clientId) { console.error('Use: node scripts/cleanupUploadTests.js --client <client_id> [--extra-policy <article_id>] [--apply] [--no-highlights]'); return { ok: false }; }
  const sb = sbIn || require('@supabase/supabase-js').createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY);
  const plan = await findPlan(sb, clientId, { extraPolicy: opt('--extra-policy') });
  console.log('Cleanup of the test stories from uploaded custom sources (links starting with custom-source.invalid)');
  console.log(describe(plan));
  if (!argv.includes('--apply')) { console.log('\nDRY RUN: nothing was changed. Check the list, then run again with --apply.'); return { ok: true, plan, applied: false }; }
  const total = plan.policy.length + plan.sustainability.length + plan.forwardOutlook.length + plan.mdCards.length + plan.ciCards.length + (plan.extraPolicy ? 1 : 0);
  if (!total) { console.log('\nNothing to clean.'); return { ok: true, plan, applied: false }; }
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const file = path.join(__dirname, 'logs', `uploadCleanupBackup-${stamp}.json`);
  await makeBackup(sb, plan, file);
  console.log(`\nBackup saved: ${file}\n`);
  const lines = await applyPlan(sb, plan, depsIn || realDeps(), { highlights: !argv.includes('--no-highlights') });
  console.log(lines.join('\n'));
  console.log('\nDone. Also delete the test sources in the admin console (Custom Sources), so DI chat stops reading them.');
  return { ok: true, plan, applied: true, lines, file };
}

if (require.main === module) {
  main().then(() => process.exit(0)).catch((e) => { console.error(`Stopped: ${e.message}`); process.exit(1); });
}

module.exports = { main, findPlan, describe, applyPlan, cleanMdCard, cleanCiCard, touchedModules, makeBackup, MARK, MODULES };
