/**
 * scripts/checkStarterQuestions.js
 *
 * Live check of the DI chat's Question Library for one client (real database
 * and AI, no screen).
 *
 *   node scripts/checkStarterQuestions.js <clientId>          make a new library set from the latest news and SHOW it (kept + refused, nothing saved)
 *   node scripts/checkStarterQuestions.js <clientId> --save   the same, and SAVE it (the screen shows it from then on)
 *   node scripts/checkStarterQuestions.js <clientId> --list   only show what the screen gets now (library and home)
 *   (on the VPS: docker compose exec app node scripts/checkStarterQuestions.js <clientId> ...)
 */

'use strict';

require('dotenv').config();
const crypto = require('crypto');
const { starterQuestions, AREAS } = require('../modules/dynamicRag/starterQuestions');
const { makeSet } = require('../modules/dynamicRag/libraryQuestions');

function show(title, list) {
  console.log(`\n${title}: ${list.length}`);
  list.forEach((q, i) => console.log(`  ${String(i + 1).padStart(2)}. [${q.category}] ${q.question}`));
}

async function main() {
  const clientId = process.argv[2];
  const flags = process.argv.slice(3);
  if (!clientId) { console.log('Use: node scripts/checkStarterQuestions.js <clientId> [--save | --list]'); process.exit(1); }
  if (flags.includes('--list')) {
    show('Library (what the screen gets now)', await starterQuestions(clientId, 'library'));
    show('Home', await starterQuestions(clientId, 'home'));
    process.exit(0);
  }
  console.log('Making a new library set from the latest news (AI calls)...');
  const made = await makeSet(clientId, AREAS, Date.now());
  console.log(`\n${made.why}`);
  show('Kept', made.kept);
  console.log(`\nRefused: ${made.checked.filter((c) => !c.kept).length}`);
  made.checked.filter((c) => !c.kept).forEach((c) => console.log(`  - ${c.q}\n      why: ${c.why}`));
  if (flags.includes('--save') && made.kept.length) {
    const { createClient } = require('@supabase/supabase-js');
    const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY);
    const batchId = crypto.randomUUID();
    const { error } = await supabase.from('dr_library_questions').insert(made.kept.map((r, i) => ({ ...r, client_id: clientId, batch_id: batchId, sort_order: i })));
    if (error) throw new Error(error.message);
    await supabase.from('dr_library_questions').delete().eq('client_id', clientId).neq('batch_id', batchId);
    console.log(`\nSaved ${made.kept.length} questions: the screen shows them now.`);
  }
  process.exit(0);
}

main().catch((e) => { console.error(e); process.exit(1); });
