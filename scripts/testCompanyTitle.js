/**
 * 24 Dec (Sneha's data check, "What has JSW Dulux launched recently?"): JSW
 * Dulux has about 100 news, only the 25 closest by meaning were kept, and the
 * newest launch (in the search index, same company) lost to a postal ballot
 * and a GST refund. When a company asked has more news than fit, its newest
 * news whose TITLE holds an action word the user typed are brought in too
 * (up to 5) and put first. Nothing else changes.
 *
 * Run: node scripts/testCompanyTitle.js   (fake data, no AI, no server)
 */
require('dotenv').config();
const runner = require('../modules/dynamicRag/runWorkflow');
const { MODULE_IDS } = require('../modules/dynamicRag/chatConfig');

let pass = 0; let fail = 0;
async function check(name, fn) {
  try {
    const r = await fn();
    if (r === true) { pass += 1; console.log(`  ok   ${name}`); } else { fail += 1; console.log(`  FAIL ${name}\n       ${JSON.stringify(r).slice(0, 700)}`); }
  } catch (e) { fail += 1; console.log(`  FAIL ${name}\n       threw: ${e.stack}`); }
}

const C1 = 'client-1';
function store(nNews, noPiece = false) {
  const rows = { policy_signals: [], market_dynamics_signals: [], trend_signals: [], sustainability_signals: [], competitor_changes: [] };
  const pieces = [];
  for (let i = 1; i <= nNews; i += 1) {
    const day = String(i).padStart(2, '0');
    rows.competitor_changes.push({ id: `x${i}`, client_id: C1, article_id: `d${i}`, signal_title: `JSW Dulux board meeting number ${i}`, chat_text: 'Board news.', organization: 'JSW Dulux', status: 'verified', event_date: `2026-11-${day}`, importance: 'Medium', country: 'India' });
    pieces.push({ id: `x${i}-0`, score: 0.8 - i / 100, payload: { client_id: C1, module_id: MODULE_IDS.competitor, change_id: `x${i}` } });
  }
  // the newest news, a launch, the LEAST close by meaning
  rows.competitor_changes.push({ id: 'eonix', client_id: C1, article_id: 'de', signal_title: 'JSW Dulux launches Eonix Procut and Duco Proffix refinish ranges', chat_text: 'Launch news.', organization: 'JSW Dulux', status: 'verified', event_date: '2026-12-16', importance: 'Medium', country: 'India' });
  if (!noPiece) pieces.push({ id: 'eonix-0', score: 0.2, payload: { client_id: C1, module_id: MODULE_IDS.competitor, change_id: 'eonix' } });
  const dateCol = { competitor_changes: 'event_date', policy_signals: 'source_published_date', market_dynamics_signals: 'published_date', trend_signals: 'source_published_date', sustainability_signals: 'source_published_date' };
  return {
    clientId: C1,
    embed: async () => [0.1, 0.2],
    async readTagged(table, { keyCol, column, patterns, regex, from, to, limit }) {
      const like = (pt) => new RegExp(String(pt).replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/_/g, '.'), 'i');
      const hit = (v) => (regex ? new RegExp(regex, 'i').test(String(v)) : (patterns || []).some((pt) => like(pt).test(String(v))));
      return rows[table].filter((r) => r.client_id === C1 && r[column] && hit(r[column]))
        .filter((r) => (!from || String(r[dateCol[table]]).slice(0, 10) >= from) && (!to || String(r[dateCol[table]]).slice(0, 10) <= to))
        .sort((a, b) => String(b[dateCol[table]]).localeCompare(String(a[dateCol[table]])))
        .slice(0, limit).map((r) => r[keyCol]);
    },
    async searchPieces({ moduleIds, limit, offset = 0, only = null }) {
      const inOnly = (p) => !only || (only.pointIds || []).includes(p.payload.change_id) || (only.articleIds || []).includes(p.payload.article_id);
      return { pieces: pieces.filter((p) => moduleIds.includes(p.payload.module_id) && inOnly(p)).sort((a, b) => b.score - a.score).slice(offset, offset + limit), dates_in_search: false };
    },
    async readRows(table, col, ids) { return rows[table].filter((r) => ids.includes(r[col])); },
    async readRecent(table, { limit, offset = 0 }) { return rows[table].slice(offset, offset + limit); },
    async readActiveTrends() { return new Map(); },
    async readCards(ids) { return new Map(ids.map((i) => [i, 'card'])); },
  };
}
const ask = async (question, nNews = 40, noPiece = false) => {
  const st = store(nNews, noPiece);
  runner.useStore(st);
  const tasks = [{ task_id: 'T1', capability: 'retrieve_data', inputs: { query: 'JSW Dulux product launches', companies: ['JSW Dulux'], modules: ['competitor'] }, depends_on: [] }];
  const u = { question_typed: question, question_text: question, companies: [{ name: 'JSW Dulux', matched: { name: 'JSW Dulux', type: 'competitor' } }], client: { company_name: 'Asian Paints', industry: 'Paints & Coatings', competitors: ['JSW Dulux'] } };
  const out = await runner.runWorkflow({ status: 'approved', batches: [['T1']] }, { tasks }, u, { client_id: C1 }, { aiBudget: 10 });
  const o = out.results.T1.output;
  return { titles: (o.items || []).map((it) => it.title), note: o.note || '' };
};

(async () => {
  await check('24 Dec: "What has JSW Dulux launched recently?" with 40 news: the newest launch (least close by meaning) is brought in and comes FIRST', async () => {
    const r = await ask('What has JSW Dulux launched recently?');
    return (/Eonix/.test(r.titles[0] || '') && /"launch" in the title put first/.test(r.note)) || r;
  });
  await check('24 Dec: the launch NOT found by the search at all (nothing in the index) -> read from the table and put first, once', async () => {
    const r = await ask('What has JSW Dulux launched recently?', 40, true);
    return (/Eonix/.test(r.titles[0] || '') && r.titles.filter((t) => /Eonix/.test(t)).length === 1) || r;
  });
  await check('must not change: "What is JSW Dulux doing lately?" (no action word) -> as before, the launch is not brought in', async () => {
    const r = await ask('What is JSW Dulux doing lately?');
    return (!r.titles.some((t) => /Eonix/.test(t)) && !/put first/.test(r.note)) || r;
  });
  await check('must not change: a word not in any title ("acquisitions") -> as before, nothing brought in', async () => {
    const r = await ask('What acquisitions has JSW Dulux made?');
    return (!r.titles.some((t) => /Eonix/.test(t)) && !/put first/.test(r.note)) || r;
  });
  await check('must not change: a company with few news (all read, 10 news) -> as before, the launch is there anyway, no note', async () => {
    const r = await ask('What has JSW Dulux launched recently?', 10);
    return (r.titles.some((t) => /Eonix/.test(t)) && !/put first/.test(r.note)) || r;
  });
  runner.useStore(null);
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
