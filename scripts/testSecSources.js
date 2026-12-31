/**
 * scripts/testSecSources.js
 *
 * Offline tests for modules/dynamicRag/secSources.js (SEC 10-K data, read
 * only). No database, no Qdrant, no AI: a fake store with cases taken from
 * the real checks of 29 Nov (Estée Lauder's real numbers, the CDNS 2022
 * duplicate, the tariff pieces only the word search found, money tables,
 * the competitors piece labelled Item 2, Boeing vs the airlines).
 *
 * Run: node scripts/testSecSources.js
 */

const sec = require('../modules/dynamicRag/secSources');

let passed = 0;
let failed = 0;
async function check(name, fn) {
  let r;
  try { r = await fn(); } catch (e) { r = { error: e.message }; }
  if (r === true) { passed += 1; console.log(`  PASS  ${name}`); } else { failed += 1; console.log(`  FAIL  ${name}  -> ${JSON.stringify(r).slice(0, 500)}`); }
}
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// ── Fake data ───────────────────────────────────────────────────────────
const COMPANIES = [
  { id: 1, ticker: 'EL', cik: '1001250', company_name: 'Estée Lauder Companies (The)', sector: 'Consumer Staples', sic: '2844', sic_description: 'Perfumes, Cosmetics & Other Toilet Preparations' },
  { id: 2, ticker: 'ULTA', company_name: 'Ulta Beauty', sector: 'Consumer Discretionary', sic: '5990', sic_description: 'Retail-Retail Stores, NEC' },
  { id: 3, ticker: 'PG', company_name: 'Procter & Gamble', sector: 'Consumer Staples', sic: '2840', sic_description: 'Soap, Detergents, Cleang Preparations, Perfumes, Cosmetics' },
  { id: 4, ticker: 'KVUE', company_name: 'Kenvue', sector: 'Consumer Staples', sic: '2844', sic_description: 'Perfumes, Cosmetics & Other Toilet Preparations' },
  { id: 5, ticker: 'DAL', company_name: 'Delta Air Lines', sector: 'Industrials', sic: '4512', sic_description: 'Air Transportation, Scheduled' },
  { id: 6, ticker: 'UAL', company_name: 'United Airlines Holdings', sector: 'Industrials', sic: '4512', sic_description: 'Air Transportation, Scheduled' },
  { id: 7, ticker: 'BA', company_name: 'Boeing', sector: 'Industrials', sic: '3721', sic_description: 'Aircraft' },
  { id: 8, ticker: 'FDX', company_name: 'FedEx', sector: 'Industrials', sic: '4513', sic_description: 'Air Courier Services' },
  { id: 9, ticker: 'NVDA', company_name: 'NVIDIA Corp', sector: 'Technology', sic: '3674', sic_description: 'Semiconductors & Related Devices' },
  { id: 10, ticker: 'INTC', company_name: 'Intel', sector: 'Information Technology', sic: '3674', sic_description: 'Semiconductors & Related Devices' },
  { id: 11, ticker: 'GIS', company_name: 'General Mills', sector: 'Consumer Staples', sic: '2040', sic_description: 'Grain Mill Products' },
  { id: 12, ticker: 'GM', company_name: 'General Motors', sector: 'Consumer Discretionary', sic: '3711', sic_description: 'Motor Vehicles & Passenger Car Bodies' },
  { id: 13, ticker: 'BAC', company_name: 'Bank of America', sector: 'Financials', sic: '6021', sic_description: 'National Commercial Banks' },
  { id: 14, ticker: 'META', company_name: 'Meta Platforms', sector: 'Communication Services', sic: '7370', sic_description: 'Services-Computer Programming, Data Processing, Etc.' },
  { id: 15, ticker: 'ON', company_name: 'ON Semiconductor', sector: 'Information Technology', sic: '3674', sic_description: 'Semiconductors & Related Devices' },
  { id: 16, ticker: 'CDNS', company_name: 'Cadence Design Systems', sector: 'Information Technology', sic: '7372', sic_description: 'Services-Prepackaged Software' },
  { id: 17, ticker: 'ADM', company_name: 'Archer Daniels Midland', sector: 'Consumer Staples', sic: '2070', sic_description: 'Fats & Oils' },
  { id: 18, ticker: 'GOOGL', cik: '1652044', company_name: 'Alphabet Inc. (Class A)', sector: 'Communication Services', sic: '7370', sic_description: 'Services-Computer Programming, Data Processing, Etc.' },
  { id: 19, ticker: 'GOOG', cik: '1652044', company_name: 'Alphabet Inc. (Class C)', sector: 'Communication Services', sic: '7370', sic_description: 'Services-Computer Programming, Data Processing, Etc.' },
  { id: 20, ticker: 'LUV', company_name: 'Southwest Airlines', sector: 'Industrials', sic: '4512', sic_description: 'Air Transportation, Scheduled' },
];
const fact = (ticker, year, metric, value, filing = 1) => ({ ticker, fiscal_year: year, metric_name: metric, metric_value: value, unit: 'USD', filing_id: filing });
const FACTS = [
  // Estée Lauder, real (secSourcesCheck.txt, 29 Nov)
  fact('EL', 2021, 'Revenue', 16215000000), fact('EL', 2022, 'Revenue', 17737000000), fact('EL', 2023, 'Revenue', 15910000000),
  fact('EL', 2024, 'Revenue', 15608000000), fact('EL', 2025, 'Revenue', 14326000000),
  fact('EL', 2024, 'NetIncome', 409000000), fact('EL', 2025, 'NetIncome', -1133000000), fact('EL', 2025, 'TotalAssets', 19892000000),
  fact('ULTA', 2025, 'Revenue', 11296000000), fact('PG', 2025, 'Revenue', 84284000000), fact('KVUE', 2025, 'Revenue', 15124000000),
  fact('DAL', 2025, 'Revenue', 63364000000), fact('UAL', 2025, 'Revenue', 59070000000), fact('BA', 2025, 'Revenue', 89463000000),
  fact('LUV', 2025, 'Revenue', 28063000000),
  fact('NVDA', 2025, 'Revenue', 130497000000), fact('INTC', 2025, 'Revenue', 52853000000), fact('ON', 2025, 'Revenue', 7082000000),
  fact('NVDA', 2024, 'Revenue', 60922000000),
  // CDNS 2022: stored twice (real data issue); filing 51 is the later filing
  fact('CDNS', 2022, 'Revenue', 3561718000, 50), fact('CDNS', 2022, 'Revenue', 3561720000, 51),
];
const FILINGS = [
  { company_id: 1, fiscal_year: 2024, filing_date: '2024-08-19', source_url: 'https://www.sec.gov/Archives/edgar/data/1001250/000100125024000116/el-20240630.htm' },
  { company_id: 1, fiscal_year: 2025, filing_date: '2025-08-20', source_url: 'https://www.sec.gov/Archives/edgar/data/1001250/000100125025000099/el-20250630.htm' },
  { company_id: 5, fiscal_year: 2025, filing_date: '2026-02-10', source_url: 'https://www.sec.gov/Archives/edgar/data/27904/x/dal-20251231.htm' },
];

