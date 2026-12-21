/**
 * modules/findOpportunities/readNews.js
 *
 * PHASE 4.2 of Find Opportunities (OPP): THE AI READS EACH CLEANED ARTICLE, THEN THE CODE CHECKS THE ANSWER.
 * Nothing is saved to the database here.
 *
 * The AI instructions live ONLY in the database: public.prompts, id 'opp_news_reader_v1' ("OPP – 1. News Reader").
 * No prompt text is kept in this file. The prompt gets the client's details at run time, so it works for every client.
 *
 * For each article the AI says EITHER "keep" with: the company, what happened, the type, the date, the country,
 * the industry, a headline and a short summary  -  OR "skip" with one reason from a fixed list.
 *
 * Then the CODE checks the answer (strict rules - the AI is never trusted blindly):
 *   - type     must be one of the types THIS client ticked            (exact name from admin.signals)
 *   - industry must be one of the fixed 39 industries                  (constants.js)
 *   - company  must really be written in the article
 *   - website  only kept if it is really written in the article        (never guessed)
 *   - numbers  every number in the headline / summary must be in the article ("USD 28M" -> "28" in the text)
 *   - date     not after the article; older than this run's window = dropped
 *   - company  is not the client itself or one of its competitors
 * A wrong answer gets ONE more try with the problem told to the AI. Still wrong -> dropped, with the reason.
 *
 * readNews(items, profile, { windowDays, runDate }) -> { kept, dropped, failed, counts }
 *   items   = cleanNews.js kept list { url, title, text, publishedDate, host }
 *   profile = collectNews.js readClientProfile() result
 */

const { callLLM } = require('../llmClient');
const { getPrompt, fillPrompt } = require('../promptStore');
const { standardPlaces, isCountry, placeFromAdjective, REGIONS, PLACES } = require('../placeNames');

/** 19 Dec: the AI's country -> the country NAME. "Indian" -> "India", "Egyptian" -> "Egypt", "UAE" -> "United Arab Emirates".
 *  Not known at all = kept as written (as before). */
function countryName(value) {
  const raw = String(value == null ? '' : value).replace(/\s+/g, ' ').trim().slice(0, 80);
  if (!raw || /^(null|none|unknown|n\/a)$/i.test(raw)) return null;
  const p = standardPlaces([raw])[0] || null;
  if (p && (isCountry(p) || REGIONS.has(p))) return p;
  const fromWord = placeFromAdjective(raw);
  if (fromWord) return fromWord;
  // two-word country words: "Sri Lankan" -> "Sri Lanka", "South Korean" -> "South Korea" (country name + a short ending)
  const lower = raw.toLowerCase();
  const stem = Object.keys(PLACES).filter((k) => k.length >= 4 && isCountry(k) && lower.startsWith(k.toLowerCase()) && /^(n|an|ian|ese|i|ish|ean)$/.test(lower.slice(k.length)))
    .sort((x, y) => y.length - x.length)[0];
  return stem || p;
}
const { LIMITS } = require('./constants');

const PROMPT_ID = 'opp_news_reader_v1';
const PARALLEL = 3;                  // articles read at the same time (gentle on the AI provider)
// The AI provider allows 50 calls a minute for the WHOLE account (the servers share it).
// OPP starts at most one call every 1.5 s (= 40 a minute) so it never uses up the limit.
const MIN_GAP_MS = 1500;
const BUSY_WAIT_MS = 30000;          // if the provider still says "too many calls": wait 30 s, try once more
const DAY = 864e5;
const SKIP_REASONS = {
  not_news: 'not a real news event (opinion, feature, list, guide, interview, advert)',
  bad_news: 'bad news (layoffs, closures, losses, lawsuits, scandals)',
  rumour: 'rumour, talks or something not confirmed',
  no_company: 'no single company or organisation that did something',
  not_wanted_type: "the event is not one of the types the client chose",
  client_or_competitor: 'the company is the client itself or a competitor',
  old: 'the event is older than this run looks back',
  other: 'other',
};

