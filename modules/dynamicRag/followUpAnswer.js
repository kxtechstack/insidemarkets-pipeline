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

/**
 * 31 Dec (Sneha: "give me in 3 points", then "explain point 2" explained point 2
 * of the LONG answer before it, not the point 2 on her screen): a reworded reply
 * (shorter, points, a table) has only its text, so its points, table rows or
 * sentences are read from it, numbered as the user sees them.
 * @returns an answer with sections (partsOf numbers them), or null when it is
 * not a short version (rewording failed: the answer as it was is shown there)
 */
function shortAnswerParts(answer) {
  const text = String((answer && answer.summary) || '').trim();
  if (!text || text.startsWith(FOLLOW_UP_TEXT.reword_failed)) return null;
  const bare = (t) => String(t).replace(/\s*\[\d+\]/g, '').replace(/\*\*/g, '').replace(/\s+([.,;:])/g, '$1').trim();
  const point = (t) => ({ text: bare(t), sources: [...new Set(citesIn(t))] });
  const intro = [];
  const items = [];
  const table = [];
  for (const line of text.split('\n')) {
    if (/^\s*\|/.test(line)) { table.push(line); continue; }
    const item = line.match(/^\s*(?:[-*•]|\d+[.)])\s+(\S.*)$/);
    if (item) items.push(item[1]);
    else if (line.trim() && items.length && !/^\s*#/.test(line)) items[items.length - 1] += ` ${line.trim()}`;
    else if (!items.length && !table.length) intro.push(line);
  }
  const cellsOf = (line) => line.trim().replace(/^\||\|$/g, '').split('|').map((c) => c.trim());
  const rows = table.filter((l) => !/^[\s|:-]+$/.test(l)).map(cellsOf);
  const sections = [];
  let summary = intro.join('\n').trim();
  if (rows.length > 1) sections.push({ title: 'Comparison', kind: 'table', sides: rows[0].slice(1), rows: rows.slice(1).map((r) => ({ point: bare(r[0]), cells: r.slice(1).map(point) })), differences: [] });
  if (items.length) sections.unshift({ title: 'Summary', kind: 'points', points: items.map(point) });
  // plain sentences ("in 2 lines"): each sentence is a point
  if (!sections.length) { sections.push({ title: 'Summary', kind: 'points', points: sentencesIn(text).map(point) }); summary = ''; }
  return { ...answer, summary, sections };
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
  // 31 Dec ("make it shorter" was refused for "raises", "grows", "expands",
  // "integrates"): another form of a word of the answer or of an ordinary English
  // word is not a new name
  const words = new Set([...plain(original).split(' '), ...plain(typed).split(' ')]);
  const starts = new Set([...words].filter((w) => w.length >= 6).map((w) => w.slice(0, 6)));
  const forms = (w) => [w.replace(/ies$/, 'y'), w.replace(/s$/, ''), w.replace(/es$/, ''), w.replace(/d$/, ''), w.replace(/ed$/, ''), w.replace(/ing$/, ''), w.replace(/ing$/, 'e'), w.replace(/(.)\1(?:ed|ing)$/, '$1')]
    .filter((x) => x !== w && x.length >= 3);
  const isKnown = (w) => words.has(w) || isCommon(w) || forms(w).some((x) => words.has(x) || isCommon(x)) || (w.length >= 6 && starts.has(w.slice(0, 6)));
  const newNames = [...new Set(plain(bare(out)).split(' ').filter((w) => w && /\p{L}/u.test(w) && !isKnown(w)))];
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

// ── How short the user wants it ──────────────────────────────────────────
// 31 Dec (Sneha: "make it shorter" was still 78% as long; "give me in 3
// points" repeated the whole answer): the length asked is worked out here, the
// reply is checked against it and asked for once more, and when that fails too
// the short version is put together by code from the answer's own points (its
// own words and sources), so the whole answer is never repeated.
const COUNTS = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10 };
const COUNT_ASKED = new RegExp(`\\b(\\d{1,2}|${Object.keys(COUNTS).join('|')})\\s+(?:(?!(?:in|of|to|for|as|by|from|days?|weeks?|months?|quarters?|years?)\\b)[a-z]+\\s+){0,2}(points?|bullets?|things|takeaways?|lines?|sentences?)\\b`);
const SHORT_ASKED = /\b(short|shorter|shorten|shortly|brief|briefer|briefly|concise|crisp|compress|condense|summari[sz]e|summary|tldr|tl dr|main points?|key points?|smaller|less)\b/;
const SHORT_FROM_WORDS = 60;       // an answer this short is not made shorter
const WORDS_PER_POINT = 45;
const bareText = (t) => String(t || '').replace(/\[\d+\]/g, ' ');
const wordCount = (t) => (bareText(t).match(/[\p{L}\p{N}][^\s|]*/gu) || []).length;
// sentences: every sentence of an answer ends with its source numbers ("... [2]."
// or "... . [2]"), so "Rs. 825" or "Co., Ltd." never cuts one
const bySources = (t) => String(t || '').replace(/([.!?])\s*((?:\[\d+\]\s*)+)(?=\s|$|\p{Lu})/gu, ' $2$1 ').split(/(?<=\]\s*[.!?])\s+|\n+/u).map((x) => x.replace(/\s+/g, ' ').replace(/\s+(?=\[)/g, ' ').trim()).filter((x) => /\p{L}/u.test(x));
const sentencesIn = (t) => bySources(String(t || '').replace(/^\s*(?:[-*•]|\d+[.)])\s+/gm, ''));
const listItems = (t) => String(t || '').split('\n').filter((l) => /^\s*(?:[-*•]|\d+[.)])\s+\S/.test(l));

