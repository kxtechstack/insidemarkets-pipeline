/**
 * modules/marketDynamics/saveCard.js
 *
 * Step 4 of the new Market Dynamics (MD_V2): puts one new signal on a card and saves everything.
 *
 *   1. findCard (matchCard.js)   -> join an existing card, or start a new one.
 *      When it joins, the card's own signals are checked first: the SAME event already on the card
 *      (another website telling the same news, within SAME_EVENT_DAYS) -> 'duplicate', not saved twice.
 *   2. writeCard (writeCard.js)  -> the whole card is written again from ALL its signals (new one included)
 *   3. save:
 *        md_signals        the signal (its tag from the fixed list, its card)
 *        md_cards          the card (category = the admin-console dimension, status, version, news dates,
 *                          last_enriched_at = now = the "Last Updated" date on the dashboard)
 *        md_card_versions  a full copy of the card after this step (created / enriched), with its signal ids
 *
 * Safe when several searches of the same client run at the same time: a card is only updated when its
 * version is still the one we read. If another search changed it first, the whole step is done once more
 * with the fresh card.
 * Nothing half-saved: if a step fails, what was saved in this step is taken back and the article is
 * retried on a later run. The same news link twice for a client is refused by the database
 * (index md_signals_one_url) and reported as 'duplicate'.
 *
 *   const { saveSignal } = require('./saveCard');
 *   const r = await saveSignal({ clientId, moduleId, industry, articleId, article, pick });
 *   // r.status: 'created' | 'enriched' | 'duplicate' | 'error'   (+ r.cardId, r.reason)
 */

const { createClient } = require('@supabase/supabase-js');
const { findCard } = require('./matchCard');
const { writeCard, companyKey } = require('./writeCard');
const { compareHeadlines } = require('../topicDedup');
const { getPrompt, fillPrompt } = require('../promptStore');
const { askJson } = require('./aiJson');

const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY);
const MAX_TRIES = 2;   // a card changed by another search at the same moment -> one more try
const SAME_EVENT_DAYS = Number(process.env.MD2_SAME_EVENT_DAYS) || 10;
const SAME_EVENT_MAX_AI = 2;   // AI questions per new signal, at most

const isDuplicateKey = (error) => error && (error.code === '23505' || /duplicate key/i.test(error.message || ''));

/** Importance, same rule as the current Market Dynamics (to be reviewed later, as agreed). */
async function decideImportance(clientId, writeup) {
  try {
    const { cardImpact } = require('../marketInsights');
    return await cardImpact(clientId, writeup, writeup.facts.companies);
  } catch (e) {
    console.log(`  [MD2] importance not worked out (${e.message}) - Low`);
    return { impact_level: 'Low', impact_reason: 'importance check failed' };
  }
}

async function signalsOfCard(cardId) {
  const { data, error } = await supabase.from('md_signals')
    .select('id, signal_title, summary, organization, companies, country, published_date')
    .eq('insight_id', cardId);
  if (error) throw new Error(`card signals: ${error.message}`);
  return data || [];
}

/**
 * Is the same event already on this card? Only signals published within SAME_EVENT_DAYS are looked at,
 * and only those about the same company or with alike headlines; the AI (prompt same_event_check_v1,
 * shared with the other modules) gives the final yes/no. Not sure or AI failed -> not the same (kept).
 */
async function sameEventOnCard(signal, onCard, industry) {
  const industryWords = new Set(String(industry || '').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean).flatMap((w) => [w, w.replace(/s$/, '')]));
  const keysOf = (x) => new Set([x.organization, ...(Array.isArray(x.companies) ? x.companies : [])].map(companyKey).filter((k) => k && k !== 'unknown'));
  const mine = keysOf(signal);
  const tpl = await getPrompt('same_event_check_v1');
  if (!tpl) return null;
  let asked = 0;
  for (const s of onCard) {
    const gap = Math.abs(new Date(s.published_date).getTime() - new Date(signal.published_date).getTime()) / 864e5;
    if (!Number.isFinite(gap) || gap > SAME_EVENT_DAYS) continue;
    const sameCompany = [...keysOf(s)].some((k) => mine.has(k));   // a company taking part in both
    if (!sameCompany && !compareHeadlines(signal.signal_title, s.signal_title, industryWords, { strict: true }).same) continue;
    if (asked >= SAME_EVENT_MAX_AI) break;
    asked++;
    const a = await askJson(fillPrompt(tpl, {
      title_a: signal.signal_title, summary_a: String(signal.summary || '').slice(0, 600),
      title_b: s.signal_title, summary_b: String(s.summary || '').slice(0, 600),
    }), { max_tokens: 80 });
    if (a && (a.same === true || String(a.same).toLowerCase() === 'true')) return s;
  }
  return null;
}

async function saveVersion(card, reason, addedSignalId, signalIds) {
  const { error } = await supabase.from('md_card_versions').insert({
    card_id: card.id,
    version: card.version,
    reason,
    added_signal_id: addedSignalId,
    card: { ...card, signal_ids: signalIds },
  });
  if (error) console.log(`  [MD2] card version ${card.version} not saved (${error.message}) - the card itself is saved`);
}

