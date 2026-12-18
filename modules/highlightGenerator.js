/**
 * modules/highlightGenerator.js
 * Makes ONE highlight (2-3 short paragraphs) per client + module
 * and saves it in public.daily_highlights.
 */
const { createClient } = require('@supabase/supabase-js');
const { callLLM } = require('./llmClient');

const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY);

const POLICY_MODULE_ID          = '777a2b2e-8bb2-44ef-a4f2-1c0c1e03b960';
const MARKET_DYNAMICS_MODULE_ID = '55c5ee19-bfca-468b-81b3-b89ca4f303c8';
const FORWARD_OUTLOOK_MODULE_ID = '2eb989fd-0ea0-4320-b73a-f7eb8b970473';
const SUSTAINABILITY_MODULE_ID  = 'ab5dc719-9d19-4e17-af80-5f7179d4e827';   // NEW: Sustainability Intelligence
const COMPETITIVE_MODULE_ID     = '5e953748-931d-4212-99e9-08c9a050cfef';   // NEW: Competitive Intelligence
const VOICE_OF_MARKET_MODULE_ID = 'aadd18e1-7401-4e84-ac3c-9e9cfcc538f4';   // NEW: Voice of Market (expert posts)

const MODULE_CONFIG = {
  [POLICY_MODULE_ID]: {
    label: 'Policy & Risk Monitor',
    table: 'policy_signals',
    columns: 'id, signal_title, category, impact_level, country, summary, created_at, source_published_date',
    tagField: 'category',
    dateField: 'source_published_date',
  },
  [MARKET_DYNAMICS_MODULE_ID]: {
    label: 'Market Dynamics',
    table: 'market_dynamics_signals',
    columns: 'id, insight_id, signal_title, category, organization, country, summary, created_at, published_date',
    tagField: 'category',
    dateField: 'published_date',
  },
  [FORWARD_OUTLOOK_MODULE_ID]: {
    label: 'Forward Outlook',
    table: 'trend_signals',
    columns: 'id, signal_title, sector, organization, horizon_estimate, summary, created_at, source_published_date',
    tagField: 'sector',
    dateField: 'source_published_date',
  },
  // NEW: Sustainability Intelligence (same columns as Policy, its own table)
  [SUSTAINABILITY_MODULE_ID]: {
    label: 'Sustainability Intelligence',
    table: 'sustainability_signals',
    columns: 'id, signal_title, category, impact_level, country, summary, created_at, source_published_date',
    tagField: 'category',
    dateField: 'source_published_date',
  },
  // NEW: Competitive Intelligence. One row = one competitor change card, read from the
  // same view the CI tab shows (only verified cards), dated like the tab (last signal).
  [COMPETITIVE_MODULE_ID]: {
    label: 'Competitive Intelligence',
    table: 'competitor_changes_live',
    tagField: 'category',
    dateField: 'last_signal_at',
  },
  // NEW: Voice of Market. One row = one PUBLISHED expert post. No AI text for this tab:
  // the experts' own words are kept; the page and the email show the posts themselves
  // (title + category + first sentence). The posts of the newest publish day are used.
  [VOICE_OF_MARKET_MODULE_ID]: {
    label: 'Voice of Market',
    table: 'vom_posts',
    titleField: 'title',
    tagField: 'category_name',
    dateField: 'published_at',
    onlyStatus: 'published',
    noAiText: true,
  },
};

// ── Sentences ──────────────────────────────────────────────────────────
// A dot ends a sentence only when the next word starts with a capital letter
// (or a quote / bracket) and the word before the dot is not a short form.
// Before: "...issued Announcement No. 113 on..." was cut after "No." and the
// rest of the sentence was lost on the landing page.
const SHORT_FORMS = new Set(['no', 'nos', 'vs', 'v', 'mr', 'mrs', 'ms', 'dr', 'prof', 'st', 'co', 'corp', 'inc', 'ltd',
  'plc', 'llc', 'jr', 'sr', 'dept', 'govt', 'approx', 'est', 'fig', 'art', 'sec', 'para', 'jan', 'feb', 'mar', 'apr',
  'jun', 'jul', 'aug', 'sep', 'sept', 'oct', 'nov', 'dec', 'e.g', 'i.e', 'etc', 'u.s', 'u.k', 'u.a.e', 'e.u']);
