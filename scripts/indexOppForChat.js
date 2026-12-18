/**
 * scripts/indexOppForChat.js
 *
 * Find Opportunities signals that are ALREADY saved -> the DI chat's search, the same way as the other modules
 * (article rewritten by the AI with article_synthesis_v1, cut into 300-word pieces, written to Qdrant).
 * Run once after DR_OPP_IN_CHAT=on. New OPP runs do this by themselves afterwards.
 *
 *   node scripts/indexOppForChat.js <clientId>           signals with no rewritten text yet: their article is read
 *                                                        again from Exa (by link, ~1 Exa read per 10 links), rewritten
 *                                                        (1 AI call each), saved and written to the search
 *   node scripts/indexOppForChat.js <clientId> --again   also writes again the signals already rewritten
 *                                                        (their saved text: no Exa, no AI)
 *   (on the server:  docker compose exec app node scripts/indexOppForChat.js <clientId>)
 *
 * Safe to run again: a signal's old pieces are removed before its new pieces are written.
 */
require('dotenv').config();
const { indexForChat } = require('../modules/findOpportunities/oppChatIndex');

(async () => {
  const clientId = process.argv[2];
  if (!/^[0-9a-f-]{36}$/i.test(String(clientId || ''))) {
    console.log('Usage: node scripts/indexOppForChat.js <clientId> [--again]');
    process.exit(1);
  }
  const again = process.argv.includes('--again');
  const r = await indexForChat(clientId, { refetch: true, again });
  if (!r.on) {
    console.log('DR_OPP_IN_CHAT is not on in .env - nothing written.');
    process.exit(1);
  }
  console.log(`Find Opportunities signals: ${r.signals} | written to the chat search: ${r.written} (${r.pieces} pieces) | rewritten by the AI: ${r.rewritten} | summary only (no article text): ${r.fallbackSummary} | failed: ${r.failed}`);
  process.exit(r.failed ? 1 : 0);
})().catch((e) => {
  console.error('FAILED:', e.message);
  process.exit(1);
});
