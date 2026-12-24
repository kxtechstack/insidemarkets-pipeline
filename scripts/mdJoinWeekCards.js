/**
 * scripts/mdJoinWeekCards.js
 *
 * ONE-TIME clean-up of OLDER Market Dynamics cards (25 Dec, Govind, IM review 19 Dec: "Repeat signals,
 * not combined also. Last one week etc we should combine. More than that we can put as diff signal").
 * New news is already grouped by the week rule (modules/marketDynamics/matchCard.js). This script joins
 * the cards saved BEFORE that rule, with the SAME rule:
 *   - same client and same signal (sub-category)
 *   - the joined card covers 7 days or less (first news to newest news, MD2_WEEK_DAYS)
 *   - every news of the joining card is the same market as the kept card's first news (strict: India with
 *     India, Global with Global), or names a company already on the kept card
 * The OLDEST card of a group is kept (its id, first news and bookmarks stay). The news of the other cards
 * move onto it, it is written again from ALL its news (same card writer and importance as a normal run),
 * and the emptied cards are deleted (the current code also deletes a card when its last news goes).
 * Nothing in this script depends on an industry, a client or a signal name.
 *
 * SAFE BY DEFAULT: without --apply it only PRINTS what it would join (no AI call, nothing changed).
 *
 *   node scripts/mdJoinWeekCards.js                      dry run, all clients
 *   node scripts/mdJoinWeekCards.js --client <id>        dry run, one client
 *   node scripts/mdJoinWeekCards.js --apply [--client <id>]
 *        1. saves a FULL backup of every card, news, version and bookmark it will touch
 *           (scripts/logs/mdJoinBackup-<time>.json) and stops if the backup cannot be saved
 *        2. per group: card writer first (nothing changed yet) -> news moved -> kept card saved
 *           (only if nobody changed it meanwhile; otherwise the news are moved back) -> bookmarks moved
 *           -> emptied cards deleted (only when no news is left on them and nobody changed them)
 *        2 AI calls per group (card writer + importance).
 *   node scripts/mdJoinWeekCards.js --undo scripts/logs/mdJoinBackup-<time>.json
 *        puts everything back as it was in the backup (cards, news, versions, bookmarks)
 *
 * Run it when no Market Dynamics run is going on.
 */
'use strict';
require('dotenv').config();
const fs = require('fs');
const path = require('path');

const DAY_MS = 864e5;
const ms = (d) => { const t = new Date(d).getTime(); return Number.isFinite(t) ? t : null; };
const day = (d) => (d ? String(d).slice(0, 10) : '?');
const cut = (t, n) => String(t || '').replace(/\s+/g, ' ').trim().slice(0, n);

function rules() {
  const m = require('../modules/marketDynamics/matchCard');
  return { sameMarket: m.sameMarket, keysOf: m.keysOf, WEEK_DAYS: m.WEEK_DAYS };
}

function seedOf(card, members) {
  return members.find((m) => m.id === card.seed_signal_id)
    || [...members].sort((x, y) => String(x.created_at).localeCompare(String(y.created_at)))[0];
}

/**
 * Groups the cards of ONE client and ONE signal. Returns only groups of 2+ cards:
 * [{ keep, cards: [keep, ...joining], members, first, latest }]
 * byCard: Map card id -> its news rows.
 */
function planGroups(cards, byCard) {
  const { sameMarket, keysOf, WEEK_DAYS } = rules();
  const sorted = [...cards].sort((a, b) => String(a.first_signal_at || '').localeCompare(String(b.first_signal_at || ''))
    || String(a.created_at || '').localeCompare(String(b.created_at || '')));
  const groups = [];
  for (const card of sorted) {
    const mem = byCard.get(card.id) || [];
    const first = ms(card.first_signal_at);
    const latest = ms(card.latest_signal_at) ?? first;
    if (!mem.length || first === null) continue;   // a card with no news or no dates is never touched
    const fits = [];
    for (const g of groups) {
      const span = (Math.max(g.latest, latest) - Math.min(g.first, first)) / DAY_MS;
      if (span > WEEK_DAYS) continue;
      const onCard = new Set(g.members.flatMap((m) => [...keysOf(m)]));
      const shares = (m) => [...keysOf(m)].some((k) => onCard.has(k));
      if (!mem.every((m) => shares(m) || sameMarket(m, g.seed))) continue;
      fits.push({ g, story: mem.some(shares) });
    }
    if (fits.length) {
      fits.sort((a, b) => (Number(b.story) - Number(a.story)) || (b.g.latest - a.g.latest));
      const g = fits[0].g;
      g.cards.push(card);
      g.members.push(...mem);
      g.first = Math.min(g.first, first);
      g.latest = Math.max(g.latest, latest);
    } else {
      groups.push({ keep: card, seed: seedOf(card, mem), cards: [card], members: [...mem], first, latest });
    }
  }
  return groups.filter((g) => g.cards.length > 1);
}

