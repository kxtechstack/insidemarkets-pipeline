/**
 * scripts/testDetailedAnswer.js
 *
 * Tests for the detailed answer (modules/dynamicRag/detailedAnswer.js and its
 * hook in generateAnswer.js). No server, no database, no real AI.
 *
 * Run: node scripts/testDetailedAnswer.js
 */
require('dotenv').config();
const answerer = require('../modules/dynamicRag/generateAnswer');
const wt = require('../modules/dynamicRag/runWorkflow');
const da = require('../modules/dynamicRag/detailedAnswer');

let pass = 0;
let fail = 0;
async function check(name, fn) {
  try {
    const r = await fn();
    if (r === true) { pass += 1; console.log(`  ok   ${name}`); } else { fail += 1; console.log(`  FAIL ${name}\n       ${JSON.stringify(r).slice(0, 900)}`); }
  } catch (e) { fail += 1; console.log(`  FAIL ${name}\n       threw: ${e.stack}`); }
}

// ── a fake run: 3 news items (a list search, as "latest updates on X") ────
const LONG = 'Berger Paints launched the 108 Collection for elite urban homes in Mumbai and Delhi, priced between 4,000 and 9,000 rupees per litre. The range has 108 designer shades. '
  + 'Production started at the Hindupur plant and the company says consumer pricing does not change. '.repeat(6);
const listRun = () => ({
  results: { s1: { capability: 'retrieve_data', status: 'done', output: { items: [
    { source_id: 'n1', title: 'Berger unveils 108 Collection', module: 'competitor', date: '2026-11-27', text: LONG },
    { source_id: 'n2', title: 'Berger adds Zero VOC paints', module: 'competitor', date: '2026-12-10', text: 'Berger added Zero VOC formulations across Kolor Plus, Easy Clean and Silk ranges. Pricing is unchanged.' },
    { source_id: 'n3', title: 'Berger considers 2-3% January price hike', module: 'competitor', date: '2026-12-10', text: 'Berger is considering a 2-3% price increase in January because titanium dioxide costs are higher.' },
  ] } } },
  sources: {
    n1: { module: 'competitor', title: 'Berger unveils 108 Collection', date: '2026-11-27', text: LONG },
    n2: { module: 'competitor', title: 'Berger adds Zero VOC paints', date: '2026-12-10', text: 'Berger added Zero VOC formulations across Kolor Plus, Easy Clean and Silk ranges. Pricing is unchanged.' },
    n3: { module: 'competitor', title: 'Berger considers 2-3% January price hike', date: '2026-12-10', text: 'Berger is considering a 2-3% price increase in January because titanium dioxide costs are higher.' },
  },
  ai: { budget: 10, used: 3, kept_for_answer: 1 },
});
const wf = { tasks: [{ id: 's1', capability: 'retrieve_data' }] };
const und = { question_text: 'Give me latest updates on Berger Paints India products', client: { company_name: 'Asian Paints', industry: 'paints' } };

const ANSWER = 'Berger Paints India is pushing premium interiors with the 108 Collection and Zero VOC paints [1][2]. It is also considering a 2-3% price increase in January [3].';
const D1 = 'The 108 Collection is aimed at elite urban homes in Mumbai and Delhi and has 108 designer shades [1]. Production started at the Hindupur plant [1].';
const D2 = 'The Zero VOC formulations cover the Kolor Plus, Easy Clean and Silk ranges, with pricing unchanged [2].';

let asked = [];
let prompts = {};
const useFake = (reply) => {
  asked = [];
  wt.useAi(async (messages, opts) => { asked.push({ messages, opts }); return typeof reply === 'string' ? reply : JSON.stringify(reply); });
};
prompts = { dynamic_rag_answer_v1: 'SHORT {{client}} {{question}} {{points}} {{confidence}} {{limits}} {{today}}', dynamic_rag_answer_detailed_v1: 'DETAILED {{client}} {{question}} {{points}} {{confidence}} {{limits}} {{today}}' };
wt.usePrompts(async (id) => prompts[id] || null);
const ask = (opts) => answerer.generateAnswer(listRun(), wf, und, { request_id: 'r', original_query: und.question_text }, { save: false, ...opts });

