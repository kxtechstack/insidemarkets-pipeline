/**
 * modules/findOpportunities/fitCheck.js
 *
 * PHASE 6 of Find Opportunities (OPP): IS THIS A REAL CHANCE FOR THIS CLIENT?
 *
 * Three checks, in this order (same for every client, everything comes from the client's profile):
 *   1. REGION (code)   the event country, else the company country, must be inside one of the client's regions
 *                      (placeNames.placeCovers: "European Union" covers Germany). Not known at all = kept (the AI
 *                      checks the rest). A client with no regions = everywhere.
 *   2. INDUSTRY (code) the company's industry (decided ONCE per company, see companyMatch.js) must be one of the
 *                      client's "who buys" industries.
 *   3. BUYS? (AI)      prompt 'opp_fit_reason_v1' ("OPP – 2. Fit Reason"): because of this event, could the company
 *                      now need what the client SELLS? (a software tender is a chance for a software client, not for a
 *                      car-parts client). If yes, the AI writes the "why it fits you" line and one next step.
 *                      The code checks the answer: numbers must come from the news, one retry, else dropped.
 */

const { callLLM } = require('../llmClient');
const { getPrompt, fillPrompt } = require('../promptStore');
const { standardPlace, placeFromAdjective, isCountry, REGIONS, placeCovers } = require('../placeNames');
const { numbersMissing, parseJson } = require('./readNews');

const FIT_PROMPT_ID = 'opp_fit_reason_v1';
const MIN_GAP_MS = 1500;                 // same pacing as the reader: at most 40 AI calls a minute
const BUSY_WAIT_MS = 30000;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let nextSlot = 0;
async function waitForTurn() {
  const now = Date.now();
  const at = Math.max(now, nextSlot);
  nextSlot = at + MIN_GAP_MS;
  if (at > now) await sleep(at - now);
}
async function askAI(messages) {
  for (let i = 1; ; i++) {
    await waitForTurn();
    try {
      return await callLLM(messages, { temperature: 0, max_tokens: 400, timeout: 90000 });
    } catch (e) {
      if (!/429|rate limit/i.test(String(e.message)) || i >= 2) throw e;
      await sleep(BUSY_WAIT_MS);
    }
  }
}

const str = (v, max = 600) => String(v == null ? '' : v).replace(/\s+/g, ' ').trim().slice(0, max);

// 19 Dec: long text the dashboard shows (why it fits, next step) is cut at the LAST WHOLE WORD, never in the middle
// of a word ("...infrastructure a"). A trailing comma / "and" / "or" is dropped and "..." is added.
function wordCut(v, max) {
  const t = str(v, 100000);
  if (t.length <= max) return t;
  let cut = t.slice(0, max);
  const lastSpace = cut.lastIndexOf(' ');
  if (lastSpace > max * 0.6) cut = cut.slice(0, lastSpace);
  cut = cut.replace(/(?:[\s,;:\-]|\b(?:and|or|the|a|an|of|for|to|in)\b)+$/i, '').trim();
  return `${cut}...`;
}

/** a place the code knows (a country or a region), else null. "JAPAN; USA" -> first known; "サウジアラビア" -> null */
function knownPlace(value) {
  for (const part of String(value || '').split(/[,;/]|\band\b/i)) {
    const p = standardPlace(part.trim()) || placeFromAdjective(part.trim());
    if (p && (isCountry(p) || REGIONS.has(p))) return p;
  }
  return null;
}

/**
 * 1. Region check (code). @returns { ok, place, why }
 */
function regionCheck(signal, profile) {
  if (!profile.regions.length || profile.regions.includes('Global')) return { ok: true, place: knownPlace(signal.eventCountry) || knownPlace(signal.companyCountry) };
  const place = knownPlace(signal.eventCountry) || knownPlace(signal.companyCountry);
  if (!place) return { ok: true, place: null, why: 'place not known' };
  const inside = profile.regions.some((r) => placeCovers(r, place));
  return inside ? { ok: true, place } : { ok: false, place, why: `${place} is outside the client regions (${profile.regions.join(', ')})` };
}

/**
 * 2. Industry check (code). @returns { ok, why }
 */
function industryCheck(industry, profile) {
  if (!industry || !profile.industries[industry]) return { ok: false, why: 'company industry not known' };
  return profile.targetIndustries.includes(industry)
    ? { ok: true }
    : { ok: false, why: `company industry "${industry}" is not one of the client's buyer industries` };
}

/**
 * 3. The AI: could this company now need what the client sells?
 * @param row     { companyName, industry, type, headline, summary }
 * @returns { fits:true, fitReason, advice } | { fits:false, why } | { failed:true, why }
 */
async function askFit(row, profile, template) {
  const vars = {
    client_name: profile.companyName,
    client_sells: (profile.sells || []).join(', ') || 'not given',
    customer_industries: profile.targetIndustries.map((n) => `- ${n}: ${profile.industries[n].meaning}`).join('\n'),
    company: row.companyName,
    industry: row.industry,
    type: row.type,
    headline: row.headline,
    summary: row.summary,
  };
  const messages = [{ role: 'user', content: fillPrompt(template, vars) }];
  const newsText = `${row.headline} ${row.summary} ${row.title || ''}`;
  let problem = null;
  for (let attempt = 1; attempt <= 2; attempt++) {
    let raw;
    try {
      raw = await askAI(messages);
    } catch (e) {
      return { failed: true, why: `AI call failed: ${str(e.message, 150)}` };
    }
    const ans = parseJson(raw);
    if (ans && (ans.fits === false || String(ans.fits).toLowerCase() === 'false')) {
      return { fits: false, why: `AI: does not fit - ${str(ans.why_not, 160) || 'no reason given'}` };
    }
    if (ans && (ans.fits === true || String(ans.fits).toLowerCase() === 'true')) {
      const fitReason = wordCut(ans.fit_reason, 400);
      const advice = wordCut(ans.advice, 250);
      const missing = numbersMissing(`${fitReason} ${advice}`, newsText);
      if (fitReason && !missing.length) return { fits: true, fitReason, advice };
      problem = !fitReason ? '"fit_reason" is empty' : `these numbers are not in the news: ${missing.join(', ')} - use only numbers from the news`;
    } else {
      problem = 'the answer was not the JSON asked for';
    }
    messages.push({ role: 'assistant', content: String(raw || '') });
    messages.push({ role: 'user', content: `Your answer has a problem: ${problem}. Answer again with the corrected JSON only.` });
  }
  return { fits: false, why: `AI answer still wrong after 2 tries: ${problem}` };
}

async function loadFitPrompt() {
  const template = await getPrompt(FIT_PROMPT_ID);
  if (!template) throw new Error(`prompt '${FIT_PROMPT_ID}' is missing or switched off in the prompts table`);
  return template;
}

module.exports = { regionCheck, industryCheck, askFit, loadFitPrompt, knownPlace, FIT_PROMPT_ID };
