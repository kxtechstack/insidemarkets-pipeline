/**
 * modules/marketDynamics/pickSignal.js
 *
 * Step 1 of the new Market Dynamics (MD_V2): which of the CLIENT'S admin-console signals is this news about?
 *
 *   1. Dimension first: the AI picks one of the client's dimensions (Funding & Investment Activity,
 *      Industry Structure Changes...), or 0 = none. It sees every dimension WITH its signals and their
 *      admin-console definitions, so the dimension is decided from the same definitions as the signal.
 *      It also names a second choice, tried only when no signal of the first dimension fits.
 *   2. Then the signal inside that dimension: the AI reads only that dimension's signals with their
 *      definitions (EXCLUDE rules included) and picks one, or 0 = none. In the same answer it writes
 *      the signal's title and summary and picks ONE tag from the fixed list (the signal tags table).
 *
 * Nothing is ever forced into a signal: no dimension, no signal, or a tag outside the fixed list
 * = the news is skipped. (Old version: a wrong number was "rescued" into the nearest signal, which is
 * how a "500 jobs" factory story landed under Talent.)
 *
 * Prompts (database only, table prompts): md_pick_dimension_v1, md_pick_signal_v1, and md_pick_tag_v1
 * (asked only when step 2 gave a tag outside the fixed list, e.g. the signal name by mistake).
 * A missing prompt = the news is skipped and the log says which prompt is missing.
 *
 *   const { pickSignal } = require('./pickSignal');
 *   const pick = await pickSignal(article, { clientId, moduleId, industry });
 *   if (pick.skip) ... pick.reason (pick.technical = true when the AI or database failed)
 *   else pick.signal, pick.tag, pick.signal_title, pick.summary, pick.organization, pick.country
 */

const { createClient } = require('@supabase/supabase-js');
const { getPrompt, fillPrompt } = require('../promptStore');
const { askJson } = require('./aiJson');
const T = require('./tables');

const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY);

const TEXT_FOR_DIMENSION = 2500;   // characters of the article the AI reads in step 1
const TEXT_FOR_SIGNAL = 3500;      // ... and in step 2
const CACHE_MS = 5 * 60 * 1000;    // client signals and tags are read again after 5 minutes

const cache = new Map();   // key -> { at, value }
async function cached(key, load) {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.value;
  const value = await load();
  cache.set(key, { at: Date.now(), value });
  return value;
}

/** The client's switched-on signals for this module, grouped by dimension (admin console order). */
async function loadClientDimensions(clientId, moduleId) {
  return cached(`dims:${clientId}:${moduleId}`, async () => {
    const { data, error } = await supabase.schema('admin').from('client_signals')
      .select('is_enabled, signals!inner (id, signal_name, signal_definition, submodule_id, module_id, submodules!inner (id, submodule_name))')
      .eq('client_id', clientId).eq('is_enabled', true).eq('signals.module_id', moduleId);
    if (error) throw new Error(`client signals: ${error.message}`);
    const byDimension = new Map();
    for (const row of data || []) {
      const s = row.signals;
      const dimId = s.submodule_id;
      if (!byDimension.has(dimId)) byDimension.set(dimId, { id: dimId, name: s.submodules.submodule_name, signals: [] });
      byDimension.get(dimId).signals.push({ id: s.id, name: s.signal_name, definition: s.signal_definition || '' });
    }
    const dims = [...byDimension.values()].sort((a, b) => a.name.localeCompare(b.name));
    dims.forEach((d) => d.signals.sort((a, b) => a.name.localeCompare(b.name)));
    return dims;
  });
}

/** The fixed tag list for individual signals (signal tags table, active only). */
async function loadTags() {
  return cached('tags', async () => {
    const { data, error } = await supabase.from(T.TAGS).select('name').eq('is_active', true).order('name');
    if (error) throw new Error(`signal tags: ${error.message}`);
    return (data || []).map((r) => r.name);
  });
}

const inList = (tags, value) => tags.find((t) => t.toLowerCase() === String(value || '').trim().toLowerCase()) || null;

/** One small question: just the tag (prompt md_pick_tag_v1). Returns a tag from the list, or null. */
async function askTag(tags, signalTitle, summary) {
  const tpl = await getPrompt('md_pick_tag_v1');
  if (!tpl) return null;
  const a = await askJson(fillPrompt(tpl, { signal_title: signalTitle, summary, tags: tags.join('\n') }), { max_tokens: 60 });
  return a ? inList(tags, a.tag) : null;
}

const cut = (text, n) => String(text || '').replace(/\s+/g, ' ').trim().slice(0, n);
// technical = the AI or the database failed (not a judgement): the article is tried again on a later run
const skip = (reason, technical = false) => ({ skip: true, reason, technical });