(async () => {
  console.log('\n1. Must not change (switch off)');
  await check('switch off: the short prompt, 500 tokens, only the answer is used even if the AI sends details', async () => {
    useFake({ answer: ANSWER, details: [D1, D2] });
    const a = await ask({ detailed: false });
    return (asked.length === 1 && /^SHORT/.test(asked[0].messages[0].content) && asked[0].opts.max_tokens === 500 && asked[0].opts.timeout === 40000
      && a.summary_by === 'ai' && !/Hindupur/.test(a.summary) && !/\n\n/.test(a.summary) && !a.check.detail_paragraphs) || { asked: asked.map((x) => x.opts), s: a.summary, c: a.check };
  });
  await check('switch off by default (no DR_DETAILED_ANSWER): same as off', async () => {
    useFake({ answer: ANSWER, details: [D1] });
    const a = await ask({});
    return (/^SHORT/.test(asked[0].messages[0].content) && !/Hindupur/.test(a.summary)) || a.summary;
  });
  await check('switch off: the AI sees the same 400-character points as before', async () => {
    useFake({ answer: ANSWER });
    await ask({ detailed: false });
    const p1 = (asked[0].messages[0].content.match(/\[P1\][^\n]*/) || [''])[0];
    return (p1.length > 100 && p1.length < 470) || p1.length;
  });

  console.log('\n2. Detailed (switch on)');
  await check('the detailed prompt, more tokens and time, still ONE AI call; the answer plus the detail paragraphs, each on its own paragraph', async () => {
    useFake({ answer: ANSWER, details: [D1, D2] });
    const a = await ask({ detailed: true });
    const paras = a.summary.split('\n\n');
    return (asked.length === 1 && /^DETAILED/.test(asked[0].messages[0].content) && asked[0].opts.max_tokens === 1500 && asked[0].opts.timeout === 60000 && a.ai_calls === 1
      && paras.length === 3 && /108 Collection and Zero VOC/.test(paras[0]) && /Hindupur/.test(paras[1]) && /Kolor Plus/.test(paras[2]) && a.check.detail_paragraphs === 2
      && /Hindupur/.test(a.body)) || { paras, calls: a.ai_calls, c: a.check };
  });
  await check('a news item shows more of its own text to the AI (up to 900 characters), the points themselves unchanged', async () => {
    useFake({ answer: ANSWER });
    await ask({ detailed: true });
    const msg = asked[0].messages[0].content;
    const p1 = (msg.match(/\[P1\][^\n]*/) || [''])[0];
    return (p1.length > 700 && p1.length < 1000 && /Berger unveils 108 Collection \(/.test(p1)) || p1.length;
  });
  await check('a detail paragraph with a made-up number is left out; the answer and the good paragraph stay', async () => {
    useFake({ answer: ANSWER, details: ['The 108 Collection sold 55,000 litres in its first week [1].', D2] });
    const a = await ask({ detailed: true });
    return (a.summary.split('\n\n').length === 2 && /Kolor Plus/.test(a.summary) && !/55,000/.test(a.summary) && a.check.problems.some((x) => /detail 1: left out/.test(x))) || { s: a.summary, p: a.check.problems };
  });
  await check('a detail sentence that repeats the answer is left out', async () => {
    useFake({ answer: ANSWER, details: ['Berger Paints India is pushing premium interiors with the 108 Collection and Zero VOC paints [1][2]. ' + D2] });
    const a = await ask({ detailed: true });
    const paras = a.summary.split('\n\n');
    return (paras.length === 2 && !/pushing premium interiors/.test(paras[1]) && /Kolor Plus/.test(paras[1]) && a.check.problems.some((x) => /repeats a sentence above/.test(x))) || { paras, p: a.check.problems };
  });
  await check('the detailed prompt missing: the short answer exactly as before, and said', async () => {
    const keep = prompts.dynamic_rag_answer_detailed_v1;
    delete prompts.dynamic_rag_answer_detailed_v1;
    useFake({ answer: ANSWER, details: [D1] });
    const a = await ask({ detailed: true });
    prompts.dynamic_rag_answer_detailed_v1 = keep;
    return (/^SHORT/.test(asked[0].messages[0].content) && asked[0].opts.max_tokens === 500 && !/Hindupur/.test(a.summary) && a.check.problems.some((x) => /dynamic_rag_answer_detailed_v1 is missing/.test(x))) || { s: a.summary, p: a.check.problems };
  });
  await check('the answer itself fails the check: code answer as before (details not used)', async () => {
    useFake({ answer: 'Berger sold 77,000 litres [1].', details: [D1] });
    const a = await ask({ detailed: true });
    return (a.summary_by === 'code' && !/Hindupur/.test(a.summary)) || { by: a.summary_by, s: a.summary };
  });
  await check('no details in the reply: just the answer (as before)', async () => {
    useFake({ answer: ANSWER });
    const a = await ask({ detailed: true });
    return (a.summary_by === 'ai' && !/\n\n/.test(a.summary)) || a.summary;
  });
  await check('at most 5 detail paragraphs', async () => {
    const ps = ['The 108 Collection has 108 designer shades [1].', 'Production started at the Hindupur plant [1].', 'Zero VOC formulations cover Kolor Plus, Easy Clean and Silk [2].', 'Pricing of the Zero VOC range is unchanged [2].', 'Titanium dioxide costs are higher [3].', 'The January increase would be 2-3% [3].'];
    useFake({ answer: ANSWER, details: ps });
    const a = await ask({ detailed: true });
    return (a.summary.split('\n\n').length === 6 && !/January increase would be/.test(a.summary)) || a.summary;
  });

  console.log('\n2b. Report style (a heading over each detail paragraph)');
  await check('{heading, text}: each detail paragraph gets its small title (####) above it, the answer on top has none', async () => {
    // (30 Dec: each paragraph has 2 sentences; a heading over one sentence is taken off)
    useFake({ answer: ANSWER, details: [{ heading: 'The 108 Collection', text: D1 }, { heading: 'Zero VOC interior paints', text: `${D2} The ranges are sold through the existing dealer network [2].` }] });
    const a = await ask({ detailed: true });
    const paras = a.summary.split('\n\n');
    return (paras.length === 5 && !/^####/.test(paras[0]) && paras[1] === '#### The 108 Collection' && /Hindupur/.test(paras[2]) && paras[3] === '#### Zero VOC interior paints'
      && /#### The 108 Collection/.test(a.body)) || paras;
  });
  await check('a heading with a number or a name that its paragraph does not have is left out (the paragraph stays)', async () => {
    useFake({ answer: ANSWER, details: [{ heading: 'Sales up 40% in Mumbai', text: D1 }, { heading: 'Nippon Paint copies Zero VOC', text: D2 }] });
    const a = await ask({ detailed: true });
    const paras = a.summary.split('\n\n');
    return (paras.length === 3 && !/####/.test(a.summary) && /Hindupur/.test(paras[1]) && a.check.problems.filter((x) => /heading left out/.test(x)).length === 2) || { paras, p: a.check.problems };
  });
  await check('headingOf(): short and true kept; too long, a source number or markdown cleaned or refused', async () => {
    const txt = 'Berger added Zero VOC formulations across Kolor Plus, Easy Clean and Silk [2].';
    const r = [da.headingOf('Zero VOC across Kolor Plus', txt, ''), da.headingOf('## **Zero VOC range**:', txt, ''),
      da.headingOf('A very long heading that has far too many words in it', txt, ''), da.headingOf('Zero VOC [2]', txt, ''), da.headingOf('Price hike by Berger', txt, 'price hike by Berger?'), da.headingOf('Pricing actions', txt, ''), da.headingOf('Nippon copies Zero VOC', txt, '')];
    return JSON.stringify(r) === JSON.stringify(['Zero VOC across Kolor Plus', 'Zero VOC range', null, null, 'Price hike by Berger', 'Pricing actions', null]) || r;
  });
  await check('plain text paragraphs (no heading) still work, as before', async () => {
    useFake({ answer: ANSWER, details: [D1, { text: D2 }] });
    const a = await ask({ detailed: true });
    return (a.summary.split('\n\n').length === 3 && !/####/.test(a.summary)) || a.summary;
  });

  console.log('\n2c. TEST 15 Dec fixes');
  await check('"Nothing important was not found [..]" is taken out of the answer (detailed on); off = kept as before', async () => {
    const withGap = ANSWER + ' Nothing important for the question was reported as missing [1][2].';
    useFake({ answer: withGap, details: [D1] });
    const on = await ask({ detailed: true });
    useFake({ answer: withGap });
    const off = await ask({ detailed: false });
    return (!/Nothing important/.test(on.summary) && /108 Collection and Zero VOC/.test(on.summary) && /Nothing important/.test(off.summary)) || { on: on.summary, off: off.summary };
  });
  await check('a detail paragraph left starting with "This suggests ..." (its fact was copied from a point and left out) is not shown', async () => {
    const res = da.checkDetails([{ heading: 'Zero VOC range', text: 'Berger added Zero VOC formulations across Kolor Plus, Easy Clean and Silk ranges [2]. This suggests a push into healthier interiors [2].' }, { heading: 'Plant', text: 'Production started at the Hindupur plant [1].' }],
      (x) => ({ ok: true, problems: [], text: x }), 'Berger is pushing premium paints [1].', ['Berger added Zero VOC formulations across Kolor Plus, Easy Clean and Silk ranges.']);
    return (res.paragraphs.length === 1 && /Hindupur/.test(res.paragraphs[0]) && res.problems.some((x) => /starts by pointing back/.test(x))) || res;
  });
  await check('checkSummary: "Based on limited news, the ..." keeps a capital first letter; "is based on limited news and should" (left broken) is taken out', async () => {
    const book = { item: (n) => (n === 1 ? { title: 'Paint segments', text: 'The fastest-growing segments are premium wall coatings and wood finishes. Read the figures with care.' } : null) };
    const points = [{ text: 'The fastest-growing segments are premium wall coatings and wood finishes', sources: [1], code: 'P1' }];
    const a = answerer.checkSummary('Based on limited news, the fastest-growing segments are premium wall coatings and wood finishes [1].', book, points, 'which segments grow fastest');
    const b = answerer.checkSummary('Premium wall coatings grow fastest [1]. This is why the answer is based on limited news and should be read with care [1].', book, points, 'which segments grow fastest');
    return (a.ok && /^The fastest-growing/.test(a.text) && b.ok && !/is and should/.test(b.text) && b.problems.some((x) => /broken after/.test(x))) || { a, b };
  });
  const searchRun = () => { const r = listRun(); r.results = { s1: { ...r.results.s1, capability: 'structured_search' } }; return r; };
  await check('a plain list (structured search, "Latest updates on Birla Opus"): detailed on -> the AI answer on top; off -> the code list exactly as before (no AI call)', async () => {
    const wf2 = { tasks: [{ id: 's1', capability: 'structured_search' }] };
    useFake({ answer: ANSWER, details: [{ heading: 'The 108 Collection', text: D1 }] });
    const on = await answerer.generateAnswer(searchRun(), wf2, und, { request_id: 'r', original_query: und.question_text }, { save: false, detailed: true });
    const onCalls = asked.length;
    useFake({ answer: ANSWER });
    const off = await answerer.generateAnswer(searchRun(), wf2, und, { request_id: 'r', original_query: und.question_text }, { save: false, detailed: false });
    return (onCalls === 1 && on.summary_by === 'ai' && /#### The 108 Collection/.test(on.summary) && asked.length === 0 && off.summary_by === 'code') || { onCalls, onBy: on.summary_by, offCalls: asked.length, offBy: off.summary_by };
  });

  console.log('\n3. The copy check (small parts)');
  await check('copies(): a near word-for-word sentence is a copy; a sentence that adds facts is not', async () => {
    const pt = 'Berger added Zero VOC formulations across Kolor Plus, Easy Clean and Silk ranges.';
    return (da.copies('Berger added Zero VOC formulations across the Kolor Plus, Easy Clean and Silk ranges [2].', pt)
      && !da.copies('The Zero VOC range matters because buyers in big cities now ask for low-odour paints at the same price [2].', pt)
      && !da.copies('Short one [2].', pt)) || 'wrong';
  });
  await check('a detail sentence copying a point SHOWN in a part below the answer is left out', async () => {
    const res = da.checkDetails(['Berger added Zero VOC formulations across Kolor Plus, Easy Clean and Silk ranges [2]. Production started at the Hindupur plant [1].'],
      (t) => ({ ok: true, problems: [], text: t }), 'Berger is pushing premium paints [1].', ['Berger added Zero VOC formulations across Kolor Plus, Easy Clean and Silk ranges.']);
    return (res.paragraphs.length === 1 && res.paragraphs[0] === 'Production started at the Hindupur plant [1].' && res.problems.some((x) => /copies a point shown below/.test(x))) || res;
  });
  await check('a paragraph that is not text or empty is skipped', async () => {
    const res = da.checkDetails([null, '  ', 42, 'Production started at the Hindupur plant [1].'], (t) => ({ ok: true, problems: [], text: t }), 'x [1].', []);
    return (res.paragraphs.length === 1) || res;
  });

  // 21 Dec (Govind's review, "Repetitive information")
  const TOP = 'The Indian paint industry is set to keep growing strongly, with the market projected to rise from Rs. 93,094 crore in 2025 to Rs. 1,45,782 crore by 2030, supported by urbanization, higher incomes, housing and infrastructure [1]. For Asian Paints, the future market should be larger but more competitive [1][2].';
  await check('restates(): the same figures and names said again in other words are left out (review: "Repetitive information")', async () => {
    return da.restates('India’s paints market is expected to expand from Rs. 93,094 crore in 2025 to Rs. 1,45,782 crore by 2030, giving Asian Paints a sizable growth runway in its core categories [1].', TOP) || 'kept';
  });
  await check('must not change: a sentence with a new number, a new name or new facts stays', async () => {
    const keep = [
      'Near-term momentum also looks supportive, as producers expect high-single-to-low-double-digit sales volume growth during the festive period [13].',
      'Decorative paints account for more than 70% of India’s demand, the largest pool [1].',
      'Nippon Paint India is expanding from 7 factories to 15 [6].',
      'The market is projected to rise from Rs. 93,094 crore to Rs. 1,45,782 crore, while Berger plans new plants in Odisha [3].',
    ];
    const got = keep.map((s) => da.restates(s, TOP));
    const b = da.restates('Berger pushed through the 3-4% increase from late October to the first week of November [3].', 'Berger Paints raised prices 3-4% in November [1].');
    return (got.every((x) => !x) && !b) || { got, b };
  });
  await check('checkDetails: a section that starts by saying the top paragraph again keeps only its new facts', async () => {
    const res = da.checkDetails([{ heading: 'Market growth runway', text: 'India’s paints market is expected to expand from Rs. 93,094 crore in 2025 to Rs. 1,45,782 crore by 2030, giving Asian Paints a sizable growth runway [1]. Producers expect double-digit festive volume growth [13].' }],
      (x) => ({ ok: true, problems: [], text: x }), TOP, []);
    return (res.paragraphs.length === 1 && !/93,094/.test(res.paragraphs[0]) && /festive volume growth/.test(res.paragraphs[0]) && res.problems.some((x) => /says again facts already written above/.test(x))) || res;
  });

  // 21 Dec (TEST): a paragraph whose first sentence was left out must not
  // sit under the heading above it, or lean on the sentence that was cut
  const ok = (x) => ({ ok: true, problems: [], text: x });
  const PRICE_TOP = 'Competitors are pushing prices up [1][2]. Indigo had one Q3 hike and a second due [4].';
  await check('first sentence cut and heading cut: the whole paragraph is left out (JSW text under the Indigo heading)', async () => {
    const res = da.checkDetails([
      { heading: 'Indigo timing', text: 'Indigo Paints said demand stayed firm in its tier II towns [4]. Indigo also widened its dealer network [11].' },
      { heading: 'JSW Dulux tranches', text: 'JSW Dulux raised decorative prices in three tranches, with increases starting 30 September and 14 October [5]. The extra increases added up to about 3.2-3.5% [5]. The company said the hikes protect margins [12].' },
    ], ok, PRICE_TOP, ['JSW Dulux raised decorative prices in three tranches, with increases starting 30 September and 14 October.']);
    return (res.paragraphs.length === 1 && /^#### Indigo timing/.test(res.paragraphs[0]) && !res.paragraphs.join(' ').includes('3.2-3.5') && res.problems.some((x) => /its first sentence and its heading were left out/.test(x))) || res;
  });
  await check('first sentence cut by the number check and heading cut: left out (NSE text under "Earlier upgrades")', async () => {
    const check2 = (x) => ({ ok: true, problems: [], text: da.sentencesOf(x).filter((s) => !/NSE Sustainability/.test(s)).join(' ') });
    const res = da.checkDetails([
      { heading: 'Earlier upgrades', text: 'SES raised its score to 76.8 from 74.1 [3].' },
      { heading: 'Unchanged NSE score', text: 'Asian Paints retained an ESG score of 71 from NSE Sustainability Ratings [6]. The score places the company in the aspiring category [6].' },
    ], check2, 'Asian Paints got a higher ESG score of 75 [2].', []);
    return (res.paragraphs.length === 1 && /SES raised/.test(res.paragraphs[0]) && !/aspiring/.test(res.paragraphs.join(' '))) || res;
  });
  await check('first sentence cut and the next one points back in its first words: left out ("The reports place this ...")', async () => {
    const res = da.checkDetails([{ heading: 'Indigo timing', text: 'Indigo Paints took one Q3 price increase by 2 November [4]. The reports place this within a wider round of increases, but no amount was found for Indigo [4][5].' }],
      ok, 'Indigo Paints took one Q3 price increase by 2 November [4].', []);
    return (res.paragraphs.length === 0 && res.problems.some((x) => /next one points back to it/.test(x))) || res;
  });
  await check('must not change: first sentence cut, the rest stands on its own -> kept with its heading (v163 "Market growth runway")', async () => {
    const res = da.checkDetails([{ heading: 'Market growth runway', text: 'India’s paints market is expected to expand from Rs. 93,094 crore in 2025 to Rs. 1,45,782 crore by 2030, giving Asian Paints a sizable growth runway [1]. Per capita paint consumption in India is 4.1 kg, compared with 13-15 kg globally [2]. This matters for Asian Paints because demand could grow [1][2].' }],
      ok, TOP, []);
    return (res.paragraphs.length === 1 && /^#### Market growth runway\n\nPer capita/.test(res.paragraphs[0]) && /This matters/.test(res.paragraphs[0])) || res;
  });
  await check('must not change: nothing cut -> "this"/"the company" in the first words and a long heading behave as before', async () => {
    const res = da.checkDetails([
      { heading: 'Berger price moves', text: 'With this round Berger Paints told dealers about a 3-4% hike [6]. The company said input costs rose [2].' },
      { heading: 'A heading that is far too long to be shown above its paragraph here', text: 'Birla Opus implemented a 2% increase in early November [3].' },
    ], ok, 'Competitors are pushing prices up [1].', []);
    // (21 Dec: the paragraph whose heading was left out now goes first)
    return (res.paragraphs.length === 2 && /^#### Berger price moves/.test(res.paragraphs[1]) && res.paragraphs[0] === 'Birla Opus implemented a 2% increase in early November [3].') || res;
  });
  await check('first sentence cut, the next one says "also" in its first words: left out ("Birla Opus also saw trade discounts ...")', async () => {
    const res = da.checkDetails([{ heading: 'Discount offsets', text: 'Trade discounts continued to offset part of Berger’s intended November gains [2]. Birla Opus also saw trade discounts offset part of intended gains [5].' }],
      ok, 'Competitors are pushing prices up [1].', ['Trade discounts continued to offset part of Berger’s intended November gains.']);
    return (res.paragraphs.length === 0) || res;
  });
  await check('first sentence cut, "this supply expansion" later in the next one: left out; "this year" is fine', async () => {
    const a = da.checkDetails([{ heading: 'Capacity expansion', text: 'Industry output is expected to nearly double by FY27 [4]. Birla Opus’s large-scale entry is part of this supply expansion [5].' }],
      (x) => ({ ok: true, problems: [], text: da.sentencesOf(x).filter((s) => !/FY27/.test(s)).join(' ') }), TOP, []);
    const b = da.checkDetails([{ heading: 'Capacity expansion', text: 'Industry output is expected to nearly double by FY27 [4]. Birla Opus added six automated plants this year [5].' }],
      (x) => ({ ok: true, problems: [], text: da.sentencesOf(x).filter((s) => !/FY27/.test(s)).join(' ') }), TOP, []);
    return (a.paragraphs.length === 0 && b.paragraphs.length === 1 && /six automated plants/.test(b.paragraphs[0])) || { a, b };
  });
  await check('a paragraph whose heading was left out goes first, not under the heading of the section above it', async () => {
    const res = da.checkDetails([
      { heading: 'Hike sizes', text: 'Across the sector, aggregate hikes were around 13% [1]. Most firms took them in two steps [1].' },
      { heading: 'A heading that is far too long to be shown above its paragraph here', text: 'Berger’s 3-4% increase ran from late October to the first week of November [2].' },
      { heading: 'Cost reasons', text: 'JSW Dulux said operating costs rose faster than sales [8]. It named freight and packaging as the main costs [8].' },
    ], ok, 'Competitors are pushing prices up [1].', []);
    const p = res.paragraphs;
    return (p.length === 3 && /^Berger’s 3-4%/.test(p[0]) && /^#### Hike sizes/.test(p[1]) && /^#### Cost reasons/.test(p[2])) || res;
  });
  await check('must not change: all paragraphs with headings (or none with headings) keep their order', async () => {
    const a = da.checkDetails([{ heading: 'One', text: 'Berger raised prices [1]. The rise was 3% [1].' }, { heading: 'Two', text: 'Birla Opus raised prices [2]. The rise was 2% [2].' }], ok, 'x [1].', []);
    const b = da.checkDetails(['Berger raised prices [1].', 'Birla Opus raised prices [2].'], ok, 'x [1].', []);
    return (/^#### One/.test(a.paragraphs[0]) && /^#### Two/.test(a.paragraphs[1]) && /^Berger/.test(b.paragraphs[0]) && /^Birla/.test(b.paragraphs[1])) || { a, b };
  });

  // 30 Dec (Sneha, answer layout): general rules for every answer
  await check('30 Dec: a heading with only ONE sentence under it is taken off; the sentence stays and goes right under the direct answer (not under another heading)', async () => {
    const res = da.checkDetails([
      { heading: 'Price moves', text: 'Berger raised prices by 3% in November [1]. Birla Opus followed with 2% [2].' },
      { heading: 'Dealer tranches', text: 'JSW Dulux gave dealers the most detailed tranche timing [3].' },
    ], ok, 'Competitors raised prices [1].', []);
    const p = res.paragraphs;
    return (p.length === 2 && /^JSW Dulux gave dealers/.test(p[0]) && /^#### Price moves/.test(p[1]) && !p.join(' ').includes('Dealer tranches')
      && res.problems.some((x) => /heading taken off \(only one sentence/.test(x))) || res;
  });
  await check('must not change (30 Dec): headings over 2 or more sentences stay, in their order, word for word', async () => {
    const det = [
      { heading: 'Price moves', text: 'Berger raised prices by 3% in November [1]. Birla Opus followed with 2% [2].' },
      { heading: 'Cost reasons', text: 'JSW Dulux said operating costs rose faster than sales [3]. It named freight and packaging [3].' },
    ];
    const res = da.checkDetails(det, ok, 'Competitors raised prices [1].', []);
    return (res.paragraphs.length === 2 && res.paragraphs[0] === `#### Price moves\n\n${det[0].text}` && res.paragraphs[1] === `#### Cost reasons\n\n${det[1].text}`) || res;
  });
  {
    const R = require('../modules/dynamicRag/generateAnswer');
    const conf = { label: 'Good evidence' };
    const pts = (title, texts, extra = {}) => ({ title, kind: 'points', points: texts.map((t, i) => ({ text: t, kind: 'fact', sources: [i + 1] })), ...extra });
    const table = { title: 'Comparison', kind: 'table', sides: ['A Co', 'B Co'], rows: [{ point: 'Launches', cells: [{ text: 'New range', sources: [1] }, { text: 'Two shades', sources: [2] }] }], differences: [{ text: 'A Co is pushing design-led finishes', kind: 'interpretation', sources: [1] }], empty_sides: [] };
    await check('30 Dec: lines under a table get the small heading "Key differences"; a table without them has no such heading', async () => {
      const a = R.renderAnswer('Top [1].', [table], conf, [], []);
      const b = R.renderAnswer('Top [1].', [{ ...table, differences: [] }], conf, [], []);
      return (/\*\*Key differences\*\*\n\n- A Co is pushing design-led finishes/.test(a) && !/Key differences/.test(b)) || { a, b };
    });
    await check('30 Dec: a side section with ONE point left goes into another side section; alone it is called "More details"; no point is lost', async () => {
      const a = R.renderAnswer('Top [1].', [table, pts('Facts', ['Fact one', 'Fact two']), pts('Summary', ['Lone point'])], conf, [], []);
      const b = R.renderAnswer('Top [1].', [table, pts('Summary', ['Lone point'])], conf, [], []);
      return (!/### Summary/.test(a) && /### Facts[\s\S]*- Fact one[\s\S]*- Fact two[\s\S]*- Lone point/.test(a)
        && !/### Summary/.test(b) && /### More details\n- Lone point/.test(b)) || { a, b };
    });
    await check('must not change (30 Dec): side sections with 2+ points, main parts (Trends, Risks ...) with one point, and sections with sub-headings stay exactly as before', async () => {
      const secs = [
        pts('Facts', ['Fact one', 'Fact two']), pts('Summary', ['S one', 'S two']),
        pts('Trends', ['Only trend']),
        { title: 'SWOT', kind: 'points', points: [{ text: 'Strong brand', heading: 'Strengths', kind: 'fact', sources: [1] }] },
      ];
      const a = R.renderAnswer('Top [1].', secs, conf, [], []);
      return (/### Facts\n- Fact one[^\n]*\n- Fact two/.test(a) && /### Summary\n- S one[^\n]*\n- S two/.test(a) && /### Trends\n- Only trend/.test(a) && /### SWOT[\s\S]*\*\*Strengths\*\*/.test(a) && !/More details/.test(a)) || a;
    });
  }
  {
    const G = require('../modules/dynamicRag/generateAnswer');
    const book = G.sourceBook({ sources: { 'x:1': { title: 'Metro EPC contracts won', text: 'A JV won metro EPC contracts worth 2,758 crore.', date: '2026-12-29', module: 'opportunities' } } });
    const P = [{ code: 'P1', kind: 'fact', text: 'A JV won metro EPC contracts', sources: book.nums(['x:1']) }];
    await check('30 Dec: "Based on limited news from our intelligence, there is ..." -> "There is ..." (no small first letter, no "from our intelligence")', async () => {
      const r = G.checkSummary('Based on limited news from our intelligence, there is one clear opportunity today: metro coatings [1].', book, P, 'what are todays opportunities');
      return r.text === 'There is one clear opportunity today: metro coatings [1].' || r;
    });
    await check('must not change (30 Dec): "Based on limited news, the ..." -> "The ...", and a plain sentence stays word for word', async () => {
      const a = G.checkSummary('Based on limited news, the metro project needs coatings [1].', book, P, 'q');
      const b = G.checkSummary('The metro project needs coatings [1].', book, P, 'q');
      return (a.text === 'The metro project needs coatings [1].' && b.text === 'The metro project needs coatings [1].') || { a: a.text, b: b.text };
    });
    const SW = () => [
      { title: 'Summary', kind: 'points', points: [{ text: 'Asian Paints has a strong brand and wide dealer network', heading: 'Strengths', sources: [1] }, { text: 'Rising competition from new entrants pressures margins and pricing', heading: 'Threats', sources: [2] }] },
      { title: 'Facts', kind: 'points', points: [{ text: 'Rising competition from new entrants pressures margins and pricing', sources: [2] }, { text: 'A new plant opened in Dahej in December', sources: [3] }] },
    ];
    await check('30 Dec (SWOT): every threat already said in the text above -> "Threats" still shows (a section with sub-headings is never shortened)', async () => {
      const r = G.withoutSaidPoints(SW(), 'Rising competition from new entrants pressures margins and pricing [2].');
      return (r.sections[0].points.some((p) => p.heading === 'Threats') && r.sections[0].points.length === 2) || r;
    });
    await check('must not change (30 Dec): a list without sub-headings (Facts) is still shortened when the text above says its point', async () => {
      const r = G.withoutSaidPoints(SW(), 'Rising competition from new entrants pressures margins and pricing [2].');
      const facts = r.sections.find((x) => x.title === 'Facts');
      return (facts && facts.points.length === 1 && /Dahej/.test(facts.points[0].text)) || r;
    });
  }
  await check('30 Dec: "today" had nothing, the newest day was used -> that line is FIRST, above the answer (screen and text), and not again under "Not found or not done:"', async () => {
    useFake({ answer: ANSWER, details: [] });
    const run = listRun();
    run.results.s1.output.moved_to_newest = { asked: '2026-12-30', newest: '2026-12-29' };
    const a = await answerer.generateAnswer(run, wf, und, { request_id: 'r', original_query: und.question_text }, { save: false, detailed: true });
    const line = 'Our intelligence has nothing yet for 30 Dec 2026, so this answer uses the newest, from 29 Dec 2026.';
    const n = (t) => t.split(line).length - 1;
    return (a.body.startsWith(`_${line}_`) && a.answer_text.startsWith(`_${line}_`) && n(a.body) === 1 && n(a.answer_text) === 1 && !(a.limits || []).includes(line)) || { body: a.body.slice(0, 300), limits: a.limits };
  });
  await check('must not change (30 Dec): a normal answer (no moved day) starts with the answer itself, nothing added on top', async () => {
    useFake({ answer: ANSWER, details: [] });
    const a = await ask({ detailed: true });
    return (a.body.startsWith('Berger Paints India is pushing') && !/nothing yet for/.test(a.body)) || a.body.slice(0, 200);
  });
  {
    const G = require('../modules/dynamicRag/generateAnswer');
    const book = G.sourceBook({ sources: { 'x:1': { title: 'GST authorities cut JSW Dulux tax demands', text: 'Two state GST authorities issued revised orders to JSW Dulux Limited on input tax credit claims.', date: '2026-12-29', module: 'policy' } } });
    const P = [{ code: 'P1', kind: 'fact', text: 'GST authorities cut JSW Dulux tax demands', sources: book.nums(['x:1']) }];
    await check('30 Dec: "client profile" words never reach the user ("..., identified in the client profile as a competitor, ..." and "According to the client profile, ...")', async () => {
      const a = G.checkSummary('Two state GST authorities issued revised orders affecting JSW Dulux Limited, identified in the client profile as a paints and coatings competitor, concerning input tax credit claims [1].', book, P, 'q');
      const b = G.checkSummary('According to the client profile, JSW Dulux Limited is a competitor that got revised GST orders [1].', book, P, 'q');
      return (a.text === 'Two state GST authorities issued revised orders affecting JSW Dulux Limited, concerning input tax credit claims [1].' && b.text === 'JSW Dulux Limited is a competitor that got revised GST orders [1].') || { a: a.text, b: b.text };
    });
    await check('must not change (30 Dec): a sentence without those words stays word for word', async () => {
      const t = 'Two state GST authorities issued revised orders affecting JSW Dulux Limited, concerning input tax credit claims [1].';
      return G.checkSummary(t, book, P, 'q').text === t || 'changed';
    });
    const conf = { label: 'Good evidence' };
    await check('30 Dec: a section whose sub-headings are SWOT (or PESTLE ...) parts is called "SWOT", not "Summary"', async () => {
      const sw = [{ title: 'Summary', kind: 'points', points: [{ text: 'Strong brand', heading: 'Strengths', kind: 'fact', sources: [1] }, { text: 'Rising competition', heading: 'Threats', kind: 'fact', sources: [1] }] }];
      const pe = [{ title: 'Facts', kind: 'points', points: [{ text: 'New rule', heading: 'Legal', kind: 'fact', sources: [1] }, { text: 'Rates up', heading: 'Economic', kind: 'fact', sources: [1] }] }];
      const a = G.renderAnswer('Top [1].', sw, conf, [], []); const b = G.renderAnswer('Top [1].', pe, conf, [], []);
      return (/### SWOT\n/.test(a) && !/### Summary/.test(a) && /### PESTLE\n/.test(b)) || { a, b };
    });
    await check('must not change (30 Dec): a Summary without framework sub-headings keeps its name', async () => {
      const x = [{ title: 'Summary', kind: 'points', points: [{ text: 'A', kind: 'fact', sources: [1] }, { text: 'B', kind: 'fact', sources: [2] }] }];
      return /### Summary\n/.test(G.renderAnswer('Top [1].', x, conf, [], [])) || 'renamed';
    });
  }
  {
    // 30 Dec (Sneha): framework (SWOT, PESTLE, Five Forces) and risks answers = the short answer + the list, no detail paragraphs
    const swotRun = () => { const r = listRun(); r.results.s2 = { capability: 'summarise', status: 'done', output: { findings: [] } }; return r; };
    const G = require('../modules/dynamicRag/generateAnswer');
    const secs = (title, heads) => [{ title, kind: 'points', points: heads.map((h, i) => ({ text: `Point ${i + 1} about Berger`, heading: h, kind: 'fact', sources: [1] })) }];
    await check('30 Dec: listOnlyAnswer is true for a SWOT, a PESTLE and a Risks list; false for Facts, Trends and a table', async () => {
      const yes = [secs('Summary', ['Strengths', 'Threats']), secs('Facts', ['Political', 'Legal']), [{ title: 'Risks', kind: 'points', points: [{ text: 'x', sources: [1] }] }]].map((x) => G.listOnlyAnswer(x));
      const no = [[{ title: 'Facts', kind: 'points', points: [{ text: 'x', sources: [1] }] }], [{ title: 'Trends', kind: 'points', points: [{ text: 'x', sources: [1] }] }], [{ title: 'Comparison', kind: 'table', rows: [], differences: [] }], secs('Summary', ['Pricing', 'Launches'])].map((x) => G.listOnlyAnswer(x));
      return (yes.every(Boolean) && !no.some(Boolean)) || { yes, no };
    });
    await check('must not change (30 Dec): a normal answer (no framework or risks list) still gets its detail paragraphs', async () => {
      useFake({ answer: ANSWER, details: [{ heading: 'The 108 Collection', text: D1 }] });
      const a = await ask({ detailed: true });
      return (/#### The 108 Collection/.test(a.summary) && /Hindupur/.test(a.summary)) || a.summary;
    });
    const gstBook = G.sourceBook({ sources: { 'x:1': { title: 'GST order passed', text: 'A GST order was passed.', date: '2026-12-29', module: 'policy' } } });
    const t = (x) => G.checkSummary(x, gstBook, [{ code: 'P1', kind: 'fact', text: 'A GST order was passed', sources: gstBook.nums(['x:1']) }], 'q').text;
    await check('30 Dec: "Our intelligence does not show this yet [1]." (says nothing) is taken out; "the available extract" -> "our intelligence"', async () => {
      const a = t('A GST order was passed [1]. Our intelligence does not show this yet [1].');
      const b = t('The revised amount is not visible in the available extract [1].');
      return (a === 'A GST order was passed [1].' && b === 'The revised amount is not visible in our intelligence [1].') || { a, b };
    });
    await check('must not change (30 Dec): "Our intelligence does not show a revised amount for Odisha yet" (says what) stays', async () => {
      const a = t('Our intelligence does not show a revised amount for Odisha yet [1].');
      return a === 'Our intelligence does not show a revised amount for Odisha yet [1].' || a;
    });
  }
  await check('30 Dec: an empty framework heading says "Nothing found" under itself only, not again under "Not found or not done:"', async () => {
    useFake({ answer: ANSWER, details: [] });
    const run = listRun();
    run.results.s2 = { capability: 'summarise', status: 'done', output: { findings: [{ heading: 'Political', text: 'Berger is considering a 2-3% price increase in January.', sources: ['n3'] }], empty_headings: ['Economic'] } };
    run.results.v1 = { capability: 'validate_evidence', status: 'done', output: { status: 'partial', limitations: ['no news found for Economic', 'no news found for Kenya (comparison side)'] } };
    const a = await answerer.generateAnswer(run, { tasks: [...wf.tasks, { id: 's2', capability: 'summarise' }, { id: 'v1', capability: 'validate_evidence', inputs: { findings: ['s1.output', 's2.output'] } }] }, und, { request_id: 'r', original_query: und.question_text }, { save: false, detailed: true });
    const all = JSON.stringify(a);
    const under = (a.sections || []).some((x) => (x.empty_headings || []).includes('Economic'));
    // the heading still says it; the bottom list does not say it again; another limit is still shown (must not change)
    return (under && !(a.limits || []).some((l) => /Nothing found in our intelligence for Economic/.test(l)) && (a.limits || []).some((l) => /Kenya/.test(l))) || { under, limits: a.limits, len: all.length };
  });
  await check('31 Dec: when the evidence check reads the gaps result AND the ideas, the answer shows "Gaps and unmet needs" first, then "Opportunities (ideas to test)", and still adds its detail paragraphs', async () => {
    useFake({ answer: ANSWER, details: [D1, D2] });
    const run = listRun();
    run.results.g1 = { capability: 'identify_gaps', status: 'done', output: { findings: [{ text: 'Premium zero VOC interiors are still rare in mid-priced ranges', kind: 'interpretation', sources: ['n2'] }] } };
    run.results.o1 = { capability: 'discover_opportunities', status: 'done', output: { findings: [{ text: 'Test a mid-priced zero VOC range', why: 'Premium zero VOC interiors are still rare', kind: 'hypothesis', sources: ['n2'] }] } };
    run.results.v1 = { capability: 'validate_evidence', status: 'done', output: { status: 'sufficient', limitations: [] } };
    const wf2 = { tasks: [...wf.tasks, { id: 'g1', capability: 'identify_gaps' }, { id: 'o1', capability: 'discover_opportunities' }, { id: 'v1', capability: 'validate_evidence', inputs: { findings: ['g1.output', 'o1.output'] } }] };
    const a = await answerer.generateAnswer(run, wf2, und, { request_id: 'r', original_query: und.question_text }, { save: false, detailed: true });
    const titles = (a.sections || []).map((x) => x.title);
    const gi = titles.indexOf('Gaps and unmet needs');
    const oi = titles.indexOf('Opportunities (ideas to test)');
    return (gi >= 0 && oi > gi && asked.length >= 2) || { titles, asked: asked.length };
  });
  // 31 Dec (Sneha, gaps answer: "Our intelligence points to ..." on every gap line; ideas "Based on <a gap not shown>")
  const gapsRun = (gapTexts, ideaWhys, withGaps = true) => {
    const run = listRun();
    if (withGaps) run.results.g1 = { capability: 'identify_gaps', status: 'done', output: { findings: gapTexts.map((t) => ({ text: t, kind: 'interpretation', sources: ['n2'] })) } };
    run.results.o1 = { capability: 'discover_opportunities', status: 'done', output: { findings: ideaWhys.map((w, k) => ({ text: `Idea number ${k + 1} to test`, why: w, kind: 'hypothesis', sources: ['n3'] })) } };
    run.results.v1 = { capability: 'validate_evidence', status: 'done', output: { status: 'sufficient', limitations: [] } };
    const f = withGaps ? ['g1.output', 'o1.output'] : ['o1.output'];
    return answerer.generateAnswer(run, { tasks: [...wf.tasks, { id: 'g1', capability: 'identify_gaps' }, { id: 'o1', capability: 'discover_opportunities' }, { id: 'v1', capability: 'validate_evidence', inputs: { findings: f } }] }, und, { request_id: 'r', original_query: und.question_text }, { save: false, detailed: true });
  };
  const partOf = (a, title) => (a.sections || []).find((x) => x.title === title) || { points: [] };
  await check('31 Dec: a point does not start with "Our intelligence points to / suggests / shows that"; the rest starts with a capital; a point with those words later, or "Our intelligence has ...", is not changed', async () => {
    useFake({ answer: ANSWER, details: [] });
    const a = await gapsRun(['Our intelligence points to unmet demand for premium zero VOC paints.', 'Our intelligence suggests a gap in counterfeit control.', 'Rural demand improved, our intelligence points to more.', 'Our intelligence has nothing on rural tinting.'], ['Based on rural demand; dealers expand']);
    const t = partOf(a, 'Gaps and unmet needs').points.map((p) => p.text);
    return (t[0] === 'Unmet demand for premium zero VOC paints.' && t[1] === 'A gap in counterfeit control.' && t[2] === 'Rural demand improved, our intelligence points to more.' && t[3] === 'Our intelligence has nothing on rural tinting.') || t;
  });
  await check('31 Dec: with a gaps part shown, an idea "Based on <gap not shown>; <rest>" keeps only the rest; a gap that IS shown, no rest, or no gap named stays as it is', async () => {
    useFake({ answer: ANSWER, details: [] });
    const a = await gapsRun(['Unmet demand for premium decorative paints.', 'A gap in reliable painting service execution.'], [
      'Based on Infrastructure coatings demand gap; contractors show repeated project wins',
      'Based on Premium decorative demand gap; launches show the shift',
      'Based on Service execution quality gap; a consumer panel penalty shows it',
      'Based on Infrastructure coatings demand gap',
      'Based on rising EV demand; plants expand']);
    const w = partOf(a, 'Opportunities (ideas to test)').points.map((p) => p.why);
    return (w[0] === 'Contractors show repeated project wins' && /^Based on Premium decorative demand gap;/.test(w[1]) && /^Based on Service execution quality gap;/.test(w[2])
      && w[3] === 'Based on Infrastructure coatings demand gap' && w[4] === 'Based on rising EV demand; plants expand') || w;
  });
  await check('must not change (31 Dec): with NO gaps part shown ("latest opportunities"), every idea reason stays as it is', async () => {
    useFake({ answer: ANSWER, details: [] });
    const a = await gapsRun([], ['Based on Infrastructure coatings demand gap; contractors show repeated project wins'], false);
    const w = partOf(a, 'Opportunities (ideas to test)').points.map((p) => p.why);
    return w[0] === 'Based on Infrastructure coatings demand gap; contractors show repeated project wins' || w;
  });
  const ga = require('../modules/dynamicRag/generateAnswer');
  await check('first sentence cut, the next one says "these ... categories" later in the sentence: left out (paint "Premium product demand")', async () => {
    const res = da.checkDetails([{ heading: 'Premium product demand', text: 'Demand is moving toward premium, functional and sustainable products such as texture finishes [9][11]. For Asian Paints, the future market may reward stronger offerings in these higher-value categories [9][11].' }],
      ok, TOP, ['Demand is moving toward premium, functional and sustainable products such as texture finishes.']);
    return (res.paragraphs.length === 0 && res.problems.some((x) => /next one points back to it/.test(x))) || res;
  });
  await check('must not change: first sentence cut, "such as" and "this year" later in the next sentence are fine', async () => {
    const res = da.checkDetails([{ heading: 'Premium product demand', text: 'India’s paints market is expected to expand from Rs. 93,094 crore in 2025 to Rs. 1,45,782 crore by 2030, giving Asian Paints a sizable growth runway [1]. Berger launched premium lines such as Kolor Plus and Luxol Metallics this year [14].' }],
      ok, TOP, []);
    return (res.paragraphs.length === 1 && /Kolor Plus/.test(res.paragraphs[0])) || res;
  });
  await check('checkSummary: "Pvt. Ltd.," (the news writes "Pvt. Ltd") is not cut into two sentences', async () => {
    const book2 = ga.sourceBook({ sources: { 'sustainability:s': { module: 'sustainability', title: 'Asian Paints ESG rating rises after SES assessment', text: 'SES ESG Research Pvt. Ltd raised the score to 76.8 from 74.1.', url: 'u', date: '2026-07-28' } } });
    const pts = [{ text: 'SES ESG Research raised the Asian Paints score to 76.8 from 74.1', sources: book2.nums(['sustainability:s']) }];
    const r = ga.checkSummary('Asian Paints got a higher ESG rating from SES ESG Research Pvt. Ltd., with the score rising to 76.8 from 74.1 [1].', book2, pts, 'latest ESG alerts');
    return (r.ok && /Pvt\. Ltd\., with the score rising/.test(r.text) && !/Pvt \[/.test(r.text)) || r;
  });
  await check('must not change: a real sentence end before a word with a comma is still split', async () => {
    const book2 = ga.sourceBook({ sources: { 'sustainability:s': { module: 'sustainability', title: 'Asian Paints ESG rating rises', text: 'The score rose to 76.8.', url: 'u', date: '2026-07-28' } } });
    const pts = [{ text: 'The Asian Paints ESG score rose to 76.8', sources: book2.nums(['sustainability:s']) }];
    const r = ga.checkSummary('The Asian Paints ESG score rose to 76.8 [1]. However, rivals plan 40 new plants.', book2, pts, 'latest ESG alerts');
    return (/76\.8 \[1\]\.$/.test(r.text) && !/40 new plants/.test(r.text)) || r;
  });

  await check('checkSummary: "November. The" written in the news does not glue two sentences (each gets its own check and sources)', async () => {
    const book2 = ga.sourceBook({ sources: { 'competitor:i': { module: 'competitor', title: 'Indigo Paints takes Q3 price increase, second due in third week of November', text: 'Indigo took one Q3 increase by 2 November, second due in the third week of November. The reports say nearly every major decorative paints company is raising prices.', url: 'u', date: '2026-11-02' } } });
    const pts = [{ text: 'Indigo Paints took one Q3 price increase by 2 November, second due in the third week of November', sources: book2.nums(['competitor:i']) }];
    const r = ga.checkSummary('Indigo Paints took one Q3 price increase by 2 November, with a second due in the third week of November. The reports say nearly every major company was raising prices [1].', book2, pts, 'competitor price increases');
    return (/November \[1\]\. The reports/.test(r.text)) || r;
  });
  await check('must not change: "Dr. Groot", "Pvt. Ltd" and "U.S. Steel" written in the news still stay one sentence', async () => {
    const book2 = ga.sourceBook({ sources: { 'competitor:u': { module: 'competitor', title: 'U.S. Steel and Dr. Groot', text: 'U.S. Steel signed with Dr. Groot and SES Pvt. Ltd on coatings, i.e. Berger rivals.', url: 'u', date: '2026-11-02' } } });
    const pts = [{ text: 'U.S. Steel signed a coatings deal with Dr. Groot and SES Pvt. Ltd', sources: book2.nums(['competitor:u']) }];
    const r = ga.checkSummary('A deal tied U.S. Steel to Dr. Groot and SES Pvt. Ltd on coatings, i.e. Berger rivals [1].', book2, pts, 'coatings deals');
    return (r.ok && /U\.S\. Steel to Dr\. Groot and SES Pvt\. Ltd on coatings, i\.e\. Berger rivals \[1\]\.$/.test(r.text)) || r;
  });
  await check('a "No important gap was found" sentence is a no-gap line; other "No ..." sentences are not', async () => {
    const a = da.withoutNoGapLines('Competitors raised prices [1]. No important gap was found in the supplied information [1][2].');
    const b = da.withoutNoGapLines('Competitors raised prices [1]. No new plants were announced in November [2].');
    const c = da.withoutNoGapLines('Competitors raised prices [1]. No significant gaps were identified [2].');
    return (a === 'Competitors raised prices [1].' && /No new plants/.test(b) && c === 'Competitors raised prices [1].') || { a, b, c };
  });

  await check('a sentence about "the available points" / "the supplied information" is left out; normal sentences stay', async () => {
    const a = da.withoutNoGapLines('Indigo took a Q3 increase [4]. No specific increase amount was found for Indigo Paints in the available points [2][4].');
    const b = da.withoutNoGapLines('Indigo took a Q3 increase [4]. Points of sale grew to 20,000 outlets, with more information on dealers given in the report [12].');
    const c = da.withoutNoGapLines('JSW Dulux raised prices [8]. No product-category detail was found for Birla Opus Paints or Indigo Paints in the points provided [2][7].');
    return (a === 'Indigo took a Q3 increase [4].' && /20,000 outlets/.test(b) && c === 'JSW Dulux raised prices [8].') || { a, b, c };
  });
  await check('first sentence cut, the next one says "that month": left out ("Indigo timing" on the dashboard)', async () => {
    const res = da.checkDetails([{ heading: 'Indigo timing', text: 'Indigo Paints took one Q3 price increase by 2 November, with a second due in the third week of November [4]. The reporting said Indigo and nearly every major Indian decorative paints company were raising prices again that month [5][15]. No specific increase amount was found for Indigo Paints in the available points [2][4].' }],
      ok, 'Competitors are pushing prices up [1].', ['Indigo Paints took one Q3 price increase by 2 November, with a second due in the third week of November.']);
    return (res.paragraphs.length === 0 && res.problems.some((x) => /next one points back to it/.test(x))) || res;
  });

  // 21 Dec: a day written with its month name is the source's own date
  const book = { item: (n) => ({ 1: { title: 'Asian Paints keeps ESG score at 71', text: 'retained a score of 71', date: '2026-09-03' }, 2: { title: 'X', text: 'y', date: '2026-11-17' } })[n] };
  await check('numbersIn: "3 September 2026" / "September 3" match the source date 2026-09-03', async () => {
    const a = ga.numbersIn('Asian Paints disclosed on 3 September 2026 that it kept a score of 71 [1].', [1], book, [], '');
    const b = ga.numbersIn('On September 3, 2026, Asian Paints kept its score at 71 [1].', [1], book, [], '');
    const c = ga.numbersIn('On the 3rd of Sep. 2026 the score stayed 71 [1].', [1], book, [], '');
    return (!a.length && !b.length && !c.length) || { a, b, c };
  });
  await check('must not change: numbers that are not the source date are still caught', async () => {
    const a = ga.numbersIn('Asian Paints kept a score of 3 [1].', [1], book, [], '');
    const b = ga.numbersIn('On 4 September 2026 it kept 71 [1].', [1], book, [], '');
    const c = ga.numbersIn('On 13 September 2026 it kept 71 [1].', [1], book, [], '');
    const d = ga.numbersIn('On 3 September 2025 it kept 71 [1].', [1], book, [], '');
    const e = ga.numbersIn('On 3 September 2026 it rose [2].', [2], book, [], '');
    const f = ga.numbersIn('Score 71 since 30 September 2026 [1].', [1], book, [], '');
    const g = ga.numbersIn('Score 71 since September 30, 2026 [1].', [1], book, [], '');
    return (a.join() === '3' && b.join() === '4' && c.join() === '13' && d.join() === '2025' && e.join() === '3' && f.join() === '30' && g.join() === '30') || { a, b, c, d, e, f, g };
  });

  // 23 Dec (Sneha, dashboard): a paragraph that says itself it is not what was asked is left out whole
  const pass2 = (t) => ({ ok: true, problems: [], text: t });
  await check('23 Dec: "... rather than a newly appointed CFO announcement" / "does not provide a direct FMCG industry update" -> the WHOLE paragraph is left out', async () => {
    const res = da.checkDetails([
      { heading: 'Shalimar finance chief', text: 'Shalimar Paints appointed Souvik Sengupta as CFO from 18 December 2026 [4].' },
      { heading: 'Berger CFO reference', text: 'Berger Paints records Mr Kaushik Ghosh as CFO signing the certificate [1]. This is a statutory certification reference rather than a newly appointed CFO announcement [1].' },
      { heading: 'Paints and FMCG experience', text: 'Abhijit Roy has worked in marketing across the Paints and FMCG sectors [4]. This points to crossover, but it does not provide a direct FMCG industry update [4].' },
    ], pass2, 'Newly appointed CFOs include Souvik Sengupta [4].', [], 'Who are newly appointed CFOs');
    return (res.paragraphs.length === 1 && /Souvik/.test(res.paragraphs[0]) && res.problems.filter((x) => /says itself it is not what was asked/.test(x)).length === 2) || res;
  });
  await check('must not change (23 Dec): "rather than discounts", "rather than a new product launch", "a new appointment", "does not provide a figure" stay', async () => {
    const res = da.checkDetails([
      { heading: 'Pricing choice', text: 'Berger focused on price increases rather than discounts [1]. Berger chose price increases rather than a new product launch this quarter [1].' },
      { heading: 'New finance chief', text: 'Shalimar named Souvik Sengupta CFO, a new appointment effective 18 December [4]. The report does not provide a figure for 2027 [4].' },
    ], pass2, 'Answer [1].', [], 'What are competitors doing on pricing?');
    return (res.paragraphs.length === 2 && !res.problems.some((x) => /says itself/.test(x))) || res;
  });

  // 24 Dec (Sneha, dashboard): the same off-question line in the SUMMARY is taken out (never the first sentence)
  await check('24 Dec: summary "... the CFO certificate, not a new appointment" is taken out, the first sentence stays', async () => {
    const t = 'The newly appointed CFOs are Ritesh Bhansali and Souvik Sengupta [3][5]. JSW Dulux named Bhansali from 15 December [3]. Berger Paints annual report instead shows Kaushik Ghosh as CFO signing the CEO/CFO certificate, not a new appointment [1].';
    const r = da.withoutOffQuestion(t);
    const p = da.checkDetails([{ heading: 'Berger CFO', text: 'Berger records Kaushik Ghosh as CFO signing the certificate, not a new appointment [1].' }], pass2, 'Answer [1].', [], 'Who are newly appointed CFOs');
    return (r.out.length === 1 && /Kaushik/.test(r.out[0]) && /^The newly appointed/.test(r.text) && /Bhansali from 15/.test(r.text) && !/Kaushik/.test(r.text) && p.paragraphs.length === 0) || { r, p };
  });
  await check('must not change (24 Dec): first sentence never taken out; ", not a new product", ", not a decline", "a new appointment" stay', async () => {
    const t1 = 'This is not an update on the auto industry [1]. Tata Motors plans a plant [2].';
    const t2 = 'Berger launched a range, not a new product line [1]. Sales rose, not a decline [2]. Shalimar named Souvik Sengupta CFO, a new appointment from 18 December [4].';
    const a = da.withoutOffQuestion(t1); const b = da.withoutOffQuestion(t2);
    return (a.text === t1 && !a.out.length && b.text === t2 && !b.out.length) || { a, b };
  });

  await check('24 Dec: "The provided point does not name the incoming CFO" (ONE point) is the chat\'s inside wording and is taken out', async () => {
    const t = 'A Minnetonka coatings maker named four senior leaders, including a finance chief [5]. The provided point does not name the incoming chief financial officer [5].';
    const r = da.withoutNoGapLines(t);
    return (/Minnetonka/.test(r) && !/provided point/.test(r)) || r;
  });
  await check('29 Dec (Sneha, AP revenue): "the provided figures do not give a quarterly revenue number" (and numbers / sources) is inside wording and is taken out', async () => {
    const t = 'Asian Paints reported revenue of 30,769.48 crore in 2025-26 [1]. A separate broker report covers Q3FY26 performance, but the provided figures do not give a quarterly revenue number [4]. The supplied numbers do not show the margin [2]. The provided sources do not name the buyer [3].';
    const r = da.withoutNoGapLines(t);
    return (/30,769\.48/.test(r) && !/provided figures|supplied numbers|provided sources/.test(r)) || r;
  });
  await check('29 Dec (Sneha: only "our intelligence"): "in the provided documents" / "the supplied documents" (inside wording) is taken out; a company that "provided documents to SEBI" stays', async () => {
    const t = 'Asian Paints reported revenue of 30,769.48 crore in 2025-26 [1]. No margin figure is given in the provided documents [2]. The supplied documents do not name the buyer [3]. Berger provided documents to SEBI in its filing [4].';
    const r = da.withoutNoGapLines(t);
    return (/30,769\.48/.test(r) && !/provided documents \[|supplied documents/.test(r) && /provided documents to SEBI/.test(r)) || r;
  });
  await check('29 Dec (Sneha, dashboard): a paragraph that ONLY says what our intelligence does not have is left out (revenue "Quarterly coverage note", compare "Financials and margin pressure"); the other paragraphs stay', async () => {
    const details = [
      { heading: 'Decorative revenue share', text: 'Decorative and Home décor generated 30,830.4 crore and accounted for 86.8% of revenue [1].' },
      { heading: 'Quarterly coverage note', text: 'Our intelligence also notes a quarterly revenue figure covering Q3FY26, but does not provide the amount here [2].' },
      { heading: 'Financials and margin pressure', text: 'Our intelligence does not show comparable Asian Paints quarterly financials here, so direct quarterly financial comparison is limited [2].' },
    ];
    const r = da.checkDetails(details, (t) => ({ ok: true, problems: [], text: t }), 'Asian Paints revenue rose [1].', [], 'revenue of Asian paints');
    return (r.paragraphs.length === 1 && /86\.8%/.test(r.paragraphs[0]) && r.problems.filter((p) => /only says what our intelligence does not have/.test(p)).length === 2) || r;
  });
  await check('must not change (29 Dec): a paragraph with a real fact AND an "our intelligence does not ..." sentence stays whole; a sentence that names our intelligence with a fact is not a gap line', async () => {
    const details = [{ heading: 'Prices', text: 'Berger raised prices by 3-4% across products [1]. Our intelligence does not show the Asian Paints price change [2].' }];
    const r = da.checkDetails(details, (t) => ({ ok: true, problems: [], text: t }), 'Prices rose [1].', [], 'prices');
    return (r.paragraphs.length === 1 && /3-4%/.test(r.paragraphs[0]) && /does not show/.test(r.paragraphs[0]) && !da.onlyNotInIntelligence('Our intelligence shows Berger raised prices by 3-4% [1].') && da.onlyNotInIntelligence("Our intelligence doesn't give the amount [2].")) || r;
  });
  await check('must not change (29 Dec): "Berger provided figures for FY27", "the company provided numbers to SEBI" (no "the" before provided) stay', async () => {
    const t = 'Berger provided figures for FY27 guidance [1]. The company provided numbers to SEBI in its filing [2].';
    const r = da.withoutNoGapLines(t);
    return (/provided figures for FY27/.test(r) && /provided numbers to SEBI/.test(r)) || r;
  });
  await check('must not change (24 Dec): "provided a point", "the supplied paint", "the provided guidance" stay', async () => {
    const t = 'The CFO provided a point of view on margins [1]. The supplied paint met the lead limit [2]. Berger kept the provided guidance for FY27 [3].';
    const r = da.withoutNoGapLines(t);
    return r === t || r;
  });

  await check('24 Dec: with the QUESTION\'s words ("networks"): "rather than a newly launched research network" / "does not name a newly launched ... network" paragraphs are left out', async () => {
    const Q = 'Which sustainable coatings research networks launched recently?';
    const res = da.checkDetails([
      { heading: 'Research focus', text: 'The network acts as a national hub for coatings research [2].' },
      { heading: 'Related UK programme', text: 'The BCF marked 30 years of Coatings Care [7]. This is an established sustainability programme rather than a newly launched research network [7].' },
      { heading: 'Asian Paints context', text: 'Asian Paints runs a Journal Club [6]. The report does not name a recently launched sustainable coatings research network [6].' },
    ], pass2, 'The UK launched S4SF Network+ [2].', [], Q);
    const sum = da.withoutOffQuestion('The UK launched S4SF Network+ [2]. Coatings Care is a programme rather than a newly launched research network [7]. These developments show sector work, but they are not described as newly launched research networks [8].', Q);
    return (res.paragraphs.length === 1 && /national hub/.test(res.paragraphs[0]) && sum.out.length === 2) || { p: res.paragraphs, sum };
  });
  await check('must not change (24 Dec): no "new / direct / specific" word -> stays ("a platform rather than a paint company"); a word not in the question stays', async () => {
    const a = da.checkDetails([{ heading: 'New identity', text: 'Shalimar is becoming a building platform rather than a traditional paint company [3].' }], pass2, 'Answer [1].', [], 'What is happening with Shalimar Paints?');
    const b = da.withoutOffQuestion('Answer [1]. Berger chose price rises rather than a new colour range [2].', 'Is Berger Paints raising its prices?');
    return (a.paragraphs.length === 1 && !b.out.length) || { a: a.paragraphs, b };
  });

  await check('24 Dec (dashboard): first sentence cut, the rest is only "The project links brand activity ..." (no name) -> the paragraph is left out', async () => {
    const shown = ['JSW Dulux used its Lets Colour initiative to revitalise the Kundu Bari in Kolkata [9].'];
    const res = da.checkDetails([{ heading: 'Heritage exterior project', text: 'JSW Dulux used its Lets Colour initiative to revitalise the Kundu Bari in Kolkata [9]. The project links brand activity with heritage restoration and exterior paint use [9].' }], pass2, 'JSW Dulux launched Eonix [6].', shown, 'What has JSW Dulux launched recently?');
    return res.paragraphs.length === 0 || res.paragraphs;
  });
  await check('must not change (24 Dec): first sentence cut but the next starts with a name ("The RBI raised ...") -> stays; first sentence kept -> "The project ..." stays', async () => {
    const shown = ['Rates went up in early December [1].'];
    const a = da.checkDetails([{ heading: 'Rate move', text: 'Rates went up in early December [1]. The RBI raised the repo rate to 6 per cent [1].' }], pass2, 'Answer [1].', shown, 'What did RBI do with the repo rate?');
    const b = da.checkDetails([{ heading: 'Heritage project', text: 'JSW Dulux repainted the Kundu Bari in Kolkata [9]. The project links brand activity with heritage restoration [9].' }], pass2, 'Answer [1].', [], 'What has JSW Dulux launched recently?');
    return (a.paragraphs.length === 1 && /RBI raised/.test(a.paragraphs[0]) && b.paragraphs.length === 1 && /The project/.test(b.paragraphs[0])) || { a: a.paragraphs, b: b.paragraphs };
  });
  await check('24 Dec (dashboard, again): first sentence cut, the rest is "The activation links ... in Eastern India" (a name later) -> still left out', async () => {
    const shown = ['JSW Dulux used its Lets Colour initiative to revitalise the Kundu Bari in Kolkata [8].'];
    const res = da.checkDetails([{ heading: 'Heritage activation', text: 'JSW Dulux used its Lets Colour initiative to revitalise the Kundu Bari in Kolkata [8]. The activation links exterior paint use with culture and festive visibility in Eastern India [8].' }], pass2, 'JSW Dulux launched Eonix [5].', shown, 'What has JSW Dulux launched recently?');
    return res.paragraphs.length === 0 || res.paragraphs;
  });
  await check('24 Dec (dashboard): "they do not report the launch of a new external sustainable coatings research network" -> left out', async () => {
    const Q = 'Which sustainable coatings research networks launched recently?';
    const res = da.checkDetails([{ heading: 'Indian ecosystem context', text: 'Asian Paints runs a Journal Club [6]. These items show internal innovation, but they do not report the launch of a new external sustainable coatings research network [5][6].' }], pass2, 'The UK launched S4SF Network+ [2].', [], Q);
    return res.paragraphs.length === 0 || res.paragraphs;
  });

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
