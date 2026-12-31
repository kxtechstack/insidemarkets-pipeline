/**
 * modules/dynamicRag/generateAnswer.js
 *
 * STEP 10 of the Decision Intelligence chat: the answer the user reads.
 *
 * In plain words (Sneha OK 25 Nov):
 *   1. Code builds the answer from the checked points of Step 9 (no AI):
 *      one part per result (facts, comparison, trends, risks, gaps, ideas,
 *      groups, or the list of news), every point with its source numbers
 *      [1], [2] … and a numbered list of the sources (title, module, date,
 *      link) — only the sources that are really used.
 *   2. Nothing found (evidence "insufficient", or no point at all) -> no AI
 *      call: the answer says plainly that the client's news has nothing on
 *      this, and what was searched. Never a guess.
 *   3. A plain list (only searches, no AI job) -> no AI call: code writes
 *      the list.
 *   4. Otherwise ONE AI call (prompt DI – 13. Write the Answer,
 *      dynamic_rag_answer_v1) writes only the short direct answer at the
 *      top (2 to 5 sentences), from the numbered points, with the source
 *      numbers after every sentence. (A second call only if the first reply
 *      could not be read AND the question still has an AI call left.)
 *   5. Code checks that short answer: every sentence has a source number,
 *      every source number is real, no number (amount, %, year …) that is
 *      not in the points or their sources. If the check fails, code's own
 *      plain short answer is used instead — the failed one is never shown.
 *   6. Every answer ends with how good the evidence is (good / some / not
 *      enough), what was not found or not done, and the sources.
 *   7. The answer is saved in dr_messages (role assistant, the text in
 *      content, everything else in payload) for the chat history (Step 4).
 *   Language: English for now (the news is in English).
 *
 * @returns {
 *   status: 'answered' | 'nothing_found',
 *   answer_text,            the whole answer (markdown) shown to the user
 *   summary, summary_by,    the short direct answer; 'ai' or 'code'
 *   sections: [{ title, kind, points | rows | items, empty_headings? }],
 *   confidence: { level: 'good' | 'some' | 'not_enough', label },
 *   limits: [text],         what was not found / not done (never hidden)
 *   sources: [{ n, source_id, module, module_name, signal_id, title, date, url, countries, companies }],
 *   ai_calls, check: { passed, problems }
 * }
 */

const { DETAILED_ANSWER_ON, DETAILED_ANSWER_PROMPT_ID, DETAILED_MAX_TOKENS, DETAILED_TIMEOUT_MS } = require('./chatConfig');
const { ANSWER_PROMPT_ID, ANSWER_FIX_PROMPT_ID, ANSWER_TEXT, CUSTOM_MODULE_NAME, SEC_MODULE_NAME, OPP_MODULE_NAME, SEC_TEXT, STRONG_NEWS_MIN_SCORE, STRONG_NEWS_BELOW_BEST, STRONG_NEWS_MAX, COMPARE_MIN_TWO_SIDED_SHARE } = require('./chatConfig');
const workflowTools = require('./runWorkflow');

const MODULE_NAMES = { policy: 'Policy and Risk', market: 'Market Dynamics', outlook: 'Forward Outlook', competitor: 'Competitive Radar', sustainability: 'Sustainability Intelligence', custom: CUSTOM_MODULE_NAME, sec: SEC_MODULE_NAME, opportunities: OPP_MODULE_NAME };
const SECTION_TITLES = {
  extract_facts: 'Facts', summarise: 'Summary', compare: 'Comparison', cluster: 'Main groups',
  identify_patterns: 'Trends', identify_gaps: 'Gaps and unmet needs', discover_opportunities: 'Opportunities (ideas to test)',
  analyse_risks: 'Risks', retrieve_data: 'News found', structured_search: 'News found',
  // K: under an answer the AI wrote, the list is split in these two
  list_used: 'News used in the answer', list_other: 'Other news found',
};
const JOB_WORDS = {
  extract_facts: 'facts', summarise: 'summary', compare: 'comparison', cluster: 'grouping', identify_patterns: 'trends',
  identify_gaps: 'gaps', discover_opportunities: 'opportunities', analyse_risks: 'risks', retrieve_data: 'search',
  structured_search: 'search', validate_evidence: 'evidence check', forecast: 'forecast', filter_data: 'filter',
};
// 24 Dec (Sneha, dashboard, "latest trend and opportunities": the reason after
// an idea read "— Plus Birla Opus expanding ..." / "— And NOROO Paint's ..."):
// a reason that starts with a joining word has nothing before it to join, so
// the word is taken out (small grammar set). Nothing else in the reason changes.
// 24 Dec (dbg6, port ideas: "— Based on APSEZ capacity additions and terminal
// investments;."): a reason that ends with ";", "," or ":" loses that mark
// (the full stop is added when it is shown).
const whyText = (t) => {
  // 25 Dec (tab3 "who can I sell to": "Based on Youdha's new EV launch and."):
  // a reason cut after a joining word loses it (small grammar set)
  const s = String(t == null ? '' : t).trim().replace(/\s*[;,:]+$/, '').replace(/(?:[\s,]+(?:and|or|plus|with|as well as|along with))+[\s.]*$/i, '').replace(/\s*[;,:]+$/, '').trim();
  if (!s) return null;
  const m = s.match(/^(?:and|plus|also|as well as|along with)\s+(.{3,})$/i);
  return m ? m[1].charAt(0).toUpperCase() + m[1].slice(1) : s;
};
// 31 Dec (Sneha, gaps answer: all 6 gap lines began "Our intelligence points to ..." /
// "Our intelligence suggests ..."): a point does not start by saying where it
// comes from (the part's title says what it is); the rest of the point stays,
// starting with a capital. A point that does not start that way is not changed.
const OWN_SOURCE_LEAD = /^\s*our intelligence\s+(?:points to|suggests|shows|indicates|highlights|finds|notes)(?:\s+that)?\s+(?=\S)/i;
const pointText = (t) => {
  const s = String(t == null ? '' : t);
  const m = s.match(OWN_SOURCE_LEAD);
  if (!m) return t;
  const rest = s.slice(m[0].length);
  return rest.length >= 3 ? rest.charAt(0).toUpperCase() + rest.slice(1) : t;
};
// 31 Dec (Sneha, "risks and opportunities for Asian Paints": reasons like "Based on
// premium demand rises and our intelligence suggests unmet demand ..."): in a
// REASON line (why it matters / based on), "our intelligence suggests / points to"
// is taken out wherever it stands ("... and unmet demand ..."). Point texts keep
// such words when they are not at the start.
const OWN_SOURCE_INSIDE = /(\s)our intelligence\s+(?:points to|suggests|shows|indicates|highlights|finds|notes)(?:\s+that)?\s+(?=\S)/gi;
const reasonText = (t) => {
  const s = pointText(t);
  return typeof s === 'string' ? s.replace(OWN_SOURCE_INSIDE, '$1') : s;
};
// 31 Dec (same answer: ideas said "Based on Infrastructure coatings demand gap; ..."
// while no shown gap was about that): when a gaps part is shown, an idea's
// "Based on <name> gap; <the rest>" keeps the gap only when MORE than half of the
// gap name's words are in one shown gap; else only the rest is kept. No gaps
// part shown, no rest, or no gap named: the reason stays as it is.
const GAP_NAME_SKIP = new Set(['and', 'or', 'the', 'of', 'for', 'in', 'on', 'to', 'a', 'an', 'gap', 'gaps']);
const wordsOfText = (t) => String(t || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '')
  .split(/[^a-z0-9]+/).filter((w) => w.length >= 2 && !GAP_NAME_SKIP.has(w)).map((w) => w.replace(/ies$/, 'y').replace(/([^s])s$/, '$1'));
