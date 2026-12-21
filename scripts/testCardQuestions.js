/**
 * scripts/testCardQuestions.js
 *
 * The checks and the pick of the "Explore Decision Intelligence" questions on a
 * card (modules/cardQuestions.js pickQuestions), without database or AI.
 *   node scripts/testCardQuestions.js
 */
require('dotenv').config();
const cq = require('../modules/cardQuestions');

let passed = 0; let failed = 0;
function ok(cond, name, detail) {
  if (cond) { passed++; console.log(`  ✓ ${name}`); } else { failed++; console.log(`  ✗ ${name}${detail !== undefined ? ` -> ${JSON.stringify(detail)}` : ''}`); }
}

const card = { title: 'Customs tribunal rules on duty for Chinese silicone sealants', summary: 'An Indian customs tribunal ruled on duty exemption conditions for sealant imports.' };
const client = 'Asian Paints';
const news = (count, best = 0.7) => ({ count, best });

console.log('\nThe card\'s own news counts (14 Dec)');
ok(cq.CARD_Q_MIN_ALL_NEWS === 1, 'one close news item is enough, the card\'s own included', cq.CARD_Q_MIN_ALL_NEWS);
let r = cq.pickQuestions([
  { q: 'What did India\'s customs tribunal rule on Chinese silicone sealants?', about: 0.81, news: news(1, 0.75) },
  { q: 'Which importers of sealants face higher costs after the ruling?', about: 0.74, news: news(1, 0.61) },
  { q: 'Which customs exemption conditions were disputed in the sealants case?', about: 0.69, news: news(0, 0) },
], card, client);
ok(r.questions.length === 2, 'a card with only its own article now gets questions (it showed nothing before)', r.checked);
const why = (q) => (r.checked.find((c) => c.q === q) || {}).why || '';
ok(/only 0 close news/.test(why('Which customs exemption conditions were disputed in the sealants case?')), 'a question no news answers is still dropped', r.checked);

console.log('\nThe card\'s own article below the general bar (14 Dec VPS: 0.545 < 0.6)');
ok(cq.CARD_Q_OWN_MIN_SCORE === 0.45 && cq.CARD_Q_OWN_MIN_SCORE < cq.CARD_Q_MIN_SCORE, 'the own-news bar is lower than the general bar', [cq.CARD_Q_OWN_MIN_SCORE, cq.CARD_Q_MIN_SCORE]);
r = cq.pickQuestions([
  { q: 'What did the customs tribunal rule on Chinese silicone sealants?', about: 0.81, news: news(0, 0), own: 0.545 },
  { q: 'Which sealant importers lost their duty exemption claims?', about: 0.7, news: news(0, 0), own: 0.40 },
], card, client);
ok(r.questions.join() === 'What did the customs tribunal rule on Chinese silicone sealants?', 'own article at 0.545 counts; own article at 0.40 does not', r.checked);
r = cq.pickQuestions([{ q: 'What did the customs tribunal rule on Chinese silicone sealants?', about: 0.81, news: news(0, 0), own: 0.545 }], card, client);
ok(r.checked[0].count === 1 && Math.abs(r.checked[0].best - 0.545) < 1e-9, 'counted once, its closeness used to rank', r.checked);
r = cq.pickQuestions([{ q: 'What did the customs tribunal rule on Chinese silicone sealants?', about: 0.81, news: news(1, 0.7), own: 0.7 }], card, client);
ok(r.checked[0].count === 1, 'own article above the general bar is not counted twice', r.checked);
r = cq.pickQuestions([{ q: 'Which rules changed for coatings exports to Kenya last year?', about: 0.2, news: news(0, 0), own: 0.9 }], card, client);
ok(/not about this card/.test(r.checked[0].why), 'a question not about the card is dropped even with a close own article', r.checked);

console.log('\nThe other checks stay');
r = cq.pickQuestions([
  { q: 'Which rules changed for coatings exports to Kenya last year?', about: 0.2, news: news(3) },
  { q: 'What does the sealants ruling mean for Asian Paints?', about: 0.7, news: news(3) },
  { q: 'Sealants?', about: 0.9, news: news(3) },
  { q: 'Which importers are affected by the sealant duty ruling in India?', about: 0.7, news: news(3) },
], card, client);
const why2 = (q) => (r.checked.find((c) => c.q === q) || {}).why || '';
ok(/not about this card/.test(why2('Which rules changed for coatings exports to Kenya last year?')), 'a question not about the card is dropped', r.checked);
ok(/names our own client/.test(why2('What does the sealants ruling mean for Asian Paints?')), 'a question naming our own client is dropped (as before)', r.checked);
ok(/not a full question/.test(why2('Sealants?')), 'not a full question is dropped', r.checked);
ok(r.questions.join() === 'Which importers are affected by the sealant duty ruling in India?', 'only the question that passes every check is kept', r.questions);

console.log('\nThe best 2');
r = cq.pickQuestions([
  { q: 'Which sealant importers in India face higher duties now?', about: 0.5, news: news(5, 0.62) },
  { q: 'How are Indian customs rulings changing sealant import costs?', about: 0.8, news: news(2, 0.8) },
  { q: 'Which countries supply most silicone sealants to India?', about: 0.7, news: news(4, 0.7) },
], card, client);
ok(r.questions.join(' | ') === 'How are Indian customs rulings changing sealant import costs? | Which countries supply most silicone sealants to India?', 'the 2 closest to the card and best answered are shown', r.questions);
ok(r.checked.filter((c) => /more than 2 passed/.test(c.why)).length === 1, 'the third is marked "more than 2 passed"');

console.log(`\nCard questions: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
