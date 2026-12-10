/**
 * modules/marketDynamics/index.js
 *
 * The new Market Dynamics (MD_V2). Switched on with MD_V2=on in .env (off = the current Market Dynamics runs
 * exactly as before and nothing here is used).
 *
 * The pipeline (llmRelevanceProcessor.js) calls only these two, for Market Dynamics articles:
 *   classify(article, ctx)  -> replaces the old article check + sub-category rescue
 *                              (pickSignal.js: dimension first, then the signal, skip when nothing fits)
 *   save(input)             -> replaces the old market_dynamics_signals + market_insights saving
 *                              (saveCard.js: match card, rewrite card from all signals, save signal + card + version)
 *
 * Everything else stays shared with the other modules: fetch, repeat checks, industry check,
 * the article rewrite and its text for the chat.
 * Tables: see ./tables.js (market_insights, market_dynamics_signals, md_card_versions, md_signal_tags). Prompts: md_pick_dimension_v1,
 * md_pick_signal_v1, md_card_fit_v1, md_card_write_v1.
 */

const { pickSignal } = require('./pickSignal');
const { saveSignal } = require('./saveCard');

const isOn = () => /^(on|true|1|yes)$/i.test(String(process.env.MD_V2 || '').trim());

/** Returns the same shape the pipeline expects from its article check. */
async function classify(article, { clientId, moduleId, industry }) {
  let pick;
  try {
    pick = await pickSignal(article, { clientId, moduleId, industry });
  } catch (e) {
    pick = { skip: true, technical: true, reason: e.message };
  }
  if (pick.skip) {
    return {
      is_relevant: false,
      technical_failure: !!pick.technical,
      reason: `MD2: ${pick.reason}`,
      signal_title: article.title,
      summary: '',
      category: null,
      country: 'Global',
      organization: 'Unknown',
    };
  }
  return {
    is_relevant: true,
    reason: `MD2: ${pick.dimension.name} / ${pick.signal.name}${pick.reason ? ` (${pick.reason})` : ''}`,
    signal_title: pick.signal_title,
    summary: pick.summary,
    organization: pick.organization,
    country: pick.country,
    category: pick.tag,
    signal_id: pick.signal.id,
    submodule_id: pick.dimension.id,
    md2Pick: pick,
  };
}

/** Saves the signal on a card. Returns { status: 'created' | 'enriched' | 'duplicate' | 'error', reason, cardId }. */
async function save({ article, classification, clientId, moduleId, industry, articleId }) {
  if (!classification || !classification.md2Pick) return { status: 'error', reason: 'no MD2 pick on this article' };
  return saveSignal({ clientId, moduleId, industry, articleId, article, pick: classification.md2Pick });
}

module.exports = { isOn, classify, save };
