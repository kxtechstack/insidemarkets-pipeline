/**
 * modules/findOpportunities/companyMatch.js
 *
 * PHASE 5 of Find Opportunities (OPP): ONE COMPANY = ONE ROW in public.opp_companies, whatever spelling the news uses.
 *
 * How two names are seen as the same company (same rule for every client and industry):
 *   1. same website (only when the website was really written in the article), else
 *   2. same NAME KEY: the name in small letters, without accents, company endings (Ltd, Inc, Pte, Sdn Bhd, Co., Group...)
 *      and without plain words at the END (Motor, International, Global, a country name...).
 *        "Honda Motor Co., Ltd." -> "honda"     "Honda" -> "honda"                 = the same company
 *        "Honda Cars India Ltd" -> "honda cars" "Air India Express" -> "air india express"  = different companies
 *
 * The company's INDUSTRY is decided ONCE (the first time the company is saved) and then kept.
 * The AI's industry for each article is only a first hint (it can differ between articles).
 */

const { createClient } = require('@supabase/supabase-js');
const { coreName } = require('./readNews');
const { standardPlace, isCountry, REGIONS } = require('../placeNames');

const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY);

// plain words that do not change WHICH company it is, when they are at the end of the name
const PLAIN_END_WORDS = new Set([
  'motor', 'motors', 'international', 'intl', 'global', 'worldwide', 'enterprises', 'enterprise', 'industries', 'industry',
  'hotels', 'hotel', 'resorts', 'resort',
]);
const JOIN_WORDS = new Set(['of', 'and', 'the', 'for', 'de', 'la']);

/** a single word or two words that are a country or region ("japan", "india", "united kingdom") */
function isPlaceWords(words) {
  const p = standardPlace(words);
  return Boolean(p) && (isCountry(p) || REGIONS.has(p));
}

/** "Honda Motor Co., Ltd." -> "honda" (see the top of the file) */
function nameKey(name) {
  // a short form in brackets is not part of the name: "Bangladesh Auto Industries Limited (BAIL)" -> "Bangladesh Auto Industries Limited"
  const plain = String(name || '').replace(/\s*\([^)]*\)\s*/g, ' ').trim() || String(name || '');
  const words = coreName(plain).split(' ').filter(Boolean);
  if (words.length > 1 && words[0] === 'the') words.shift();
  // a country at the end is only dropped when at least 2 real words stay ("Honda Cars India" -> "honda cars",
  // but "Air India" and "Bank of Japan" keep their country: it is part of the name)
  const canDrop = (n) => words.length - n >= 2 && !JOIN_WORDS.has(words[words.length - n - 1]);
  while (words.length > 1) {
    const last = words[words.length - 1];
    if (PLAIN_END_WORDS.has(last)) { words.pop(); continue; }
    if (isPlaceWords(last) && canDrop(1)) { words.pop(); continue; }
    if (words.length > 3 && isPlaceWords(words.slice(-2).join(' ')) && canDrop(2)) { words.splice(-2, 2); continue; }
    break;
  }
  return words.join(' ');
}

/** keeps the most used value (ties: the first one) */
function mostUsed(values) {
  const n = new Map();
  values.filter(Boolean).forEach((v) => n.set(v, (n.get(v) || 0) + 1));
  let best = null;
  for (const [v, c] of n) if (!best || c > n.get(best)) best = v;
  return best;
}

/**
 * Groups this run's signals by company (in memory, before the database).
 * @returns Map key -> { key, domain, names[], signals[] }
 */
function groupByCompany(signals) {
  const byKey = new Map();
  const keyOfDomain = new Map();
  for (const s of signals) {
    const domain = s.website || null;
    let key = domain && keyOfDomain.get(domain);
    if (!key) key = nameKey(s.company);
    if (!key) continue;
    if (!byKey.has(key)) byKey.set(key, { key, domain: null, names: [], signals: [] });
    const g = byKey.get(key);
    if (domain && !g.domain) { g.domain = domain; keyOfDomain.set(domain, key); }
    g.names.push(s.company);
    g.signals.push(s);
  }
  return byKey;
}

/**
 * Finds the company in public.opp_companies (website first, then name key) or adds it.
 * An existing company keeps its industry, country and name (decided once).
 * @param group from groupByCompany
 * @returns the opp_companies row
 */
async function findOrAddCompany(group) {
  if (group.domain) {
    const { data, error } = await supabase.from('opp_companies').select('*').eq('domain', group.domain).limit(1);
    if (error) throw new Error(`opp_companies read failed: ${error.message}`);
    if (data && data.length) return data[0];
  }
  const { data: byName, error: nErr } = await supabase.from('opp_companies').select('*').eq('name_key', group.key).limit(1);
  if (nErr) throw new Error(`opp_companies read failed: ${nErr.message}`);
  if (byName && byName.length) {
    const found = byName[0];
    if (group.domain && !found.domain) {            // learn the website when it shows up later
      await supabase.from('opp_companies').update({ domain: group.domain, updated_at: new Date().toISOString() }).eq('id', found.id);
      found.domain = group.domain;
    }
    return found;
  }

  // new company: the shortest name used is usually the clean one ("Honda" over "Honda Motor Co., Ltd.")
  const name = [...group.names].sort((a, b) => a.length - b.length)[0];
  const row = {
    name,
    name_key: group.key,
    domain: group.domain,
    industry: mostUsed(group.signals.map((s) => s.industry)),
    country: mostUsed(group.signals.map((s) => s.companyCountry)),
  };
  const { data: added, error: aErr } = await supabase.from('opp_companies').insert(row).select('*').single();
  if (!aErr) return added;
  // two runs at the same moment (or the website is already used): read it again
  const { data: again } = await supabase.from('opp_companies').select('*')
    .or(group.domain ? `domain.eq.${group.domain},name_key.eq.${group.key}` : `name_key.eq.${group.key}`).limit(1);
  if (again && again.length) return again[0];
  throw new Error(`opp_companies insert failed: ${aErr.message}`);
}

module.exports = { nameKey, groupByCompany, findOrAddCompany, mostUsed };