/** What length the message asks for: { count, lines, maxWords } or null (a table, simple words ...). */
function lengthAsked(typed, original) {
  const words = wordCount(original);
  if (words <= SHORT_FROM_WORDS) return null;
  const t = plain(typed);
  const m = t.match(COUNT_ASKED);
  const count = m ? Number(m[1]) || COUNTS[m[1]] : 0;
  const half = Math.ceil(words / 2);
  if (count >= 1 && count <= 15) return { count, lines: /^(line|sentence)/.test(m[2]), maxWords: Math.min(half, Math.max(60, count * WORDS_PER_POINT)) };
  return SHORT_ASKED.test(t) ? { count: 0, lines: false, maxWords: half } : null;
}
/** Only "shorter" is asked (no number of points or lines, no table). */
const onlyShorter = (typed) => { const t = plain(typed); return SHORT_ASKED.test(t) && !COUNT_ASKED.test(t); };
// lenient (31 Dec, the second try): a number of points was asked and is right, only the
// words are over: points a little long (at most MAX_WORDS_PER_POINT each) are better than
// points picked by code
const MAX_WORDS_PER_POINT = 45;
function lengthProblems(text, asked, lenient = false) {
  const problems = [];
  const n = wordCount(text);
  // (a few words over is fine)
  if (n > (lenient && asked.count ? Math.max(asked.maxWords, asked.count * MAX_WORDS_PER_POINT) : asked.maxWords) * 1.1) problems.push(`it has ${n} words, at most ${asked.maxWords} are wanted`);
  if (asked.count) {
    const got = asked.lines ? sentencesIn(text).length : listItems(text).length;
    if (got !== asked.count) problems.push(`it has ${got} ${asked.lines ? 'sentences' : 'list points'}, exactly ${asked.count} are wanted`);
  }
  return problems;
}
const lengthLine = (asked) => `\n\nLength wanted: at most ${asked.maxWords} words${asked.count ? `, exactly ${asked.count} ${asked.lines ? 'sentences' : 'list points'}` : ''}`;

