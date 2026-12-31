/**
 * scripts/testNamesAndShortAnswers.js
 *
 * 31 Dec, Round 1 of Sneha's user questions (Asian Paints, dashboard). Four things
 * went wrong; each is fixed by a general rule, tested here for several industries:
 *   1. "competitors other than Berger Paints India" was answered ONLY about Berger
 *   2. "What is JSW Dulux doing?", "why?", "what about Nerolac" took JSW's story over to Nerolac
 *   3. "make it shorter" was still 78% as long, "give me in 3 points" repeated the whole answer
 *   4. "asian pants" was not read as Asian Paints
 * Fake data and a fake AI only: no database, no cost.
 *
 *   node scripts/testNamesAndShortAnswers.js
 */
'use strict';
process.env.SUPABASE_URL = process.env.SUPABASE_URL || 'http://localhost:1';
process.env.SUPABASE_KEY = process.env.SUPABASE_KEY || 'test';
const dbKey = require.resolve('@supabase/supabase-js');
// a fake database for Step 2: the client, its competitors, and the news that hold a word
const DB = { client: null, competitors: [], news: [] };
const fakeFrom = (table) => {
  const o = { word: null };
  const answer = () => {
    if (table === 'clients') return { data: DB.client, error: null };
    if (table === 'competitors') return { data: DB.competitors, error: null };
    if (table === 'dr_terms') return { data: [], error: null };
    return { data: table === 'policy_signals' ? DB.news : [], error: null };
  };
  for (const f of ['select', 'eq', 'or', 'limit', 'order', 'is', 'in']) o[f] = () => o;
  o.maybeSingle = async () => answer();
  o.then = (a, b) => Promise.resolve(answer()).then(a, b);
  return o;
};
require(dbKey);
require.cache[dbKey].exports = { ...require.cache[dbKey].exports, createClient: () => ({ from: fakeFrom, schema: () => ({ from: fakeFrom }) }) };

const uq = require('../modules/dynamicRag/understandQuery');
const pq = require('../modules/dynamicRag/preprocessQuery');
const fu = require('../modules/dynamicRag/followUp');
const fa = require('../modules/dynamicRag/followUpAnswer');
const { renderAnswer } = require('../modules/dynamicRag/generateAnswer');
const { isCommonWord } = require('../modules/dynamicRag/runWorkflow');

let pass = 0; let fail = 0;
async function check(name, fn) {
  let r;
  try { r = await fn(); } catch (e) { r = e.stack; }
  if (r === true) { pass += 1; console.log(`  PASS  ${name}`); } else { fail += 1; console.log(`  FAIL  ${name}\n        got: ${JSON.stringify(r).slice(0, 900)}`); }
}
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const PAINT = [['Berger Paints India', ['Berger', 'Berger Paints']], ['Kansai Nerolac Paints', ['Nerolac']], ['Nippon Paint India', ['Nippon']], ['JSW Dulux', ['Akzo Nobel India']], ['Birla Opus Paints', ['Birla Opus']], ['Indigo Paints', []]]
  .map(([name, aliases], i) => ({ id: `c${i}`, name, aliases, is_active: true }));
const paint = { client: { company_name: 'Asian Paints', industry: 'Paints & Coatings' }, competitors: PAINT };
const form = (x = {}) => ({ primary_goal: 'competitor_analysis', secondary_goals: [], companies: [], places: [], industries: [], products: [], topics: [], metrics: [], ...x });
const read = (q, x, names = paint, typed = {}) => {
  const r = uq.checkForm(form(x), q, names, { original: q, spellingFixed: [], ...typed });
  return { looks: r.checked.companies.map((c) => (c.matched ? c.matched.name : c.name)), all: r.checked.all_competitors, outCompanies: r.checked.excluded.companies, outPlaces: r.checked.excluded.places, products: r.checked.products, places: r.checked.places };
};

