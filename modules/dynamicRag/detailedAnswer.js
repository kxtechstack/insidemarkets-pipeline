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

/**
 * The detail paragraphs, each checked with the same check as the answer.
 * @param details  the AI's detail paragraphs
 * @param check    (text) -> { ok, problems, text } (checkSummary with the same arguments)
 * @param above    the checked direct answer
 * @param shown    texts of the points shown in the parts below the answer
 * @returns { paragraphs: [text], problems: [text] }
 */
function checkDetails(details, check, above, shown) {
  const paragraphs = [];
  const problems = [];
  const written = sentencesOf(above);
  for (const [k, raw] of (Array.isArray(details) ? details : []).slice(0, DETAILED_MAX_PARAGRAPHS).entries()) {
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
    if (!kept.length) continue;
    written.push(...kept);
    paragraphs.push(kept.join(' '));
  }
  return { paragraphs, problems };
}

module.exports = { pointText, checkDetails, copies, sentencesOf };
