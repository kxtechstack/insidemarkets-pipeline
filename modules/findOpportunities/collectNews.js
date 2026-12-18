/**
 * modules/findOpportunities/collectNews.js
 *
 * PHASE 3 of Find Opportunities (OPP): COLLECT THE NEWS.
 * Nothing is saved to the database in this file. It only reads the client's profile and asks for news through the shared fetcher.
 *
 *   1. readClientProfile(clientId)   who buys from the client, regions, ticked OPP types, the client + its competitors
 *   2. buildSearches(profile)        one search per (ticked type x "who buys" industry), all regions in one sentence
 *                                    e.g. "hotels, resorts and travel companies in Singapore, Malaysia, India or
 *                                          United Kingdom raise new funding or investment"
 *   3. collectNews(clientId, opts)   runs the searches with the SAME fetcher the other modules use
 *                                    (modules/fetcher.js fetchArticles: Exa / Tavily / Parallel, same date rules),
 *                                    then removes:
 *                                      - social media / shop / video links (same list CI uses)
 *                                      - the same link found by two searches (kept once, both searches noted)
 *
 * Built for every client: nothing here is about one client or one industry. Everything comes from the profile.
 * Where the profile comes from:
 *   admin.clients                      company name, enabled_modules
 *   admin.client_icp.context_json      target_customer_industries (who buys), geographic_focus (regions), competitors
 *   admin.client_signals + signals     the OPP types the client ticked in Monitoring Scope
 *   admin.competitors                  active competitors (never shown as opportunities - used in a later step)
 */

const { createClient } = require('@supabase/supabase-js');
const { OPP_MODULE_NAME, LIMITS } = require('./constants');
const { NEWS_SKIP_HOSTS } = require('../competitiveIntelligence/constants');
const { hostOf, clean } = require('../competitiveIntelligence/webTools');
const { standardPlaces } = require('../placeNames');
const { fetchArticles } = require('../fetcher');   // the shared fetcher (Policy, Market Dynamics, Forward Outlook use it too)

const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY);
const admin = () => supabase.schema('admin');

// ---------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------
const NOT_A_NAME = /^(unknown|n\/a|none|na|-|tbd)$/i;

// a list in the profile can be saved as ["a","b"] or as "a, b" -> always a clean array
const toList = (v) => (Array.isArray(v) ? v : String(v || '').split(','))
  .map((x) => String(x || '').trim())
  .filter((x) => x && !NOT_A_NAME.test(x));

// "a, b, c or d"
const joinOr = (items) => (items.length <= 1 ? items.join('') : `${items.slice(0, -1).join(', ')} or ${items[items.length - 1]}`);

// same page written two ways = one link: no "#part", no tracking codes, no "www.", no last "/"
function sameLinkKey(url) {
  try {
    const u = new URL(url);
    for (const p of [...u.searchParams.keys()]) if (/^(utm_|fbclid|gclid|mc_|ref$|cmp$)/i.test(p)) u.searchParams.delete(p);
    const query = u.searchParams.toString();
    return `${u.hostname.replace(/^www\./, '').toLowerCase()}${u.pathname.replace(/\/+$/, '')}${query ? `?${query}` : ''}`;
  } catch (e) {
    return String(url || '').trim().toLowerCase();
  }
}

const isSkippedNewsHost = (host) => NEWS_SKIP_HOSTS.some((s) => host === s || host.endsWith(`.${s}`));

let oppModuleIdCache = null;
async function getOppModuleId() {
  if (oppModuleIdCache) return oppModuleIdCache;
  const { data, error } = await admin().from('modules').select('id').eq('module_name', OPP_MODULE_NAME).maybeSingle();
  if (error) throw new Error(`could not read admin.modules: ${error.message}`);
  if (!data) throw new Error(`module "${OPP_MODULE_NAME}" not found in admin.modules`);
  oppModuleIdCache = data.id;
  return data.id;
}

