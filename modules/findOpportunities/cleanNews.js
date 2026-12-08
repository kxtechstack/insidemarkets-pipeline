/**
 * modules/findOpportunities/cleanNews.js
 *
 * PHASE 4.1 of Find Opportunities (OPP): CLEAN THE NEWS BEFORE THE AI READS IT.
 * Plain code, no AI. Nothing is saved to the database. Every link that is removed keeps its REASON.
 *
 * Three checks, in this order:
 *   1. DATE CHECK (new)  Some websites show TODAY's date on old archive pages, so the search thinks old news is new
 *                        (first test run: 61 of 265 links from one site, news from 2016-2021).
 *                        The article's own words say the real date:
 *                          - "This article first appeared in ... on April 5, 2016"
 *                          - a dateline at the start: "KUALA LUMPUR (Jan 19):"  or  "SINGAPORE, Nov 20 (Reuters) -"
 *                        When they disagree with the search date, the article's own date is used.
 *                        A website that did this for 2+ articles in the same run is not trusted for its other articles:
 *                        their date is read from the page itself (fetcher.js extractDateFromHtml); no date found = dropped.
 *                        Nothing here names a website: it works the same for every site and every client.
 *   2. QUALITY FILTER    the shared checks all modules use (qualityFilter.js): too short, not English,
 *                        too old (uses the date fixed in step 1), how-to guide.
 *                        + OPP's own window: older than this run looks back (first run 30 days, daily 3 days) = dropped.
 *   3. SAME STORY        the shared same-story check (topicDedup.js removeSameTopicArticles): copies of one news story
 *                        from different websites -> only the first is kept, so the AI is not paid to read the same story twice.
 *                        It only READS the dedup list in Qdrant; nothing is written there in this step.
 *
 * cleanNews(items, { clientId, moduleId, windowDays }) -> { kept, dropped, dateFixes, untrustedSites, counts }
 *   items come from collectNews.js: { url, title, text, publishedDate, host, foundBy }
 */

const { extractDateFromHtml, sanitizePublishedDate } = require('../fetcher');
const { checkArticleQuality } = require('../qualityFilter');
const { removeSameTopicArticles } = require('../topicDedup');

const DAY = 864e5;
const DATE_CLUE_CHARS = 500;     // the date clues are always near the start of the article
const DATE_DIFF_DAYS = 3;        // search date and article date may differ this much (time zones, late publishing)
const UNTRUSTED_SITE_AFTER = 2;  // a site with this many wrong dates in one run is not trusted for its other articles

const MONTHS = {
  jan: 0, january: 0, feb: 1, february: 1, mar: 2, march: 2, apr: 3, april: 3, may: 4, jun: 5, june: 5,
  jul: 6, july: 6, aug: 7, august: 7, sep: 8, sept: 8, september: 8, oct: 9, october: 9, nov: 10, november: 10,
  dec: 11, december: 11,
};
const monthOf = (word) => {
  const m = MONTHS[String(word || '').toLowerCase().replace(/\.$/, '')];
  return Number.isInteger(m) ? m : null;
};
const isoDay = (d) => new Date(d).toISOString().slice(0, 10);
const daysBetween = (a, b) => Math.round((new Date(a).getTime() - new Date(b).getTime()) / DAY);

// ---------------------------------------------------------------------
// 1. Date check
// ---------------------------------------------------------------------
/**
 * Lines that give a FULL date (with the year), so the date is certain:
 *   "This article first appeared in The Edge ... on April 5, 2016"   ("first published in ... on 5 April 2016")
 *   "First Published: Saturday, 21 Nov 2026"
 */
function firstAppearedDate(text) {
  const t = String(text || '').slice(0, DATE_CLUE_CHARS + 300);
  let m = t.match(/first (?:appeared|published) in\b.{0,120}?\bon\s+([A-Za-z]{3,9})\.?\s+(\d{1,2}),?\s+(\d{4})/i);
  if (m && monthOf(m[1]) !== null) return Date.UTC(+m[3], monthOf(m[1]), +m[2]);
  m = t.match(/first (?:appeared|published) in\b.{0,120}?\bon\s+(\d{1,2})\s+([A-Za-z]{3,9})\.?,?\s+(\d{4})/i);
  if (m && monthOf(m[2]) !== null) return Date.UTC(+m[3], monthOf(m[2]), +m[1]);
  m = t.match(/first published\s*:\s*(?:[A-Za-z]+,?\s+)?(\d{1,2})\s+([A-Za-z]{3,9})\.?,?\s+(\d{4})/i);
  if (m && monthOf(m[2]) !== null) return Date.UTC(+m[3], monthOf(m[2]), +m[1]);
  return null;
}

/**
 * A dateline at the start: "KUALA LUMPUR (Jan 19):"  "SINGAPORE (March 30) -"  "MUMBAI, Nov 20 (Reuters) -"
 * It has no year, so the year is the LATEST one that is not after the search date (+ a small margin).
 * That is the newest the article can be: if even that is too old, the article is surely old.
 */