// ── database reads ─────────────────────────────────────────────────────────
async function must(p, what) {
  const { data, error } = await p;
  if (error) throw new Error(`${what}: ${error.message}`);
  return data || [];
}

async function readAll(sb, T, clientId) {
  const cards = [];
  for (let from = 0; ; from += 1000) {
    let q = sb.from(T.CARDS).select('*').in('status', ['active', 'fading']);
    if (clientId) q = q.eq('client_id', clientId);
    const page = await must(q.order('id').range(from, from + 999), 'cards');
    cards.push(...page);
    if (page.length < 1000) break;
  }
  const members = [];
  const ids = cards.map((c) => c.id);
  for (let i = 0; i < ids.length; i += 200) {
    members.push(...await must(sb.from(T.SIGNALS).select('*').in('insight_id', ids.slice(i, i + 200)), 'news'));
  }
  const byCard = new Map();
  for (const m of members) {
    if (!byCard.has(m.insight_id)) byCard.set(m.insight_id, []);
    byCard.get(m.insight_id).push(m);
  }
  return { cards, byCard };
}

async function planAll(sb, T, clientId) {
  const { cards, byCard } = await readAll(sb, T, clientId);
  const bucket = new Map();
  for (const c of cards) {
    const key = `${c.client_id}|${c.signal_id}`;
    if (!bucket.has(key)) bucket.set(key, []);
    bucket.get(key).push(c);
  }
  const groups = [];
  for (const list of bucket.values()) groups.push(...planGroups(list, byCard));
  return { groups, byCard, cardCount: cards.length };
}

async function namesFor(sb, groups) {
  const clientIds = [...new Set(groups.map((g) => g.keep.client_id))];
  const signalIds = [...new Set(groups.map((g) => g.keep.signal_id))];
  const dimIds = [...new Set(groups.map((g) => g.keep.submodule_id).filter(Boolean))];
  const safe = async (p) => { try { return await must(p, 'names'); } catch (e) { return []; } };
  const clients = clientIds.length ? await safe(sb.schema('admin').from('clients').select('id, company_name, industry').in('id', clientIds)) : [];
  const signals = signalIds.length ? await safe(sb.schema('admin').from('signals').select('id, signal_name').in('id', signalIds)) : [];
  const dims = dimIds.length ? await safe(sb.schema('admin').from('submodules').select('id, submodule_name').in('id', dimIds)) : [];
  return {
    client: new Map(clients.map((c) => [c.id, c])),
    signal: new Map(signals.map((s) => [s.id, s.signal_name])),
    dim: new Map(dims.map((d) => [d.id, d.submodule_name])),
  };
}

function describe(groups, byCard, names) {
  const lines = [];
  for (const g of groups) {
    const client = names.client.get(g.keep.client_id);
    const days = Math.round((g.latest - g.first) / DAY_MS);
    lines.push(`\n[${client ? client.company_name : g.keep.client_id}] ${g.keep.category || '?'} / ${names.signal.get(g.keep.signal_id) || g.keep.signal_id}`
      + `  -> ONE card, ${g.members.length} news, ${day(new Date(g.first).toISOString())} to ${day(new Date(g.latest).toISOString())} (${days} days)`);
    g.cards.forEach((c, i) => {
      const n = (byCard.get(c.id) || []).length;
      lines.push(`   ${i === 0 ? 'KEEP ' : 'join '} "${cut(c.title, 90)}"  (${day(c.first_signal_at)} to ${day(c.latest_signal_at)}, ${c.country || 'Global'}, ${n} news)`);
    });
  }
  return lines.join('\n');
}

// ── backup / join / undo ──────────────────────────────────────────────────
// "only if the version is still v" (an older card may have no version number)
const atVersion = (q, v) => (v === null || v === undefined ? q.is('version', null) : q.eq('version', v));

async function makeBackup(sb, T, groups, byCard, file) {
  const ids = groups.flatMap((g) => g.cards.map((c) => c.id));
  const joining = groups.flatMap((g) => g.cards.slice(1).map((c) => c.id));
  const versions = ids.length ? await must(sb.from(T.VERSIONS).select('*').in('card_id', ids), 'versions') : [];
  const bookmarks = joining.length
    ? await must(sb.from('user_bookmarks').select('*').eq('module', 'market').in('item_id', joining), 'bookmarks') : [];
  const backup = {
    made_at: new Date().toISOString(),
    groups: groups.map((g) => {
      const cardIds = g.cards.map((c) => c.id);
      return {
        keep_id: g.keep.id,
        cards: g.cards,
        signals: g.cards.flatMap((c) => byCard.get(c.id) || []),
        versions: versions.filter((v) => cardIds.includes(v.card_id)),
        bookmarks: bookmarks.filter((b) => cardIds.includes(b.item_id)),
      };
    }),
  };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(backup, null, 1));
  const back = JSON.parse(fs.readFileSync(file, 'utf8'));   // read it back: the backup must be complete
  if (back.groups.length !== groups.length) throw new Error('backup file did not save completely');
  return backup;
}

