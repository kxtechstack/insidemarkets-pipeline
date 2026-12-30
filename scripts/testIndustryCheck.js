/**
 * scripts/testIndustryCheck.js
 *
 * 21 Dec (Govind's review #2): "What is the latest news on FMCG industry in
 * India?" for Asian Paints gave paint news. An industry the user names must
 * be the subject of some news (a title, or the summary of at least 3 news),
 * else the chat says the data has no news about it. DR_INDUSTRY_CHECK=on.
 * Fake data only, no database, no AI.
 *
 *   node scripts/testIndustryCheck.js
 */
'use strict';
process.env.DR_INDUSTRY_CHECK = process.env.DR_INDUSTRY_CHECK || '';
const rw = require('../modules/dynamicRag/runWorkflow');
const ga = require('../modules/dynamicRag/generateAnswer');
const { ANSWER_TEXT } = require('../modules/dynamicRag/chatConfig');

let pass = 0; let fail = 0;
async function check(name, fn) {
  try {
    const r = await fn();
    if (r === true) { pass += 1; console.log(`  ok   ${name}`); } else { fail += 1; console.log(`  FAIL ${name}\n       ${JSON.stringify(r).slice(0, 600)}`); }
  } catch (e) { fail += 1; console.log(`  FAIL ${name}\n       ${e.stack}`); }
}

const CLIENT = 'c1';
// rows by table: { key, title column, summary column }
function fakeStore(rowsByTable, { failOn } = {}) {
  const reads = [];
  return {
    reads,
    async readTagged(table, { clientId, keyCol, column, regex, limit }) {
      reads.push({ table, column });
      if (failOn && failOn === table) throw new Error('db down');
      const rx = new RegExp(regex, 'i');
      return (rowsByTable[table] || []).filter((r) => r.client_id === clientId && rx.test(String(r[column] || '').toLowerCase()))
        .slice(0, limit).map((r) => r[keyCol]);
    },
  };
}
const understood = (industries, question, extra = {}) => ({
  question_typed: question, industries, companies: [], places: ['India'],
  client: { company_name: 'Asian Paints', industry: 'Paints & Coatings' }, ...extra,
});
const PAINT_DATA = {
  market_dynamics_signals: [
    { client_id: CLIENT, article_id: 'm1', signal_title: 'JSW Dulux appoints Rahul Mahajan CBO', summary: 'He earlier led sales at an FMCG company.' },
    { client_id: CLIENT, article_id: 'm2', signal_title: 'Berger Paints raises prices', summary: 'Decorative paint prices up 3%.' },
  ],
  competitor_changes: [
    { client_id: CLIENT, id: 'c1', signal_title: 'JSW Dulux appoints CBO and CFO', summary: 'The CFO came from an FMCG major.' },
  ],
  policy_signals: [{ client_id: CLIENT, article_id: 'p1', signal_title: 'India drafts eco-label rules for coatings', summary: 'Tighter VOC limits.' }],
  trend_signals: [], sustainability_signals: [],
  other_client: [],
};
const ctxFor = (u, store) => { rw.useStore(store); return { clientId: CLIENT, understood: u }; };

