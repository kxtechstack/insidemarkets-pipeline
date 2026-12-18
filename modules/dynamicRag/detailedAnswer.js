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

// 15 Dec (TEST): "Nothing important for the question was reported as
// missing [1][3]." says nothing: taken out (small grammar pattern)
const NO_GAP = /^nothing(?:\s+(?:important|significant|major|key|else|relevant))?\b.*\b(?:missing|not\s+found|left\s+out)\b/i;
// 19 Dec (QatarEnergy answer: "No other important information was found [1]."):
// the same sentence written with "No ... information was found"
const NO_GAP_2 = /^no\s+(?:other\s+|further\s+|additional\s+)?(?:important\s+|significant\s+|major\s+|key\s+|relevant\s+)?(?:information|details?|facts?|news|data)\s+(?:was|were)\s+(?:found|reported|given|available)\b/i;
const isNoGap = (s) => NO_GAP.test(s) || NO_GAP_2.test(String(s).trim());
const withoutNoGapLines = (text) => sentencesOf(text).filter((s) => !isNoGap(s)).join(' ');
// a paragraph whose first sentence points back ("This suggests ...", "These
// moves ...") has lost what it points to: it is not shown (small grammar set)
const LEANS_BACK = /^["']?(?:this|that|these|those|it|its|they|their|such|both|also|however|but)\b/i;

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
function headingOf(raw, text, question) {
  const h = clean(raw).replace(/^#+\s*/, '').replace(/[*_`]/g, '').replace(/[.:;,\s]+$/, '');
  if (!h || h.length > HEADING_MAX_CHARS || /\[\d+\]/.test(h)) return null;
  const words = h.split(' ');
  if (words.length > HEADING_MAX_WORDS) return null;
  const inside = `${text} ${question || ''}`.toLowerCase();
  for (const n of h.match(/\d[\d,.%]*/g) || []) if (!inside.includes(n.replace(/[.,]$/, '').toLowerCase())) return null;
  // a capitalised word is a name (the first word only when it is not an
  // ordinary English word: "Pricing actions" is fine, "Nippon copies ..." is not)
  const ordinary = (w) => require('./runWorkflow').isCommonWord(w);
  for (const [i, w] of words.entries()) {
    const bare = w.replace(/[^\p{L}\p{N}&'’-]/gu, '');
    if (!/^\p{Lu}/u.test(bare) || inside.includes(bare.toLowerCase())) continue;
    if (i === 0 && ordinary(bare)) continue;
    return null;
  }
  return h;
}

function checkDetails(details, check, above, shown, question = '') {
  const paragraphs = [];
  const problems = [];
  const written = sentencesOf(above);
  for (const [k, item] of (Array.isArray(details) ? details : []).slice(0, DETAILED_MAX_PARAGRAPHS).entries()) {
    // a paragraph is {heading, text} (report style) or plain text
    const raw = item && typeof item === 'object' ? item.text : item;
    const wanted = item && typeof item === 'object' ? item.heading : null;
    if (typeof raw !== 'string' || !clean(raw)) continue;
    const res = check(raw);
    problems.push(...res.problems.map((x) => `detail ${k + 1}: ${x}`));
    if (!res.ok) { problems.push(`detail ${k + 1}: left out (did not pass the check)`); continue; }
    const kept = [];
    for (const s of sentencesOf(res.text)) {
      if ([...written, ...kept].some((w) => copies(s, w))) { problems.push(`detail ${k + 1}: left out (repeats a sentence above): ${cutAt(s, 100)}`); continue; }
      if (shown.some((w) => copies(s, w))) { problems.push(`detail ${k + 1}: left out (copies a point shown below): ${cutAt(s, 100)}`); continue; }
      kept.push(s);
    }
    const own = kept.filter((s) => !isNoGap(s));
    if (own.length < kept.length) problems.push(`detail ${k + 1}: left out (a "nothing important was missing" sentence)`);
    kept.length = 0; kept.push(...own);
    if (!kept.length) continue;
    // 15 Dec (TEST: "Capacity and channel push" showed only "This could
    // intensify competition ..."): a paragraph that starts by pointing back
    // has lost its first fact, so the whole paragraph is left out
    if (LEANS_BACK.test(kept[0])) { problems.push(`detail ${k + 1}: left out (starts by pointing back, its fact was left out): ${cutAt(kept[0], 100)}`); continue; }
    written.push(...kept);
    const body = kept.join(' ');
    const heading = wanted ? headingOf(wanted, body, question) : null;
    if (wanted && !heading) problems.push(`detail ${k + 1}: heading left out (too long, or a number or name not in its paragraph): ${cutAt(wanted, 80)}`);
    paragraphs.push(heading ? `#### ${heading}\n\n${body}` : body);
  }
  return { paragraphs, problems };
}

module.exports = { pointText, checkDetails, copies, sentencesOf, headingOf, withoutNoGapLines };
