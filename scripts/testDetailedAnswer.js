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
    useFake({ answer: ANSWER, details: [{ heading: 'The 108 Collection', text: D1 }, { heading: 'Zero VOC interior paints', text: D2 }] });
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

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