// ---------------------------------------------------------------------
// small helpers
// ---------------------------------------------------------------------
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let nextSlot = 0;
/** waits for this call's turn: calls start at least MIN_GAP_MS apart (all OPP readers in this process) */
async function waitForTurn() {
  const now = Date.now();
  const at = Math.max(now, nextSlot);
  nextSlot = at + MIN_GAP_MS;
  if (at > now) await sleep(at - now);
}
/** one AI call, paced, with one extra try after a "too many calls" answer */
async function askAI(messages) {
  for (let i = 1; ; i++) {
    await waitForTurn();
    try {
      return await callLLM(messages, { temperature: 0, max_tokens: 700, timeout: 90000 });
    } catch (e) {
      const busy = /429|rate limit/i.test(String(e.message));
      if (!busy || i >= 2) throw e;
      await sleep(BUSY_WAIT_MS);
    }
  }
}
function parseJson(raw) {
  const s = String(raw || '').replace(/```(json)?/gi, '');
  const a = s.indexOf('{');
  const b = s.lastIndexOf('}');
  if (a < 0 || b <= a) return null;
  try { return JSON.parse(s.slice(a, b + 1)); } catch (e) { return null; }
}
const str = (v, max = 600) => String(v == null ? '' : v).replace(/\s+/g, ' ').trim().slice(0, max);
// text made easy to compare: lower case, no accents, no punctuation
const flat = (s) => String(s || '').normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase()
  .replace(/[‘’“”"'`]/g, '').replace(/[^a-z0-9.%]+/g, ' ').trim();
const LEGAL_WORDS = /\b(ltd|limited|inc|incorporated|llc|llp|lp|plc|pte|pty|pvt|private|sdn|bhd|berhad|tbk|corp|corporation|co|company|group|holdings?|gmbh|ag|sa|sas|sarl|srl|nv|bv|kk|ltda|oy|ab|asa|jsc|pjsc)\b\.?/g;   // company endings in many countries
const coreName = (name) => flat(name).replace(LEGAL_WORDS, ' ').replace(/\s+/g, ' ').trim();

/** the company name (without Ltd / Inc / Group...) is written in the article */
function nameInText(name, text) {
  const core = coreName(name);
  if (!core) return false;
  const t = ` ${flat(text)} `;
  if (t.includes(` ${core} `) || t.includes(` ${core.replace(/\s/g, '')} `)) return true;
  // long names: the first two words are enough ("Marriott International Inc" -> "marriott international")
  const words = core.split(' ');
  return words.length > 2 && t.includes(` ${words.slice(0, 2).join(' ')} `);
}

/** every number in the AI's headline/summary must be in the article (years and small counts too: strict) */
function numbersMissing(written, text) {
  const prep = (v) => flat(String(v || '').replace(/(\d),(?=\d{3}(?!\d))/g, '$1'));   // "75,000" -> "75000"
  const t = prep(text);
  const nums = prep(written).match(/\d+(?:\.\d+)?/g) || [];
  return [...new Set(nums)].filter((n) => !new RegExp(`(^|[^0-9.])${n.replace('.', '\\.')}(?!\\d|\\.\\d)`).test(t));
}

/** a website name like "nimbuspay.com" that is really written in the article, else '' */
function websiteFromText(site, text) {
  const s = String(site || '').toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').split(/[/?#\s]/)[0];
  if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(s)) return '';
  return String(text || '').toLowerCase().includes(s) ? s : '';
}

function dayOf(v) {
  const m = String(v || '').match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!m) return null;
  const t = Date.UTC(+m[1], +m[2] - 1, +m[3]);
  return Number.isNaN(t) ? null : t;
}