async function defaultImportance(clientId, writeup) {
  try {
    const { cardImpact } = require('../modules/marketInsights');
    return await cardImpact(clientId, writeup, writeup.facts.companies);
  } catch (e) {
    return { impact_level: 'Low', impact_reason: 'importance check failed' };
  }
}

/** Joins one group. Returns { ok, why }. Nothing is changed before the card writer has answered. */
async function joinGroup(sb, T, g, { writeCard, importance, industry, dimensionName, signalName }) {
  const keepId = g.keep.id;
  const otherIds = g.cards.slice(1).map((c) => c.id);
  const planned = new Map(g.cards.map((c) => [c.id, c.version]));

  // fresh read: if anything changed since the plan, leave the group alone
  const now = await must(sb.from(T.CARDS).select('*').in('id', g.cards.map((c) => c.id)), 'cards again');
  if (now.length !== g.cards.length || now.some((c) => c.version !== planned.get(c.id))) return { ok: false, why: 'cards changed since the plan - run again' };
  const keep = now.find((c) => c.id === keepId);
  const news = await must(sb.from(T.SIGNALS).select('*').in('insight_id', g.cards.map((c) => c.id)), 'news again');
  const moving = news.filter((s) => s.insight_id !== keepId);
  if (!moving.length) return { ok: false, why: 'no news to move' };

  // 1. card writer + importance (nothing changed yet)
  const writeup = await writeCard({ industry, dimensionName, signalName, card: keep, signals: news });
  if (!writeup) return { ok: false, why: 'card writer gave no usable answer - nothing changed' };
  const imp = await importance(keep.client_id, writeup);

  // 2. move the news onto the kept card (one statement)
  const { error: mErr } = await sb.from(T.SIGNALS).update({ insight_id: keepId }).in('insight_id', otherIds);
  if (mErr) return { ok: false, why: `news not moved (${mErr.message}) - nothing changed` };

  // 3. save the kept card (only if nobody changed it meanwhile)
  const fields = {
    title: writeup.title,
    summary: writeup.summary,
    short_summary: writeup.short_summary,
    business_impact: writeup.business_impact,
    country: writeup.country,
    signal_count: writeup.facts.count,
    relevance_level: imp.impact_level,
    impact_reason: imp.impact_reason,
    first_signal_at: writeup.facts.first,
    latest_signal_at: writeup.facts.latest,
    last_enriched_at: new Date().toISOString(),
    status: 'active',
    version: (keep.version || 0) + 1,
  };
  const { data: saved, error: uErr } = await atVersion(sb.from(T.CARDS).update(fields).eq('id', keepId), keep.version).select();
  if (uErr || !saved || !saved.length) {
    for (const id of otherIds) {   // put the news back where they were
      const mine = moving.filter((s) => s.insight_id === id).map((s) => s.id);
      if (mine.length) await sb.from(T.SIGNALS).update({ insight_id: id }).in('id', mine);
    }
    return { ok: false, why: `kept card not saved (${uErr ? uErr.message : 'changed meanwhile'}) - news put back` };
  }

  // 4. a version of the kept card (like a normal enrich)
  const newest = [...moving].sort((a, b) => String(b.published_date).localeCompare(String(a.published_date)))[0];
  const { error: vErr } = await sb.from(T.VERSIONS).insert({
    card_id: keepId, version: saved[0].version, reason: 'enriched', added_signal_id: newest.id,
    card: { ...saved[0], signal_ids: news.map((s) => s.id), joined_cards: otherIds },
  });
  const notes = [];
  if (vErr) notes.push(`version not saved (${vErr.message})`);

  // 5. bookmarks of the joining cards -> the kept card
  for (const id of otherIds) {
    const { error: bErr } = await sb.from('user_bookmarks').update({ item_id: keepId }).eq('module', 'market').eq('item_id', id);
    if (bErr) notes.push(`bookmark of ${id} not moved (${bErr.message})`);
  }

  // 6. delete the emptied cards (only when no news is left and nobody changed them)
  for (const id of otherIds) {
    const left = await must(sb.from(T.SIGNALS).select('id').eq('insight_id', id), 'news left');
    if (left.length) { notes.push(`card ${id} kept: ${left.length} news arrived meanwhile`); continue; }
    const { data: gone, error: dErr } = await atVersion(sb.from(T.CARDS).delete().eq('id', id), planned.get(id)).select('id');
    if (dErr) notes.push(`card ${id} not deleted (${dErr.message})`);
    else if (!gone || !gone.length) notes.push(`card ${id} not deleted (changed meanwhile)`);
  }
  return { ok: true, why: `"${cut(writeup.title, 90)}" now ${writeup.facts.count} news${notes.length ? ` | ${notes.join(' | ')}` : ''}` };
}

