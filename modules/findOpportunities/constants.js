/**
 * modules/findOpportunities/constants.js
 *
 * Shared settings for Find Opportunities (OPP): only run limits (numbers). All lists are in the database.
 * (FO = Forward Outlook. This module is Find Opportunities = OPP.)
 *
 * Nothing in this file is about one client or one industry.
 * The 12 opportunity TYPES and their meanings are NOT here: they live in the database
 * (admin.signals, meaning in signal_definition), because each client ticks them in Monitoring Scope.
 */

// The module's name in admin.modules (its id is looked up by this name)
const OPP_MODULE_NAME = 'Find Opportunities';

const LIMITS = {
  FIRST_RUN_DAYS: 90,          // first run for a client looks back 90 days (same as the list), so the list is not empty
  DAILY_RUN_DAYS: 3,           // normal daily run looks back 3 days (overlap is safe: repeated links are removed)
  ARTICLE_CHARS_FOR_AI: 6000,  // article text the AI reads later (start of the article)
  MAX_SEARCHES_PER_RUN: 40,    // safety limit on search cost per client per run
  MERGE_DAYS: 15,              // same company + same type within 15 days = the same list row
  SAME_EVENT_DAYS: 2,          // two links about one row within 2 days = one signal (the other link is kept as an extra link)
  HISTORY_DAYS: 180,           // the panel shows the company's signals of the last 6 months
  LIST_DAYS: 90,               // the list shows rows of the last 90 days by default
  NEW_LABEL_DAYS: 2,           // "New" = updated in the last 2 days and not opened by this user
  WAIT_FOR_OTHERS_MAX_MINUTES: 240,   // a scheduled run first waits until the other modules' jobs are finished
                                      // (they share the AI limit); after this long it starts anyway
  WAIT_CHECK_EVERY_MINUTES: 2,        // how often it checks whether the other jobs are finished
  LINKS_PER_SEARCH: 25,        // links asked per search (the shared fetcher gives 100 by default: far too many
                               // for OPP - each link later costs one AI call, and the AI allows 50 calls a minute for ALL modules)
};

// The industry list and the search words of each type are NOT here: they are in the database
//   public.opp_industries  (name, meaning, search_words, not_for)  - the "Who buys from this client" chips
//   admin.signals.search_words                                    - the "what happened" words of each type
// collectNews.js loadIndustries / readClientProfile read them.

module.exports = { OPP_MODULE_NAME, LIMITS };
