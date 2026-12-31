/**
 * modules/dynamicRag/detailedAnswer.js
 *
 * 15 Dec (Sneha / Govind: "the answers are correct, but we need more detailed
 * explanations"): the SAME answer, written in more detail. Nothing else of the
 * chat changes: the same search, the same points, the same sources, the same
 * check of every sentence (checkSummary), the same parts below the answer.
 * OFF unless the .env has DR_DETAILED_ANSWER=on (off = exactly as before).
 *
 * In plain words:
 *   - The AI gets the same points, but a news item shows more of its own text
 *     (so it can explain: who, what, where, when, products, numbers).
 *   - The AI writes the direct answer (as before) plus a few detail
 *     paragraphs ("details"), in the same 1 AI call (prompt
 *     dynamic_rag_answer_detailed_v1).
 *   - Every paragraph goes through the SAME check as the answer today. A
 *     detail paragraph that fails is left out (the direct answer stays).
 *   - No copying: a detail sentence that repeats, nearly word for word, a
 *     sentence already written above it or a point shown in a part below
 *     the answer is left out.
 *   - 15 Dec (Sneha: "it should be like a report"): each detail paragraph
 *     comes with a short heading ({heading, text}), shown as a small title
 *     above it. A heading is kept only when it is short and every number and
 *     name in it is in its own paragraph (or the question); else the
 *     paragraph is shown without a heading.
 */

const { DETAILED_ITEM_CHARS, DETAILED_POINT_CHARS, DETAILED_MAX_PARAGRAPHS } = require('./chatConfig');

const clean = (t) => String(t == null ? '' : t).replace(/\s+/g, ' ').trim();
const cutAt = (t, n) => {
  const s = clean(t);
  if (s.length <= n) return s;
  const head = s.slice(0, n);
  const sp = head.lastIndexOf(' ');
  return `${sp > n * 0.6 ? head.slice(0, sp) : head}…`;
};

/**
 * The text of each point for the AI: a listed news item shows more of the
 * news' own text (DETAILED_ITEM_CHARS); other points a little more than
 * before (DETAILED_POINT_CHARS). The points themselves are not changed.
 */
function pointText(p, book) {
  if (p.from === 'list' && (p.sources || []).length === 1) {
    const it = book.item(p.sources[0]);
    const own = it && it.text ? clean(it.text) : '';
    if (own && p.head) return `${p.head}: ${cutAt(own, DETAILED_ITEM_CHARS)}`;
  }
  return cutAt(p.text, DETAILED_POINT_CHARS);
}

// words of a sentence (no source numbers), for the copy check
const wordsOf = (t) => new Set((String(t).toLowerCase().replace(/\[\d+\]/g, ' ').match(/[\p{L}\p{N}]{3,}/gu) || []));
/** Is the sentence (nearly) a copy of the other text? */
function copies(sentence, other) {
  const a = wordsOf(sentence);
  const b = wordsOf(other);
  if (a.size < 6 || !b.size) return false;
  let same = 0;
  for (const w of a) if (b.has(w)) same += 1;
  return same / a.size >= 0.8 && same / b.size >= 0.6;
}
// a checked paragraph ends each sentence with its source numbers: "... [2]."
const sentencesOf = (text) => String(text).split(/(?<=\]\.)\s+/).map((s) => s.trim()).filter(Boolean);

