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
 *   3. (19 Dec) a SHORT NAME IN BRACKETS is also a key of the company ("Bharat Earth Movers Limited (BEML)" -> keys
 *      "bharat earth movers" and "beml"), so "BEML Limited" is found as the same company. Extra keys are kept in
 *      opp_companies.other_keys and are learned: when a company is found by one key, the other keys used are added.
 *      Before the other_keys column exists (SQL not run yet) it works exactly as before (name_key only).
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

/**
 * All keys of a name: its name key, plus the key of a short name written in brackets.
 * "Bharat Earth Movers Limited (BEML)" -> ["bharat earth movers", "beml"]
 * A bracket that is only a place, a legal word or too short is not a key ("Capacit'e Infraprojects (India) Ltd").
 */
function nameKeys(name) {
  const keys = [];
  const add = (k) => { if (k && !keys.includes(k)) keys.push(k); };
  add(nameKey(name));
  for (const m of String(name || '').matchAll(/\(([^)]{2,40})\)/g)) {
    const inside = m[1].trim();
    if (inside.split(/\s+/).length > 4) continue;
    const k = nameKey(inside);
    if (!k || k.replace(/[^a-z0-9]/g, '').length < 3) continue;
    if (isPlaceWords(k)) continue;
    add(k);
  }
  return keys;
}

const safeKey = (k) => String(k).replace(/[^a-z0-9.% &-]/g, '').trim();
const keyList = (keys) => keys.map(safeKey).filter(Boolean).map((k) => `"${k}"`).join(',');

/** the name a new company gets: the shortest name used is usually the clean one ("Honda" over "Honda Motor Co., Ltd.") */
const cleanName = (group) => [...group.names].sort((a, b) => a.length - b.length)[0];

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
  const keyOfAnyKey = new Map();     // every key of a name -> the group it belongs to
  for (const s of signals) {
    const domain = s.website || null;
    const keys = nameKeys(s.company);
    let key = domain && keyOfDomain.get(domain);
    if (!key) key = keys.map((k) => keyOfAnyKey.get(k)).find(Boolean);
    if (!key) key = keys[0];
    if (!key) continue;
    if (!byKey.has(key)) byKey.set(key, { key, keys: [], domain: null, names: [], signals: [] });
    const g = byKey.get(key);
    if (domain && !g.domain) { g.domain = domain; keyOfDomain.set(domain, key); }
    for (const k of keys) { if (!g.keys.includes(k)) g.keys.push(k); if (!keyOfAnyKey.has(k)) keyOfAnyKey.set(k, key); }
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
/**
 * opts.addIfMissing = false (22 Dec): only LOOK the company up, never add it (returns null when it is not stored yet).
 * runOpp adds a company only when one of its rows passes the checks and is saved, so companies that fail the
 * industry check or the AI fit check are no longer left in opp_companies without any opportunity.
 */
async function findOrAddCompany(group, opts = {}) {
  const addIfMissing = opts.addIfMissing !== false;
  const keys = (group.keys && group.keys.length ? group.keys : [group.key]).filter(Boolean);
  // learn the other keys of a company found (so the next spelling is found too); quiet if the column is not there yet
  const learnKeys = async (found) => {
    const known = new Set([found.name_key, ...(Array.isArray(found.other_keys) ? found.other_keys : [])]);
    const extra = keys.filter((k) => !known.has(k));
    if (!extra.length || !Array.isArray(found.other_keys)) return;
    const otherKeys = [...found.other_keys, ...extra];
    const { error } = await supabase.from('opp_companies').update({ other_keys: otherKeys, updated_at: new Date().toISOString() }).eq('id', found.id);
    if (!error) found.other_keys = otherKeys;
  };

  if (group.domain) {
    const { data, error } = await supabase.from('opp_companies').select('*').eq('domain', group.domain).limit(1);
    if (error) throw new Error(`opp_companies read failed: ${error.message}`);
    if (data && data.length) { await learnKeys(data[0]); return data[0]; }
  }

  // by any key: its name key, or one of its other keys (short name in brackets)
  let byName = null;
  const list = keyList(keys);
  if (list) {
    const { data, error } = await supabase.from('opp_companies').select('*')
      .or(`name_key.in.(${list}),other_keys.ov.{${list}}`).limit(5);
    if (!error) byName = data;
  }
  if (byName === null) {        // other_keys column not there yet: exactly the old way
    const { data, error: nErr } = await supabase.from('opp_companies').select('*').eq('name_key', group.key).limit(1);
    if (nErr) throw new Error(`opp_companies read failed: ${nErr.message}`);
    byName = data;
  }
  if (byName && byName.length) {
    const found = byName.find((c) => c.name_key === group.key) || byName[0];
    if (group.domain && !found.domain) {            // learn the website when it shows up later
      await supabase.from('opp_companies').update({ domain: group.domain, updated_at: new Date().toISOString() }).eq('id', found.id);
      found.domain = group.domain;
    }
    await learnKeys(found);
    return found;
  }

  if (!addIfMissing) return null;
  // new company: the shortest name used is usually the clean one ("Honda" over "Honda Motor Co., Ltd.")
  const name = cleanName(group);
  const row = {
    name,
    name_key: group.key,
    domain: group.domain,
    industry: mostUsed(group.signals.map((s) => s.industry)),
    country: mostUsed(group.signals.map((s) => s.companyCountry)),
  };
  const otherKeys = keys.filter((k) => k !== group.key);
  let { data: added, error: aErr } = await supabase.from('opp_companies').insert({ ...row, other_keys: otherKeys }).select('*').single();
  if (aErr && /other_keys/i.test(aErr.message)) {   // column not there yet
    ({ data: added, error: aErr } = await supabase.from('opp_companies').insert(row).select('*').single());
  }
  if (!aErr) return added;
  // two runs at the same moment (or the website is already used): read it again
  const { data: again } = await supabase.from('opp_companies').select('*')
    .or(group.domain ? `domain.eq.${group.domain},name_key.eq.${group.key}` : `name_key.eq.${group.key}`).limit(1);
  if (again && again.length) return again[0];
  throw new Error(`opp_companies insert failed: ${aErr.message}`);
}

module.exports = { nameKey, nameKeys, groupByCompany, findOrAddCompany, mostUsed, cleanName };