async function saveSignalOnce({ clientId, moduleId, industry, articleId, article, pick }) {
  const signal = {
    signal_title: pick.signal_title,
    summary: pick.summary,
    organization: pick.organization,
    country: pick.country,
    published_date: article.publishedDate || new Date().toISOString(),
    event_action: pick.event_action,
    event_object: pick.event_object,
    companies: pick.companies || [],
  };

  // 1. which card
  const found = await findCard(signal, { clientId, signalId: pick.signal.id });
  console.log(`  [MD2] card: ${found.card ? `${found.match} -> "${found.card.title}"` : 'new card'} (${found.reason})`);
  const card = found.card;

  // 2. write the card from all its signals (the same event already on the card is not added again)
  const onCard = card ? await signalsOfCard(card.id) : [];
  const copyOf = card ? await sameEventOnCard(signal, onCard, industry) : null;
  if (copyOf) return { status: 'duplicate', reason: `same event as "${copyOf.signal_title}" already on card "${card.title}"` };
  const writeup = await writeCard({
    industry, dimensionName: pick.dimension.name, signalName: pick.signal.name, card, signals: [...onCard, signal],
  });
  if (!writeup) return { status: 'error', reason: 'card writer gave no usable answer' };
  const importance = await decideImportance(clientId, writeup);
  const now = new Date().toISOString();
  const cardFields = {
    title: writeup.title,
    summary: writeup.summary,
    short_summary: writeup.short_summary,
    business_impact: writeup.business_impact,
    country: writeup.country,
    category: pick.dimension.name,
    signal_count: writeup.facts.count,
    relevance_level: importance.impact_level,
    impact_reason: importance.impact_reason,
    first_signal_at: writeup.facts.first,
    latest_signal_at: writeup.facts.latest,
    last_enriched_at: now,
    status: 'active',
  };
  const signalRow = (cardId) => ({
    article_id: articleId,
    client_id: clientId,
    module_id: moduleId,
    submodule_id: pick.dimension.id,
    signal_id: pick.signal.id,
    signal_title: pick.signal_title,
    summary: pick.summary,
    organization: pick.organization,
    category: pick.tag,
    country: pick.country,
    source_url: article.url,
    published_date: signal.published_date,
    insight_id: cardId,
    event_action: pick.event_action,
    event_object: pick.event_object,
    companies: pick.companies || [],
  });

  // 3a. new card
  if (!card) {
    const { data: created, error } = await supabase.from('md_cards').insert({
      ...cardFields, client_id: clientId, module_id: moduleId, submodule_id: pick.dimension.id, signal_id: pick.signal.id, version: 1,

    }).select().single();
    if (error || !created) return { status: 'error', reason: `card insert: ${error ? error.message : 'no row'}` };
    const { data: sig, error: sErr } = await supabase.from('md_signals').insert(signalRow(created.id)).select('id').single();
    if (sErr || !sig) {
      await supabase.from('md_cards').delete().eq('id', created.id);
      if (isDuplicateKey(sErr)) return { status: 'duplicate', reason: 'this news link is already saved for the client' };
      return { status: 'error', reason: `signal insert: ${sErr ? sErr.message : 'no row'}` };
    }
    // the first signal is the card's SEED: every later signal is compared with it (matchCard.js)
    const { error: seedErr } = await supabase.from('md_cards').update({ seed_signal_id: sig.id }).eq('id', created.id);
    if (seedErr) console.log(`  [MD2] seed not saved on card (${seedErr.message}) - the oldest signal is used as seed`);
    created.seed_signal_id = sig.id;
    await saveVersion(created, 'created', sig.id, [sig.id]);
    console.log(`  [MD2] new card "${created.title}" (${pick.dimension.name} / ${pick.signal.name})`);
    return { status: 'created', cardId: created.id };
  }

  // 3b. existing card: signal first (the database refuses a repeated link), then the card
  const { data: sig, error: sErr } = await supabase.from('md_signals').insert(signalRow(card.id)).select('id').single();
  if (sErr || !sig) {
    if (isDuplicateKey(sErr)) return { status: 'duplicate', reason: 'this news link is already saved for the client' };
    return { status: 'error', reason: `signal insert: ${sErr ? sErr.message : 'no row'}` };
  }
  const { data: updated, error: uErr } = await supabase.from('md_cards')
    .update({ ...cardFields, version: card.version + 1 })
    .eq('id', card.id).eq('version', card.version)     // only if nobody changed the card meanwhile
    .select();
  if (uErr || !updated || !updated.length) {
    await supabase.from('md_signals').delete().eq('id', sig.id);
    if (uErr) return { status: 'error', reason: `card update: ${uErr.message}` };
    return { status: 'busy', reason: 'card was changed by another search at the same moment' };
  }
  await saveVersion(updated[0], 'enriched', sig.id, [...onCard.map((s) => s.id), sig.id]);
  console.log(`  [MD2] card "${updated[0].title}" enriched (now ${writeup.facts.count} signals, version ${updated[0].version})`);
  return { status: 'enriched', cardId: card.id };
}

async function saveSignal(input) {
  let result;
  for (let i = 1; i <= MAX_TRIES; i++) {
    try {
      result = await saveSignalOnce(input);
    } catch (e) {
      result = { status: 'error', reason: e.message };
    }
    if (result.status !== 'busy') return result;
    console.log(`  [MD2] ${result.reason} - trying once more`);
  }
  return { status: 'error', reason: result.reason };
}

module.exports = { saveSignal };
