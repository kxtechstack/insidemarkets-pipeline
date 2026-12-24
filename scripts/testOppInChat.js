/**
 * scripts/testOppInChat.js
 *
 * Find Opportunities (OPP) data in the DI chat (19 Dec 2026), with fake data (no database, no Qdrant, no AI).
 *   node scripts/testOppInChat.js
 * Switch ON here (DR_OPP_IN_CHAT=on). The other test scripts run with it OFF = the chat exactly as before.
 */
process.env.DR_OPP_IN_CHAT = 'on';
process.env.SUPABASE_URL = process.env.SUPABASE_URL || 'http://fake.local';
process.env.SUPABASE_KEY = process.env.SUPABASE_KEY || 'fake';

let pass = 0;
let fail = 0;
async function check(name, fn) {
  try {
    const r = await fn();
    if (r === true) { pass += 1; console.log(`  ✓ ${name}`); } else { fail += 1; console.log(`  ✗ ${name}\n      got: ${JSON.stringify(r).slice(0, 600)}`); }
  } catch (e) { fail += 1; console.log(`  ✗ ${name}\n      error: ${e.stack}`); }
}

const { MODULES } = require('../modules/dynamicRag/capabilityRegistry');
const { modulesNamed } = require('../modules/dynamicRag/buildWorkflow');
const runner = require('../modules/dynamicRag/runWorkflow');
const { MODULE_IDS } = require('../modules/dynamicRag/chatConfig');
const { pointsOf } = require('../modules/findOpportunities/oppChatIndex');

const OPP_ID = '11111111-2222-3333-4444-555555555555';
const C1 = 'client-1';
const C2 = 'client-2';

function fakeStore(opts = {}) {
  const rows = {
    policy_signals: [
      { id: 'p1', client_id: C1, article_id: 'a1', signal_title: 'Qatar sets new coating rules for power plants', summary: 'A rule.', country: 'Qatar', source_published_date: '2026-12-10T08:00:00Z', impact_level: 'High' },
    ],
    market_dynamics_signals: [], trend_signals: [], competitor_changes: [], sustainability_signals: [],
    opp_signals: [
      { id: 's1', client_id: C1, company_id: 'c1', opportunity_id: 'o1', opportunity_type: 'Contracts & Business Wins', headline: 'KAHRAMAA awards power plant expansion contract', summary: 'KAHRAMAA awarded a contract to expand a power plant.', article_body: 'KAHRAMAA, the Qatar utility, awarded a contract to expand a power plant near Doha. Work starts in 2027.', advice: 'Contact the procurement team.', event_date: '2026-12-12', url: 'https://news/s1', country: 'Qatar' },
      { id: 's2', client_id: C1, company_id: 'c2', opportunity_id: 'o2', opportunity_type: 'Facility Expansion', headline: 'Taqa opens a new power plant in Abu Dhabi', summary: 'Taqa opened a plant.', article_body: 'Taqa opened a plant.', advice: null, event_date: '2026-12-11', url: 'https://news/s2', country: 'United Arab Emirates' },
      { id: 's3', client_id: C1, company_id: 'c3', opportunity_id: 'o3', opportunity_type: 'Procurement & Tenders', headline: 'Builder tenders a warehouse floor', summary: 'A tender.', article_body: 'A tender.', advice: null, event_date: '2026-12-09', url: 'https://news/s3', country: null },
      { id: 's9', client_id: C2, company_id: 'c1', opportunity_id: 'o9', opportunity_type: 'Contracts & Business Wins', headline: 'OTHER CLIENT opportunity', summary: 'must never show', article_body: 'x', event_date: '2026-12-12', url: 'https://news/s9', country: 'Qatar' },
    ],
  };
  const keyCol = { policy_signals: 'article_id', market_dynamics_signals: 'article_id', trend_signals: 'article_id', competitor_changes: 'id', sustainability_signals: 'article_id', opp_signals: 'id' };
  const dateCol = { policy_signals: 'source_published_date', opp_signals: 'event_date' };
  const piece = (moduleId, key, score, client = C1) => ({ id: `${key}-p`, score, payload: { client_id: client, module_id: moduleId, article_id: key } });
  const pieces = [
    piece(MODULE_IDS.policy, 'a1', 0.7),
    piece(OPP_ID, 's1', 0.8), piece(OPP_ID, 's1', 0.5), piece(OPP_ID, 's2', 0.75), piece(OPP_ID, 's3', 0.6), piece(OPP_ID, 's9', 0.99, C2),
  ];
  const st = {
    clientId: C1,
    idReads: 0,
    detailReads: 0,
    embed: async () => [0.1, 0.2],
    async readModuleId(name) {
      st.idReads += 1;
      if (opts.noId) return null;
      return name === 'Find Opportunities' ? OPP_ID : null;
    },
    async readOppDetails(list, clientId) {
      st.detailReads += 1;
      if (opts.detailsFail) throw new Error('db down');
      const by = { o1: { company: 'KAHRAMAA', fit: 'A new plant needs protective coatings.', country: 'Qatar' }, o2: { company: 'Taqa', fit: 'Plant floors need coatings.', country: 'United Arab Emirates' }, o3: { company: 'Unknown Builder', fit: 'Floor coatings.', country: null } };
      return new Map(list.filter((r) => r.client_id === clientId).map((r) => [r.id, { ...(by[r.opportunity_id] || {}), advice: r.advice || null }]));
    },
    async readTagged(table, { keyCol: kc, column, patterns, regex, limit }) {
      const like = (pt) => new RegExp(String(pt).replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/%/g, '').replace(/_/g, '.'), 'i');
      const hit = (v) => (regex ? new RegExp(regex, 'i').test(String(v)) : (patterns || []).some((pt) => like(pt).test(String(v))));
      return (rows[table] || []).filter((r) => r.client_id === C1 && r[column] && hit(r[column])).slice(0, limit).map((r) => r[kc]);
    },
    async searchPieces({ moduleIds, limit, offset = 0, only = null }) {
      if (moduleIds.some((m) => m == null)) throw new Error('Qdrant: a module id is empty');
      const inOnly = (p) => !only || (only.articleIds || []).includes(p.payload.article_id) || (only.pointIds || []).includes(p.payload.change_id);
      return { pieces: pieces.filter((p) => moduleIds.includes(p.payload.module_id) && inOnly(p)).sort((a, b) => b.score - a.score).slice(offset, offset + limit), dates_in_search: false };
    },
    async readRows(table, col, ids) { return (rows[table] || []).filter((r) => ids.includes(r[col] || r[keyCol[table]])); },
    async readRecent(table, { limit, offset = 0 }) {
      return (rows[table] || []).filter((r) => r.client_id === C1)
        .sort((a, b) => String(b[dateCol[table]] || '').localeCompare(String(a[dateCol[table]] || ''))).slice(offset, offset + limit);
    },
    async readActiveTrends() { return new Map(); },
    async readCards(ids) { return new Map(ids.map((i) => [i, 'card'])); },
  };
  return st;
}

