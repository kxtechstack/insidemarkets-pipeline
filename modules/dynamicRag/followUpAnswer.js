/**
 * modules/dynamicRag/followUpAnswer.js
 *
 * STEP 4, Stage 2 (11 Dec 2026): questions about the LATEST answer itself,
 * answered from that answer, with NO new search.
 *
 *   source  "where is point 2 from?", "source for the 30,680 figure?"
 *           -> code finds the point(s) in the answer and shows exactly the
 *              sources under them (no AI).
 *   reword  "make it shorter", "as a table", "in simple words"
 *           -> one AI call says the same answer differently. Code checks it:
 *              no new numbers, no new names, only source numbers the answer
 *              has. A failed check -> the answer as it was (never a changed fact).
 *
 * ("explain point 2" is a new question: followUp.js writes it in full and
 * the normal chat answers it.)
 *
 * Everything works from what every answer already saves in dr_messages
 * (payload: summary, sections with their points and source numbers,
 * sources, confidence). No new table, no new column.
 */

const {
  ANSWER_TEXT, FOLLOW_UP_PARTS_MAX, FOLLOW_UP_PART_CHARS, FOLLOW_UP_TEXT,
  FOLLOW_UP_REWORD_PROMPT_ID, FOLLOW_UP_REWORD_MAX_GROWTH, FOLLOW_UP_TIMEOUT_MS,
} = require('./chatConfig');