/** The short version made by code: the answer's own points, word for word, with their sources. '' = none to give. */
function shortByCode(answer, asked) {
  const cites = (ns) => [...new Set(nums(ns))].sort((x, y) => x - y).map((n) => `[${n}]`).join('');
  const tidy = (text) => String(text || '').replace(/\s*\[\d+\]/g, '').trim().replace(/[.;:,]+$/, '');
  const point = (text, ns) => { const t = tidy(text); return t && nums(ns).length ? `${t} ${cites(ns)}.` : ''; };
  const sections = Array.isArray(answer && answer.sections) ? answer.sections : [];
  const pointsOf = (s) => (s.points || []).map((p) => point(p.text, p.sources));
  const lists = sections.filter((s) => s.kind === 'points');
  const tables = sections.filter((s) => s.kind === 'table');
  const main = lists.filter((s) => /^summary$/i.test(String(s.title || '').trim()));
  const paragraphs = String((answer && answer.summary) || '').split(/\n\s*\n/).map((x) => x.trim()).filter((x) => x && !/^#/.test(x));
  const cited = (t) => bySources(t).filter((x) => citesIn(x).length);
  const top = cited(paragraphs[0] || '');
  // 31 Dec (Sneha, "give me in 5 points" after a comparison: the colour tool, one tax
  // penalty and dealer reach, but not the new leaders, the growth plan or the merger): in
  // an answer with detail paragraphs the main subjects are IN the paragraphs, and the
  // Summary below holds only what they left out. So the first sentence of each paragraph
  // comes first, one point per subject (only when points are asked)
  const details = asked.count && paragraphs.length > 2 ? paragraphs.slice(1).flatMap((p) => cited(p).slice(0, 1)) : [];
  const from = [
    ...details,
    // points asked and no Summary (a comparison): the overall picture first
    ...(asked.count && !main.length ? top.slice(0, 1) : []),
    ...main.flatMap(pointsOf),
    ...tables.flatMap((s) => (s.differences || []).map((d) => point(d.text, d.sources))),
    ...paragraphs.slice(1).flatMap((p) => cited(p).slice(0, 1)),
    ...lists.filter((s) => !main.includes(s)).flatMap(pointsOf),
    ...tables.flatMap((s) => (s.rows || []).map((r) => point(`${r.point}: ${(r.cells || []).map((c, j) => (c && c.text ? `${(s.sides || [])[j] || ''}: ${tidy(c.text)}` : '')).filter(Boolean).join('; ')}`, (r.cells || []).flatMap((c) => (c && c.sources) || [])))),
    ...(asked.count ? top : []),
  ].filter(Boolean);
  const wordsIn = (t) => new Set(plain(bareText(t)).split(' ').filter((w) => w.length >= 4));
  const picked = [];
  let used = 0;
  const intro = asked.count ? [] : top.slice(0, 2);
  used += wordCount(intro.join(' '));
  for (const t of from) {
    if (picked.length >= (asked.count || 6)) break;
    const w = wordsIn(t);
    // said already in a picked point (or in the opening)
    if ([...picked, ...intro].some((p) => { const o = wordsIn(p); return w.size && [...w].filter((x) => o.has(x)).length / w.size >= 0.7; })) continue;
    if (!asked.count && used + wordCount(t) > asked.maxWords) continue;
    picked.push(t);
    used += wordCount(t);
  }
  if (!picked.length && !intro.length) return '';
  if (asked.lines) return [...intro, ...picked].join(' ');
  return [intro.join(' '), picked.map((t) => `- ${t}`).join('\n')].filter(Boolean).join('\n\n');
}

/**
 * "make it shorter": one AI call, checked (31 Dec: a second one when the
 * length asked was not kept or the check failed). Still not good: the short
 * version made by code. No length asked ("as a table") and a failed call or
 * check -> the answer as it was, with one line saying so (never a changed fact).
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
  const asked = lengthAsked(typed, original);
  const shownFor = (t) => { const cited = new Set(citesIn(t)); return cited.size ? sources.filter((s) => cited.has(Number(s.n))) : sources; };
  // the short version from the answer's own points; none to give -> as it was
  const byCode = (why, attempts) => {
    const made = asked ? shortByCode(answer, asked) : '';
    return made ? { answer: answerObject(made, [], answer.confidence, shownFor(made)), attempts, why: `made by code from the answer's own points: ${why}` } : asItWas(why, attempts);
  };
  const messages = [{ role: 'system', content: prompt },
    { role: 'user', content: `The answer:\n"""\n${original}\n"""\n\nWhat the user asks:\n"""\n${typed}\n"""${asked ? lengthLine(asked) : ''}` }];
  const cleanReply = (x) => String(x || '').replace(/^```[a-z]*\s*/i, '').replace(/```\s*$/, '').trim();
  let reply;
  try {
    reply = await deps.askReword(messages);
  } catch (err) {
    return byCode(`the AI call failed (${err.message})`, 1);
  }
  let text = cleanReply(reply);
  if (asked) {
    const problemsOf = (t, lenient = false) => [...checkReword(original, t, typed, deps.isCommon).problems, ...(t ? lengthProblems(t, asked, lenient) : [])];
    let problems = problemsOf(text);
    let attempts = 1;
    if (problems.length) {
      attempts = 2;
      try {
        const before = text;
        text = cleanReply(await deps.askReword([...messages, { role: 'assistant', content: text || '(empty)' },
          { role: 'user', content: `That reply cannot be used because ${problems.join('; ')}.${lengthLine(asked)}` }]));
        const again = problemsOf(text, true);
        if (again.length) {
          // (31 Dec: the first reply was only a little long: it is better than code's own pick)
          if (problemsOf(before, true).length) return byCode(`the reworded answer was refused twice (${[...problems, ...again].join('; ')})`, attempts);
          text = before;
        }
      } catch (err) {
        return byCode(`the reworded answer was refused (${problems.join('; ')}) and the second AI call failed (${err.message})`, attempts);
      }
    }
    return { answer: answerObject(text, [], answer.confidence, shownFor(text)), attempts, why: 'the answer above said shorter' };
  }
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
  return { answer: answerObject(text, [], answer.confidence, shownFor(text)), attempts: 1, why: 'the answer above said differently' };
}

module.exports = {
  shortAnswerParts, onlyShorter, partsOf, partsText, findParts, sourceAnswer, rewordAnswer, checkReword, answerWithoutSources, numbersIn, lengthAsked, lengthProblems, shortByCode, wordCount,
  rewordTimeout: FOLLOW_UP_TIMEOUT_MS,
};
