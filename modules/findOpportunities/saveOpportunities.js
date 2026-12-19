/**
 * modules/findOpportunities/saveOpportunities.js
 *
 * PHASE 7 of Find Opportunities (OPP): JOIN REPEATS, THEN SAVE.
 *
 * Rules (decided in Phase 0, same for every client):
 *   - One LIST ROW (public.opp_opportunities) = one client + one company + one type.
 *     A new signal for the same company + type within MERGE_DAYS (15) of the row's latest event joins that row
 *     (the row moves up: latest date, count, last_updated_at = "New" again). Later than that = a new row.
 *   - One SIGNAL (public.opp_signals) = one news event. Another link about the same row within SAME_EVENT_DAYS (2)
 *     is the same event: its link is added to extra_urls, no new signal.
 *   - A link already saved for this client is never saved twice (unique client_id + url).
 *   - (19 Dec) TWO DIFFERENT DEALS are never joined: when two news of the same company + type both name a money
 *     amount, but no amount is the same, they are different deals (Dilip Buildcon Rs 578.60 crore and Rs 901 crore
 *     = 2 rows). No amount in one of them = joined as before.
 */

const { createClient } = require('@supabase/supabase-js');
const { LIMITS } = require('./constants');

const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY);
const DAY = 864e5;
const dayOf = (d) => new Date(`${String(d).slice(0, 10)}T00:00:00Z`).getTime();
const daysApart = (a, b) => Math.abs(dayOf(a) - dayOf(b)) / DAY;

// money amounts in a text: a number next to a currency or a money word ("Rs 2,534 crore", "$417mln", "AED 1.4 billion")
const CURRENCY = String.raw`(?:rs\.?|inr|₹|us\$|\$|usd|aed|qr|qar|omr|sar|kwd|bhd|tk|bdt|lkr|npr|eur|€|£|gbp|cny|rmb|krw|vnd|egp)`;
const MONEY_WORD = String.raw`(?:crore|crores|cr|lakh|lakhs|million|mn|mln|billion|bn|trillion)`;
const AMOUNT_RE = new RegExp(String.raw`${CURRENCY}\s*([\d][\d,]*(?:\.\d+)?)|([\d][\d,]*(?:\.\d+)?)\s*${MONEY_WORD}\b`, 'gi');
function amountsOf(text) {
  const out = new Set();
  for (const m of String(text || '').matchAll(AMOUNT_RE)) {
    const n = parseFloat(String(m[1] || m[2]).replace(/,/g, ''));
    if (Number.isFinite(n) && n > 0) out.add(String(n));
  }
  return out;
}
/** true only when both news name money amounts and none of them is the same = two different deals */
function differentDeal(a, b) {
  const A = amountsOf(`${a.headline || ''} ${a.summary || ''}`);
  const B = amountsOf(`${b.headline || ''} ${b.summary || ''}`);
  if (!A.size || !B.size) return false;
  for (const x of A) if (B.has(x)) return false;
  return true;
}

/**
 * In memory: one company's fitted signals -> rows (type + 15 days) -> events (2 days) with extra links.
 * @param signals  this company's signals of this run (from readNews), any order
 * @returns [{ type, signalId, latestDate, events: [{ main, extraUrls[] }] }]  newest first
 */
function rowsOfCompany(signals) {
  const sorted = [...signals].sort((a, b) => dayOf(b.eventDate) - dayOf(a.eventDate));
  const rows = [];
  for (const s of sorted) {
    let row = rows.find((r) => r.type === s.type && daysApart(r.oldestDate, s.eventDate) <= LIMITS.MERGE_DAYS
      && !r.events.some((e) => differentDeal(e.main, s)));
    if (!row) {
      row = { type: s.type, signalId: s.signalId, latestDate: s.eventDate, oldestDate: s.eventDate, events: [] };
      rows.push(row);
    }
    if (dayOf(s.eventDate) < dayOf(row.oldestDate)) row.oldestDate = s.eventDate;
    const same = row.events.find((e) => daysApart(e.main.eventDate, s.eventDate) <= LIMITS.SAME_EVENT_DAYS && !differentDeal(e.main, s));
    if (same) { if (s.url !== same.main.url && !same.extraUrls.includes(s.url)) same.extraUrls.push(s.url); } else row.events.push({ main: s, extraUrls: [] });
  }
  return rows;
}

/**
 * Saves one row (with its events) for one client and company. Joins an existing row when it is within MERGE_DAYS.
 * @param fit  { fitReason, advice } from fitCheck.askFit
 * @returns { opportunityId, added: true|false (new row), signalsAdded, linksAdded }
 */