// Filing pieces. `score` = how close in meaning to ANY question here (the
// fake search model gives every question the same vector); Qdrant has the
// vectors and no text; chunks_meta has the text. p9 has NO text.
const P = (id, ticker, year, item, score, text) => ({ id, ticker, fiscal_year: year, item_code: item, score, text });
const POINTS = [
  P('p1', 'EL', 2025, 'Item 1A', 0.62, 'Our business could be harmed by changes in consumer preferences and by disruptions in travel retail, including in China and Asia.'),
  P('p2', 'EL', 2025, 'Item 8', 0.68, 'Net sales 15,608 14,326 (1,133) 409 19,892 21,677 2,875 2,408 1,010 Total'),
  P('p3', 'EL', 2025, 'Item 2', 0.42, 'We compete against a number of global companies. Our competitors include Procter & Gamble, LVMH, Chanel and Shiseido.'),
  P('p4', 'EL', 2025, 'Item 7', 0.55, 'Net sales decreased 8% reflecting lower sales in Asia travel retail and in mainland China, where consumer sentiment stayed weak and retailers held less stock through the year. /Pacific 4,537 4,888 (351) (7) (7) Returns associated with restructuring and other activities were small compared with the prior year.'),
  P('p5', 'EL', 2025, 'Item 15', 0.30, 'Exhibit 10.1 Amended and Restated Credit Agreement.'),
  P('p9', 'EL', 2025, 'Item 1', 0.66, null),
  P('p10', 'EL', 2025, 'Item 8', 0.33, 'We monitor and assess the potential effects of new and existing tariffs in the United States on our sales.'),
  P('p11', 'EL', 2025, 'Item 1A', 0.20, 'Lists of exports, licenses, tariffs and sanctions in many countries.'),
  P('p12', 'EL', 2025, 'Item 7', 0.40, 'Sales in the Americas were flat.'),
  P('p13', 'EL', 2025, 'Item 7', 0.38, 'Sales of fragrance grew.'),
  P('p6', 'EL', 2024, 'Item 1A', 0.80, 'Old risk text from fiscal 2024 about tariffs.'),
  P('p7', 'DAL', 2025, 'Item 1A', 0.90, 'Delta risk: fuel prices and tariffs.'),
];
const FILING_SIZE = 10;   // pieces in EL 2025 (p1-p5, p9-p13)
const AXES = 4;
const QUESTION = [1, 0, 0, 0];
const vecFor = (s) => { const v = new Array(AXES).fill(0); v[0] = s; v[1] = Math.sqrt(1 - s * s); return v; };
// industry names for the SEC code fall-back (the real scores, secSearchCheck.txt)
const NAME_SCORES = {
  airline: { 'Aircraft': 0.73, 'Air Transportation, Scheduled': 0.64, 'Air Courier Services': 0.55 },
  beauty: { 'Perfumes, Cosmetics & Other Toilet Preparations': 0.22 },
};

let calls = [];
function fakeStore(industry = 'airline') {
  const row = (p) => ({ qdrant_point_id: p.id, ticker: p.ticker, fiscal_year: p.fiscal_year, item_code: p.item_code, chunk_text: p.text });
  const allNames = new Set(COMPANIES.map((c) => c.sic_description));
  return {
    readCompanies: async () => COMPANIES,
    readFacts: async ({ tickers, metrics, years }) => FACTS.filter((f) => (!tickers || tickers.includes(f.ticker)) && (!metrics || metrics.includes(f.metric_name)) && (!years || years.includes(f.fiscal_year))),
    readFilings: async ({ companyIds, years }) => FILINGS.filter((f) => companyIds.includes(f.company_id) && (!years || years.includes(f.fiscal_year))),
    searchPoints: async ({ filter, limit }) => {
      calls.push({ kind: 'meaning', filter });
      const m = Object.fromEntries((filter.must || []).map((x) => [x.key, x.match.value]));
      const should = (filter.should || []).map((x) => x.match.value);
      return POINTS.filter((p) => p.ticker === m.ticker && p.fiscal_year === m.fiscal_year && (!should.length || should.includes(p.item_code)))
        .sort((a, b) => b.score - a.score).slice(0, limit)
        .map((p) => ({ id: p.id, score: p.score, payload: { ticker: p.ticker, fiscal_year: p.fiscal_year, item_code: p.item_code } }));
    },
    readChunks: async (ids) => POINTS.filter((p) => ids.includes(p.id) && p.text).map(row),
    readChunksByWords: async ({ ticker, year, stems }) => {
      calls.push({ kind: 'words', stems });
      return POINTS.filter((p) => p.ticker === ticker && p.fiscal_year === Number(year) && p.text && stems.some((s) => p.text.toLowerCase().includes(s))).map(row);
    },
    countPieces: async () => FILING_SIZE,
    readVectors: async (ids) => POINTS.filter((p) => ids.includes(p.id)).map((p) => ({ id: p.id, vector: vecFor(p.score) })),
    embed: async (text) => {
      const s = (NAME_SCORES[industry] || {})[text];
      if (s !== undefined) return vecFor(s);
      if (allNames.has(text)) return [0, 0, 1, 0];   // other industry names: unrelated
      return QUESTION;
    },
  };
}
const EL_NAMES = ['Estée Lauder', 'Estée Lauder Companies (The)'];
const ask = (text, extra = {}) => sec.searchFilingText({ text, names: EL_NAMES, ticker: 'EL', year: 2025, goal: 'risks', ...extra });

