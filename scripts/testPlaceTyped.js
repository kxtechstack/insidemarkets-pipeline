/**
 * 24 Dec (Sneha's data check, "What did RBI do with the repo rate?"): the AI
 * wrote the company "Reserve Bank of India" for the typed "RBI", and the
 * place word "India" inside the name was moved to places although the user
 * never typed it; then the RBI news (it never writes "India") was left out.
 * A place word the user did not type is not a place asked: the whole name
 * goes to topics, no place is added. The old cases stay as they were.
 *
 * Run: node scripts/testPlaceTyped.js   (no server, no AI)
 */
require('dotenv').config();
const understand = require('../modules/dynamicRag/understandQuery');

let pass = 0; let fail = 0;
function check(name, got) {
  if (got === true) { pass += 1; console.log(`  ok   ${name}`); } else { fail += 1; console.log(`  FAIL ${name}\n       ${JSON.stringify(got).slice(0, 600)}`); }
}
const names = { client: { company_name: 'Asian Paints', industry: 'Paints & Coatings' }, competitors: [{ id: 'b', name: 'Berger Paints India', name_key: 'bergerpaintsindia', aliases: ['Berger'] }] };
const form = (extra) => ({
  primary_goal: 'fact', secondary_goals: [], companies: [], places: [], industries: [], products: [],
  topics: [], metrics: [], about_own_business: false, dashboard_request: false, constraints: [], implied: [], answer_format: '', ...extra,
});
const got = (question, extra) => {
  const c = understand.checkForm(form(extra), question, names, { original: question }).checked;
  return { companies: c.companies.map((x) => (x.matched ? x.matched.name : x.name)).join(', '), places: c.places.join(', '), topics: c.topics.join(', ') };
};

{
  const a = got('What did RBI do with the repo rate?', { companies: ['Reserve Bank of India'], places: ['India'], topics: ['repo rate'] });
  check('24 Dec: "RBI" written as "Reserve Bank of India" -> NO place India (not typed); the name goes to topics', (a.places === '' && a.companies === '' && /Reserve Bank of India/.test(a.topics)) || a);
}
{
  const a = got('What did the Reserve Bank of India do with the repo rate?', { companies: ['Reserve Bank of India'] });
  check('must not change: the full name typed with capitals ("Reserve Bank of India") stays a name, no place (as before)', (a.companies === 'Reserve Bank of India' && a.places === '') || a);
  const b = got('Risks for paint makers in india from reserve bank rules', { companies: ['reserve bank india'] });
  check('must not change: "india" typed (small letters) inside a name -> the place India is added, as before', (b.places === 'India') || b);
}
{
  const a = got('Risks of relying on China for packaging', { companies: ['China'], places: ['China'] });
  check('must not change: a typed place in companies is moved to places ("China")', (a.companies === '' && a.places === 'China') || a);
}
{
  const a = got('Compare UAE and UAE retail', { companies: ['UAE retail'] });
  check('must not change: "UAE retail" = the place UAE + a topic', (a.companies === '' && a.places === 'United Arab Emirates' && a.topics === 'UAE retail') || a);
}
{
  const a = got('Compare Emirates NBD and Saudi Aramco', { companies: ['Emirates NBD', 'Saudi Aramco'] });
  check('must not change: a name that starts with a place stays a name ("Emirates NBD", "Saudi Aramco")', (a.companies === 'Emirates NBD, Saudi Aramco' && a.places === '') || a);
}
{
  const a = got('What is Berger doing in India?', { companies: ['Berger'], places: ['India'] });
  check('must not change: a listed competitor stays a company, a typed place stays', (a.companies === 'Berger Paints India' && a.places === 'India') || a);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