function ideasWithShownGaps(sections) {
  const gaps = (sections || []).find((x) => x.kind === 'points' && x.title === SECTION_TITLES.identify_gaps && (x.points || []).length);
  const ideas = (sections || []).find((x) => x.kind === 'points' && x.title === SECTION_TITLES.discover_opportunities);
  if (!gaps || !ideas) return sections;
  const gapWords = gaps.points.map((p) => new Set(wordsOfText(p.text)));
  const shown = (name) => {
    const w = wordsOfText(name);
    return w.length > 0 && gapWords.some((g) => w.filter((x) => g.has(x)).length * 2 > w.length);
  };
  for (const p of ideas.points || []) {
    const m = String(p.why || '').match(/^based on\s+(.+?)\s*;\s*(\S.*)$/i);
    if (!m) continue;
    const names = m[1].split(/\s+and\s+|\s*,\s*/).filter((x) => /\bgaps?$/i.test(x.trim()));
    if (!names.length || names.some(shown)) continue;
    p.why = m[2].charAt(0).toUpperCase() + m[2].slice(1);
  }
  return sections;
}
// 31 Dec (Sneha, "Should Asian Paints expand in the UAE?": the Risks part said the
// second UAE plant twice, working capital twice and currency three times): inside
// ONE part, a point is left out when another point of the same part shares a
// source, has every figure of it, and holds at least REPEAT_POINT_COVER of its own
// words: the words that make it different, not the words most points of the part
// share ("Asian Paints identifies ... among its material risks" kept the cyber and
// the climate risks apart). When both points say each other, the longer one stays.
// A point with fewer than 3 own words is never left out.
const REPEAT_POINT_COVER = 0.7;
const REPEAT_SKIP = new Set(['with', 'from', 'that', 'this', 'there', 'their', 'about', 'into', 'over', 'under', 'also', 'while', 'which', 'where', 'when', 'than', 'then', 'both', 'each', 'other', 'among', 'after', 'befor', 'withi', 'witho', 'throu', 'these', 'those', 'were', 'have', 'been', 'being', 'could', 'would', 'shoul', 'might', 'some', 'more']);
const repeatStems = (t) => (String(t || '').replace(/\[\d+\]/g, ' ').match(/\p{L}{4,}/gu) || [])
  .map((w) => w.toLowerCase().replace(/['’]s$/, '').slice(0, 5)).filter((w) => !REPEAT_SKIP.has(w));
const repeatNums = (t) => (String(t || '').replace(/\[\d+\]/g, ' ').match(/\d[\d,.]*\d|\d/g) || []).map((x) => x.replace(/,/g, '').replace(/\.0+$/, ''));
const IDEA_SKIP = new Set([...REPEAT_SKIP, 'shows', 'based']);
const ideaStems = (t) => (String(t || '').replace(/\[\d+\]/g, ' ').match(/\p{L}{4,}/gu) || []).map((w) => w.toLowerCase().slice(0, 5)).filter((w) => !IDEA_SKIP.has(w));
const ideaNames = (t) => [...new Set(String(t || '').replace(/\[\d+\]/g, ' ').trim().split(/\s+/).slice(1)
  .filter((w) => /^["'(]?\p{Lu}/u.test(w)).map((w) => w.replace(/[^\p{L}\p{N}&]/gu, '').toLowerCase()).filter((w) => w.length >= 2))];
const ideaRest = (t) => {
  const names = ideaNames(t).map((x) => x.slice(0, 5));
  const first = String(t || '').trim().split(/\s+/)[0].toLowerCase().slice(0, 5);
  return [...new Set(ideaStems(t))].filter((w) => w !== first && !names.includes(w));
};
const shareOf = (a, bSet) => (a.length ? a.filter((w) => bSet.has(w)).length / a.length : 0);
function sameIdea(a, b) {
  if (!(a.sources || []).some((n) => (b.sources || []).includes(n))) return false;
  const na = ideaNames(a.text);
  const nb = new Set(ideaNames(b.text));
  if (na.length < 2 || !na.every((n) => nb.has(n))) return false;
  if (shareOf(ideaRest(a.text), new Set(ideaRest(b.text))) > 0.5) return true;
  return Boolean(a.why && b.why && shareOf([...new Set(ideaStems(a.why))], new Set(ideaStems(b.why))) >= 0.7);
}
// 31 Dec (Sneha, "How does Berger Paints India's luxury push compare with Asian
// Paints' premium positioning?": rows read "luxury positioning" and "brand
// positioning in india paints"): a row name starts with a capital, and a word the
// table writes with a capital inside a sentence (a name such as "India"), and
// never in small letters, is written with that capital in the row name too
function rowName(point, tableText) {
  const s = String(point == null ? '' : point).trim();
  if (!s) return point;
  const text = String(tableText || '');
  const inside = new Map();
  const small = new Set();
  for (const m of text.matchAll(/([.!?:]\s*|^\s*)?(?<![\p{L}\p{N}])([\p{L}][\p{L}\p{N}&'’-]*)/gu)) {
    const w = m[2];
    if (w === w.toLowerCase()) small.add(w);
    else if (!m[1] && /^\p{Lu}\p{Ll}/u.test(w)) inside.set(w.toLowerCase(), w);
  }
  const named = s.replace(/(?<![\p{L}\p{N}])[\p{Ll}][\p{L}\p{N}&'’-]*/gu, (w) => (inside.has(w) && !small.has(w) ? inside.get(w) : w));
  return named.charAt(0).toUpperCase() + named.slice(1);
}
function withoutRepeatedPoints(sections) {
  for (const x of sections || []) {
    if (!x || x.kind !== 'points' || (x.points || []).length < 2) continue;
    const pts = x.points;
    const often = Math.max(3, Math.ceil(pts.length * 0.4));
    const seenIn = new Map();
    for (const p of pts) for (const w of new Set(repeatStems(p.text))) seenIn.set(w, (seenIn.get(w) || 0) + 1);
    const ownWords = (p) => [...new Set(repeatStems(p.text))].filter((w) => (seenIn.get(w) || 0) < often);
    const says = (a, b) => {
      if (!(a.sources || []).some((n) => (b.sources || []).includes(n))) return false;
      const bText = [b.text, b.why].filter(Boolean).join(' ');
      const bNums = new Set(repeatNums(bText));
      if (!repeatNums(a.text).every((n) => bNums.has(n))) return false;
      const w = ownWords(a);
      if (w.length < 3) return false;
      const bStems = new Set(repeatStems(bText));
      return w.filter((n) => bStems.has(n)).length / w.length >= REPEAT_POINT_COVER;
    };
    // 31 Dec (Sneha, UAE ideas: "Discuss coatings and waterproofing with A&M
    // International for Sukoon in Sharjah" and "Engage A&M International on coatings
    // and waterproofing for the Sukoon residential development"): in the IDEAS part,
    // two ideas are one when they share a source, every name of one (2 or more) is in
    // the other, and more than half of its other words, or 70% of its reason, are the
    // same. Two products for the same company ("protective" / "powder") stay two.
    const isIdeas = x.title === SECTION_TITLES.discover_opportunities;
    const same = (a, b) => says(a, b) || (isIdeas && sameIdea(a, b));
    const drop = new Set();
    for (let i = 0; i < pts.length; i++) {
      for (let j = 0; j < pts.length; j++) {
        if (i === j || drop.has(i) || drop.has(j) || !same(pts[i], pts[j])) continue;
        if (same(pts[j], pts[i]) && String(pts[i].text).length > String(pts[j].text).length) continue;
        drop.add(i);
      }
    }
    if (drop.size) {
      x.repeats_left_out = pts.filter((_, k) => drop.has(k)).map((p) => p.text);
      x.points = pts.filter((_, k) => !drop.has(k));
    }
  }
  return sections;
}
// 31 Dec (same answer: "no risks found ... for: Technology and cyber" AND "... for:
// Regulatory and legal, Technology and cyber", while a Regulatory point was shown):
// the "no risks found" lines become one line, without the headings that have points
const NO_RISKS_LINE = /^no risks found in our intelligence for:\s*(.+)$/i;
function joinedRiskLimits(limits, sections) {
  const shownHeads = new Set((sections || []).filter((x) => x && x.kind === 'points' && x.title === SECTION_TITLES.analyse_risks)
    .flatMap((x) => (x.points || []).map((p) => String(p.heading || '').trim().toLowerCase())).filter(Boolean));
  const out = [];
  const heads = [];
  let at = -1;
  for (const l of limits || []) {
    const m = String(l).match(NO_RISKS_LINE);
    if (!m) { out.push(l); continue; }
    if (at < 0) { at = out.length; out.push(null); }
    for (const h of m[1].split(/\s*,\s*/).map((y) => y.trim()).filter(Boolean)) {
      if (!shownHeads.has(h.toLowerCase()) && !heads.some((y) => y.toLowerCase() === h.toLowerCase())) heads.push(h);
    }
  }
  if (at >= 0) {
    if (heads.length) out[at] = `no risks found in our intelligence for: ${heads.join(', ')}`;
    else out.splice(at, 1);
  }
  return out;
}
// 25 Dec: an answer reply the JSON readers could not read: the "answer" text
// itself. Real line breaks inside it (headings) broke the readers even when
// the reply was whole. Cut off before it closed: up to its last whole
// sentence (ending in a full stop, after its sources). null: nothing usable.
function salvageAnswer(reply) {
  const t = String(reply || '');
  const at = t.search(/"answer"\s*:\s*"/);
  if (at < 0) return null;
  let i = t.indexOf('"', t.indexOf(':', at)) + 1;
  let out = '';
  let closed = false;
  for (; i < t.length; i += 1) {
    const ch = t[i];
    if (ch === '\\') {
      const nx = t[i + 1];
      if (nx === undefined) break;
      if (nx === 'n') out += '\n'; else if (nx === 't') out += ' '; else if (nx === 'u') { const hex = t.slice(i + 2, i + 6); if (!/^[0-9a-f]{4}$/i.test(hex)) break; out += String.fromCharCode(parseInt(hex, 16)); i += 4; } else out += nx;
      i += 1;
      continue;
    }
    if (ch === '"') { closed = true; break; }
    out += ch;
  }
  let text = out.trim();
  if (!closed) {
    const end = Math.max(out.lastIndexOf('].'), out.lastIndexOf('.\n'));
    if (end < 0) return null;
    text = out.slice(0, end + (out[end] === ']' ? 2 : 1)).trim();
  }
  if (text.split(/\s+/).length < 12) return null;
  const covers = (t.match(/"covers_question"\s*:\s*"([a-z]+)"/i) || [])[1];
  return { answer: text, covers_question: covers || undefined, cut_off: !closed };
}
const KIND_WORDS = { interpretation: 'interpretation', hypothesis: 'idea to test' };
const SEARCHES = ['retrieve_data', 'structured_search'];

let saver = null;
/** Tests: a fake save (row) -> void. null = dr_messages. */
function useSaver(fn) { saver = fn; }
async function saveRow(row) {
  if (saver) return saver(row);
  const { createClient } = require('@supabase/supabase-js');
  const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY);
  const { error } = await supabase.from('dr_messages').insert(row);
  if (error) throw new Error(error.message);
  return null;
}

const cut = (t, n) => { const s = String(t == null ? '' : t).replace(/\s+/g, ' ').trim(); return s.length > n ? `${s.slice(0, n - 1)}…` : s; };

// ── 1. Sources: numbered in the order they are first used ────────────────
function sourceBook(run) {
  const all = run.sources || {};
  const list = [];
  const byId = new Map();
  // 26 Nov (dbcheck #28, #33): the same news saved twice (same link, two
  // titles) was listed as two sources. The same link = one source number.
  const byUrl = new Map();
  const urlKey = (u) => String(u || '').trim().toLowerCase().replace(/^https?:\/\/(www\.)?/, '').replace(/[/#?]+$/, '');
  // 29 Nov (Sneha): the pieces of one client document are ONE source (one
  // row, one number: the screen shows the document, not its pages); the
  // pages used are kept on it (document.pages, for the tests)
  const pagesOf = (d) => {
    if (!d || d.page_from == null) return [];
    const to = d.page_to == null ? d.page_from : Math.min(d.page_to, d.page_from + 50);
    const out = [];
    for (let p = d.page_from; p <= to; p += 1) out.push(p);
    return out;
  };
  const keyOf = (it) => (it.module === 'custom' && it.document && it.document.source_id ? `custom-doc:${it.document.source_id}` : urlKey(it.url));
  const num = (id) => {
    if (!all[id]) return null;                      // never a source that is not a signal of this run
    const key = keyOf(all[id]);
    // (the other copy is kept on the source as same_link: never hidden)
    if (!byId.has(id) && key && byUrl.has(key)) {
      const n = byUrl.get(key);
      byId.set(id, n);
      const s = list[n - 1];
      if (s.source_id !== id && !s.same_link.includes(id)) s.same_link.push(id);
      if (s.document) for (const p of pagesOf(all[id].document)) if (!s.document.pages.includes(p)) s.document.pages.push(p);
    }
    if (!byId.has(id)) {
      const it = all[id];
      if (key) byUrl.set(key, list.length + 1);
      byId.set(id, list.length + 1);
      list.push({
        // 29 Nov (Sneha): a client document shows its kind as the badge ("PDF",
        // "Website" ...) and "name · page N" as the title (the section on hover)
        n: list.length + 1, source_id: id, module: it.module,
        module_name: (it.module === 'custom' && it.document && it.document.kind_label) || MODULE_NAMES[it.module] || it.module,
        signal_id: it.signal_id, title: (it.module === 'custom' && it.document && it.document.short_title) || it.title, date: it.date, url: it.url || null,
        // 27 Nov: the one news a click opens in its tab (a Competitive Radar
        // card: the article closest to the question; others: the signal)
        open_id: it.open_id || it.signal_id,
        // 27 Nov (Sneha, P): the card the news sits on, so the screen can
        // link to it like the old "Key Signals Leading to This Intelligence":
        // Forward Outlook -> its active trend, Market Dynamics -> its market
        // card; Policy and Competitive Radar news open as the signal itself
        card: it.group && it.group.id ? { kind: it.group.type === 'trend' ? 'trend' : 'market_card', id: it.group.id, name: it.group.name || null } : null,
        countries: it.countries || [], companies: it.companies || [], same_link: [],
        // 29 Nov: a piece of the client's own document (module "custom"):
        // which document and page, for the screen (null for news)
        document: it.document ? { ...it.document, pages: pagesOf(it.document) } : null,
        // 3 Dec: an SEC 10-K source (the pieces and numbers of one filing are
        // one source: they share its sec.gov link); only on SEC sources, so
        // every other source is exactly as before
        ...(it.module === 'sec' && it.sec ? { sec: { ticker: it.sec.ticker, company: it.sec.company, fiscal_year: it.sec.fiscal_year, period_end: it.sec.period_end, filing_date: it.sec.filing_date } } : {}),
      });
    }
    return byId.get(id);
  };
  const nums = (ids) => [...new Set((ids || []).map(num).filter(Boolean))].sort((a, b) => a - b);
  return { list, nums, item: (n) => all[list[n - 1] && list[n - 1].source_id] };
}
const cites = (ns) => ns.map((n) => `[${n}]`).join('');
// 29 Nov (Sneha): a client document in a list reads "NIQ-State-of-Beauty-2026
// — PDF" (its name and kind, no page, no "no date"); news as before
const shownTitle = (it) => (it.module === 'custom' && it.document && it.document.short_title) || it.title;
const shownModule = (it) => (it.module === 'custom' && it.document && it.document.kind_label) || MODULE_NAMES[it.module] || it.module;

// ── 2. The parts of the answer, from the results the evidence check read ──
function resultRefs(run, workflow) {
  const tasks = (workflow && workflow.tasks) || [];
  const check = tasks.find((t) => t.capability === 'validate_evidence');
  let ids = check ? [].concat(check.inputs.findings || []).map((r) => String(r).split('.')[0]) : [];
  if (!ids.length) ids = Object.keys(run.results || {}).filter((id) => run.results[id].capability !== 'validate_evidence');
  // 27 Nov (dbcheck #59 "Compare cosmetics rules in Indonesia and
  // Malaysia", L): the compare job ran, the summary was built from it, but
  // the plan's evidence check listed only the summary, so the side-by-side
  // table was never shown (it depends on the AI planner: sometimes shown,
  // sometimes not). A finished comparison is the main answer to "compare A
  // and B": it is always shown, first, listed or not (never twice). Other
  // jobs are shown only when listed, as before.
  const compares = Object.keys(run.results || {}).filter((id) => run.results[id].capability === 'compare');
  ids = [...compares, ...ids.filter((id) => !compares.includes(id))];
  // the AI results first; the searches only when there is no AI result
  const done = ids.filter((id) => run.results[id] && run.results[id].status === 'done' && run.results[id].output);
  const ai = done.filter((id) => !SEARCHES.includes(run.results[id].capability));
  return ai.length ? ai : done;
}

const LIST_TEXT_CHARS = 300;
// our own steps and search words, never shown to the user (22 Dec, review #11)
const INTERNAL_LIMIT = /^(The [\w -]+ step (found nothing to report|did not finish|is left out)|No news found for ")/;
// 22 Dec (Govind review #9: "some .... at the end of the content"): a news
// text shown in a list ends at its last whole sentence within
// LIST_TEXT_CHARS; only a text with no sentence end there is cut at a word
// ("…"). A dot after a short or dotted word ("U.K.", "Ltd.", "Inc.") is not
// a sentence end.
function cutAtSentence(text, max) {
  const t = String(text).replace(/\s+/g, ' ').trim();
  if (t.length <= max) return t;
  const head = t.slice(0, max);
  let end = -1;
  for (const m of head.matchAll(/[.!?]["')\]]?(?=\s+["'(]?[A-Z0-9])/g)) {
    const word = (head.slice(0, m.index).match(/(\S+)$/) || ['', ''])[1];
    if (/\./.test(word) || (/^[A-Z]/.test(word) && word.replace(/[^A-Za-z]/g, '').length <= 3)) continue;
    end = m.index + m[0].length;
  }
  return end >= max * 0.4 ? head.slice(0, end) : workflowTools.cutAtWord(t, max);
}
const listText = (it) => (it.text ? cutAtSentence(String(it.text), LIST_TEXT_CHARS) : null);

// 3 Dec: an SEC company ranking ("top 10 airline companies by revenue"),
// made by code in Step 9 (run.sec_ranking): one table, first, the numbers
// exactly as stored, each row citing its 10-K; the notes say how the group
// was made and what is missing. No ranking -> null (nothing changes).
function secRankingSection(run, book) {
  const r = run && run.sec_ranking;
  if (!r || !Array.isArray(r.rows) || !r.rows.length) return null;
  const rows = r.rows.map((x) => ({
    point: String(x.rank),
    cells: [
      { text: x.company, sources: [] },
      { text: x.industry || '-', sources: [] },
      { text: x.money, sources: book.nums([x.source_id]) },
      { text: x.fiscal, sources: [] },
    ],
  }));
  return { title: r.title, kind: 'table', sides: r.columns.slice(), rows, differences: [], empty_sides: [], notes: (r.notes || []).slice(), sec_ranking: true };
}
// code's short answer for a ranking: the first three, with their numbers
function secRankingSentence(section, run) {
  const r = run.sec_ranking;
  const first = r.order === 'asc' ? 'smallest' : 'largest';
  const group = r.group === 'competitors' ? 'of your competitors' : r.group_label || `${r.industry} companies`;
  const top = section.rows.slice(0, 3).map((row) => `${row.cells[0].text} (${row.cells[2].text}) ${cites(row.cells[2].sources)}`);
  const list = top.length > 1 ? `${top.slice(0, -1).join(', ')} and ${top[top.length - 1]}` : top[0];
  return SEC_TEXT.ranking_summary.replace('{metric}', { Revenue: 'revenue', NetIncome: 'net income', TotalAssets: 'total assets' }[r.metric] || 'revenue')
    .replace('{year}', r.year).replace('{first}', `${first} ${group}`).replace('{list}', list);
}

// 31 Dec (Sneha, "top 5 paint companies"): the client and its competitors ranked by
// the full-year number in their uploaded reports (reportNumbers.js, made in Step 9):
// one table, first, each number citing its report, and its bar chart
function reportRankingSection(run, book) {
  const r = run && run.report_ranking;
  if (!r || !Array.isArray(r.rows) || !r.rows.length) return null;
  const rows = r.rows.map((x) => ({ point: String(x.rank), cells: [
    { text: x.company, sources: [] }, { text: x.money, sources: book.nums([x.source_id]) }, { text: x.period, sources: [] }, { text: x.line, sources: [] }] }));
  return { title: r.title, kind: 'table', sides: r.columns.slice(), rows, differences: [], empty_sides: [], notes: (r.notes || []).slice(), sec_ranking: true, report_ranking: true };
}
function reportRankingSentence(section, run) {
  const r = run.report_ranking;
  // the companies named in the question: all of them, in order
  if (r.named) {
    const said = section.rows.map((row) => `${row.cells[0].text} (${row.cells[1].text}) ${cites(row.cells[1].sources)}`);
    const rest = said.slice(1, 6);
    const first = rest.length ? ANSWER_TEXT.report_compare_summary.replace('{word}', r.word).replace('{first}', said[0]).replace('{list}', rest.length > 1 ? `${rest.slice(0, -1).join(', ')} and ${rest[rest.length - 1]}` : rest[0])
      : ANSWER_TEXT.report_one_summary.replace('{word}', r.word).replace('{company}', r.rows[0].company).replace('{money}', r.rows[0].money).replace('{period}', r.rows[0].period).replace('{cites}', cites(section.rows[0].cells[1].sources));
    // (a company asked with no such number is said right here too)
    return [first, r.missing].filter(Boolean).join(' ');
  }
  const top = section.rows.slice(0, 3).map((row) => `${row.cells[0].text} (${row.cells[1].text}) ${cites(row.cells[1].sources)}`);
  const list = top.length > 1 ? `${top.slice(0, -1).join(', ')} and ${top[top.length - 1]}` : top[0];
  return ANSWER_TEXT.report_ranking_summary.replace('{word}', r.word).replace('{first}', `${r.order === 'asc' ? 'smallest' : 'largest'} ${r.group}`).replace('{list}', list);
}
// 31 Dec (Sneha, "Compare the yearly revenue of Asian Paints, Berger, Nerolac and Indigo
// Paints"): the comparison under it said "Yearly revenue: not covered" for two companies
// and had rows called "Revenue year", "Source" and "Revenue basis stated". Next to the
// table made from the reports, a comparison keeps only what that table does not have:
//   - a row about the same full-year number goes when that table has every company asked
//   - a row that only says where, when or on which basis a number was given goes
//   - a row about this number with one side only goes
// (small grammar sets: words about a number, not about a topic)
const SAID_OF_NUMBER = new Set(['yearly', 'annual', 'full', 'year', 'years', 'fy', 'total', 'net', 'latest', 'reported', 'figure', 'figures', 'amount', 'from', 'operations', 'of', 'the', 'in', 'and', 'for', 'after', 'tax', 'financial', 'fiscal', 'consolidated', 'standalone', 'group', 'overall', 'value', 'level', 'size']);
const SAID_OF_SOURCE = new Set(['source', 'sources', 'basis', 'stated', 'period', 'year', 'years', 'financial', 'fiscal', 'unit', 'currency', 'date', 'dates', 'as', 'data', 'document', 'report', 'reporting', 'type', 'comparability', 'comparable', 'note', 'notes']);
const JOINING = new Set(['yearly', 'annual', 'full', 'latest', 'reported', 'of', 'the', 'in', 'and', 'for', 'from']);
const NUMBER_NAMES = { revenue: ['revenue', 'revenues', 'turnover', 'sales'], 'net profit': ['profit', 'profits', 'income', 'earnings', 'pat'], 'total assets': ['assets'] };
function withoutSameNumbers(sections, run) {
  const r = run && run.report_ranking;
  if (!r || !r.named) return sections;
  const names = new Set(NUMBER_NAMES[r.word] || []);
  const wordsOf = (t) => String(t || '').toLowerCase().replace(/\([^)]*\)/g, ' ').split(/[^a-z0-9]+/).filter((w) => w && !/^(?:fy)?\d+$/.test(w));
  const goes = (row) => {
    const words = wordsOf(row.point);
    const ofSource = words.filter((w) => !names.has(w) && !JOINING.has(w));
    if (ofSource.length && ofSource.every((w) => SAID_OF_SOURCE.has(w))) return true;
    if (!words.some((w) => names.has(w))) return false;
    if (words.every((w) => names.has(w) || SAID_OF_NUMBER.has(w))) return r.whole;
    return row.cells.filter((c) => c.text).length < 2;
  };
  return sections.map((x) => (x.kind === 'table' && !x.sec_ranking && !x.sec_numbers ? { ...x, rows: x.rows.filter((row) => !goes(row)) } : x))
    .filter((x) => x.kind !== 'table' || x.rows.length || (x.differences || []).length);
}
function reportRankingChart(run, book) {
  const r = run && run.report_ranking;
  if (!r || !Array.isArray(r.rows) || r.rows.length < 2) return null;
  const periods = [...new Set(r.rows.map((x) => x.period))];
  const years = [...new Set(r.rows.map((x) => x.year))];
  const note = periods.length === 1 ? `Financial year: ${periods[0]}.` : years.length === 1 && years[0] ? `Full financial years that ended in ${years[0]}.`
    : `Financial years: ${r.rows.map((x) => `${x.company} ${x.period}`).join(', ')}.`;
  return { id: 'report-ranking', kind: 'bar', title: `${r.title}${r.unit ? ` (${r.unit})` : ''}`, unit: r.unit, value_text: r.value_text, labels: r.rows.map((x) => x.company),
    series: [{ name: r.measure, values: r.rows.map((x) => x.amount) }], sources: book.nums(r.rows.map((x) => x.source_id)),
    note, from_documents: true };
}

// 3 Dec (Sneha: charts in answers): the chat decides on its own whether a
// chart helps; the user never has to ask for one. Charts are made by CODE
// from the stored 10-K numbers only (never the AI, never a number from a
// news text), so a chart is always exact, and each cites its 10-Ks.
//   - one number                               -> no chart (text only)
//   - 2 or more numbers (4 Dec; a scatter 3 or more):
//       one company over the years             -> line
//       companies compared (a ranking too)     -> bar
//       "share" / "split" / "breakdown" asked  -> pie (bar when a value is below zero)
//       two different numbers of the same companies / years
//         (revenue and net income)             -> scatter (one point each)
// No stored SEC number = no chart (every other answer exactly as before).
// Shape: { id, kind, title, unit, labels, series: [{ name, values }],
// points: [{ label, x, y }], x_label, y_label, sources: [n], note }
// (values in million USD); the picture is drawn by chartImage.js.
const CHART_MAX = 3;
// 4 Dec (Sneha, "top 5 cosmetics companies": Estée Lauder and Ulta, no
// chart): 2 numbers already make a bar / line chart (2 companies or 2
// years); a scatter still needs 3 points; 1 number stays text only
const CHART_MIN_NUMBERS = 2;
const SCATTER_MIN_POINTS = 3;
const METRIC_WORD = { Revenue: 'Revenue', NetIncome: 'Net income', TotalAssets: 'Total assets' };
const SHARE_ASKED = /\b(share|shares|composition|split|breakdown|portion|proportion|percentage)\b/i;
const toMillions = (v) => (v == null || !Number.isFinite(Number(v)) ? null : Math.round(Number(v) / 1e6));
const countNumbers = (c) => (c.points ? c.points.length : c.series.reduce((k, x) => k + x.values.filter((v) => v != null).length, 0));
// companies compared: a pie when a share is asked and every value is above zero
const barOrPie = (shareAsked, values) => (shareAsked && values.every((v) => v != null && v > 0) ? 'pie' : 'bar');
const shareNote = 'Each slice is its share of the total of the companies shown (whole-company numbers), not a market share.';

// The comparison table of two (or more) stored 10-K numbers, made by code:
// one row per company and fiscal year (newest first), one column per number,
// each cell its stored value with its 10-K as the source. null when the
// sides are not each ONE different stored number, or no company-year holds
// all of them (every other comparison as before).
function secNumberTable(run, sideLabels, book) {
  const all = (run && run.sources) || {};
  const nums = Object.values(all).filter((it) => it && it.module === 'sec' && it.sec && it.sec.kind === 'number' && it.sec.rank == null && it.sec.value != null);
  if (!nums.length || sideLabels.length < 2) return null;
  const sec = require('./secSources');
  const metricOfSide = sideLabels.map((l) => { const m = sec.metricsOf([String(l || '')]); return m.length === 1 ? m[0] : null; });
  if (metricOfSide.some((m) => !m) || new Set(metricOfSide).size !== metricOfSide.length) return null;
  const keyOf = (it) => `${it.sec.company}|${it.sec.fiscal_year}`;
  const keys = [...new Set(nums.map(keyOf))].filter((k) => metricOfSide.every((m) => nums.some((it) => keyOf(it) === k && it.sec.metric === m)));
  if (!keys.length) return null;
  const { moneyText } = require('./secInChat');
  const companies = new Set(keys.map((k) => k.split('|')[0]));
  const rows = keys
    .map((k) => nums.find((it) => keyOf(it) === k))
    .sort((a, b) => String(a.sec.company).localeCompare(String(b.sec.company)) || b.sec.fiscal_year - a.sec.fiscal_year)
    .map((first) => ({
      point: `${companies.size > 1 ? `${first.sec.company} · ` : ''}${sec.fiscalLabel(first.sec.fiscal_year, first.sec.period_end)}`,
      by_code: true,
      cells: metricOfSide.map((m) => {
        const it = nums.find((x) => keyOf(x) === keyOf(first) && x.sec.metric === m);
        return { text: moneyText(it.sec.value, m), sources: book.nums([it.source_id]) };
      }),
    }));
  return { kind: 'table', sides: metricOfSide.map((m) => METRIC_WORD[m] || m), rows, differences: [], empty_sides: [], sec_numbers: true };
}

function chartsOf(run, book, ranking, question) {
  const charts = [];
  const all = (run && run.sources) || {};
  const shareAsked = SHARE_ASKED.test(String(question || ''));
  const r = run && run.sec_ranking;
  if (ranking && r && r.rows) {
    const values = r.rows.map((x) => toMillions(all[x.source_id] && all[x.source_id].sec && all[x.source_id].sec.value));
    if (values.every((v) => v != null)) {
      const kind = barOrPie(shareAsked, values);
      charts.push({
        id: 'sec-ranking', kind, title: r.title, unit: 'million USD',
        labels: r.rows.map((x) => x.company), series: [{ name: METRIC_WORD[r.metric] || r.metric, values }],
        sources: book.nums(r.rows.map((x) => x.source_id)),
        note: kind === 'pie' ? shareNote : 'Whole-company numbers as filed in each 10-K; fiscal years end in different months.',
      });
    }
  }
  // the named companies' stored numbers (not the ranking rows)
  const nums = Object.values(all).filter((it) => it && it.module === 'sec' && it.sec && it.sec.kind === 'number' && it.sec.rank == null && it.sec.value != null);
  const metrics = [...new Set(nums.map((it) => it.sec.metric))];
  // two different numbers of the same companies / years -> one scatter
  if (metrics.length >= 2) {
    const [m1, m2] = metrics;
    const pairs = [];
    for (const it of nums.filter((x) => x.sec.metric === m1)) {
      const other = nums.find((x) => x.sec.metric === m2 && x.sec.company === it.sec.company && x.sec.fiscal_year === it.sec.fiscal_year);
      if (other) pairs.push({ a: it, b: other });
    }
    if (pairs.length >= SCATTER_MIN_POINTS) {
      const oneCompany = new Set(pairs.map((p) => p.a.sec.company)).size === 1;
      charts.push({
        id: `sec-${m1}-${m2}-scatter`, kind: 'scatter', unit: 'million USD',
        title: `${METRIC_WORD[m1] || m1} vs ${(METRIC_WORD[m2] || m2).toLowerCase()}${oneCompany ? `: ${pairs[0].a.sec.company}` : ''} (SEC 10-K)`,
        x_label: METRIC_WORD[m1] || m1, y_label: METRIC_WORD[m2] || m2,
        labels: [], series: [],
        points: pairs.map((p) => ({ label: oneCompany ? `FY${p.a.sec.fiscal_year}` : `${p.a.sec.company} FY${p.a.sec.fiscal_year}`, x: toMillions(p.a.sec.value), y: toMillions(p.b.sec.value) })),
        sources: book.nums(pairs.flatMap((p) => [p.a.source_id, p.b.source_id])),
        note: 'One point for each company and fiscal year, as filed in the 10-K.',
      });
    }
  }
  if (!charts.some((c) => c.kind === 'scatter')) {
    for (const metric of metrics) {
      const items = nums.filter((it) => it.sec.metric === metric);
      const word = METRIC_WORD[metric] || metric;
      const companies = [...new Set(items.map((it) => it.sec.company))];
      const years = [...new Set(items.map((it) => it.sec.fiscal_year))].sort((x, y) => x - y);
      const valueOf = (c, y) => { const it = items.find((x) => x.sec.company === c && x.sec.fiscal_year === y); return it ? toMillions(it.sec.value) : null; };
      const sources = book.nums(items.map((it) => it.source_id));
      if (companies.length === 1 && years.length >= 2) {
        charts.push({ id: `sec-${metric}-trend`, kind: 'line', title: `${companies[0]}: ${word.toLowerCase()} by fiscal year (SEC 10-K)`, unit: 'million USD',
          labels: years.map((y) => `FY${y}`), series: [{ name: companies[0], values: years.map((y) => valueOf(companies[0], y)) }], sources,
          note: 'As filed in each 10-K; a loss shows below zero.' });
      } else if (companies.length >= 2 && items.every((it) => items.filter((x) => x.sec.company === it.sec.company).length === 1)) {
        const values = companies.map((c) => toMillions(items.find((x) => x.sec.company === c).sec.value));
        const kind = barOrPie(shareAsked, values);
        charts.push({ id: `sec-${metric}-compare`, kind, title: `${word}: ${companies.join(' vs ')} (SEC 10-K)`, unit: 'million USD',
          labels: companies, series: [{ name: word, values }], sources,
          note: kind === 'pie' ? shareNote : `Fiscal years: ${companies.map((c) => `${c} FY${items.find((x) => x.sec.company === c).sec.fiscal_year}`).join(', ')} (they end in different months).` });
      } else if (companies.length >= 2 && years.length >= 2) {
        charts.push({ id: `sec-${metric}-trend`, kind: 'line', title: `${word} by fiscal year: ${companies.join(' vs ')} (SEC 10-K)`, unit: 'million USD',
          labels: years.map((y) => `FY${y}`), series: companies.map((c) => ({ name: c, values: years.map((y) => valueOf(c, y)) })), sources,
          note: 'As filed in each 10-K; fiscal years end in different months.' });
      }
    }
  }
  // one number: text only, no chart
  return charts.filter((c) => countNumbers(c) >= (c.kind === 'scatter' ? SCATTER_MIN_POINTS : CHART_MIN_NUMBERS)).slice(0, CHART_MAX);
}

// 5 Dec: a comparison of 2+ sides in which too few rows have news on two
// sides (L'Oréal + NVIDIA: 1 row of 8; Estée Lauder vs Shiseido prices: 4 of 6)
function comparesNothing(o) {
  if (!o || !Array.isArray(o.rows) || !o.rows.length || (o.sides || []).length < 2) return false;
  const twoSided = o.rows.filter((row) => Object.values(row.cells || {}).filter((c) => c && c.text).length >= 2).length;
  return twoSided / o.rows.length < COMPARE_MIN_TWO_SIDED_SHARE;
}
// ... and it is left out only when another part of the run answers
// 31 Dec (Sneha, "compare them": "No comparison table is shown" stood under a comparison
// table): two parts of the plan compared the same two companies, and only one of the two
// tables was too thin. A thin table is not left out when another table of the SAME sides
// compares: its rows go into that one (joinTables, balanced), and nothing is said
const sidesKey = (o) => ((o && o.sides) || []).map((x) => String(x.label).toLowerCase()).sort().join('|');
const joinsAnother = (run, r) => Object.values((run && run.results) || {}).some((x) => x !== r && x.capability === 'compare' && x.status === 'done' && x.output
  && Array.isArray(x.output.rows) && x.output.rows.length && !comparesNothing(x.output) && sidesKey(x.output) === sidesKey(r.output));
function comparisonLeftOut(run, r) {
  if (!r || r.capability !== 'compare' || r.status !== 'done' || !comparesNothing(r.output) || joinsAnother(run, r)) return false;
  return Object.values(run.results || {}).some((x) => x !== r && x.status === 'done' && x.output && !SEARCHES.includes(x.capability)
    && ['findings', 'patterns', 'groups'].some((k) => (x.output[k] || []).length > 0));
}
// ── One comparison table, every thing said once (31 Dec) ─────────────────
// Sneha, "compare them" (JSW Dulux and Nerolac): two parts of the plan compared
// the same two companies, so the answer had TWO tables telling mostly the same
// (leadership, launches, tax twice). And "compare in adhesives": one cell stood
// word for word in three rows. Now:
//   - tables with the same sides are one table
//   - a row of the later table goes into the row above it that tells the same:
//     only what is new in its cells is added; a row with nothing of that stays
//   - two rows of ONE table are joined only when a side has the very same text
// Nothing new is lost: a cell's part is left out only when the row above has it.
const cellWords = (t, side) => { const own = new Set(plainWords(side)); return [...new Set(plainWords(t))].filter((w) => !own.has(w)); };
const sharesSource = (a, b) => (a.sources || []).some((n) => (b.sources || []).includes(n));
// how much of the text the cell above already says (0 to 1); a new number = 0
function saidInCell(text, side, above) {
  const have = new Set(plainNumbers(above));
  if (!plainNumbers(text).every((n) => have.has(n))) return 0;
  const words = cellWords(text, side);
  const there = new Set(cellWords(above, side));
  return words.length ? words.filter((w) => there.has(w)).length / words.length : 1;
}
const CELL_SAID = 0.5;       // same news and half of its words = the same thing
const ALL_SAID = 0.95;       // the whole text is in the other one
const PART_NEW = 0.25;       // a part after "and" is new when hardly any of its words are there
const sameTextAs = (a, b) => String(a || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim() === String(b || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const cellSaid = (cell, side, above) => Boolean(above && above.text) && (sameTextAs(cell.text, above.text) || (sharesSource(cell, above) && saidInCell(cell.text, side, above.text) >= CELL_SAID));
// the parts of a cell the cell above does not say: whole sentences / clauses, and
// a last part after "and" when the words before it are there and its own are new
function newInCell(cell, side, above) {
  if (sameTextAs(cell.text, above.text)) return '';
  const clauses = String(cell.text).replace(/[.;\s]+$/, '').split(/(?:;|\.)\s+(?=\S)/);
  const out = [];
  for (const c of clauses) {
    const said = saidInCell(c, side, above.text);
    const tail = c.match(/^(.*?\S\s+\S+\s+\S+)\s+and\s+(\S+(?:\s+\S+){3,})$/);
    if (tail && saidInCell(tail[1], side, above.text) >= 0.8 && saidInCell(tail[2], side, above.text) <= PART_NEW) { out.push({ text: tail[2], joined: true }); continue; }
    if (said < CELL_SAID) out.push({ text: c, joined: false });
  }
  return out.reduce((t, x) => (x.joined ? `${t}; ${x.text}` : `${t}. ${x.text.charAt(0).toUpperCase()}${x.text.slice(1)}`), '');
}
const topicWords = (label, sides) => { const own = new Set(sides.flatMap((x) => plainWords(x))); return [...new Set(plainWords(label))].filter((w) => !own.has(w)); };
function sameTopic(a, b, sides) {
  const x = topicWords(a, sides);
  const y = topicWords(b, sides);
  const [small, big] = x.length <= y.length ? [x, y] : [y, x];
  return small.length > 0 && small.every((w) => big.includes(w));
}
function joinRow(into, row, sides) {
  into.cells = into.cells.map((c, k) => {
    const add = row.cells[k];
    if (!add || !add.text) return c;
    if (!c.text) return add;
    const both = [...new Set([...(c.sources || []), ...(add.sources || [])])].sort((a, b) => a - b);
    // the new cell says all of the one above and more: only the fuller one stays
    if (saidInCell(c.text, sides[k], add.text) >= ALL_SAID && !sameTextAs(c.text, add.text)) return { ...add, sources: both };
    const more = newInCell(add, sides[k], c);
    return more ? { text: `${c.text.replace(/[.;\s]+$/, '')}${more}.`, sources: both } : c;
  });
  if (topicWords(row.point, sides).length > topicWords(into.point, sides).length && sameTopic(into.point, row.point, sides)) into.point = row.point;
}
function oneTable(tables) {
  const [first, ...rest] = tables;
  const sides = first.sides;
  const rows = [];
  const add = (row, later) => {
    const cells = row.cells;
    // the row above that tells the same: the same topic (a later table), or one
    // side says the same there and every other side is empty there or uses the same news
    const home = rows.find((r) => !r.by_code && !row.by_code && ((later && sameTopic(r.point, row.point, sides))
      || (cells.some((c, k) => c.text && r.cells[k].text && (later ? cellSaid(c, sides[k], r.cells[k]) : sameTextAs(c.text, r.cells[k].text) && plainWords(c.text).length >= 5))
        && cells.every((c, k) => !c.text || !r.cells[k].text || sharesSource(c, r.cells[k])))));
    if (home) joinRow(home, { ...row, cells }, sides);
    else if (!row.by_code || !rows.some((r) => r.by_code)) rows.push({ ...row, cells: cells.map((c) => ({ ...c })) });
  };
  for (const r of first.rows) add(r, false);
  for (const t of rest) {
    const at = sides.map((l) => t.sides.indexOf(l));
    for (const r of t.rows) add({ ...r, cells: at.map((k) => r.cells[k]) }, true);
  }
  return {
    ...first, rows,
    differences: tables.flatMap((t) => t.differences || []).filter((d, k, all) => all.findIndex((o) => sameTextAs(o.text, d.text)) === k),
    empty_sides: (first.empty_sides || []).filter((x) => rest.every((t) => (t.empty_sides || []).includes(x))),
  };
}
// the joined table still compares: rows of a thin table that show one side only go,
// the last one first, until at least COMPARE_MIN_TWO_SIDED_SHARE of the rows have two
// sides. A table with no thin rows is never touched.
function balanced(table) {
  const rows = table.rows.slice();
  const twoSided = (r) => r.cells.filter((c) => c.text).length >= 2;
  while (rows.some((r) => r.thin && !twoSided(r)) && rows.some((r) => !r.thin) && rows.filter(twoSided).length / rows.length < COMPARE_MIN_TWO_SIDED_SHARE) {
    const k = rows.map((r) => Boolean(r.thin) && !twoSided(r)).lastIndexOf(true);
    rows.splice(k, 1);
  }
  return { ...table, rows: rows.map(({ thin, ...r }) => r) };
}
function joinTables(sections) {
  const plainTable = (x) => x.kind === 'table' && !x.sec_ranking && !x.sec_numbers && (x.sides || []).length >= 2;
  const key = (x) => [...x.sides].sort().join('|');
  const done = new Set();
  return sections.flatMap((x) => {
    if (!plainTable(x)) return [x];
    if (done.has(key(x))) return [];
    done.add(key(x));
    // (the table that compares best goes first, a thin one's rows are added to it)
    const same = sections.filter((y) => plainTable(y) && key(y) === key(x));
    const isThin = (y) => y.rows.length > 0 && y.rows.every((r) => r.thin);
    return [balanced(oneTable([...same.filter((y) => !isThin(y)), ...same.filter(isThin)]))];
  });
}
function buildSections(run, workflow, book) {
  const sections = [];
  const refs = resultRefs(run, workflow);
  // v79 E (27 Nov, sustainability): a comparison left with one side is not
  // shown when other parts are; it is skipped BEFORE its news get numbers
  // (built and dropped later, the Key Signals began at [4])
  const outOf = (id) => (run.results[id] && run.results[id].output) || {};
  const oneSide = (id) => Array.isArray(outOf(id).rows) && (outOf(id).sides || []).length < 2;
  // 5 Dec (Sneha, "What did L'Oréal do with NVIDIA?": 8 of 9 rows had news
  // on ONE side only, the other said "no news found"): a table in which less
  // than COMPARE_MIN_TWO_SIDED_SHARE of the rows compare is not shown when
  // other parts answer the question (said in the limits)
  const hasAny = (id) => ['findings', 'patterns', 'groups', 'items'].some((k) => (outOf(id)[k] || []).length > 0) || (Array.isArray(outOf(id).rows) && !oneSide(id) && outOf(id).rows.length > 0);
  const skipTable = new Set([...(refs.some(hasAny) ? refs.filter(oneSide) : []), ...refs.filter((id) => comparisonLeftOut(run, run.results[id]))]);
  for (const id of refs) {
    if (skipTable.has(id)) continue;
    const r = run.results[id];
    const o = r.output;
    const title = SECTION_TITLES[r.capability] || 'Findings';
    if (SEARCHES.includes(r.capability)) {
      // (the pieces of one document are one source: listed once)
      const once = new Set();
      const items = (o.items || []).map((it) => ({ title: shownTitle(it), module_name: shownModule(it), date: it.date, impact: it.impact || null, text: listText(it), sources: book.nums([it.source_id]), custom: it.module === 'custom' }))
        .filter((x) => x.sources.length && !(x.custom && once.has(x.sources.join())) && (!x.custom || once.add(x.sources.join())));
      if (items.length) sections.push({ title, kind: 'list', from: r.capability, items });
      continue;
    }
    if (Array.isArray(o.findings)) {
      const points = o.findings.map((f) => ({
        text: pointText(f.text), kind: f.kind, heading: f.heading || null, level: f.level || null,
        why: reasonText(whyText(f.why || f.why_it_matters)), sources: book.nums(f.sources),
      })).filter((p) => p.sources.length);
      if (points.length || (o.empty_headings || []).length || (o.cut_headings || []).length) {
        sections.push({ title, kind: 'points', points, empty_headings: o.empty_headings || [], ...((o.cut_headings || []).length ? { cut_headings: o.cut_headings } : {}) });
      }
      continue;
    }
    if (Array.isArray(o.patterns)) {
      const points = o.patterns.map((p) => ({
        text: `${p.name}: ${pointText(p.description)}`, kind: 'interpretation',
        // 29 Nov: a point resting only on the client's documents has no date
        // ("one-off event," was shown); no date -> no comma
        trend: p.kind === 'trend' ? `trend, ${p.source_count} sources, ${p.first_date} to ${p.last_date}` : (p.first_date ? `one-off event, ${p.first_date}` : 'one-off event'),
        sources: book.nums(p.sources),
      })).filter((p) => p.sources.length);
      if (points.length) sections.push({ title, kind: 'points', points });
      continue;
    }
    if (Array.isArray(o.rows)) {
      // 4 Dec (Sneha, "estee lauder revenue vs net income": the AI table had
      // rows of filing dates and "reporting periods", not the numbers): two
      // sides that are two of our stored 10-K numbers get the table from code
      const secTable = secNumberTable(run, (o.sides || []).map((s) => s.label), book);
      if (secTable) { sections.push({ title, ...secTable }); continue; }
      const sides = (o.sides || []).map((s) => s.label);
      // (31 Dec: thin: a row of a table that was too thin on its own, see balanced)
      const thin = comparesNothing(o);
      const rows = o.rows.map((row) => ({ point: row.point, ...(thin ? { thin: true } : {}), cells: sides.map((s) => { const c = row.cells[s] || { text: '', sources: [] }; return { text: c.text, sources: book.nums(c.sources) }; }) }));
      // the row made by code: how many news items each side's search found
      // (26 Nov: "which competitor is the busiest?" — the AI cannot count)
      // (29 Dec, Govind: not shown any more, COMPARE_COUNT_ROW)
      if (require('./chatConfig').COMPARE_COUNT_ROW && Array.isArray(o.found) && o.found.length && rows.length) {
        const byLabel = new Map(o.found.map((f) => [f.label, f]));
        rows.push({ point: ANSWER_TEXT.compare_count_point, by_code: true, cells: sides.map((s) => {
          const f = byLabel.get(s);
          if (!f) return { text: '', sources: [] };
          return { text: `${f.count} ${f.count === 1 ? 'item' : 'items'} found`, sources: book.nums(f.sources || []) };
        }) });
      }
      const differences = (o.differences || []).map((d) => ({ text: d.text, kind: d.kind || 'interpretation', sources: book.nums(d.sources) })).filter((d) => d.sources.length);
      if (rows.length || differences.length) sections.push({ title, kind: 'table', sides, rows, differences, empty_sides: o.empty_sides || [] });
      continue;
    }
    if (Array.isArray(o.groups)) {
      const points = o.groups.map((g) => ({ text: `${g.name} (${g.sources.length} news items)`, kind: 'fact', sources: book.nums(g.sources) })).filter((p) => p.sources.length);
      if (points.length) sections.push({ title, kind: 'points', points });
    }
  }
  // 27 Nov (Sneha, "full view of the EU cosmetics rules", fix 5): two jobs
  // of one kind (two summaries) gave two "Summary" parts with nearly the
  // same points. Parts of points with the same title are one part, and a
  // point whose words are all inside another point's (with its sources
  // inside the other's) is kept once, the longer one.
  {
    const byTitle = new Map();
    const one = [];
    for (const x of sections) {
      if (x.kind !== 'points') { one.push(x); continue; }
      const first = byTitle.get(x.title);
      if (!first) { const c = { ...x, points: [...x.points], empty_headings: [...(x.empty_headings || [])], ...(x.cut_headings ? { cut_headings: [...x.cut_headings] } : {}) }; byTitle.set(x.title, c); one.push(c); continue; }
      first.points.push(...x.points);
      first.empty_headings = [...new Set([...first.empty_headings, ...(x.empty_headings || [])])];
      if (x.cut_headings) first.cut_headings = [...new Set([...(first.cut_headings || []), ...x.cut_headings])];
    }
    // v79 (Sneha, Indonesia entry, B): two opportunity steps wrote "Build a
    // halal-ready Indonesia product line before entry, with formulas ..." and
    // "Build a halal-ready Indonesia product line aligned with BPJPH
    // requirements before entry": not all words inside, other sources. Two
    // points under the same heading are the same when SAME_POINT_SHARE of the
    // shorter one's words (3+ letters) are in the other and they hold the
    // same numbers (two price cuts of other products never merge): the
    // longer one is kept, with the sources of both.
    const words = (p) => new Set(String(p.text || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim().split(' ').filter((w) => w.length >= 3));
    const numsOf = (p) => (String(p.text || '').match(/\d+(?:[.,]\d+)?/g) || []).sort().join(' ');
    const same = (p, q) => {
      if ((p.heading || '') !== (q.heading || '') || numsOf(p) !== numsOf(q)) return false;
      const a = words(p);
      const b = words(q);
      const small = a.size <= b.size ? a : b;
      const big = small === a ? b : a;
      return small.size > 0 && [...small].filter((w) => big.has(w)).length / small.size >= SAME_POINT_SHARE;
    };
    for (const x of byTitle.values()) {
      const kept = [];
      for (const p of x.points) {
        const k = kept.findIndex((q) => same(p, q));
        if (k < 0) { kept.push(p); continue; }
        const both = [...new Set([...kept[k].sources, ...p.sources])].sort((m, n) => m - n);
        kept[k] = { ...(String(p.text).length > String(kept[k].text).length ? p : kept[k]), sources: both };
      }
      x.points = kept;
      x.empty_headings = x.empty_headings.filter((h) => !kept.some((p) => p.heading === h));
      if (x.cut_headings) x.cut_headings = x.cut_headings.filter((h) => !kept.some((p) => p.heading === h));
    }
    // v79 (Sneha, sustainability, E): our own side was not compared, the
    // table kept one column ("Competitors": 3 titles picked by date, not by
    // topic) while the summary already said it all. A table with one side
    // is shown only when it is the only part.
    const rest = joinTables(one.filter((x) => !(x.kind === 'table' && (x.sides || []).length < 2)));
    const hasContent = (x) => (x.points || x.rows || x.items || []).length > 0;
    sections.length = 0;
    sections.push(...(rest.some(hasContent) ? rest : one));
  }
  // 25 Nov (Step 10 report): "Forward outlook signals about sustainability"
  // showed the same news three times (three searches = three lists, "60 news
  // items" for 30). All the lists are one list, every signal once.
  // the same news twice in a list (same link = same source number) is listed once
  for (const x of sections) {
    if (x.kind !== 'list') continue;
    const seen1 = new Set();
    x.items = x.items.filter((it) => { const k = it.sources.join(); if (seen1.has(k)) return false; seen1.add(k); return true; });
  }
  const lists = sections.filter((x) => x.kind === 'list');
  if (lists.length > 1) {
    const seen = new Set();
    const items = lists.flatMap((x) => x.items).filter((it) => { const k = it.sources.join(); if (seen.has(k)) return false; seen.add(k); return true; });
    const merged = { title: lists[0].title, kind: 'list', from: lists.some((x) => x.from === 'retrieve_data') ? 'retrieve_data' : lists[0].from, items };
    return withoutRepeatedPoints(ideasWithShownGaps([merged, ...sections.filter((x) => x.kind !== 'list')]));
  }
  return withoutRepeatedPoints(ideasWithShownGaps(sections));
}

// 26 Nov (DI tab): the searches found news NAMING the company asked, but no
// point the AI wrote passed the checks, and the user read "nothing found".
// Then that news is shown as a list (code only, no AI): news a search kept
// to a company the data names (never a search by the words only), and news
// whose TITLE holds a rare word of the search (dbcheck "What are
// cosmetotextiles?": found at the top, the AI wrote facts with no source).
function namedLists(run, workflow, book) {
  const items = [];
  const seen = new Set();
  for (const t of (workflow && workflow.tasks) || []) {
    if (!SEARCHES.includes(t.capability)) continue;
    const r = run.results && run.results[t.task_id];
    if (!r || r.status !== 'done' || !r.output) continue;
    const byCompany = ((t.inputs && t.inputs.companies) || []).length > 0 && !/searched by the words only/.test(r.output.note || '');
    const titled = new Set(r.output.titled || []);
    if (!byCompany && !titled.size) continue;
    for (const it of r.output.items || []) {
      if (!byCompany && !titled.has(it.source_id)) continue;
      const sources = book.nums([it.source_id]);
      if (!sources.length || seen.has(it.source_id) || seen.has(sources.join())) continue;
      seen.add(it.source_id);
      seen.add(sources.join());
      items.push({ title: shownTitle(it), module_name: shownModule(it), date: it.date, impact: it.impact || null, text: listText(it), sources, custom: it.module === 'custom' });
    }
  }
  return items.length ? [{ title: SECTION_TITLES.retrieve_data || 'News found', kind: 'list', from: 'named', items }] : [];
}

// 3 Dec (dbcheck #58, "Should we worry about mercury in face creams?"): an
// AI step that read the news wrote NOTHING (an empty reply, nothing taken
// out by the checks), although the search found news very close to the
// question. Then the closest news is listed (code only, "some evidence").
// Not when the AI wrote points that all failed the checks: that still says
// "does not answer" (must not change). The news must be close by its
// closeness score (STRONG_NEWS_MIN_SCORE); news without a score (an exact
// read) is never listed this way.
const AI_LIST_KEYS = ['findings', 'patterns', 'rows', 'groups', 'items'];
function aiWroteNothing(run) {
  return Object.values(run.results || {}).some((r) => r.status === 'done' && r.output && !SEARCHES.includes(r.capability) && r.capability !== 'validate_evidence' &&
    AI_LIST_KEYS.some((k) => Array.isArray(r.output[k])) && !AI_LIST_KEYS.some((k) => Array.isArray(r.output[k]) && r.output[k].length) &&
    !(r.output.removed && r.output.removed.count > 0) && !/nothing the AI wrote passed the checks|no evidence to work on/.test(String(r.output.note || '')));
}
function closestLists(run, workflow, book) {
  if (!aiWroteNothing(run)) return [];
  const all = [];
  for (const t of (workflow && workflow.tasks) || []) {
    if (t.capability !== 'retrieve_data') continue;
    const r = run.results && run.results[t.task_id];
    if (!r || r.status !== 'done' || !r.output) continue;
    for (const it of r.output.items || []) if (typeof it.score === 'number') all.push(it);
  }
  if (!all.length) return [];
  const best = Math.max(...all.map((it) => it.score));
  if (best < STRONG_NEWS_MIN_SCORE) return [];
  const items = [];
  const seen = new Set();
  for (const it of all.filter((x) => x.score >= best - STRONG_NEWS_BELOW_BEST).sort((a, b) => b.score - a.score)) {
    if (items.length >= STRONG_NEWS_MAX) break;
    const sources = book.nums([it.source_id]);
    if (!sources.length || seen.has(it.source_id) || seen.has(sources.join())) continue;
    seen.add(it.source_id);
    seen.add(sources.join());
    items.push({ title: shownTitle(it), module_name: shownModule(it), date: it.date, impact: it.impact || null, text: listText(it), sources, custom: it.module === 'custom' });
  }
  return items.length ? [{ title: SECTION_TITLES.retrieve_data || 'News found', kind: 'list', from: 'closest', items }] : [];
}

// ── 3. Evidence label and what was not found / not done ──────────────────
function evidenceOf(run, workflow) {
  const id = Object.keys(run.results || {}).find((k) => run.results[k].capability === 'validate_evidence');
  const r = id && run.results[id];
  return r && r.status === 'done' ? r.output : null;
}
function confidenceOf(evidence, sections) {
  const any = sections.some((s) => (s.points || s.rows || s.items || []).length);
  const status = evidence ? evidence.status : (any ? 'partial' : 'insufficient');
  const level = status === 'sufficient' ? 'good' : status === 'partial' ? 'some' : 'not_enough';
  return { level, label: ANSWER_TEXT.confidence[level] };
}
function limitsOf(run, evidence) {
  const out = [];
  const plainJob = (cap) => JOB_WORDS[cap] || cap;
  // 27 Nov (Sneha, Indonesia entry, fix 6): two opportunities steps ran, one
  // found ideas, one nothing; the answer showed ideas AND "The opportunities
  // step found nothing to report". A kind of step that found something is
  // not said to have found nothing.
  const hasContent = (o) => Boolean(o) && ['findings', 'patterns', 'rows', 'groups', 'items'].some((k) => Array.isArray(o[k]) && o[k].length > 0);
  const foundSome = new Set(Object.values(run.results || {}).filter((r) => r.status === 'done' && hasContent(r.output)).map((r) => r.capability));
  for (const l of (evidence && evidence.limitations) || []) {
    let m = l.match(/^the search T\d+ "(.*)" found nothing$/);
    if (m) { out.push(`No news found for "${m[1]}"`); continue; }
    m = l.match(/^T\d+ \((\w+)\) did not finish: (\w+)/);
    if (m) { out.push(`The ${plainJob(m[1])} step did not finish (${m[2].replace('_', ' ')})`); continue; }
    m = l.match(/^T\d+ \((\w+)\) found nothing/);
    if (m && /nothing the AI wrote passed the checks/.test(l)) { out.push(`The ${plainJob(m[1])} step is left out: what the AI wrote did not pass the checks`); continue; }
    if (m && foundSome.has(m[1])) continue;
    // 4 Dec (Sneha, "what share of revenue do the top 5 airlines have": the
    // ranking table answered, "The facts step found nothing to report" was
    // shown too): a step that found nothing beside a ranking table is not said
    if (m && [run.sec_ranking, run.report_ranking].some((r) => r && (r.rows || []).length)) continue;
    if (m) { out.push(`The ${plainJob(m[1])} step found nothing to report`); continue; }
    m = l.match(/^no news found for (.+?)( \(comparison side\))?$/);
    // (4 Dec: a heading says "Nothing found in your data": news, documents and 10-Ks)
    // ("Five Forces: Buyer power" -> "Buyer power": the framework name before the colon)
    if (m) { out.push(m[2] ? `Our intelligence has nothing on ${m[1].replace(/^\w+: /, '')} (one side of the comparison)` : `Nothing found in our intelligence for ${m[1].replace(/^[\w ]{1,20}: /, '')}`); continue; }
    out.push(l);
  }
  // 23 Dec: a one-day search moved to the newest day with news (said first, once)
  const moved = Object.values(run.results || {}).map((r) => r && r.output && r.output.moved_to_newest).find(Boolean);
  if (moved) out.unshift(ANSWER_TEXT.moved_to_newest.replace('{asked}', dayText(moved.asked)).replace('{newest}', dayText(moved.newest)));
  for (const r of Object.values(run.results || {})) {
    if (r.status === 'skipped') out.push(`The ${plainJob(r.capability)} step was not run (the AI calls for this question were used up)`);
    if (r.status === 'not_built') out.push(`The ${plainJob(r.capability)} step is not available yet`);
  }
  if (evidence && (evidence.conflicts || []).length) out.push(ANSWER_TEXT.conflicts);
  for (const r of Object.values(run.results || {})) {
    if (r.capability === 'compare' && r.status === 'done' && r.output && r.output.made_by === 'code') out.push(ANSWER_TEXT.compare_by_code);
    if (r.capability === 'compare' && r.status === 'done' && r.output && r.output.own_not_compared) out.push(ANSWER_TEXT.own_not_compared.split('{name}').join(r.output.own_not_compared));   // every {name} (27 Nov: the second stayed)
    if (comparisonLeftOut(run, r)) out.push(ANSWER_TEXT.compare_one_sided);
  }
  out.push(...secLimits(run));
  return [...new Set(out)];
}
// 3 Dec (seccheck #40-45): what the SEC data could not give is said in the
// answer ("What was Apple revenue in 2015?" only said "No news found"). The
// searches' own SEC notes, in plain words; nothing when SEC was not used.
function secLimits(run) {
  const out = [];
  for (const r of Object.values(run.results || {})) {
    if (!SEARCHES.includes(r.capability) || !r.output || !r.output.note) continue;
    for (const n of String(r.output.note).split('; ')) {
      let m = n.match(/^SEC: no 10-K of (.+) for the period asked \(the latest in our data is the (.+)\)$/);
      if (m) { out.push(ANSWER_TEXT.sec_no_year.replace('{name}', m[1]).replace('{latest}', m[2])); continue; }
      m = n.match(/^SEC: "(.+)" fits more than one SEC company \((.+)\), so no SEC data was used for it$/);
      if (m) { out.push(ANSWER_TEXT.sec_ambiguous.replace('{name}', m[1]).replace('{candidates}', m[2])); continue; }
      m = n.match(/^SEC: a part of the year is asked \("(.+)"\)/);
      if (m) { out.push(ANSWER_TEXT.sec_part_of_year.replace('{part}', m[1].toUpperCase())); continue; }
      m = n.match(/^SEC: "(.+)" is a part of the company's number/);
      if (m) { out.push(ANSWER_TEXT.sec_part.replace('{part}', m[1])); continue; }
      m = n.match(/^SEC: (.+) has no stored (.+) for the year asked$/);
      if (m) out.push(ANSWER_TEXT.sec_no_number.replace('{name}', m[1]).replace('{what}', m[2]));
    }
  }
  return out;
}

// ── 4. The numbered points given to the AI (and code's own short answer) ──
function pointsForAi(sections) {
  const lines = [];
  const kindOf = (k) => (k === 'hypothesis' ? 'idea' : k || 'fact');
  for (const s of sections) {
    if (s.kind === 'points') for (const p of s.points) lines.push({ kind: kindOf(p.kind), text: `${s.title}: ${p.heading ? `${p.heading}: ` : ''}${p.text}${p.level ? ` (risk level ${p.level})` : ''}${p.why ? ` (${p.why})` : ''}${p.trend ? ` (${p.trend})` : ''}`, sources: p.sources });
    if (s.kind === 'table') {
      for (const row of s.rows) {
        const used = row.cells.filter((c) => c.text);
        // 31 Dec: each side keeps its own source numbers (cells), so a sentence about
        // one side never takes the other side's; only when two or more sides have some
        const own = used.filter((c) => (c.sources || []).length).length >= 2
          ? { head: `${s.title}, ${row.point}`, cells: row.cells.map((c, k) => ({ label: s.sides[k], text: c.text || '', sources: c.sources || [] })) } : {};
        if (used.length) lines.push({ kind: 'fact', text: `${s.title}, ${row.point}: ${row.cells.map((c, k) => `${s.sides[k]}: ${c.text || 'no news'}`).join(' | ')}`, sources: [...new Set(used.flatMap((c) => c.sources))].sort((a, b) => a - b), ...own });
      }
      for (const d of s.differences) lines.push({ kind: kindOf(d.kind), text: `${s.title}, difference: ${d.text}`, sources: d.sources });
    }
    // 26 Nov (question bank, "shiseido new director"): the short answer saw
    // only the titles and wrote "the name of the new director is not
    // specified"; the text said "Ryoko Nagata". Each listed news item now
    // gives its text too (the start, LIST_TEXT_CHARS).
    // (15 Dec: from / head only tell the detailed answer which points are news items)
    if (s.kind === 'list') for (const it of s.items) { const head = `${it.title} (${[it.module_name, it.date || (it.custom ? null : 'no date')].filter(Boolean).join(', ')})`; lines.push({ kind: 'fact', text: `${head}${it.text ? `: ${it.text}` : ''}`, sources: it.sources, from: 'list', head }); }
  }
  return lines.slice(0, 30).map((l, k) => ({ ...l, code: `P${k + 1}` }));
}
// 31 Dec (Sneha, "compare them": sentences about Nerolac carried JSW's source
// numbers, because a comparison row ended with the numbers of both): each side's
// text is followed by its OWN numbers, and no side's text is cut away
const rowForAi = (p) => `${p.head}: ${p.cells.map((c) => (c.text ? `${c.label}: ${cut(c.text, 300)} ${cites(c.sources)}`.trim() : `${c.label}: no news`)).join(' | ')}`;
// the sources of a point for one sentence: of a comparison row, those of the side(s) the sentence is about
const sourcesFor = (p, sentence) => (p.cells ? [...new Set(workflowTools.partsAbout(sentence, p.cells).flatMap((c) => c.sources))].sort((a, b) => a - b) : p.sources);
// code's own short answer: one plain sentence from the first point of each
// part (at most 3). 25 Nov (Step 10 report): it used to copy the point with
// its labels ("The news suggests: Ban on …: … (trend, 3 sources, …)") and a
// comparison row as "Saudi Arabia: … | United Arab Emirates: …".
// "2026-11-23" -> "23 Nov 2026"
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const dayText = (d) => { const m = String(d || '').match(/^(\d{4})-(\d{2})-(\d{2})/); return m ? `${Number(m[3])} ${MONTHS[Number(m[2]) - 1]} ${m[1]}` : String(d || ''); };
// 26 Nov: every search found nothing and its dates are after the newest
// news in the data -> say so (the dates, not a broken chat)
function datesGap(run, workflow) {
  const gaps = ((workflow && workflow.tasks) || []).filter((t) => SEARCHES.includes(t.capability)).map((t) => {
    const r = run.results && run.results[t.task_id];
    return r && r.status === 'done' && r.output && !r.output.items.length && r.output.newest_in_data
      ? { from: t.inputs.date_from, to: t.inputs.date_to || new Date().toISOString().slice(0, 10), newest: r.output.newest_in_data } : null;
  });
  if (!gaps.length || gaps.some((g) => !g)) return null;
  return { from: gaps.map((g) => g.from).sort()[0], to: gaps.map((g) => g.to).sort().pop(), newest: gaps.map((g) => g.newest).sort().pop() };
}
// 21 Dec: every search found nothing because the industry asked is the
// subject of no news (Step 9, withIndustryCheck): the industries, else null
function industryGap(run, workflow) {
  const outs = ((workflow && workflow.tasks) || []).filter((t) => SEARCHES.includes(t.capability)).map((t) => {
    const r = run.results && run.results[t.task_id];
    return r && r.status === 'done' && r.output ? r.output : null;
  });
  if (!outs.length || outs.some((o) => !o || o.items.length || !Array.isArray(o.industry_absent))) return null;
  return { names: [...new Set(outs.flatMap((o) => o.industry_absent))], industry: outs.some((o) => o.industry_absent_kind !== 'topic') };
}
// 28 Dec (Sneha): the question asked about an industry that is not the
// client's own and news about it was found (withIndustryCheck marks the
// search with outside_industry): a short note says so, first in the notes
function outsideIndustryNote(run, workflow, understood) {
  const names = [...new Set(((workflow && workflow.tasks) || []).filter((t) => SEARCHES.includes(t.capability)).flatMap((t) => {
    const r = run.results && run.results[t.task_id];
    return r && r.status === 'done' && r.output && r.output.items.length && Array.isArray(r.output.outside_industry) ? r.output.outside_industry : [];
  }))];
  if (!names.length) return null;
  const own = understood && understood.client && understood.client.industry;
  const named = names.join(', ');
  return (own ? ANSWER_TEXT.outside_industry.replace('{own}', own) : ANSWER_TEXT.outside_industry_plain).replace('{industry}', named.charAt(0).toUpperCase() + named.slice(1));
}
// "More targeted actives" -> "more targeted actives"; "AI ...", "Skims
// Beauty ...", "Shiseido ..." stay as they are
function smallFirstLetter(text) {
  const t = String(text || '');
  const first = (t.match(/^[A-Za-z]+/) || [''])[0];
  const asWord = first.length > 1 && first === first.charAt(0) + first.slice(1).toLowerCase();
  return asWord && workflowTools.isCommonWord(first) ? first.charAt(0).toLowerCase() + t.slice(1) : t;
}
// Said already: a sentence written before rests on at least half of this
// point's sources AND shares at least SAID_BEFORE_WORDS of its main words
// (the same news told twice in other words: "AI is set to speed product
// development ... [1][2][3][4]" and "AI is being used to ... launch products
// faster [1][2][3][5][15]"); or it shares SAID_BEFORE_SHARE of its main words.
const SAID_BEFORE_SHARE = 0.6;
const SAID_BEFORE_WORDS = 0.3;
function saidBefore(text, sources, said) {
  const words = (x) => new Set(workflowTools.plainWords(x));
  const mine = words(text);
  if (!mine.size) return false;
  const src = new Set(sources || []);
  return said.some((t) => {
    const theirs = words(t.text);
    let n = 0;
    for (const w of mine) if (theirs.has(w)) n += 1;
    const share = n / mine.size;
    const sameNews = src.size > 0 && [...src].filter((k) => t.sources.includes(k)).length * 2 >= src.size;
    return share >= SAID_BEFORE_SHARE || (sameNews && share >= SAID_BEFORE_WORDS);
  });
}
function codeSummary(sections, nothing, foundNews = false, named = false) {
  // named: true (news naming what was asked) or 'closest' (3 Dec: the closest news)
  // 26 Nov (DI tab): "what is operation sindhoora" said "The searches below
  // found nothing" but the searches had found news, none of which answered
  // (the facts step kept nothing). Each case now says what really happened.
  if (nothing) return foundNews ? ANSWER_TEXT.nothing_answers : ANSWER_TEXT.nothing_found;
  const lists = sections.filter((s) => s.kind === 'list');
  if (lists.length === sections.length) {
    const n = lists.reduce((a, s) => a + s.items.length, 0);
    // 26 Nov (DI tab): "Here are the 1 news items" -> "Here is the 1 news item"
    if (named === 'closest') return n === 1 ? ANSWER_TEXT.close_list_intro_one : ANSWER_TEXT.close_list_intro.replace('{n}', String(n));
    if (n === 1) return named ? ANSWER_TEXT.named_list_intro_one : ANSWER_TEXT.list_intro_one;
    return (named ? ANSWER_TEXT.named_list_intro : ANSWER_TEXT.list_intro).replace('{n}', String(n));
  }
  // v88 (Sneha): no "The news suggests that ..." in the answer: it is written
  // about the topic itself (the part below still marks it an interpretation)
  const lead = { fact: '', interpretation: '', hypothesis: 'One idea to test: ' };
  const sentence = (text, ns) => `${String(text).trim().replace(/[.;:,]+$/, '')} ${cites(ns)}.`;
  const out = [];
  const said = [];
  for (const s of sections) {
    if (out.length >= 3) break;
    if (s.kind === 'points' && s.points.length) {
      // 27 Nov (DI tab, N2): the first point of Summary and of Trends said
      // the same thing twice; a point whose main words were mostly said
      // already gives its place to the next point of its part
      const textOf = (p) => (p.trend ? p.text.replace(/^[^:]{1,120}: /, '') : p.text);   // a trend "Name: description" -> the description
      const p = s.points.find((x) => !saidBefore(textOf(x), x.sources, said));
      if (!p) continue;
      let t = textOf(p);
      // 27 Nov (DI tab, N): "the news suggests that aI ...", "that skims
      // Beauty", "that shiseido": the first letter is made small only when
      // the first word is a common English word written as a word ("More",
      // "Skincare"), never a short form ("AI") or a name ("Shiseido")
      if (lead[p.kind] && p.kind === 'interpretation') t = smallFirstLetter(t);
      said.push({ text: t, sources: p.sources || [] });
      out.push(sentence(`${lead[p.kind] || ''}${t}`, p.sources));
    }
    if (s.kind === 'table') {
      const own = s.rows.filter((r) => !r.by_code);
      const row = own.find((r) => r.cells.filter((c) => c.text).length >= 2) || own.find((r) => r.cells.some((c) => c.text));
      if (row) {
        const parts = row.cells.map((c, k) => (c.text ? `${s.sides[k]}: ${c.text.replace(/[.;]+$/, '')}` : `${s.sides[k]}: ${ANSWER_TEXT.no_news_cell}`));
        out.push(sentence(`On ${row.point}, ${parts.join('; ')}`, [...new Set(row.cells.flatMap((c) => c.sources))].sort((a, b) => a - b)));
      } else if (s.differences.length) {
        out.push(sentence(String(s.differences[0].text).replace(/^\p{Ll}/u, (c) => c.toUpperCase()), s.differences[0].sources));
      }
    }
  }
  return out.join(' ');
}

// ── 5. Checking the AI's short answer ────────────────────────────────────
// every group of source numbers written once, in order: "[2][1][2]" -> "[1][2]"
const MAX_CITES = 6;
const tidyCites = (t, max = MAX_CITES) => t.replace(/(?:\[\d+\]\s*)+/g, (m) => `${cites([...new Set((m.match(/\d+/g) || []).map(Number))].sort((a, b) => a - b).slice(0, max))} `).replace(/\s+([.!?,;])/g, '$1').trim();
// 31 Dec (Sneha, "compare them": "Both are also taking price action and dealing
// with GST disputes [1][2][7][9][14][15]", where the price and GST news were
// [18] to [26]): of more than MAX_CITES sources the lowest numbers were kept,
// whatever they were about. Now the ones that say the sentence best are kept:
// each pick adds the most of its words, names and numbers not yet covered (a word
// of a title counts more than one of a text, a name or a number more than an
// ordinary word).
const plainNumbers = (t) => (String(t || '').replace(/\[\d+\]/g, ' ').match(/(?<![A-Za-z\d.,])\d[\d,]*(?:\.\d+)?/g) || []).map((x) => x.replace(/,/g, ''));
function bestCites(text, ns, book) {
  const list = [...new Set(ns)];
  if (list.length <= MAX_CITES) return list.sort((a, b) => a - b);
  const want = new Map();
  for (const w of plainWords(String(text).replace(/\[\d+\]/g, ' '))) want.set(w, workflowTools.isCommonWord(w) ? 1 : 3);
  for (const x of plainNumbers(text)) want.set(`#${x}`, 6);
  const held = new Map(list.map((n) => {
    const it = book.item(n) || {};
    const title = new Set(plainWords(it.title));
    const body = new Set(plainWords(it.text));
    const nums = new Set(plainNumbers(`${it.title || ''} ${it.text || ''}`));
    return [n, (k) => (k[0] === '#' ? (nums.has(k.slice(1)) ? 1 : 0) : title.has(k) ? 2 : body.has(k) ? 1 : 0)];
  }));
  const says = (n, words) => [...words].reduce((a, [k, w]) => a + w * held.get(n)(k), 0);
  const all = new Map(list.map((n) => [n, says(n, want)]));
  const left = new Map(want);
  const picked = [];
  while (picked.length < MAX_CITES) {
    const next = list.filter((n) => !picked.includes(n)).map((n) => ({ n, adds: says(n, left) }))
      .sort((a, b) => b.adds - a.adds || all.get(b.n) - all.get(a.n) || a.n - b.n)[0].n;
    picked.push(next);
    for (const k of [...left.keys()]) if (held.get(next)(k)) left.delete(k);
  }
  return picked.sort((a, b) => a - b);
}
// every group of source numbers of a sentence, at most MAX_CITES: judged by the
// words before it (the whole sentence when those are few)
function fitCites(sentence, book) {
  let from = 0;
  return String(sentence).replace(/(?:\[\d+\]\s*)+/g, (m, at) => {
    const ns = (m.match(/\d+/g) || []).map(Number);
    const before = sentence.slice(from, at);
    from = at + m.length;
    return new Set(ns).size <= MAX_CITES ? m : `${cites(bestCites(plainWords(before).length >= 3 ? before : sentence, ns, book))}${/\s$/.test(m) ? ' ' : ''}`;
  });
}
// 25 Nov (second Step 10 report): the AI mostly writes good sentences but
// WITHOUT source numbers (every AI answer failed the check). So code finds
// the sources itself: a sentence with no source number gets the sources of
// the points it is about (the points that share at least 2 of its words);
// a sentence that no point supports ("The company should be prepared to
// adapt") is taken out, never shown. A sentence with a number that is not
// in its sources, or a source number that does not exist, is taken out too.
// When nothing is left, code's own short answer is used.
// the words of a text (grammar words out, one form per word): shared with
// Step 9, which checks the sources of a point the same way (26 Nov)
const { plainWords } = workflowTools;
function pointsFor(sentence, points) {
  const sw = [...new Set(plainWords(sentence))];
  if (!sw.length) return [];
  return points.map((p) => {
    const pw = new Set(plainWords(p.text));
    const shared = sw.filter((w) => pw.has(w)).length;
    return { p, shared, score: shared / sw.length };
  }).filter((x) => x.shared >= 2 && x.score >= 0.25).sort((x, y) => y.shared - x.shared)
    // 25 Nov (playground): "Estée Lauder acquired Forest Essentials for $160
    // million" also got the two $210 million lawsuit items, which share only
    // "Estée Lauder" and "million". Only the points close to the best match
    // are its sources (at least 60% of the best one's shared words).
    .filter((x, k, all) => x.shared >= all[0].shared * 0.6)
    .slice(0, 3).map((x) => x.p);
}
// 31 Dec (Sneha, "compare them": "JSW Dulux is shifting from celebrity-led advertising
// ... [12][21][22]", and [12] was a Nerolac report): the AI also writes the number of
// the POINT it was shown (P12) as if it was a source. In a long answer that number is a
// real source too, so the rule for numbers that do not exist (v85) did not see it. A
// cited number that stands under none of the points the sentence is about:
//   - is a point's number, when the sentence tells point n and the news n does not say
//     it: that point's own sources are meant
//   - is left out, when its news shares at most one word with the sentence and another
//     cited news shares 3 or more
// Any other number stays as the AI wrote it, and so does every number that came from a
// point the AI named as a point ("[P1, P2]": keep).
function withRightSources(sentence, book, points, keep = new Set()) {
  const own = [...new Set([...sentence.matchAll(/\[(\d+)\]/g)].map((m) => Number(m[1])))];
  const about = pointsFor(sentence, points);
  if (!own.length || !about.length) return sentence;
  const words = [...new Set(plainWords(sentence.replace(/\[\d+\]/g, ' ')))];
  const shared = (text) => { const w = new Set(plainWords(text)); return words.filter((x) => w.has(x)).length; };
  const newsShares = new Map(own.map((n) => { const it = book.item(n) || {}; return [n, shared(`${it.title || ''} ${it.text || ''}`)]; }));
  const best = Math.max(...newsShares.values());
  const right = new Set(about.flatMap((p) => p.sources));
  const meant = new Map();
  for (const n of own) {
    if (right.has(n) || keep.has(n)) continue;
    const p = points[n - 1];
    const says = p ? shared(p.text) : 0;
    if (p && says >= 3 && (about.includes(p) || says / words.length >= 0.4) && newsShares.get(n) * 2 < says) meant.set(n, sourcesFor(p, sentence));
    else if (newsShares.get(n) <= 1 && best >= 3) meant.set(n, []);
  }
  if (!meant.size) return sentence;
  const fixed = sentence.replace(/\[(\d+)\]/g, (m, k) => (meant.has(Number(k)) ? cites(meant.get(Number(k))) : m));
  if (/\[\d+\]/.test(fixed)) return tidyCites(fixed, Infinity);
  // no number left: the sources of the point the sentence is about
  return `${fixed.replace(/\s*[.!?]+\s*$/, '').trim()} ${cites(sourcesFor(about[0], sentence).slice(0, MAX_CITES))}.`;
}
// 21 Dec (TEST, "latest ESG alerts"): "Asian Paints disclosed on 3 September
// 2026 ..." was taken out: "3" is not in the source, whose date is written
// 2026-09-03. A day written WITH its month name, when it is the date of one of
// the sentence's own sources, is that source's date (the year is still
// checked). Month names come from the date tools, no word list.
const monthName = (m) => new Date(Date.UTC(2000, m - 1, 1)).toLocaleString('en', { month: 'long', timeZone: 'UTC' });
function withoutSourceDays(text, ns, book) {
  let t = text;
  for (const n of ns) {
    const it = book.item(n);
    const m = it && /^(\d{4})-(\d{2})-(\d{2})/.exec(String(it.date || ''));
    if (!m) continue;
    const name = monthName(Number(m[2]));
    const day = `${Number(m[3])}(?:st|nd|rd|th)?(?!\\d)`;
    const mon = `(?:${name}|${name.slice(0, 3)})\\b\\.?`;
    t = t.replace(new RegExp(`(?<![\\d.,])${day}\\s+(?:of\\s+)?${mon}|${mon}\\s+${day}`, 'gi'), ` ${name} `);
  }
  return t;
}
function numbersIn(sentence, ns, book, points, question) {
  const bare = withoutSourceDays(sentence.replace(/\[\d+\]/g, ' '), ns, book);
  const nums = bare.match(/\d+(?:[.,]\d+)*%?/g) || [];
  const hay = [question, ...points.filter((p) => p.sources.some((n) => ns.includes(n))).map((p) => p.text),
    ...ns.filter((n) => book.item(n)).map((n) => { const it = book.item(n); return `${it.title} ${it.text} ${it.date}`; })]
    .join(' ').replace(/(\d),(\d)/g, '$1$2');
  // 25 Nov (third Step 10 report): "Lancôme launched 8 new products" — the
  // AI added 4 + 4 itself. In the answer EVERY number (also a small count)
  // must be in the sentence's sources or points.
  // 22 Dec night (q12 "latest funding rounds", asked twice, both answers
  // thrown away): the AI wrote "about 13 million dollars" and "a 3.5 million
  // dollar credit line", the news says "13,000,000 dollars" and "3,500,000
  // dollar". The same amount written with a scale word ("13 million",
  // "3.5 bn", "2 lakh") counts as the number it stands for, both ways. A
  // different amount ("13.4 million" for 13,000,000) is still taken out.
  const hayValues = valuesIn(hay);
  const sentValues = new Map(valuesIn(bare, true).map((x) => [x.at, x.values]));
  return [...bare.matchAll(/\d+(?:[.,]\d+)*%?/g)].map((m) => ({ x: m[0], at: m.index })).filter(({ x, at }) => {
    const v = x.replace(/%$/, '').replace(/,/g, '');
    if (new RegExp(`(?<![\\d.])${v.replace(/\./g, '\\.')}(?![\\d])`).test(hay)) return false;
    return !(sentValues.get(at) || []).some((a) => hayValues.some((b) => sameAmount(a, b)));
  }).map(({ x }) => x);
}
// a scale word right after a number ("13 million", "3.5bn", "2 lakh", "13M")
const SCALE_WORDS = { thousand: 1e3, million: 1e6, millions: 1e6, mn: 1e6, billion: 1e9, billions: 1e9, bn: 1e9, trillion: 1e12, tn: 1e12, lakh: 1e5, lakhs: 1e5, lac: 1e5, crore: 1e7, crores: 1e7, cr: 1e7 };
const SCALE_AFTER = /^\s?(thousand|millions?|mn|billions?|bn|trillion|tn|lakhs?|lac|crores?|cr)\b|^(M|B)\b/;
function valuesIn(text, withAt = false) {
  const out = [];
  for (const m of String(text).matchAll(/\d+(?:[.,]\d+)*/g)) {
    const n = Number(m[0].replace(/,/g, ''));
    if (!Number.isFinite(n)) continue;
    const after = String(text).slice(m.index + m[0].length, m.index + m[0].length + 12);
    const s = after.match(SCALE_AFTER);
    const scale = s ? (s[1] ? SCALE_WORDS[s[1].toLowerCase()] : (s[2] === 'M' ? 1e6 : 1e9)) : 1;
    const values = scale === 1 ? [n] : [n, n * scale];
    if (withAt) out.push({ at: m.index, values }); else out.push(...values);
  }
  return out;
}
// only large amounts are compared this way: a small number (a day, a count,
// "03" of a date) must still be found as written, exactly as before
const sameAmount = (a, b) => a >= 1000 && Math.abs(a - b) <= Math.abs(b) * 1e-9;
// 26 Nov (question bank, "sugar cosmtics india funding amount"): the AI
// wrote "Lumière Beauty Group plans to raise Rs 100-105 crore" — the news
// says "the company" (Sugar Cosmetics). A sentence naming the client's own
// company is taken out when the question is not about us (no we / our /
// us / my, no client name) and none of its sources names the client.
const ABOUT_US = /\b(we|our|ours|ourselves|my)\b/i;
function ownNameIn(text, ownName) {
  if (!ownName) return false;
  const flat = (x) => String(x || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  const t = ` ${flat(text)} `;
  const name = flat(ownName);
  if (name && t.includes(` ${name} `)) return true;
  // a word of the name that is not English ("Lumière") names it too
  if (workflowTools.rareWordsOf(ownName, {}, null).filter((w) => !w.includes(' ')).some((w) => t.includes(` ${w} `))) return true;
  // 27 Nov (fix 4): "lumiere" was read as an English word by its ending
  // ("-ere"), so "Lumière business risks" did not name us. A word of the name
  // past the most used English words (4+ letters) names it too.
  return name.split(' ').filter((w) => w.length >= 4 && !workflowTools.isCommonWord(w)).some((w) => t.includes(` ${w} `));
}
// the parts of a sentence that do not name the client, as one sentence with
// the sentence's sources (null: no such part of 5+ words)
function withoutOwnParts(sentence, ownName, ns) {
  const body = String(sentence).replace(/(?:\s*\[\d+\])+\s*[.!?]?\s*$/, '').replace(/[.!?]+$/, '').trim();
  const parts = body.split(/;\s+|,\s+(?=(?:while|whereas|but)\s)/i).map((x) => x.trim()).filter(Boolean);
  const hasTail = /,\s+(?:with|and|although|though|except)\s/i.test(body);
  if (parts.length < 2 && !hasTail) return null;
  // a part names the client when it holds its whole name or a word of it
  // that is not English ("Lumière"); one ordinary word of the name alone
  // ("paints" of "Asian Paints") does not make a part about the client
  const flat = (x) => ` ${String(x || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()} `;
  const whole = flat(ownName).trim();
  const rare = workflowTools.rareWordsOf(ownName, {}, null).filter((w) => !w.includes(' '));
  const namesUs = (x) => { const f = flat(x); return (whole && f.includes(` ${whole} `)) || rare.some((w) => f.includes(` ${w} `)); };
  // 25 Dec (sig5 "latest funding news": "The latest funding news is led by
  // acquisition financing and private equity activity, with no new round for
  // Asian Paints itself" went whole, then the whole AI answer): a part's
  // trailing piece after ", with / and / although / though / except" that
  // names the client goes; the part before it stays. Such a piece never stays
  // alone (it is not a sentence): it stays only joined to its part.
  let tailCut = false;
  const mainOf = (x) => {
    const bits = x.split(/,\s+(?=(?:with|and|although|though|except)\s)/i);
    if (bits.length < 2 || namesUs(bits[0])) return x;
    const kept = [bits[0], ...bits.slice(1).filter((b) => { const us = namesUs(b); if (us) tailCut = true; return !us; })];
    return kept.join(', ');
  };
  const shaped = parts.map(mainOf);
  const left = shaped.filter((x) => !namesUs(x))
    .map((x) => x.replace(/^(?:while|whereas|but|and|however,?)\s+/i, '').replace(/(?:\s*\[\d+\])+$/, '').trim())
    .filter((x) => x.replace(/\[\d+\]/g, ' ').trim().split(/\s+/).length >= 5);
  if (!left.length || (left.length === parts.length && !tailCut)) return null;
  const text = left.join('; ').replace(/^\p{Ll}/u, (c) => c.toUpperCase());
  return `${text} ${cites(ns)}.`;
}
const questionAboutUs = (question, ownName) => ABOUT_US.test(String(question || '')) || /(^|[^A-Za-z])us([^A-Za-z]|$)/.test(String(question || '')) || ownNameIn(question, ownName);

const LIMIT_START_WORDS = 5;
// v88 (Sneha: "in every answer it says the news says, the news shows ... it
// should be normal"): the answer talks about the topic, never about the
// news. A sentence that only says the answer rests on few news is taken out
// (the evidence line below says it); "based on limited news" inside a
// sentence, "According to the news," and "The news shows that ..." at its
// start are taken out of it (small grammar sets).
// 29 Dec (Govind: say "our intelligence", not "news"): the same lines written
// with "intelligence" ("According to our intelligence,") are taken out too
// (and with "documents": "According to the documents,", "The documents show that")
// (29 Dec, dashboard: "Based on limited our intelligence, The Estée Lauder ...": "limited our" too)
const ABOUT_NEWS_ONLY = /^(?:this|the)\s+(?:answer|information|summary)\s+(?:is|rests)\s+(?:only\s+)?(?:based\s+)?on\s+(?:limited|few|a few)\s+(?:our\s+)?(?:news|intelligence|documents?)\b/i;
const EMPTY_NOT_SHOWN = /^(?:but\s+|however,?\s+)?(?:our|the)\s+intelligence\s+(?:does\s+not|doesn['’]t|did\s+not)\s+(?:show|have|cover|include)\s+(?:this|that|it|these|those|them|any\s+(?:more|further|other))(?:\s+(?:yet|so\s+far|for\s+now|at\s+the\s+moment|either))?\s*[.!]?$/i;
const AVAILABLE_EXTRACT = /\b(?:the\s+)?available\s+(?:extracts?|excerpts?)\b/gi;
// 31 Dec (Sneha, "How many dealers does Asian Paints have?": "The available our
// intelligence does not state ..."): words left in front of our own name for it
const WORDS_BEFORE_OURS = /\b(?:(?:the|this|that|any|all)\s+)?(?:(?:available|provided|supplied|given|current|existing)\s+)?(?:the\s+)?our intelligence\b/gi;
// (same answer: "This answer is based on limited our intelligence, and our
// intelligence does not show the exact dealer count": the whole sentence went, with
// the direct answer in it): only its first half goes
const ABOUT_NEWS_HALF = /^(?:this|the)\s+(?:answer|information|summary)\s+(?:is|rests)\s+(?:only\s+)?(?:based\s+)?on\s+(?:limited|few|a few)\s+(?:our\s+)?(?:news|intelligence|documents?)(?:\s+items?)?\s*(?:,\s*(?:and|but|so)|;)\s+(?=(?:\S+\s+){5})/i;
// ("... our intelligence shows 14 developments ..." was taken out for the 14: the AI
// counted what it was given): the count goes, the sentence stays
const OWN_COUNT = /\b(our intelligence\s+(?:shows|points to|highlights|lists|covers|holds|reports|identifies|records))\s+(?:about\s+|around\s+|at least\s+|a total of\s+)?\d+\s+(?=[a-z])/i;
// 30 Dec: "client profile" wording (see the sentence cleanup in checkSummary)
const CLIENT_PROFILE_WORDS = /\bclient(?:'s|’s)?\s+profile\b/i;
const CLIENT_PROFILE_LEAD = /^(?:according to|based on|per|as per|from|in)\s+(?:the\s+|our\s+|your\s+)?client(?:'s|’s)?\s+profile,?\s+/i;
const CLIENT_PROFILE_CLAUSE = /,?\s*(?:which is\s+|who is\s+|that is\s+)?(?:identified|listed|named|described|mentioned|marked|flagged|noted|shown)\s+(?:in|by|from)\s+(?:the\s+|our\s+|your\s+)?client(?:'s|’s)?\s+profile(?:\s+as\s+[^,.;\[]+?)?(?=\s*[,.;\[]|$)/gi;
const NEWS_LEAD = /^(?:(?:according to|based on|from|in)\s+(?:the\s+|our\s+)?(?:limited\s+)?(?:our\s+)?(?:news|news items?|data|intelligence|documents?),?\s+|(?:the|this|these|our)\s+(?:news|intelligence|documents?)(?:\s+items?)?\s+(?:also\s+)?(?:shows?|says?|suggests?|indicates?|reports?|reveals?|states?|confirms?|highlights?|mentions?)\s+that\s+)/i;
// (30 Dec, s2 test: "..., according to limited news in our intelligence [1]")
const LIMITED_NEWS = /,?\s*(?:and\s+)?(?:based on|according to) (?:limited|few|a few) (?:our )?(?:news|intelligence|documents?)(?:\s+items?)?(?:\s+in\s+our\s+intelligence)?(?=[\s.,;\[]|$)/gi;
const SAME_POINT_SHARE = 0.7;
// v84 (Sneha, "list the tariff updates"): the user's OWN words ask for a
// list (not the goal the AI guessed): every news found is a Key Signal
const LIST_ASKED = /^\s*(?:please\s+|can you\s+|could you\s+)?(?:list|show(?:\s+me)?\s+(?:all|a list|the list)|give(?:\s+me)?\s+(?:all|a list|the list))\b/i;
// v84 (Sneha, tariffs: "... but this is not a cosmetics tariff update [4]"):
// a sentence that says it is not about the topic is not part of the answer
const NOT_ON_TOPIC = /\b(?:this|that|which|it)\s+(?:is|was)\s+not\s+(?:(?:a|an)\s+[\w\s-]{0,40}?\b(?:update|news|item|topic)\b|(?:related|relevant)\s+to\b|about\s+(?:the|this)\s+(?:question|topic)\b)/i;
const SUMMARY_MAX_CHARS = 1200;
const CODE_LIST_TEXT_MAX = 5;   // a list answered by code: up to this many news show their own summary
const BACK_WORDS = /^["']?(other|others|it|its|this|that|these|those|they|their|also|however|but|still|yet|instead|meanwhile|both)\b/i;
// 27 Nov (YSL "price changes in the UK", fix 1): the answer began "The news
// ALSO points to ...": a word that adds to something said before, a few
// words in. Leans back too (small grammar set).
const ADDED_WORDS = /^["']?(\S+\s+){1,3}(also|too|additionally|furthermore|further|again)\b/i;
// company forms and titles that end with a dot inside a name (small grammar set)
const NAME_FORMS = new Set(['inc', 'ltd', 'pvt', 'co', 'corp', 'llc', 'llp', 'plc', 'mr', 'mrs', 'ms', 'dr', 'st', 'jr', 'sr']);
function checkSummary(text, book, points, question, ownName = null, limits = []) {
  const usAsked = questionAboutUs(question, ownName);
  const problems = [];
  // v79 (Sneha, EU full view, C): a long answer was cut in the middle ("…").
  // It is cut after the last whole sentence within SUMMARY_MAX_CHARS.
  let t = String(text == null ? '' : text).replace(/\s+/g, ' ').trim();
  if (t.length > SUMMARY_MAX_CHARS) {
    const head = t.slice(0, SUMMARY_MAX_CHARS);
    // (31 Dec: "Nocopi appointed Gregory S. Gronau" was cut after "Gregory S.": a dot
    // after one capital letter, a short form or a company form is no sentence end)
    const inName = (m) => { const w = (head.slice(0, m.index).match(/(\S+)$/) || ['', ''])[1].replace(/^[("'\u201c\u2018]+/, ''); return m[0][0] === '.' && !/\]/.test(m[0]) && (/^\p{Lu}$/u.test(w) || /\p{L}\.\p{L}$/u.test(w) || NAME_FORMS.has(w.toLowerCase())); };
    const ends = [...head.matchAll(/[.!?](?:\s*\[[^\]]{1,12}\])*(?=\s|$)/g)].filter((m) => !inName(m));
    const last = ends.length ? ends[ends.length - 1] : null;
    t = last ? head.slice(0, last.index + last[0].length) : cut(t, SUMMARY_MAX_CHARS);
  }
  if (!t) return { ok: false, problems: ['empty answer'] };
  // the AI may name the points ([P1], [P2, P3]) or write [1, 3]: a point
  // number stands for that point's sources; [1, 3] = [1][3]
  t = t.replace(/\[((?:P?\d+)(?:\s*,\s*P?\d+)+)\]/gi, (m, list) => list.split(',').map((x) => `[${x.trim()}]`).join(''));
  const fromPoints = [];   // the words before each point the AI named, and that point's sources
  t = t.replace(/\[P(\d+)\]/gi, (m, k, at, whole) => {
    const p = points[Number(k) - 1];
    if (!p) return m;
    const before = whole.slice(0, at).split(/[.!?]\s*(?:\[P?\d+\]\s*)*\s+(?=["'A-Z])/).pop();
    const own = sourcesFor(p, before);
    fromPoints.push({ near: before.replace(/\[[^\]]*\]/g, ' ').replace(/\s+/g, ' ').trim().slice(-30), sources: own });
    return cites(own);
  });
  // 27 Nov (fix 1): point codes written in the text ("based on P2:") are taken out
  t = workflowTools.withoutCodes(t, new Set(points.map((p, k) => p.code || `P${k + 1}`)));
  t = tidyCites(t, Infinity);   // (the best MAX_CITES are chosen per sentence, after its check)
  // "Sentence. [2]" -> "Sentence [2]." so each sentence keeps its numbers
  t = t.replace(/([.!?])\s*((?:\[\d+\]\s*)+)/g, (m, end, nums) => ` ${nums.trim()}${end} `).replace(/\s+/g, ' ').trim();
  // a sentence ends at . ! ? after a small letter, a number or a source
  // number, and the next one starts with a capital (25 Nov: "Renergie
  // H.P.N. 300 Peptide Cream" was cut into two sentences)
  // 25 Nov (playground): a sentence ending in a word in capitals ("… in the
  // GCC. The regulations …") was not split, so its first half was never
  // checked. A word of 2+ capitals ends a sentence too; one capital after a
  // dot ("H.P.N.", "U.S.") still does not.
  // 26 Nov (dbcheck #32): "Dr. Groot" was cut into two sentences. A dot the
  // NEWS itself writes inside a name ("Dr. Groot" in its sources) never ends
  // a sentence (the news decides, no list of short words).
  const newsText = [...new Set(points.flatMap((p) => p.sources))].map((k) => { const it = book.item(k); return it ? `${it.title} ${it.text || ''}` : ''; }).join(' ').toLowerCase().replace(/\s+/g, ' ');
  const KEEP = '\u2024';   // a one-dot leader: never a sentence end, put back below
  // 21 Dec (TEST, ESG: "SES ESG Research Pvt [2][3][5]. Ltd., with the score
  // ..."): the next word was "Ltd.," and the news writes "Pvt. Ltd" - the
  // comma or dot after the next word is not part of the name
  const bareWord = (w) => w.replace(/[.,;:)]+$/, '');
  // 21 Dec (dashboard, price answer: "... in the third week of November. The
  // reporting placed this ..." stayed ONE sentence, because the news also
  // writes "November. The"; the first half was shown with no source number).
  // Only a SHORT word (1-4 letters: "Dr", "Pvt", "Ltd", "Inc") or a word with
  // a dot inside ("U.S") can be a short form; a longer word or a number
  // before the dot ends the sentence, as everywhere else.
  const canBeShort = (a) => { const w = a.replace(/^[("'\u201c\u2018]+/, ''); return /\p{L}\.\p{L}/u.test(w) || /^\p{L}{1,4}$/u.test(w); };
  // 31 Dec (Sneha, UAE answer: "... while Asian White Inc [1][2][3]. FZE reported a
  // loss": the report writes "Inc FZE", so the news check above did not keep it):
  // a company form or a title (small grammar set) followed by a word that starts
  // with a capital never ends a sentence
  const nameForm = (a, b) => NAME_FORMS.has(a.replace(/^[("'\u201c\u2018]+/, '').toLowerCase()) && /^["'(\u201c\u2018]?\p{Lu}/u.test(b);
  t = t.replace(/(\S+)\.\s+(\S+)/g, (m, a, b) => ((canBeShort(a) && (newsText.includes(`${a}. ${b}`.toLowerCase()) || (bareWord(b) && bareWord(b) !== b && newsText.includes(`${a}. ${bareWord(b)}`.toLowerCase())))) || nameForm(a, b) ? `${a}${KEEP} ${b}` : m));
  const sentences = t.split(/(?<=(?:[a-z0-9%)\]]|[a-z]{2}\.|(?:^|[\s(])[A-Z]{2,})[.!?])\s+(?=["'A-Z])/).filter((x) => x.trim()).map((x) => x.split(KEEP).join('.'));
  const kept = [];
  let firstOut = false;
  for (const [index, raw] of sentences.entries()) {
    if (index === 1 && !kept.length) firstOut = true;
    let sentence = raw.trim();
    // 30 Dec (Sneha, "Any policy updates today?": "Our intelligence does not
    // show this yet [1][2][3][4]." said nothing; "the available extract" is
    // our own word): an empty "does not show this" sentence is taken out,
    // and "the available extract(s)" is called our intelligence
    if (EMPTY_NOT_SHOWN.test(sentence.replace(/\s*\[\d+\]/g, ''))) { problems.push(`taken out (says nothing: "does not show this"): ${cut(sentence, 120)}`); continue; }
    sentence = sentence.replace(AVAILABLE_EXTRACT, 'our intelligence').replace(WORDS_BEFORE_OURS, (m) => (/^[A-Z]/.test(m) ? 'Our intelligence' : 'our intelligence'));
    if (ABOUT_NEWS_HALF.test(sentence)) sentence = sentence.replace(ABOUT_NEWS_HALF, '').replace(/^\p{Ll}/u, (c) => c.toUpperCase());
    if (ABOUT_NEWS_ONLY.test(sentence)) { problems.push(`taken out (says only that the news is limited): ${cut(sentence, 120)}`); continue; }
    const beforeLimited = sentence;
    // (30 Dec, Sneha's dashboard: "Based on limited news from our intelligence,
    // there is ..." left " from our intelligence, there is ..." with a space in
    // front, so the capital letter and the lead cut below did not work: the
    // space and comma left in front are taken off too)
    sentence = sentence.replace(LIMITED_NEWS, '').replace(/^[\s,]+/, '');
    // 15 Dec (TEST): "Based on limited news, the fastest-growing ..." left
    // "the fastest-growing ..." (small first letter), and "the answer is
    // based on limited news and should ..." left "is and should": a
    // sentence that starts small after the cut gets its capital back, and
    // one left broken ("is and", "are.") is taken out
    if (sentence !== beforeLimited) {
      sentence = sentence.replace(/^\p{Ll}/u, (c) => c.toUpperCase());
      if (/\b(?:is|are|was|were)\s*(?:and\b|[,.;]|$)/i.test(sentence.replace(/\s*\[\d+\]/g, ''))) { problems.push(`taken out (broken after "based on limited news" was cut): ${cut(sentence, 120)}`); continue; }
    }
    if (NEWS_LEAD.test(sentence)) sentence = sentence.replace(NEWS_LEAD, '').replace(/^\p{Ll}/u, (c) => c.toUpperCase());
    // 30 Dec (Sneha, "Any policy updates today?": "JSW Dulux Limited,
    // identified in the client profile as a paints and coatings competitor,
    // concerning ..."): "client profile" is our own word for the setup, not
    // something a user should read; the words about it are taken out
    if (CLIENT_PROFILE_WORDS.test(sentence)) {
      sentence = sentence.replace(CLIENT_PROFILE_LEAD, '').replace(CLIENT_PROFILE_CLAUSE, '').replace(/\s+,/g, ',').replace(/,\s*,/g, ',').replace(/,(\s*[.;])/g, '$1').replace(/^\p{Ll}/u, (c) => c.toUpperCase());
    }
    // 27 Nov (Sneha, Indonesia entry, fix 2): the AI copied a line of what
    // was not found into the answer, cut and with sources that are not its
    // own ("No news found for "Indonesia cosmetics market attractiveness
    // ... dist" [1][2][3]"). A sentence that starts like a line of that list
    // (its first LIMIT_START_WORDS words) is taken out: the list is shown
    // under the answer anyway.
    const startOf = (x) => String(x).toLowerCase().replace(/\[\d+\]/g, ' ').replace(/[^\p{L}\p{N}]+/gu, ' ').trim().split(' ').slice(0, LIMIT_START_WORDS).join(' ');
    if ((limits || []).some((l) => startOf(l).split(' ').length >= LIMIT_START_WORDS && startOf(sentence) === startOf(l))) {
      problems.push(`taken out (copies a line of what was not found): ${cut(sentence, 120)}`);
      continue;
    }
    if (NOT_ON_TOPIC.test(sentence)) { problems.push(`taken out (says it is not about the topic): ${cut(sentence, 120)}`); continue; }
    let own = [...sentence.matchAll(/\[(\d+)\]/g)].map((m) => Number(m[1]));
    const unknown = own.filter((n) => !book.item(n));
    if (unknown.length) {
      // v85 (Sneha, dbcheck #57 "what is operation soundarya"): the AI wrote
      // the NUMBER OF A FACT it was shown as a source number ("... soaps,
      // and oils [1][5][8]": facts 5 and 8, one news [1]), and the whole
      // sentence was taken out. A number that is not a source but is a
      // fact's number stands for that fact's sources; any other wrong number
      // is left out. The sentence is taken out only when no right source is
      // left (as before).
      const valid = own.filter((n) => book.item(n));
      // v87 (dbcheck #57 again: "... safety standards [2][3]", only fact
      // numbers, no right one): with no right source, a fact's number still
      // stands for its sources when the sentence is about that fact (its
      // words, as for a sentence without numbers)
      const named = [...new Set(own.filter((n) => !book.item(n)).map((n) => points[n - 1]).filter(Boolean))];
      const about = valid.length ? named : pointsFor(sentence, named);
      const fixed = sentence.replace(/\[(\d+)\]/g, (m, k) => {
        const n = Number(k);
        if (book.item(n)) return m;
        const p = points[n - 1];
        return p && about.includes(p) ? cites(sourcesFor(p, sentence)) : '';
      });
      const left = [...fixed.matchAll(/\[(\d+)\]/g)].map((m) => Number(m[1]));
      if (!left.length) { problems.push(`taken out (source numbers that do not exist: ${[...new Set(unknown)].join(', ')}): ${cut(sentence, 120)}`); continue; }
      problems.push(`source numbers that do not exist: ${[...new Set(unknown)].join(', ')} (a fact's number read as its sources, others left out): ${cut(sentence, 120)}`);
      sentence = tidyCites(fixed, Infinity);
      own = left;
    }
    const bareSentence = sentence.replace(/\[\d+\]/g, ' ').replace(/\s+/g, ' ');
    const rightly = withRightSources(sentence, book, points, new Set(fromPoints.filter((x) => x.near && bareSentence.includes(x.near)).flatMap((x) => x.sources)));
    if (rightly !== sentence) {
      problems.push(`source numbers put right (a point's number, or a news about something else): ${own.join(', ')} -> ${[...rightly.matchAll(/\[(\d+)\]/g)].map((m) => m[1]).join(', ')}: ${cut(sentence, 120)}`);
      sentence = rightly;
      own = [...sentence.matchAll(/\[(\d+)\]/g)].map((m) => Number(m[1]));
    }
    let ns = own;
    if (!ns.length) {
      const found = pointsFor(sentence, points);
      if (!found.length) { problems.push(`taken out (no point supports it): ${cut(sentence, 120)}`); continue; }
      // at most 6 source numbers after a sentence (the best points' first;
      // every source is still in the parts and the list below)
      ns = [...new Set(found.flatMap((p) => sourcesFor(p, sentence)))].slice(0, MAX_CITES).sort((a, b) => a - b);
      sentence = `${sentence.replace(/[.!?]+$/, '')} ${cites(ns)}.`;
    }
    let bad = numbersIn(sentence, ns, book, points, question);
    if (bad.length && OWN_COUNT.test(sentence)) {
      const without = sentence.replace(OWN_COUNT, '$1 ');
      if (!numbersIn(without, ns, book, points, question).length) { problems.push(`the count ${bad.join(', ')} is not in the sources, taken out of: ${cut(sentence, 120)}`); sentence = without; bad = []; }
    }
    if (bad.length) { problems.push(`taken out (the number ${bad.join(', ')} is not in its sources): ${cut(sentence, 120)}`); continue; }
    if (ownName && !usAsked && ownNameIn(sentence, ownName) && !ns.some((k) => { const it = book.item(k); return it && ownNameIn(`${it.title} ${it.text || ''}`, ownName); })) {
      // 23 Dec (q12 / q22 / q100 "latest funding rounds": the AI opened with
      // "No funding round was found for Asian Paints itself; the latest
      // rounds in the market include NxLite ..." and the WHOLE sentence went,
      // then the whole answer): when the sentence has parts (split at ";" or
      // at ", while / whereas / but"), only the parts naming the client go;
      // a part left (5+ words) is kept with the sentence's sources
      const trimmed = withoutOwnParts(sentence, ownName, ns);
      if (trimmed && !numbersIn(trimmed, ns, book, points, question).length) {
        problems.push(`the part naming ${ownName} was taken out (the question is not about us): ${cut(sentence, 120)}`);
        kept.push(fitCites(trimmed, book));
        continue;
      }
      problems.push(`taken out (names ${ownName}, but the question is not about us and its news does not name it): ${cut(sentence, 120)}`);
      continue;
    }
    kept.push(fitCites(sentence, book));
  }
  if (kept.length > 5) problems.push(`${kept.length} sentences: the first 5 kept`);
  const finalText = tidyCites(kept.slice(0, 5).join(' '));
  if (sentences.length === 1 && !kept.length) firstOut = true;
  // 27 Nov (dbcheck #49 on Hy4, halal deadline): the FIRST sentence (the
  // direct answer) was taken out, and the answer began "Other points say
  // ...". When the sentence that is now first points back to the one taken
  // out (it starts with a word like "Other", "It", "This", "However": a
  // small grammar set, BACK_WORDS), the AI answer is not used: code's answer
  // (the first point of each part) is, as when the whole check fails. A
  // first sentence taken out with the rest standing on its own ("The GCC
  // updated ...") still gives the AI answer without it.
  const leansBack = firstOut && kept.length > 0 && (BACK_WORDS.test(kept[0]) || ADDED_WORDS.test(kept[0]));
  if (leansBack) problems.push('the first sentence (the direct answer) was taken out and the next one leans on it, so the AI answer is not used');
  return { ok: kept.length > 0 && !leansBack, problems, text: finalText, first_out: firstOut };
}

// ── 6. The whole answer as text (markdown) ───────────────────────────────
// 26 Nov (DI tab): sources are shown as the signal itself (title — tab,
// date), never as an outside web link; the screen opens the signal in its
// tab. withSources = false gives the answer without the Sources block (the
// screen draws its own clickable list from answer_details.sources).
// 30 Dec (Sneha, answer layout): a section that is not a main part
// (Summary, Facts, Main groups ...) and has only ONE point left after the
// repeats were taken out showed as a heading with one random point. Its point
// goes into another such section of the answer (one without sub-headings);
// when there is none, the section is called "More details". Only the
// grouping changes: no point is taken out, main parts and tables stay as they are.
// 30 Dec (Sneha: "for frameworks questions, PESTLE, SWOT, risk, Five Forces,
// we do not need the point-wise paragraphs above the SWOT section, just the
// intro and Strengths, Weaknesses ..."): an answer with a framework list
// (its sub-headings are the parts of SWOT, PESTLE or Five Forces) or a risks
// list is the short answer and that list; the detail paragraphs (which
// told the list again) are not added
function frameworkOf(x) {
  if (!x || x.kind !== 'points') return null;
  const heads = new Set([...(x.points || []).map((p) => p.heading), ...(x.empty_headings || []), ...(x.cut_headings || [])].filter(Boolean).map((h) => String(h).toLowerCase()));
  if (heads.size < 2) return null;
  const { FRAMEWORKS } = require('./capabilityRegistry');
  return FRAMEWORKS.find((fw) => [...heads].filter((h) => fw.headings.some((fh) => fh.toLowerCase() === h)).length >= 2) || null;
}
const listOnlyAnswer = (sections) => (sections || []).some((x) => (x.kind === 'points' && x.title === SECTION_TITLES.analyse_risks && (x.points || []).length) || (!isMainPart(x) && frameworkOf(x)));
// "Our intelligence does not show / shows no ...", "There is no ... in our
// intelligence", "It is not clear from our intelligence" at the start of the answer
// (small grammar set; "shows that prices do not rise" is not one)
const NOT_THERE_FIRST = /^(?:no[,.]?\s+)?(?:(?:our|the)\s+intelligence\s+(?:currently\s+|so far\s+|also\s+)?(?:(?:does not|doesn['’]t|did not|do not)\s+(?:show|give|state|name|say|cover|hold|have|include|contain|provide|report|identify|specify|mention|confirm|list|quantify|disclose|yet|currently|directly)\b|has no\b|have no\b|cannot\b|(?:shows?|gives?|holds?|names?|contains?|includes?|reports?|finds?|provides?)\s+no\b)|there\s+(?:is|are)\s+no\b[^.;]*\bin\s+our\s+intelligence\b|it\s+is\s+not\s+clear\s+from\s+our\s+intelligence\b)/i;
const MORE_DETAILS_TITLE = ANSWER_TEXT.more_details_title || 'More details';
const KEY_DIFFERENCES_TITLE = ANSWER_TEXT.key_differences_title || 'Key differences';
function tidySections(sections) {
  const out = (sections || []).map((x) => (x && x.kind === 'points' ? { ...x, points: (x.points || []).slice() } : x));
  const plainPoints = (x) => x && x.kind === 'points' && !isMainPart(x) && !(x.empty_headings || []).length && !(x.cut_headings || []).length && !(x.points || []).some((p) => p.heading);
  // 30 Dec (Sneha, SWOT for Asian Paints showed under "Summary"): a section
  // whose sub-headings are the parts of a framework (SWOT, PESTLE, Five
  // Forces) is called by that framework's name
  out.forEach((x, i) => {
    if (!x || isMainPart(x)) return;
    const f = frameworkOf(x);
    if (f && x.title !== f.name) out[i] = { ...x, title: f.name };
  });
  const removed = new Set();
  out.forEach((x, i) => {
    if (!plainPoints(x) || x.points.length !== 1) return;
    const j = out.findIndex((y, k) => k !== i && !removed.has(k) && plainPoints(y));
    if (j >= 0) { out[j].points.push(x.points[0]); removed.add(i); } else out[i] = { ...x, title: MORE_DETAILS_TITLE };
  });
  return out.filter((x, i) => !removed.has(i));
}

function renderAnswer(summary, sections, confidence, limits, sources, withSources = true) {
  sections = tidySections(sections);
  const L = [summary, ''];
  const kindTag = (k) => (KIND_WORDS[k] ? ` _(${KIND_WORDS[k]})_` : '');
  for (const s of sections) {
    L.push(`### ${s.title}`);
    if (s.kind === 'list') for (const it of s.items) L.push(`- ${it.title} — ${[it.module_name, it.date || (it.custom ? null : 'no date'), it.impact ? `${it.impact} impact` : null].filter(Boolean).join(', ')} ${cites(it.sources)}`);
    if (s.kind === 'points') {
      const byHeading = new Map();
      for (const p of s.points) { const h = p.heading || ''; if (!byHeading.has(h)) byHeading.set(h, []); byHeading.get(h).push(p); }
      // 3 Dec (test dashboard, SWOT): a heading line right after a list was
      // read by the screen as the end of the last point ("... [8] **Weaknesses**"):
      // a heading always stands on its own, with an empty line before and after
      for (const [h, ps] of byHeading) {
        if (h) L.push('', `**${h}**`, '');
        for (const p of ps) L.push(`- ${p.level ? `[${p.level}] ` : ''}${p.text}${p.why ? ` — ${p.why}` : ''}${p.trend ? ` (${p.trend})` : ''}${kindTag(p.kind)} ${cites(p.sources)}`);
      }
      for (const h of s.empty_headings || []) L.push('', `**${h}**`, '', `- ${ANSWER_TEXT.no_news_for_heading}`);
      for (const h of s.cut_headings || []) L.push('', `**${h}**`, '', `- ${ANSWER_TEXT.heading_cut_off}`);
    }
    if (s.kind === 'table') {
      L.push(`| | ${s.sides.join(' | ')} |`, `|---|${s.sides.map(() => '---').join('|')}|`);
      const tableText = [...(s.sides || []), ...s.rows.flatMap((row) => row.cells.map((c) => c.text || ''))].join(' . ');
      for (const row of s.rows) L.push(`| ${row.by_code || s.sec_ranking || s.sec_numbers ? row.point : rowName(row.point, tableText)} | ${row.cells.map((c) => (c.text ? `${c.text.replace(/\|/g, '/')} ${cites(c.sources)}` : ANSWER_TEXT.no_news_cell)).join(' | ')} |`);
      // 30 Dec (Sneha, answer layout): the lines under a table had no heading and
      // read as loose text; they get a small heading of their own
      if ((s.differences || []).length) L.push('', `**${KEY_DIFFERENCES_TITLE}**`, '');
      for (const d of s.differences) L.push(`- ${d.text}${kindTag(d.kind)} ${cites(d.sources)}`);
      // 3 Dec: the notes of an SEC ranking (how the group was made, limits)
      for (const n of s.notes || []) L.push(`- ${n}`);
    }
    L.push('');
  }
  L.push(`**${ANSWER_TEXT.evidence_title}:** ${confidence.label}`);
  if (limits.length) { L.push('', `**${ANSWER_TEXT.limits_title}:**`); for (const l of limits) L.push(`- ${l}`); }
  if (sources.length && withSources) {
    L.push('', `**${ANSWER_TEXT.sources_title}:**`);
    // "[1] FORWARD OUTLOOK · Red Pantz ... — 2026-09-29" (the tab first, like the old cards)
    // (a client document has no date: none is written)
    for (const s of sources) L.push(`[${s.n}] ${String(s.module_name || '').toUpperCase()} · ${s.title}${s.module === 'custom' && !s.date ? '' : ` — ${s.date || 'no date'}`}`);
  }
  return L.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

// ── The step ─────────────────────────────────────────────────────────────
// 26 Nov (question bank): a search kept to the client's own company finds
// nothing (the data is news about the market); the AI read that limit as a
// fact ("Lumière has no news items, so it may be missing opportunities").
// It stays in the list the user sees, but is not given to the AI.
// 31 Dec (Sneha, "What does the Nerofix amalgamation mean for Asian Paints?": "no
// regulatory, operational, financial, technology, or reputation and ESG risks were
// found [1][2][3][4]" stood in the answer, with sources that say no such thing): the
// line "no risks found in our intelligence for: ..." stays under the answer; the AI
// gets it only for the headings the question itself names ("any cyber risks for us?")
function risksLineForAi(limits, question) {
  const asked = new Set(String(question || '').toLowerCase().match(/[a-z]{3,}/g) || []);
  return limits.flatMap((l) => {
    const m = String(l).match(NO_RISKS_LINE);
    if (!m) return [l];
    const heads = m[1].split(/\s*,\s*/).filter((h) => (h.toLowerCase().match(/[a-z]{3,}/g) || []).some((w) => w !== 'and' && asked.has(w)));
    return heads.length ? [`no risks found in our intelligence for: ${heads.join(', ')}`] : [];
  });
}
function aiLimits(limits, run, workflow, ownName, question = '') {
  limits = risksLineForAi(limits, question);
  if (!ownName) return limits;
  const ownQueries = ((workflow && workflow.tasks) || []).filter((t) => {
    if (!SEARCHES.includes(t.capability)) return false;
    const cs = (t.inputs && t.inputs.companies) || [];
    const r = run.results && run.results[t.task_id];
    return cs.length > 0 && cs.every((n) => workflowTools.sameCompany(ownName, n)) && r && r.output && !(r.output.items || []).length;
  }).map((t) => t.inputs.query).filter(Boolean);
  return limits.filter((l) => !ownQueries.some((q) => l.includes(`"${q}"`)) && !l.includes(`${ownName} (one side of the comparison)`));
}

// 27 Nov (DI tab, K, "Give me compliance requirement in singapore"): the
// list under the answer held every Singapore news found, the answer's own
// sources and unrelated ones (Adampak, Singtel, SGX) mixed. Closeness cannot
// part them (the Sudan IV news the answer uses scored 0.26, Adampak 0.29).
// Under an answer the AI wrote, the list is split: the news the answer cites
// first, then the other news found. Nothing is hidden. A list with all or
// none of its news cited stays one list.
function splitUsedList(sections, summary) {
  const cited = new Set([...String(summary || '').matchAll(/\[(\d+)\]/g)].map((m) => Number(m[1])));
  if (!cited.size) return sections;
  return sections.flatMap((s) => {
    if (s.kind !== 'list') return [s];
    const used = s.items.filter((it) => it.sources.some((n) => cited.has(n)));
    const other = s.items.filter((it) => !it.sources.some((n) => cited.has(n)));
    if (!used.length || !other.length) return [s];
    return [{ ...s, title: SECTION_TITLES.list_used, items: used }, { ...s, title: SECTION_TITLES.list_other, items: other }];
  });
}
// the AI's "does not cover" reason names the client, but the question is
// not about the client: it names neither the client nor its own business
// ("we", "our", "us" or the client's name in the question = about the client)
function readsClientIn(reason, question, understood) {
  const own = String((understood && understood.client && understood.client.company_name) || '').trim();
  if (!own || (understood && understood.about_own_business)) return false;
  const q = String(question || (understood && (understood.question_text || understood.question_typed)) || '');
  return ownNameIn(reason, own) && !questionAboutUs(q, own);
}
// 29 Dec (Sneha: "when someone asks for a trend or a comparison, the main
// thing is the trends and their points or the comparison table"): these
// parts are the answer itself, with what the paragraphs do not have (dates,
// source counts, trend or one-off, why, a side by side table). They are
// never shortened; a paragraph sentence that says them again is left out.
// Facts and Summary lists are plain points: those are shortened instead.
const MAIN_PARTS = new Set([SECTION_TITLES.identify_patterns, SECTION_TITLES.discover_opportunities, SECTION_TITLES.analyse_risks, SECTION_TITLES.identify_gaps]);
const isMainPart = (x) => x.kind === 'table' || (x.kind === 'points' && MAIN_PARTS.has(x.title));
// the text of the main parts: the comparison table cells (not the code row of
// news counts) and the points of the trends, opportunities, risks and gaps
// (29 Dec: with each point's why line, which the paragraphs also said again,
// and a trend's dates: "between 2026-04-01 and 2026-12-18" kept a paragraph that
// said a trend again)
// (30 Dec: with the table's column names and its notes, which the screen
// shows too: "Ranking basis" told the notes of the SEC ranking again)
const tableTextOf = (sections) => sections.filter(isMainPart).flatMap((x) => (x.kind === 'table'
  ? [...(x.sides || []), ...(x.notes || []), ...(x.rows || []).filter((r) => !r.by_code).map((r) => [r.point, ...(r.cells || []).map((c) => c.text)].join(' '))]
  : (x.points || []).map((p) => [p.text, p.why, p.trend].filter(Boolean).join(' ')))).join(' ');
// each main part on its own, with its sources (29 Dec: a detail sentence that
// says ONE row or point again, with the same sources, is left out)
// (30 Dec: a ranking row with the column names, "Revenue", which say what its amount is)
const mainPartsOf = (sections) => sections.filter(isMainPart).flatMap((x) => (x.kind === 'table'
  ? (x.rows || []).filter((r) => !r.by_code).map((r) => ({ text: [r.point, ...(r.cells || []).map((c) => c.text), ...(x.sec_ranking ? x.sides || [] : [])].join(' '), sources: [...new Set((r.cells || []).flatMap((c) => c.sources || []))] }))
  : (x.points || []).map((p) => ({ text: [p.text, p.why, p.trend].filter(Boolean).join(' '), sources: p.sources || [] }))));
function withoutSaidPoints(sections, summary) {
  const { saidAbove } = require('./detailedAnswer');
  const above = [String(summary || '')];
  const out = [];
  const keep = (list, title) => {
    let n = 0;
    const left = (list || []).filter((p) => {
      const t = p.why ? `${p.text} ${p.why}` : p.text;
      if (saidAbove(p.text, above.join(' '))) { n += 1; return false; }
      above.push(t);
      return true;
    });
    if (n) out.push({ n, title });
    return left;
  };
  const kept = sections.flatMap((x) => {
    if (x.kind === 'table') {
      for (const r of x.rows || []) above.push([r.point, ...(r.cells || []).map((c) => c.text)].join(' '));
      if (!(x.differences || []).length) return [x];
      return [{ ...x, differences: keep(x.differences, x.title || 'Comparison') }];
    }
    if (x.kind !== 'points' || (x.empty_headings || []).length || x.cut_headings) return [x];
    // 30 Dec (Sneha, SWOT for Asian Paints: every threat was already said in a
    // paragraph, so all its points were taken out and "Threats" was gone): a
    // section with sub-headings (SWOT, PESTLE, Five Forces ...) is never
    // shortened, so no part of it goes missing (like the main parts below)
    if ((x.points || []).some((p) => p.heading)) { for (const p of x.points) above.push(p.why ? `${p.text} ${p.why}` : p.text); return [x]; }
    // a main part (trends, opportunities, risks, gaps) is never shortened; the lists after it do not repeat it
    if (isMainPart(x)) { for (const p of x.points || []) above.push(p.why ? `${p.text} ${p.why}` : p.text); return [x]; }
    const points = keep(x.points, x.title);
    return points.length ? [{ ...x, points }] : [];
  });
  return { sections: kept, out };
}
async function generateAnswer(run, workflow, understood, request, options = {}) {
  const book = sourceBook(run);
  // 3 Dec: an SEC ranking (only when Step 9 made one) is numbered first and shown first
  // 31 Dec: or a ranking from the uploaded reports, shown the same way
  const ranking = secRankingSection(run, book) || reportRankingSection(run, book);
  const fromReports = Boolean(ranking && ranking.report_ranking);
  // 3 Dec: charts from the stored 10-K numbers (none without them)
  const charts = chartsOf(run, book, fromReports ? null : ranking, understood && (understood.question_text || understood.question_typed));
  if (fromReports) { const c = reportRankingChart(run, book); if (c) charts.unshift(c); }
  let sections = withoutSameNumbers(buildSections(run, workflow, book), run);
  if (ranking) sections.unshift(ranking);
  const hasContent = (x) => (x.points || x.rows || x.items || []).length > 0;
  let named = !sections.some(hasContent) ? namedLists(run, workflow, book) : [];
  if (!named.length && !sections.some(hasContent)) named = closestLists(run, workflow, book);
  if (named.length) sections = named;
  const evidence = evidenceOf(run, workflow);
  // the named news is real but no point was checked: "some evidence"
  let confidence = named.length ? { level: 'some', label: ANSWER_TEXT.confidence.some } : confidenceOf(evidence, sections);
  // a ranking rests on the companies' own filings, not on news
  // (companies named in the question: only when that table has all of them)
  if (ranking && (fromReports ? !run.report_ranking.named || run.report_ranking.whole : confidence.level !== 'good')) confidence = { level: 'good', label: fromReports ? ANSWER_TEXT.report_ranking_confidence : SEC_TEXT.ranking_confidence };
  // 27 Nov (Sneha, fix 4): "No news found for "Lumière business risks
  // Indonesia"" was shown in 4 answers: the data is news about the market,
  // a search for the client's own name finds nothing, and the user read it
  // as a failure. Such a line is not shown (kept in check.hidden_limits).
  const ownNameA = understood && understood.client && understood.client.company_name;
  const allLimits = limitsOf(run, evidence);
  const ownSearch = (l) => { const m = String(l).match(/^No news found for "(.*)"/); return Boolean(m && ownNameA && ownNameIn(m[1], ownNameA)); };
  const limits = joinedRiskLimits(allLimits.filter((l) => !ownSearch(l)), sections);
  const points = pointsForAi(sections);
  let nothing = confidence.level === 'not_enough' || !points.length;
  // a list of the newest / highest-impact news (exact read) is answered by
  // code alone; a list found by meaning for a topic ("what did our
  // competitors launch") gets the short AI answer on top (25 Nov: the plain
  // list mixed launches with lawsuits and the user had to read all 20)
  // 15 Dec (Sneha: "every answer detailed"): with the detailed answer on, a
  // plain list ("Latest updates on Birla Opus") gets the AI answer on top
  // too (the news list stays as the Key Signals); off = as before
  const detailedOn = options.detailed != null ? Boolean(options.detailed) : DETAILED_ANSWER_ON;
  // 22 Dec (Govind review #9 / #12, "Where is Ingevity U.K. Ltd based?",
  // "Essar Ports Ltd"): news naming the company (or very close news) was
  // found, but no checked point, and the user read "I could not write a
  // checked summary" over a bare list. With the detailed answer on, the AI
  // writes the answer from that news too (the same checks, covers_question,
  // asked again once); off = as before (code's list only)
  const onlyLists = (named.length > 0 && !detailedOn) || (!detailedOn && sections.length > 0 && sections.every((s) => s.kind === 'list' && s.from !== 'retrieve_data'));
  const question = (understood && (understood.question_typed || understood.question_text)) || (request && request.original_query) || '';
  const check = { passed: null, problems: [] };
  if (allLimits.some(ownSearch)) check.hidden_limits = allLimits.filter(ownSearch);
  let aiCalls = 0;
  const foundNews = Object.keys((run && run.sources) || {}).length > 0;
  let summary = codeSummary(sections, nothing, foundNews, named.length > 0 && named[0].from === 'closest' ? 'closest' : named.length > 0);
  if (ranking && !nothing) summary = fromReports ? reportRankingSentence(ranking, run) : secRankingSentence(ranking, run);
  const gap = nothing ? datesGap(run, workflow) : null;
  if (gap) summary = ANSWER_TEXT.nothing_in_dates.replace('{from}', dayText(gap.from)).replace('{to}', dayText(gap.to)).replace('{newest}', dayText(gap.newest));
  // 21 Dec (Govind's review #2): the industry asked is the subject of no news
  const noIndustry = nothing && !gap ? industryGap(run, workflow) : null;
  if (noIndustry) {
    // "Your news covers the X industry" only when an INDUSTRY was asked; a
    // product or a word missing inside the client's own industry ("graphene
    // paint") gets the plain sentence
    const own = understood && understood.client && understood.client.industry;
    summary = (own && noIndustry.industry ? ANSWER_TEXT.nothing_on_industry.replace('{own}', own) : ANSWER_TEXT.nothing_on_industry_plain).replace('{industry}', noIndustry.names.join(', '));
  }
  // 23 Dec (Sneha, playground 23:50: "what are our competitors doing?" ->
  // all 3 searches "took longer than 20 s", and the user read "I could not
  // find news in your data"): when EVERY search failed (none came back, not
  // "came back empty"), the answer says the search did not finish and asks
  // to try again, never that the data has no news
  const searches = ((workflow && workflow.tasks) || []).filter((t) => ['retrieve_data', 'structured_search'].includes(t.capability));
  const searchFailed = nothing && searches.length > 0 && searches.every((t) => { const r = run.results && run.results[t.task_id || t.id]; return r && r.status === 'failed'; });
  if (searchFailed) summary = ANSWER_TEXT.search_failed;
  let summaryBy = 'code';
  let notCovered = false;
  let fallback = null;   // a first answer that lost only its first sentence, kept in case the second one fails

  // the AI writes only the short answer, when there is something to say
  // and the points are not a plain list
  const callsLeft = options.aiCalls != null ? options.aiCalls
    : run.ai ? Math.min(2, Math.max(0, run.ai.budget - run.ai.used) + (run.ai.kept_for_answer || 0)) : 1;
  // 3 Dec: a ranking with nothing else to say: code's sentence, no AI call
  const rankingOnly = Boolean(ranking) && !sections.some((x) => x !== ranking && hasContent(x));
  if (!nothing && !onlyLists && !rankingOnly && callsLeft > 0) {
    // 15 Dec: the detailed answer (DR_DETAILED_ANSWER=on); its prompt missing
    // or off -> the answer exactly as before
    let detailed = detailedOn;
    let template = null;
    if (detailed) {
      template = await workflowTools.readPromptText(DETAILED_ANSWER_PROMPT_ID);
      if (!template) { detailed = false; check.problems.push(`the prompt ${DETAILED_ANSWER_PROMPT_ID} is missing or off: the short answer is written`); }
    }
    if (!template) template = await workflowTools.readPromptText(ANSWER_PROMPT_ID);
    if (!template) {
      check.problems.push(`the prompt ${ANSWER_PROMPT_ID} is missing or switched off in the prompts table`);
    } else {
      const u = understood || {};
      const c = u.client || {};
      const vars = {
        client: c.company_name ? `${c.company_name}${c.industry ? ` (${c.industry} industry)` : ''}` : 'the client',
        // (31 Dec: a place the AI had to explain: "South India means Karnataka, ...")
        question: `${question}${run.areas ? require('./placeParts').areaNote(run.areas) : ''}`, today: new Date().toISOString().slice(0, 10),
        points: points.map((p) => (detailed && p.cells ? `[${p.code}] (${p.kind}) ${rowForAi(p)}`
          : `[${p.code}] (${p.kind}) ${detailed ? require('./detailedAnswer').pointText(p, book) : cut(p.text, 400)} ${cites(p.sources)}`)).join('\n'),
        confidence: { good: 'good evidence', some: 'some evidence', not_enough: 'not enough evidence' }[confidence.level],
        // 3 Dec (seccheck #15): the ranking's own notes ("Not in our SEC data:
        // Shiseido ...") go to the AI too, so it does not rank companies the
        // table could not rank from figures of other kinds (a quarter in yen)
        limits: [...aiLimits(limits, run, workflow, c.company_name, question), ...(ranking ? ranking.notes.map((n) => `${fromReports ? 'Ranking' : 'SEC ranking'} table: ${String(n).replace(/\.$/, '')}`) : [])].join('. ') || 'nothing',
      };
      const messages = [{ role: 'user', content: workflowTools.fillVars(template, vars) }];
      for (let k = 0; k < callsLeft && k < 2; k++) {
        aiCalls += 1;
        let reply;
        try {
          reply = await workflowTools.callAiText(messages, { temperature: k === 0 ? 0 : 0.3, max_tokens: detailed ? DETAILED_MAX_TOKENS : 500, timeout: detailed ? DETAILED_TIMEOUT_MS : 40000, maxRetries: 2 });
        } catch (err) {
          check.problems.push(`AI call failed: ${cut(err.message, 150)}`);
          break;
        }
        let parsed = workflowTools.readReplyText(reply);
        let text = parsed && typeof parsed.answer === 'string' ? parsed.answer : null;
        // 25 Dec (opp1 run: a long answer about 20 leads was cut off at the
        // length limit, the JSON never closed, both tries were thrown away
        // and the user got the plain list): the answer is read up to its last
        // whole sentence; every check below still runs on it
        if (!text) {
          const cutOff = salvageAnswer(reply);
          if (cutOff) { parsed = cutOff; text = cutOff.answer; check.problems.push(cutOff.cut_off ? 'the reply was cut off: the answer was read up to its last whole sentence' : 'the reply was not clean JSON (line breaks inside the answer): the answer text was read from it'); }
        }
        if (!text) { check.problems.push(`reply not readable: ${cut(reply, 200)}`); continue; }   // asked again only if a call is left
        // 22 Dec (baseline q88 "cement industry news" answered from the
        // chairman's letter of an annual report, saying itself "this is not a
        // cement-industry update"): the answer prompt says whether the points
        // cover the question (covers_question yes / partly / no). "no" = the
        // honest "the news does not answer this" message, never an answer
        // built from news about something else. No field (an older prompt)
        // or yes / partly = exactly as before.
        if (String(parsed.covers_question || '').trim().toLowerCase() === 'no') {
          // 29 Dec (Govind slide 22, "Whats Surventis 2030 targets?": 8 right
          // facts about Surventis, and the AI said "The news does not cover
          // Surventis 2030 targets for Asian Paints ... the points are only
          // about Surventis"): the AI read the client into a question about
          // another company. A "no" whose reason names the client, when the
          // question neither names the client nor asks about its own business,
          // is that misreading: it is not taken (asked once more if a call is
          // left, else code's own short answer from the points)
          if (readsClientIn(text, question, u)) {
            check.problems.push(`the AI said the news does not cover the question because it is not about ${c.company_name}, which the question does not ask: not taken (${cut(text, 200)})`);
            continue;
          }
          notCovered = true;
          check.not_covered = cut(text, 300);
          break;
        }
        const res = checkSummary(text, book, points, question, understood && understood.client && understood.client.company_name, limits);
        check.problems.push(...res.problems);
        if (res.problems.length) check.ai_text = cut(text, 600);
        // 15 Dec (detailed only): a "nothing important was missing" sentence is taken out
        if (res.ok && detailed) { const da = require('./detailedAnswer'); const t2 = da.withoutNoGapLines(res.text); if (t2 !== res.text) { check.problems.push('taken out: a "nothing important was missing" sentence'); if (t2) res.text = t2; } }
        // 24 Dec: a summary sentence (not the first) that says itself it is not what was asked is taken out
        if (res.ok) { const off = require('./detailedAnswer').withoutOffQuestion(res.text, question); if (off.out.length && off.text) { check.problems.push(...off.out.map((x) => `taken out (it says itself it is not what was asked): ${cut(x, 120)}`)); res.text = off.text; } }
        if (res.ok) { summary = res.text; summaryBy = 'ai'; check.passed = true; } else { check.passed = false; }
        // 22 Dec: the answer failed the check and an AI call is left -> asked
        // once more with the problems found (the fix prompt); the second
        // answer goes through the same check, and fails -> code's answer
        // 22 Dec (Govind review #10, q22 / q12): the FIRST sentence (the
        // direct answer) was taken out and the rest was shown, opening with
        // "Private equity buyers were also active ...". That is asked again
        // too; if the second answer fails, the first one (without its first
        // sentence) is shown, exactly as before.
        const lostDirect = res.ok && res.first_out;
        if ((!res.ok || lostDirect) && k + 1 < Math.min(callsLeft, 2)) {
          if (lostDirect) {
            fallback = { text: res.text, details: parsed.details };
            check.passed = false;   // not final yet: the fallback below sets it back if the second answer is not better
            res.problems.push('the first sentence (the direct answer) was taken out, so the answer has no first sentence that answers the question');
          }
          const fixTemplate = await workflowTools.readPromptText(ANSWER_FIX_PROMPT_ID);
          if (fixTemplate) {
            messages.push({ role: 'assistant', content: String(reply) });
            messages.push({ role: 'user', content: workflowTools.fillVars(fixTemplate, { problems: res.problems.map((x) => `- ${cut(x, 220)}`).join('\n') }) });
          }
          check.asked_again = fixTemplate ? 'with the problems found' : `the prompt ${ANSWER_FIX_PROMPT_ID} is missing or off: the same prompt again`;
          continue;
        }
        // 15 Dec: the detail paragraphs, each with the same check; a failed
        // one is left out, the direct answer stays
        if (res.ok && detailed && Array.isArray(parsed.details)) {
          const ownName = understood && understood.client && understood.client.company_name;
          const shown = sections.filter((x) => x.kind !== 'list').flatMap((x) => [...(x.points || []).map((p) => p.text), ...(x.differences || []).map((d) => d.text), ...(x.rows || []).flatMap((r) => r.cells.map((cl) => cl.text).filter(Boolean))]);
          const more = require('./detailedAnswer').checkDetails(parsed.details, (t) => checkSummary(t, book, points, question, ownName, limits), summary, shown, question, tableTextOf(sections), mainPartsOf(sections));
          check.problems.push(...more.problems);
          if (more.paragraphs.length && listOnlyAnswer(sections)) check.problems.push(`detail paragraphs not added (${more.paragraphs.length}): a framework or risks answer is the short answer and its list only`);
          else if (more.paragraphs.length) { summary = [summary, ...more.paragraphs].join('\n\n'); check.detail_paragraphs = more.paragraphs.length; }
        }
        break;   // a readable answer: done (one that failed the check was asked again above while a call was left)
      }
      // the second answer failed (or could not be had): the first one,
      // without its first sentence, exactly as it was shown before 22 Dec
      if (fallback && !notCovered && !(summaryBy === 'ai' && check.passed)) {
        summary = fallback.text; summaryBy = 'ai'; check.passed = true;
        check.asked_again_result = 'the second answer failed: the first one is shown without its first sentence';
        if (detailed && Array.isArray(fallback.details)) {
          const ownName = understood && understood.client && understood.client.company_name;
          const shown = sections.filter((x) => x.kind !== 'list').flatMap((x) => [...(x.points || []).map((p) => p.text), ...(x.differences || []).map((d) => d.text), ...(x.rows || []).flatMap((r) => r.cells.map((cl) => cl.text).filter(Boolean))]);
          const more = require('./detailedAnswer').checkDetails(fallback.details, (t) => checkSummary(t, book, points, question, ownName, limits), summary, shown, question, tableTextOf(sections), mainPartsOf(sections));
          check.problems.push(...more.problems);
          if (more.paragraphs.length && listOnlyAnswer(sections)) check.problems.push(`detail paragraphs not added (${more.paragraphs.length}): a framework or risks answer is the short answer and its list only`);
          else if (more.paragraphs.length) { summary = [summary, ...more.paragraphs].join('\n\n'); check.detail_paragraphs = more.paragraphs.length; }
        }
      }
    }
  }
  if (notCovered) {
    nothing = true;
    summary = ANSWER_TEXT.nothing_answers;
    summaryBy = 'code';
    confidence = { level: 'not_enough', label: ANSWER_TEXT.confidence.not_enough };
    check.problems.push('the AI said the news found does not cover the question: the honest message is shown');
  }
  // 31 Dec (Sneha, competitors in South India: "Our intelligence shows no competitor-
  // specific South India activity ..." over "Good evidence: several sources support the
  // main points"): an answer whose first sentence says our intelligence does not have
  // what was asked never says "Good evidence"
  if (summaryBy === 'ai' && !ranking && confidence.level === 'good' && NOT_THERE_FIRST.test(summary)) {
    confidence = { level: 'some', label: ANSWER_TEXT.confidence.partly || ANSWER_TEXT.confidence.some };
    check.evidence_lowered = 'the first sentence says our intelligence does not have what was asked';
  }
  if (summaryBy === 'ai') sections = splitUsedList(sections, summary);
  // 29 Dec (Govind slide 22, "Repetitive Information"; Sneha: "we have not
  // just facts, we have summary, comparison, trends, opportunities ... in any
  // of them this repetition should not come"): under an answer the AI wrote,
  // every list of points (Facts, Summary, Trends, Opportunities, Risks, the
  // lines under a comparison table) keeps only the points not already given
  // by the answer or by a part above it; a list with nothing left is not shown.
  // Tables and news lists are never shortened.
  if (summaryBy === 'ai') {
    const left = withoutSaidPoints(sections, summary);
    if (left.out.length) { sections = left.sections; check.problems.push(`left out, already given above: ${left.out.map((o) => `${o.n} in ${o.title}`).join(', ')}`); }
  }
  // 15 Dec (Sneha): a chart from the numbers in the client's OWN documents
  // (docCharts.js; off unless DR_DOC_CHARTS=on). Added after the SEC charts,
  // only when there is room; the SEC charts are never changed. 1 AI call,
  // only from what is left of this question's AI calls.
  if (!nothing && !fromReports && charts.length < CHART_MAX) {
    const docLeft = options.aiCalls != null ? options.aiCalls - aiCalls
      : run.ai ? Math.max(0, run.ai.budget - run.ai.used) + (run.ai.kept_for_answer || 0) - aiCalls : 0;
    try {
      const made = await require('./docCharts').docCharts({
        run, understood, question, points, book, callsLeft: docLeft, on: options.docCharts,
        ask: workflowTools.callAiText, readReply: workflowTools.readReplyText, prompt: workflowTools.readPromptText, fill: workflowTools.fillVars,
      });
      aiCalls += made.ai_calls;
      if (made.notes.length) check.doc_chart = made.notes;
      for (const c of made.charts) if (charts.length < CHART_MAX) charts.push(c);
    } catch (err) {
      check.doc_chart = [`document chart failed: ${cut(err.message, 150)}`];   // never breaks the answer
    }
  }
  // the sources really used, in their order
  const usedNums = new Set([...summary.matchAll(/\[(\d+)\]/g)].map((m) => Number(m[1])));
  for (const s of sections) for (const x of [...(s.points || []), ...(s.items || []), ...(s.differences || []), ...(s.rows || []).flatMap((r) => r.cells)]) (x.sources || []).forEach((n) => usedNums.add(n));
  const sources = book.list.filter((s) => usedNums.has(s.n));
  // 27 Nov (Sneha, Shiseido "loyalty points offer", fix 2): the screen showed
  // the same news three times: "News used in the answer", "Other news found"
  // and the Key Signals list (all 20; the answer used 2). Under an answer the
  // AI wrote, the screen's Key Signals are the news the answer cites (and
  // the news of its other parts); the rest of the list is other_sources (the
  // screen shows it as one closed line), and the body has no list. An
  // answer by code (a list asked for: "latest policy news in the UK") keeps
  // its list as before. The saved answer text keeps everything (nothing
  // hidden). Not by the goal the AI guessed (v74: "Shiseido loyalty points
  // offer" was guessed a list question and kept all 20).
  const listOnScreen = summaryBy !== 'ai';
  const screenNums = new Set([...summary.matchAll(/\[(\d+)\]/g)].map((m) => Number(m[1])));
  for (const c of charts) c.sources.forEach((n) => screenNums.add(n));
  for (const s of sections) {
    if (s.kind === 'list' && !listOnScreen) continue;
    for (const x of [...(s.points || []), ...(s.items || []), ...(s.differences || []), ...(s.rows || []).flatMap((r) => r.cells)]) (x.sources || []).forEach((n) => screenNums.add(n));
  }
  const listAsked = LIST_ASKED.test(String(question || ''));
  const keySources = listOnScreen || listAsked ? [...sources] : sources.filter((x) => screenNums.has(x.n));
  const otherSources = listOnScreen || listAsked ? [] : sources.filter((x) => !screenNums.has(x.n));
  // a list asked for by the user: newest first
  if (listAsked && !listOnScreen) keySources.sort((a, b) => String(b.date || '').localeCompare(String(a.date || '')) || a.n - b.n);
  // v76 (Sneha): an answer by code ("latest policy news in the UK") showed
  // its 19 news twice, as "News found" and as the Key Signals rows. The
  // Key Signals rows hold every one of them (clickable), so the screen
  // never shows a list section; the saved answer text keeps it.
  const screenSections = sections.filter((x) => x.kind !== 'list');

  // v81 (Sneha, "list recent news about loreal", 3): the Key Signals read
  // [1]…[8], [13], [18]: numbers were given to all news found, the screen
  // shows the ones used. The news are numbered again: the Key Signals
  // [1]…[k] with no gap, the other news after them; every [n] follows.
  const order = [...keySources, ...otherSources];
  const newN = new Map(order.map((x, k) => [x.n, k + 1]));
  const re = (n) => newN.get(n) || n;
  const reText = (t) => String(t).replace(/\[(\d+)\]/g, (m, n) => (newN.has(Number(n)) ? `[${re(Number(n))}]` : m));
  const reNums = (ns) => (ns || []).map(re).sort((a, b) => a - b);
  summary = reText(summary);
  for (const sec of sections) {
    for (const x of [...(sec.points || []), ...(sec.items || []), ...(sec.differences || [])]) x.sources = reNums(x.sources);
    for (const row of sec.rows || []) for (const c of row.cells) c.sources = reNums(c.sources);
  }
  for (const c of charts) c.sources = reNums(c.sources);
  for (const x of order) x.n = re(x.n);
  sources.sort((a, b) => a.n - b.n);
  keySources.sort((a, b) => a.n - b.n);
  otherSources.sort((a, b) => a.n - b.n);
  if (listAsked) check.list_asked = true;
  // 31 Dec (Sneha, "How much is Birla Opus investing?": "Good evidence: several sources
  // support the main points" over ONE source): the label never says more than the sources
  // on the screen (a label that already says more, "answers only a part", stays)
  if (!nothing && !ranking && keySources.length === 1 && [ANSWER_TEXT.confidence.good, ANSWER_TEXT.confidence.some].includes(confidence.label)) {
    const document = ['custom', 'sec'].includes(keySources[0].module);
    if (confidence.level === 'good' && !document) check.evidence_lowered = 'the whole answer rests on one source';
    confidence = confidence.level === 'good' && document ? { level: 'good', label: ANSWER_TEXT.confidence.one_document || confidence.label }
      : { level: 'some', label: ANSWER_TEXT.confidence.one_source || ANSWER_TEXT.confidence.some };
  }
  // v81 (Sneha, "any news on kanufresh?", 2): an answer by code said "Here
  // is the 1 news item ..." and nothing else (its list is the Key Signals
  // rows, titles only). A list of up to CODE_LIST_TEXT_MAX news shows each
  // news' own short summary, word for word from the news (no AI).
  let screenSummary = summary;
  if (summaryBy !== 'ai' && !nothing) {
    const items = sections.filter((x) => x.kind === 'list').flatMap((x) => x.items);
    if (items.length && items.length <= CODE_LIST_TEXT_MAX && items.some((it) => it.text)) {
      screenSummary = [summary, ...items.map((it) => `**${it.title}** (${it.date || 'no date'})${it.text ? `: ${String(it.text).trim()}` : ''} ${cites(it.sources)}`)].join('\n\n');
    }
  }
  const status = nothing ? 'nothing_found' : 'answered';
  // 22 Dec (Govind review #11, "The user need not know which step etc."):
  // the answer the user reads does not list our own steps ("The facts step
  // found nothing to report") or our own search words ("No news found for
  // "Tesla quarterly results release date figures""). They stay in
  // answer_details.hidden_limits and check.hidden_limits for the logs.
  const notInternal = limits.filter((l) => !INTERNAL_LIMIT.test(String(l)));
  if (notInternal.length !== limits.length) check.hidden_limits = [...(check.hidden_limits || []), ...limits.filter((l) => INTERNAL_LIMIT.test(String(l)))];
  // 28 Dec (Sneha, dashboard: the note stood under "Not found or not done:",
  // as if something failed): the outside-industry note is a line of its own
  // under the short answer, never a limit
  const outside = nothing ? null : outsideIndustryNote(run, workflow, understood);
  // 30 Dec (Sneha: "if no today's is available, first mention there is no
  // today, the latest available is that date, and show those"): when a
  // one-day search was moved to the newest day with news, that line is
  // written FIRST, above the answer, on every tab, and not again under
  // "Not found or not done:"
  const movedTo = Object.values(run.results || {}).map((r) => r && r.output && r.output.moved_to_newest).find(Boolean);
  const movedLine = !nothing && movedTo ? ANSWER_TEXT.moved_to_newest.replace('{asked}', dayText(movedTo.asked)).replace('{newest}', dayText(movedTo.newest)) : null;
  // 30 Dec (Sneha, PESTLE: "Nothing found in our intelligence for Economic"
  // stood under the Economic heading AND again under "Not found or not done:"):
  // a heading that already says it on screen is not listed again
  const saidUnderHeading = new Set(sections.flatMap((x) => x.empty_headings || []).map((h) => `Nothing found in our intelligence for ${String(h).replace(/^[\w ]{1,20}: /, '')}`));
  const shownLimits = notInternal.filter((l) => l !== movedLine && !saidUnderHeading.has(l));
  const withNote = (s) => `${movedLine ? `_${movedLine}_\n\n` : ''}${outside ? `${s}\n\n_${outside}_` : s}`;
  const answerText = nothing
    ? renderAnswer(summary, [], confidence, shownLimits, [])
    : renderAnswer(withNote(summary), sections, confidence, shownLimits, sources);
  // the answer for the screen: no Sources block, and every source number a
  // link the screen opens as that signal ("[2]" -> "[[2]](#source-2)")
  const body = (nothing ? answerText : renderAnswer(withNote(screenSummary), screenSections, confidence, shownLimits, keySources, false))
    .replace(/\[(\d+)\](?!\()/g, (m, n) => (keySources.some((x) => x.n === Number(n)) ? `[[${n}]](#source-${n})` : m));
  // 3 Dec: each chart drawn as a PNG picture (base64) for the reply; the
  // drawing tools are loaded only when there is a chart (never otherwise)
  if (!nothing && charts.length) {
    try {
      const drawn = await require('./chartImage').drawCharts(charts);
      if (drawn.length) { check.chart_problems = drawn; console.warn(`[DynamicRAG] ${drawn.join(' | ')}`); }
    } catch (err) {
      check.chart_problems = [`the charts could not be drawn (${String(err.message).slice(0, 120)}); their numbers are still in the answer`];
      for (const c of charts) c.image_error = String(err.message).slice(0, 200);
      console.warn(`[DynamicRAG] ${check.chart_problems[0]}`);
    }
  }
  const out = {
    status, answer_text: answerText, body, summary, summary_by: summaryBy,
    sections: nothing ? [] : sections, confidence, limits: shownLimits, sources: nothing ? [] : keySources,
    ...(outside ? { outside_industry_note: outside } : {}),
    other_sources: nothing ? [] : otherSources,
    ai_calls: aiCalls, check,
    // 22 Dec (review #11): our own steps / search words, kept out of the shown limits
    ...(notInternal.length !== limits.length ? { hidden_limits: limits.filter((l) => !notInternal.includes(l)) } : {}),
    // 3 Dec: only when a chart was made (else the answer is exactly as before)
    ...(!nothing && charts.length ? { charts } : {}),
  };
  if (options.save !== false && request && request.conversation_id) out.saved = await saveAnswer(request, status, answerText, out);
  return out;
}

// Every reply of the chat (an answer, a reject, a question back, a refused
// plan) is saved as the assistant message of the question. A save that
// fails never breaks the reply (recorded).
async function saveAnswer(request, status, content, payload) {
  try {
    await saveRow({
      request_id: request.request_id, conversation_id: request.conversation_id,
      client_id: request.client_id, user_id: request.user_id,
      role: 'assistant', content, payload: {
        status, ...(payload && typeof payload === 'object' ? payload : {}),
        // 11 Dec, Step 4 (only with DR_FOLLOW_UPS=on, else never set): what
        // this turn was about, read by the next question of the chat, and
        // the full question a follow-up was answered as
        ...(request.turn ? { turn: request.turn } : {}),
        ...(request.answered_as ? { answered_as: request.answered_as } : {}),
      },
    });
    return true;
  } catch (err) {
    console.log(`[DynamicRAG] saving the answer failed: ${err.message}`);
    return false;
  }
}

module.exports = {
  listOnlyAnswer, frameworkOf,
  pointText, reasonText, ideasWithShownGaps, withoutRepeatedPoints, joinedRiskLimits, sameIdea, rowName, NAME_FORMS,
  joinTables, bestCites, risksLineForAi, NOT_THERE_FIRST, comparesNothing, comparisonLeftOut, outsideIndustryNote, generateAnswer, saveAnswer, useSaver, checkSummary, sourceBook, codeSummary, chartsOf, renderAnswer, limitsOf, secNumberTable, numbersIn, cutAtSentence, withoutOwnParts, whyText, salvageAnswer, readsClientIn, withoutSaidPoints, tableTextOf, mainPartsOf };
