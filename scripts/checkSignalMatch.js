/**
 * 25 Dec: which of the client's own signals each question is matched to (the
 * "signal asked comes first" rule), with the closeness numbers, so the limits
 * in chatConfig (SIGNAL_MIN_SIM, SIGNAL_GAP, SIGNAL_MARGIN, SIGNAL_KIND_SIM)
 * can be set on real data. Uses the database and the LOCAL search model only:
 * no AI call, no credit.
 *
 * Run: node scripts/checkSignalMatch.js [client_id]
 */
require('dotenv').config();
const runner = require('../modules/dynamicRag/runWorkflow');
const cfg = require('../modules/dynamicRag/chatConfig');

const CLIENT = process.argv[2] || '95ad0a1f-9048-4b60-80d7-db019b5d954b';
const QUESTIONS = [
  ['latest funding news'], ['any private equity deals recently?', ['private equity']], ['latest inflation updates'],
  ['What did RBI do with the repo rate?'], ['latest policy updates'], ['give me latest leads'],
  ['what opportunities or leads i have for today'], ['Which port projects could be opportunities for us?', ['port projects']],
  ['What has JSW Dulux launched recently?'], ['Is Berger Paints raising its prices?'], ['Who are newly appointed CFOs'],
  ['Which AI tools are paint companies using now?'], ['What are the latest acquisitions in the paint industry?'],
  ['What are the lead paint rules in the Philippines?'], ['any anti-dumping duty news'], ['Which sustainable coatings research networks launched recently?', ['sustainable coatings']],
  ['What is Berger Paints doing lately?'], ['Who should I focus on today?'], ['latest trend and opportunities in painting industry'],
  ['What are updates about Aerospace and FMCG industry in India', ['aerospace', 'FMCG']], ['What are updates on the pharmaceutical industry in India?', ['pharmaceutical industry']],
  ['any big hiring news in the sector'], ['new GST changes'], ['tell me something interesting'],
  ['latest court rulings'], ['what are the latest product launches by competitors'], ['competitor pricing and promotions'],
  ['any enforcement and penalties news'], ['latest technology trends'], ['water management news'], ['latest policies'],
  // 25 Dec: the tab by meaning (no word list)
  ['Who should I focus on today for leads?'], ['give me some prospects'], ['who can I sell to'], ['potential clients for us'],
  ['new projects that need paint'], ['what are my rivals doing'], ['any risks I should know about'], ['esg news'],
  ['what is happening in the economy'], ['future trends in paints'], ['what are the latest opoortuinities'],
];

(async () => {
  console.log(`limits now: SIGNAL_MIN_SIM ${cfg.SIGNAL_MIN_SIM}, SIGNAL_GAP ${cfg.SIGNAL_GAP}, SIGNAL_MARGIN ${cfg.SIGNAL_MARGIN}, SIGNAL_KIND_SIM ${cfg.SIGNAL_KIND_SIM}, SIGNAL_TAB_MIN ${cfg.SIGNAL_TAB_MIN}, SIGNAL_TAB_GAP ${cfg.SIGNAL_TAB_GAP}, on: ${cfg.SIGNAL_PRIORITY_ON}\n`);
  for (const [q, industries] of QUESTIONS) {
    const make = () => ({ question_typed: q, question_text: q, industries: industries || [], client: { company_name: 'Asian Paints', industry: 'Paints & Coatings' } });
    // the first question waits for the signals to load (once)
    let r = null;
    for (let i = 0; i < 20 && !r; i += 1) {
      r = await runner.signalsAsked({ understood: make(), clientId: CLIENT });
      if (r && r.notReady) r = null;
      if (!r) await new Promise((ok) => setTimeout(ok, 3000));
    }
    if (!r) { console.log(`${q}\n   (signals not loaded)\n`); continue; }
    console.log(`${q}`);
    console.log(`   picked: ${r.picked.map((g) => g.name).join(' | ') || `(none${r.why ? `: ${r.why}` : ''})`}   best ${r.best != null ? r.best.toFixed(2) : '-'}  middle ${r.middle != null ? r.middle.toFixed(2) : '-'}`);
    console.log(`   top 5: ${(r.top || []).join(' | ')}`);
    console.log(`   tab: ${r.tab ? r.tab.name : '(none)'}   tabs: ${(r.tabTop || []).join(' | ')}`);
    if (industries) console.log(`   industries written: ${industries.join(', ')} -> taken as kinds of news: ${(r.kinds || []).join(', ') || '(none)'}`);
    console.log('');
  }
  process.exit(0);
})();
