/**
 * modules/findOpportunities/constants.js
 *
 * Shared settings for Find Opportunities (OPP). Change numbers and lists here, not in the code.
 * (FO = Forward Outlook. This module is Find Opportunities = OPP.)
 *
 * Nothing in this file is about one client. The lists work for every client and every industry.
 * The 12 opportunity TYPES and their meanings are NOT here: they live in the database
 * (admin.signals, meaning in signal_definition), because each client ticks them in Monitoring Scope.
 */

// The module's name in admin.modules (its id is looked up by this name)
const OPP_MODULE_NAME = 'Find Opportunities';

const LIMITS = {
  FIRST_RUN_DAYS: 30,          // first run for a client looks back 30 days, so the list is not empty
  DAILY_RUN_DAYS: 3,           // normal daily run looks back 3 days (overlap is safe: repeated links are removed)
  ARTICLE_CHARS_FOR_AI: 6000,  // article text the AI reads later (start of the article)
  MAX_SEARCHES_PER_RUN: 40,    // safety limit on search cost per client per run
  MERGE_DAYS: 15,              // same company + same type within 15 days = the same list row
  SAME_EVENT_DAYS: 2,          // two links about one row within 2 days = one signal (the other link is kept as an extra link)
  HISTORY_DAYS: 180,           // the panel shows the company's signals of the last 6 months
  LIST_DAYS: 90,               // the list shows rows of the last 90 days by default
  NEW_LABEL_DAYS: 2,           // "New" = updated in the last 2 days and not opened by this user
  LINKS_PER_SEARCH: 25,        // links asked per search (the shared fetcher gives 100 by default: far too many
                               // for OPP - each link later costs one AI call, and the AI allows 50 calls a minute for ALL modules)
};

/**
 * The fixed industry list (39). Used for:
 *   - the client's "who buys from us" list (admin.client_icp.context_json.target_customer_industries)
 *   - the industry the AI gives each company (it may ONLY pick from this list)
 *   - the screen (industry column + icon)
 * meaning     = what the industry covers (goes into the AI instructions later)
 * searchWords = how these companies are named in a news search ("hotels, resorts and travel companies")
 * notFor      = (optional) types that make no sense for this industry: no search is built for that pair
 *               (same rule for every client, e.g. a government agency never "raises funding")
 */
