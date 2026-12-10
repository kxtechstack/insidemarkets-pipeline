/**
 * modules/marketDynamics/writeCard.js
 *
 * Step 3 of the new Market Dynamics (MD_V2): writes (or rewrites) a card from ALL its signals.
 *
 * The card is enriched, not appended: the AI gets the card as it is now plus every signal on it
 * (the new one included) and writes the whole card again (prompt md_card_write_v1).
 *
 * Facts are computed HERE, in code, and handed to the AI to use as they are:
 * number of signals, the companies (each company once - "AkzoNobel" and "Akzo Nobel N.V." are the same),
 * the countries and the date range. So the card never guesses a count or spells a company two ways.
 * The signal summaries already keep exact numbers (md_pick_signal_v1), and the card is written
 * from them, not from the fully rewritten article text.
 *
 *   const { writeCard } = require('./writeCard');
 *   const writeup = await writeCard({ industry, dimensionName, signalName, card, signals });
 *   // { title, summary, short_summary, business_impact[], country, facts } or null when the AI failed
 */

const { getPrompt, fillPrompt } = require('../promptStore');
const { standardPlaces } = require('../placeNames');
const { askJson } = require('./aiJson');

const SIGNALS_SHOWN = 15;   // newest signals the AI reads (the facts always count ALL of them)
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

const cut = (text, n) => String(text || '').replace(/\s+/g, ' ').trim().slice(0, n);
const niceDate = (d) => {
  const t = new Date(d);
  return Number.isFinite(t.getTime()) ? `${t.getUTCDate()} ${MONTHS[t.getUTCMonth()]} ${t.getUTCFullYear()}` : null;
};

// "Akzo Nobel N.V.", "AkzoNobel", "Akzo Nobel" -> the same key. Country words are kept on purpose:
// "Akzo Nobel India" is a different company from AkzoNobel.
const LEGAL_WORDS = /\b(ltd|limited|inc|incorporated|plc|nv|n v|ag|sa|se|llc|lp|co|corp|corporation|company|holdings?|group|pvt|private|public)\b/g;
const companyKey = (name) => String(name || '').toLowerCase().replace(/&/g, ' and ').replace(/[.,'’()]/g, ' ')
  .replace(LEGAL_WORDS, ' ').replace(/[^a-z0-9]+/g, '');

/** Each company once (main company + every company taking part), in the spelling seen most often. */
function distinctCompanies(signals) {
  const byKey = new Map();
  const names = signals.flatMap((s) => [s.organization, ...(Array.isArray(s.companies) ? s.companies : [])]);
  for (const raw of names) {
    const name = cut(raw, 150);
    if (!name || /^unknown$/i.test(name)) continue;
    const key = companyKey(name);
    if (!key) continue;
    if (!byKey.has(key)) byKey.set(key, new Map());
    const spellings = byKey.get(key);
    spellings.set(name, (spellings.get(name) || 0) + 1);
  }
  return [...byKey.values()].map((spellings) => [...spellings.entries()].sort((a, b) => b[1] - a[1])[0][0]);
}

/** The facts the AI must use as they are. signals = all signals on the card, newest first. */
function computeFacts(signals) {
  const companies = distinctCompanies(signals);
  const countries = [...new Set(signals.flatMap((s) => standardPlaces(s.country)).filter((c) => c && c !== 'Unknown'))];
  const dates = signals.map((s) => new Date(s.published_date).getTime()).filter(Number.isFinite).sort((a, b) => a - b);
  return {
    count: signals.length,
    companies,
    countries,
    first: dates.length ? new Date(dates[0]).toISOString() : null,
    latest: dates.length ? new Date(dates[dates.length - 1]).toISOString() : null,
  };
}

function factsText(f) {
  const range = f.first && f.latest
    ? (niceDate(f.first) === niceDate(f.latest) ? niceDate(f.latest) : `${niceDate(f.first)} to ${niceDate(f.latest)}`)
    : 'unknown';
  return [
    `Number of signals: ${f.count}`,
    `Companies: ${f.companies.length ? f.companies.join('; ') : 'none named'}`,
    `Countries: ${f.countries.length ? f.countries.join('; ') : 'Global'}`,
    `News dates: ${range}`,
  ].join('\n');
}

/**
 * @param card    the md_cards row as it is now, or null for a new card
 * @param signals ALL signals on the card INCLUDING the new one: [{ signal_title, summary, organization, companies, country, published_date }]
 */
async function writeCard({ industry, dimensionName, signalName, card, signals }) {
  const tpl = await getPrompt('md_card_write_v1');
  if (!tpl) { console.log('  [MD2] prompt md_card_write_v1 missing - card not written'); return null; }

  const newestFirst = [...signals].sort((a, b) => String(b.published_date || '').localeCompare(String(a.published_date || '')));
  const facts = computeFacts(newestFirst);
  const signalsText = newestFirst.slice(0, SIGNALS_SHOWN).map((s, i) => [
    `${i + 1}. ${cut(s.signal_title, 200)}`,
    `   Date: ${niceDate(s.published_date) || 'unknown'} | Company: ${s.organization || 'Unknown'} | Country: ${s.country || 'Global'}`,
    `   ${cut(s.summary, 700)}`,
  ].join('\n')).join('\n\n');
  const existing = card
    ? `EXISTING CARD (rewrite the whole card; keep what is still true)\nTitle: ${card.title}\nSummary: ${card.summary}`
    : 'EXISTING CARD: none, this is a new card.';

  const answer = await askJson(fillPrompt(tpl, {
    industry: industry || '',
    dimension: dimensionName || '',
    signal_name: signalName || '',
    existing_card: existing,
    signals: signalsText,
    facts: factsText(facts),
  }), { max_tokens: 900, temperature: 0.2 });
  if (!answer) return null;

  const title = cut(answer.title, 200);
  const summary = cut(answer.summary, 2500);
  if (!title || !summary) { console.log('  [MD2] card writer: title or summary missing'); return null; }
  const businessImpact = (Array.isArray(answer.business_impact) ? answer.business_impact : [])
    .map((b) => cut(b, 400)).filter(Boolean).slice(0, 4);
  const country = standardPlaces(answer.country).join(', ')
    || (facts.countries.length === 1 ? facts.countries[0] : 'Global');

  return {
    title,
    summary,
    short_summary: cut(answer.short_summary, 400) || null,
    business_impact: businessImpact,
    country,
    facts,
  };
}

module.exports = { writeCard, computeFacts, distinctCompanies, companyKey };