(async () => {
  console.log('\n1. The words of the industry asked');
  await check('industryWordsOf: "FMCG" -> fmcg; "paint industry" -> paint; a word not typed or the client name is not used', async () => {
    const u = understood(['FMCG'], 'What is the latest news on FMCG industry in India?');
    const a = rw.industryWordsOf('FMCG', u);
    const b = rw.industryWordsOf('paint industry', understood([], 'paint industry news'));
    const c = rw.industryWordsOf('consumer goods', understood([], 'goods news'));
    const d = rw.industryWordsOf('Asian Paints sector', understood([], 'Asian Paints sector news'));
    const e = rw.industryWordsOf('India cement market', understood([], 'India cement market news'));
    return (a.join() === 'fmcg' && b.join() === 'paint' && c.join() === 'goods' && d.length === 0 && e.join() === 'cement') || { a, b, c, d, e };
  });

  console.log('\n2. Is the industry the subject of any news?');
  await check('FMCG only inside 2 summaries (a person\'s past job) -> absent (Govind\'s case)', async () => {
    const r = await rw.industryAbsent(ctxFor(understood(['FMCG'], 'What is the latest news on FMCG industry in India?'), fakeStore(PAINT_DATA)));
    return (r && r.names.join() === 'FMCG' && r.words.join() === 'fmcg') || r;
  });
  await check('must not change: the industry in a news TITLE -> present (null)', async () => {
    const data = { ...PAINT_DATA, policy_signals: [{ client_id: CLIENT, article_id: 'p9', signal_title: 'FMCG makers face packaging rules', summary: 'x' }] };
    const r = await rw.industryAbsent(ctxFor(understood(['FMCG'], 'latest FMCG news'), fakeStore(data)));
    return r === null || r;
  });
  await check('must not change: the industry in the summary of 3 news -> present (null)', async () => {
    const data = { ...PAINT_DATA, trend_signals: [{ client_id: CLIENT, article_id: 't9', signal_title: 'Packaging shift', summary: 'FMCG brands move to refills.' }] };
    const r = await rw.industryAbsent(ctxFor(understood(['FMCG'], 'latest FMCG news'), fakeStore(data)));
    return r === null || r;
  });
  await check('must not change: "paint industry" (plural titles: "Paints") and "coatings sector" -> present', async () => {
    const a = await rw.industryAbsent(ctxFor(understood(['paint industry'], 'future of paint industry in India'), fakeStore(PAINT_DATA)));
    const b = await rw.industryAbsent(ctxFor(understood(['coatings sector'], 'coatings sector news'), fakeStore(PAINT_DATA)));
    return (a === null && b === null) || { a, b };
  });
  await check('must not change: the client\'s own industry, no industry asked, or an industry word not typed -> no check (null)', async () => {
    const a = await rw.industryAbsent(ctxFor(understood(['Paints & Coatings'], 'who are the top brands?'), fakeStore(PAINT_DATA)));
    const b = await rw.industryAbsent(ctxFor(understood([], 'what are competitors doing on price increases?'), fakeStore(PAINT_DATA)));
    const c = await rw.industryAbsent(ctxFor(understood(['FMCG'], 'latest consumer goods news'), fakeStore(PAINT_DATA)));
    return (a === null && b === null && c === null) || { a, b, c };
  });
  await check('must not change: a read that fails -> no check (null)', async () => {
    const r = await rw.industryAbsent(ctxFor(understood(['FMCG'], 'latest FMCG news'), fakeStore(PAINT_DATA, { failOn: 'policy_signals' })));
    return r === null || r;
  });
  await check('two industries named: one is in the news -> nothing changes', async () => {
    const r = await rw.industryAbsent(ctxFor(understood(['FMCG', 'coatings'], 'FMCG and coatings news'), fakeStore(PAINT_DATA)));
    return r === null || r;
  });
  await check('the client\'s own industry typed in the question is never checked (even with no news naming it)', async () => {
    const r = await rw.industryAbsent(ctxFor(understood(['Paints & Coatings'], 'latest paints & coatings news'), fakeStore({})));
    return r === null || r;
  });
  await check('a plural typed ("tyres") still finds a singular title ("tyre")', async () => {
    const data = { policy_signals: [{ client_id: CLIENT, article_id: 'p1', signal_title: 'New rules for tyre labels', summary: 'x' }] };
    const u = understood(['tyres'], 'latest tyres news');
    const r = await rw.industryAbsent(ctxFor(u, fakeStore(data)));
    return (rw.industryWordsOf('tyres', u).join() === 'tyres' && r === null) || r;
  });
  await check('an industry of two words needs BOTH in the news ("consumer" in a title is not enough for "consumer electronics")', async () => {
    const data = { policy_signals: [{ client_id: CLIENT, article_id: 'p1', signal_title: 'Consumer demand for paint rises', summary: 'x' }] };
    const r = await rw.industryAbsent(ctxFor(understood(['consumer electronics'], 'consumer electronics industry news'), fakeStore(data)));
    return (r && r.words.join() === 'consumer,electronics') || r;
  });
  await check('only this client\'s rows count (another client\'s FMCG title does not)', async () => {
    const data = { ...PAINT_DATA, policy_signals: [{ client_id: 'other', article_id: 'p8', signal_title: 'FMCG makers grow', summary: 'x' }] };
    const r = await rw.industryAbsent(ctxFor(understood(['FMCG'], 'latest FMCG news'), fakeStore(data)));
    return (r && r.names.join() === 'FMCG') || r;
  });
  await check('the check reads the database once per question (all its searches share it)', async () => {
    const st = fakeStore(PAINT_DATA);
    const u = understood(['FMCG'], 'latest FMCG news');
    await rw.industryAbsent(ctxFor(u, st));
    const n = st.reads.length;
    await rw.industryAbsent(ctxFor(u, st));
    return (n > 0 && st.reads.length === n) || { n, after: st.reads.length };
  });

  console.log('\n2b. Products and special words (21 Dec: "not just industry")');
  await check('a product the data never names, inside the client\'s own industry ("graphene paint") -> absent, not an industry', async () => {
    const u = understood([], 'Is there any news on graphene paint?', { products: ['graphene paint'] });
    const r = await rw.industryAbsent(ctxFor(u, fakeStore(PAINT_DATA)));
    return (r && r.names.join() === 'graphene paint' && r.industry === false) || r;
  });
  await check('must not change: a product in ONE summary is in the news (null)', async () => {
    const data = { ...PAINT_DATA, trend_signals: [{ client_id: CLIENT, article_id: 't1', signal_title: 'Wall care demand', summary: 'Wall putty sales rose in Q3.' }] };
    const r = await rw.industryAbsent(ctxFor(understood([], 'latest news on wall putty', { products: ['wall putty'] }), fakeStore(data)));
    return r === null || r;
  });
  await check('a special word (not English, not a company / place) in no title or summary -> absent, written as typed', async () => {
    const r = await rw.industryAbsent(ctxFor(understood([], 'Any news on Zorvalex coatings?'), fakeStore(PAINT_DATA)));
    return (r && r.names.join() === 'Zorvalex' && r.words.join() === 'zorvalex' && r.industry === false) || r;
  });
  await check('must not change: a special word in a title, in one summary, or typed with one letter wrong ("Ingevty") is found (null)', async () => {
    const data = { ...PAINT_DATA, policy_signals: [{ client_id: CLIENT, article_id: 'p1', signal_title: 'Ingevity opens a new plant', summary: 'Zorvalex also grew.' }] };
    const a = await rw.industryAbsent(ctxFor(understood([], 'news on Ingevity'), fakeStore(data)));
    const b = await rw.industryAbsent(ctxFor(understood([], 'news on Zorvalex'), fakeStore(data)));
    const c = await rw.industryAbsent(ctxFor(understood([], 'news on Ingevty'), fakeStore(data)));
    return (a === null && b === null && c === null) || { a, b, c };
  });
  await check('must not change: a word that may be a typo of a name ("Shalimer": one letter from an English word) is not checked (null)', async () => {
    const r = await rw.industryAbsent(ctxFor(understood([], 'news on Shalimer'), fakeStore(PAINT_DATA)));
    return r === null || r;
  });
  await check('24 Dec (Sneha, dashboard): a typo of an English word with a letter too many or two letters swapped ("opportuinities", "oppotrunities") is never checked as a special word', async () => {
    const a = await rw.industryAbsent(ctxFor(understood([], 'latest trend and opportuinities in painting industry'), fakeStore(PAINT_DATA)));
    const b = await rw.industryAbsent(ctxFor(understood([], 'what are the latest oppotrunities'), fakeStore(PAINT_DATA)));
    return (a === null && b === null) || { a, b };
  });
  await check('must not change (24 Dec): real special words ("Zorvalex", "FMCG") are still checked; "Ingevty" still counts as found', async () => {
    const a = await rw.industryAbsent(ctxFor(understood([], 'news on Zorvalex'), fakeStore(PAINT_DATA)));
    const t = ['zorvalex', 'ingevty', 'fmcg', 'rhamsydl', 'faivleytech', 'kanufresh'].filter((w) => rw.typoOfEnglishWord(w));
    return (a && a.names.join() === 'Zorvalex' && t.length === 0) || { a, t };
  });
  await check('must not change: a company the question names is not checked as a special word (the company rule already handles it)', async () => {
    const r = await rw.industryAbsent(ctxFor(understood([], 'latest on Zorvalex Paints', { companies: [{ name: 'Zorvalex Paints' }] }), fakeStore(PAINT_DATA)));
    return r === null || r;
  });
  await check('must not change: the price, ESG and paint-future questions check nothing new (null)', async () => {
    const a = await rw.industryAbsent(ctxFor(understood([], 'what are competitors doing on price increases?'), fakeStore(PAINT_DATA)));
    const b = await rw.industryAbsent(ctxFor(understood([], 'latest ESG alerts'), fakeStore(PAINT_DATA)));
    const c = await rw.industryAbsent(ctxFor(understood(['paint industry'], 'What can I expect in future of Paint industry in the Indian market?', { products: ['paint'] }), fakeStore(PAINT_DATA)));
    return (a === null && b === null && c === null) || { a, b, c };
  });
  await check('21 Dec baseline: names written with a dot or hyphen ("Infra.Market", "Anti-dumping", "Low-VOC", "bio-based") are never checked as special words (they were wrongly "not found")', async () => {
    const data = { market_dynamics_signals: [{ client_id: CLIENT, article_id: 'm1', signal_title: 'Shalimar Paints completes Infra.Market share swap', summary: 'x' }],
      policy_signals: [{ client_id: CLIENT, article_id: 'p1', signal_title: 'India recommends extended duties on phthalic anhydride imports', summary: 'Anti-dumping duties on resin inputs.' }] };
    const a = await rw.industryAbsent(ctxFor(understood([], 'Tell me about the Shalimar Infra.Market share swap'), fakeStore(data)));
    const b = await rw.industryAbsent(ctxFor(understood([], 'Anti-dumping duties affecting paint raw materials'), fakeStore(data)));
    const c = await rw.industryAbsent(ctxFor(understood([], 'Low-VOC and bio-based raw material trends'), fakeStore(data)));
    return (a === null && b === null && c === null) || { a, b, c };
  });
  await check('typedForm: the word as the user wrote it', async () => {
    return (rw.typedForm('fmcg', 'latest on FMCG industry') === 'FMCG' && rw.typedForm('ionkraft', 'IonKraft funding') === 'IonKraft' && rw.typedForm('abc', 'xyz') === 'abc') || 'wrong';
  });

  console.log('\n2c. The news FOUND must name a foreign industry (21 Dec, cosmetics / cement)');
  const UQ = (ind, q) => understood(ind, q);
  const found = [
    { module: 'sustainability', title: 'Gangnam Jevisco launches peelable water-based paint', text: 'Korean coating maker' },
    { module: 'custom', title: 'Asian Paints Annual Report FY25-26 · White Cement plant in · page 15', text: 'our white cement plant' },
    { module: 'opportunities', title: 'Kalpataru Projects won Rs 2,534 crore orders', text: 'buildings and factories' },
  ];
  await check('"cosmetics" (none of the news found names it) -> nothing kept, the industry message', async () => {
    const r = rw.itemsNamingIndustry({ items: found.slice(), note: 'n' }, UQ(['cosmetics'], 'Latest cosmetics launches in Korea'));
    return (r.items.length === 0 && r.industry_absent.join() === 'cosmetics' && r.industry_absent_kind === 'industry') || r;
  });
  await check('"cement industry" -> only the news that names cement stays (the white cement plant)', async () => {
    const r = rw.itemsNamingIndustry({ items: found.slice() }, UQ(['cement industry'], 'Latest news on the cement industry in India'));
    return (r.items.length === 1 && /White Cement/.test(r.items[0].title) && !r.industry_absent && /left out/.test(r.note)) || r;
  });
  await check('24 Dec: "port projects" is checked by "port" only -> port news that never write "projects" (APSEZ, Hambantota) stay', async () => {
    const ports = [
      { module: 'opportunities', title: 'APSEZ added over 60 MMT capacity through acquisitions and expansion', text: 'Adani Ports and Special Economic Zone said Colombo West International Terminal doubled.' },
      { module: 'opportunities', title: 'HIPG prepares container yard expansion toward two million TEUs', text: 'Hambantota International Port Group is preparing to expand yard space.' },
      { module: 'opportunities', title: 'Capacit\'e Infraprojects wins Rs 981 crore CPWD order', text: 'residential quarters' },
    ];
    const r = rw.itemsNamingIndustry({ items: ports }, UQ(['port projects'], 'Which port projects could be opportunities for us?'));
    return (rw.industryWordsOf('port projects', UQ(['port projects'], 'Which port projects could be opportunities for us?')).join() === 'port' && r.items.length === 2 && !r.items.some((x) => /CPWD/.test(x.title))) || { words: rw.industryWordsOf('port projects', UQ(['port projects'], 'Which port projects could be opportunities for us?')), items: r.items.map((x) => x.title) };
  });
  await check('25 Dec: "private equity" (2 words) must be named together -> "Rocland Private Limited" + "equity shares" and "debt and equity" are left out, "IMM Private Equity" stays', async () => {
    const deals = [
      { module: 'competitor', title: 'Berger Paints India acquires Rocland and Roeland for industrial flooring', text: 'Berger signed a share purchase agreement to acquire all equity shares of Rocland Private Limited.' },
      { module: 'market', title: 'Lankem completes Lanka Paints acquisition', text: 'Lankem bought Lanka Paints (Private) Limited, funded with debt and equity in an 80:20 ratio.' },
      { module: 'market', title: 'IMM PE agrees to buy Kolon units', text: 'IMM Private Equity agreed to buy two units of Kolon Industries.' },
    ];
    const r = rw.itemsNamingIndustry({ items: deals }, UQ(['private equity'], 'any private equity deals recently?'));
    return (r.items.length === 1 && /IMM PE/.test(r.items[0].title)) || r.items.map((x) => x.title);
  });
  await check('must not change (25 Dec): one-word industries as before ("cement industry" -> cement, "port projects" -> port); "oil and gas" named as written stays', async () => {
    const a = rw.itemsNamingIndustry({ items: found.slice() }, UQ(['cement industry'], 'Latest news on the cement industry in India'));
    const og = [{ module: 'market', title: 'Oil and gas majors expand LNG', text: 'x' }, { module: 'market', title: 'Gas prices fall', text: 'Oil demand rose.' }];
    const b = rw.itemsNamingIndustry({ items: og }, UQ(['oil and gas'], 'latest oil and gas news'));
    return (a.items.length === 1 && /White Cement/.test(a.items[0].title) && b.items.length === 1 && /majors/.test(b.items[0].title)) || { a: a.items.map((x) => x.title), b: b.items.map((x) => x.title) };
  });
  await check('23 Dec: a client DOCUMENT piece naming FMCG only in its text (a director\'s past job, an award) is left out; one whose heading names it stays', async () => {
    const bio = { module: 'custom', title: 'JSW Dulux Annual Report FY26 · & Change in Promoters · page 15', text: 'He led P&G India, one of the fastest growing FMCG businesses and one of India\'s fastest growing FMCG businesses.' };
    const award = { module: 'custom', title: 'Asian Paints Annual Report FY25-26 · Brief resume along with experience · page 106', text: 'Best Performing CFO Award in the FMCG and Retail sector.' };
    const headed = { module: 'custom', title: 'Indigo paints Annual Report FY25-26 · FMCG demand outlook · page 12', text: 'Demand in fast moving goods.' };
    const news = { module: 'market', title: 'Retail chain expands', text: 'An FMCG distributor opened 40 stores.' };
    const r = rw.itemsNamingIndustry({ items: [bio, award, headed, news] }, UQ(['aerospace', 'FMCG'], 'What are updates about Aerospace and FMCG industry in India'));
    return (r.items.length === 2 && r.items.includes(headed) && r.items.includes(news)) || r.items.map((x) => x.title);
  });
  await check('23 Dec: only such document pieces found -> nothing kept, the industry message', async () => {
    const bio = { module: 'custom', title: 'Berger Paints Annual Report FY 25-26 · About the Board · page 25', text: 'He worked in marketing across the Paints and FMCG sectors.' };
    const r = rw.itemsNamingIndustry({ items: [bio] }, UQ(['aerospace', 'FMCG'], 'What are updates about Aerospace and FMCG industry in India'));
    return (r.items.length === 0 && r.industry_absent && r.industry_absent.length === 2) || r;
  });
  await check('must not change: the client\'s own industry or a part of it ("paint industry", "decorative paints", "industrial coatings") -> nothing filtered', async () => {
    const a = rw.itemsNamingIndustry({ items: found.slice() }, UQ(['paint industry'], 'future of Paint industry'));
    const b = rw.itemsNamingIndustry({ items: found.slice() }, UQ(['decorative paints'], 'How is Berger doing in decorative paints?'));
    const c = rw.itemsNamingIndustry({ items: found.slice() }, UQ(['industrial coatings'], 'Future of industrial coatings in India'));
    return (a.items.length === 3 && b.items.length === 3 && c.items.length === 3) || { a, b, c };
  });
  await check('must not change: no industry asked, or every news found names it -> the same result object', async () => {
    const out = { items: found.slice() };
    const a = rw.itemsNamingIndustry(out, UQ([], 'latest news'));
    const out2 = { items: [{ module: 'market', title: 'Cement maker expands', text: '' }] };
    const b = rw.itemsNamingIndustry(out2, UQ(['cement industry'], 'cement industry news'));
    return (a === out && b === out2) || { a, b };
  });
  await check('through the search: cosmetics IS in a title of the data, but not in the news found -> nothing kept, the message', async () => {
    rw.useIndustryCheck(true);
    const data = { policy_signals: [{ client_id: CLIENT, article_id: 'p1', signal_title: 'EU limits mica in cosmetics', summary: 'x' }] };
    const r = await rw.withIndustryCheck({ items: [found[0]] }, ctxFor(UQ(['cosmetics'], 'Latest cosmetics launches in Korea'), fakeStore(data)));
    rw.useIndustryCheck(null);
    return (r.items.length === 0 && r.industry_absent.join() === 'cosmetics') || r;
  });
  await check('a word with an ending in the news still counts ("cosmetics" ~ "cosmetic-grade")', async () => {
    const r = rw.itemsNamingIndustry({ items: [{ module: 'policy', title: 'Mica pigments', text: 'excluding cosmetic-grade material' }, found[0]] }, UQ(['cosmetics'], 'cosmetics news'));
    return (r.items.length === 1 && /Mica/.test(r.items[0].title)) || r;
  });

  console.log('\n3. The search result');
  const items = [
    { module: 'market', title: 'Shalimar Paints names CEO and CFO' },
    { module: 'custom', title: 'Asian Paints Annual Report FY25-26 · Brief resume along with experience · page 106' },
    { module: 'custom', title: 'Market study · FMCG distribution in India · page 4' },
  ];
  await check('switch off (default): the search result is exactly as before', async () => {
    rw.useIndustryCheck(null);
    const out = { items: items.slice(), note: 'n' };
    const r = await rw.withIndustryCheck(out, ctxFor(understood(['FMCG'], 'latest FMCG news'), fakeStore(PAINT_DATA)));
    return (r === out) || r;
  });
  await check('switch on + industry absent: news found only by meaning is left out; a document titled with the industry stays; noted', async () => {
    rw.useIndustryCheck(true);
    const r = await rw.withIndustryCheck({ items: items.slice(), note: 'n' }, ctxFor(understood(['FMCG'], 'latest FMCG news'), fakeStore(PAINT_DATA)));
    rw.useIndustryCheck(null);
    return (r.items.length === 1 && /FMCG distribution/.test(r.items[0].title) && r.industry_absent.join() === 'FMCG' && /subject of no news/.test(r.note) && /^n; /.test(r.note)) || r;
  });
  await check('must not change: switch on + industry present: the search result is exactly as before', async () => {
    rw.useIndustryCheck(true);
    const out = { items: items.slice() };
    const r = await rw.withIndustryCheck(out, ctxFor(understood(['paint industry'], 'future of paint industry'), fakeStore(PAINT_DATA)));
    rw.useIndustryCheck(null);
    return (r === out) || r;
  });

  console.log('\n4. The answer');
  const workflow = { tasks: [{ task_id: 'T1', capability: 'retrieve_data', inputs: {} }, { task_id: 'T2', capability: 'validate_evidence', inputs: {}, depends_on: ['T1'] }] };
  const runOf = (out) => ({ status: 'done', results: { T1: { status: 'done', capability: 'retrieve_data', output: out }, T2: { status: 'done', capability: 'validate_evidence', output: { sufficiency: 'insufficient', supported: [], weak: [], conflicts: [] } } }, sources: {}, ai: { budget: 1, used: 0 } });
  ga.useSaver(async () => ({ id: 'saved' }));
  await check('nothing found because the industry is in no news: a plain, professional message naming it and the client industry', async () => {
    const u = understood(['FMCG'], 'What is the latest news on FMCG industry in India?');
    const a = await ga.generateAnswer(runOf({ items: [], industry_absent: ['FMCG'], note: 'x' }), workflow, u, { request_id: 'r1', client_id: CLIENT, original_query: u.question_typed }, { aiCalls: 0, detailed: false });
    const want = ANSWER_TEXT.nothing_on_industry.replace('{own}', 'Paints & Coatings').replace('{industry}', 'FMCG');
    return (a.status === 'nothing_found' && a.summary === want) || { status: a.status, summary: a.summary };
  });
  await check('a product missing inside the client\'s own industry: the plain message (no "Your news covers ...")', async () => {
    const u = understood([], 'Is there any news on graphene paint?', { products: ['graphene paint'] });
    const a = await ga.generateAnswer(runOf({ items: [], industry_absent: ['graphene paint'], industry_absent_kind: 'topic', note: 'x' }), workflow, u, { request_id: 'r3', client_id: CLIENT, original_query: u.question_typed }, { aiCalls: 0, detailed: false });
    return (a.status === 'nothing_found' && a.summary === ANSWER_TEXT.nothing_on_industry_plain.replace('{industry}', 'graphene paint')) || { status: a.status, summary: a.summary };
  });
  await check('must not change: nothing found for another reason -> the old message', async () => {
    const u = understood([], 'latest news on zzz');
    const a = await ga.generateAnswer(runOf({ items: [], note: 'x' }), workflow, u, { request_id: 'r2', client_id: CLIENT, original_query: u.question_typed }, { aiCalls: 0, detailed: false });
    return (a.status === 'nothing_found' && a.summary !== ANSWER_TEXT.nothing_on_industry_plain && !/about .* in your data/.test(a.summary)) || { status: a.status, summary: a.summary };
  });
  ga.useSaver(null);
  rw.useStore(null);

  console.log('\n5. 28 Dec (Govind slides 18 / 19): comparing outside industries');
  const CL = (q) => understood(['clothing industry', 'aerospace'], q || 'Give me updates on clothing industry and compare with aerospace?');
  const valence = { module: 'market', source_id: 'v1', title: 'Valence appoints Daniel Strangio CEO', text: 'Strangio most recently served as CEO of Avantus Aerospace, whose sale was Exit of the Year.' };
  const ppg = { module: 'market', source_id: 'v2', title: 'PPG expands aerospace coatings plant', text: 'PPG will add sealant capacity for aircraft makers.' };
  const doc = { module: 'custom', source_id: 'd1', title: 'Annual Report · Aerospace coatings outlook · page 9', text: 'aerospace demand' };
  const mahajan = { module: 'competitor', source_id: 'j1', title: 'JSW Dulux names Rahul Mahajan CBO', text: 'He brings 22 years across FMCG, telecommunications and paints industries.' };
  const fmcg = (q) => understood(['FMCG', 'Software'], q || 'Compare FMCG and Software industry?');
  let aiSeen = [];
  const fakeAi = (answer) => async (messages) => { aiSeen.push(messages[0].content); return typeof answer === 'function' ? answer(messages[0].content) : answer; };
  const aboutPrompt = (id) => (id === 'dynamic_rag_industry_about_v1' ? 'Asked: {{industries}}\n{{items}}\nReply {"about": []}' : null);
  const aiCtx = (u, budget = 10) => ({ clientId: CLIENT, understood: u, ai: { budget, used: 0 } });

  await check('foreignOfStep: a side whose query names only "clothing" -> clothing only; naming both or no query -> both; one industry -> as before', async () => {
    const u = CL();
    const a = rw.foreignOfStep(u, { query: 'clothing industry updates', label: 'Clothing industry' }).map((x) => x.name);
    const b = rw.foreignOfStep(u, { query: 'clothing and aerospace news' }).map((x) => x.name);
    const c = rw.foreignOfStep(u, null).map((x) => x.name);
    const d = rw.foreignOfStep(understood(['aerospace'], 'aerospace news'), { query: 'clothing' }).map((x) => x.name);
    return (a.join() === 'clothing industry' && b.length === 2 && c.length === 2 && d.join() === 'aerospace') || { a, b, c, d };
  });
  await check('itemsNamingIndustry with only the side\'s industry: the clothing side keeps no aerospace news -> the industry message for clothing', async () => {
    const u = CL();
    const only = rw.foreignOfStep(u, { query: 'clothing industry updates' });
    const r = rw.itemsNamingIndustry({ items: [valence, ppg] }, u, only);
    return (r.items.length === 0 && r.industry_absent.join() === 'clothing industry' && r.industry_filtered === true) || r;
  });
  await check('must not change: itemsNamingIndustry with 2 arguments keeps news naming ANY of the industries', async () => {
    const r = rw.itemsNamingIndustry({ items: [valence, ppg, mahajan] }, CL());
    return (r.items.length === 2 && r.items.includes(valence) && r.items.includes(ppg)) || r.items.map((x) => x.title);
  });
  await check('newsAboutIndustry: the AI says the CEO news only names aerospace in passing -> left out, the real aerospace news stays', async () => {
    rw.usePrompts(aboutPrompt); aiSeen = [];
    rw.useAi(fakeAi('{"about": [2]}'));
    const u = CL();
    const mine = rw.foreignOfStep(u, { query: 'aerospace industry updates' });
    const ctx = aiCtx(u);
    const r = await rw.newsAboutIndustry({ items: [valence, ppg, doc] }, ctx, mine);
    rw.useAi(null); rw.usePrompts(null);
    return (r.items.length === 2 && r.items.includes(ppg) && r.items.includes(doc) && !r.items.includes(valence) && r.industry_filtered
      && aiSeen.length === 1 && /Asked: aerospace/.test(aiSeen[0]) && /\[1\] Valence/.test(aiSeen[0]) && !/Annual Report/.test(aiSeen[0]) && ctx.ai.used === 1) || { items: r.items.map((x) => x.title), aiSeen, used: ctx.ai.used };
  });
  await check('newsAboutIndustry: every news only names FMCG in passing -> nothing kept, the industry message (slide 19)', async () => {
    rw.usePrompts(aboutPrompt); rw.useAi(fakeAi('{"about": []}'));
    const u = fmcg();
    const mine = rw.foreignOfStep(u, { query: 'FMCG industry news' });
    const r = await rw.newsAboutIndustry({ items: [mahajan], note: 'n' }, aiCtx(u), mine);
    rw.useAi(null); rw.usePrompts(null);
    return (r.items.length === 0 && r.industry_absent.join() === 'FMCG' && r.industry_absent_kind === 'industry' && /in passing/.test(r.note)) || r;
  });
  await check('newsAboutIndustry: the AI keeps every news -> the same result object (nothing changes)', async () => {
    rw.usePrompts(aboutPrompt); rw.useAi(fakeAi('{"about": [1, 2]}'));
    const u = CL(); const out = { items: [valence, ppg] };
    const r = await rw.newsAboutIndustry(out, aiCtx(u), rw.foreignOfStep(u, null));
    rw.useAi(null); rw.usePrompts(null);
    return r === out || r;
  });
  await check('newsAboutIndustry: numbers out of range or written as "[2]" / "item 2" are read safely', async () => {
    rw.usePrompts(aboutPrompt); rw.useAi(fakeAi('{"about": ["[2]", 9, "item 0"]}'));
    const u = CL();
    const r = await rw.newsAboutIndustry({ items: [valence, ppg] }, aiCtx(u), rw.foreignOfStep(u, null));
    rw.useAi(null); rw.usePrompts(null);
    return (r.items.length === 1 && r.items[0] === ppg) || r.items.map((x) => x.title);
  });
  await check('newsAboutIndustry: prompt missing / AI fails / no AI call left / no AI at all -> nothing changes (a note only)', async () => {
    const u = CL(); const mine = rw.foreignOfStep(u, null);
    rw.usePrompts(() => null); rw.useAi(fakeAi('{"about": []}'));
    const a = await rw.newsAboutIndustry({ items: [valence] }, aiCtx(u), mine);
    rw.usePrompts(aboutPrompt); rw.useAi(async () => { throw new Error('AI down'); });
    const b = await rw.newsAboutIndustry({ items: [valence] }, aiCtx(u), mine);
    rw.useAi(fakeAi('{"about": []}'));
    const c = await rw.newsAboutIndustry({ items: [valence] }, aiCtx(u, 0), mine);
    const d = await rw.newsAboutIndustry({ items: [valence] }, { clientId: CLIENT, understood: u }, mine);
    rw.useAi(null); rw.usePrompts(null);
    return ([a, b, c].every((r) => r.items.length === 1 && /not done/.test(r.note)) && d.items.length === 1 && !d.note) || { a, b, c, d };
  });
  await check('newsAboutIndustry: only the first ' + 12 + ' news are asked; the rest stay as they are', async () => {
    const many = Array.from({ length: 14 }, (_, k) => ({ module: 'market', source_id: `n${k}`, title: `Aerospace news ${k}`, text: 'aerospace' }));
    rw.usePrompts(aboutPrompt); aiSeen = []; rw.useAi(fakeAi('{"about": [1]}'));
    const u = understood(['aerospace'], 'aerospace news');
    const r = await rw.newsAboutIndustry({ items: many }, aiCtx(u), rw.foreignOfStep(u, null));
    rw.useAi(null); rw.usePrompts(null);
    return (r.items.length === 3 && r.items[0] === many[0] && r.items.includes(many[12]) && r.items.includes(many[13]) && !/\[13\]/.test(aiSeen[0])) || r.items.map((x) => x.title);
  });
  await check('must not change: no outside industry (the client\'s own "paint industry") -> no AI call, same object', async () => {
    rw.usePrompts(aboutPrompt); aiSeen = []; rw.useAi(fakeAi('{"about": []}'));
    const u = understood(['paint industry'], 'future of paint industry');
    const out = { items: [valence, ppg] };
    const r = await rw.newsAboutIndustry(out, aiCtx(u), rw.foreignOfStep(u, null));
    rw.useAi(null); rw.usePrompts(null);
    return (r === out && aiSeen.length === 0) || r;
  });
  await check('withIndustryCheck end to end: clothing side -> industry message; aerospace side -> AI keeps the real aerospace news only', async () => {
    const data = { ...PAINT_DATA, market_dynamics_signals: [...PAINT_DATA.market_dynamics_signals,
      { client_id: CLIENT, article_id: 'm7', signal_title: 'PPG expands aerospace coatings plant', summary: 'x' }] };
    rw.useIndustryCheck(true); rw.usePrompts(aboutPrompt); aiSeen = [];
    rw.useAi(fakeAi((t) => (/^Asked: clothing/.test(t) ? '{"about": []}' : /Valence/.test(t.split('\n')[1] || '') ? '{"about": [2]}' : '{"about": [1]}')));
    const u = CL();
    rw.useStore(fakeStore(data));
    const ctx = aiCtx(u);
    const sideA = await rw.withIndustryCheck({ items: [valence, ppg] }, ctx, { query: 'clothing industry updates', label: 'Clothing industry' });
    const sideB = await rw.withIndustryCheck({ items: [valence, ppg] }, ctx, { query: 'aerospace industry updates', label: 'Aerospace' });
    rw.useAi(null); rw.usePrompts(null); rw.useIndustryCheck(null);
    return (sideA.items.length === 0 && sideA.industry_absent.join() === 'clothing industry' && sideB.items.length === 1 && sideB.items[0] === ppg && aiSeen.length === 2 && /^Asked: clothing industry\n/.test(aiSeen[0]) && /^Asked: aerospace\n/.test(aiSeen[1]) && /the AI check found none of the 2 about it/.test(sideA.note))
      || { a: sideA.items.map((x) => x.title), b: sideB.items.map((x) => x.title), aiSeen: aiSeen.length };
  });
  await check('compare: a side emptied by the industry check counts 0 news (not the "14 found" over the limit)', async () => {
    const removed = { reasons: { 'more than 25 (the best 25 kept)': 14 } };
    const ctx = { understood: { client: { company_name: 'Asian Paints' } }, results: {
      S1: { status: 'done', output: { items: [], industry_absent: ['clothing industry'], industry_filtered: true, removed } },
      S2: { status: 'done', output: { items: [], industry_absent: ['aerospace'], industry_filtered: true, removed } },
    }, ai: { budget: 5, used: 0 }, job: { ai_calls: 0, ai_problems: [], removed_examples: [], replies: [] } };
    const r = await rw.compare({ sides: [{ label: 'Clothing industry', ref: 'S1' }, { label: 'Aerospace', ref: 'S2' }] }, ctx);
    return (r.found.length === 2 && r.found.every((f) => f.count === 0) && r.empty_sides.length === 2 && ctx.ai.used === 0) || r;
  });
  await check('must not change: a side NOT touched by the industry check still counts the news over the limit', async () => {
    const removed = { reasons: { 'more than 25 (the best 25 kept)': 14 } };
    const ctx = { understood: { client: { company_name: 'Asian Paints' } }, results: {
      S1: { status: 'done', output: { items: [], removed } }, S2: { status: 'done', output: { items: [], removed } },
    }, ai: { budget: 5, used: 0 }, job: { ai_calls: 0, ai_problems: [], removed_examples: [], replies: [] } };
    const r = await rw.compare({ sides: [{ label: 'Berger', ref: 'S1' }, { label: 'Indigo', ref: 'S2' }] }, ctx);
    return (r.found.length === 2 && r.found.every((f) => f.count === 14)) || r;
  });
  await check('wiring: both news searches give the search inputs (its query / label) to the industry check', async () => {
    const src = require('fs').readFileSync(require.resolve('../modules/dynamicRag/runWorkflow'), 'utf8');
    const a = /withIndustryCheck\(await withSecSources\([\s\S]{0,200}?, ctx, inputs\), ctx\);/.test(src);
    const b = /structured_search: async \(inputs, ctx\) => withIndustryCheck\(await newestDayInstead\(structuredSearch, inputs, ctx\), ctx, inputs\)/.test(src);
    return (a && b) || { a, b };
  });

  console.log('\n6. 28 Dec (Sneha): a typed slip of the industry, and a note when the industry is outside the client\'s own');
  await check('typedWithSlip / industryWordsOf: "fisheris" typed -> "fisheries" is checked; exact words as before; short or unlike words never', async () => {
    const u = understood(['fisheries'], 'Give me updates on fisheris industry');
    const a = rw.industryWordsOf('fisheries', u);
    const b = rw.typedWithSlip('automobil', 'automobile') && rw.typedWithSlip('softwear', 'software');
    const c = !rw.typedWithSlip('plants', 'paints') && !rw.typedWithSlip('auto', 'autos') && !rw.typedWithSlip('mining', 'mining') && !rw.typedWithSlip('cement', 'comment') && !rw.typedWithSlip('fishing', 'fisheries') && !rw.typedWithSlip('lining', 'mining') && !rw.typedWithSlip('softball', 'software');
    const d = rw.industryWordsOf('consumer goods', understood([], 'goods news')).join() === 'goods';
    return (a.join() === 'fisheries' && b && c && d) || { a, b, c, d };
  });
  await check('"fisheris" with no fisheries news in the data -> the industry is absent (the plain message, not a ship coatings answer)', async () => {
    const data = { ...PAINT_DATA, policy_signals: [{ client_id: CLIENT, article_id: 'p5', signal_title: 'Jotun hull coatings', summary: 'antifouling demand in coastal and fisheries markets' }] };
    const r = await rw.industryAbsent(ctxFor(understood(['fisheries'], 'Give me updates on fisheris industry'), fakeStore(data)));
    return (r && r.names.join() === 'fisheries' && r.industry === true) || r;
  });
  await check('withIndustryCheck: news kept about an outside industry -> marked outside_industry; own industry or nothing kept -> not marked', async () => {
    const data = { ...PAINT_DATA, market_dynamics_signals: [...PAINT_DATA.market_dynamics_signals, { client_id: CLIENT, article_id: 'm8', signal_title: 'PPG expands aerospace coatings plant', summary: 'x' }] };
    rw.useIndustryCheck(true); rw.usePrompts(aboutPrompt); rw.useAi(fakeAi('{"about": [1]}'));
    rw.useStore(fakeStore(data));
    const u = understood(['aerospace'], 'aerospace industry updates');
    const a = await rw.withIndustryCheck({ items: [ppg] }, aiCtx(u), { query: 'aerospace industry updates' });
    rw.useAi(fakeAi('{"about": []}'));
    const u2 = understood(['aerospace'], 'aerospace industry news');
    const b = await rw.withIndustryCheck({ items: [valence] }, aiCtx(u2), { query: 'aerospace industry news' });
    const u3 = understood(['paint industry'], 'future of paint industry');
    const out3 = { items: [ppg] };
    const c = await rw.withIndustryCheck(out3, aiCtx(u3), { query: 'future of paint industry' });
    rw.useAi(null); rw.usePrompts(null); rw.useIndustryCheck(null);
    return ((a.outside_industry || []).join() === 'aerospace' && a.items.length === 1 && !b.outside_industry && b.items.length === 0 && c === out3 && !c.outside_industry)
      || { a: a.outside_industry, b: b.outside_industry, bItems: b.items.length, cSame: c === out3 };
  });
  const wf2 = { tasks: [{ task_id: 'T1', capability: 'retrieve_data', inputs: {} }, { task_id: 'T2', capability: 'retrieve_data', inputs: {} }, { task_id: 'T3', capability: 'extract_facts', inputs: {} }] };
  const run2 = (o1, o2) => ({ results: { T1: { status: 'done', output: o1 }, T2: { status: 'done', output: o2 }, T3: { status: 'done', output: { findings: [] } } } });
  await check('outsideIndustryNote: names the outside industries with news found and the client industry', async () => {
    const n = ga.outsideIndustryNote(run2({ items: [ppg], outside_industry: ['aerospace'] }, { items: [], industry_absent: ['clothing industry'] }), wf2, understood(['aerospace', 'clothing industry'], 'q'));
    return n === ANSWER_TEXT.outside_industry.replace('{own}', 'Paints & Coatings').replace('{industry}', 'Aerospace') || n;
  });
  await check('outsideIndustryNote: no outside industry, or its search kept nothing -> no note; no client industry -> the plain note', async () => {
    const a = ga.outsideIndustryNote(run2({ items: [ppg] }, { items: [] }), wf2, understood([], 'q'));
    const b = ga.outsideIndustryNote(run2({ items: [], outside_industry: ['aerospace'] }, { items: [] }), wf2, understood([], 'q'));
    const c = ga.outsideIndustryNote(run2({ items: [ppg], outside_industry: ['shipbuilding'] }, { items: [ppg], outside_industry: ['shipbuilding'] }), wf2, { client: {} });
    return (a === null && b === null && c === ANSWER_TEXT.outside_industry_plain.replace('{industry}', 'Shipbuilding')) || { a, b, c };
  });
  await check('wiring (28 Dec, Sneha: it stood under "Not found or not done"): the note is a line under the short answer, never in the shown notes; only when an answer is written', async () => {
    const src = require('fs').readFileSync(require.resolve('../modules/dynamicRag/generateAnswer'), 'utf8');
    // (30 Dec: the "nothing yet for today" line is taken out of the shown notes too; the outside note still never goes in)
    return (/const outside = nothing \? null : outsideIndustryNote\(run, workflow, understood\);[\s\S]{0,1500}const shownLimits = notInternal\.filter\(\(l\) => l !== movedLine && !saidUnderHeading\.has\(l\)\);/.test(src)
      && /renderAnswer\(withNote\(summary\), sections/.test(src) && /renderAnswer\(withNote\(screenSummary\), screenSections/.test(src)
      && /\? renderAnswer\(summary, \[\], confidence, shownLimits, \[\]\)/.test(src)) || 'not wired';
  });
  await check('renderAnswer with the note: the note is right under the short answer, and no "Not found or not done" heading', async () => {
    const ga = require('../modules/dynamicRag/generateAnswer');
    const t = ga.renderAnswer('Ship orders rose [1].\n\n_Shipbuilding is outside your Paints & Coatings industry._', [], { label: 'Good' }, [], []);
    return (/^Ship orders rose \[1\]\.\n\n_Shipbuilding is outside/.test(t) && !/Not found or not done/.test(t)) || t;
  });


  console.log('\n7. 28 Dec (Sneha, "Any updates on the shipbuilding industry?"): an industry no title names -> the AI reads the news found by meaning');
  const swan = { module: 'opportunities', source_id: 'o1', title: 'SDHI wins order for four cargo ships', text: 'Swan Defence will build four 9,000 DWT vessels for Wilson ASA.' };
  const cochin = { module: 'opportunities', source_id: 'o2', title: 'Cochin Shipyard signs LOI for six containerships', text: 'Six 1,700 TEU dual-fuel LNG ships for CMA CGM.' };
  const paintNews = { module: 'market', source_id: 'm9', title: 'Berger Paints raises prices', text: 'Decorative paint prices up 3%.' };
  const shipDoc = { module: 'custom', source_id: 'd2', title: 'Annual Report · Marine coatings · page 4', text: 'shipbuilding demand' };
  const shipDoc2 = { module: 'custom', source_id: 'd3', title: 'Annual Report · Shipbuilding outlook · page 7', text: 'x' };
  const SB = () => understood(['shipbuilding'], 'Any updates on the shipbuilding industry?');
  await check('absent industry + the AI says 2 of the news are about it -> those 2 kept (+ a document titled with it), marked outside_industry', async () => {
    rw.useIndustryCheck(true); rw.usePrompts(aboutPrompt); aiSeen = []; rw.useAi(fakeAi('{"about": [1, 2]}'));
    const ctx = { ...ctxFor(SB(), fakeStore(PAINT_DATA)), ai: { budget: 10, used: 0 } };
    const r = await rw.withIndustryCheck({ items: [swan, cochin, paintNews, shipDoc, shipDoc2] }, ctx, { query: 'shipbuilding industry updates' });
    rw.useAi(null); rw.usePrompts(null); rw.useIndustryCheck(null);
    return (r.items.length === 3 && r.items[0] === swan && r.items[1] === cochin && r.items[2] === shipDoc2 && (r.outside_industry || []).join() === 'shipbuilding'
      && !r.industry_absent && /read by the AI/.test(r.note) && aiSeen.length === 1 && !/Annual Report/.test(aiSeen[0])) || { items: r.items.map((x) => x.title), r };
  });
  await check('absent industry + the AI finds none about it -> exactly the "no news" result as before, the note says the AI read them', async () => {
    rw.useIndustryCheck(true); rw.usePrompts(aboutPrompt); rw.useAi(fakeAi('{"about": []}'));
    const u = understood(['FMCG'], 'What is the latest news on FMCG industry in India?');
    const ctx = { ...ctxFor(u, fakeStore(PAINT_DATA)), ai: { budget: 10, used: 0 } };
    const r = await rw.withIndustryCheck({ items: [paintNews] }, ctx, { query: 'FMCG industry news' });
    rw.useAi(null); rw.usePrompts(null); rw.useIndustryCheck(null);
    return (r.items.length === 0 && r.industry_absent.join() === 'FMCG' && r.industry_absent_kind === 'industry' && /the AI check found none of the 1 about it/.test(r.note) && !r.outside_industry) || r;
  });
  await check('must not change: absent industry and NO AI (prompt off / no AI) -> the same result as before, word for word', async () => {
    rw.useIndustryCheck(true);
    const u1 = SB();
    const before = await rw.withIndustryCheck({ items: [swan, cochin, shipDoc2] }, ctxFor(u1, fakeStore(PAINT_DATA)), { query: 'shipbuilding industry updates' });
    rw.usePrompts(() => null); rw.useAi(fakeAi('{"about": [1]}'));
    const u2 = SB();
    const off = await rw.withIndustryCheck({ items: [swan, cochin, shipDoc2] }, { ...ctxFor(u2, fakeStore(PAINT_DATA)), ai: { budget: 10, used: 0 } }, { query: 'shipbuilding industry updates' });
    rw.useAi(null); rw.usePrompts(null); rw.useIndustryCheck(null);
    const same = (r) => r.items.length === 1 && r.items[0] === shipDoc2 && r.industry_absent.join() === 'shipbuilding' && !r.outside_industry && !/AI check/.test(r.note);
    return (same(before) && same(off)) || { before, off };
  });
  await check('must not change: an absent WORD that is not an industry (a product / special word) -> no AI call, as before', async () => {
    rw.useIndustryCheck(true); rw.usePrompts(aboutPrompt); aiSeen = []; rw.useAi(fakeAi('{"about": [1]}'));
    const u = { question_typed: 'graphene paint launches', question_text: 'graphene paint launches', industries: [], products: ['graphene paint'], client: { company_name: 'Asian Paints', industry: 'Paints & Coatings' } };
    const ctx = { ...ctxFor(u, fakeStore(PAINT_DATA)), ai: { budget: 10, used: 0 } };
    const r = await rw.withIndustryCheck({ items: [paintNews] }, ctx, { query: 'graphene paint launches' });
    rw.useAi(null); rw.usePrompts(null); rw.useIndustryCheck(null);
    return (aiSeen.length === 0 && r.items.length === 0 && Array.isArray(r.industry_absent)) || { aiSeen: aiSeen.length, r };
  });
  await check('absent industry: only the first 12 news are read; the ones after are left out (never checked)', async () => {
    const many = Array.from({ length: 15 }, (_, k) => ({ module: 'opportunities', source_id: `s${k}`, title: `Ship order ${k}`, text: 'vessels' }));
    rw.useIndustryCheck(true); rw.usePrompts(aboutPrompt); aiSeen = []; rw.useAi(fakeAi('{"about": [1, 12]}'));
    const ctx = { ...ctxFor(SB(), fakeStore(PAINT_DATA)), ai: { budget: 10, used: 0 } };
    const r = await rw.withIndustryCheck({ items: many }, ctx, { query: 'shipbuilding industry updates' });
    rw.useAi(null); rw.usePrompts(null); rw.useIndustryCheck(null);
    return (r.items.length === 2 && r.items[0] === many[0] && r.items[1] === many[11] && !/\[13\]/.test(aiSeen[0])) || r.items.map((x) => x.title);
  });

  console.log('\n8. 28 Dec (Sneha, "What are updates on automobile industry in India?"): the industry is in the data, but none of the news found names it');
  const AUTO_DATA = { ...PAINT_DATA, market_dynamics_signals: [...PAINT_DATA.market_dynamics_signals,
    { client_id: CLIENT, article_id: 'm8', signal_title: 'Automobile OEM paint demand rises', summary: 'x' }] };
  const bus1 = { module: 'opportunities', source_id: 'b1', title: 'SWITCH Mobility receives order for 840 electric buses', text: 'PM E-DRIVE scheme buses for Delhi.' };
  const bus2 = { module: 'opportunities', source_id: 'b2', title: 'Olectra to supply 700 electric buses', text: 'Rs 800 crore order for BMTC.' };
  const AU = () => understood(['automobile industry'], 'What are updates on automobile industry in India?');
  await check('none of the news names it + the AI says 2 are about it -> those 2 kept, marked outside_industry', async () => {
    rw.useIndustryCheck(true); rw.usePrompts(aboutPrompt); aiSeen = []; rw.useAi(fakeAi('{"about": [1, 2]}'));
    const ctx = { ...ctxFor(AU(), fakeStore(AUTO_DATA)), ai: { budget: 10, used: 0 } };
    const fleetDoc = { module: 'custom', source_id: 'd9', title: 'Annual Report · Fleet section · page 3', text: 'buses' };
    const r = await rw.withIndustryCheck({ items: [bus1, fleetDoc, bus2, paintNews] }, ctx, { query: 'India automobile industry updates' });
    rw.useAi(null); rw.usePrompts(null); rw.useIndustryCheck(null);
    return (r.items.length === 2 && r.items[0] === bus1 && r.items[1] === bus2 && (r.outside_industry || []).join() === 'automobile industry'
      && !r.industry_absent && /read by the AI/.test(r.note) && aiSeen.length === 1 && !/Annual Report/.test(aiSeen[0])) || { items: r.items.map((x) => x.title), r };
  });
  await check('none names it + the AI finds none -> the "none of the news found names it" result as before, plus what the AI read', async () => {
    rw.useIndustryCheck(true); rw.usePrompts(aboutPrompt); rw.useAi(fakeAi('{"about": []}'));
    const ctx = { ...ctxFor(AU(), fakeStore(AUTO_DATA)), ai: { budget: 10, used: 0 } };
    const r = await rw.withIndustryCheck({ items: [bus1, paintNews] }, ctx, { query: 'India automobile industry updates' });
    rw.useAi(null); rw.usePrompts(null); rw.useIndustryCheck(null);
    return (r.items.length === 0 && r.industry_absent.join() === 'automobile industry' && /none of the 2 news found names it/.test(r.note) && /the AI check found none of the 2 about it/.test(r.note) && !r.outside_industry) || r;
  });
  await check('must not change: none names it and NO AI (prompt off / no AI) -> the same result as before', async () => {
    rw.useIndustryCheck(true);
    const before = await rw.withIndustryCheck({ items: [bus1, bus2] }, ctxFor(AU(), fakeStore(AUTO_DATA)), { query: 'India automobile industry updates' });
    rw.usePrompts(() => null); rw.useAi(fakeAi('{"about": [1]}'));
    const off = await rw.withIndustryCheck({ items: [bus1, bus2] }, { ...ctxFor(AU(), fakeStore(AUTO_DATA)), ai: { budget: 10, used: 0 } }, { query: 'India automobile industry updates' });
    rw.useAi(null); rw.usePrompts(null); rw.useIndustryCheck(null);
    const same = (r) => r.items.length === 0 && r.industry_absent.join() === 'automobile industry' && !r.outside_industry && !/AI check/.test(r.note);
    return (same(before) && same(off)) || { before, off };
  });
  await check('must not change: some news found name it -> only those go to the AI, as before (one not naming it stays out)', async () => {
    const named = { module: 'market', source_id: 'm8', title: 'Automobile OEM paint demand rises', text: 'x' };
    rw.useIndustryCheck(true); rw.usePrompts(aboutPrompt); aiSeen = []; rw.useAi(fakeAi('{"about": [1]}'));
    const ctx = { ...ctxFor(AU(), fakeStore(AUTO_DATA)), ai: { budget: 10, used: 0 } };
    const r = await rw.withIndustryCheck({ items: [bus1, named] }, ctx, { query: 'India automobile industry updates' });
    rw.useAi(null); rw.usePrompts(null); rw.useIndustryCheck(null);
    return (r.items.length === 1 && r.items[0] === named && aiSeen.length === 1 && !/SWITCH/.test(aiSeen[0])) || { items: r.items.map((x) => x.title), aiSeen };
  });
  await check('must not change: the client\'s own industry ("paint") -> no AI call, nothing left out', async () => {
    rw.useIndustryCheck(true); rw.usePrompts(aboutPrompt); aiSeen = []; rw.useAi(fakeAi('{"about": []}'));
    const u = understood(['paint industry'], 'What are the latest paint industry trends?');
    const ctx = { ...ctxFor(u, fakeStore(AUTO_DATA)), ai: { budget: 10, used: 0 } };
    const r = await rw.withIndustryCheck({ items: [bus1, paintNews] }, ctx, { query: 'paint industry trends' });
    rw.useAi(null); rw.usePrompts(null); rw.useIndustryCheck(null);
    return (aiSeen.length === 0 && r.items.length === 2) || { aiSeen: aiSeen.length, items: r.items.map((x) => x.title) };
  });

  rw.useStore(null);

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
