/**
 * scripts/testItemText.js
 *
 * 29 Dec (Govind slide 22, "Whats Surventis 2030 targets?"): the answer gave
 * 2 of the 6 targets. The other 4 (raw materials, energy intensity,
 * sustainable sales, supplier audits) sit after letter 600 of every summary,
 * and every news item was cut at 600 letters before an AI job read it.
 * Now the whole summary is kept, and one AI job shares AI_ITEMS_TEXT_BUDGET
 * letters among its news items: few items -> the whole text, 25 items -> 600
 * each (as before, never more letters than before). Documents and SEC items
 * keep their own lengths. No server, no database, no real AI.
 *
 *   node scripts/testItemText.js
 */
'use strict';
require('dotenv').config();
const rw = require('../modules/dynamicRag/runWorkflow');
const cfg = require('../modules/dynamicRag/chatConfig');

let pass = 0; let fail = 0;
function check(name, fn) {
  try {
    const r = fn();
    if (r === true) { pass += 1; console.log(`  ok   ${name}`); } else { fail += 1; console.log(`  FAIL ${name}\n       ${JSON.stringify(r).slice(0, 600)}`); }
  } catch (e) { fail += 1; console.log(`  FAIL ${name}\n       threw: ${e.stack}`); }
}

// the Surventis summary as saved (1,260 letters): targets 3 to 6 come after letter 600
const SURVENTIS = 'Surventis, formerly BASF Coatings, issued its first sustainability report covering the 2025 financial year. The report sets out progress against climate protection, resource efficiency and safer, more sustainable solutions, while reaffirming targets through 2030. The company said it had cut operational greenhouse gas emissions by 45 percent since 2018 and aims for a 50 percent reduction by 2030. More than 70 percent of its global electricity demand now comes from renewable sources, with a goal of exceeding 90 percent by 2030. The specific carbon footprint of purchased raw materials has fallen by 15 percent, against a 20 percent target for 2030. Energy intensity has improved by 26 percent as the company moves toward a 30 percent reduction goal. Surventis also reported that nearly one third of assessed sales came from sustainable solutions, with a target above 35 percent by 2030. It has more than 200 mass-balance products on the market and highlighted a thin-film primer that reduces material use per vehicle. The report was prepared voluntarily under EFRAG\'s VSME framework and followed the company\'s first double materiality assessment. Surventis also plans to assess and audit over 90 percent of high-risk suppliers against ESG criteria by 2030.';
const news = (k, text = SURVENTIS) => ({ source_id: `n${k}`, module: 'sustainability', title: `Surventis report ${k}`, date: '2026-10-15', text });
const textOf = (line) => line.split(' | ').pop().replace(/^.*?\. /, '');

console.log('\n29 Dec: how much of each news text an AI job reads');
check('the setting: summaries are kept whole (2,000 letters), the share is 15,000 letters, 600 to 2,000 per item', () =>
  (cfg.ITEM_TEXT_CHARS === 2000 && cfg.AI_ITEMS_TEXT_BUDGET === 15000 && cfg.AI_ITEM_CHARS === 600 && cfg.AI_ITEM_CHARS_MAX === 2000) || [cfg.ITEM_TEXT_CHARS, cfg.AI_ITEMS_TEXT_BUDGET, cfg.AI_ITEM_CHARS, cfg.AI_ITEM_CHARS_MAX]);
check('the share: 1 to 7 items -> 2,000 each; 10 -> 1,500; 25 -> 600; 40 -> 600 (never under 600)', () => {
  const got = [1, 7, 10, 25, 40].map(rw.newsCharsFor);
  return JSON.stringify(got) === JSON.stringify([2000, 2000, 1500, 600, 600]) || got;
});
check('no count given (an older caller) -> 600, exactly as before', () => rw.newsCharsFor(Infinity) === 600 || rw.newsCharsFor(Infinity));
check('Surventis: 3 news items -> the AI reads the WHOLE summary, with the raw material, energy, sales and supplier targets', () => {
  const n = rw.numbered([news(1), news(2), news(3)], []);
  const lines = n.text.split('\n');
  return (lines.length === 3 && lines.every((l) => textOf(l) === SURVENTIS && /raw materials/.test(l) && /Energy intensity/.test(l) && /35 percent/.test(l) && /high-risk suppliers/.test(l))) || lines.map((l) => textOf(l).length);
});
check('must not change: 25 news items -> each cut at about 600 letters (at a word), as before', () => {
  const items = Array.from({ length: 25 }, (_, k) => news(k));
  const lens = rw.numbered(items, []).text.split('\n').map((l) => textOf(l).length);
  return (lens.every((x) => x <= 601 && x > 500) && !/Energy intensity/.test(rw.numbered(items, []).text)) || lens;
});
check('must not change: uploaded documents and SEC items are not counted as news and keep their own lengths', () => {
  const long = 'x '.repeat(3000);
  const doc = { source_id: 'd1', module: 'custom', title: 'Annual Report · Strategy · page 3', date: null, text: long };
  const sec = { source_id: 's1', module: 'sec', title: '10-K', date: '2026-02-01', text: long };
  const items = [doc, sec, ...Array.from({ length: 24 }, (_, k) => news(k))];
  const lines = rw.numbered(items, []).text.split('\n');
  const newsLen = textOf(lines[2]).length;
  return (textOf(lines[0]).length <= cfg.CUSTOM_ITEM_CHARS + 1 && textOf(lines[0]).length > 600 && textOf(lines[1]).length <= cfg.SEC_ITEM_CHARS + 1 && textOf(lines[1]).length > 600 && newsLen <= 626 && newsLen > 500)
    || { doc: textOf(lines[0]).length, sec: textOf(lines[1]).length, newsLen };
});
check('only NEWS items share the letters: 9 news + 3 documents -> each news gets 15,000 / 9 (about 1,666), not 15,000 / 12', () => {
  const longNews = (k) => news(k, 'word '.repeat(700));
  const doc = (k) => ({ source_id: `d${k}`, module: 'custom', title: `Report · Part ${k} · page ${k}`, date: null, text: 'doc text' });
  const lines = rw.numbered([doc(1), doc(2), doc(3), ...Array.from({ length: 9 }, (_, k) => longNews(k))], []).text.split('\n');
  const len = textOf(lines[3]).length;
  return (len > 1600 && len <= 1667) || len;
});
check('must not change: a short news text is given whole, and earlier findings keep their 400 letters', () => {
  const n = rw.numbered([news(1, 'Short news.')], [{ text: 'f '.repeat(500), sources: ['n1'] }]);
  const lines = n.text.split('\n');
  return (textOf(lines[0]) === 'Short news.' && lines[1].startsWith('[F1] earlier finding:') && lines[1].length < 440) || lines;
});
check('the codes and sources are unchanged: S1.. for the news, F1.. for findings', () => {
  const n = rw.numbered([news(1), news(2)], [{ text: 'a finding', sources: ['n2'] }]);
  return (n.map.get('S1').sources[0] === 'n1' && n.map.get('S2').sources[0] === 'n2' && n.map.get('F1').sources[0] === 'n2') || [...n.map];
});

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