// ---------------------------------------------------------------------
// The industry list (public.opp_industries) - kept in the DB, never in the code.
// Rows with client_id empty = the shared list (every client). Rows with a client_id = industries the admin added for
// that ONE client (only that client sees and uses them).
// name -> { meaning, searchWords, notFor[], own }. Read again after 5 minutes, so a DB change is picked up without a restart.
// ---------------------------------------------------------------------
const industriesCache = new Map();          // clientId ('' = shared only) -> { map, at }
async function loadIndustries(clientId = '') {
  const key = clientId || '';
  const hit = industriesCache.get(key);
  if (hit && Date.now() - hit.at < 5 * 60 * 1000) return hit.map;
  let q = supabase.from('opp_industries')
    .select('name, meaning, search_words, not_for, sort_order, client_id').eq('is_active', true);
  q = key ? q.or(`client_id.is.null,client_id.eq.${key}`) : q.is('client_id', null);
  const { data, error } = await q.order('sort_order', { ascending: true });
  if (error) throw new Error(`could not read public.opp_industries: ${error.message}`);
  const map = {};
  for (const r of data || []) {
    if (!r.name || !r.search_words || map[r.name]) continue;
    map[r.name] = { meaning: r.meaning || '', searchWords: r.search_words, notFor: Array.isArray(r.not_for) ? r.not_for : [], own: Boolean(r.client_id) };
  }
  industriesCache.set(key, { map, at: Date.now() });
  return map;
}
// after the admin adds an industry: read the lists again at the next use
function clearIndustriesCache() { industriesCache.clear(); }

// ---------------------------------------------------------------------
// 1. The client's profile
// ---------------------------------------------------------------------
/**
 * Returns { clientId, companyName, moduleId, enabled, targetIndustries, unknownIndustries, regions,
 *           types: [{ signalId, name, meaning, groupId, groupName }], competitors, problems, warnings }
 * problems = the run must NOT go ahead (shown to the admin, never hidden).
 * warnings = the run can go ahead, but something should be fixed.
 */