// ---------------------------------------------------------------------
// what the prompt is told about this client (filled in at run time)
// ---------------------------------------------------------------------
function promptVars(profile, windowDays, today) {
  return {
    today: today.toISOString().slice(0, 10),
    window_start: new Date(today.getTime() - windowDays * DAY).toISOString().slice(0, 10),
    client_name: profile.companyName,
    client_sells: (profile.sells || []).join(', ') || 'not given',
    customer_industries: profile.targetIndustries.map((n) => `- ${n}: ${profile.industries[n].meaning}`).join('\n'),
    regions: profile.regions.join(', ') || 'anywhere',
    types: profile.types.map((t) => `- ${t.name}: ${t.meaning || ''}`).join('\n'),
    type_names: profile.types.map((t) => t.name).join(' | '),
    industry_list: Object.keys(profile.industries).join(' | '),
    competitors: profile.competitors.join(', ') || 'none',
    skip_reasons: Object.entries(SKIP_REASONS).map(([k, v]) => `- ${k}: ${v}`).join('\n'),
  };
}

// ---------------------------------------------------------------------
// the code's check of one AI answer
// ---------------------------------------------------------------------
/** returns { ok, signal } or { ok:false, drop:true, reason } (a real "no") or { ok:false, retry:true, problem } (a wrong answer) */
function checkAnswer(ans, item, profile, windowDays, today = new Date()) {
  if (!ans || typeof ans !== 'object') return { ok: false, retry: true, problem: 'the answer was not the JSON asked for' };
  if (ans.keep === false || String(ans.keep).toLowerCase() === 'false') {
    const code = SKIP_REASONS[ans.skip_reason] ? ans.skip_reason : 'other';
    return { ok: false, drop: true, reason: `AI: ${SKIP_REASONS[code]}${ans.skip_note ? ` - ${str(ans.skip_note, 160)}` : ''}` };
  }
  if (ans.keep !== true && String(ans.keep).toLowerCase() !== 'true') return { ok: false, retry: true, problem: '"keep" must be true or false' };

  const type = profile.types.find((t) => t.name.toLowerCase() === str(ans.type).toLowerCase());
  if (!type) return { ok: false, retry: true, problem: `"type" must be exactly one of: ${profile.types.map((t) => t.name).join(' | ')}` };
  const industry = Object.keys(profile.industries).find((n) => n.toLowerCase() === str(ans.industry).toLowerCase());
  if (!industry) return { ok: false, retry: true, problem: '"industry" must be exactly one name from the industry list' };

  const company = str(ans.company, 150);
  if (!company) return { ok: false, retry: true, problem: '"company" is empty' };
  // the client itself or a competitor is never an opportunity (checked by code too)
  const who = coreName(company);
  const blocked = [profile.companyName, ...profile.competitors].map(coreName).filter(Boolean)
    .find((c) => who === c || who.startsWith(`${c} `) || c.startsWith(`${who} `));
  if (blocked) return { ok: false, drop: true, reason: `the company is the client or a competitor (${company})` };

  if (!nameInText(company, `${item.title} ${item.text}`)) return { ok: false, retry: true, problem: `the company "${company}" is not written in the article - use the name exactly as the article writes it` };

  const headline = str(ans.headline, 140);
  const summary = str(ans.summary, 700);
  if (!headline || !summary) return { ok: false, retry: true, problem: '"headline" and "summary" must both be filled' };
  const missing = numbersMissing(`${headline} ${summary}`, `${item.title} ${item.text}`);
  if (missing.length) return { ok: false, retry: true, problem: `these numbers are not in the article: ${missing.join(', ')} - use only numbers written in the article` };

  // the date: never after the article; older than the window = dropped
  const published = dayOf(item.publishedDate);
  let eventDay = dayOf(ans.event_date);
  let dateFrom = 'event';
  if (!eventDay || (published && eventDay > published + 2 * DAY)) { eventDay = published; dateFrom = 'article'; }
  if (!eventDay) return { ok: false, drop: true, reason: 'no date for the event' };
  if (eventDay < today.getTime() - (windowDays + 3) * DAY) return { ok: false, drop: true, reason: `the event is from ${new Date(eventDay).toISOString().slice(0, 10)}, older than this run's ${windowDays} days` };

  const eventCountry = countryName(ans.event_country);
  const companyCountry = countryName(ans.company_country);

  return {
    ok: true,
    signal: {
      company,
      website: websiteFromText(ans.company_website, item.text),
      industry,
      companyCountry,
      type: type.name,
      signalId: type.signalId,
      headline,
      summary,
      eventDate: new Date(eventDay).toISOString().slice(0, 10),
      dateFrom,
      eventCountry,
      url: item.url,
      sourceDomain: item.host,
      publishedDate: item.publishedDate,
    },
  };
}

