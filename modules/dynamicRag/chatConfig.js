/**
 * modules/dynamicRag/chatConfig.js
 *
 * Settings for the Decision Intelligence chat, all in one place.
 */

module.exports = {
  // ── Step 1 (receiveQuestion.js) ────────────────────────────────────────
  // Longest question we accept (characters). Stops huge pastes that would
  // slow the AI down or cost too much.
  MAX_QUESTION_CHARS: Number(process.env.DR_MAX_QUESTION_CHARS) || 2000,

  // Chat title shown in the chat list = start of the first question.
  TITLE_MAX_CHARS: 80,

  // ── Step 2 (preprocessQuery.js) ────────────────────────────────────────
  // How long the word list (dr_terms table) is kept in memory before it is
  // read again. 1 minute = a new row starts working within a minute,
  // without asking the database on every single question.
  WORD_LIST_REFRESH_MS: Number(process.env.DR_WORD_LIST_REFRESH_MS) || 60 * 1000,

  // ── Step 3 (validateQuery.js) ──────────────────────────────────────────
  // Which row of the prompts table holds the Step 3 instruction for the AI.
  VALIDATE_PROMPT_ID: 'dynamic_rag_validate_query_v1',

  // How long a prompt is kept in memory before it is read again.
  // 1 minute = an edited prompt starts working within a minute.
  PROMPT_REFRESH_MS: Number(process.env.DR_PROMPT_REFRESH_MS) || 60 * 1000,

  // What the user sees when the question is not our job (poem, code...).
  REJECT_MESSAGE:
    'That is outside what I can help with. I can answer business and market questions, ' +
    'for example industry trends, competitor comparisons, company financials, ' +
    'policy changes and new opportunities.',

  // What the user sees after "hi", "thanks" or "what can you do?".
  GREETING_MESSAGE:
    'Happy to help. I can answer business and market questions, for example industry trends, ' +
    'competitor comparisons, company financials, policy changes and new opportunities. ' +
    'What would you like to know?',

  // 16 Dec (greetingReply.js): "how are you", "okay", "thanks" get a short
  // natural AI reply instead of the one fixed GREETING_MESSAGE above (which
  // stays the fallback: prompt missing or off, AI failed, reply not usable).
  GREETING_REPLY_PROMPT_ID: 'dynamic_rag_greeting_reply_v1',

  // Used when the question is too vague and the AI did not write a good
  // question to ask back.
  CLARIFICATION_FALLBACK_MESSAGE:
    'Could you tell me a little more about what you need? For example: a market or industry, ' +
    'a company, competitors, trends or opportunities.',

  // ── Step 4 (followUp.js): follow-up questions ─────────────────────────
  // 11 Dec: "What is Berger doing?" then "and Kansai?" -> "What is Kansai
  // Nerolac doing?". OFF unless the .env has DR_FOLLOW_UPS=on: then the
  // chat is exactly as before (Step 4 is never called, nothing extra saved).
  FOLLOW_UPS_ON: /^(on|true|1|yes)$/i.test(String(process.env.DR_FOLLOW_UPS || '').trim()),
  // Which row of the prompts table holds the Step 4 instruction for the AI.
  FOLLOW_UP_PROMPT_ID: 'dynamic_rag_follow_up_v1',
  // How many earlier questions of the same chat Step 4 reads. Each saved
  // turn already holds what it kept from the turn before; an older turn
  // gives only its NAMES (companies, places), its topic words are never
  // carried. 11 Dec (VPS): 3 -> 5, "give in a table all 3" after Nippon,
  // Birla Opus, JSW and "make it shorter" needed the 4th turn back.
  FOLLOW_UP_TURNS: 5,
  // How much of an earlier answer Step 4 gives the AI: its first sentences
  // (the top paragraph), never the whole answer.
  FOLLOW_UP_REPLY_CHARS: 500,
  // One AI call: its time limit (a slow AI = the message is used as typed).
  FOLLOW_UP_TIMEOUT_MS: 20000,
  // What the user sees when the message points back but it is not clear to
  // what, and the AI wrote no usable question back.
  FOLLOW_UP_UNCLEAR_MESSAGE:
    'Which one do you mean? Please write the name of the company, place or topic.',
  // 11 Dec, Stage 2: questions about the LATEST answer itself
  //   more    "explain point 2"       -> a full question, the normal chat
  //   source  "where is that from?"   -> its sources, by code (no search, no AI)
  //   reword  "make it shorter"       -> the same answer said differently (1 AI call, checked by code)
  // The AI is shown at most FOLLOW_UP_PARTS_MAX points of the latest answer,
  // each cut to FOLLOW_UP_PART_CHARS characters.
  FOLLOW_UP_PARTS_MAX: 40,
  FOLLOW_UP_PART_CHARS: 200,
  // Which row of the prompts table tells the AI how to say an answer differently.
  FOLLOW_UP_REWORD_PROMPT_ID: 'dynamic_rag_follow_up_reword_v1',
  // A reworded answer may be at most this many times as long as the answer
  // (a table can be a little longer than the text).
  FOLLOW_UP_REWORD_MAX_GROWTH: 2,
  FOLLOW_UP_TEXT: {
    source_intro: 'This part of the answer above comes from these sources:',
    source_title: 'From the answer above',
    source_not_found:
      'I could not find that in the answer above. Please name the point or the number, ' +
      'for example "where is point 2 from?".',
    reword_failed: 'I could not say the answer above differently without changing its facts, so here it is again as it was.',
  },

  // ── Suggested questions (starterQuestions.js) ─────────────────────────
  // 14 Dec (Sneha): the Question Library and the home chips show questions
  // made FROM the client's own data, each one checked to have an answer
  // (they are the cards' "Explore Decision Intelligence" questions of the
  // client's newest important items, modules/cardQuestions.js). OFF unless
  // the .env has DR_SUGGESTIONS=on: then the old table
  // dr_suggested_questions is used exactly as before.
  SUGGESTIONS_ON: /^(on|true|1|yes)$/i.test(String(process.env.DR_SUGGESTIONS || '').trim()),
  // ── Charts from the client's own documents (docCharts.js, 15 Dec) ──────
  // Sneha: "Asian Paints revenue for the last 2 years" got no chart (charts
  // were made from SEC numbers only). Documents only, never news. OFF unless
  // the .env has DR_DOC_CHARTS=on (off = every answer exactly as before).
  DOC_CHARTS_ON: /^(on|true|1|yes)$/i.test(String(process.env.DR_DOC_CHARTS || '').trim()),
  DOC_CHART_PROMPT_ID: 'dynamic_rag_doc_chart_v1',
  DOC_CHART_DOC_CHARS: 12000,        // document text the AI reads (all documents together)
  DOC_CHART_TIMEOUT_MS: 30000,
  DOC_CHART_MAX_TOKENS: 900,
  // 31 Dec: the ranking of companies from their uploaded reports (reportNumbers.js)
  // may take this long next to the searches, its AI calls included. Its own prompt
  // copies one number per report; missing or off: the prompt above is used
  REPORT_NUMBER_PROMPT_ID: 'dynamic_rag_report_number_v1',
  REPORT_NUMBER_MAX_TOKENS: 1500,
  REPORT_RANK_TIMEOUT_MS: 60000,

  // 31 Dec: what is inside a place the chat does not know ("South India", placeParts.js):
  // one small AI call, only for such a question. The prompt missing or off: as before
  PLACE_PARTS_PROMPT_ID: 'dynamic_rag_place_parts_v1',
  PLACE_PARTS_TIMEOUT_MS: 12000,
  // Items looked at per area (tab), newest important first; items of the
  // last STARTER_DAYS days come first
  STARTER_ITEMS_PER_AREA: 6,
  STARTER_DAYS: 30,
  // Rows read per area to pick them from
  STARTER_SCAN_ROWS: 60,
  // Questions kept per area, and shown on the home page
  STARTER_QUESTIONS_PER_AREA: 5,
  STARTER_HOME_COUNT: 4,
  // Items with no saved questions yet get them in the BACKGROUND (never
  // while the user waits): at most this many AI calls per client per fill,
  // and a new fill for the same client at most this often
  STARTER_NEW_PER_FILL: 6,
  STARTER_FILL_GAP_MS: 30 * 60 * 1000,
  // The list of a client is kept this long before it is read again
  STARTER_CACHE_MS: 10 * 60 * 1000,
  // ── The Question Library from the latest news (libraryQuestions.js) ──
  // 14 Dec (Sneha): questions from the client's newest items of all areas;
  // the last 24 hours, widened a day at a time while there are fewer than
  // LIBRARY_MIN_ITEMS items (at most LIBRARY_MAX_DAYS). Major questions only.
  // Saved in public.dr_library_questions; made again in the background when
  // older than LIBRARY_REFRESH_MS.
  LIBRARY_PROMPT_ID: 'dynamic_rag_library_questions_v1',
  LIBRARY_SIZE: 20,                 // 14 Dec (Sneha): 20 is enough; the screen shows them in 2 columns of 10
  LIBRARY_MIN_ITEMS: 30,
  LIBRARY_MAX_DAYS: 7,
  LIBRARY_ITEMS_PER_CALL: 10,       // items per AI call (areas mixed)
  LIBRARY_MAX_CALLS: 6,             // AI calls per new set
  LIBRARY_MIN_NEWS: 2,              // close client news items needed (card question closeness)
  LIBRARY_REFRESH_MS: 24 * 60 * 60 * 1000,   // 14 Dec (Sneha): once a day is enough (fewer AI calls)
  LIBRARY_MIN_REPLACE: 10,          // a new set replaces a saved one only with at least this many questions (or as many as the saved one) ...
  LIBRARY_MAX_KEEP_MS: 3 * 24 * 60 * 60 * 1000, // ... unless the saved one is older than this
  LIBRARY_TIMEOUT_MS: 30000,
  LIBRARY_MIN_CHARS: 25,
  LIBRARY_MAX_WORDS: 22,
  LIBRARY_ITEM_CHARS: 300,          // summary characters per item given to the AI
  // ── Suggested next questions under a reply (suggestQuestions.js) ──────
  // Same switch (DR_SUGGESTIONS=on). Asked for by the screen AFTER the reply
  // shows; saved with the reply (payload.suggestions).
  // Which row of the prompts table tells the AI how to write them.
  SUGGEST_PROMPT_ID: 'dynamic_rag_suggest_questions_v1',
  // How many are shown; fewer than SUGGEST_MIN_SHOW from the answer ->
  // starter questions fill up to SUGGEST_SHOW
  SUGGEST_SHOW: 3,
  SUGGEST_MIN_SHOW: 2,
  // The AI call: its time limit (slow = starter questions only, tried again next time)
  SUGGEST_TIMEOUT_MS: 20000,
  // A suggestion must be a full question: at least this many characters, at most this many words
  SUGGEST_MIN_CHARS: 15,
  SUGGEST_MAX_WORDS: 20,
  // How many different close news items of the client it needs (same
  // closeness as the card questions, CARD_Q_MIN_SCORE)
  SUGGEST_MIN_NEWS: 2,
  // How many questions of the chat are read (the AI never repeats them)
  SUGGEST_TURNS: 5,

  // ── Step 5 (understandQuery.js) ────────────────────────────────────────
  // Which row of the prompts table holds the Step 5 instruction for the AI.
  UNDERSTAND_PROMPT_ID: 'dynamic_rag_understand_query_v1',

  // "Today" for working out dates like "last 3 months". The date is taken
  // in this time zone.
  CHAT_TIMEZONE: process.env.DR_TIMEZONE || 'Asia/Kolkata',

  // What the user sees when the question names nothing to work on
  // (for example just "analysis" or "revenue").
  // 31 Dec (Sneha: "skincare trends in the UAE" named one industry and one country
  // in a message every client sees): the examples fit any client
  NO_TOPIC_MESSAGE:
    'What should I look at? Tell me a company, market, product or topic, for example ' +
    '"competitor launches this month" or "trends in our market this year".',

  // What the user sees when the question has a date we could not read
  // (for example "03/04/2025", which is March 4 or April 3 by country).
  // {words} is replaced by the date words that were not understood.
  TIME_UNCLEAR_MESSAGE:
    'I could not read the date in your question ({words}). Please write it like ' +
    '"March 2025", "Q1 2025", "1 March 2025", "March to June 2025" or "last 6 months".',

  // ── Step 6 (planTasks.js) ──────────────────────────────────────────────
  // Which row of the prompts table holds the Step 6 instruction for the AI.
  PLAN_PROMPT_ID: 'dynamic_rag_plan_tasks_v1',

  // ── Step 7 (buildWorkflow.js) ──────────────────────────────────────────
  // Which row of the prompts table holds the Step 7 instruction for the AI.
  WORKFLOW_PROMPT_ID: 'dynamic_rag_build_workflow_v1',

  // ── Step 9 (runWorkflow.js) ────────────────────────────────────────────
  // The module ids of the four client-data modules (the same ids the news
  // pipeline saves on every signal and every Qdrant point).
  MODULE_IDS: {
    policy: '777a2b2e-8bb2-44ef-a4f2-1c0c1e03b960',      // Policy & Risk
    market: '55c5ee19-bfca-468b-81b3-b89ca4f303c8',      // Market Dynamics
    outlook: '2eb989fd-0ea0-4320-b73a-f7eb8b970473',     // Forward Outlook
    competitor: '5e953748-931d-4212-99e9-08c9a050cfef',  // Competitive Radar
    sustainability: 'ab5dc719-9d19-4e17-af80-5f7179d4e827',  // NEW: Sustainability Intelligence
  },
  // The Qdrant collection that holds the text of all four modules.
  SEARCH_COLLECTION: process.env.POLICY_QDRANT_COLLECTION || 'policy_articles',
  // A text piece less similar than this to the search words is not used
  // (0 = unrelated, 1 = the same text). Tuned on real questions.
  MIN_SEARCH_SCORE: Number(process.env.DR_MIN_SEARCH_SCORE) || 0.2,
  // Places and companies are checked on each signal after the search, so
  // a search with them reads this many times more pieces first (40 x 5).
  SEARCH_WIDEN: Number(process.env.DR_SEARCH_WIDEN) || 5,
  // A search reads page after page until it has 20 signals that pass every
  // filter, the rest is too far from the question, or it has read this
  // many text pieces (search by meaning) / signal rows per module (exact read).
  SEARCH_MAX_PIECES: Number(process.env.DR_SEARCH_MAX_PIECES) || 600,
  EXACT_READ_MAX_ROWS: Number(process.env.DR_EXACT_READ_MAX_ROWS) || 1000,
  // A search naming a place or a company first reads which signals are
  // tagged with it (newest first, at most this many per module), and
  // searches by meaning among those.
  TAGGED_MAX_SIGNALS: Number(process.env.DR_TAGGED_MAX_SIGNALS) || 2000,
  // a word that is not an English word ("kbeauty", "PFAS") is looked up in
  // the news titles; in more titles than this it is common in the client's
  // news and the search by meaning handles it as before (26 Nov)
  RARE_WORD_MAX_SIGNALS: Number(process.env.DR_RARE_WORD_MAX_SIGNALS) || 200,
  // Step 9 part 2 — the AI jobs. Their prompts (public.prompts, DI – 5 … 12):
  JOB_PROMPT_IDS: {
    extract_facts: 'dynamic_rag_job_extract_facts_v1',
    // 3 Dec: SEC rankings, the companies of an industry (only with DR_SEC_SOURCES=on)
    sec_pick_industry: 'dynamic_rag_sec_pick_industry_v1',
    summarise: 'dynamic_rag_job_summarise_v1',
    compare: 'dynamic_rag_job_compare_v1',
    cluster: 'dynamic_rag_job_group_v1',
    identify_patterns: 'dynamic_rag_job_patterns_v1',
    identify_gaps: 'dynamic_rag_job_gaps_v1',
    discover_opportunities: 'dynamic_rag_job_opportunities_v1',
    analyse_risks: 'dynamic_rag_job_risks_v1',
    // 28 Dec (Govind slides 18 / 19): is each news found really ABOUT the outside industry asked,
    // or does it only name it in passing? (DI – 4b. Industry Check). Missing or off -> as before.
    industry_about: 'dynamic_rag_industry_about_v1',
  },
  // letters of a signal's text shown to an AI job (cut at a space). 26 Nov
  // (DB check): 300 cut "store count to 338" to "to 3…" and the AI wrote
  // "Nykaa has 3 offline stores"; the whole saved text is given now.
  AI_ITEM_CHARS: 600,
  // 29 Dec: letters of news text ONE AI job reads, shared by its news items:
  // each gets this divided by their number, at least AI_ITEM_CHARS and at most
  // AI_ITEM_CHARS_MAX. 25 items -> 600 each (as before, never more letters than
  // before); 7 items -> 2000 each (the whole summary).
  AI_ITEMS_TEXT_BUDGET: 15000,
  AI_ITEM_CHARS_MAX: 2000,
  AI_MAX_FINDINGS_IN: 20,      // earlier findings given to one AI job
  CLUSTER_AI_MIN: 4,           // grouping asks the AI only when this many items are in no existing group
  ANSWER_AI_CALLS: 1,          // AI calls kept for the answer (Step 10)
  // a point with more sources than this: each source must really be about
  // it (its title shares 2+ words with the point), 26 Nov
  POINT_SOURCES_CHECK_FROM: 6,
  AI_CALL_TIMEOUT_MS: 40000,   // one AI call
  // news about a period that is over may be written this many days after it
  // ends; kept only when its text names the period ("Q3 2026")
  REPORTED_LATER_DAYS: 60,
  // the evidence check says "sufficient" from this many supported points
  MIN_SUPPORTED: 3,
  // Step 10 — the answer. Its prompt (public.prompts, DI – 13. Write the Answer):
  ANSWER_PROMPT_ID: 'dynamic_rag_answer_v1',
  // 22 Dec (baseline q22 / q8 / q35: one made-up number in the first sentence
  // threw away the whole AI answer and the user got a plain list): an answer
  // that fails the check is asked for ONCE more (when an AI call is left),
  // with the problems found. The words of that second ask are in this prompt
  // (DI – 13c. Fix the Answer); missing or off -> the same prompt is asked again.
  ANSWER_FIX_PROMPT_ID: 'dynamic_rag_answer_fix_v1',
  // ── Detailed answer (detailedAnswer.js, 15 Dec) ─────────────────────────
  // Govind: "the answers are correct, but we need more detailed
  // explanations". The same answer with detail paragraphs, same 1 AI call,
  // every paragraph checked as today. OFF unless DR_DETAILED_ANSWER=on.
  DETAILED_ANSWER_ON: /^(on|true|1|yes)$/i.test(String(process.env.DR_DETAILED_ANSWER || '').trim()),
  DETAILED_ANSWER_PROMPT_ID: 'dynamic_rag_answer_detailed_v1',
  DETAILED_ITEM_CHARS: 900,        // a news item: this much of its own text goes to the AI
  DETAILED_POINT_CHARS: 600,       // other points (was 400)
  DETAILED_MAX_PARAGRAPHS: 5,      // detail paragraphs after the direct answer
  DETAILED_MAX_TOKENS: 1500,
  DETAILED_TIMEOUT_MS: 60000,
  // the fixed words of the answer (written by code, not by the AI)
  // 29 Dec (Govind: "Don't mention news. Our news don't cover etc. Mention, our intelligence"):
  // the fixed words the user sees say "our intelligence", never "news" or "your data"
  ANSWER_TEXT: {
    // 22 Dec (Govind review #11: the user need not see our steps or searches): no "searches below"
    nothing_found: 'Our intelligence does not cover this question yet, so I am not giving an answer it does not support.',
    // the searches found news, but none of it answers the question
    nothing_answers: 'Our intelligence does not answer this question yet, so I am not giving an answer it does not support.',
    // nothing found, and the dates asked are after the newest news in the data
    nothing_in_dates: 'Our intelligence has nothing from {from} to {to}. The newest is from {newest}, so I can not answer for those dates.',
    // 23 Dec: every search of the question failed (took too long or broke): not "no news"
    search_failed: 'The search could not finish this time (it took too long), so I have no answer yet. Please ask again in a moment.',
    // 23 Dec: "today" asked before any news of the day is in (runWorkflow newestDayInstead)
    moved_to_newest: 'Our intelligence has nothing yet for {asked}, so this answer uses the newest, from {newest}.',
    // 21 Dec: the industry asked is the subject of no news in the data
    nothing_on_industry: 'Our intelligence does not cover {industry} yet. It covers the {own} industry, so I am not giving an answer it does not support.',
    nothing_on_industry_plain: 'Our intelligence does not cover {industry} yet, so I am not giving an answer it does not support.',
    // 28 Dec (Sneha: "if it is outside the industry we have to give a small note"): an industry asked
    // that is not the client's own, with news found about it
    outside_industry: '{industry} is outside your {own} industry, so this answer uses only our intelligence that is about it.',
    outside_industry_plain: '{industry} is outside your industry, so this answer uses only our intelligence that is about it.',
    // 31 Dec: companies ranked by the full-year number in their uploaded reports (reportNumbers.js)
    report_ranking_summary: 'By full-year {word}, the {first} in our intelligence are {list}.',
    // the companies named in the question ("Compare the yearly revenue of A, B and C")
    report_compare_summary: 'By full-year {word}, {first} is ahead of {list}.',
    report_one_summary: 'The full-year {word} of {company} was {money} ({period}) {cites}.',
    report_ranking_confidence: 'Good evidence: the numbers come from the annual reports of the companies.',
    list_intro: 'Here are the {n} items from our intelligence that match the question, with their sources.',
    list_intro_one: 'Here is the 1 item from our intelligence that matches the question, with its source.',
    // the AI points did not pass the checks, but news naming the company was found
    // 22 Dec (Govind review #9 / #12): no "I could not write a checked summary" (it read like an error)
    named_list_intro: 'Our intelligence has no direct answer to this question. Here are the {n} items that name it, with their sources.',
    named_list_intro_one: 'Our intelligence has no direct answer to this question. Here is the 1 item that names it, with its source.',
    // 3 Dec: the AI step wrote nothing, but news very close to the question was found
    close_list_intro: 'Our intelligence has no direct answer to this question. Here are the {n} items closest to it, with their sources.',
    close_list_intro_one: 'Our intelligence has no direct answer to this question. Here is the 1 item closest to it, with its source.',
    // 3 Dec: what the SEC 10-K data could not give (seccheck #40-45)
    sec_no_year: 'Our SEC data has no 10-K of {name} for the period asked (the latest we hold is the {latest})',
    sec_ambiguous: '"{name}" fits more than one US-listed company ({candidates}), so no SEC 10-K was used for it',
    sec_part_of_year: 'Our SEC numbers are for whole fiscal years, so no number is given for {part}',
    sec_part: 'Our SEC numbers are whole-company totals, so no number is given for "{part}"',
    sec_no_number: 'Our SEC data has no stored {what} of {name} for the year asked',
    // 4 Dec (Sneha, Five Forces of Ulta: "No news found" under 4 forces
    // although its 10-K was read): the data is news, documents and 10-Ks
    no_news_for_heading: 'Nothing found in our intelligence for this.',
    // 3 Dec: the AI reply stopped before this heading (never said as "no news")
    heading_cut_off: 'Not covered: the reply stopped before this heading.',
    no_news_cell: 'not covered',
    evidence_title: 'How good the evidence is',
    limits_title: 'Not found or not done',
    // 27 Nov (Sneha): the old answer cards' wording
    sources_title: 'Key Signals Leading to This Intelligence',
    conflicts: 'Some sources give different numbers for the same thing (see the facts)',
    compare_by_code: 'The AI could not write the comparison, so the main items of each side are shown side by side instead',
    compare_by_code_point: 'main items found',
    // the comparison row made by code: how many news items each side's search found
    compare_count_point: 'items found in our intelligence',
    // one side of a comparison is the client itself and the data has no news about it
    own_not_compared: 'Our intelligence covers the market, not {name} itself, so {name} is not compared; the other side is shown',
    // 5 Dec: a comparison where no point had news on both sides is not shown
    compare_one_sided: 'No comparison table is shown: our intelligence gave both sides on too few points',
    // 4 Dec (test dashboard, "top cosmetic companies"): the main points
    // can rest on 10-K filings or documents too, not only news
    confidence: {
      good: 'Good evidence: several sources support the main points.',
      some: 'Some evidence: the answer rests on a few sources, so read it with care.',
      // 31 Dec: one source under the whole answer ("several sources support ..." stood there)
      one_source: 'Some evidence: the answer rests on one source, so read it with care.',
      // (a report or a filing speaks for itself)
      one_document: 'Good evidence: the answer comes from one document, shown as its source.',
      // 31 Dec: the answer itself says our intelligence does not have what was asked
      partly: 'Some evidence: our intelligence answers only a part of this question.',
      not_enough: 'Not enough evidence in our intelligence to answer this.',
    },
  },
  // The whole run of one question may take at most this long.
  RUN_TIME_LIMIT_MS: Number(process.env.DR_RUN_TIME_LIMIT_MS) || 90 * 1000,
  // Letters of a signal's summary passed on to the analysis jobs.
  // 29 Dec (Govind slide 22, "Whats Surventis 2030 targets?": 4 of the 6
  // targets sit after letter 600 of every summary, so no job ever saw them):
  // the whole summary is kept (the summaries are about 1,500 letters). How
  // much of it an AI job reads is set by AI_ITEMS_TEXT_BUDGET below.
  ITEM_TEXT_CHARS: 2000,

  // ── Step 8 (validateWorkflow.js) ───────────────────────────────────────
  // What the user sees when the list of jobs breaks a rule (nothing runs).
  PLAN_FAILED_MESSAGE:
    'I could not put together a safe way to answer this question. Please try asking it in a simpler way, ' +
    'for example one company, market or topic at a time.',
  // true = Step 8 also refuses jobs whose real code (Step 9) is not ready.
  // 25 Nov: every job the planner can use is built; the two that are not
  // (filter_data, forecast) are never planned. Kept off on purpose: if one
  // ever came, Step 9 marks it "not built" (recorded) and the rest of the
  // question is still answered, instead of refusing the whole question.
  REQUIRE_READY_JOBS: false,

  // ── Test tools ─────────────────────────────────────────────────────────
  // The chat playground page (/dynamic-rag/playground) shows what every
  // step did with a question. Only for testing on our own laptop: it opens
  // only when the .env file has DR_PLAYGROUND=on. Keep it OFF on the live
  // server.
  PLAYGROUND_ON: process.env.DR_PLAYGROUND === 'on',
  // On the TEST server the playground also needs a secret key in the link:
  //   http://<server>/dynamic-rag/playground?key=<DR_PLAYGROUND_KEY>
  // Without the right key the page says it is off. On the laptop leave
  // DR_PLAYGROUND_KEY out and the page opens without a key, as before.
  PLAYGROUND_KEY: process.env.DR_PLAYGROUND_KEY || '',
  // Previous Chats in the DI tab: at most this many chats in the list, and
  // this many messages when one chat is opened (chatHistory.js)
  HISTORY_MAX_CHATS: 100,
  HISTORY_MAX_MESSAGES: 200,

  // ── The client's own documents (custom sources) in the chat ────────────
  // Off unless .env says DR_CUSTOM_SOURCES=on. Off = the chat works exactly
  // as before (no document is ever searched).
  CUSTOM_SOURCES_ON: String(process.env.DR_CUSTOM_SOURCES || '').toLowerCase() === 'on',
  // 21 Dec (Govind's review #2, FMCG): an industry the user names must be the
  // subject of some news (a title, or the summary of at least this many news),
  // else the answer says the data has no news about it. Off unless .env says
  // DR_INDUSTRY_CHECK=on (off = exactly as before).
  INDUSTRY_CHECK_ON: /^(on|true|1|yes)$/i.test(String(process.env.DR_INDUSTRY_CHECK || '').trim()),
  INDUSTRY_SUMMARY_MIN: 3,
  // 28 Dec (Govind slides 18 / 19): the news found for an outside industry are checked by the AI
  // (one call per search, at most this many news, this many letters of each)
  INDUSTRY_ABOUT_MAX_ITEMS: 12,
  INDUSTRY_ABOUT_CHARS: 300,
  // After a news search, at most this many pieces of the client's documents
  // are added to what the AI reads ...
  CUSTOM_MAX_ITEMS: Number(process.env.DR_CUSTOM_MAX_ITEMS) || 5,
  // ... and only clearly related ones: meaning score at least this (the
  // same search model as the news, so the scores can be compared) ...
  CUSTOM_MIN_MEANING: Number(process.env.DR_CUSTOM_MIN_MEANING) || 0.45,
  // ... or one of the first places of the word search.
  CUSTOM_MAX_WORD_PLACE: 2,
  // What the screen and the AI call these sources
  CUSTOM_MODULE_NAME: 'Your documents',
  // A document says who or where it is about on its cover: a piece passes a
  // company / place asked when it names it, or when the first this-many
  // pieces of its document do (a 10-K page says "we", its cover says "Meta")
  CUSTOM_COVER_PIECES: 3,
  // An AI job reads at most max_items_to_ai (25) news items, as before; the
  // client's document pieces get their OWN places on top, at most this many
  // (so news never loses a place to a document, and a page found always
  // reaches the AI: doccheck 29 Nov, NIQ page 8 was found but ranked 20th)
  CUSTOM_MAX_TO_AI: 8,
  // 5 Dec (dbcheck #21 "What risks is YSL Beauty facing?": the YSL risk news,
  // 13th-14th in the YSL searches, lost their places to a general market
  // search; Sneha: reports must be rich): a risk analysis or a SWOT / PESTLE
  // / Five Forces gives one AI job this many news items (others: 25)
  DEEP_NEWS_MAX_TO_AI: 40,
  // A document piece is already cut to at most 200 words (customSources),
  // so the checks and the AI read it whole, up to this many letters (news:
  // ITEM_TEXT_CHARS / AI_ITEM_CHARS 600, as before). doccheck 29 Nov #19:
  // "We expect 2022 capital expenditures ..." was after letter 600.
  CUSTOM_ITEM_CHARS: 2500,
  // 5 Dec (doccheck #19, "How much money did Reality Labs lose in 2021?"):
  // a piece that ends inside a table is read on into the next piece of the
  // same document (the loss row was the first line of the next piece); the
  // two together are read up to this many letters
  CUSTOM_JOINED_CHARS: 4000,

  // ── SEC 10-K filings in the chat (Layer 2, design: claude/secSourceDesign.md) ──
  // Off unless .env says DR_SEC_SOURCES=on. Off = the chat works exactly as
  // before (SEC data is never read).
  SEC_SOURCES_ON: String(process.env.DR_SEC_SOURCES || '').toLowerCase() === 'on',
  // What the screen and the AI call these sources
  SEC_MODULE_NAME: 'SEC 10-K',
  // A filing piece is kept only when it is this close in meaning to the
  // question (the same search model as the news and the documents)
  SEC_MIN_MEANING: Number(process.env.DR_SEC_MIN_MEANING) || 0.45,
  // Pieces read per search (each company: the whole filing + the usual
  // sections, taken in turn)
  SEC_SEARCH_LIMIT: 12,
  // At most this many filing pieces reach the AI, in their OWN places after
  // the news and the documents (news never loses a place)
  SEC_MAX_TO_AI: 4,
  // 3 Dec (Sneha: SWOT / PESTLE / Five Forces read the company's real 10-K
  // text): a framework question gets more filing pieces (its headings need
  // facts from the business, risks and MD&A sections) ...
  // 4 Dec (Sneha: "very less data" in frameworks and risk analyses; an
  // industry framework also reads the 10-K of the industry's 3 largest
  // companies): up to 15 pieces to the AI, up to 8 per company per search
  SEC_FRAMEWORK_MAX_TO_AI: 15,
  SEC_DEEP_PIECES_PER_COMPANY: 8,
  // 4 Dec (Sneha: "the risks should be shown under different risk headings"):
  // the risks step puts each risk under one of these headings (in this
  // order); a risk that fits none goes under a short heading the AI names.
  // A fixed heading with no risk is said under "Not found or not done".
  RISK_HEADINGS: ['Regulatory and legal', 'Market and competition', 'Operations and supply chain', 'Financial', 'Technology and cyber', 'Reputation and ESG'],
  RISKS_PER_HEADING: 5,
  // 4 Dec: two compare sides that found mostly the same news (this share of
  // the smaller side or more) get no "news items found" row
  COMPARE_SAME_NEWS_SHARE: 0.5,
  // 29 Dec (Govind, Slack: "ee count venda" on the "items found" row): the
  // last row of a comparison table, how many items each side found, is not
  // added (true = added again, as before)
  COMPARE_COUNT_ROW: false,
  // 5 Dec (Sneha, "What did L'Oréal do with NVIDIA?"): a comparison table is
  // shown only when at least this share of its rows have news on two sides
  // (else it is left out when other parts answer; said in the limits)
  COMPARE_MIN_TWO_SIDED_SHARE: 0.5,
  RISKS_MAX: 20,
  AI_RISKS_TOKENS: 3000,
  // 4 Dec (Sneha): a framework / risk analysis of an INDUSTRY (no company
  // named) reads the 10-K text of its SEC_INDUSTRY_LEADERS largest companies
  // by revenue; a search waits at most SEC_LEADERS_WAIT_MS for their pick
  SEC_INDUSTRY_LEADERS: 3,
  SEC_LEADERS_WAIT_MS: 10000,
  // 3 Dec (seccheck q21-23 steps: SWOT / PESTLE / Five Forces filled only 1
  // or 2 headings, "No news found" under the rest although the news was
  // there): the summary under fixed headings may be up to 4 points per
  // heading, so its reply gets room for them (the 1200 of a plain summary
  // held about 4 to 7 points and was cut off)
  AI_SUMMARISE_TOKENS: 1200,
  // 4 Dec (Sneha, test dashboard: "very less points" in SWOT / PESTLE / Five
  // Forces): up to SUMMARISE_POINTS_PER_HEADING points under each fixed
  // heading (3 to 5 asked), each with a line on why it matters; the reply
  // gets room for them. A summary with no headings keeps SUMMARISE_MAX_POINTS.
  AI_SUMMARISE_TOKENS_PER_HEADING: 750,
  SUMMARISE_POINTS_PER_HEADING: 5,
  SUMMARISE_MAX_POINTS: 12,
  // 3 Dec (dbcheck #58, "Should we worry about mercury in face creams?"):
  // the risks step wrote NOTHING (an empty reply) although the search found
  // news very close to the question (0.70 to 0.78). Then the closest news is
  // shown as a list ("some evidence") instead of "does not answer". Only
  // when the best news is at least STRONG_NEWS_MIN_SCORE close; the news
  // listed is at most STRONG_NEWS_BELOW_BEST below the best, at most
  // STRONG_NEWS_MAX items. (When the AI wrote points that all failed the
  // checks, nothing changes: that still says "does not answer".)
  STRONG_NEWS_MIN_SCORE: 0.70,
  STRONG_NEWS_BELOW_BEST: 0.08,
  STRONG_NEWS_MAX: 8,
  // ... and the pieces of those sections (Items 1, 1A, 7) are kept by their
  // ORDER of closeness, with no meaning floor (seccheck #22 / #23: "PESTLE
  // analysis of Delta Air Lines" found 0 pieces at 0.45 and at 0.25: a
  // framework word is far in meaning from any filing text; these sections
  // ARE the company's own business, risks and MD&A, so the closest of them
  // are used, at most SEC_PIECES_PER_COMPANY per search)
  SEC_FRAMEWORK_MIN_MEANING: 0,
  // A filing piece is read whole up to this many letters (like documents)
  SEC_ITEM_CHARS: 2500,
  // Industry groups from SEC's own industry code (companies.sic_description):
  // when no SEC industry name holds the word asked, the names this close in
  // meaning (and within the margin of the best) are used, at most this many,
  // each shown as its own group (set from the real scores, 29 Nov)
  SEC_INDUSTRY_MIN: 0.55,
  SEC_INDUSTRY_MARGIN: 0.12,
  SEC_INDUSTRY_MAX_NAMES: 4,
  // Rankings: "top N" (when no number is asked) and the most rows shown
  SEC_RANK_DEFAULT: 10,
  SEC_RANK_MAX: 20,
  // The company list is read again after this long
  SEC_COMPANIES_REFRESH_MS: 60 * 60 * 1000,
  // Every SEC read has this time limit; a slow or failing read is a note
  // only, the answer goes on with news and documents
  SEC_TIMEOUT_MS: 8000,
  // 4 Dec (dbcheck #30: the NVIDIA search "took longer than 20 s" and lost
  // its news): the SEC read runs INSIDE a search job, after the news and
  // documents, so it only gets the time left in that job minus this margin;
  // less than SEC_MIN_TIME_MS left = not read (noted), the news are kept
  SEC_JOB_MARGIN_MS: 1500,
  SEC_MIN_TIME_MS: 1000,
  // Filing text, set from the real checks of 29 Nov (secWordsCheck.txt):
  // a piece found by the WORD search (it holds a word of the question) is
  // kept from this meaning on (the 4 real tariff pieces scored 0.30-0.42)
  SEC_WORD_MIN_MEANING: 0.30,
  // a word held by more than this share of one filing's pieces says nothing
  // ("sales") and is not counted
  SEC_WORD_COMMON_SHARE: 0.4,
  // the most used English words ("what", "have", "company") are never
  // looked for (their place in data/englishWords.txt)
  SEC_WORD_COMMON_RANK: 200,
  // a piece with this many numbers per word or more is a money table:
  // left out (text pieces 0.00-0.18, tables 0.41-0.74); in the pieces
  // kept, a row of this many numbers in a row is taken out of the text
  SEC_TABLE_RATIO: 0.30,
  SEC_TABLE_RUN: 3,
  // "top N airline companies": the companies the AI picked for an industry
  // are kept this long, so the same question gets the same list
  SEC_PICK_CACHE_MS: 60 * 60 * 1000,
  // the most companies the AI may pick for one industry
  SEC_PICK_MAX: 30,
  // 4 Dec: the pick reply also writes what each company it checked mainly
  // sells ("checked"), so it needs more room than the ticker list alone
  SEC_PICK_TOKENS: 3000,
  // 4 Dec (seccheck q104, J&J missing from "top pharma companies"): the run
  // notes name this many of the largest companies of the picks' own SEC
  // industry that the AI did not pick, with what the AI wrote about them
  SEC_NOT_PICKED_SHOWN: 5,
  // A search naming companies: at most this many SEC companies are read,
  // and at most this many text pieces of each are added (the AI then gets
  // at most SEC_MAX_TO_AI text pieces in all)
  SEC_MAX_COMPANIES: 3,
  SEC_PIECES_PER_COMPANY: 6,
  // the stored numbers (one short line each) get their own places too
  SEC_MAX_NUMBERS_TO_AI: 15,
  // A ranking ("top 10 airline companies") runs NEXT TO the searches (never
  // inside a search job, whose time limit is 20 s): it may take this long,
  // its AI call included; slower = a note only, the answer goes on
  SEC_RANK_TIMEOUT_MS: 30000,
  // What the answer says for a ranking (code, not AI)
  SEC_TEXT: {
    ranking_confidence: 'Good evidence: the numbers come from the companies own SEC 10-K filings.',
    ranking_summary: 'By {metric} in fiscal year {year}, the {first} in our SEC data are {list}.',
  },

  // ── The signal (sub-tab) the question is about comes first (25 Dec) ──────
  // Each client's switched-on signals (admin.client_signals -> admin.signals:
  // name + definition, with its sub-tab) are turned into meaning numbers by
  // the same LOCAL model the search uses (no AI call, no credit), once per
  // client. A question clearly closest to some signals gets their news put
  // first, and up to SIGNAL_BACKFILL_MAX newest news of those signals are
  // added; news of every other tab stays in, after them. A broad question
  // (no signal clearly closest) changes nothing. DR_SIGNAL_PRIORITY=off
  // turns it off (then the chat is exactly as before).
  SIGNAL_PRIORITY_ON: !/^(off|false|0|no)$/i.test(String(process.env.DR_SIGNAL_PRIORITY || 'on').trim()),
  // a signal is picked when its closeness is at least SIGNAL_MIN_SIM, within
  // SIGNAL_MARGIN of the closest one, and the closest is SIGNAL_GAP above the
  // middle closeness of all the client's signals (a broad question is flat)
  SIGNAL_MIN_SIM: Number(process.env.DR_SIGNAL_MIN_SIM || 0.45),
  SIGNAL_MARGIN: Number(process.env.DR_SIGNAL_MARGIN || 0.05),
  SIGNAL_GAP: Number(process.env.DR_SIGNAL_GAP || 0.2),
  SIGNAL_MAX_PICKED: 3,
  // 25 Dec (checkSignalMatch on the real signals): 3 or more about equally
  // close ("latest policy updates": 0.54 / 0.53 / 0.52) = nothing stands out
  // = a broad question; and when the question names the tab itself ("latest
  // policies"), a category inside that tab goes first only when this close
  SIGNAL_TOO_MANY: 3,
  // 25 Dec (Sneha: "we cannot fix words like opportunities and leads"): the
  // TAB a question is about, by meaning (its name + its own sub-tabs), when
  // no signal or category stands out: picked when this close and this far
  // above the next tab
  SIGNAL_TAB_MIN: Number(process.env.DR_SIGNAL_TAB_MIN || 0.4),
  SIGNAL_TAB_GAP: Number(process.env.DR_SIGNAL_TAB_GAP || 0.1),
  SIGNAL_TAB_NAMED_MIN: Number(process.env.DR_SIGNAL_TAB_NAMED_MIN || 0.65),
  SIGNAL_BACKFILL_MAX: 6,
  // 26 Dec (dashboard "Who was appointed CFO at Indian paint companies in December?"): when only a whole TAB
  // goes first (no signal or category picked: by the question step AI or by meaning), only its best
  // TAB_FIRST_MAX news go first; the rest compete by meaning with every tab. The AI named Competitive Radar
  // in some runs and Market Dynamics in others, and all 20 places went to that tab (the CFO news of the
  // other tab were cut). A signal or category pick is unchanged.
  TAB_FIRST_MAX: Number(process.env.DR_TAB_FIRST_MAX || 8),
  // an "industry" the AI wrote that is this close to a signal is a kind of
  // news ("private equity"), not an industry: it is not checked as one
  SIGNAL_KIND_SIM: Number(process.env.DR_SIGNAL_KIND_SIM || 0.58),
  SIGNAL_CACHE_MS: 6 * 60 * 60 * 1000,
  // the first question of a client waits at most this long for the signals
  SIGNAL_WAIT_MS: 4000,

  // ── Find Opportunities (OPP) data in the chat (19 Dec) ───────────────────
  // Off unless .env says DR_OPP_IN_CHAT=on. Off = the chat works exactly as
  // before (OPP rows are never searched, never written to the search index).
  // On: each OPP list row (opp_opportunities = one company + one type, what
  // the Find Opportunities tab lists) is one more source, searched like the
  // other tabs; a source opens that row in the Find Opportunities tab.
  OPP_IN_CHAT_ON: /^(on|true|1|yes)$/i.test(String(process.env.DR_OPP_IN_CHAT || '').trim()),
  // The module's name in admin.modules (its id is looked up by this name,
  // the same way the OPP pipeline does)
  OPP_MODULE_NAME: 'Find Opportunities',
};