(async () => {
  console.log('\n1. "Other than <company>": a place inside the company name is not what is left out');
  await check('"competitors ... other than Berger Paints India" -> Berger is left out (never India), all other competitors are looked for; the same with the short name', async () => {
    const got = ['What are our competitors doing, other than Berger Paints India?', 'What are our competitors doing, other than Berger?'].map((q) => read(q, { companies: ['competitors', 'Berger Paints India'] }));
    return got.every((g) => eq([g.looks, g.all, g.outCompanies, g.outPlaces], [[], true, ['Berger Paints India'], []])) || got;
  });
  await check('however the AI fills its form (only "Berger", or no company at all), "competitors" still means all of them without Berger; "Which rivals ... apart from Berger" too', async () => {
    const got = [read('What are our competitors doing, other than Berger?', { companies: ['Berger'] }), read('What are our competitors doing, other than Berger Paints India?', { companies: ['Berger Paints India'] }), read('What are our competitors doing, other than Berger?', {}), read('Which rivals raised prices, apart from Berger?', { companies: ['Berger'], topics: ['prices'] })];
    return got.every((g) => eq([g.looks, g.all, g.outCompanies, g.outPlaces], [[], true, ['Berger Paints India'], []])) || got;
  });
  await check('"top brands except Berger" (the players of our own market): Berger is not put back in; must not change: "top brands" is everyone, "What is Berger doing?" is Berger', async () => {
    const a = read('Who are the top brands except Berger?', {}); const b = read('Who are the top brands?', {}); const c = read('What is Berger doing?', { companies: ['Berger'] });
    return (!a.looks.includes('Berger Paints India') && a.looks.length === 6 && b.looks.length === 7 && eq([c.looks, c.all, c.outCompanies], [['Berger Paints India'], false, []])) || { a, b, c };
  });
  await check('two of them left out ("except Berger Paints India and Nippon Paint India"); also when the AI names no company at all', async () => {
    const g = read('competitor moves except Berger Paints India and Nippon Paint India', { companies: [] });
    return eq([g.looks, g.all, g.outCompanies, g.outPlaces], [[], true, ['Berger Paints India', 'Nippon Paint India'], []]) || g;
  });
  await check('a company that is not on the list, which Step 5 names with these words ("banks other than Bank of India", "airlines except Air India") -> the company is left out, not India', async () => {
    const names = { client: { company_name: 'Meridian Bank', industry: 'Banking' }, competitors: [] };
    const got = [read('What are banks doing other than Bank of India?', { companies: ['Bank of India'], topics: ['banks'] }, names), read('News on airlines except Air India', { companies: ['Air India'], topics: ['airlines'] }, names)];
    return eq(got.map((g) => [g.looks, g.outCompanies, g.outPlaces]), [[[], ['Bank of India'], []], [[], ['Air India'], []]]) || got;
  });
  await check('must not change: a real place is still left out ("except India", "except the Indian market", "except Kuwait"), also when the AI wrongly calls it a company', async () => {
    const got = [read('What are our competitors doing in every country except India?', { companies: ['competitors'] }), read('paint trends except the Indian market', { topics: ['paint trends'] }), read('GCC trends except Kuwait', { places: ['GCC'], companies: ['Kuwait'] })];
    return eq(got.map((g) => [g.outCompanies, g.outPlaces]), [[[], ['India']], [[], ['India']], [[], ['Kuwait']]]) || got;
  });

  console.log('\n2. A company name typed with one small slip that is itself a word');
  const N = PAINT.flatMap((c) => [c.name, ...c.aliases]).concat('Asian Paints');
  const fixed = (q, names = N) => pq.preprocessText(q, [], names).preprocessed_query;
  await check('"asian pants" -> Asian Paints, "berger pants", "jsw dulex", "birla opas", "kansai nerolak", "asain paints"; other industries: "general meters" -> General Motors is 2 letters, left; "estee laudar" -> Estee Lauder', async () => {
    const want = [['wat r asian pants competiters doin in south india', 'wat r Asian Paints competitors doin in south india'], ["asian pants' new products", "Asian Paints' new products"], ['what is berger pants doing?', 'what is Berger Paints doing?'],
      ['jsw dulex news', 'JSW Dulux news'], ['birla opas price hike', 'Birla Opus price hike'], ['kansai nerolak results', 'Kansai Nerolac results'], ['asain paints news', 'Asian Paints news']];
    const bad = want.filter(([q, w]) => fixed(q) !== w).map(([q]) => [q, fixed(q)]);
    const other = [fixed('estee laudar launches', ['Estee Lauder', 'Shiseido']), fixed('general meters launches', ['General Motors'])];
    return (bad.length === 0 && eq(other, ['Estee Lauder launches', 'general meters launches'])) || { bad, other };
  });
  await check('must not change: a plural or singular ("asian paint market trends", "indigo paint colours"), a name written right, another first letter, other words, "band of investors" with a client named Bank of America', async () => {
    const same = ['asian paint market trends', 'indigo paint colours', 'Asian Paints latest news', 'Compare Berger Paints and Asian Paints', 'latest pants for men', 'indian paints market', 'nippon paints india news', 'top asian companies', 'asian plants', 'asian faints'];
    const bad = same.filter((q) => fixed(q) !== q).map((q) => [q, fixed(q)]);
    const bank = fixed('band of investors in Dubai', ['Bank of America']);
    return (bad.length === 0 && bank === 'band of investors in Dubai') || { bad, bank };
  });
  await check('Step 2 for real (fake database): fixed when the client news never writes "pants"; left as typed when they do; the company is then named', async () => {
    DB.client = { company_name: 'Asian Paints', industry: 'Paints & Coatings' }; DB.competitors = PAINT; DB.news = [];
    const a = await pq.preprocessQuery({ client_id: 'paint-1', original_query: 'asian pants latest news' });
    DB.news = [{ signal_title: 'Asian pants makers grow', summary: 'Exports of pants' }];
    const b = await pq.preprocessQuery({ client_id: 'paint-2', original_query: 'asian pants latest news' });
    return (a.preprocessed_query === 'Asian Paints latest news' && eq(a.names_fixed, [{ typed: 'asian pants', name: 'Asian Paints' }]) && a.companies_named.some((c) => c.name === 'Asian Paints')
      && b.preprocessed_query === 'asian pants latest news' && !b.names_fixed) || { a, b };
  });
  await check('Step 5: "asian pants" as a product or topic (the AI also sees the question as typed) is the company, so no "does not cover Asian pants"; must not change: other products stay', async () => {
    const q = 'wat r Asian Paints competitors doin in south india\nwat r asian pants competiters doin in south india';
    const g = read(q, { products: ['Asian pants', 'wall paints'], topics: ['competitors'], places: ['South India'] }, paint, { original: 'wat r asian pants competiters doin in south india', spellingFixed: ['pants -> Paints'], namesFixed: [{ typed: 'asian pants', name: 'Asian Paints' }] });
    const plain = read('pants for men in India', { products: ['pants'], places: ['India'] });
    return (eq([g.looks, g.all, g.products], [['Asian Paints'], true, ['wall paints']]) && eq(plain.products, ['pants'])) || { g, plain };
  });

  await check('the text every later step and the answer read ("question_typed"): only the company name is put right, the rest stays as typed; no slip = exactly as typed', async () => {
    const F = [{ typed: 'asian pants', name: 'Asian Paints' }];
    const got = [uq.withNamesRight('wat r asian pants competiters doin in south india', F), uq.withNamesRight('ASIAN  PANTS, news on asian pantsuits', F), uq.withNamesRight('wat r Asian Paints doin', undefined), uq.withNamesRight('pants for men', [])];
    const src = require('fs').readFileSync(require.resolve('../modules/dynamicRag/understandQuery'), 'utf8');
    return (eq(got, ['wat r Asian Paints competiters doin in south india', 'Asian Paints, news on asian pantsuits', 'wat r Asian Paints doin', 'pants for men']) && /question_typed: withNamesRight\(original \|\| question, cleaned\.names_fixed\)/.test(src)) || got;
  });

  console.log('\n3. Only another company or place is named after "why?"');
  const T = (typed, question, companies, extra = {}) => ({ typed, status: 'answered', reply: 'An answer.', state: { typed, question, companies, places: [], ...extra } });
  const JSW = T('What is JSW Dulux doing?', 'What is JSW Dulux doing?', ['JSW Dulux']);
  const LONG = 'Why is JSW Dulux pushing hard to scale in India after the Akzo Nobel India acquisition, combining capacity and channel expansion, price increases, premium launches, targeted marketing and a leadership reset while integrating with JSW Paints?';
  const WHY = T('why?', LONG, ['JSW Dulux']);
  const swap = (turns, typed, ai, names) => fu.sameQuestionForNewName(typed, ai, turns, { companies: [], places: [], ...names }, isCommonWord);
  const NER = { companies: ['Kansai Nerolac Paints'] };
  await check('"What is JSW Dulux doing?", "why?", "what about Nerolac" -> "What is Kansai Nerolac Paints doing?" (no Akzo, no JSW Paints); also after "make it shorter"; also a company not on the list', async () => {
    const ai = LONG.replace('JSW Dulux', 'Kansai Nerolac Paints');
    const short = { typed: 'make it shorter', status: 'answered', reply: 'x', state: { ...WHY.state, typed: 'make it shorter', about_answer: 'reword' } };
    const got = [swap([JSW, WHY], 'what about Nerolac', ai, NER), swap([JSW, WHY, short], 'what about Nerolac', ai, NER), swap([JSW, WHY], 'what about Sherwin-Williams', LONG.replace('JSW Dulux', 'Sherwin-Williams'), {})];
    return eq(got, ['What is Kansai Nerolac Paints doing?', 'What is Kansai Nerolac Paints doing?', 'What is Sherwin-Williams doing?']) || got;
  });
  await check('other industries and a place: Tesla "how?" -> "and BYD?"; UAE "why?" -> "what about Saudi Arabia"; our own question ("How should we respond to X") keeps its words', async () => {
    const got = [
      swap([T('What is Tesla doing?', 'What is Tesla doing?', ['Tesla']), T('how?', 'How is Tesla cutting battery costs, opening factories and raising deliveries?', ['Tesla'])], 'and BYD?', 'How is BYD cutting battery costs, opening factories and raising deliveries?', { companies: ['BYD'] }),
      swap([T('Retail trends in the UAE', 'Retail trends in the UAE', [], { places: ['United Arab Emirates'] }), T('why?', 'Why are malls, tourism and online stores leading retail trends in the UAE?', [], { places: ['United Arab Emirates'] })], 'what about Saudi Arabia', 'Why are malls, tourism and online stores leading retail trends in Saudi Arabia?', { places: ['Saudi Arabia'] }),
      swap([T('How should we respond to Birla Opus in the next 6 months?', 'How should we respond to Birla Opus in the next 6 months?', ['Birla Opus Paints']), T('why?', 'Why should Asian Paints win contractor loyalty and defend value against Birla Opus?', ['Asian Paints', 'Birla Opus Paints'])], 'what about Berger', 'Why should Asian Paints win contractor loyalty and defend value against Berger Paints India?', { companies: ['Berger Paints India'] })];
    return eq(got, ['What is BYD doing?', 'Retail trends in Saudi Arabia', 'How should we respond to Berger Paints India in the next 6 months?']) || got;
  });
  await check('"explain point 1" about a deal or product of the OTHER company, then "what about Nerolac": the other names (Akzo Nobel, Velvet Touch Eterna) are never taken over', async () => {
    const P = (q) => T('explain point 1', q, ['JSW Dulux']);
    const got = ['integrating the Akzo Nobel India business', 'launching Velvet Touch Eterna'].map((x) => swap([JSW, P(`Tell me more about JSW Dulux ${x}`)], 'what about Nerolac', `Tell me more about Kansai Nerolac Paints ${x}`, NER));
    return eq(got, ['What is Kansai Nerolac Paints doing?', 'What is Kansai Nerolac Paints doing?']) || got;
  });
  await check('must not change (null = the question of the AI, as before): no "why?" between; facts the user typed himself; "explain point 2" then a company keeps the point; more than a name typed; two companies before; old chats without a saved turn', async () => {
    const got = [
      swap([JSW], 'what about Nerolac', 'What is Kansai Nerolac Paints doing?', NER),
      swap([JSW, T('and Berger?', 'What is Berger Paints India doing?', ['Berger Paints India'])], 'and Nerolac?', 'What is Kansai Nerolac Paints doing?', NER),
      swap([T('Why did JSW buy Akzo Nobel India?', 'Why did JSW buy Akzo Nobel India?', ['JSW Dulux'])], 'what about Berger', 'Why did Berger buy Akzo Nobel India?', { companies: ['Berger Paints India'] }),
      swap([JSW, T('explain point 2', 'Tell me more about JSW Dulux raising decorative prices in India', ['JSW Dulux'])], 'what about Nerolac', 'Tell me more about Kansai Nerolac Paints raising decorative prices in India', NER),
      swap([JSW, T('explain point 4', 'Tell me more about JSW Dulux launching an AI colour tool', ['JSW Dulux'])], 'what about Nerolac', 'Tell me more about Kansai Nerolac Paints launching an AI colour tool', NER),
      swap([JSW, WHY], 'what about Nerolac prices in 2025', 'What are the prices of Kansai Nerolac Paints in 2025?', NER),
      swap([T('Compare JSW Dulux and Berger', 'Compare JSW Dulux and Berger', ['JSW Dulux', 'Berger Paints India']), T('why?', 'Why is JSW Dulux launching premium ranges while Berger is expanding dealers and capacity?', ['JSW Dulux', 'Berger Paints India'])], 'what about Nerolac', 'x', NER),
      swap([{ typed: 'What is JSW Dulux doing?', status: 'answered', reply: 'x', state: null }, { typed: 'why?', status: 'answered', reply: 'x', state: null }], 'what about Nerolac', 'x', NER)];
    return got.every((x) => x === null) || got;
  });
  // the whole of Step 4, with a fake chat and a fake AI
  const rowsOf = (turns) => turns.flatMap((t, i) => [{ request_id: `r${i}`, role: 'user', content: t.typed }, { request_id: `r${i}`, role: 'assistant', status: 'answered', content: t.reply, summary: t.reply, sections: [], sources: [], turn: t.state }]).reverse();
  const step4 = async (turns, typed, aiReply) => {
    fu.useFollowUpStore({ earlierMessages: async () => rowsOf(turns) });
    try {
      return await fu.resolveFollowUp({ request_id: 'now', conversation_id: 'c', client_id: 'x', user_id: 'u', original_query: typed }, { preprocessed_query: typed, companies_named: [], places_named: [] },
        { getPrompt: async () => 'PROMPT', askAI: async () => JSON.stringify(aiReply), loadClient: async () => ({ companies: [{ name: 'Asian Paints', keys: ['Asian Paints'] }, ...PAINT.map((c) => ({ name: c.name, keys: [c.name, ...c.aliases] }))] }), isCommon: isCommonWord });
    } finally { fu.useFollowUpStore(null); }
  };
  await check('the whole Step 4: "what about Nerolac" after "why?" is answered as "What is Kansai Nerolac Paints doing?" with the same 1 AI call; without "why?" exactly the question of the AI', async () => {
    const a = await step4([JSW, WHY], 'what about Nerolac', { follow_up: true, kind: 'new_question', question: LONG.replace('JSW Dulux', 'Kansai Nerolac Paints'), changed: ['company'] });
    const b = await step4([JSW], 'what about Nerolac', { follow_up: true, kind: 'new_question', question: 'What is Kansai Nerolac Paints doing?', changed: ['company'] });
    return (a.status === 'follow_up' && a.question === 'What is Kansai Nerolac Paints doing?' && a.attempts === 1 && b.status === 'follow_up' && b.question === 'What is Kansai Nerolac Paints doing?' && b.why === 'the message leans on an earlier turn') || { a, b };
  });

  console.log('\n4. "make it shorter", "in 3 points"');
  const facts = (n, w) => `Fact number ${n} tells how the company opened a new plant and hired many people in region ${w} during the year`;
  const answer = {
    summary: `The company is growing in many regions at the same time, with new plants, new people and new products in every one of them [1][2].\n\n#### Where it grows\n\nThe north and the south lead the growth of the company, with the highest number of new plants opened during this year [3]. The east follows with Rs. 825 million of new spending by Alpha Co., Ltd., Japan, on two more plants [4].`,
    sections: [{ kind: 'points', title: 'Summary', points: ['alpha', 'bravo', 'charlie', 'delta', 'echo', 'foxtrot', 'golf', 'hotel'].map((w, i) => ({ text: facts(i + 1, w), why: `It matters because region ${w} is a large market with strong demand for these products`, sources: [i + 1] })) }],
    sources: Array.from({ length: 8 }, (_, i) => ({ n: i + 1, title: `Source ${i + 1}` })), confidence: { level: 'good', label: 'Good evidence' },
  };
  const text = renderAnswer(answer.summary, answer.sections, answer.confidence, [], answer.sources);
  const whole = fa.answerWithoutSources(text);
  const ask = async (typed, replies, ans = answer, txt = text) => {
    const seen = [];
    const list = [].concat(replies);
    const r = await fa.rewordAnswer(ans, txt, typed, { getPrompt: async () => 'PROMPT', isCommon: () => true, askReword: async (m) => { seen.push(m); const x = list.shift(); if (x instanceof Error) throw x; return x; } });
    return { r, seen, out: r.answer && r.answer.summary };
  };
  const bullets = (n) => Array.from({ length: n }, (_, i) => `- ${facts(i + 1, 'alpha')} [${(i % 8) + 1}]`).join('\n');
  await check('the length asked: "give me in 3 points", "in 2 lines", "summarise in five bullet points", "make it shorter" = half; "as a table", "in simple words", "okay", "only last 3 months" and a short answer = none', async () => {
    const L = (t, o = whole) => { const a = fa.lengthAsked(t, o); return a ? [a.count, a.lines] : null; };
    const got = [L('give me in 3 points'), L('in 2 lines'), L('summarise in five bullet points'), L('make it shorter'), L('summarise last 3 months in points'), L('give it as a table'), L('in simple words'), L('okay'), L('only last 3 months'), L('make it shorter', 'A short answer [1].')];
    return (eq(got, [[3, false], [2, true], [5, false], [0, false], [0, false], null, null, null, null, null]) && fa.lengthAsked('make it shorter', whole).maxWords === Math.ceil(fa.wordCount(whole) / 2)) || got;
  });
  await check('a good reply is shown after 1 AI call, and the AI is told the length', async () => {
    const x = await ask('give me in 3 points', bullets(3));
    return (x.r.attempts === 1 && x.out === bullets(3) && /exactly 3 list points/.test(x.seen[0][1].content)) || x;
  });
  await check('too long ("make it shorter" at 78%) or the wrong number of points -> asked ONCE more with what was wrong; the second good reply is shown', async () => {
    // every point with its reason: only facts of the answer, but about 80% as long
    const tooLong = answer.sections[0].points.map((p) => `- ${p.text}. ${p.why} [${p.sources[0]}]`).join('\n');
    const a = await ask('make it shorter', [tooLong, bullets(3)]);
    const b = await ask('give me in 3 points', [bullets(5), bullets(3)]);
    return (a.r.attempts === 2 && a.out === bullets(3) && /at most \d+ are wanted/.test(a.seen[1][3].content) && b.r.attempts === 2 && b.out === bullets(3) && /it has 5 list points, exactly 3 are wanted/.test(b.seen[1][3].content)) || { a: a.r, b: b.r };
  });
  await check('refused twice, or the AI fails -> made by code from the points of the answer: exactly 3 points, its own words and sources, never the whole answer again', async () => {
    const a = await ask('give me in 3 points', [bullets(5), bullets(6)]);
    const b = await ask('give me in 3 points', new Error('timeout'));
    const want = [1, 2, 3].map((n) => `- ${facts(n, ['alpha', 'bravo', 'charlie'][n - 1])} [${n}].`).join('\n');
    // facts 1-3 share most of their words, so the picker may skip some; count and sources are what matter
    const ok = (x) => fa.lengthProblems(x.out, fa.lengthAsked('give me in 3 points', whole)).length === 0 && !/could not say/.test(x.out) && fa.wordCount(x.out) < fa.wordCount(whole) / 2 && x.r.answer.sources.length >= 1 && x.r.answer.sources.length <= 6;
    return (ok(a) && ok(b) && a.seen.length === 2 && b.seen.length === 1) || { want, a: a.out, b: b.out };
  });
  await check('"make it shorter" made by code: at most half as long, the opening kept, points with sources; "Rs. 825" and "Co., Ltd." never cut a sentence', async () => {
    const x = await ask('make it shorter', new Error('timeout'));
    const y = await ask('in 2 lines', new Error('timeout'), { ...answer, sections: [] }, renderAnswer(answer.summary, [], answer.confidence, [], answer.sources));
    return (fa.wordCount(x.out) <= Math.ceil(fa.wordCount(whole) / 2) && x.out.startsWith('The company is growing') && x.out.includes('\n- ') && !/Rs\.$|Ltd\.$/m.test(x.out)
      && (!y.out || !/(^|\n)(825|Japan)/.test(y.out))) || { x: x.out, y: y.out };
  });
  await check('a made-up number or source is still refused (never shown), also in the second reply', async () => {
    const bad = '- The company opened 77 plants [1].\n- It hired people [2].\n- It grew [3].';
    const x = await ask('give me in 3 points', [bad, bad.replace('[1]', '[99]')]);
    return (!/77/.test(x.out) && !/\[99\]/.test(x.out) && x.r.attempts === 2) || x.out;
  });
  await check('must not change: no length asked ("give it as a table") -> 1 AI call, the same message as before, and a refused reply shows the answer as it was with its line; "okay" with the same text = not about the answer', async () => {
    const t = '| Region | Fact |\n|---|---|\n| north | new plants [3] |';
    const a = await ask('give it as a table', t);
    const b = await ask('give it as a table', 'It opened 77 plants [1].');
    const c = await ask('okay', whole);
    return (a.out === t && a.r.attempts === 1 && !/Length wanted/.test(a.seen[0][1].content) && b.seen.length === 1 && /^I could not say the answer above differently/.test(b.out) && c.r.unchanged === true) || { a: a.r, b: b.out, c: c.r };
  });

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