async function pickSignal(article, { clientId, moduleId, industry }) {
  const dims = await loadClientDimensions(clientId, moduleId);
  if (!dims.length) return skip('client has no Market Dynamics signals switched on');
  const tags = await loadTags();
  if (!tags.length) return skip(`no active tags in ${T.TAGS}`, true);

  // ── 1. dimension ─────────────────────────────────────────────────────────
  const dimTpl = await getPrompt('md_pick_dimension_v1');
  if (!dimTpl) return skip('prompt md_pick_dimension_v1 missing', true);
  const published = article.publishedDate ? String(article.publishedDate).slice(0, 10) : 'unknown';
  const dimAnswer = await askJson(fillPrompt(dimTpl, {
    industry: industry || '',
    title: cut(article.title, 300),
    published,
    text: cut(article.text, TEXT_FOR_DIMENSION),
    // each dimension with ALL its signals and their admin-console definitions (the dimension = the sum of its signals)
    dimensions: dims.map((d, i) => [
      `${i + 1}. ${d.name}`,
      ...d.signals.map((s) => `   - ${s.name}: ${s.definition || 'no definition'}`),
    ].join('\n')).join('\n\n'),
  }), { max_tokens: 150 });
  if (!dimAnswer) return skip('dimension step: no answer from the AI', true);
  const dimNo = Number(dimAnswer.dimension);
  if (!Number.isInteger(dimNo) || dimNo < 0 || dimNo > dims.length) return skip(`dimension step: AI answered "${dimAnswer.dimension}"`);
  if (dimNo === 0) return skip(`fits no dimension (${cut(dimAnswer.reason, 150)})`);
  // second choice: tried only when no signal of the first dimension fits
  // (e.g. a private equity deal first placed under Industry Structure, where M&A excludes PE deals)
  const secondNo = Number(dimAnswer.second);
  const tryDims = [dims[dimNo - 1]];
  if (Number.isInteger(secondNo) && secondNo >= 1 && secondNo <= dims.length && secondNo !== dimNo) tryDims.push(dims[secondNo - 1]);

  // ── 2. signal inside that dimension (+ tag, title, summary) ──────────────
  const sigTpl = await getPrompt('md_pick_signal_v1');
  if (!sigTpl) return skip('prompt md_pick_signal_v1 missing', true);
  let dimension = null;
  let signal = null;
  let sigAnswer = null;
  const noFit = [];
  for (const dim of tryDims) {
    const answer = await askJson(fillPrompt(sigTpl, {
      industry: industry || '',
      title: cut(article.title, 300),
      published,
      text: cut(article.text, TEXT_FOR_SIGNAL),
      dimension: dim.name,
      signals: dim.signals.map((s, i) => `${i + 1}. ${s.name}\n   Definition: ${s.definition || 'no definition'}`).join('\n\n'),
      tags: tags.join('\n'),
    }), { max_tokens: 600 });
    if (!answer) return skip(`signal step (${dim.name}): no answer from the AI`, true);
    const sigNo = Number(answer.signal);
    if (!Number.isInteger(sigNo) || sigNo < 0 || sigNo > dim.signals.length) return skip(`signal step: AI answered "${answer.signal}"`);
    if (sigNo === 0) { noFit.push(`${dim.name}: ${cut(answer.reason, 120)}`); continue; }
    dimension = dim;
    signal = dim.signals[sigNo - 1];
    sigAnswer = answer;
    break;
  }
  if (!signal) return skip(`fits no signal (${noFit.join(' | ')})`);
  if (noFit.length) console.log(`  [MD2] no signal in ${noFit[0].split(':')[0]} - placed under its second choice ${dimension.name}`);

  const signalTitle = cut(sigAnswer.signal_title, 200);
  const summary = cut(sigAnswer.summary, 1200);
  if (!signalTitle || !summary) return skip('signal step: title or summary missing in the AI answer');

  // tag: only from the fixed list (same spelling, any letter case). A wrong tag gets ONE small extra question.
  let tag = inList(tags, sigAnswer.tag);
  if (!tag) {
    tag = await askTag(tags, signalTitle, summary);
    if (!tag) return skip(`tag "${sigAnswer.tag}" is not in the fixed list (asked again, still no tag from the list)`);
    console.log(`  [MD2] tag "${sigAnswer.tag}" was not in the list - asked again: ${tag}`);
  }

  return {
    skip: false,
    dimension: { id: dimension.id, name: dimension.name },
    signal: { id: signal.id, name: signal.name },
    tag,
    signal_title: signalTitle,
    summary,
    // the event key: what happened + what it is about (used to group signals into cards, matchCard.js)
    event_action: cut(sigAnswer.event_action, 100),
    event_object: cut(sigAnswer.event_object, 150),
    organization: cut(sigAnswer.organization, 150) || 'Unknown',
    // every company named as taking part (buyer, seller, target, partner): a deal reported from the buyer's
    // side and from the seller's side is still the same story (matchCard.js)
    companies: [...new Set([sigAnswer.organization, ...(Array.isArray(sigAnswer.companies) ? sigAnswer.companies : [])]
      .map((c) => cut(c, 150)).filter((c) => c && !/^unknown$/i.test(c)))].slice(0, 6),
    country: cut(sigAnswer.country, 150) || 'Global',
    reason: cut(sigAnswer.reason, 200),
  };
}

module.exports = { pickSignal, loadClientDimensions, loadTags };
