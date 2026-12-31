/**
 * modules/dynamicRag/placeParts.js
 *
 * 31 Dec (Sneha, "What are our competitors doing in South India?" said "no South
 * India activity", while our news name Kerala, Karnataka and Telangana): news name
 * the state or the city, hardly ever the bigger area, and the chat knows only
 * countries and a few groups of countries (placeNames.js).
 *
 * When a question names a place that is not in that list, ONE small AI call says
 * what is inside it: its states and bigger cities, or its countries. That is general
 * knowledge, so it works for any area of any country, and no place is written here.
 * Code then puts the news that name one of these places first (runWorkflow.js,
 * withAreaNews), and the AI that writes is told what the area holds.
 *
 * No such place in the question, the prompt missing or switched off, no AI call
 * left, or a reply that cannot be used: everything is exactly as before.
 */
'use strict';
const { standardPlace, isCountry, placeCovers, PLACES } = require('../placeNames');

const MAX_PLACES = 3;     // places of one question that are explained
const MAX_NAMES = 60;     // names one place is searched by
const NOTE_NAMES = 15;    // names the AI that writes is told
const PATTERN_CHARS = 1500;

const plain = (t) => String(t || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const noAccents = (t) => String(t || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').normalize('NFC');
const escapeRx = (t) => String(t).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const unique = (list) => { const seen = new Set(); return list.filter((x) => { const k = plain(x); if (!k || seen.has(k)) return false; seen.add(k); return true; }); };

/** The places of the question that the chat does not know (Step 5), at most MAX_PLACES. */
function placesToAsk(understood) {
  return unique(((understood && understood.places_not_in_list) || []).map((x) => String(x || '').trim()).filter((x) => /\p{L}{2,}/u.test(x) && x.length <= 60)).slice(0, MAX_PLACES);
}

// words of a direction or a kind of place: alone they are no name ("the South" would
// also find South Korea). Small grammar set.
const DIRECTION = /^(?:(?:north|south|east|west)(?:ern|east|west|eastern|western)?|central|middle|upper|lower|inner|outer|coastal|region|area|zone|state|states|city|cities|coast|interior)$/i;
// "south india" typed in small letters -> "South India"
const written = (x) => (/\p{Lu}/u.test(x) ? x : x.replace(/(^|[\s-])(\p{L})/gu, (m, a, b) => a + b.toUpperCase()));
// a place name as news write it: a capital letter first (or a script without
// capitals), at most 5 words, no brackets, numbers or sentence
const nameOf = (x) => String(typeof x === 'string' ? x : (x && x.name) || '').replace(/^the\s+/i, '').replace(/\s+/g, ' ').trim();
const isName = (x) => x.length >= 3 && x.length <= 40 && x.split(' ').length <= 5 && /^[\p{Lu}\p{Lo}]/u.test(x) && !/[0-9:;!?(){}[\]"|]/.test(x);

/**
 * The AI reply as areas, for the places asked.
 * @param reply  { places: [{ name, real, country, inside: [], cities: [] }] }
 * @returns [{ name, country, inside: [names], cities: [names] }]  a place that is
 *          not real (or not in the reply) is left out
 */
function readParts(reply, asked) {
  const rows = ((reply && Array.isArray(reply.places) && reply.places) || []).filter((r) => r && typeof r === 'object');
  return asked.map((name) => {
    const r = rows.find((x) => plain(x.name) === plain(name)) || (asked.length === 1 && rows.length === 1 ? rows[0] : null);
    if (!r || String(r.real).toLowerCase() !== 'true') return null;
    const country = standardPlace(r.country);
    const skip = new Set([plain(name), plain(r.country), plain(country)]);
    const names = (list) => unique((Array.isArray(list) ? list : []).map(nameOf).filter(isName)).filter((x) => !skip.has(plain(x)));
    const inside = names(r.inside).slice(0, MAX_NAMES);
    inside.forEach((x) => skip.add(plain(x)));
    return { name: written(String(name).trim()), country: country && isCountry(country) ? country : null, inside, cities: names(r.cities).slice(0, MAX_NAMES) };
  }).filter(Boolean);
}

/** The countries of an area that is a group of countries (their standard names). Inside
 *  one country nothing is a country ("Georgia" of an area of the United States). */
const countriesOf = (area) => (area.country ? [] : [...new Set(area.inside.map((x) => standardPlace(x)).filter((x) => x && isCountry(x)))]);
// the names looked for in a text: the area itself, its states, its cities
const ownName = (area) => [nameOf(area.name)].filter((n) => n && !n.split(/[\s-]+/).every((w) => DIRECTION.test(w)));
const statesOf = (area) => { const c = countriesOf(area); return area.inside.filter((x) => !c.includes(standardPlace(x))); };
const namesOf = (area) => unique([...ownName(area), ...statesOf(area), ...area.cities]).slice(0, MAX_NAMES);

/** For the database (case-insensitive): a text that names the area or a place inside it. */
function databasePattern(area) {
  const forms = [];
  let size = 0;
  for (const n of [...namesOf(area), ...countriesOf(area)]) {
    for (const f of new Set([n.toLowerCase(), noAccents(n).toLowerCase()])) {
      const rx = f.split(/[\s-]+/).map(escapeRx).join('[ -]+');
      if (size + rx.length > PATTERN_CHARS) return `(^|[^a-z0-9])(${forms.join('|')})([^a-z0-9]|$)`;
      forms.push(rx);
      size += rx.length + 1;
    }
  }
  return `(^|[^a-z0-9])(${forms.join('|')})([^a-z0-9]|$)`;
}

// written as a name (capital letters; accents do not matter), and not only where a
// company or a person sits ("Chennai-based", "headquartered in Chennai" say nothing
// about news there)
const SEAT_AFTER = '(?![\\s-]?(?:based|headquartered)\\b)';
const SEAT_BEFORE = '(?<!\\b(?:headquartered|based|registered)\\s(?:in|at)\\s)';
const made = new WeakMap();   // list of names -> its pattern (made once)
function nameIn(text, names) {
  if (!names.length) return null;
  if (!made.has(names)) {
    const forms = [...new Set(names.flatMap((n) => [noAccents(n), noAccents(n).toUpperCase()]))].sort((a, b) => b.length - a.length);
    made.set(names, new RegExp(`${SEAT_BEFORE}(?<![\\p{L}\\p{N}])(${forms.map((f) => f.split(/[\s-]+/).map(escapeRx).join('[\\s-]+')).join('|')})(?![\\p{L}\\p{N}])${SEAT_AFTER}`, 'u'));
  }
  const m = noAccents(text).match(made.get(names));
  return m ? names.find((n) => plain(n) === plain(m[1])) || m[1] : null;
}
// the lists of names of an area, made once
const lists = new WeakMap();
function listsOf(area) {
  if (!lists.has(area)) {
    const countries = countriesOf(area);
    lists.set(area, { countries, names: namesOf(area), groups: [ownName(area), statesOf(area), area.cities.slice()],
      countryForms: countries.map((c) => [c, ...(PLACES[c] || []).filter((f) => f.length >= 4).map((f) => written(f))]) });
  }
  return lists.get(area);
}

/**
 * The place inside the area a news item is about (its country tag or its text), or null.
 * News of another country is never "in" the area: a city name can exist twice.
 */
function partIn(item, area) {
  const text = `${item.title || ''}. ${item.text || ''}`;
  const tags = (item.countries || []).filter((c) => c && !/^global$/i.test(c));
  const { countries, names, groups, countryForms } = listsOf(area);
  // (a tag that is a country is that country, never the state with the same name)
  const tagged = names.find((n) => tags.some((t) => plain(t) === plain(n) && !isCountry(standardPlace(t))));
  if (tagged) return tagged;
  const inText = () => groups.map((g) => nameIn(text, g)).find(Boolean) || null;
  if (countries.length) {
    // a group of countries: the news tagged with one of them, or with no country and naming one
    const country = countries.find((x) => tags.some((t) => standardPlace(t) === x));
    if (country || tags.length) return country || null;
    const k = countryForms.findIndex((forms) => nameIn(text, forms));
    return k >= 0 ? countries[k] : inText();
  }
  if (area.country && tags.length && !tags.some((t) => placeCovers(t, area.country))) return null;
  return inText();
}

/** The areas one search is about: those its words name; else the only one of the question. */
function areasFor(areas, words) {
  const w = ` ${plain(words)} `;
  const named = (areas || []).filter((a) => plain(a.name).split(' ').filter((x) => x !== 'the').every((x) => w.includes(` ${x} `)));
  if (named.length) return named;
  return (areas || []).length === 1 ? areas : [];
}

/** " (South India means Karnataka, Kerala, ...)" for the AI that writes; '' when nothing to say. */
function areaNote(areas) {
  const lines = (areas || []).filter((a) => a.inside.length).map((a) => `${a.name} means ${a.inside.slice(0, NOTE_NAMES).join(', ')}`);
  return lines.length ? ` (${lines.join('. ')})` : '';
}

module.exports = { placesToAsk, readParts, countriesOf, namesOf, databasePattern, partIn, areasFor, areaNote, nameIn };
