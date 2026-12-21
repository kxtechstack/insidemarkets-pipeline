/**
 * scripts/checkCardNews.js
 *
 * Why does a card question find no close news? Shows the real closeness
 * scores of the news search for one card (no AI call, nothing saved).
 *
 *   node scripts/checkCardNews.js <tab> <card id> ["a question"]
 *     (no question: the card title is used)
 *
 * Prints: the card, its own article ids, the 8 closest news items for the
 * question (any score; the bar is CARD_Q_MIN_SCORE), and the score of the
 * card's OWN articles, also without the module filter (to see whether they
 * are in the search store at all).
 */
require('dotenv').config();
const { QdrantClient } = require('@qdrant/js-client-rest');
const cq = require('../modules/cardQuestions');
const { MODULE_IDS } = require('../modules/similarItems');

const qdrant = new QdrantClient({ url: process.env.QDRANT_URL, apiKey: process.env.QDRANT_API_KEY, checkCompatibility: false, timeout: 20000 });
const COLLECTION = process.env.POLICY_QDRANT_COLLECTION || 'policy_articles';
const titleOf = (p) => String((p && (p.title || p.headline || p.article_title || p.signal_title)) || '').slice(0, 90);

(async () => {
  const [tab, id, ...rest] = process.argv.slice(2);
  if (!tab || !id) { console.error('Use: node scripts/checkCardNews.js <tab> <card id> ["a question"]'); process.exit(1); }
  const card = await cq.readCard(tab, id);
  if (!card) { console.error('Card not found'); process.exit(1); }
  const question = rest.join(' ').trim() || card.title;
  const own = [...card.ownArticles];
  console.log(`Card: ${card.title}\nClient: ${card.clientId}\nOwn article ids (${own.length}): ${own.slice(0, 10).join(', ') || '(none known)'}`);
  console.log(`Question: ${question}\nBar: closeness >= ${cq.CARD_Q_MIN_SCORE}\n`);
  const vector = await cq.embed(question);
  const clientOnly = { key: 'client_id', match: { value: card.clientId } };
  const modules = { key: 'module_id', match: { any: Object.values(MODULE_IDS) } };

  const hits = await qdrant.search(COLLECTION, { vector, limit: 8, with_payload: true, filter: { must: [clientOnly, modules] } });
  console.log('The 8 closest news items (as the check searches):');
  for (const h of hits) {
    const key = String((h.payload && h.payload.article_id) || h.id);
    console.log(`  ${h.score.toFixed(3)} ${h.score >= cq.CARD_Q_MIN_SCORE ? 'CLOSE' : '     '} ${own.includes(key) ? 'OWN ' : '    '} ${titleOf(h.payload)}`);
  }

  if (own.length) {
    console.log('\nThe card\'s own articles in the search store:');
    for (const filter of [{ name: 'with the module filter', must: [clientOnly, modules] }, { name: 'client only (no module filter)', must: [clientOnly] }]) {
      let found = await qdrant.search(COLLECTION, { vector, limit: 10, with_payload: true, filter: { must: [...filter.must, { key: 'article_id', match: { any: own } }] } }).catch(() => []);
      if (!found.length) found = await qdrant.search(COLLECTION, { vector, limit: 10, with_payload: true, filter: { must: [...filter.must, { has_id: own }] } }).catch(() => []);
      console.log(`  ${filter.name}: ${found.length ? '' : 'NOT FOUND'}`);
      for (const h of found) console.log(`    ${h.score.toFixed(3)} module ${h.payload && h.payload.module_id} ${titleOf(h.payload)}`);
    }
  }
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
