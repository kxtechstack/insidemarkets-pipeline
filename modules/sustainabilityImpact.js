/**
 * sustainabilityImpact.js
 * Impact level for Sustainability signals. Works for ANY client and industry:
 * everything about the client comes from its profile (database), and
 * "is this an official rule?" comes from the AI answer is_official_rule.
 *
 *  Critical = the client itself is named, OR an official rule in the client's countries
 *  High     = a competitor is named, OR an official rule anywhere else
 *  Medium   = about the client's focus, OR in the client's countries
 *  Low      = anything else (or a lower-priority sector, unless client/competitor is named)
 */
const { standardPlaces, placeCovers } = require('./placeNames');

const plain = (t) => ` ${String(t || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
  .replace(/[’'`´]/g, '').replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, ' ').trim()} `
  .replace(/ colour/g, ' color').replace(/ labour /g, ' labor ').replace(/ ageing /g, ' aging ')
  .trim();

const hasPhrase = (text, phrase) => {
  const p = plain(phrase);
  return p.length >= 2 && ` ${text} `.includes(` ${p} `);
};
const hasWord = (text, w) => ` ${text} `.includes(` ${w} `) || ` ${text} `.includes(` ${w}s `);
const sameItem = (a, b) => plain(a) === plain(b);

// ordinary business words only (nothing about any industry)
const FILLER = new Set(['and', 'the', 'for', 'of', 'product', 'products', 'service', 'services', 'industry',
  'market', 'markets', 'sector', 'sectors', 'general', 'other', 'new', 'company', 'companies', 'business',
  'businesses', 'high', 'end', 'mass', 'premium', 'luxury', 'prestige', 'specialty']);

const mainWords = (item, extra) => plain(item).split(' ')
  .filter((w) => w.length >= 3 && !FILLER.has(w) && !extra.has(w));

// the client's own industry words are too general to prove "about this focus"
const industryWordsOf = (profile) => {
  const words = new Set(plain(profile.industry || '').split(' ')
    .flatMap((w) => [w, w.replace(/s$/, '')]).filter(Boolean));
  // a word shared by 2+ of the client's own names/lists is too general to prove anything
  const items = [profile.companyName, ...profile.focus, ...profile.avoid,
    ...profile.competitors.map((c) => c.name)].filter(Boolean);
  const seen = new Map();
  for (const item of items) {
    for (const w of new Set(plain(item).split(' ').filter((x) => x.length >= 3))) {
      seen.set(w, (seen.get(w) || 0) + 1);
    }
  }
  for (const [w, n] of seen) {
    if (n >= 2) { words.add(w); words.add(w.replace(/s$/, '')); }
  }
  return words;
};

const itemInText = (text, item, extra) => {
  if (hasPhrase(text, item)) return true;
  const words = mainWords(item, extra);
  return words.length > 0 && words.every((w) => hasWord(text, w));
};

// old saved rows have no AI answer: fall back to the saved source type (generic names from the prompt)
const RULE_SOURCE_TYPES = ['Enforcement Action', 'Legislative Update', 'Court Ruling', 'Government Announcement', 'Central Bank Directive'];

const decideSustainabilityImpact = (classification, article, profile) => {
  if (!profile) return { impact_level: 'Low', impact_reason: 'no client profile' };

  const text = plain(`${article.title || ''} ${(article.text || '').slice(0, 5000)} ${classification.signal_title || ''} ${classification.summary || ''}`);
  const headline = plain(`${article.title || ''} ${classification.signal_title || ''}`);
  const extra = industryWordsOf(profile);

  const selfNamed = Boolean(profile.companyName) && hasPhrase(text, profile.companyName);
  const named = profile.competitors.filter((c) => c.names.some((n) => hasPhrase(text, n))).map((c) => c.name);

  // focus: written in the article, or picked by the AI (only when it chose a few) and one specific word is there
  const picks = (classification.focus_matches || []).filter((m) => profile.focus.some((f) => sameItem(m, f)));
  const aiChose = picks.length > 0 && picks.length <= Math.max(1, Math.floor(profile.focus.length / 2));
  const focus = profile.focus.filter((f) => {
    if (itemInText(text, f, extra)) return true;
    const words = mainWords(f, extra);
    return aiChose && picks.some((m) => sameItem(m, f)) && words.some((w) => hasWord(text, w));
  });

  const avoid = profile.avoid.filter((x) => itemInText(headline, x, extra));

  const isRule = typeof classification.is_official_rule === 'boolean'
    ? classification.is_official_rule
    : RULE_SOURCE_TYPES.some((s) => sameItem(s, classification.source_type));

  const places = standardPlaces(classification.country)
    .filter((p) => profile.places.some((cp) => placeCovers(p, cp)));

  const reasons = [];
  if (selfNamed) reasons.push(`names ${profile.companyName}`);
  if (named.length) reasons.push(`names ${named.join(', ')}`);
  if (isRule) reasons.push(places.length ? `official rule in ${places.join(', ')}` : 'official rule (outside client countries)');
  else if (places.length) reasons.push(`in ${places.join(', ')}`);
  if (focus.length) reasons.push(`about ${focus.join(', ')}`);

  let level;
  if (selfNamed || (isRule && places.length)) level = 'Critical';
  else if (named.length || isRule) level = 'High';
  else if (focus.length || places.length) level = 'Medium';
  else level = 'Low';

  if (avoid.length && !selfNamed && !named.length) {
    level = 'Low';
    reasons.push(`lower-priority sector: ${avoid.join(', ')}`);
  }
  return { impact_level: level, impact_reason: reasons.join('; ') || 'general industry news, not linked to the client' };
};

module.exports = { decideSustainabilityImpact };