function datelineDate(text, searchDate) {
  const t = String(text || '').slice(0, DATE_CLUE_CHARS);
  const m = t.match(/\(\s*([A-Za-z]{3,9})\.?\s+(\d{1,2})\s*\)\s*[:\-–—]/)
    || t.match(/,\s*([A-Za-z]{3,9})\.?\s+(\d{1,2})\s*\([A-Za-z][A-Za-z .]{1,30}\)\s*[:\-–—]/);
  if (!m) return null;
  const month = monthOf(m[1]);
  const day = +m[2];
  if (month === null || day < 1 || day > 31) return null;
  const ref = new Date(searchDate || Date.now());
  let year = ref.getUTCFullYear();
  if (Date.UTC(year, month, day) > ref.getTime() + DATE_DIFF_DAYS * DAY) year -= 1;
  return Date.UTC(year, month, day);
}

/**
 * Fixes each item's date from its own words. Returns the list of fixes (for the report).
 * item.publishedDate is changed in place; item.dateNote says what happened.
 */
async function checkDates(items) {
  const fixes = [];
  const wrongBySite = new Map();                     // site -> how many articles had a clearly wrong date

  for (const it of items) {
    const searchDate = it.publishedDate;
    const certain = firstAppearedDate(it.text);
    const clue = certain || datelineDate(it.text, searchDate);
    if (!clue) continue;
    it.dateClue = certain ? 'certain' : 'dateline';  // a dateline has no year: its year is a guess
    const diff = searchDate ? daysBetween(searchDate, clue) : null;
    if (diff !== null && Math.abs(diff) <= DATE_DIFF_DAYS) continue;   // the dates agree
    it.publishedDate = new Date(clue).toISOString();
    it.dateNote = `${certain ? '"first appeared / first published" line' : 'dateline'} says ${isoDay(clue)} (search said ${searchDate ? isoDay(searchDate) : 'no date'})`;
    fixes.push({ url: it.url, title: it.title, from: searchDate || null, to: it.publishedDate, why: it.dateNote });
    if (diff !== null && diff > 30) wrongBySite.set(it.host, (wrongBySite.get(it.host) || 0) + 1);
  }

  // A site that showed wrong dates 2+ times is not trusted for its other articles: unless the article has a CERTAIN date
  // (with a year), the date is read from the page itself. A dateline has no year, so on such a site it is not enough.
  const untrusted = new Set([...wrongBySite].filter(([, n]) => n >= UNTRUSTED_SITE_AFTER).map(([host]) => host));
  for (const it of items) {
    if (!untrusted.has(it.host) || it.dateClue === 'certain') continue;
    if (it.publishedDate && daysBetween(Date.now(), it.publishedDate) > 30) continue;   // already too old: dropped anyway
    const raw = await extractDateFromHtml(it.url);
    const pageDate = raw ? sanitizePublishedDate(raw, 'page', it.url) : null;
    if (pageDate) {
      if (Math.abs(daysBetween(it.publishedDate, pageDate)) > DATE_DIFF_DAYS) {
        fixes.push({ url: it.url, title: it.title, from: it.publishedDate, to: pageDate, why: 'site shows wrong dates - date taken from the page itself' });
      }
      it.publishedDate = pageDate;
      it.dateNote = `site shows wrong dates - page says ${isoDay(pageDate)}`;
    } else {
      it.publishedDate = null;                       // the quality filter drops articles with no date
      it.dateNote = 'site shows wrong dates and the page has no date of its own';
    }
  }
  return { fixes, untrustedSites: [...untrusted] };
}

// ---------------------------------------------------------------------
// The whole cleaning
// ---------------------------------------------------------------------
async function cleanNews(items, { clientId, moduleId, windowDays } = {}) {
  if (!clientId || !moduleId) throw new Error('cleanNews needs clientId and moduleId');
  const oldestOk = windowDays ? Date.now() - (Number(windowDays) + DATE_DIFF_DAYS) * DAY : null;
  const work = (items || []).map((it) => ({ ...it }));     // never change the caller's list
  const dropped = [];
  const counts = { in: work.length, dateFixed: 0, droppedQuality: 0, droppedSameStory: 0, kept: 0 };

  // 1. dates
  const { fixes, untrustedSites } = await checkDates(work);
  counts.dateFixed = fixes.length;

  // 2. quality (with the fixed dates)
  const afterQuality = [];
  for (const it of work) {
    let reason = await checkArticleQuality(it);
    if (!reason && oldestOk && new Date(it.publishedDate).getTime() < oldestOk) reason = `older than this run's window (${windowDays} days)`;
    if (reason) {
      counts.droppedQuality++;
      dropped.push({ url: it.url, title: it.title, host: it.host, step: 'quality filter', reason: it.dateNote ? `${reason} - ${it.dateNote}` : reason });
    } else {
      afterQuality.push(it);
    }
  }

  // 3. same story (newest first, so the freshest copy of a story is the one kept)
  afterQuality.sort((a, b) => String(b.publishedDate || '').localeCompare(String(a.publishedDate || '')));
  const unique = await removeSameTopicArticles(afterQuality, clientId, moduleId);
  const keptUrls = new Set(unique.map((it) => it.url));
  for (const it of afterQuality) {
    if (keptUrls.has(it.url)) continue;
    counts.droppedSameStory++;
    dropped.push({ url: it.url, title: it.title, host: it.host, step: 'same story', reason: 'same news story as another article we kept' });
  }

  counts.kept = unique.length;
  return { kept: unique, dropped, dateFixes: fixes, untrustedSites, counts };
}

module.exports = { cleanNews, firstAppearedDate, datelineDate };