/** Puts back everything in a backup file. */
async function undo(sb, T, backup) {
  const out = [];
  for (const g of backup.groups) {
    const keep = g.cards.find((c) => c.id === g.keep_id);
    // 1. cards back (deleted ones re-made, the kept one as it was)
    const { error: cErr } = await sb.from(T.CARDS).upsert(g.cards, { onConflict: 'id' });
    if (cErr) { out.push(`group ${g.keep_id}: cards not put back (${cErr.message}) - stopped here`); continue; }
    // 2. news back on their old cards
    for (const c of g.cards) {
      const ids = g.signals.filter((s) => s.insight_id === c.id).map((s) => s.id);
      if (ids.length) {
        const { error } = await sb.from(T.SIGNALS).update({ insight_id: c.id }).in('id', ids);
        if (error) out.push(`news of ${c.id} not moved back (${error.message})`);
      }
    }
    // 3. versions: the deleted cards' versions back, the join version of the kept card removed
    await sb.from(T.VERSIONS).delete().eq('card_id', g.keep_id).gt('version', keep.version || 0);
    const lost = g.versions.filter((v) => v.card_id !== g.keep_id);
    if (lost.length) {
      const { error } = await sb.from(T.VERSIONS).upsert(lost, { onConflict: 'id' });
      if (error) out.push(`versions not put back (${error.message})`);
    }
    // 4. bookmarks back
    for (const b of g.bookmarks) {
      const { error } = await sb.from('user_bookmarks').update({ item_id: b.item_id }).eq('id', b.id);
      if (error) out.push(`bookmark ${b.id} not moved back (${error.message})`);
    }
    out.push(`group ${g.keep_id}: put back (${g.cards.length} cards, ${g.signals.length} news)`);
  }
  return out;
}

// ── command line ───────────────────────────────────────────────────────────
async function main() {
  const args = process.argv.slice(2);
  const opt = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : null; };
  const { createClient } = require('@supabase/supabase-js');
  const sb = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY);
  const T = require('../modules/marketDynamics/tables');

  if (args.includes('--undo')) {
    const file = opt('--undo');
    if (!file || !fs.existsSync(file)) { console.error('Use: node scripts/mdJoinWeekCards.js --undo <backup file>'); process.exit(1); }
    const lines = await undo(sb, T, JSON.parse(fs.readFileSync(file, 'utf8')));
    console.log(lines.join('\n'));
    return;
  }

  const clientId = opt('--client');
  const { groups, byCard, cardCount } = await planAll(sb, T, clientId);
  const names = await namesFor(sb, groups);
  const joined = groups.reduce((n, g) => n + g.cards.length - 1, 0);
  console.log(`Market Dynamics: join older cards with the week rule (${rules().WEEK_DAYS} days, same signal, same market)`);
  console.log(`Cards read: ${cardCount}. Groups to join: ${groups.length}. Cards that would be joined into another: ${joined}.`);
  console.log(describe(groups, byCard, names));

  if (!args.includes('--apply')) {
    console.log('\nDRY RUN: nothing was changed. Check the list, then run again with --apply.');
    return;
  }
  if (!groups.length) { console.log('\nNothing to join.'); return; }

  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const file = path.join(__dirname, 'logs', `mdJoinBackup-${stamp}.json`);
  await makeBackup(sb, T, groups, byCard, file);
  console.log(`\nBackup saved: ${file}`);
  console.log(`(to undo: node scripts/mdJoinWeekCards.js --undo ${path.relative(process.cwd(), file)})\n`);

  const { writeCard } = require('../modules/marketDynamics/writeCard');
  let ok = 0;
  for (const g of groups) {
    const client = names.client.get(g.keep.client_id);
    const r = await joinGroup(sb, T, g, {
      writeCard,
      importance: defaultImportance,
      industry: client ? client.industry : '',
      dimensionName: names.dim.get(g.keep.submodule_id) || g.keep.category || '',
      signalName: names.signal.get(g.keep.signal_id) || '',
    });
    if (r.ok) ok += 1;
    console.log(`${r.ok ? 'JOINED ' : 'SKIPPED'} ${r.why}`);
  }
  console.log(`\nDone: ${ok} of ${groups.length} groups joined.`);
}

if (require.main === module) {
  main().catch((e) => { console.error(`Stopped: ${e.message}`); process.exit(1); });
}

module.exports = { planGroups, planAll, makeBackup, joinGroup, undo, describe };