async function saveRow(clientId, company, row, fit) {
  const now = new Date().toISOString();
  const newest = row.events[0].main;

  // an existing row of this company + type close in time?
  const from = new Date(dayOf(row.latestDate) - LIMITS.MERGE_DAYS * DAY).toISOString().slice(0, 10);
  const { data: candidates, error: eErr } = await supabase.from('opp_opportunities')
    .select('id, latest_event_date, signal_count, headline, summary')
    .eq('client_id', clientId).eq('company_id', company.id).eq('opportunity_type', row.type)
    .gte('latest_event_date', from)
    .order('latest_event_date', { ascending: false }).limit(10);
  if (eErr) throw new Error(`opp_opportunities read failed: ${eErr.message}`);
  // a row of this company + type in the window that is not a clearly different deal
  const match = (candidates || []).find((c) => !differentDeal(c, newest));
  const existing = match ? [match] : [];

  let opportunityId;
  let added = false;
  if (existing && existing.length) {
    opportunityId = existing[0].id;
  } else {
    const { data: ins, error: iErr } = await supabase.from('opp_opportunities').insert({
      client_id: clientId,
      company_id: company.id,
      signal_id: row.signalId || null,
      opportunity_type: row.type,
      company_name: company.name,
      headline: newest.headline,
      summary: newest.summary,
      fit_reason: fit.fitReason,
      signal_count: 0,
      latest_event_date: row.latestDate,
      first_seen_at: now,
      last_updated_at: now,
    }).select('id').single();
    if (iErr) throw new Error(`opp_opportunities insert failed: ${iErr.message}`);
    opportunityId = ins.id;
    added = true;
  }

  // the row's signals already saved (to join the same event and skip links already saved)
  const { data: saved, error: sErr } = await supabase.from('opp_signals')
    .select('id, url, event_date, extra_urls').eq('client_id', clientId).eq('opportunity_id', opportunityId);
  if (sErr) throw new Error(`opp_signals read failed: ${sErr.message}`);
  const savedUrls = new Set((saved || []).flatMap((s) => [s.url, ...(Array.isArray(s.extra_urls) ? s.extra_urls : [])]));

  let signalsAdded = 0;
  let linksAdded = 0;
  for (const ev of row.events) {
    const urls = [ev.main.url, ...ev.extraUrls].filter((u) => !savedUrls.has(u));
    if (!urls.length) continue;
    const sameEvent = (saved || []).find((s) => daysApart(s.event_date, ev.main.eventDate) <= LIMITS.SAME_EVENT_DAYS);
    if (sameEvent) {
      const extra = [...(Array.isArray(sameEvent.extra_urls) ? sameEvent.extra_urls : []), ...urls];
      await supabase.from('opp_signals').update({ extra_urls: extra }).eq('id', sameEvent.id);
      sameEvent.extra_urls = extra;
      urls.forEach((u) => savedUrls.add(u));
      linksAdded += urls.length;
      continue;
    }
    const s = ev.main;
    const { data: ins, error: iErr } = await supabase.from('opp_signals').upsert({
      client_id: clientId,
      company_id: company.id,
      opportunity_id: opportunityId,
      signal_id: s.signalId || null,
      opportunity_type: s.type,
      headline: s.headline,
      summary: s.summary,
      advice: ev === row.events[0] ? (fit.advice || null) : null,
      event_date: s.eventDate,
      url: s.url,
      source_domain: s.sourceDomain || null,
      published_date: s.publishedDate || null,
      extra_urls: ev.extraUrls.filter((u) => u !== s.url),
      country: s.eventCountry || s.companyCountry || null,
    }, { onConflict: 'client_id,url', ignoreDuplicates: true }).select('id, event_date, url, extra_urls');
    if (iErr) throw new Error(`opp_signals insert failed: ${iErr.message}`);
    if (ins && ins.length) {
      saved.push(ins[0]);
      signalsAdded++;
    }
    urls.forEach((u) => savedUrls.add(u));
  }

  // the row: count, latest date, newest headline; "New" again only when something was added
  if (signalsAdded || added) {
    const { count } = await supabase.from('opp_signals').select('id', { count: 'exact', head: true }).eq('opportunity_id', opportunityId);
    const update = { signal_count: count || signalsAdded, last_updated_at: now };
    if (!added && existing[0] && dayOf(row.latestDate) >= dayOf(existing[0].latest_event_date)) {
      Object.assign(update, { latest_event_date: row.latestDate, headline: newest.headline, summary: newest.summary, fit_reason: fit.fitReason });
    }
    await supabase.from('opp_opportunities').update(update).eq('id', opportunityId);
  }
  return { opportunityId, added, signalsAdded, linksAdded };
}

module.exports = { rowsOfCompany, saveRow, amountsOf, differentDeal };