// 21 Dec (Govind's review, "Repetitive information": the first section said
// the top paragraph again in other words - "expected to expand from Rs.
// 93,094 crore in 2025 to Rs. 1,45,782 crore by 2030" after "projected to rise
// from Rs. 93,094 crore in 2025 to Rs. 1,45,782 crore by 2030"). copies()
// above catches only a near word-for-word copy of ONE sentence. A sentence
// says nothing new when its facts are all already written above (in any
// sentence): every number and every name in it is above, and much of its
// wording too. General: numbers, names and word stems only (no word lists).
const noCites = (t) => String(t).replace(/\[\d+\]/g, ' ');
const numsOf = (t) => (noCites(t).match(/\d[\d,.]*\d|\d/g) || []).map((n) => n.replace(/,/g, '').replace(/\.0+$/, ''));
const isYear = (n) => /^(19|20)\d\d$/.test(n);
// the first letters of a word stand for it: "India's" ~ "Indian", "paints" ~ "paint"
const stem = (w) => w.toLowerCase().replace(/['’]s$/, '').slice(0, 5);
const stemsOf = (t) => (noCites(t).match(/\p{L}{4,}/gu) || []).map(stem);
// capitalised words after the first word of the sentence (the first word is capitalised anyway)
const namesOf = (t) => (noCites(t).trim().split(/\s+/).slice(1).join(' ').match(/\p{Lu}[\p{L}&'’-]*/gu) || []).map(stem);
// skip: words this answer's own paragraphs use in many sentences (its linking
// words, such as "suggests" or "points to"); they are not counted (only for
// the main-part check)
// 29 Dec (Sneha, "Compare Berger and Asian Paints": "TAQA-ADNOC Ruwais" and
// "Non-Executive Director" were in the table, but "TAQA-ADNOC" as one word
// was not, so the paragraph saying the table again stayed): a name joined by
// a dash is above when each of its parts of 4 or more letters is above
const rawNamesOf = (t) => noCites(t).trim().split(/\s+/).slice(1).join(' ').match(/\p{Lu}[\p{L}&'’-]*/gu) || [];
const partsAbove = (name, aboveStems) => {
  const parts = name.split(/[-'’&]/).filter((x) => x.length >= 4);
  return name.length < 4 || parts.every((x) => aboveStems.has(stem(x)));
};
// small grammar words (5-letter stems, as stemsOf gives them)
const GRAMMAR_STEMS = new Set(['with', 'from', 'that', 'this', 'there', 'their', 'about', 'into', 'over', 'under', 'also', 'while', 'which', 'where', 'when', 'than', 'then', 'both', 'each', 'other', 'among', 'after', 'befor', 'withi', 'witho', 'throu', 'these', 'those', 'were', 'have', 'been', 'being']);
function restates(sentence, aboveText, skip = null, minCover = 0.8) {
  const above = String(aboveText || '');
  if (!above) return false;
  const nums = numsOf(sentence);
  const aboveNums = new Set(numsOf(above));
  if (!nums.every((n) => aboveNums.has(n))) return false;
  const aboveStems = new Set(stemsOf(above));
  if (!namesOf(sentence).every((n) => aboveStems.has(n) || n.length < 4)
    && !rawNamesOf(sentence).every((n) => partsAbove(n, aboveStems))) return false;
  // 30 Dec (Sneha's test, "top 10 pharma companies": the linking words of a
  // ranking answer are its table words, which left 5 words and no check):
  // with fewer than 6 words left, all the words of the sentence are counted
  // (then without small grammar words, and nearly all of it must be there:
  // "is well ahead of the others" is a new point, it stays)
  const all = stemsOf(sentence);
  const kept = all.filter((w) => !(skip && skip.has(w)));
  const fallback = kept.length < 6;
  const words = fallback ? all.filter((w) => !GRAMMAR_STEMS.has(w)) : kept;
  if (!words.length) return false;
  const cover = words.filter((w) => aboveStems.has(w)).length / words.length;
  // the same figures (at least 2 amounts, not only years) with the same names
  // (30 Dec: counted over all the words of the sentence, the linking words
  // too - "Lilly is second at 65,179 million USD, while Merck is third at
  // 65,012 million USD" told two rows again but kept only 2 of 6 words)
  const allCover = all.length ? all.filter((w) => aboveStems.has(w)).length / all.length : 0;
  if (nums.filter((n) => !isYear(n)).length >= 2 && Math.max(cover, allCover) >= 0.4) return true;
  // or nearly all of its wording is already there
  return words.length >= 6 && cover >= (fallback ? Math.max(minCover, 0.8) : minCover);
}

// 29 Dec (Govind slide 22, "Repetitive Information": the Facts list under
// the answer said again every target the answer had just given, number for
// number): a short fact is already said above when it has at least one
// figure that is not a year, every figure and every name of it is above, and
// most of its wording too. A fact with no figure is never counted as said.
// 29 Dec (Sneha: "in any of them this repetition should not come" — Summary,
// Trends, Opportunities, comparison lines): a point with no figure is said
// above only when it is nearly a copy: every name of it above, at least 6
// words, and 80 percent of its wording above.
function saidAbove(fact, aboveText) {
  const above = String(aboveText || '');
  if (!above) return false;
  const aboveStems = new Set(stemsOf(above));
  // a name is above when it is there as a word or as a name ("VAM-VAE": its
  // first part has only 3 letters, so it is never one of the words)
  const aboveNames = new Set((noCites(above).match(/\p{Lu}[\p{L}&'’-]*/gu) || []).map(stem));
  const namesAbove = namesOf(fact).every((n) => aboveStems.has(n) || aboveNames.has(n) || n.length < 4);
  const nums = numsOf(fact);
  const aboveNums = new Set(numsOf(above));
  const words = stemsOf(fact);
  const cover = words.length ? words.filter((w) => aboveStems.has(w)).length / words.length : 0;
  if (!namesAbove || !nums.every((n) => aboveNums.has(n))) return false;
  if (!nums.some((n) => !isYear(n))) return words.length >= 6 && cover >= 0.8;
  return words.length >= 3 && cover >= 0.6;
}

// 15 Dec (TEST): "Nothing important for the question was reported as
// missing [1][3]." says nothing: taken out (small grammar pattern)
const NO_GAP = /^nothing(?:\s+(?:important|significant|major|key|else|relevant))?\b.*\b(?:missing|not\s+found|left\s+out)\b/i;
// 19 Dec (QatarEnergy answer: "No other important information was found [1]."):
// the same sentence written with "No ... information was found"
// 21 Dec (dashboard: "No important gap was found in the supplied information
// [1][2]..." at the top of the price answer): the same sentence with "gap"
const NO_GAP_2 = /^no\s+(?:other\s+|further\s+|additional\s+)?(?:important\s+|significant\s+|major\s+|key\s+|relevant\s+)?(?:information|details?|facts?|news|data|gaps?)\s+(?:was|were)\s+(?:found|reported|given|available|identified)\b/i;
// 21 Dec (dashboard, price answer: "No specific increase amount ... was found
// for Indigo Paints in the available points"): a sentence that talks about
// the points / information the AI was GIVEN is the chat's inside wording,
// never news for the user (small grammar set)
// (21 Dec, playground: "... was found for Indigo Paints in the points provided"):
// the same words in the other order too
const ABOUT_THE_INPUT = /\b(?:in|from|among|within)\s+the\s+(?:available|supplied|provided|given)\s+(?:points|information|items|facts|data|news|evidence|documents?)\b|\bthe\s+(?:supplied|provided)\s+(?:points?|information|facts?|items?|evidence|figures?|numbers?|sources?|documents?)\b|\b(?:in|from|among|within)\s+the\s+(?:points|information|items|facts|data|news|evidence|documents?)\s+(?:provided|supplied|given|available)\b/i;
// 24 Dec (Sneha, dashboard, CFO answer: "The provided point does not name the
// incoming chief financial officer"): one point / fact / item too, not only many
// 29 Dec (Sneha, dashboard, Asian Paints revenue: "but the provided figures do
// not give a quarterly revenue number"): figures, numbers and sources too
const isNoGap = (s) => NO_GAP.test(s) || NO_GAP_2.test(String(s).trim()) || ABOUT_THE_INPUT.test(String(s));
const withoutNoGapLines = (text) => sentencesOf(text).filter((s) => !isNoGap(s)).join(' ');
// a paragraph whose first sentence points back ("This suggests ...", "These
// moves ...") has lost what it points to: it is not shown (small grammar set)
const LEANS_BACK = /^["']?(?:this|that|these|those|it|its|they|their|such|both|also|however|but)\b/i;
// 21 Dec (TEST, after the repeat fix): when a paragraph's FIRST sentence was
// left out, the rest can lose who it is about. Seen: "The extra increases
// added up to about 3.2-3.5% ... The company said ..." (JSW Dulux) and "The
// score places the company in the aspiring category" (NSE score). Their
// headings ("JSW Dulux tranches", "Unchanged NSE score") were then left out
// too (the name was only in the cut sentence), so the text sat under the
// heading ABOVE it ("Indigo timing", "Earlier upgrades"): it read as news of
// the wrong company. General rule, only when the first sentence was left out:
//   - its heading was left out too -> the whole paragraph is left out
//   - the new first sentence points back in its first words ("The reports
//     place this ...", "The score places the company ...") -> left out
// (small grammar set). A paragraph whose first sentence stays is not touched.
// 21 Dec (TEST, price answer: "Birla Opus also saw trade discounts ..." after
// the Berger sentence was cut): "also" in the first words points back too
const POINTS_BACK_EARLY = /^["']?(?:\S+\s+){0,3}(?:this|these|those|such|also|the\s+company|the\s+firm|the\s+same)\b/i;
// 21 Dec (TEST, paint future: "For Asian Paints, the future market may reward
// stronger offerings in these higher-value ... categories"): "these" /
// "those" / "such" (not "such as") point back wherever they are in the
// sentence; "this" only in the first words ("this year" is fine later)
// 21 Dec (TEST, paint answer: "Birla Opus's large-scale entry is part of
// this supply expansion" after its first sentence was cut): "this" + a thing
// points back too, except a time ("this year", "this quarter"; small grammar set)
// (dashboard, price answer: "... was raising prices again that month" after
// the cut sentence that named the month): "that month / week / year ..."
const POINTS_BACK_ANYWHERE = /\b(?:these|those)\b|\bsuch\b(?!\s+as\b)|\bthis\b(?!\s+(?:year|month|week|quarter|period|time|season|decade|fiscal|financial)\b)|\bthat\s+(?:day|week|month|quarter|year|period|time|season)\b/i;
// 24 Dec (dashboard, JSW Dulux launches: a paragraph left as only "The project
// links brand activity ..." and, again, "The activation links exterior paint
// use with culture ... in Eastern India" after its first sentence was cut):
// "The" + a plain (small-letter) word at the start of what is left points back
// to the cut sentence ("The project", "The activation", "The decision"),
// whatever names come later. "The RBI raised ..." (a name right after "The")
// stays. Only used when the first sentence was cut. Grammar only.
const DEFINITE_BACK = (t) => /^["'‘“]?[Tt]he\s+[a-z][a-z-]*\b/.test(String(t).replace(/\[\d+\]/g, ' ').trim());
const startWords = (t) => String(t).toLowerCase().replace(/\[\d+\]/g, ' ').replace(/[^\p{L}\p{N}]+/gu, ' ').trim().split(' ').slice(0, 6).join(' ');

/**
 * The detail paragraphs, each checked with the same check as the answer.
 * @param details  the AI's detail paragraphs
 * @param check    (text) -> { ok, problems, text } (checkSummary with the same arguments)
 * @param above    the checked direct answer
 * @param shown    texts of the points shown in the parts below the answer
 * @returns { paragraphs: [text], problems: [text] }
 */
const HEADING_MAX_WORDS = 8;
const HEADING_MAX_CHARS = 70;
/**
 * A heading kept only when it is short, has no source numbers, and every
 * number and every capitalised name in it (the first word too, unless it
 * is an ordinary English word) is written
 * in its own paragraph or in the question. Returns the heading or null.
 */
// "Sustainability" (sustainable), "Acquisitions" (acquisition), "Premiumisation"
// (premium): the word without its ending, or with another one, is an ordinary word.
// Small grammar set. A name ("Nippon", "Berger") has no such form
const ENDINGS = [['isation', ''], ['ization', ''], ['ability', 'able'], ['ibility', 'ible'], ['ations', 'ation'], ['ation', 'e'], ['ation', ''], ['itions', 'ition'], ['ments', 'ment'], ['ment', ''], ['ness', ''], ['ity', ''], ['ity', 'e'],
  ['ings', ''], ['ings', 'e'], ['ing', ''], ['ing', 'e'], ['ics', ''], ['ics', 'ic'], ['ical', ''], ['al', ''], ['ative', 'ate'], ['ative', 'ation'], ['ive', 'ion'], ['ive', 'e'], ['ory', 'ion'], ['ies', 'y'], ['es', ''], ['ers', 'er'], ['s', ''], ['ed', ''], ['ed', 'e']];
function ordinaryWord(w) {
  const { isCommonWord } = require('./runWorkflow');
  const t = String(w).toLowerCase();
  return isCommonWord(t) || (t.length >= 7 && ENDINGS.some(([end, other]) => t.endsWith(end) && t.length - end.length >= 4 && isCommonWord(t.slice(0, -end.length) + other)));
}
function headingOf(raw, text, question) {
  const h = clean(raw).replace(/^#+\s*/, '').replace(/[*_`]/g, '').replace(/[.:;,\s]+$/, '');
  if (!h || h.length > HEADING_MAX_CHARS || /\[\d+\]/.test(h)) return null;
  const words = h.split(' ');
  if (words.length > HEADING_MAX_WORDS) return null;
  const inside = `${text} ${question || ''}`.toLowerCase();
  for (const n of h.match(/\d[\d,.%]*/g) || []) if (!inside.includes(n.replace(/[.,]$/, '').toLowerCase())) return null;
  // a capitalised word is a name (the first word only when it is not an
  // ordinary English word: "Pricing actions" is fine, "Nippon copies ..." is not)
  // 31 Dec (Sneha, 1 to 15 December: two paragraphs lost their headings,
  // "Sustainability ..." and "Climate-resilient ..."): another form of an ordinary word
  // is ordinary too, a word with a hyphen is read part by part, and in a heading written
  // With Capitals Everywhere every ordinary word is just a word
  const capitals = words.length > 2 && words.filter((w) => /^\p{L}{4,}/u.test(w)).every((w) => /^\p{Lu}/u.test(w));
  for (const [i, w] of words.entries()) {
    const bare = w.replace(/[^\p{L}\p{N}&'’-]/gu, '');
    if (!/^\p{Lu}/u.test(bare) || inside.includes(bare.toLowerCase())) continue;
    if ((i === 0 || capitals) && bare.split('-').filter(Boolean).every((x) => inside.includes(x.toLowerCase()) || ordinaryWord(x))) continue;
    return null;
  }
  return h;
}

// "... rather than a newly appointed CFO announcement", "... does not provide
// a direct FMCG industry update", "this is not a new appointment"
const OFF_WHAT = '(?:update|updates|announcement|announcements|outlook|news|appointment|appointments)';
const OFF_QUESTION = new RegExp([
  `\\brather than (?:a|an|any) (?:[\\w'’-]+ ){0,5}${OFF_WHAT}\\b`,
  `\\b(?:does|do|did) not (?:provide|give|offer|report|show|include|add) (?:a|an|any) (?:[\\w'’-]+ ){0,5}${OFF_WHAT}\\b`,
  `\\b(?:is|are|was|were) not (?:a|an) (?:[\\w'’-]+ ){0,4}${OFF_WHAT}\\b`,
  // 24 Dec (Sneha, dashboard, CFO question again): "... shows Kaushik Ghosh
  // as CFO signing the certificate, not a new appointment"
  `, not (?:a|an|any) (?:[\\w'’-]+ ){0,3}${OFF_WHAT}\\b`,
].join('|'), 'i');
// 24 Dec (Sneha's check questions, "Which sustainable coatings research
// networks launched recently?": paragraphs said "... rather than a newly
// launched research network" and "it does not name a newly launched
// sustainable coatings research network"): the same self-told "this is not
// what was asked", with a word of the QUESTION in place of the fixed words
// above. Only with a "new / direct / specific ..." word before it (small
// grammar set), so "a platform rather than a paint company" stays.
const OFF_QUAL = '(?:new|newly|direct|directly|specific|recent|recently|current|currently|actual|dedicated|distinct)';
const QUESTION_SKIP = new Set(['what', 'which', 'when', 'where', 'whom', 'whose', 'does', 'have', 'with', 'from', 'that', 'this', 'there', 'their', 'about', 'into', 'over', 'under', 'latest', 'recent', 'recently', 'newly', 'today', 'week', 'month', 'year', 'give', 'tell', 'show', 'list', 'please', 'your', 'more', 'most', 'some', 'many', 'much', 'doing', 'done', 'were', 'been', 'being', 'they', 'them', 'will', 'would', 'could', 'should', 'happening', 'lately', 'any', 'are', 'the', 'and', 'for', 'our', 'did', 'has', 'was', 'who', 'how', 'why', 'new']);
function offQuestionFor(question) {
  const words = [...new Set(String(question || '').toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').split(' ')
    .filter((w) => w.length >= 3 && /[a-z]/.test(w) && !QUESTION_SKIP.has(w))
    .map((w) => w.replace(/(ies)$/, 'y').replace(/(es|s|ed|ing)$/, '')).filter((w) => w.length >= 3))];
  if (!words.length) return OFF_QUESTION;
  const q = `(?:${words.join('|')})[a-z]*`;
  const gap = "(?:[\\w'’-]+ )";
  return new RegExp([
    OFF_QUESTION.source,
    `\\brather than (?:a|an|any) ${gap}{0,2}${OFF_QUAL} ${gap}{0,4}${q}\\b`,
    // 24 Dec (dashboard: "they do not report the launch of a new external sustainable coatings research network"): up to 4 words before the "new" word
    `\\b(?:does|do|did) not (?:provide|give|offer|report|show|include|add|name|mention|describe|identify|cover|list) ${gap}{0,4}${OFF_QUAL} ${gap}{0,5}${q}\\b`,
    `\\b(?:is|are|was|were) not (?:a|an) ${gap}{0,2}${OFF_QUAL} ${gap}{0,4}${q}\\b`,
    // "... but they are not described as newly launched research networks"
    `\\b(?:is|are|was|were) not (?:described|reported|presented|listed|named|shown) as (?:a |an )?${gap}{0,2}${OFF_QUAL} ${gap}{0,4}${q}\\b`,
    `, not (?:a|an|any) ${OFF_QUAL} ${gap}{0,3}${q}\\b`,
  ].join('|'), 'i');
}
// 24 Dec (Sneha, dashboard: the CFO paragraph was left out, and the AI put the
// same "Berger's report shows its CFO, not a new appointment" line in the
// SUMMARY): a summary sentence that says itself it is not what was asked is
// taken out too. Never the first sentence (the direct answer stays as before).
const withoutOffQuestion = (text, question = '') => {
  const off = offQuestionFor(question);
  const all = sentencesOf(text);
  const kept = all.filter((s, k) => k === 0 || !off.test(clean(s)));
  return { text: kept.join(' '), out: all.filter((s) => !kept.includes(s)) };
};
// 29 Dec (Sneha, dashboard "what are the risks for asian paints": the
// paragraphs said every risk of the Risks list again, with "which suggests",
// "points to", "possible" added, so the wording check missed them): the words
// the answer's paragraphs use in at least 3 sentences (and a quarter of them)
// are its linking words. Found from the answer itself, no word list.
function linkingWordsOf(details) {
  const texts = (Array.isArray(details) ? details : []).map((d) => (d && typeof d === 'object' ? d.text : d)).filter((t) => typeof t === 'string');
  const sentences = texts.flatMap((t) => sentencesOf(t));
  const need = Math.max(3, Math.ceil(sentences.length / 4));
  const count = new Map();
  for (const x of sentences) for (const w of new Set(stemsOf(x))) count.set(w, (count.get(w) || 0) + 1);
  return new Set([...count].filter(([, n]) => n >= need).map(([w]) => w));
}
// table: the text of the comparison table shown under the answer (29 Dec,
// Sneha, "Compare Berger and Asian Paints": every paragraph said the table's
// cells again in other words). A sentence whose figures, names and wording
// are all in the table is left out; other lists are not used here.
// 29 Dec (Sneha, dashboard: "Compare Berger and Asian paints" and "trends in
// indian paint industry"): a paragraph told one row of the table or one trend
// again in its own words ("Berger has pushed into luxury interiors through its
// 108 line ... [3][5][6][7]" = the products row, sources [3][5] and [6][7]).
// A sentence whose sources are ALL sources of ONE main part (a table row or a
// trend, risk, idea or gap), with every figure and name of it there and half
// of its wording, says that part again.
const SAME_SOURCES_COVER = 0.5;
// a detail paragraph is left out when at least this share of its sentences
// tell the main part below again (30 Dec: 2 of 3, 1 of 1; 1 of 2 stays)
const MAIN_REPEAT_SHARE = 0.6;
// a sentence counts as telling the main part again when this share of its
// words is there (other wording counts too: "Counterfeit products also suggest
// a risk to brand trust" = the risk "Counterfeits can harm brand trust");
// it only decides with the share above, a sentence alone is never left out
const MAIN_REPEAT_COVER = 0.65;
const citedIn = (t) => [...new Set([...String(t).matchAll(/\[(\d+)\]/g)].map((m) => Number(m[1])))];
function restatesOnePart(sentence, parts, skip) {
  const cited = citedIn(sentence);
  if (!cited.length) return false;
  return (parts || []).some((p) => {
    const own = new Set(p.sources || []);
    return own.size > 0 && cited.every((n) => own.has(n)) && restates(sentence, p.text, skip, SAME_SOURCES_COVER);
  });
}
// a sentence about OUR INTELLIGENCE not having something (small grammar set)
const NOT_IN_INTELLIGENCE = /^(?:our intelligence|the intelligence)\b[^.]*?\b(?:does not|doesn['’]t|do not|did not|has no|have no|is limited|lacks?|cannot|can not|gives no|shows no)\b/i;
const onlyNotInIntelligence = (s) => NOT_IN_INTELLIGENCE.test(clean(s).trim());
function checkDetails(details, check, above, shown, question = '', table = '', parts = []) {
  const paragraphs = [];
  const problems = [];
  const written = sentencesOf(above);
  const offQuestion = offQuestionFor(question);
  const skip = table || (parts || []).length ? linkingWordsOf(details) : null;
  for (const [k, item] of (Array.isArray(details) ? details : []).slice(0, DETAILED_MAX_PARAGRAPHS).entries()) {
    // a paragraph is {heading, text} (report style) or plain text
    const raw = item && typeof item === 'object' ? item.text : item;
    const wanted = item && typeof item === 'object' ? item.heading : null;
    if (typeof raw !== 'string' || !clean(raw)) continue;
    // 23 Dec (Sneha, dashboard: "Who are newly appointed CFOs" ended with a
    // paragraph on Berger's CFO certificate saying itself "a statutory
    // certification reference rather than a newly appointed CFO
    // announcement"; "updates on automobile industry" had a paragraph on
    // GDP): a paragraph that says ITSELF that what it tells is not what was
    // asked (small grammar patterns, OFF_QUESTION) is left out whole
    if (offQuestion.test(clean(raw))) { problems.push(`detail ${k + 1}: left out (it says itself it is not what was asked): ${cutAt(clean(raw), 100)}`); continue; }
    const res = check(raw);
    problems.push(...res.problems.map((x) => `detail ${k + 1}: ${x}`));
    if (!res.ok) { problems.push(`detail ${k + 1}: left out (did not pass the check)`); continue; }
    const kept = [];
    // 30 Dec (Sneha, n1 test: "What can I expect in future of Paint industry"
    // kept 55 words, 222 sentences were left out in 51 answers; a paragraph
    // lost its facts one sentence at a time and a one-line "our intelligence
    // suggests the direction is ..." was left): a sentence that tells the
    // main part below again (table, trends, risks ...) is no longer left out
    // alone. Only a paragraph that MOSTLY tells it again is left out
    // (MAIN_REPEAT_SHARE of its sentences); a small repeat stays, with the
    // paragraph whole. A sentence copied word for word stays left out.
    const mainAgain = [];
    for (const s of sentencesOf(res.text)) {
      if ([...written, ...kept].some((w) => copies(s, w))) { problems.push(`detail ${k + 1}: left out (repeats a sentence above): ${cutAt(s, 100)}`); continue; }
      if (restates(s, [...written, ...kept].join(' '))) { problems.push(`detail ${k + 1}: left out (says again facts already written above): ${cutAt(s, 100)}`); continue; }
      if (shown.some((w) => copies(s, w))) { problems.push(`detail ${k + 1}: left out (copies a point shown below): ${cutAt(s, 100)}`); continue; }
      if (table && restates(s, table, skip, MAIN_REPEAT_COVER)) mainAgain.push({ s, why: 'says again what the main part below shows: the comparison table, trends, opportunities, risks or gaps' });
      else if (restatesOnePart(s, parts, skip)) mainAgain.push({ s, why: 'says again one row or point of the main part below, with the same sources' });
      // a reading that points back ("This suggests ...") right after a
      // sentence that tells the main part again goes with that sentence
      else if (kept.length && LEANS_BACK.test(s) && mainAgain.some((x) => x.s === kept[kept.length - 1])) mainAgain.push({ s, why: 'its reading of a sentence that says the main part below again' });
      kept.push(s);
    }
    if (mainAgain.length && mainAgain.length >= MAIN_REPEAT_SHARE * kept.length) {
      problems.push(...mainAgain.map((x) => `detail ${k + 1}: left out (${x.why}): ${cutAt(x.s, 100)}`));
      problems.push(`detail ${k + 1}: left out (${mainAgain.length} of its ${kept.length} sentences tell the main part below again)`);
      continue;
    }
    if (mainAgain.length) problems.push(`detail ${k + 1}: kept whole (only ${mainAgain.length} of its ${kept.length} sentences tell the main part below again)`);
    const own = kept.filter((s) => !isNoGap(s));
    if (own.length < kept.length) problems.push(`detail ${k + 1}: left out (a "nothing important was missing" sentence)`);
    kept.length = 0; kept.push(...own);
    if (!kept.length) continue;
    // 29 Dec (Sneha, dashboard: "Quarterly coverage note: Our intelligence also
    // notes a quarterly revenue figure covering Q3FY26, but does not provide the
    // amount here"; compare: "Financials and margin pressure: Our intelligence
    // does not show comparable Asian Paints quarterly financials here"): a
    // paragraph that only says what our intelligence does not have tells the
    // user nothing (the limits under the answer say it), so it is left out
    if (kept.every(onlyNotInIntelligence)) { problems.push(`detail ${k + 1}: left out (only says what our intelligence does not have): ${cutAt(kept[0], 100)}`); continue; }
    // 15 Dec (TEST: "Capacity and channel push" showed only "This could
    // intensify competition ..."): a paragraph that starts by pointing back
    // has lost its first fact, so the whole paragraph is left out
    if (LEANS_BACK.test(kept[0])) { problems.push(`detail ${k + 1}: left out (starts by pointing back, its fact was left out): ${cutAt(kept[0], 100)}`); continue; }
    const body = kept.join(' ');
    const heading = wanted ? headingOf(wanted, body, question) : null;
    const lostFirst = startWords(raw) !== startWords(kept[0]);
    if (lostFirst && wanted && !heading) { problems.push(`detail ${k + 1}: left out (its first sentence and its heading were left out, the rest would sit under the heading above): ${cutAt(kept[0], 100)}`); continue; }
    if (lostFirst && (POINTS_BACK_EARLY.test(kept[0]) || POINTS_BACK_ANYWHERE.test(kept[0]) || DEFINITE_BACK(kept[0]))) { problems.push(`detail ${k + 1}: left out (its first sentence was left out and the next one points back to it): ${cutAt(kept[0], 100)}`); continue; }
    written.push(...kept);
    if (wanted && !heading) problems.push(`detail ${k + 1}: heading left out (too long, or a number or name not in its paragraph): ${cutAt(wanted, 80)}`);
    paragraphs.push(heading ? `#### ${heading}\n\n${body}` : body);
  }
  // 21 Dec (TEST: "Berger's 3-4% increase was from late October ..." showed
  // under "Hike sizes", the company's own report under "Other company
  // ratings"): a paragraph whose heading was left out read as part of the
  // section above it. Paragraphs without a heading go first, right under the
  // direct answer; the sections with headings follow (each order kept).
  const headed = (p) => p.startsWith('#### ');
  // 30 Dec (Sneha, answer layout): a heading with only ONE sentence under it
  // looked like thin content. The heading is taken off; the sentence stays and
  // goes with the paragraphs without a heading, right under the direct answer
  // (not under another heading: the 21 Dec rule above).
  for (let i = 0; i < paragraphs.length; i += 1) {
    if (!headed(paragraphs[i])) continue;
    const body = paragraphs[i].replace(/^#### [^\n]*\n\n/, '');
    if (sentencesOf(body).length === 1) { paragraphs[i] = body; problems.push(`detail paragraph: heading taken off (only one sentence under it): ${cutAt(body, 80)}`); }
  }
  if (paragraphs.some(headed) && paragraphs.some((p) => !headed(p))) {
    const plain = paragraphs.filter((p) => !headed(p));
    const titled = paragraphs.filter(headed);
    paragraphs.length = 0;
    paragraphs.push(...plain, ...titled);
  }
  return { paragraphs, problems };
}

module.exports = { pointText, checkDetails, onlyNotInIntelligence, copies, restates, saidAbove, linkingWordsOf, restatesOnePart, sentencesOf, headingOf, withoutNoGapLines, withoutOffQuestion, offQuestionFor };