const U = { client: { company_name: 'Asian Paints', industry: 'Paints', competitors: ['Berger Paints'] }, companies: [], question_text: 'power plant contracts' };
async function search(inputs, opts = {}, request = {}) {
  const st = fakeStore(opts);
  runner.useStore(st);
  const tasks = [{ task_id: 'T1', capability: 'retrieve_data', inputs: { query: 'power plant contracts', ...inputs }, depends_on: [] }];
  const out = await runner.runWorkflow({ status: 'approved', batches: [['T1']] }, { tasks }, { ...U }, { client_id: C1, ...request }, { aiBudget: 10 });
  runner.useStore(null);
  return { o: out.results.T1.output, st };
}
const ids = (o) => (o.items || []).map((it) => it.source_id);

(async () => {
  console.log('Find Opportunities in the DI chat (switch on)');

  await check('the chat searches 6 modules: the 5 as before + opportunities (Find Opportunities signals: opp_signals, like the other modules\' signals)', async () =>
    (JSON.stringify(MODULES) === JSON.stringify(['policy', 'market', 'outlook', 'competitor', 'sustainability', 'opportunities'])
      && runner.TABLES.opportunities && runner.TABLES.opportunities.table === 'opp_signals') || { MODULES });

  await check('tab names pick Find Opportunities only by its NAME ("find opportunities", "opportunity list", "sales leads", "potential customers")', async () => {
    const got = ['latest find opportunities', 'show the opportunity list', 'any sales leads in Qatar?', 'potential customers in the energy sector'].map((q) => modulesNamed(q, null, true));
    return got.every((g) => JSON.stringify(g) === '["opportunities"]') || got;
  });
  // 21 Dec (Govind's review #4-#6)
  await check('"today\'s opportunities", "leads for today", "latest leads" and other ways of asking for the newest leads name the Find Opportunities tab', async () => {
    const qs = ["today's opportunities", 'What are today’s opportunities?', 'leads for today', 'latest leads', 'any new leads?', 'show me leads',
      'opportunities this week', 'recent opportunities in Qatar', 'new leads in UAE', 'Give me the latest leads', 'leads from yesterday'];
    const got = qs.map((q) => [q, modulesNamed(q, null, true)]);
    return got.every(([, g]) => JSON.stringify(g) === '["opportunities"]') || got.filter(([, g]) => JSON.stringify(g) !== '["opportunities"]');
  });
  // 24 Dec (Sneha's data check)
  await check('24 Dec: "opportunities" with a small typo and words between "leads" and "for today" name the Find Opportunities tab', async () => {
    const qs = ['what opportuinities or leads i have for today', "today's opportunites", 'latest oportunities', 'Give me todays opportuinities',
      'leads we got for this week', 'opportunities we have for today'];
    const got = qs.map((q) => [q, modulesNamed(q, null, true)]);
    return got.every(([, g]) => JSON.stringify(g) === '["opportunities"]') || got.filter(([, g]) => JSON.stringify(g) !== '["opportunities"]');
  });
  await check('24 Dec: "give me latest leads" asked after another question stands alone (names the Find Opportunities tab); "show me more leads", "and latest leads?" stay follow-ups', async () => {
    const fu = require('../modules/dynamicRag/followUp');
    const yes = ['give me latest leads', 'latest leads', 'any new leads'];
    const no = ['show me more leads', 'and latest leads?', 'same leads for them'];
    const bad = [...yes.filter((q) => !fu.standsAlone(q)).map((q) => `should stand alone: ${q}`), ...no.filter((q) => fu.standsAlone(q)).map((q) => `should NOT: ${q}`)];
    return bad.length === 0 || bad;
  });
  await check('must not change (24 Dec): a typo of "opportunities" as a TOPIC, "leads ... today" without "for", "for us" name no tab', async () => {
    const qs = ['what opportuinities do we have in coatings', 'growth oportunities for Asian Paints', 'Asian Paints leads the market today',
      'new opportunities in coatings for us', 'who leads the paint market this week'];
    const got = qs.map((q) => [q, modulesNamed(q, null, true)]);
    return got.every(([, g]) => g.length === 0) || got.filter(([, g]) => g.length);
  });
  await check('must not change: opportunities as a TOPIC, "leads" as a verb and "lead" the metal name no tab', async () => {
    const qs = ['what opportunities do we have in coatings', 'growth opportunities for Asian Paints in India', 'best opportunities for us',
      'new opportunities in coatings for us', 'who leads the paint market?', 'Asian Paints leads in decorative paints', 'lead-free paint rules',
      'latest lead content regulations', 'which company leads in emulsions', 'Berger leads with new launches'];
    const got = qs.map((q) => [q, modulesNamed(q, null, true)]);
    return got.every(([, g]) => g.length === 0) || got.filter(([, g]) => g.length);
  });
  await check('must not change: "opportunities for us", "growth prospects" name no tab; "policy alerts", "ESG alerts", "competitor moves" as before', async () => {
    const got = {
      opp: modulesNamed('what opportunities do we have in coatings', null, true),
      pros: modulesNamed('growth prospects in India', null, true),
      pol: modulesNamed('latest policy alerts', null, true),
      esg: modulesNamed('latest ESG alerts', null, true),
      comp: modulesNamed('competitor moves', null, true),
    };
    return (got.opp.length === 0 && got.pros.length === 0 && JSON.stringify(got.pol) === '["policy"]' && JSON.stringify(got.esg) === '["sustainability"]' && JSON.stringify(got.comp) === '["competitor"]') || got;
  });

  await check('a search finds Find Opportunities SIGNALS like other tabs (two pieces of one signal = one source): title = headline, text = summary + why it fits + next step, company, country, its news link; a click opens its company row (open_id); the other tab\'s news too', async () => {
    const { o } = await search({});
    const k = (o.items || []).find((it) => it.source_id === 'opportunities:s1');
    return (k && k.module === 'opportunities' && k.signal_id === 's1' && k.open_id === 'o1' && k.title === 'KAHRAMAA awards power plant expansion contract'
      && k.text.includes('KAHRAMAA awarded a contract') && k.text.includes('Why it fits: A new plant needs protective coatings.') && k.text.includes('Next step: Contact the procurement team.')
      && JSON.stringify(k.companies) === '["KAHRAMAA"]' && JSON.stringify(k.countries) === '["Qatar"]' && k.url === 'https://news/s1' && k.date === '2026-12-12'
      && ids(o).filter((x) => x === 'opportunities:s1').length === 1 && ids(o).includes('policy:p1')) || { ids: ids(o), k };
  });
  await check('never another client\'s Find Opportunities signal (s9)', async () => {
    const { o } = await search({});
    return !ids(o).includes('opportunities:s9') || ids(o);
  });
  await check('the module id is looked up once by its name (admin.modules), then kept', async () => {
    const st = fakeStore();
    runner.useStore(st);
    const t = [{ task_id: 'T1', capability: 'retrieve_data', inputs: { query: 'power plant contracts' }, depends_on: [] }];
    await runner.runWorkflow({ status: 'approved', batches: [['T1']] }, { tasks: t }, { ...U }, { client_id: C1 }, { aiBudget: 10 });
    await runner.runWorkflow({ status: 'approved', batches: [['T1']] }, { tasks: t }, { ...U }, { client_id: C1 }, { aiBudget: 10 });
    runner.useStore(null);
    return st.idReads <= 1 || st.idReads;
  });
  await check('a company asked ("KAHRAMAA") finds its Find Opportunities signal (its title), not the others; closeness = its best piece', async () => {
    const { o } = await search({ companies: ['KAHRAMAA'] });
    const k = (o.items || []).find((it) => it.source_id === 'opportunities:s1');
    // (its closeness to the question comes from its search pieces, keyed by the signal id)
    return (k && k.score === 0.8 && !ids(o).includes('opportunities:s2')) || { ids: ids(o), k };
  });
  await check('a place asked ("Qatar") keeps the Qatar signal, drops the UAE one (the signal\'s country)', async () => {
    const { o } = await search({ countries: ['Qatar'] });
    return (ids(o).includes('opportunities:s1') && !ids(o).includes('opportunities:s2') && ids(o).includes('policy:p1')) || ids(o);
  });
  await check('Find Opportunities only (the tab named): only its rows', async () => {
    const { o } = await search({ modules: ['opportunities'] });
    return (ids(o).length > 0 && ids(o).every((x) => x.startsWith('opportunities:'))) || ids(o);
  });
  await check('details not readable: the signals still come (own country, link and next step; no company / why it fits), never an error', async () => {
    const { o } = await search({}, { detailsFail: true });
    const k = (o.items || []).find((it) => it.source_id === 'opportunities:s1');
    return (k && JSON.stringify(k.countries) === '["Qatar"]' && k.companies.length === 0 && !k.text.includes('Why it fits') && k.text.includes('Next step') && ids(o).includes('policy:p1')) || { ids: ids(o), k };
  });
  await check('a "explain point N" source from Find Opportunities is read first again (pinned)', async () => {
    const { o } = await search({ query: 'warehouse floors' }, {}, { pinned_sources: [{ module: 'opportunities', signal_id: 's3' }] });
    return ids(o)[0] === 'opportunities:s3' || ids(o);
  });
  await check('the line the AI reads names "Find Opportunities"; a row with no known country says so (not "Global")', async () => {
    const line = runner.itemLine(1, { module: 'opportunities', date: '2026-12-09', countries: [], title: 'Builder tenders a warehouse floor', text: 'A tender.', companies: [] });
    return (line.includes('Find Opportunities') && line.includes('country not known') && !line.includes('Global')) || line;
  });

  // the search pieces written by the OPP side (the same shape as the other modules' pieces)
  const sig = { id: 's1', client_id: C1, opportunity_id: 'o1', opportunity_type: 'Contracts & Business Wins', headline: 'KAHRAMAA awards power plant contract', url: 'https://n/1', event_date: '2026-12-12', country: 'Qatar' };
  await check('search pieces: one point per piece, article_id = signal id, module id, client id, title, link, date, chunk_index / chunk_text, the row and company', async () => {
    let n = 0;
    const p = pointsOf(sig, OPP_ID, ['piece one', 'piece two'], { company: 'KAHRAMAA' }, () => `id${n += 1}`);
    const a = p[1] && p[1].payload;
    return (p.length === 2 && p[0].id === 'id1' && a.article_id === 's1' && a.opportunity_id === 'o1' && a.module_id === OPP_ID && a.client_id === C1
      && a.title === 'KAHRAMAA awards power plant contract' && a.url === 'https://n/1' && a.published_date === '2026-12-12T00:00:00.000Z'
      && a.chunk_index === 1 && a.chunk_text === 'piece two' && a.company === 'KAHRAMAA' && a.country === 'Qatar') || p;
  });
  await check('search pieces: empty pieces are not written', async () => {
    const p = pointsOf(sig, OPP_ID, ['', '  ', 'real']);
    return (p.length === 1 && p[0].payload.chunk_index === 0 && p[0].payload.chunk_text === 'real') || p;
  });
  await check('the OPP side uses the SAME rewrite and pieces as the other modules (llmRelevanceProcessor: synthesizeContent, chunkText 300 / 50)', async () => {
    const src = require('fs').readFileSync(require.resolve('../modules/findOpportunities/oppChatIndex'), 'utf8');
    const lp = require('fs').readFileSync(require.resolve('../modules/llmRelevanceProcessor'), 'utf8');
    return (/synthesizeContent,\s*\/\//.test(lp) && /chunkText,\s*\/\//.test(lp) && src.includes('synthesizeContent(') && src.includes('chunkText(body)')) || 'not shared';
  });

  await check('a failing Find Opportunities table read never breaks the other tabs (the rare-word look-up still finds "Notino" in Policy)', async () => {
    const st = fakeStore();
    const orig = st.readTagged;
    st.readTagged = async (table, a) => { if (table === runner.TABLES.opportunities.table) throw new Error('column missing'); return orig(table, a); };
    st.readTagged.bind(st);
    const rowsBefore = await orig('policy_signals', { keyCol: 'article_id', column: 'signal_title', regex: 'x', limit: 1 });
    runner.useStore(Object.assign(st, {}));
    // a Policy title with a rare name
    const realRows = await st.readRows('policy_signals', 'article_id', ['a1']);
    realRows[0].signal_title = 'Decision-making with AI at Notino';
    const got = await runner.wordsInTitles('notino ai news', C1);
    runner.useStore(null);
    return (Array.isArray(rowsBefore) && got.includes('notino')) || got;
  });

  // 19 Dec, local test round 2
  await check('"latest find opportunities" has something to work on (it names the tab); "latest news" and "policy alerts" are not changed by this', async () => {
    const { markOppTab } = require('../modules/dynamicRag/understandQuery');
    const mk = (q) => { const c = { dashboard_request: false }; const r = {}; const rm = []; return { got: markOppTab(q, c, r, rm), c, r, rm }; };
    const a = mk('latest find opportunities');
    const b = mk('latest news');
    const c = mk('latest policy alerts');
    return (a.got && a.c.dashboard_request && a.r.dashboard_request && a.rm.length === 1 && !b.got && !b.c.dashboard_request && !c.got) || { a, b, c };
  });
  await check('21 Dec: "today\'s opportunities" with the AI goal "opportunities" (general ideas) becomes a list of the tab\'s rows; other goals stay', async () => {
    const { markOppTab } = require('../modules/dynamicRag/understandQuery');
    const mk = (q, goal, more = []) => { const c = { dashboard_request: false, primary_goal: goal, secondary_goals: more.slice() }; const r = { primary_goal: goal, secondary_goals: more.slice() }; const rm = []; return { got: markOppTab(q, c, r, rm), c, r, rm }; };
    const a = mk("today's opportunities", 'opportunities');
    const b = mk('latest leads', 'list', ['opportunities']);
    const c = mk('leads for today', 'trends');
    const d = mk('what opportunities do we have in coatings', 'opportunities');
    return (a.got && a.r.primary_goal === 'list' && a.c.primary_goal === 'list' && a.rm.some((x) => x.field === 'primary_goal')
      && b.r.primary_goal === 'list' && b.r.secondary_goals.length === 0
      && c.r.primary_goal === 'trends' && c.c.dashboard_request
      && !d.got && d.r.primary_goal === 'opportunities') || { a, b, c, d };
  });
  await check('understandQuery uses it before deciding to ask back ("What should I look at?")', async () => {
    const src = require('fs').readFileSync(require.resolve('../modules/dynamicRag/understandQuery'), 'utf8');
    const call = src.indexOf('  markOppTab(question, checked, result, removed);');
    const ask = src.indexOf('if (asksBack(checked, question, cleaned))');   // 25 Dec: the same check, now in asksBack()
    return (call > 0 && ask > call) || { call, ask };
  });
  await check('the AI reads a Find Opportunities company as a possible customer: said in the line label, NOT in the news text (so it is never quoted as a fact)', async () => {
    const { o } = await search({});
    const k = (o.items || []).find((it) => it.source_id === 'opportunities:s1');
    const line = runner.itemLine(1, k);
    const other = runner.itemLine(2, (o.items || []).find((it) => it.source_id === 'policy:p1'));
    return (k && !/possible customer/i.test(k.text) && line.includes('Find Opportunities (a possible customer of the client)') && !other.includes('possible customer')) || { text: k && k.text, line, other };
  });
  await check('the "why it fits" piece: company, headline, summary, why it fits, next step; none without a fit reason', async () => {
    const { fitPieceOf } = require('../modules/findOpportunities/oppChatIndex');
    const t = fitPieceOf({ headline: 'Acme opens a plant.', summary: 'A new plant.', advice: 'Call the plant head.' }, { company: 'Acme', fit: 'Plant floors need coatings.' });
    const none = fitPieceOf({ headline: 'x', summary: 'y' }, { company: 'Acme' });
    return (t === 'Acme is a possible customer of the client. Acme opens a plant. A new plant. Why it fits the client: Plant floors need coatings. Next step: Call the plant head.' && none === '') || { t, none };
  });
  await check('the OPP side writes the article pieces AND the "why it fits" piece', async () => {
    const src = require('fs').readFileSync(require.resolve('../modules/findOpportunities/oppChatIndex'), 'utf8');
    return src.includes('[...chunkText(body), fitPieceOf(s, extra)]') || 'not written';
  });

  await check('detailed answer: "No other important information was found [1]." is taken out; real sentences with "no" stay', async () => {
    const { withoutNoGapLines } = require('../modules/dynamicRag/detailedAnswer');
    const a = withoutNoGapLines('The contract is worth US$800 million [1]. No other important information was found [1].');
    const b = withoutNoGapLines('No new plant was announced this year [1]. The order is worth Rs 981 crore [2].');
    return (a === 'The contract is worth US$800 million [1].' && b.includes('No new plant was announced')) || { a, b };
  });

  await check('25 Dec (dashboard): "latest opoortuinities" (2 slips) and "latest oportunitys" name the tab; "sustainabilty updates" names Sustainability', async () => {
    const got = ['what are the latest opoortuinities', 'latest oportunitys'].map((q) => modulesNamed(q, null, true));
    const sus = modulesNamed('sustainabilty updates', null, true);
    return (got.every((m) => m.includes('opportunities')) && sus.includes('sustainability')) || { got, sus };
  });
  await check('must not change (25 Dec): real words and the metal stay: "opportunistic buyers", "growth opportunities for Asian Paints", "tests for lead in paint", "who leads the market", "latest competition news" (competitor, as before)', async () => {
    const qs = ['opportunistic buyers in paints', 'growth opportunities for Asian Paints', 'tests for lead in paint', 'who leads the market for decorative paints', 'lead-free paint for kids'];
    const got = qs.map((q) => modulesNamed(q, null, true));
    const comp = modulesNamed('latest competition news', null, true);
    return (got.every((m) => !m.includes('opportunities')) && comp.join() === 'competitor') || { got, comp };
  });
  await check('25 Dec: a tab word typed with slips is not a special word ("I could not find news about opoortuinities" no more); a real rare word still is', async () => {
    const { tabWordFor } = require('../modules/dynamicRag/buildWorkflow');
    return (tabWordFor('opoortuinities') === 'opportunities' && tabWordFor('Kbeauty') === null && tabWordFor('competition') === null && tabWordFor('opportunities') === null) || { a: tabWordFor('opoortuinities'), b: tabWordFor('Kbeauty'), c: tabWordFor('competition') };
  });

  // module id not found: OPP left out of the search by meaning, the rest as before
  await check('Find Opportunities id not found in admin.modules: its rows are not searched, the other tabs still are, never an error', async () => {
    delete MODULE_IDS.opportunities;
    const { o } = await search({}, { noId: true });
    return (ids(o).includes('policy:p1') && !ids(o).some((x) => x.startsWith('opportunities:'))) || ids(o);
  });

  console.log(`\nFind Opportunities in chat: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