const INDUSTRIES = {
  // Finance
  'Banking':                    { meaning: 'Banks',                                                          searchWords: 'banks' },
  'Fintech':                    { meaning: 'Payment apps, digital wallets, online lending, money-tech startups', searchWords: 'fintech and digital payments companies' },
  'Insurance':                  { meaning: 'Insurance companies',                                            searchWords: 'insurance companies' },
  'Asset Management':           { meaning: 'Investment firms, wealth managers, funds',                       searchWords: 'asset and wealth management firms' },
  'Financial Services':         { meaning: 'Other money businesses: brokers, exchanges, credit agencies',    searchWords: 'financial services companies' },
  // Technology
  'Software':                   { meaning: 'Software, apps, SaaS, cloud',                                    searchWords: 'software and SaaS companies' },
  'Cybersecurity':              { meaning: 'Security software and services',                                 searchWords: 'cybersecurity companies' },
  'Semiconductors':             { meaning: 'Chips and electronics parts',                                    searchWords: 'semiconductor companies' },
  'Telecommunications':         { meaning: 'Mobile, internet and network companies',                         searchWords: 'telecom operators' },
  // Health
  'Healthcare':                 { meaning: 'Hospitals, clinics, health providers',                           searchWords: 'hospitals and healthcare providers' },
  'Pharmaceuticals':            { meaning: 'Medicine makers',                                                searchWords: 'pharmaceutical companies' },
  'Biotechnology':              { meaning: 'Biotech and life-science research',                              searchWords: 'biotech companies' },
  'MedTech':                    { meaning: 'Medical devices and equipment',                                  searchWords: 'medical device companies' },
  'Health & Wellness':          { meaning: 'Spas, gyms, wellness centres',                                   searchWords: 'spa, gym and wellness centre companies' },
  // Consumer
  'Retail & E-Commerce':        { meaning: 'Shops, supermarkets, department stores, malls, online stores',   searchWords: 'retail chains, department stores and online retailers' },
  'Consumer Goods':             { meaning: 'Makers of everyday products: household, apparel, electronics',   searchWords: 'consumer goods companies' },
  'Beauty & Personal Care':     { meaning: 'Cosmetics, skincare, salons',                                    searchWords: 'beauty and personal care companies' },
  'Food & Beverage':            { meaning: 'Food and drink makers, restaurant chains',                       searchWords: 'food and beverage companies and restaurant chains' },
  'Travel & Hospitality':       { meaning: 'Hotels, resorts, travel companies',                              searchWords: 'hotels, resorts and travel companies' },
  'Media & Entertainment':      { meaning: 'TV, publishing, gaming, events',                                 searchWords: 'media and entertainment companies' },
  // Industry & manufacturing
  'Industrial Automation':      { meaning: 'Robots, factory automation',                                     searchWords: 'industrial automation and robotics companies' },
  'Heavy Machinery':            { meaning: 'Big equipment makers',                                           searchWords: 'heavy machinery manufacturers' },
  'Chemicals & Materials':      { meaning: 'Chemicals, plastics, materials',                                 searchWords: 'chemicals and materials companies' },
  'Aerospace & Defense':        { meaning: 'Aircraft, defence',                                              searchWords: 'aerospace and defence companies' },
  'Automotive & EV':            { meaning: 'Cars, electric vehicles, auto parts',                            searchWords: 'automotive and electric vehicle companies' },
  'Forestry & Packaging':       { meaning: 'Paper, wood, packaging',                                         searchWords: 'packaging and paper companies' },
  'Engineering & Construction': { meaning: 'Builders, contractors, infrastructure, civil engineering',       searchWords: 'construction and engineering companies' },
  // Energy & resources
  'Energy & Utilities':         { meaning: 'Oil, gas, power, water companies',                               searchWords: 'energy and utility companies' },
  'Clean Energy':               { meaning: 'Solar, wind, batteries, hydrogen',                               searchWords: 'renewable and clean energy companies' },
  'Metals & Mining':            { meaning: 'Mining and metals',                                              searchWords: 'mining and metals companies' },
  'Agriculture':                { meaning: 'Farming, agri-tech',                                             searchWords: 'agriculture and agritech companies' },
  // Transport & trade
  'Supply Chain':               { meaning: 'Logistics, warehousing, delivery',                               searchWords: 'logistics and warehousing companies' },
  'Transportation':             { meaning: 'Rail, road, trucking, airlines',                                 searchWords: 'transport companies and airlines' },
  'Maritime & Freight':         { meaning: 'Shipping, ports',                                                searchWords: 'shipping and port companies' },
  'Wholesale & Distribution':   { meaning: 'Distributors, wholesalers and importers that bring brands into a country', searchWords: 'distributors, wholesalers and importers' },
  // Other
  'Real Estate':                { meaning: 'Property developers, real estate firms',                         searchWords: 'real estate developers' },
  'Education':                  { meaning: 'Schools, universities, ed-tech',                                 searchWords: 'schools, universities and edtech companies' },
  'Government & Public Sector': { meaning: 'Government bodies, public agencies',                             searchWords: 'government agencies',
                                  // public bodies do not raise funding, win contracts, merge, launch products or report profits
                                  notFor: ['Investments & Funding', 'Contracts & Business Wins', 'M&A Activity', 'Product Launches', 'Business Performance'] },
  'Professional Services':      { meaning: 'Consulting, legal, accounting, agencies',                        searchWords: 'consulting, legal and accounting firms' },
};

/**
 * How each of the 12 types usually reads in a news headline (only used to build news searches).
 * Key = the type name exactly as in admin.signals.signal_name.
 * A type ticked in the database but missing here -> searched with its own name (never skipped silently).
 */
const TYPE_SEARCH_WORDS = {
  'Investments & Funding':     'raise new funding or investment',
  'Leadership & Hiring':       'appoint a new CEO, chief officer or head',
  'Geographic Expansion':      'expand into a new country or market',
  'Facility Expansion':        'open a new store, office, plant or warehouse',
  'M&A Activity':              'acquire or merge with another company',
  'Contracts & Business Wins': 'win a new contract or deal',
  'Procurement & Tenders':     'issue a tender or request for proposals',
  'Partnerships & Alliances':  'announce a new partnership',
  'Product Launches':          'launch a new product or service',
  'Technology Adoption':       'roll out new technology or a new digital platform',
  'Strategic Initiatives':     'announce a new strategy or transformation plan',
  'Business Performance':      'report record revenue or strong growth',
};

module.exports = { OPP_MODULE_NAME, LIMITS, INDUSTRIES, TYPE_SEARCH_WORDS };
