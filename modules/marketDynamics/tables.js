'use strict';

/**
 * modules/marketDynamics/tables.js
 *
 * The table names Market Dynamics v2 writes to, kept in ONE place.
 *
 * While the new build was being tested the tables were called md_cards and md_signals.
 * After the switch the live names are market_insights and market_dynamics_signals
 * (the old tables were renamed to *_old). Keeping the names here means a future
 * switch is one small change, not a search through every file.
 *
 * Each name can also be set from the environment, so a test run can point at
 * different tables without touching the code.
 */
module.exports = {
  CARDS: process.env.MD2_CARDS_TABLE || 'market_insights',
  SIGNALS: process.env.MD2_SIGNALS_TABLE || 'market_dynamics_signals',
  VERSIONS: process.env.MD2_VERSIONS_TABLE || 'md_card_versions',
  TAGS: process.env.MD2_TAGS_TABLE || 'md_signal_tags',
};
