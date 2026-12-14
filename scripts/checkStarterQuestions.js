/**
 * scripts/checkStarterQuestions.js
 *
 * Live check of the DI chat's suggested questions for one client (real database
 * and AI, no screen). Shows the Question Library list and the home picks, then
 * waits for the background fill (new card questions) and shows the list again.
 *
 *   node scripts/checkStarterQuestions.js <clientId>
 *   (on the VPS: docker compose exec app node scripts/checkStarterQuestions.js <clientId>)
 */

'use strict';

require('dotenv').config();
const { starterQuestions, resetStarterQuestions, fillDone } = require('../modules/dynamicRag/starterQuestions');

function show(title, list) {
  console.log(`\n${title}: ${list.length}`);
  list.forEach((q, i) => console.log(`  ${String(i + 1).padStart(2)}. [${q.category}] ${q.question}\n      from: ${q.title}`));
}

async function main() {
  const clientId = process.argv[2];
  if (!clientId) { console.log('Use: node scripts/checkStarterQuestions.js <clientId>'); process.exit(1); }
  show('Library (now)', await starterQuestions(clientId, 'library'));
  show('Home (now)', await starterQuestions(clientId, 'home'));
  console.log('\nWaiting for the background fill (new questions for cards that have none yet)...');
  await fillDone(clientId);
  resetStarterQuestions();
  show('Library (after the fill)', await starterQuestions(clientId, 'library'));
  await fillDone(clientId);   // a second fill may have started: let it finish before leaving
  process.exit(0);
}

main().catch((e) => { console.error(e); process.exit(1); });