async function readClientProfile(clientId) {
  const problems = [];
  const warnings = [];
  const moduleId = await getOppModuleId();

  const { data: client, error: cErr } = await admin().from('clients')
    .select('id, company_name, enabled_modules').eq('id', clientId).maybeSingle();
  if (cErr) throw new Error(`could not read the client: ${cErr.message}`);
  if (!client) throw new Error(`client ${clientId} not found in admin.clients`);

  const enabled = Array.isArray(client.enabled_modules) && client.enabled_modules.includes(moduleId);
  if (!enabled) problems.push('Find Opportunities is switched OFF for this client (Monitoring Scope).');

  const { data: icp, error: iErr } = await admin().from('client_icp')
    .select('context_json').eq('client_id', clientId).maybeSingle();
  if (iErr) throw new Error(`could not read admin.client_icp: ${iErr.message}`);
  const ctx = (icp && icp.context_json) || {};

  // who buys from the client: only names from the industry list (public.opp_industries) are used
  const industries = await loadIndustries(clientId);
  if (!Object.keys(industries).length) problems.push('The industry list (public.opp_industries) is empty.');
  const wanted = toList(ctx.target_customer_industries);
  const targetIndustries = wanted.filter((n) => industries[n]);
  const unknownIndustries = wanted.filter((n) => !industries[n]);
  if (!wanted.length) problems.push('"Who buys from this client" (target_customer_industries) is empty.');
  else if (!targetIndustries.length) problems.push(`"Who buys from this client" has no name from the fixed industry list: ${unknownIndustries.join(', ')}`);
  if (unknownIndustries.length && targetIndustries.length) warnings.push(`Not in the fixed industry list, so not searched: ${unknownIndustries.join(', ')}`);

  // regions: codes like SG / UK -> standard names (same file all modules use)
  const regions = standardPlaces(toList(ctx.geographic_focus));
  if (!regions.length) warnings.push('No target regions (geographic_focus) - news is searched worldwide.');

  // ticked OPP types (Monitoring Scope)
  const { data: groups, error: gErr } = await admin().from('submodules')
    .select('id, submodule_name').eq('module_id', moduleId);
  if (gErr) throw new Error(`could not read admin.submodules: ${gErr.message}`);
  const groupName = new Map((groups || []).map((g) => [g.id, g.submodule_name]));

  const { data: ticks, error: tErr } = await admin().from('client_signals')
    .select('signal_id, signals!inner(id, signal_name, signal_definition, search_words, submodule_id, module_id)')
    .eq('client_id', clientId)
    .eq('is_enabled', true)
    .eq('signals.module_id', moduleId);
  if (tErr) throw new Error(`could not read the ticked types: ${tErr.message}`);
  const types = (ticks || []).map((t) => ({
    signalId: t.signals.id,
    name: t.signals.signal_name,
    meaning: t.signals.signal_definition || null,
    searchWords: t.signals.search_words || null,     // admin.signals.search_words (the "what happened" words of the search line)
    groupId: t.signals.submodule_id,
    groupName: groupName.get(t.signals.submodule_id) || null,
  })).sort((a, b) => a.name.localeCompare(b.name));
  if (!types.length) problems.push('No Find Opportunities types are ticked for this client (Monitoring Scope).');
  for (const t of types) if (!t.searchWords) warnings.push(`"${t.name}" has no search words in admin.signals.search_words, so it is not searched.`);

  // the client's competitors (from Basic Information + the CI table) - never an opportunity
  const competitors = [...toList(ctx.competitors)];
  const { data: comps } = await admin().from('competitors').select('name').eq('client_id', clientId).eq('is_active', true);
  for (const c of comps || []) if (c.name && !competitors.some((x) => x.toLowerCase() === c.name.toLowerCase())) competitors.push(c.name);

  return {
    clientId,
    companyName: client.company_name,
    moduleId,
    enabled,
    // what the client sells TO BUSINESSES (used by the AI reader and the fit check). A client that sells mostly to
    // consumers (B2C) fills "What we sell to businesses" (context_json.business_offerings) in Basic Information, so only
    // those products are matched (e.g. industrial coatings, not decorative home paint). Empty = Focus Products is used.
    sells: toList(ctx.business_offerings).length ? toList(ctx.business_offerings) : toList(ctx.focus_products_services),
    sellsFrom: toList(ctx.business_offerings).length ? 'business_offerings' : 'focus_products_services',
    industries,
    targetIndustries,
    unknownIndustries,
    regions,
    types,
    competitors,
    problems,
    warnings,
  };
}

// ---------------------------------------------------------------------
// 2. The searches
// ---------------------------------------------------------------------
/**
 * One search per (ticked type x "who buys" industry). All regions go into the same sentence.
 * If that is more than the cost limit (MAX_SEARCHES_PER_RUN), industries are JOINED into fewer searches
 * ("hotels ... or spas ...") so EVERY ticked type and EVERY industry is still searched. Nothing is cut.
 */
function buildSearches(profile) {
  const where = profile.regions.length ? ` in ${joinOr(profile.regions)}` : '';
  const types = profile.types;
  const industries = profile.targetIndustries;
  // how many industries go into one search: 1 normally, more only when the limit would be passed
  let perSearch = 1;
  while (types.length * Math.ceil(industries.length / perSearch) > LIMITS.MAX_SEARCHES_PER_RUN && perSearch < industries.length) perSearch++;
  const groups = [];
  for (let i = 0; i < industries.length; i += perSearch) groups.push(industries.slice(i, i + perSearch));

  const searches = [];
  const IND = profile.industries;
  for (const type of types) {
    if (!type.searchWords) continue;                     // no search words in the DB = not searched (warned in the profile)
    const action = type.searchWords;
    for (const fullGroup of groups) {
      // leave out industries where this type makes no sense (opp_industries.not_for)
      const group = fullGroup.filter((n) => !(IND[n].notFor || []).includes(type.name));
      if (!group.length) continue;
      searches.push({
        id: searches.length + 1,
        type: type.name,
        signalId: type.signalId,
        industry: group.join(' + '),
        query: `${joinOr(group.map((n) => IND[n].searchWords))}${where} ${action}`,
      });
    }
  }
  return searches;
}

