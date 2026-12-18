/**
 * modules/bookmarks/bookmarkModules.js
 *
 * Which things a dashboard user can bookmark, kept in ONE list.
 * Adding a module later = one more entry here. The table (public.user_bookmarks)
 * never changes for a new module.
 *
 * Each entry:
 *   module, itemType : what the bookmark row stores (with the item id)
 *   table            : where the item lives. Every one of these tables has id + client_id,
 *                      so the code can check the item belongs to the user's client.
 *   extra            : optional table the dashboard list shows the item from (a _live view
 *                      or the latest snapshot). Only used to show more details, never to
 *                      decide if the item exists. key = its column that holds the item id.
 *   showOnlyIf       : optional. An item that fails it is not shown and cannot be saved
 *                      (but its bookmark is kept, for example an unpublished post).
 *   tab, label       : the dashboard tab that opens the item, and the name shown on the
 *                      Bookmarks page. The Bookmarks page reads these from the reply,
 *                      so a new module needs no change there.
 *   title, summary, category, impact : columns tried in order (the first one with a value wins).
 *
 * Not here on purpose (Sneha, 12 Dec): Competitive Intelligence strategic shifts,
 * Decision Intelligence answers. Find Opportunities rows added 18 Dec (module 'opportunities', item 'opportunity').
 */

'use strict';

// general notes on the Bookmarks page ("Add Note"): not about any item
const NOTE_MODULE = 'note';
const NOTE_TYPE = 'note';

const SIGNAL_TITLE = ['signal_title', 'title', 'headline'];
const SIGNAL_SUMMARY = ['summary', 'description'];

const BOOKMARK_MODULES = [
  {
    module: 'policy',
    itemType: 'signal',
    table: 'policy_signals',
    tab: 'policy_risk_monitor',
    label: 'Policy & Risk Monitor',
    title: SIGNAL_TITLE,
    summary: SIGNAL_SUMMARY,
    category: ['category', 'signal_category'],
    impact: ['impact_level'],
  },
  {
    module: 'sustainability',
    itemType: 'signal',
    table: 'sustainability_signals',
    tab: 'sustainability_intelligence',
    label: 'Sustainability Intelligence',
    title: SIGNAL_TITLE,
    summary: SIGNAL_SUMMARY,
    category: ['category', 'signal_category'],
    impact: ['impact_level'],
  },
  {
    module: 'market',
    itemType: 'card',
    table: 'market_insights',
    extra: { table: 'market_insights_live', key: 'id' },
    tab: 'market_dynamics',
    label: 'Market Dynamics',
    title: ['title', 'insight_title', 'signal_name', 'name'],
    summary: ['summary', 'insight_text', 'description'],
    category: ['category', 'sector'],
    impact: ['relevance_level_live', 'relevance_level', 'impact_level'],
  },
  {
    module: 'outlook',
    itemType: 'trend',
    table: 'trend_clusters',
    extra: { table: 'trend_snapshots_latest', key: 'trend_id' },
    tab: 'foreward_outlook',
    label: 'Forward Outlook',
    title: ['title', 'trend_name', 'name', 'cluster_name'],
    summary: ['write_up.summary', 'summary', 'description'],
    category: ['category', 'sector'],
    impact: ['write_up.impact', 'impact_level'],
  },
  {
    module: 'competitor',
    itemType: 'card',
    table: 'competitor_changes',
    extra: { table: 'competitor_changes_live', key: 'id' },
    tab: 'competitive_radar',
    label: 'Competitive Intelligence',
    title: ['title', 'headline', 'change_title', 'signal_title'],
    summary: ['summary', 'description'],
    category: ['category', 'activity_type', 'change_type'],
    impact: ['impact_level', 'significance'],
  },
  {
    module: 'vom',
    itemType: 'post',
    table: 'vom_posts',
    showOnlyIf: (row) => row.status === 'published',
    tab: 'voice_of_customer',
    label: 'Voice of Market',
    title: ['title'],
    summary: ['body'],
    category: [],
    impact: [],
  },
  {
    module: 'opportunities',
    itemType: 'opportunity',
    table: 'opp_opportunities',
    tab: 'find_opportunities',
    label: 'Find Opportunities',
    title: ['headline'],
    summary: ['summary', 'fit_reason'],
    category: ['opportunity_type'],
    impact: [],
  },
];

const byKey = new Map(BOOKMARK_MODULES.map((m) => [`${m.module}/${m.itemType}`, m]));

/**
 * The entry for a module (and item type). itemType may be left out when the
 * module has only one kind of item. Returns null when not bookmarkable.
 */
function moduleOf(module, itemType) {
  const mod = String(module || '').trim();
  if (itemType) return byKey.get(`${mod}/${String(itemType).trim()}`) || null;
  const all = BOOKMARK_MODULES.filter((m) => m.module === mod);
  return all.length === 1 ? all[0] : null;
}

module.exports = { BOOKMARK_MODULES, NOTE_MODULE, NOTE_TYPE, moduleOf };