// ---------------------------------------------------------------------
// read one article (AI + check, one retry)
// ---------------------------------------------------------------------
async function readArticle(item, template, vars, profile, windowDays, today) {
  const article = {
    article_title: item.title || '(no title)',
    article_url: item.url,
    article_date: String(item.publishedDate || '').slice(0, 10) || 'unknown',
    article_text: String(item.text || '').slice(0, LIMITS.ARTICLE_CHARS_FOR_AI),
  };
  const messages = [{ role: 'user', content: fillPrompt(template, { ...vars, ...article }) }];
  let lastProblem = null;
  let raw = '';
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      raw = await askAI(messages);
    } catch (e) {
      return { outcome: 'failed', reason: `AI call failed: ${str(e.message, 150)}` };
    }
    const verdict = checkAnswer(parseJson(raw), item, profile, windowDays, today);
    if (verdict.ok) return { outcome: 'keep', signal: verdict.signal, tries: attempt };
    if (verdict.drop) return { outcome: 'dropped', reason: verdict.reason, tries: attempt };
    lastProblem = verdict.problem;
    messages.push({ role: 'assistant', content: raw });
    messages.push({ role: 'user', content: `Your answer has a problem: ${lastProblem}. Answer again with the corrected JSON only.` });
  }
  return { outcome: 'dropped', reason: `AI answer still wrong after 2 tries: ${lastProblem}`, raw: str(raw, 400) };
}

// ---------------------------------------------------------------------
// read all
// ---------------------------------------------------------------------
async function readNews(items, profile, { windowDays = LIMITS.DAILY_RUN_DAYS, runDate = new Date(), onProgress } = {}) {
  const today = new Date(runDate);   // the day the news was collected (tests re-read old saved news)
  const template = await getPrompt(PROMPT_ID);
  if (!template) throw new Error(`prompt '${PROMPT_ID}' is missing or switched off in the prompts table`);
  const vars = promptVars(profile, windowDays, today);
  const kept = [];
  const dropped = [];
  const failed = [];

  let next = 0;
  let done = 0;
  const worker = async () => {
    while (next < items.length) {
      const item = items[next++];
      const r = await readArticle(item, template, vars, profile, windowDays, today);
      if (r.outcome === 'keep') kept.push({ ...r.signal, title: item.title, tries: r.tries });
      else if (r.outcome === 'dropped') dropped.push({ url: item.url, title: item.title, host: item.host, step: 'AI reader', reason: r.reason, raw: r.raw });
      else failed.push({ url: item.url, title: item.title, host: item.host, step: 'AI reader', reason: r.reason });
      done++;
      if (onProgress) onProgress(done, items.length);
    }
  };
  await Promise.all(Array.from({ length: Math.min(PARALLEL, items.length) }, worker));

  return {
    kept,
    dropped,
    failed,
    counts: { in: items.length, kept: kept.length, dropped: dropped.length, failed: failed.length },
  };
}

module.exports = { readNews, checkAnswer, numbersMissing, nameInText, coreName, parseJson, countryName, PROMPT_ID, SKIP_REASONS };
