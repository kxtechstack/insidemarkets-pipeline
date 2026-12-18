/**
 * modules/findOpportunities/companyFacts.js
 *
 * PHASE 8 of Find Opportunities (OPP): COMPANY FACTS for the "About" box (HQ, CEO, employees, founded, revenue,
 * website, short description, company type). NEVER GUESSED.
 *
 * Once per company (shared by all clients), again after FACTS_REFRESH_DAYS:
 *   1. Exa company search: the company name (+ its website when known), up to 3 pages with text.
 *      Only pages that really name the company are used (so a different company with a similar name is not used).
 *   2. AI prompt 'opp_company_facts_v1' ("OPP – 3. Company Facts") copies the facts FROM those pages only.
 *   3. The code checks every fact against the page text: the CEO name, the city, every number and the year must be
 *      written in the pages, the company type must be one of a fixed list. A fact that fails is left empty.
 *      Empty = the screen hides it.
 */

const { createClient } = require('@supabase/supabase-js');
const { exaSearch, hostOf } = require('../competitiveIntelligence/webTools');   // shared, not changed
const { callLLM } = require('../llmClient');
const { getPrompt, fillPrompt } = require('../promptStore');
const { nameInText, numbersMissing, parseJson } = require('./readNews');

const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY);

const FACTS_PROMPT_ID = 'opp_company_facts_v1';
const FACTS_REFRESH_DAYS = 30;
const PAGE_CHARS = 3500;
const COMPANY_TYPES = ['Public company', 'Private company', 'Government body', 'Non-profit', 'Subsidiary', 'Joint venture'];
const MIN_GAP_MS = 1500;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let nextSlot = 0;
async function waitForTurn() {
  const now = Date.now();
  const at = Math.max(now, nextSlot);
  nextSlot = at + MIN_GAP_MS;
  if (at > now) await sleep(at - now);
}
const str = (v, max = 300) => String(v == null ? '' : v).replace(/\s+/g, ' ').trim().slice(0, max);
const flat = (s) => String(s || '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase();

/** true when the text (the pages) really contains this short value (a name or a city), ignoring case and accents */
const written = (value, text) => {
  const v = flat(value).replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (v.length < 2) return false;
  return flat(text).replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').includes(v);
};

function needsFacts(company) {
  if (!company.facts_checked_at) return true;
  return Date.now() - new Date(company.facts_checked_at).getTime() > FACTS_REFRESH_DAYS * 864e5;
}

/** the code's check of the AI answer: only facts that are really in the pages are kept */
function checkFacts(ans, pagesText, sourceHosts) {
  const out = {};
  const why = [];
  if (!ans || typeof ans !== 'object') return { facts: out, why: ['no JSON'] };
  const keepText = (key, value, max) => {
    const v = str(value, max);
    if (!v) return;
    if (written(v, pagesText)) out[key] = v; else why.push(`${key} not in pages`);
  };
  const keepNumber = (key, value, max) => {
    const v = str(value, max);
    if (!v || !/\d/.test(v)) return;
    if (!numbersMissing(v, pagesText).length) out[key] = v; else why.push(`${key} number not in pages`);
  };
  keepText('ceo', ans.ceo, 80);
  keepText('hq_city', ans.headquarters, 80);
  keepNumber('employees', ans.employees, 40);
  keepNumber('revenue_estimate', ans.revenue, 60);
  const year = str(ans.founded, 4);
  if (/^(1[6-9]|20)\d\d$/.test(year)) { if (written(year, pagesText)) out.founded_year = Number(year); else why.push('founded not in pages'); }
  const type = COMPANY_TYPES.find((t) => t.toLowerCase() === str(ans.company_type, 40).toLowerCase());
  if (type) out.company_type = type;
  const site = str(ans.website, 100).toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').split(/[/?#\s]/)[0];
  if (site && (sourceHosts.includes(site) || flat(pagesText).includes(site))) out.domain = site;
  const desc = str(ans.description, 300);
  if (desc && !numbersMissing(desc, pagesText).length) out.description = desc;
  return { facts: out, why };
}

/**
 * Finds and saves the facts of one company (opp_companies row). Never throws: a failure only means no facts now.
 * @returns { checked: true|false, found: [fact names], why }
 */
async function fillCompanyFacts(company) {
  const now = new Date().toISOString();
  // saves the facts; if the database refuses one (a column type), the others are still saved one by one
  const markChecked = async (extra = {}) => {
    const { error } = await supabase.from('opp_companies').update({ ...extra, facts_checked_at: now, updated_at: now }).eq('id', company.id);
    if (!error) return;
    await supabase.from('opp_companies').update({ facts_checked_at: now, updated_at: now }).eq('id', company.id);
    for (const [k, v] of Object.entries(extra)) {
      const { error: e1 } = await supabase.from('opp_companies').update({ [k]: v }).eq('id', company.id);
      if (e1) console.warn(`[OPP facts] ${company.name}: ${k} not saved (${e1.message})`);
    }
  };
  try {
    const template = await getPrompt(FACTS_PROMPT_ID);
    if (!template) return { checked: false, found: [], why: `prompt '${FACTS_PROMPT_ID}' missing` };

    // 1. pages about the company
    const query = `${company.name}${company.country ? ` ${company.country}` : ''} company`;
    const opts = { numResults: 5, text: PAGE_CHARS, category: 'company' };
    let results = [];
    if (company.domain) results = await exaSearch(company.name, { ...opts, includeDomains: [company.domain] }).catch(() => []);
    if (results.length < 2) results = results.concat(await exaSearch(query, opts).catch(() => []));
    const pages = results.filter((r) => r && r.text && nameInText(company.name, `${r.title || ''} ${r.text}`)).slice(0, 3);
    if (!pages.length) { await markChecked(); return { checked: true, found: [], why: 'no page that names the company' }; }

    const pagesText = pages.map((p, i) => `PAGE ${i + 1} (${p.url}):\n${p.title || ''}\n${String(p.text).slice(0, PAGE_CHARS)}`).join('\n\n');
    const sourceHosts = pages.map((p) => String(hostOf(p.url) || '').replace(/^www\./, ''));

    // 2. the AI copies the facts
    await waitForTurn();
    const raw = await callLLM([{ role: 'user', content: fillPrompt(template, {
      company: company.name,
      company_country: company.country || 'not known',
      company_types: COMPANY_TYPES.join(' | '),
      pages: pagesText,
    }) }], { temperature: 0, max_tokens: 500, timeout: 90000 });

    // 3. the code keeps only what is really in the pages
    const { facts, why } = checkFacts(parseJson(raw), pagesText, sourceHosts);
    await markChecked({ ...facts, facts_source_urls: pages.map((p) => p.url) });
    return { checked: true, found: Object.keys(facts), why: why.join(', ') };
  } catch (e) {
    return { checked: false, found: [], why: `failed: ${str(e.message, 150)}` };
  }
}

module.exports = { fillCompanyFacts, needsFacts, checkFacts, FACTS_PROMPT_ID, COMPANY_TYPES };