// ---------------------------------------------------------------------
// 3. Collect
// ---------------------------------------------------------------------
/**
 * @param {string} clientId
 * @param {object} opts  days (how far back), source ('Exa' default, or 'Tavily' / 'Parallel' - same names as the
 *                       admin console's source dropdown), dryRun (true = build the searches, no search call)
 * @returns { profile, searches, items, dropped, counts, searchCalls }
 *   items   = links kept for the next step (the AI reading). Each: url, title, text, publishedDate, host, foundBy[]
 *   dropped = links removed here, each with the reason
 */
async function collectNews(clientId, opts = {}) {
  const days = Number(opts.days) || LIMITS.DAILY_RUN_DAYS;
  const source = opts.source || 'Exa';
  const profile = await readClientProfile(clientId);
  const counts = { searches: 0, searchesFailed: 0, found: 0, droppedSocial: 0, droppedNoLink: 0, repeats: 0, kept: 0 };
  const result = { profile, searches: [], items: [], dropped: [], counts, searchCalls: 0, days, source };

  if (profile.problems.length) return result;          // never run on a broken profile

  const searches = buildSearches(profile);
  for (const t of profile.types) {
    if (t.searchWords && !searches.some((x) => x.type === t.name)) profile.warnings.push(`"${t.name}" is ticked but makes no sense for any "who buys" industry, so it is not searched.`);
  }
  const pairs = profile.types.length * profile.targetIndustries.length;
  if (searches.length < pairs && LIMITS.MAX_SEARCHES_PER_RUN < pairs) {
    profile.warnings.push(`${pairs} type x industry pairs: industries were joined into ${searches.length} searches to stay under the cost limit (${LIMITS.MAX_SEARCHES_PER_RUN}). Every type and industry is still searched.`);
  }
  result.searches = searches;
  if (opts.dryRun) return result;

  const byLink = new Map();                              // link key -> kept item

  for (const s of searches) {
    counts.searches++;
    let res = [];
    try {
      result.searchCalls++;
      res = await fetchArticles(source, s.query, days, { maxResults: LIMITS.LINKS_PER_SEARCH });   // dates already cleaned by fetcher.js (and read from the page when missing)
    } catch (e) {
      counts.searchesFailed++;
      s.error = clean(e.message, 300);
      continue;                                           // one search failing must not stop the others
    }
    s.found = res.length;
    counts.found += res.length;

    for (const r of res) {
      const url = String(r.url || '').trim();
      const title = clean(r.title, 300);
      if (!/^https?:\/\//i.test(url)) { counts.droppedNoLink++; result.dropped.push({ url, title, reason: 'no proper link', search: s.id }); continue; }
      const host = hostOf(url);
      if (isSkippedNewsHost(host)) { counts.droppedSocial++; result.dropped.push({ url, title, reason: `not a news site (${host})`, search: s.id }); continue; }

      const key = sameLinkKey(url);
      const known = byLink.get(key);
      if (known) {                                        // same article found by another search: keep once
        counts.repeats++;
        if (!known.foundBy.includes(s.id)) known.foundBy.push(s.id);
        continue;
      }
      byLink.set(key, {
        url,
        title,
        host,
        publishedDate: r.publishedDate || null,
        text: String(r.text || '').replace(/\s+/g, ' ').trim(),
        foundBy: [s.id],
      });
    }
  }

  result.items = [...byLink.values()];
  counts.kept = result.items.length;
  return result;
}

module.exports = { readClientProfile, buildSearches, collectNews, sameLinkKey, loadIndustries, clearIndustriesCache, getOppModuleId };