const cut = (t, n) => { const s = String(t || '').replace(/\s+/g, ' ').trim(); return s.length > n ? `${s.slice(0, n - 3)}...` : s; };
const plain = (t) => String(t || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const nums = (v) => (Array.isArray(v) ? v.map(Number).filter((n) => Number.isInteger(n) && n > 0) : []);
const citesIn = (t) => [...String(t || '').matchAll(/\[(\d+)\]/g)].map((m) => Number(m[1]));

/**
 * The parts of a saved answer, numbered per section as the user sees them:
 *   { key: 'Summary 2', text, sources: [n] }
 * The top paragraph is the part 'Top paragraph'.
 */
function partsOf(answer) {
  if (!answer) return [];
  const parts = [];
  const top = String(answer.summary || '').split(/\n\s*\n/)[0];
  if (top.trim()) parts.push({ key: 'Top paragraph', text: top.replace(/\[\d+\]/g, '').trim(), sources: [...new Set(citesIn(top))] });
  for (const s of Array.isArray(answer.sections) ? answer.sections : []) {
    const title = String(s.title || '').trim() || 'Part';
    if (s.kind === 'points') {
      (s.points || []).forEach((p, i) => parts.push({
        key: `${title} ${i + 1}`, text: [p.heading, p.text, p.why].filter(Boolean).join(' — '), main: p.text || '', sources: nums(p.sources),
      }));
    } else if (s.kind === 'table') {
      (s.rows || []).forEach((r, i) => parts.push({
        key: `${title} row ${i + 1}`,
        text: `${r.point}: ${(r.cells || []).map((c, j) => `${(s.sides || [])[j] || ''} ${c && c.text ? c.text : ''}`.trim()).join(' | ')}`,
        sources: [...new Set((r.cells || []).flatMap((c) => nums(c && c.sources)))],
        // each cell with its own sources: a number asked about keeps only the
        // sources of the cell that holds it (not the other side's)
        cells: (r.cells || []).map((c) => ({ text: (c && c.text) || '', sources: nums(c && c.sources) })),
      }));
      // the notes under a table are "remarks", not "points" (11 Dec VPS:
      // "where is point 3 from?" picked the 3rd note under the table)
      (s.differences || []).forEach((d, i) => parts.push({ key: `${title} remark ${i + 1}`, text: d.text, sources: nums(d.sources) }));
    } else if (s.kind === 'list') {
      (s.items || []).forEach((it, i) => parts.push({ key: `${title} ${i + 1}`, text: [it.title, it.date].filter(Boolean).join(', '), sources: nums(it.sources) }));
    }
  }
  return parts.filter((p) => p.text);
}

/** The parts as the AI is shown them (short). */
function partsText(parts) {
  return parts.slice(0, FOLLOW_UP_PARTS_MAX).map((p) => `- ${p.key}: ${cut(p.text, FOLLOW_UP_PART_CHARS)}`).join('\n');
}

// "30,680.2" and "30680.2" are the same number; "₹2,000" -> "2000"
const numbersIn = (t) => [...String(t || '').replace(/(\d),(?=\d)/g, '$1').matchAll(/\d+(?:\.\d+)?/g)].map((m) => m[0].replace(/\.0+$/, ''));

/**
 * Which parts the user means (no AI): the parts the AI named (by key), and
 * every part holding a number the user typed or the AI named.
 */
function findParts(parts, { keys = [], numbers = [] } = {}) {
  const wanted = new Set(keys.map(plain).filter(Boolean));
  const byKey = parts.filter((p) => wanted.has(plain(p.key)));
  const nums2 = [...new Set(numbers.flatMap(numbersIn))].filter((n) => n.length >= 2 || Number(n) > 9);
  const holds = (t) => nums2.some((n) => numbersIn(t).includes(n));
  const byNumber = nums2.length ? parts.filter((p) => holds(p.text)).map((p) => {
    if (!p.cells) return p;
    const cells = p.cells.filter((c) => holds(c.text));
    return cells.length ? { ...p, sources: [...new Set(cells.flatMap((c) => c.sources))] } : p;
  }) : [];
  const out = [];
  for (const p of [...byKey, ...byNumber]) if (!out.some((o) => o.key === p.key)) out.push(p);
  return out;
}

// the answer as the screen shows it: every source number a link
const withLinks = (text, sources) => String(text || '')
  .replace(/\[(\d+)\](?!\()/g, (m, n) => (sources.some((x) => x.n === Number(n)) ? `[[${n}]](#source-${n})` : m));

function answerObject(summary, sections, confidence, sources) {
  const { renderAnswer } = require('./generateAnswer');
  const conf = confidence && confidence.label ? confidence : { level: 'some', label: ANSWER_TEXT.confidence.some };
  return {
    status: 'answered', summary, summary_by: 'code', sections, confidence: conf, limits: [], sources, other_sources: [],
    answer_text: renderAnswer(summary, sections, conf, [], sources),
    body: withLinks(renderAnswer(summary, sections, conf, [], sources, false), sources),
  };
}

/** "where is point 2 from?": the parts found and exactly their sources (no AI). */
function sourceAnswer(answer, found) {
  const used = new Set(found.flatMap((p) => p.sources));
  const sources = (Array.isArray(answer.sources) ? answer.sources : []).filter((s) => used.has(Number(s.n)));
  const sections = [{ title: FOLLOW_UP_TEXT.source_title, kind: 'points', points: found.map((p) => ({ text: `${p.key}: ${p.text}`, kind: null, sources: p.sources })) }];
  return answerObject(FOLLOW_UP_TEXT.source_intro, sections, answer.confidence, sources);
}

// The answer text the AI rewords: the saved answer without its evidence
// line, limits and source list (11 Dec VPS: the evidence line came back as a
// sentence and as a table row; the screen adds it under the answer anyway).
const answerWithoutSources = (text) => String(text || '')
  .split(`**${ANSWER_TEXT.sources_title}:**`)[0]
  .split(`**${ANSWER_TEXT.evidence_title}:**`)[0]
  .split(`**${ANSWER_TEXT.limits_title}:**`)[0].trim();

/**
 * Code's check of a reworded answer (no AI, no database).
 * @returns { ok, problems: [] }
 */
function checkReword(original, reworded, typed, isCommon) {
  const problems = [];
  const out = String(reworded || '').trim();
  if (!out) return { ok: false, problems: ['the reworded answer is empty'] };
  if (out.length > Math.max(400, original.length * FOLLOW_UP_REWORD_MAX_GROWTH)) problems.push('the reworded answer is much longer than the answer');
  const have = new Set(citesIn(original));
  const badCites = [...new Set(citesIn(out).filter((n) => !have.has(n)))];
  if (badCites.length) problems.push(`source numbers the answer does not have: ${badCites.join(', ')}`);
  // numbers: leave out source numbers and list / table numbering
  const bare = (t) => String(t).replace(/\[\d+\]/g, ' ').replace(/^\s*(?:[-*]\s*)?\d+[.)]\s/gm, ' ');
  const known = new Set([...numbersIn(bare(original)), ...numbersIn(typed)]);
  const newNumbers = [...new Set(numbersIn(bare(out)).filter((n) => !known.has(n)))];
  if (newNumbers.length) problems.push(`numbers the answer does not have: ${newNumbers.join(', ')}`);
  // names: an uncommon word must be in the answer or typed
  const words = new Set([...plain(original).split(' '), ...plain(typed).split(' ')]);
  const newNames = [...new Set(plain(bare(out)).split(' ').filter((w) => w && /\p{L}/u.test(w) && !words.has(w) && !isCommon(w)))];
  if (newNames.length) problems.push(`names or words the answer does not have: ${newNames.slice(0, 10).join(', ')}`);
  // 11 Dec (Sneha: "make it shorter should give short for the entire answer,
  // not just the top paragraph"): an answer with sections reworded into its
  // top paragraph only is refused (90% of its longer words are the top
  // paragraph's and it holds no list or table)
  const top = original.split(/\n\s*\n/)[0];
  if (/^\s*(?:###|[-*] |\|)/m.test(original.slice(top.length))) {
    const topWords = new Set(plain(top).split(' ').filter((w) => w.length >= 4));
    const outWords = plain(bare(out)).split(' ').filter((w) => w.length >= 4);
    const hasList = /^\s*(?:[-*] |\d+[.)] |\|)/m.test(out);
    if (!hasList && outWords.length && outWords.filter((w) => topWords.has(w)).length / outWords.length >= 0.9) {
      problems.push('it is only the top paragraph of the answer, not the whole answer said shorter');
    }
  }
  return { ok: problems.length === 0, problems };
}

/**
 * "make it shorter": one AI call, checked. A failed call or check -> the
 * answer as it was, with one line saying so (never a changed fact).
 * @returns { answer, attempts, why }
 */
async function rewordAnswer(answer, savedText, typed, deps) {
  const original = answerWithoutSources(savedText);
  const sources = Array.isArray(answer.sources) ? answer.sources : [];
  const asItWas = (why, attempts) => ({
    answer: answerObject(`${FOLLOW_UP_TEXT.reword_failed}\n\n${original}`, [], answer.confidence, sources), attempts, why,
  });
  if (!original) return asItWas('the answer above has no text', 0);
  let prompt = null;
  try { prompt = await deps.getPrompt(FOLLOW_UP_REWORD_PROMPT_ID); } catch (e) { prompt = null; }
  if (!prompt) return asItWas(`the prompt ${FOLLOW_UP_REWORD_PROMPT_ID} is missing or switched off`, 0);
  let reply;
  try {
    reply = await deps.askReword([{ role: 'system', content: prompt },
      { role: 'user', content: `The answer:\n"""\n${original}\n"""\n\nWhat the user asks:\n"""\n${typed}\n"""` }]);
  } catch (err) {
    return asItWas(`the AI call failed (${err.message})`, 1);
  }
  const text = String(reply || '').replace(/^```[a-z]*\s*/i, '').replace(/```\s*$/, '').trim();
  // 11 Dec VPS ("okay" -> the whole answer again): a "reworded" answer that
  // is the same as the answer (95% of the words both ways, about as long) is
  // no rewording: the message is not about the answer (the normal chat replies)
  const ws = (t) => plain(String(t).replace(/\[\d+\]/g, ' ')).split(' ').filter((w) => w.length >= 3);
  const a = ws(original); const b = ws(text); const A = new Set(a); const B = new Set(b);
  const share = (x, Y) => (x.length ? x.filter((w) => Y.has(w)).length / x.length : 0);
  if (b.length && share(a, B) >= 0.95 && share(b, A) >= 0.95 && b.length >= a.length * 0.9) {
    return { answer: null, attempts: 1, unchanged: true, why: 'the reworded answer is the same as the answer: the message is not about the answer' };
  }
  const check = checkReword(original, text, typed, deps.isCommon);
  if (!check.ok) return asItWas(`the reworded answer was refused (${check.problems.join('; ')})`, 1);
  const cited = new Set(citesIn(text));
  const shown = cited.size ? sources.filter((s) => cited.has(Number(s.n))) : sources;
  return { answer: answerObject(text, [], answer.confidence, shown), attempts: 1, why: 'the answer above said differently' };
}

module.exports = {
  partsOf, partsText, findParts, sourceAnswer, rewordAnswer, checkReword, answerWithoutSources, numbersIn,
  rewordTimeout: FOLLOW_UP_TIMEOUT_MS,
};