const splitSentences = (text) => {
  const out = [];
  let start = 0;
  const re = /[.!?]+["”')\]]?\s+/g;
  let m;
  while ((m = re.exec(text)) !== null) {
    const end = m.index + m[0].length;
    const next = text.slice(end, end + 1);
    const before = text.slice(start, m.index).split(/\s+/).pop() || '';
    const word = before.replace(/^[("'“]+/, '').toLowerCase();
    const shortForm = m[0][0] === '.' && (SHORT_FORMS.has(word) || /^[a-z]$/.test(word) || /^([a-z]\.)+[a-z]$/.test(word));
    if (shortForm || !/[A-Z0-9"“'(\[]/.test(next) || (m[0][0] === '.' && /[0-9]/.test(next) && SHORT_FORMS.has(word))) continue;
    out.push(text.slice(start, end).trim());
    start = end;
  }
  if (start < text.length) out.push(text.slice(start).trim());
  return out.filter(Boolean);
};

const MAX_SIGNALS = 15;
const MAX_SIGNALS_TO_SHOW = 200;
const MAX_ATTEMPTS = 3;
const ATTEMPT_TEMPERATURES = [0.2, 0.4, 0.5];
const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;

// Start and end (as UTC time) of the IST day that this time falls in
const getIstDayWindow = (isoTime) => {
  const shifted = new Date(new Date(isoTime).getTime() + IST_OFFSET_MS);
  const istMidnightAsUtc = Date.UTC(
    shifted.getUTCFullYear(), shifted.getUTCMonth(), shifted.getUTCDate()
  );
  const start = new Date(istMidnightAsUtc - IST_OFFSET_MS);
  const end = new Date(start.getTime() + 24 * 60 * 60 * 1000);
  return { startIso: start.toISOString(), endIso: end.toISOString() };
};

const FIELD_LABELS = {
  signal_title: 'Title',
  category: 'Category',
  impact_level: 'Impact',
  country: 'Country',
  organization: 'Organization',
  importance: 'Importance',
  sector: 'Sector',
  horizon_estimate: 'Time horizon',
  summary: 'Summary',
};

// truncate = true  -> short version that is sent to the AI
// truncate = false -> full text, used only for the number check
// labels = the module's own field list (MODULE_CONFIG[x].fieldLabels), else FIELD_LABELS
const describeSignal = (signal, truncate = true, labels = FIELD_LABELS) =>
  Object.entries(labels)
    .map(([key, label]) => {
      let value = signal[key];
      if (Array.isArray(value)) value = value.join(', ');
      if (!value) return null;
      value = String(value).replace(/\s+/g, ' ').trim();
      if (truncate && key === 'summary') value = value.slice(0, 300);
      return `${label}: ${value}`;
    })
    .filter(Boolean)
    .join('\n');

// ── Clean the AI text ──────────────────────────────────────────────────
// Removes intro lines, bold, '#' marks, and heading-like lines
// (one short sentence on its own, e.g. "Supercapacitors Gain Momentum.")
const cleanHighlightText = (raw) => {
  const text = (raw || '')
    .replace(/^(here'?s|below is|the following is)[^\n]*\n+/i, '')
    .replace(/\*\*/g, '')
    .replace(/^#+\s*/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  // Sentences with these phrases are filler or talk about the data, so we drop them
  const BAD_SENTENCE = /\b(the article|the signals?|several signals|broader (trend|problem)|highlight(s|ed|ing)? the need|part of a broader|could lead to|could improve)\b/i;
  const MAX_SENTENCES_PER_PARAGRAPH = 3;

  return text
    .split(/\n\s*\n/)
    .map(p => p.trim())
    .filter(Boolean)
    .map(p =>
      splitSentences(p)
        .filter(s => !BAD_SENTENCE.test(s))
        .slice(0, MAX_SENTENCES_PER_PARAGRAPH)
        .join(' ')
        .replace(/\b(significant|major|crucial)\s+/gi, '')
        .trim()
    )
    .filter(Boolean)
    .filter(p => !(p.length < 110 && (p.match(/[.!?]/g) || []).length <= 1))
    .slice(0, 3)
    .join('\n\n');
};

// ── Number safety check ────────────────────────────────────────────────
// Every number in the highlight must also appear in the signals.
const extractNumbers = (text) =>
  new Set((text.match(/\d[\d,]*(?:\.\d+)?/g) || []).map(n => n.replace(/,/g, '')));

const findUnsupportedNumbers = (highlightText, sourceText) => {
  const allowed = extractNumbers(sourceText);
  return [...extractNumbers(highlightText)].filter(n => !allowed.has(n));
};

const removeUnsupportedSentences = (text, badNumbers) => {
  const bad = new Set(badNumbers);
  return text
    .split(/\n\s*\n/)
    .map(paragraph =>
      splitSentences(paragraph)
        .filter(sentence => ![...extractNumbers(sentence)].some(n => bad.has(n)))
        .join(' ')
        .trim()
    )
    .filter(Boolean)
    .join('\n\n');
};

// Too short or too few paragraphs = broken answer
const isTooWeak = (text, signalCount) => {
  const paragraphs = text.split(/\n\s*\n/).filter(Boolean).length;
  const minParagraphs = signalCount >= 3 ? 2 : 1;
  const minLength = signalCount >= 3 ? 200 : 80;
  return text.length < minLength || paragraphs < minParagraphs;
};

const loadPromptTemplate = async () => {
  const { data, error } = await supabase
    .from('prompts')
    .select('prompt_template')
    .eq('id', 'daily_highlight_v1')
    .eq('is_active', true)
    .single();
  if (error || !data) {
    throw new Error(`Could not load prompt daily_highlight_v1: ${error?.message}`);
  }
  return data.prompt_template;
};

// `industry` is kept so the pipeline call does not change, but it is no
// longer sent to the AI (it made the AI force links to that industry).
/**
 * Keep only the signals a user can open in the tab (the same rule as the DI chat
 * and the Similar section): not a duplicate; Market Dynamics on a card;
 * Forward Outlook in an ACTIVE trend (never a candidate trend).
 */
const keepVisible = async (moduleId, rows) => {
  let kept = rows.filter(r => r.is_duplicate !== true);
  if (moduleId === MARKET_DYNAMICS_MODULE_ID) kept = kept.filter(r => r.insight_id);
  if (moduleId === FORWARD_OUTLOOK_MODULE_ID && kept.length) {
    const inActive = new Set();
    const ids = kept.map(r => r.id);
    for (let k = 0; k < ids.length; k += 100) {
      const { data: m, error } = await supabase.from('trend_membership').select('trend_id, signal_id').in('signal_id', ids.slice(k, k + 100));
      if (error) throw new Error(`trend_membership: ${error.message}`);
      const trendIds = [...new Set((m || []).map(x => x.trend_id))];
      if (!trendIds.length) continue;
      const { data: t, error: tErr } = await supabase.from('trend_clusters').select('id, status').in('id', trendIds);
      if (tErr) throw new Error(`trend_clusters: ${tErr.message}`);
      const active = new Set((t || []).filter(x => x.status === 'active').map(x => x.id));
      (m || []).forEach(x => { if (active.has(x.trend_id)) inActive.add(x.signal_id); });
    }
    kept = kept.filter(r => inActive.has(r.id));
  }
  return kept;
};
const VISIBLE_LOOK_BACK = 400;   // newest signals read to find the newest day that has visible ones

// Save one tab's row (new one first, then remove the older ones)
const saveModuleRow = async (clientId, moduleId, highlightText, signalDate, signalsUsed, tag) => {
  const { data: inserted, error: insertErr } = await supabase
    .from('daily_highlights')
    .insert({ client_id: clientId, module_id: moduleId, highlight_text: highlightText, signal_date: signalDate, signals_used: signalsUsed })
    .select('id')
    .single();
  if (insertErr) throw new Error(`Insert failed: ${insertErr.message}`);

  const { error: cleanupErr } = await supabase
    .from('daily_highlights')
    .delete()
    .eq('client_id', clientId)
    .eq('module_id', moduleId)
    .neq('id', inserted.id);
  if (cleanupErr) console.error(`${tag}: could not remove old highlights: ${cleanupErr.message}`);

  console.log(`${tag}: highlight saved.`);
  return { success: true, id: inserted.id, signalCount: (signalsUsed || []).length };
};

// Voice of Market helpers
const oneLine = (t) => String(t || '').replace(/\s+/g, ' ').trim();
const htmlToText = (html) => oneLine(String(html || '')
  .replace(/<h[1-6][^>]*>[\s\S]*?<\/h[1-6]>/gi, ' ')   // headings are not the opening sentence
  .replace(/<\/(p|h[1-6]|li|tr|blockquote)>/gi, '. ').replace(/<br\s*\/?>/gi, ' ').replace(/<[^>]+>/g, ' ')
  .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'"))
  .replace(/\.\s*\./g, '.').replace(/^[.\s]+/, '');
const firstSentenceOf = (text) => {
  const s = splitSentences(text)[0] || '';
  return s.length <= 400 ? s : `${s.slice(0, 400).replace(/\s+\S*$/, '')}...`;
};
const vomCategoryNames = async () => {
  const { data, error } = await supabase.schema('admin').from('vom_categories').select('id, name');
  if (error) console.error(`[HighlightGen] Voice of Market categories: ${error.message}`);
  return new Map((data || []).map(c => [c.id, c.name]));
};

const generateHighlight = async (clientId, moduleId, industry = '') => {
  const config = MODULE_CONFIG[moduleId];
  if (!config) {
    console.error(`[HighlightGen] Unknown module_id: ${moduleId}`);
    return { success: false, error: 'Unknown module_id' };
  }
  const tag = `[HighlightGen] ${config.label}`;

  try {
    // 1. The newest signals the user can open, and their newest DATE
    //    (the same date the module page uses)
    const { data: recent, error: recentErr } = await supabase
      .from(config.table)
      .select('*')
      .eq('client_id', clientId)
      .match(config.onlyStatus ? { status: config.onlyStatus } : {})
      .not(config.dateField, 'is', null)
      .order(config.dateField, { ascending: false })
      .limit(VISIBLE_LOOK_BACK);
    if (recentErr) throw new Error(`Newest signals query failed: ${recentErr.message}`);
    const visible = await keepVisible(moduleId, recent || []);

    if (visible.length === 0 && config.noAiText) {
      // every post was unpublished or deleted -> the section must go too
      await supabase.from('daily_highlights').delete().eq('client_id', clientId).eq('module_id', moduleId);
      console.log(`${tag}: no published posts, section removed.`);
      return { success: true, skipped: true, reason: 'no posts' };
    }
    if (visible.length === 0) {
      console.log(`${tag}: no signals a user can open yet, nothing to do (old highlight is kept).`);
      return { success: true, skipped: true, reason: 'no signals' };
    }

    // 2. Take the visible signals of that latest day only (1 signal is fine, max 15 for the text)
    const latestDay = String(visible[0][config.dateField]).slice(0, 10);
    const signalDate = latestDay;
    const allSignals = visible
      .filter(r => String(r[config.dateField]).slice(0, 10) === latestDay)
      .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)))
      .slice(0, MAX_SIGNALS_TO_SHOW);
    if ((recent || []).length - visible.length > 0) {
      console.log(`${tag}: ${(recent || []).length - visible.length} signal(s) left out (duplicate, not on a card, or not in an active trend)`);
    }

    // The text is written from the newest MAX_SIGNALS. The page shows all of them.
    const signals = (allSignals || []).slice(0, MAX_SIGNALS);

    if (!signals || signals.length === 0) {
      console.log(`${tag}: no signals found for ${latestDay}, old highlight is kept.`);
      return { success: true, skipped: true, reason: 'no signals in window' };
    }
    console.log(`${tag}: using ${signals.length} signals from ${latestDay}`);

    // Voice of Market: no AI. Save the posts (title, category, first sentence) as they are.
    if (config.noAiText) {
      const names = await vomCategoryNames();
      const postsUsed = allSignals.map(p => ({
        id: p.id,
        title: oneLine(p.title),
        tag: names.get(p.category_id) || null,
        line: firstSentenceOf(htmlToText(p.body)) || firstSentenceOf(htmlToText(String(p.body || '').replace(/<\/?h[1-6][^>]*>/gi, ' '))),   // a post with only headings: use them
      }));
      return await saveModuleRow(clientId, moduleId, '', signalDate, postsUsed, tag);
    }
    
    // Count signals per category, so the AI knows which theme is biggest
    const tagCounts = {};
    for (const s of signals) {
      const t = s[config.tagField] || 'Other';
      tagCounts[t] = (tagCounts[t] || 0) + 1;
    }
    const themeLine = Object.entries(tagCounts)
      .sort((a, b) => b[1] - a[1])
      .map(([t, n]) => `${t}: ${n}`)
      .join(', ');
    // Put signals of the same category together, biggest category first
    const orderedSignals = [...signals].sort((a, b) => {
      const ta = a[config.tagField] || 'Other';
      const tb = b[config.tagField] || 'Other';
      return (tagCounts[tb] - tagCounts[ta]) || ta.localeCompare(tb);
    });
        // Keep the exact list of signals used, so the page can show the same ones
    const signalsUsed = allSignals.map(s => ({
      id: s.id,
      insight_id: s.insight_id || null,
      title: s[config.titleField || 'signal_title'],
      tag: s[config.tagField] || null,
    }));

    // 3. Build the prompt
    const template = await loadPromptTemplate();
    const signalBlock = orderedSignals
      .map((s, i) => `Signal ${i + 1}\n${describeSignal(s, true, config.fieldLabels)}`)
      .join('\n\n-----\n\n');
    const finalPrompt = `${template}\n\nMODULE: ${config.label}\nNUMBER OF SIGNALS: ${signals.length}. Write only about these ${signals.length} signals. Do not add any other country, company or event.\n\nSIGNAL COUNT BY CATEGORY (biggest first): ${themeLine}\nUse this only as a hint. Group by what the signals are really about. The first paragraph must cover the biggest group. Every category with 5 or more signals must have its own paragraph.\n\nSIGNALS:\n\n${signalBlock}`;
    const sourceText = signals.map(s => describeSignal(s, false, config.fieldLabels)).join('\n');

    // 4. Write it (try again if the answer is broken)
    let highlightText = '';
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      const raw = await callLLM(
        [{ role: 'user', content: finalPrompt }],
        { temperature: ATTEMPT_TEMPERATURES[attempt - 1], max_tokens: 500, timeout: 120000 }
      );
      let candidate = cleanHighlightText(raw);

      const unsupported = findUnsupportedNumbers(candidate, sourceText);
      if (unsupported.length > 0) {
        console.log(`${tag}: numbers not in signals (${unsupported.join(', ')}) -- removing those sentences`);
        candidate = cleanHighlightText(removeUnsupportedSentences(candidate, unsupported));
      }

      if (!isTooWeak(candidate, signals.length)) {
        highlightText = candidate;
        break;
      }
      console.log(`${tag}: attempt ${attempt}/${MAX_ATTEMPTS} was too short or broken, trying again`);
    }

    if (!highlightText) {
      console.error(`${tag}: all attempts failed, old highlight is kept.`);
      return { success: false, error: 'All attempts gave a broken answer' };
    }

    // 5. Save the new one first, then remove the older ones
    return await saveModuleRow(clientId, moduleId, highlightText, signalDate, signalsUsed, tag);

  } catch (err) {
    console.error(`${tag}: failed: ${err.message}`);
    return { success: false, error: err.message };
  }
};

// ───────────────────────────────────────────────────────────────────────
// Intro + conclusion for the landing page.
// Written ONLY from the module highlights above (never from raw signals).
// ───────────────────────────────────────────────────────────────────────
const MODULE_ORDER = [MARKET_DYNAMICS_MODULE_ID, POLICY_MODULE_ID, FORWARD_OUTLOOK_MODULE_ID, SUSTAINABILITY_MODULE_ID, COMPETITIVE_MODULE_ID, VOICE_OF_MARKET_MODULE_ID];   // CHANGED: + Sustainability, + Competitive Intelligence
const CONCLUSION_CLOSING = 'Use Ask Decision Intelligence below to explore any of these developments in more detail.';


const cleanFrameText = (raw) =>
  (raw || '')
    .replace(/^(here'?s|below is|the following is)[^\n]*\n+/i, '')
    .replace(/\*\*/g, '')
    .replace(/^#+\s*/gm, '')
    .replace(/^["“]+|["”]+$/g, '')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

const loadPromptById = async (promptId) => {
  const { data, error } = await supabase
    .from('prompts')
    .select('prompt_template')
    .eq('id', promptId)
    .eq('is_active', true)
    .single();
  if (error || !data) throw new Error(`Could not load prompt ${promptId}: ${error?.message}`);
  return data.prompt_template;
};

// the opening and closing are an overview of the news: a sentence that names a tab
// ("in Market Dynamics ...") is dropped
const namesATab = (x) => Object.values(MODULE_CONFIG).some(c => x.toLowerCase().includes(c.label.toLowerCase()))
  || /policy (&|and) risk|forward outlook|competitive (intelligence|radar)|sustainability intelligence|market dynamics/i.test(x);

// x copies m when most of x's main words are m's words, in a sentence of the same size
const frameWords = (t) => String(t || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '')
  .split(/[^a-z0-9]+/).filter(w => w.length > 3);
const copies = (x, m) => {
  const a = frameWords(x); const b = new Set(frameWords(m));
  if (a.length < 6) return false;
  const same = a.filter(w => b.has(w)).length;
  return same / a.length >= 0.7;
};

const writeFrameText = async ({ promptId, sourceBlock, sourceText, maxParagraphs, maxSentencesPerParagraph, maxTokens, tag }) => {
  const template = await loadPromptById(promptId);
  const finalPrompt = `${template}\n\nMODULE HIGHLIGHTS:\n\n${sourceBlock}`;

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    const raw = await callLLM(
      [{ role: 'user', content: finalPrompt }],
      { temperature: ATTEMPT_TEMPERATURES[attempt - 1], max_tokens: maxTokens, timeout: 120000 }
    );
    let text = cleanFrameText(raw);

    const unsupported = findUnsupportedNumbers(text, sourceText);
    if (unsupported.length > 0) {
      console.log(`${tag}: numbers not in highlights (${unsupported.join(', ')}) -- removing those sentences`);
      text = cleanFrameText(removeUnsupportedSentences(text, unsupported));
    }

    // a sentence that copies a module highlight sentence is dropped: the opening and
    // the closing speak about ALL tabs together, they never repeat one tab's paragraph
    const moduleSentences = splitSentences(sourceText.replace(/\n+/g, ' '));
    const shape = (keep) => text
      .split(/\n\s*\n/)
      .map(p => p.trim())
      .filter(Boolean)
      .slice(0, maxParagraphs)
      .map(p => splitSentences(p).filter(keep).slice(0, maxSentencesPerParagraph).join(' '))
      .filter(Boolean)
      .join('\n\n');
    const noTab = (x) => !namesATab(x);
    // with very little news (e.g. a new client with one item) any opening has to retell it;
    // then the copy rule would remove everything, so only the tab-name rule is applied
    const strict = shape(x => noTab(x) && !moduleSentences.some(m => copies(x, m)));
    text = strict.length >= 40 ? strict : shape(noTab);

    if (text.length >= 40) return text;
    console.log(`${tag}: attempt ${attempt}/${MAX_ATTEMPTS} was too short, trying again`);
  }
  return null;
};

const saveFrameRow = async (clientId, kind, text) => {
  const { data: inserted, error } = await supabase
    .from('daily_highlights')
    .insert({ client_id: clientId, module_id: null, kind, highlight_text: text })
    .select('id')
    .single();
  if (error) throw new Error(`Insert (${kind}) failed: ${error.message}`);

  const { error: cleanupErr } = await supabase
    .from('daily_highlights')
    .delete()
    .eq('client_id', clientId)
    .eq('kind', kind)
    .neq('id', inserted.id);
  if (cleanupErr) console.error(`[HighlightGen] could not remove old ${kind}: ${cleanupErr.message}`);
};

const generateBriefingFrame = async (clientId) => {
  const tag = '[HighlightGen] Briefing frame';
  try {
    const { data: rows, error } = await supabase
      .from('daily_highlights')
      .select('module_id, highlight_text, signals_used, created_at')
      .eq('client_id', clientId)
      .eq('kind', 'module')
      .order('created_at', { ascending: false });
    if (error) throw new Error(`Load module highlights failed: ${error.message}`);

    const latest = {};
    for (const r of rows || []) {
      if (r.module_id && !latest[r.module_id]) latest[r.module_id] = r;
    }
    // Voice of Market has no AI text: its posts (title + first sentence) are the text
    for (const r of Object.values(latest)) {
      if (MODULE_CONFIG[r.module_id] && MODULE_CONFIG[r.module_id].noAiText) {
        r.highlight_text = (Array.isArray(r.signals_used) ? r.signals_used : [])
          .map(p => `Expert post "${p.title}": ${p.line || ''}`.trim()).join('\n');
      }
    }
    const available = MODULE_ORDER.filter(id => latest[id] && String(latest[id].highlight_text || '').trim());
    if (available.length === 0) {
      console.log(`${tag}: no module highlights yet, nothing to do.`);
      return { success: true, skipped: true };
    }

    const sourceBlock = available
      .map(id => `${MODULE_CONFIG[id].label.toUpperCase()}:\n${latest[id].highlight_text}`)
      .join('\n\n=====\n\n');
    const sourceText = available.map(id => latest[id].highlight_text).join('\n');

    const intro = await writeFrameText({
      promptId: 'daily_highlight_intro_v1', sourceBlock, sourceText, maxParagraphs: 1, maxSentencesPerParagraph: 3, maxTokens: 300, tag,
    });
    if (intro) await saveFrameRow(clientId, 'intro', intro);
    else console.error(`${tag}: intro failed, old intro is kept.`);

    const recap = await writeFrameText({
      promptId: 'daily_highlight_conclusion_v1', sourceBlock, sourceText, maxParagraphs: 1, maxSentencesPerParagraph: 3, maxTokens: 300, tag,
    });
    if (recap) await saveFrameRow(clientId, 'conclusion', recap);
    else console.error(`${tag}: conclusion failed, old conclusion is kept.`);

    console.log(`${tag}: done (intro: ${!!intro}, conclusion: ${!!recap}).`);
    return { success: true, intro: !!intro, conclusion: !!recap };

  } catch (err) {
    console.error(`${tag}: failed: ${err.message}`);
    return { success: false, error: err.message };
  }
};

// ───────────────────────────────────────────────────────────────────────
// After a run:
//  - the TAB text is rewritten right away when its job finishes.
//    (If that tab is already being rewritten for this client, it is rewritten once
//    more after that, so the newest news is always used; never 2 at the same time.)
//  - the intro + conclusion read ALL tabs, so they wait until this client's tabs
//    have been quiet for HIGHLIGHT_FRAME_QUIET_MS (default 60 s), then run once.
//    A scheduled run finishes many jobs close together (5 Market Dynamics prompts,
//    4 Policy, CI ...); this stops the intro + conclusion being rewritten 10+ times.
// ───────────────────────────────────────────────────────────────────────
const HIGHLIGHT_FRAME_QUIET_MS = Number(process.env.HIGHLIGHT_FRAME_QUIET_MS) || 60 * 1000;
const tabState = new Map();     // `${clientId}|${moduleId}` -> { running, again }
const frameTimers = new Map();  // clientId -> timer

const planFrame = (clientId) => {
  if (frameTimers.has(clientId)) clearTimeout(frameTimers.get(clientId));
  frameTimers.set(clientId, setTimeout(async () => {
    frameTimers.delete(clientId);
    // a tab still being rewritten -> wait for it (it plans the frame again when done)
    for (const [key, st] of tabState) if (key.startsWith(`${clientId}|`) && st.running) return;
    try { await generateBriefingFrame(clientId); }
    catch (err) { console.error(`[HighlightGen] intro/conclusion failed for ${clientId}: ${err.message}`); }
  }, HIGHLIGHT_FRAME_QUIET_MS));
};

const refreshHighlightsSoon = (clientId, moduleId) => {
  if (!clientId || !MODULE_CONFIG[moduleId]) return;
  const key = `${clientId}|${moduleId}`;
  const st = tabState.get(key) || { running: false, again: false };
  tabState.set(key, st);
  if (st.running) { st.again = true; return; }   // will be redone right after the current one
  st.running = true;
  (async () => {
    try {
      do {
        st.again = false;
        await generateHighlight(clientId, moduleId);
      } while (st.again);
    } catch (err) {
      console.error(`[HighlightGen] ${MODULE_CONFIG[moduleId].label} refresh failed for ${clientId}: ${err.message}`);
    } finally {
      st.running = false;
      tabState.delete(key);
      planFrame(clientId);
    }
  })();
};

// A module that looks up its own id at start (no id written in this file) adds itself here:
// Find Opportunities (modules/findOpportunities/runOpp.js registerOppHighlights). Added once, shown after the others.
const registerModule = (moduleId, config) => {
  if (!moduleId || !config || MODULE_CONFIG[moduleId]) return false;
  MODULE_CONFIG[moduleId] = config;
  if (!MODULE_ORDER.includes(moduleId)) MODULE_ORDER.push(moduleId);
  console.log(`[HighlightGen] module added: ${config.label}`);
  return true;
};

module.exports = { generateHighlight, generateBriefingFrame, refreshHighlightsSoon, registerModule, MODULE_ORDER, COMPETITIVE_MODULE_ID, VOICE_OF_MARKET_MODULE_ID,
  writeFrameText };   // 14 Dec: the daily email writes its opening + closing from that day's NEW news only
