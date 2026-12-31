/**
 * scripts/testNoHardcoding.js
 *
 * 31 Dec (Sneha: "nothing should be for one particular industry... nothing should
 * be hardcoded... everything should be for everyone"): the DI chat code must not
 * name one industry, country, client or brand in any text a user or the AI sees.
 * Comments may keep real examples (they record what happened); code text may not.
 *
 * The word list below is only for this CHECK (it finds mistakes); the chat itself
 * uses no such list.
 *
 * Run: node scripts/testNoHardcoding.js
 */
const fs = require('fs');
const path = require('path');

const DIR = path.join(__dirname, '../modules/dynamicRag');
const WORDS = [
  'skincare', 'skin care', 'haircare', 'hair care', 'beauty', 'cosmetic', 'cosmetics', 'makeup', 'salon', 'salons',
  'paint', 'paints', 'coating', 'coatings', 'pharma', 'pharmaceutical',
  'uae', 'dubai', 'abu dhabi', 'saudi', 'ksa', 'kuwait', 'qatar', 'oman', 'bahrain', 'gcc',
  'india', 'indian', 'kenya', 'nigeria', 'egypt',
  'lancome', 'lancôme', 'loreal', "l'oreal", "l'oréal", 'asian paints', 'berger', 'nerolac', 'dulux', 'birla',
];
const esc = (w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const FIND = new RegExp(`(?:^|[^\\p{L}])(${WORDS.map(esc).join('|')})(?=$|[^\\p{L}])`, 'iu');

// the text inside quotes on a code line (comments taken off first)
function codeTexts(line) {
  const t = line.trim();
  if (t.startsWith('//') || t.startsWith('*') || t.startsWith('/*')) return [];
  const noComment = line.replace(/\s\/\/\s.*$/, '');
  const out = [];
  const re = /'((?:[^'\\]|\\.)*)'|"((?:[^"\\]|\\.)*)"|`((?:[^`\\]|\\.)*)`/g;
  let m;
  while ((m = re.exec(noComment))) out.push(m[1] ?? m[2] ?? m[3] ?? '');
  return out;
}

let passed = 0;
let failed = 0;
const found = [];
for (const f of fs.readdirSync(DIR).filter((x) => x.endsWith('.js')).sort()) {
  const lines = fs.readFileSync(path.join(DIR, f), 'utf8').split('\n');
  lines.forEach((line, i) => {
    for (const text of codeTexts(line)) {
      const m = text.match(FIND);
      if (m) found.push(`${f}:${i + 1}  "${m[1]}" in: ${text.slice(0, 120)}`);
    }
  });
}
if (found.length) {
  failed += 1;
  console.log(`  FAIL no industry, country or brand named in DI chat code text (${found.length} found):`);
  for (const x of found) console.log(`       ${x}`);
} else {
  passed += 1;
  console.log('  ok   no industry, country or brand named in DI chat code text');
}

// the user messages and the job notes the AI reads, checked as the app loads them
const cfg = require('../modules/dynamicRag/chatConfig');
const reg = require('../modules/dynamicRag/capabilityRegistry');
const strings = [];
const walk = (v, key) => {
  if (typeof v === 'string') strings.push([key, v]);
  else if (Array.isArray(v)) v.forEach((x, k) => walk(x, `${key}[${k}]`));
  else if (v && typeof v === 'object' && !(v instanceof RegExp)) for (const [k, x] of Object.entries(v)) walk(x, `${key}.${k}`);
};
// settings that are not text for people or the AI (ids, the server time zone)
const NOT_TEXT = /(_ID|_IDS|TIMEZONE|_URL|_KEY)$/;
for (const [k, v] of Object.entries(cfg)) if (!NOT_TEXT.test(k)) walk(v, k);
walk(reg.CAPABILITIES || [], 'CAPABILITIES');
const bad = strings.filter(([, v]) => FIND.test(v));
if (bad.length) {
  failed += 1;
  console.log(`  FAIL user messages and AI job notes name no industry, country or brand (${bad.length} found):`);
  for (const [k, v] of bad) console.log(`       ${k}: ${v.slice(0, 120)}`);
} else {
  passed += 1;
  console.log(`  ok   user messages and AI job notes name no industry, country or brand (${strings.length} texts checked)`);
}

// the message that asks back keeps its job: it asks for a company, market, product or topic
const ok3 = /company, market, product or topic/.test(cfg.NO_TOPIC_MESSAGE) && /competitor launches this month/.test(cfg.NO_TOPIC_MESSAGE);
if (ok3) { passed += 1; console.log('  ok   the ask-back message still asks for a company, market, product or topic, with general examples'); }
else { failed += 1; console.log(`  FAIL the ask-back message changed its job: ${cfg.NO_TOPIC_MESSAGE}`); }

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