(async () => {
  console.log('\nSEC sources (modules/dynamicRag/secSources.js) — fake data, no database, no AI');
  sec.useSecStore(fakeStore());

  // ── 1. Companies ──────────────────────────────────────────────────────
  await check('names: "Estée Lauder", "estee lauder", "Estee Lauder Companies" and the ticker "EL" all find EL ("(The)" and "Companies" are filler)', async () => {
    const all = await Promise.all(['Estée Lauder', 'estee lauder', 'Estee Lauder Companies', 'EL'].map((n) => sec.findCompanies([n])));
    return all.every((x) => x.found.length === 1 && x.found[0].company.ticker === 'EL') || all;
  });
  await check('names: the START of a name in whole words finds it ("Ulta" -> Ulta Beauty, "Delta" -> Delta Air Lines, "Meta" -> Meta Platforms, "esteelauder" written together)', async () => {
    const r = await sec.findCompanies(['Ulta', 'Delta', 'Meta', 'esteelauder']);
    return eq(r.found.map((x) => x.company.ticker), ['ULTA', 'DAL', 'META', 'EL']) || r;
  });
  await check('names: two companies fit equally ("General" -> General Mills AND General Motors) = ambiguous, never guessed', async () => {
    const r = await sec.findCompanies(['General']);
    return (r.found.length === 0 && r.ambiguous.length === 1 && r.ambiguous[0].candidates.length === 2) || r;
  });
  await check('names (seccheck #51, 3 Dec): "United" next to Delta and Southwest -> United Airlines (the ONE candidate in their SEC industry); must not change: "United" alone, or next to a company of no candidate\'s industry, stays "fits more than one" (never guessed)', async () => {
    const more = [...COMPANIES, { id: 21, ticker: 'UPS', company_name: 'United Parcel Service', sector: 'Industrials', sic: '4215', sic_description: 'Trucking & Courier Services' },
      { id: 22, ticker: 'URI', company_name: 'United Rentals', sector: 'Industrials', sic: '7359', sic_description: 'Equipment Rental & Leasing' }];
    sec.useSecStore({ ...fakeStore(), readCompanies: async () => more });
    const a = await sec.findCompanies(['United'], { alongside: ['Delta', 'Southwest'] });
    const b = await sec.findCompanies(['United']);
    const c = await sec.findCompanies(['United'], { alongside: ['Estée Lauder'] });
    sec.useSecStore(fakeStore());
    return (a.found.length === 1 && a.found[0].company.ticker === 'UAL' && /industry/.test(a.found[0].how) && b.found.length === 0 && b.ambiguous.length === 1
      && c.found.length === 0 && c.ambiguous.length === 1) || { a, b, c };
  });
  await check('tickers typed (seccheck #36, 3 Dec): "NVDA revenue 2024" -> NVDA; a ticker that is a common English word ("ON") or a place ("UAE") is not taken; small letters ("nvda") are not a ticker', async () => {
    const isWord = (w) => ['on', 'it', 'all', 'now'].includes(w);
    const isPlace = (w) => ['UAE', 'US'].includes(w);
    const a = await sec.tickersTyped('NVDA revenue 2024', { isWord, isPlace });
    const b = await sec.tickersTyped('ON revenue in the UAE and US', { isWord, isPlace });
    const c = await sec.tickersTyped('nvda revenue', { isWord, isPlace });
    return (eq(a, ['NVDA']) && eq(b, []) && eq(c, [])) || { a, b, c };
  });
  await check('numbers asked (seccheck #39, 3 Dec): "how much did Coca-Cola earn" -> NetIncome; "how much revenue did it earn" -> Revenue only (the verb counts only when no number is named)', async () => (
    eq(sec.metricsOf('How much did Coca-Cola earn in 2024?'), ['NetIncome']) && eq(sec.metricsOf('how much revenue did it earn'), ['Revenue'])
  ) || 'wrong');
  await check('names: not SEC companies stay out (Lumière Beauty Group, Coty, Lancôme); a short start ("Del") is never enough', async () => {
    const r = await sec.findCompanies(['Lumière Beauty Group', 'Coty', 'Lancôme', 'Del']);
    return (r.found.length === 0 && r.notFound.length === 4) || r;
  });
  await check('names: a ticker counts only written in capitals and 2+ letters ("ON" = ON Semiconductor; "on" / "el" are not tickers)', async () => {
    const a = await sec.findCompanies(['ON']);
    const b = await sec.findCompanies(['on', 'el']);
    return (a.found.length === 1 && a.found[0].company.ticker === 'ON' && b.found.length === 0) || { a, b };
  });
  await check('names: two tickers of ONE company (same SEC number: Alphabet GOOGL + GOOG) = one company with both tickers, not ambiguous', async () => {
    const r = await sec.findCompanies(['Alphabet']);
    return (r.found.length === 1 && r.ambiguous.length === 0 && eq(r.found[0].tickers, ['GOOG', 'GOOGL'])) || r;
  });
  await check('names: "Procter and Gamble" = "Procter & Gamble"; the same company asked twice is listed once', async () => {
    const r = await sec.findCompanies(['Procter and Gamble', 'Procter & Gamble']);
    return (r.found.length === 1 && r.found[0].company.ticker === 'PG') || r;
  });

  // ── 2. Numbers ────────────────────────────────────────────────────────
  await check('numbers asked: revenue / sales / net sales -> Revenue; profit / earnings / net loss / profitable -> NetIncome; total assets -> TotalAssets; none for "price changes"', async () => (
    eq(sec.metricsOf('What was Estée Lauder revenue in 2024?'), ['Revenue']) && eq(sec.metricsOf(['net sales', 'profit']), ['Revenue', 'NetIncome'])
    && eq(sec.metricsOf('total assets'), ['TotalAssets']) && eq(sec.metricsOf('net loss'), ['NetIncome']) && eq(sec.metricsOf('most profitable airlines'), ['NetIncome'])
    && eq(sec.metricsOf('price changes in the UK'), [])
  ));
  await check('numbers: stored twice (CDNS 2022) -> the row of the latest filing wins, counted', async () => {
    const r = await sec.readNumbers({ tickers: ['CDNS'], metrics: ['Revenue'] });
    return (r.rows.length === 1 && r.rows[0].metric_value === 3561720000 && r.duplicates === 1) || r;
  });
  await check('money: 15608000000 -> "15,608 million USD"; a net loss says so; a small number keeps one decimal', async () => (
    sec.formatMoney(15608000000, 'Revenue') === '15,608 million USD' && sec.formatMoney(-1133000000, 'NetIncome') === '-1,133 million USD (a net loss)'
    && sec.formatMoney(3561718000, 'Revenue') === '3,562 million USD' && sec.formatMoney(52300000, 'Revenue') === '52.3 million USD'
  ));

  // ── 3. Filings ────────────────────────────────────────────────────────
  await check('filings: the period end comes from the sec.gov link ("el-20240630" -> "fiscal year ended June 2024"); unknown end -> "fiscal year 2024"; the newest filing year is 2025', async () => {
    const el = (await sec.loadCompanies()).find((c) => c.ticker === 'EL');
    const f = await sec.readFilings({ companies: [el], years: [2024] });
    const one = f.get('EL:2024');
    return (one && one.period_end === '2024-06-30' && sec.fiscalLabel(2024, one.period_end) === 'fiscal year ended June 2024'
      && sec.fiscalLabel(2024, null) === 'fiscal year 2024' && one.url.startsWith('https://www.sec.gov/') && f.size === 1
      && (await sec.latestFilingYear(el)) === 2025) || [...f.values()];
  });

  await check('filings (4 Dec, Ulta): letters after the date ("ulta-20250201x10k.htm") still give the year end -> "fiscal year ended February 2025"; must not change: "el-20240630.htm", "jnj-20231231.htm"; no date, a 9-digit number or month 13 -> unknown', async () => {
    const p = sec.periodEndOf;
    return (p('https://www.sec.gov/Archives/edgar/data/1403568/000155837025003810/ulta-20250201x10k.htm') === '2025-02-01'
      && sec.fiscalLabel(2025, p('https://x/ulta-20250201x10k.htm')) === 'fiscal year ended February 2025'
      && p('https://x/el-20240630.htm') === '2024-06-30' && p('https://x/jnj-20231231.htm') === '2023-12-31'
      && p('https://x/d123456d10k.htm') === null && p('https://x/a-202406301.htm') === null && p('https://x/a-20241330.htm') === null && p(null) === null)
      || [p('https://x/ulta-20250201x10k.htm'), p('https://x/a-202406301.htm')];
  });

  await check('filings (4 Dec, J&J): a year ending in the FIRST WEEK of January belongs to the year before: "jnj-20230101" -> "fiscal year 2022 (ended 1 January 2023)", matched as 31 Dec 2022; must not change: 8 January, Ulta 1 February, June, 31 December, unknown', async () => (
    sec.fiscalLabel(2022, '2023-01-01') === 'fiscal year 2022 (ended 1 January 2023)' && sec.yearEndDay('2023-01-01') === '2022-12-31'
    && sec.fiscalLabel(2024, '2025-01-03') === 'fiscal year 2024 (ended 3 January 2025)' && sec.yearEndDay('2025-01-07') === '2024-12-31'
    && sec.yearEndDay('2025-01-08') === '2025-01-08' && sec.fiscalLabel(2025, '2025-01-08') === 'fiscal year ended January 2025'
    && sec.fiscalLabel(2025, '2025-02-01') === 'fiscal year ended February 2025' && sec.yearEndDay('2025-02-01') === '2025-02-01'
    && sec.fiscalLabel(2024, '2024-06-30') === 'fiscal year ended June 2024' && sec.yearEndDay('2023-12-31') === '2023-12-31'
    && sec.yearEndDay(null) === null && sec.fiscalLabel(2024, null) === 'fiscal year 2024')
    || [sec.fiscalLabel(2022, '2023-01-01'), sec.yearEndDay('2023-01-01')]);

  // ── 4. Filing text ────────────────────────────────────────────────────
  await check('text (secSearchCheck 29 Nov): the company name is searched as "the company" (the name pulled in pieces that only repeat it); "Estée Lauder\'s" too', async () => (
    sec.asTheCompany('What are the main risks for Estée Lauder?', EL_NAMES) === 'what are the main risks for the company'
    && sec.asTheCompany("Who are Estée Lauder's competitors?", EL_NAMES) === 'who are the company competitors'
    && sec.asTheCompany('Estee Lauder Companies revenue', EL_NAMES) === 'the company revenue'
    && sec.asTheCompany('Is Lauder big?', EL_NAMES) === 'is lauder big'
  ) || [sec.asTheCompany("Who are Estée Lauder's competitors?", EL_NAMES), sec.asTheCompany('Estee Lauder Companies revenue', EL_NAMES)]);
  await check('text: the words looked for: 4+ letters, never the company name, never the most used English words ("what", "have", "company"), base form ("tariffs" -> "tariff", "headquartered" -> "headquarter")', async () => {
    const t = sec.searchWordsOf('What is Estée Lauder doing about tariffs?', EL_NAMES);
    return (t.includes('tariff') && !t.some((w) => ['what', 'about', 'estee', 'lauder'].includes(w))
      && eq(sec.searchWordsOf('Where is Estée Lauder headquartered?', EL_NAMES), ['headquarter'])
      && eq(sec.searchWordsOf('How many employees does the company have', EL_NAMES), ['employe'])) || t;
  });
  await check('text (secWordsCheck 29 Nov): a tariff piece that meaning alone misses (0.33 < 0.45) is found by the WORD search and kept (0.33 >= 0.30), FIRST; one at 0.20 is still too far', async () => {
    calls = [];
    const r = await ask('What is Estée Lauder doing about tariffs?', { wordsText: 'Estée Lauder tariffs' });
    const ids = r.pieces.map((p) => p.pointId);
    return (ids[0] === 'p10' && !ids.includes('p11') && ids.includes('p1') && calls.filter((c) => c.kind === 'meaning').length === 2 && calls.some((c) => c.kind === 'words' && eq(c.stems, ['tariff']))) || { ids, r: r.counts };
  });
  await check('text: a piece found only by meaning needs 0.45 (p3 0.42 without its word is left out); with its word ("competitors") it is kept, also when its section label is wrong (Item 2)', async () => {
    const without = await ask('How did sales change', { wordsText: 'fragrance' });
    const withWord = await ask("Who are Estée Lauder's competitors?", { wordsText: 'Estée Lauder competitors', goal: 'company_profile' });
    return (!without.pieces.some((p) => p.pointId === 'p3') && withWord.pieces[0].pointId === 'p3' && withWord.pieces[0].section === 'Item 2') || { a: without.pieces.map((p) => p.pointId), b: withWord.pieces.map((p) => p.pointId) };
  });
  await check('text (seccheck #22 / #23, 3 Dec): a framework (SWOT / PESTLE / Five Forces) keeps the pieces of its sections (Items 1, 1A, 7) by closeness with no meaning floor (p12 0.40, p13 0.38, p11 0.20, closest first); never a piece of another section (p10 Item 8, p5 Item 15); 4 Dec: a risk analysis reads its sections (1A, 7) the same way; must not change: the same question as a fact question keeps none of them', async () => {
    const fw = await ask('Estée Lauder political economic social factors', { wordsText: 'political economic factors', goal: 'framework' });
    const other = await ask('Estée Lauder political economic social factors', { wordsText: 'political economic factors', goal: 'fact_lookup' });
    const risks = await ask('Estée Lauder political economic social factors', { wordsText: 'political economic factors', goal: 'risks' });
    const riskIds = risks.pieces.map((p) => p.pointId);
    // (a risk analysis keeps more pieces than the fact question: its sections with no floor)
    if (riskIds.length <= other.pieces.length) return { risks: riskIds, other: other.pieces.map((p) => p.pointId) };
    const ids = fw.pieces.map((p) => p.pointId);
    return (ids.includes('p12') && ids.includes('p13') && ids.includes('p11') && ids.indexOf('p12') < ids.indexOf('p11') && !ids.includes('p10') && !ids.includes('p5')
      && !other.pieces.some((p) => ['p12', 'p13'].includes(p.pointId))) || { fw: ids, other: other.pieces.map((p) => p.pointId) };
  });
  await check('text: a money table (numbers per word 0.30+) is left out and counted; inside a text piece a ROW of 3+ numbers is taken out, a number in a sentence stays', async () => {
    const r = await ask('How did travel retail affect sales?', { wordsText: 'travel retail' });
    const p4 = r.pieces.find((p) => p.pointId === 'p4');
    return (!r.pieces.some((p) => p.pointId === 'p2') && r.counts.tables === 1 && p4 && !/4,537/.test(p4.text) && /decreased 8%/.test(p4.text) && p4.rowsTakenOut
      && sec.withoutTableRows('a decrease of $1,273 million as of June 30, 2025 and June 30, 2024') === 'a decrease of $1,273 million as of June 30, 2025 and June 30, 2024') || { ids: r.pieces.map((p) => p.pointId), counts: r.counts, p4 };
  });
  await check('text: a word held by more than 40% of the filing\'s pieces ("sales": 5 of 10) says nothing and is not counted (noted)', async () => {
    const r = await ask('Estée Lauder sales', { wordsText: 'sales' });
    return (eq(r.counts.commonWords, ['sale']) && r.pieces.every((p) => p.held === 0)) || r.counts;
  });
  await check('text: a point with no text is dropped and counted; only the company and the year asked (never another company or 2024)', async () => {
    const r = await ask('What are the main risks for Estée Lauder?', { wordsText: 'Estée Lauder risks tariffs' });
    return (r.counts.missingText === 1 && r.pieces.every((p) => p.ticker === 'EL' && p.year === 2025) && !r.pieces.some((p) => ['p6', 'p7', 'p9'].includes(p.pointId))) || r;
  });
  await check('text: the question is searched by meaning as "the company"; usual sections by Step 5 goal (risks -> 1A, 7; framework -> 1, 1A, 7; company_profile -> 1, 7; others -> 1, 7, 1A); section names for the screen', async () => {
    const r = await ask('What are the main risks for Estée Lauder?');
    return (r.searchText === 'what are the main risks for the company' && eq(sec.sectionsFor('risks'), ['Item 1A', 'Item 7']) && eq(sec.sectionsFor('framework'), ['Item 1', 'Item 1A', 'Item 7'])
      && eq(sec.sectionsFor('trends'), ['Item 1', 'Item 7', 'Item 1A']) && sec.sectionName('Item 1A') === 'Risk Factors' && sec.sectionName('Item 2') === 'Properties') || r.searchText;
  });
  await check('text: nothing holds the words and nothing is close (headquarters: not in the stored filing) -> no pieces, never other pieces instead', async () => {
    const saved = POINTS.map((p) => p.score);
    POINTS.forEach((p) => { p.score = Math.min(p.score, 0.29); });
    const r = await ask('Where is Estée Lauder headquartered?', { wordsText: 'Estée Lauder headquarters', goal: 'fact_lookup' });
    POINTS.forEach((p, i) => { p.score = saved[i]; });
    return r.pieces.length === 0 || r.pieces.map((p) => p.pointId);
  });

  // ── 5. Industry companies (the AI picks, code checks) ─────────────────
  await check('industry: the AI picks from OUR list (it sees each SEC industry: "BA | Boeing | Aircraft"); a ticker we do not hold (AAL) is never shown, counted; 1 AI call', async () => {
    sec.useSecStore(fakeStore());
    let seen = null;
    const r = await sec.pickIndustryCompanies({ industry: 'airline', askAI: async (p) => { seen = p; return '{"tickers": ["DAL", "UAL", "LUV", "AAL"]}'; } });
    return (r.how === 'ai' && eq(r.companies.map((c) => c.ticker), ['DAL', 'UAL', 'LUV']) && eq(r.notInData, ['AAL']) && r.aiCalls === 1
      && seen.industry === 'airline' && seen.companyList.includes('BA | Boeing | Aircraft | Industrials')) || r;
  });
  await check('industry: the same industry again -> the same list, NO AI call (kept 1 hour)', async () => {
    let asked = 0;
    const r = await sec.pickIndustryCompanies({ industry: 'Airline', askAI: async () => { asked += 1; return '{"tickers": ["BA"]}'; } });
    return (asked === 0 && r.how === 'ai_cached' && eq(r.companies.map((c) => c.ticker), ['DAL', 'UAL', 'LUV']) && r.aiCalls === 0) || r;
  });
  await check('industry: the AI says no company fits ("spaceship") -> nothing, said honestly (never other companies)', async () => {
    const r = await sec.pickIndustryCompanies({ industry: 'spaceship', askAI: async () => '{"tickers": [], "reasoning": "none"}' });
    return (r.how === 'none' && r.companies.length === 0) || r;
  });
  await check('industry: a reply in ```json``` or cut off in the middle is still read ("LU" half-written is not in our data: never shown)', async () => (
    eq(sec.readPickReply('```json\n{"tickers": ["EL","KVUE"]}\n```'), ['EL', 'KVUE']) && eq(sec.readPickReply('{"tickers": ["DAL", "UAL", "LU'), ['DAL', 'UAL', 'LU'])
    && sec.readPickReply('Sorry, I cannot help') === null
  ));
  await check('industry: AI reply not readable / AI failed / no AI call left -> SEC\'s own industry codes instead ("cosmetic" -> EL, KVUE, PG; never Ulta), the reason said', async () => {
    const a = await sec.pickIndustryCompanies({ industry: 'cosmetic', askAI: async () => 'I cannot' });
    const b = await sec.pickIndustryCompanies({ industry: 'cosmetics', askAI: async () => { throw new Error('timeout'); } });
    const c = await sec.pickIndustryCompanies({ industry: 'cosmetic products' });
    const t = (x) => x.companies.map((y) => y.ticker).sort();
    return (a.how === 'sec_code' && eq(t(a), ['EL', 'KVUE', 'PG']) && /could not be read/.test(a.note) && /failed \(timeout\)/.test(b.note) && /no AI call was left/.test(c.note) && c.aiCalls === 0 && a.aiCalls === 1) || { a, b: b.note, c: c.note };
  });
  await check('industry codes (fall-back): a SECTOR holding the word comes first ("technology" -> Technology and Information Technology); "banking" -> National Commercial Banks; "oil" is never "Oils"', async () => {
    const t = await sec.industryGroups('technology');
    const b = await sec.industryGroups('banking');
    const tick = t.groups[0].companies.map((c) => c.ticker);
    return (t.kind === 'sector' && tick.includes('NVDA') && tick.includes('INTC') && b.groups[0].companies[0].ticker === 'BAC' && !sec.holdsIndustry('Fats & Oils', 'oil') && sec.holdsIndustry('Fats & Oils', 'oils')) || { t, b };
  });
  await check('industry codes (fall-back): no name holds "airline" -> the closest in meaning, each its own group (Aircraft; Air Transportation); "beauty" (0.22) -> none, never guessed', async () => {
    sec.useSecStore(fakeStore('airline'));
    const a = await sec.industryGroups('airline');
    sec.useSecStore(fakeStore('beauty'));
    const b = await sec.industryGroups('beauty');
    sec.useSecStore(fakeStore());
    return (a.kind === 'sic_meaning' && eq(a.groups.map((g) => g.label), ['Aircraft', 'Air Transportation, Scheduled']) && b.kind === 'none' && b.groups.length === 0) || { a, b };
  });

  // ── 6. Ranking ────────────────────────────────────────────────────────
  await check('ranking words: no number named -> revenue ("top 10 airline companies"); "most profitable" -> net income; "smallest" -> from the bottom; "top 5" / "3 largest" -> 5 / 3; none -> 10; never over 20', async () => (
    sec.rankMetricOf('top 10 airline companies') === 'Revenue' && sec.rankMetricOf('most profitable cosmetic companies') === 'NetIncome' && sec.rankMetricOf('largest banks by total assets') === 'TotalAssets'
    && sec.rankOrderOf('smallest banks') === 'asc' && sec.rankOrderOf('biggest banks') === 'desc'
    && sec.rankSizeOf('top 5 cosmetic companies') === 5 && sec.rankSizeOf('which are the 3 largest airlines') === 3 && sec.rankSizeOf('biggest pharma companies') === 10 && sec.rankSizeOf('top 500 companies') === 20
  ));
  await check('ranking: by revenue, biggest first, the latest year most of the group have (2025; NVIDIA\'s 2024 row is not mixed in); each row shows its SEC industry', async () => {
    const companies = (await sec.loadCompanies()).filter((c) => ['NVDA', 'INTC', 'ON'].includes(c.ticker));
    const r = await sec.rankCompanies({ companies, metric: 'Revenue', top: 2 });
    return (r.year === 2025 && eq(r.rows.map((x) => x.ticker), ['NVDA', 'INTC']) && r.rows[0].money === '130,497 million USD' && r.rows[0].industry === 'Semiconductors & Related Devices' && r.total === 3) || r;
  });
  await check('ranking: "smallest" ranks from the bottom', async () => {
    const companies = (await sec.loadCompanies()).filter((c) => ['DAL', 'UAL', 'LUV'].includes(c.ticker));
    const r = await sec.rankCompanies({ companies, metric: 'Revenue', order: 'asc' });
    return eq(r.rows.map((x) => x.ticker), ['LUV', 'UAL', 'DAL']) || r;
  });
  await check('ranking: the year asked is used; a company with no number that year is listed as missing (never shown with another year)', async () => {
    const companies = (await sec.loadCompanies()).filter((c) => ['NVDA', 'INTC'].includes(c.ticker));
    const r = await sec.rankCompanies({ companies, metric: 'Revenue', year: 2024 });
    return (r.year === 2024 && eq(r.rows.map((x) => x.ticker), ['NVDA']) && eq(r.missing, ['INTC'])) || r;
  });
  await check('ranking: no companies -> nothing (no error); the screen name drops "(The)" ("Estée Lauder Companies")', async () => {
    const e = await sec.rankCompanies({ companies: [], metric: 'Revenue' });
    const el = (await sec.loadCompanies()).filter((c) => c.ticker === 'EL');
    const r = await sec.rankCompanies({ companies: el, metric: 'Revenue', year: 2024 });
    return (e.rows.length === 0 && e.year === null && r.rows[0].company === 'Estée Lauder Companies' && r.rows[0].money === '15,608 million USD') || { e, r };
  });

  // ── 6b. Rankings in the chat (3 Dec, step 3) ─────────────────────────
  const chat = require('../modules/dynamicRag/secInChat');
  const U = (q, extra = {}) => ({ question_text: q, client: { company_name: 'Lumière Beauty Group', industry: 'Cosmetics', competitors: ['Lancôme', 'Estée Lauder', 'Ulta'] }, industries: [], products: [], places: [], time: null, ...extra });
  const spec = async (q, extra) => { const r = await chat.rankingAsked(U(q, extra)); return r ? `${r.kind}|${r.industry || '-'}|${r.metric}|${r.order}|${r.top}${r.year ? `|${r.year}` : ''}` : null; };
  await check('ranking asked (code, no AI): "top 10 airline companies by revenue", "top 5 cosmetic companies", "biggest banks", "top 10 airlines", "most profitable pharmaceutical companies", "smallest oil and gas companies by total assets" ("and" stays in the group)', async () => {
    const got = [
      await spec('What are the top 10 airline companies by revenue?'), await spec('top 5 cosmetic companies'), await spec('Which are the biggest banks?'),
      await spec('top 10 airlines'), await spec('most profitable pharmaceutical companies'), await spec('smallest oil and gas companies by total assets'),
    ];
    return eq(got, ['industry|airline|Revenue|desc|10', 'industry|cosmetic|Revenue|desc|5', 'industry|banks|Revenue|desc|10', 'industry|airlines|Revenue|desc|10',
      'industry|pharmaceutical|NetIncome|desc|10', 'industry|oil and gas|TotalAssets|asc|10']) || got;
  });
  await check('ranking asked: "largest companies in the US" -> all companies; "top 3 companies by revenue in 2024" -> all, fiscal 2024; "rank our competitors" -> competitors; "top beauty brands" -> beauty; "leading brands" (no industry) -> the client\'s own industry', async () => {
    const got = [
      await spec('Who are the largest companies in the US?', { places: ['United States'] }), await spec('Who are the top 3 companies by revenue in 2024?', { time: { from: '2024-01-01', to: '2024-12-31' } }),
      await spec('rank our competitors by revenue'), await spec('top beauty brands'), await spec('Who are the leading brands?'),
    ];
    return eq(got, ['all|-|Revenue|desc|10', 'all|-|Revenue|desc|3|2024', 'competitors|-|Revenue|desc|10', 'industry|beauty|Revenue|desc|10', 'industry|Cosmetics|Revenue|desc|10']) || got;
  });
  await check('ranking asked (seccheck #58 / #60 / #63, 3 Dec): the group BEFORE the ranking word: "Which retailers are the most profitable?" -> retailers by net income; "Which car makers have the most revenue?" -> car makers; "Which of our competitors is the most profitable?" -> our competitors; must not change: "Which brands have the most launches?" and "Which competitor is the most active?" are not rankings (no stored number, no size word)', async () => {
    const got = [await spec('Which retailers are the most profitable?'), await spec('Which car makers have the most revenue?'), await spec('Which of our competitors is the most profitable?'),
      await spec('Which brands have the most launches?'), await spec('Which competitor is the most active?')];
    return eq(got, ['industry|retailers|NetIncome|desc|10', 'industry|car|Revenue|desc|10', 'competitors|-|NetIncome|desc|10', null, null]) || got;
  });
  await check('NOT a ranking (must not change): "top risks", "top 5 beauty trends", "biggest launches", "biggest opportunities in the UAE", "latest news on Estée Lauder", "most active competitor", "top news this week" (no SEC name holds "news" here), and a non-US place ("top 5 cosmetic companies in the UAE": SEC holds US-listed companies only)', async () => {
    const qs = [['What are the top risks for us in Europe?'], ['top 5 beauty trends'], ['biggest launches this month'], ['What are the biggest opportunities in the UAE?', { places: ['United Arab Emirates'] }],
      ['latest news on Estée Lauder'], ['Which competitor is the most active?'], ['top news this week'], ['top 5 cosmetic companies in the UAE', { places: ['United Arab Emirates'] }], ['What did our top competitors launch?']];
    const got = [];
    for (const [q, x] of qs) got.push(await spec(q, x));
    return got.every((x) => x === null) || got;
  });
  await check('ranking made: "top 3 passenger airline companies" -> the AI picks (its reply already read, as the chat gives it); a ticker not in our data (AAL) is left out and noted; rows by revenue with SEC industry, money and fiscal year; each row a source (its 10-K); 1 AI call', async () => {
    let asked = 0;
    const r = await chat.rankingFor({ understood: U('top 3 passenger airline companies'), askAI: async (p) => { asked += 1; return { tickers: ['DAL', 'UAL', 'LUV', 'AAL'], reasoning: 'airlines' }; } });
    const k = r.ranking;
    return (asked === 1 && k && k.title === 'Top 3 passenger airline companies by revenue (SEC 10-K, fiscal year 2025)' && eq(k.rows.map((x) => x.ticker), ['DAL', 'UAL', 'LUV'])
      && k.rows[0].money === '63,364 million USD (63.4 billion USD)' && k.rows[0].fiscal === 'fiscal year ended December 2025' && k.rows[1].fiscal === 'fiscal year 2025'
      && k.rows[0].industry === 'Air Transportation, Scheduled' && eq(k.columns, ['Company', 'SEC industry', 'Revenue', 'Fiscal year'])
      && eq(r.items.map((x) => x.source_id), ['sec:DAL:2025:Revenue', 'sec:UAL:2025:Revenue', 'sec:LUV:2025:Revenue']) && r.items[0].sec.rank === 1 && /dal-20251231\.htm$/.test(r.items[0].url)
      && k.notes.some((n) => /whole revenue/.test(n)) && k.notes.some((n) => /Only US-listed/.test(n)) && r.notes.some((n) => /AAL/.test(n))) || { asked, r };
  });
  await check('ranking: AI failed and the question says "companies" -> SEC\'s own industry codes, said so in the table notes ("top 3 cosmetic companies" -> PG, KVUE, EL; never Ulta)', async () => {
    const r = await chat.rankingFor({ understood: U('top 3 cosmetic companies'), askAI: async () => { throw new Error('timeout'); } });
    return (r.ranking && eq(r.ranking.rows.map((x) => x.ticker), ['PG', 'KVUE', 'EL']) && r.ranking.notes.some((n) => /AI was not used: the AI call failed \(timeout\)/.test(n))) || r;
  });
  await check('ranking: a bare word ("biggest banks") whose AI pick failed -> NO ranking (only the AI may say "banks" is a kind of company; never a guess from codes), noted', async () => {
    const r = await chat.rankingFor({ understood: U('Which are the biggest banks?'), askAI: async () => { throw new Error('timeout'); } });
    return (r.ranking === null && r.items.length === 0 && /not made for "banks"/.test(r.notes[0])) || r;
  });
  await check('ranking: the AI says it is not a kind of company -> no ranking, noted (never other companies)', async () => {
    const r = await chat.rankingFor({ understood: U('top 5 spaceship companies'), askAI: async () => ({ tickers: [], reasoning: 'none' }) });
    return (r.ranking === null && /no US-listed company/.test(r.notes[0])) || r;
  });
  await check('ranking: competitors -> those in our SEC data (Estée Lauder, Ulta) ranked; Lancôme said to be not in SEC data; no AI call', async () => {
    let asked = 0;
    const r = await chat.rankingFor({ understood: U('rank our competitors by revenue'), askAI: async () => { asked += 1; return { tickers: [] }; } });
    return (asked === 0 && r.ranking && eq(r.ranking.rows.map((x) => x.ticker), ['EL', 'ULTA']) && r.ranking.notes.some((n) => /Not in our SEC data .*Lancôme/.test(n))) || r;
  });
  await check('ranking: not a ranking question -> nothing, and the AI is NEVER asked', async () => {
    let asked = 0;
    const r = await chat.rankingFor({ understood: U('What are the top risks for us?'), askAI: async () => { asked += 1; return { tickers: ['EL'] }; } });
    return (asked === 0 && r.ranking === null && r.items.length === 0 && r.notes.length === 0) || r;
  });
  // 31 Dec (Govind, Asian Paints: "Top 10 pharma companies" gave US companies)
  const fits = (q, country, places = []) => chat.secFitsClient({ question_typed: q, question_text: q, places, client: { country } });
  await check('SEC fits the client (31 Dec): a client outside the US, a question that does not name the US -> no; "us" as the word "we", "in the world", "global", "outside the US", "non-US", "Latin American" do not name the US (also when Step 5 wrongly says the place is the US)', async () => {
    const qs = ['Top 10 pharma companies', 'top 5 cosmetic companies', 'give us top 10 pharma companies', 'show us the largest banks', 'what are the biggest companies for us', 'rank our competitors by revenue', 'GIVE US TOP 10 PHARMA COMPANIES',
      'top 10 pharma companies in the world', 'top 10 global pharma companies', 'top 10 pharma companies outside the US', 'Outside the US, what are the top 10 pharma companies', 'top 10 non-US pharma companies', 'top pharma companies except the US',
      'top 10 pharma companies other than American companies', 'top 10 Latin American pharma companies', 'top 10 South American banks', 'top 10 pharma companies not in the US', 'who are the largest companies competing with us', 'top companies threatening us',
      'top 10 companies with 10k employees', 'pestle analysis for pharma industry', 'top industrial companies'];
    const bad = qs.filter((q) => fits(q, 'India') !== false);
    const badPlace = ['give us top 10 pharma companies', 'top companies for us', 'Rank us against the top paint companies'].filter((q) => fits(q, 'India', ['United States']) !== false);
    return (bad.length === 0 && badPlace.length === 0) || { bad, badPlace };
  });
  await check('SEC fits the client (31 Dec): a client outside the US that names the US in any usual way, or the SEC filings -> yes', async () => {
    const qs = ['Top 10 US pharma companies', 'top 10 us pharma companies', 'largest us banks', 'top 10 pharma companies in the US', 'top 10 pharma companies in the us', 'top 10 American pharma companies', 'top 10 american pharma companies', 'biggest companies in America',
      'top 10 USA pharma companies', 'top 10 usa pharma companies', 'U.S. pharma companies ranked by revenue, top 10', 'top u.s. banks', 'US-based pharma companies top 10', 'top 10 us-listed pharma companies', 'top banks in the United States',
      'top 10 North American pharma companies', 'top 10 pharma companies from SEC filings', 'largest pharma companies by 10-K revenue', 'pestle analysis for the US pharma industry', 'most profitable us banks'];
    const bad = qs.filter((q) => fits(q, 'India') !== true);
    return (bad.length === 0 && fits('top 10 pharma companies us', 'India', ['United States']) === true) || bad;
  });
  await check('SEC fits the client (31 Dec), must not change: a client in the US, a client whose country is not known, or no client facts at all -> yes for every question', async () => {
    const got = [fits('Top 10 pharma companies', 'United States'), fits('Top 10 pharma companies', null), fits('Top 10 pharma companies', undefined), chat.secFitsClient({}), chat.secFitsClient(null), chat.secFitsClient({ client: null })];
    const others = ['India', 'Singapore', 'United Kingdom', 'France', 'United Arab Emirates', 'Canada'].map((c) => fits('Top 10 pharma companies', c));
    return (got.every((x) => x === true) && others.every((x) => x === false)) || { got, others };
  });
  await check('ranking (31 Dec): "rank our competitors by revenue" and "top 10 companies" from a client outside the US -> no list and the SEC list is not made (AI never asked); from a US client as before', async () => {
    let asked = 0;
    const askAI = async () => { asked += 1; return { tickers: ['DAL'] }; };
    const as = (q, country) => { const u = U(q); return { ...u, client: { ...u.client, country } }; };
    const out = [await chat.rankingFor({ understood: as('rank our competitors by revenue', 'United Kingdom'), askAI }), await chat.rankingFor({ understood: as('top 10 companies by revenue', 'India'), askAI }), await chat.rankingFor({ understood: as('top 3 passenger airline companies', 'India'), askAI })];
    const us = await chat.rankingFor({ understood: as('rank our competitors by revenue', 'United States'), askAI });
    return (asked === 0 && out.every((r) => r.ranking === null && r.items.length === 0 && r.notes.length === 1) && us.ranking && eq(us.ranking.rows.map((x) => x.ticker), ['EL', 'ULTA'])) || { asked, out, us };
  });
  await check('ranking: any error inside -> a note only, never a throw (the answer goes on with the other sources)', async () => {
    const bad = { get question_text() { throw new Error('boom'); } };
    const r = await chat.rankingForQuestion({ understood: bad, askAI: null });
    return (r.ranking === null && /could not be made \(boom\)/.test(r.notes[0])) || r;
  });
  await check('seccheck #14 (3 Dec): Step 5 adds the client\'s industry (Cosmetics) to "top 10 companies by revenue in 2025" -> still ALL companies (an industry of Step 5 counts only when the user typed it); "leading brands in skincare" (typed) still skincare', async () => {
    const a = await spec('What are the top 10 companies by revenue in 2025?', { industries: ['Cosmetics'], time: { from: '2025-01-01', to: '2025-12-31' } });
    const b = await spec('Who are the leading brands in skincare?', { industries: ['skincare'] });
    return (a === 'all|-|Revenue|desc|10|2025' && b === 'industry|skincare|Revenue|desc|10') || { a, b };
  });
  await check('seccheck #12 (3 Dec): the AI picks AT&T among banks -> left out by code (its sector no other pick has, no "bank" in its name / SEC industry), noted; a pick holding the word is kept (Ulta Beauty among beauty makers); groups under 3 not checked', async () => {
    const C = (ticker, company_name, sic_description, sector) => ({ ticker, company_name, sic_description, sector });
    const banks = [C('JPM', 'JPMorgan Chase', 'National Commercial Banks', 'Financials'), C('BAC', 'Bank of America', 'National Commercial Banks', 'Financials'), C('T', 'AT&T', 'Telephone Communications (No Radiotelephone)', 'Communication Services'), C('C', 'Citigroup', 'National Commercial Banks', 'Financials')];
    const beauty = [C('EL', 'Estée Lauder', 'Perfumes, Cosmetics', 'Consumer Staples'), C('KVUE', 'Kenvue', 'Perfumes, Cosmetics', 'Consumer Staples'), C('ULTA', 'Ulta Beauty', 'Retail-Retail Stores, NEC', 'Consumer Discretionary')];
    const odd = chat.oddPicks(banks, 'banks').map((c) => c.ticker);
    return (eq(odd, ['T']) && chat.oddPicks(beauty, 'beauty').length === 0 && chat.oddPicks(banks.slice(1, 3), 'banks').length === 0) || odd;
  });
  await check('seccheck #81 (4 Dec): the AI writes what each checked company mainly sells: a company it marks as NOT its main business is dropped even when it slipped into "tickers" (noted); "beauty products and cosmetics" keeps Ulta Beauty among cosmetics makers although its sector is another; must not change: AT&T among banks is still left out, a reply with only "tickers" works as before', async () => {
    sec.useSecStore(fakeStore());
    const reply = { checked: [{ ticker: 'EL', main_products: 'makeup, skin care and fragrance', main_business: true }, { ticker: 'KVUE', main_products: 'medicines and health care products', main_business: false },
      { ticker: 'ULTA', main_products: 'store chain selling beauty products and cosmetics', main_business: true }, { ticker: 'PG', main_products: 'detergents, diapers, razors', main_business: false }],
    tickers: ['EL', 'KVUE', 'ULTA', 'PG'], reasoning: 'x' };
    const r = await sec.pickIndustryCompanies({ industry: 'cosmetics test', askAI: async () => reply });
    const C = (ticker, company_name, sic_description, sector) => ({ ticker, company_name, sic_description, sector });
    const three = [C('EL', 'Estée Lauder', 'Perfumes, Cosmetics', 'Consumer Staples'), C('CL', 'Colgate-Palmolive', 'Perfumes, Cosmetics', 'Consumer Staples'), C('ULTA', 'Ulta Beauty', 'Retail-Retail Stores, NEC', 'Consumer Discretionary')];
    const banks = [C('JPM', 'JPMorgan Chase', 'National Commercial Banks', 'Financials'), C('BAC', 'Bank of America', 'National Commercial Banks', 'Financials'), C('T', 'AT&T', 'Telephone Communications (No Radiotelephone)', 'Communication Services'), C('C', 'Citigroup', 'National Commercial Banks', 'Financials')];
    const withWords = chat.oddPicks(three, 'cosmetic', r.products).map((c) => c.ticker);
    const without = chat.oddPicks(three, 'cosmetic').map((c) => c.ticker);
    const att = chat.oddPicks(banks, 'banks', new Map([['T', 'phone and internet services']])).map((c) => c.ticker);
    const plainReply = sec.readPickDetails({ tickers: ['DAL'] });
    return (eq(r.companies.map((c) => c.ticker), ['EL', 'ULTA']) && eq(r.notMain, ['KVUE', 'PG']) && eq(withWords, []) && eq(without, ['ULTA']) && eq(att, ['T']) && plainReply.size === 0)
      || { got: r.companies.map((c) => c.ticker), notMain: r.notMain, withWords, without, att };
  });
  await check('seccheck q104 (4 Dec, J&J missing from "top pharma companies"): a RUN note names the largest companies of the picks\' own SEC industry the AI did not pick, with what the AI wrote ("NOT mainly …, sells …" / "not checked by the AI"); must not change: the ranking rows and the notes the user sees are the same', async () => {
    sec.useSecStore(fakeStore());
    const marked = await chat.rankingFor({ understood: U('top 10 regional airlines'), askAI: async () => ({ checked: [{ ticker: 'LUV', main_products: 'low cost flights', main_business: false }], tickers: ['DAL', 'UAL'] }) });
    const unchecked = await chat.rankingFor({ understood: U('top 10 budget airlines'), askAI: async () => ({ tickers: ['DAL', 'UAL'] }) });
    const all = await chat.rankingFor({ understood: U('top 10 cargo airlines'), askAI: async () => ({ tickers: ['DAL', 'UAL', 'LUV'] }) });
    const note = (r) => r.notes.find((n) => /did not pick/.test(n)) || '';
    const rows = (r) => r.ranking.rows.map((x) => x.ticker).join(',');
    return (/SEC ranking \(pick ai\): the largest companies of the SEC industry "Air Transportation, Scheduled" the AI did not pick: LUV 28,063 million USD \(the AI: NOT mainly regional airlines, sells low cost flights\)/.test(note(marked))
      && /LUV .*\(not checked by the AI\)/.test(note(unchecked)) && note(all) === ''
      && rows(marked) === 'DAL,UAL' && rows(unchecked) === 'DAL,UAL' && !marked.ranking.notes.some((n) => /did not pick/.test(n)))
      || { marked: marked.notes, unchecked: unchecked.notes, all: all.notes };
  });
  await check('seccheck q104 (4 Dec): the AI marks a company NOT its main business but writes that its LARGEST (first) product line is the industry (J&J: "pharmaceuticals, medtech, consumer health") and SEC files it like most picks -> kept; another SEC industry (Cadence "semiconductor design software", like CVS "pharmacy services") stays out; also when left out of "tickers", noted in the run; must not change: a first product line of another kind stays out (Abbott: "medical devices, ..., medicines"; Kenvue "medicines ..." among cosmetics)', async () => {
    sec.useSecStore(fakeStore());
    const lp = (a, b) => sec.largestProductIs(a, b);
    const words = lp('pharmaceuticals, medtech, consumer health', 'pharma') && !lp('medical devices, diagnostics, nutrition, medicines', 'pharma')
      && !lp('medicines and health care products', 'cosmetics') && !lp('toothpaste and soap', 'cosmetic') && !lp('', 'pharma') && !lp('crude oil, natural gas', 'oil and gas');
    const reply = { checked: [{ ticker: 'NVDA', main_products: 'GPUs and AI chips', main_business: true },
      { ticker: 'INTC', main_products: 'semiconductors, foundry services', main_business: false },
      { ticker: 'GM', main_products: 'cars, trucks, chips for cars', main_business: false },
      { ticker: 'CDNS', main_products: 'semiconductor design software', main_business: false }], tickers: ['NVDA', 'ON'] };
    const r = await chat.rankingFor({ understood: U('top 10 semiconductor companies'), askAI: async () => reply });
    const rows = r.ranking ? r.ranking.rows.map((x) => x.ticker).join(',') : '';
    const noted = r.notes.some((n) => /marked INTC as not mainly semiconductor but wrote that its largest product line is semiconductor, so kept/.test(n));
    // seccheck q104 round 2: a first product line holding the word but SEC
    // filing the company under ANOTHER industry than the picks stays out
    // (CVS "pharmacy services", McKesson "pharmaceutical distribution")
    return (words && rows === 'NVDA,INTC,ON' && noted && !rows.includes('GM') && !rows.includes('CDNS')) || { words, rows, notes: r.notes };
  });
  await check('seccheck #13 / #15 (3 Dec): "10 were asked" only when a number was typed: "smallest jumbo airlines" (no number, 2 found) -> no such note, never "10 were asked"', async () => {
    const r = await chat.rankingFor({ understood: U('Which are the smallest jumbo airlines?'), askAI: async () => ({ tickers: ['DAL', 'UAL'] }) });
    return (r.ranking && !r.ranking.notes.some((n) => /were asked/.test(n)) && r.ranking.title === 'Smallest 2 jumbo airlines by revenue (SEC 10-K, fiscal year 2025)') || r.ranking;
  });
  await check('seccheck wording (3 Dec): a bare word keeps the user\'s word ("Top 2 airlines", never "airlines companies"); fewer than asked -> "10 were asked; only 2 are in our SEC data"; one competitor -> "The only one of your competitors in our SEC data"', async () => {
    const a = await chat.rankingFor({ understood: U('top 10 jumbo airlines'), askAI: async () => ({ tickers: ['DAL', 'UAL'] }) });
    const b = await chat.rankingFor({ understood: U('rank our competitors by revenue', { client: { company_name: 'Lumière', industry: 'Cosmetics', competitors: ['Lancôme', 'Estée Lauder'] } }), askAI: null });
    return (a.ranking.title === 'Top 2 jumbo airlines by revenue (SEC 10-K, fiscal year 2025)' && a.ranking.notes[0] === '10 were asked; only 2 are in our SEC data.'
      && /^The only one of your competitors in our SEC data: revenue/.test(b.ranking.title)) || { a: a.ranking && a.ranking.title, n: a.ranking && a.ranking.notes[0], b: b.ranking && b.ranking.title };
  });
  await check('doccheck #21 (3 Dec): a number word with a PART word in front gets no stored number ("advertising revenue", "online sales", "quarterly revenue", "beauty sales" for Estée Lauder); whole: "Meta\'s revenue in 2021", "Estée Lauder revenue", "How much revenue", "net sales and net income", "profitable", "total assets", and a name word in front ("Ulta Beauty sales")', async () => {
    const el = ['Estée Lauder', 'Estée Lauder Companies (The)', 'EL'];
    const w = (q, n = el) => JSON.stringify(chat.wholeMetricsOf(q, n));
    const got = [
      w("How did Apple iOS changes affect Meta's advertising revenue?", ['Meta', 'Apple']), w('What are Estée Lauder online sales?'), w('Estée Lauder quarterly revenue'), w('Estée Lauder beauty sales in China'),
      w("What was Meta's revenue in 2021?", ['Meta']), w('What was Estée Lauder revenue in 2024?'), w('How much revenue did Estée Lauder make?'), w("What were Estée Lauder's net sales and net income?"),
      w('Is Estée Lauder profitable?'), w('Estée Lauder total assets'), w('Ulta Beauty sales 2024', ['Ulta Beauty', 'ULTA']), w('What are the main risks for Estée Lauder?'),
    ];
    const want = ['{"metrics":[],"parts":["advertising revenue"]}', '{"metrics":[],"parts":["online sales"]}', '{"metrics":[],"parts":["quarterly revenue"]}', '{"metrics":[],"parts":["beauty sales"]}',
      '{"metrics":["Revenue"],"parts":[]}', '{"metrics":["Revenue"],"parts":[]}', '{"metrics":["Revenue"],"parts":[]}', '{"metrics":["Revenue","NetIncome"],"parts":[]}',
      '{"metrics":["NetIncome"],"parts":[]}', '{"metrics":["TotalAssets"],"parts":[]}', '{"metrics":["Revenue"],"parts":[]}', '{"metrics":[],"parts":[]}'];
    return eq(got, want) || got;
  });
  await check('charts (3 Dec): "What share of revenue do the top 5 cosmetic companies have?" is a ranking of cosmetic companies (top 5, revenue): a verb after the group ends it ("have", "are", "make"); must not change: "top 5 beauty trends" is not', async () => {
    const got = [await spec('What share of revenue do the top 5 cosmetic companies have?'), await spec('Which are the top 3 airline companies that make the most?'), await spec('What are the top 5 beauty trends?')];
    return eq(got, ['industry|cosmetic|Revenue|desc|5', 'industry|airline|Revenue|desc|3', null]) || got;
  });
  await check('the AI pick reply: an object from the chat\'s AI door ({tickers}) is read like the text reply; anything else -> null', async () => (
    eq(sec.readPickReply({ tickers: ['dal', 'UAL', 'DAL'] }), ['DAL', 'UAL']) && sec.readPickReply({ answer: 'x' }) === null
  ));

  // ── 7. Safety ─────────────────────────────────────────────────────────
  await check('safety: the switch is OFF unless .env says DR_SEC_SOURCES=on', async () => {
    const cfg = require('../modules/dynamicRag/chatConfig');
    return (process.env.DR_SEC_SOURCES === 'on') === cfg.SEC_SOURCES_ON;
  });
  await check('safety: this file only reads (no insert / update / delete / upsert anywhere in it), and no prompt text is in it', async () => {
    const src = require('fs').readFileSync(require.resolve('../modules/dynamicRag/secSources'), 'utf8');
    // (a list in memory may delete an item: found.delete(id) is not the database)
    return (!/\.(insert|update|upsert)\(|qdrant\.delete|\.from\([^)]*\)[^;]*\.delete\(/.test(src) && !/You are|Respond with|STRICT RULES/i.test(src)) || 'found';
  });
  await check('safety (3 Dec): the chat loads the SEC code ONLY when the switch is on: no file of the chat loads it at the top; runWorkflow loads secInChat.js inside withSecSources, after the switch check', async () => {
    const fs = require('fs');
    const files = ['runWorkflow', 'generateAnswer', 'buildWorkflow'].map((f) => fs.readFileSync(require.resolve(`../modules/dynamicRag/${f}`), 'utf8'));
    const topLevel = files.some((src) => /^const[^\n]*require\('\.\/sec(InChat|Sources)'\)/m.test(src));
    const rw = files[0];
    const hook = rw.slice(rw.indexOf('async function withSecSources'), rw.indexOf('async function retrieveData'));
    return (!topLevel && /if \(!on \|\|/.test(hook) && hook.indexOf('if (!on') < hook.indexOf("require('./secInChat')")) || { topLevel, hook: hook.slice(0, 300) };
  });

  await check('safety (3 Dec): the ranking starts only when the switch is on (startSecRanking: the switch check comes before secInChat is loaded)', async () => {
    const rw = require('fs').readFileSync(require.resolve('../modules/dynamicRag/runWorkflow'), 'utf8');
    const f = rw.slice(rw.indexOf('function startSecRanking'), rw.indexOf('async function retrieveData'));
    return (f.length > 0 && f.indexOf('if (!on) return null') > 0 && f.indexOf('if (!on) return null') < f.indexOf("require('./secInChat')")) || f.slice(0, 400);
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
