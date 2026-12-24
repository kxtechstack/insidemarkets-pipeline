/**
 * modules/marketDynamics/matchCard.js
 *
 * Step 2 of the new Market Dynamics (MD_V2): does a new signal join an existing card, or start a new one?
 *
 * ONE RIGID RULE. Every card is anchored to its FIRST signal (the "seed", the cards table seed_signal_id).
 * A new signal is compared with the SEED, never with the card's title (a title gets broader every time
 * the card grows, so comparing with it let one card drift to 9 unrelated leadership changes).
 *
 * Every signal has an event key, written when it is picked (pickSignal.js):
 *   event_action  what happened   e.g. "appoints chief executive", "raises prices", "agrees acquisition"
 *   event_object  what it is about e.g. "chief executive", "retail prices", "acquisition of Company B"
 *
 * A new signal joins a card only when ALL of these are true:
 *   a. same signal (sub-category) as the card
 *   b. time: within MD2_THEME_DAYS (30) of the card's newest news, or within MD2_STORY_DAYS (180)
 *      when a company taking part in the new signal (main company, buyer, seller, partner...) is already
 *      on the card (one deal followed over months, reported from either side)
 *   c. market: same country as the seed (a "Global" side always matches); not checked for the same company
 *   d. the AI says the new event key is the SAME event as the seed's (prompt md_card_match_v1):
 *      same action about the same thing, or the next step of the same deal. Only a shared topic = no.
 * Cards that pass a-c are asked closest first (meaning of the event keys); the first "yes" wins.
 *
 * 25 Dec (Govind, IM review 19 Dec: "repeat signals, not combined. These are 1-2 days recent data so can be
 * combined. Last one week etc we should combine. More than that we can put as diff signal"): BEFORE the rule
 * above, a WEEK rule. A new signal joins a card of the SAME signal (sub-category) and the same market
 * (strict: India with India, Global with Global) when
 * the card, with the new signal on it, still covers MD2_WEEK_DAYS (7) days or less (first news to newest
 * news). No AI question: the kind of news is already the same. Several such cards: the one already naming
 * a company of the new signal first, then the newest. No week card -> the rule above, exactly as before.
 * MD2_WEEK_GROUP=off switches the week rule off. The same news already on the card is still not saved
 * twice (saveCard.js, sameEventOnCard).
 * A card that shares a company with the new signal is ALWAYS asked (first), whatever the meaning score:
 * the same deal is often worded very differently from each side ("agrees sale" / "completes acquisition").
 * Other cards are asked only when their seed's event key is close (MD2_KEY_MIN_SCORE).
 * No card passes -> new card. Nothing here depends on an industry, a client or a signal name.
 *
 *   const { findCard } = require('./matchCard');
 *   const { card, match, reason } = await findCard(signal, { clientId, signalId });
 *   // card = cards-table row or null; match = 'same_story' (company already on the card) | 'same_theme' | 'new'
 */

const { createClient } = require('@supabase/supabase-js');
const { getPrompt, fillPrompt } = require('../promptStore');
const { embedText } = require('../customSources/embedText');
const { askJson } = require('./aiJson');
const { companyKey } = require('./writeCard');
const { standardPlaces } = require('../placeNames');
const T = require('./tables');

const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY);

const THEME_DAYS = Number(process.env.MD2_THEME_DAYS) || 30;
const STORY_DAYS = Number(process.env.MD2_STORY_DAYS) || 180;
const MIN_KEY_SCORE = Number(process.env.MD2_KEY_MIN_SCORE) || 0.5;   // event keys this far apart are not compared at all
const MAX_AI_QUESTIONS = 3;
const DAY_MS = 864e5;
const WEEK_DAYS = Number(process.env.MD2_WEEK_DAYS) || 7;
const weekOn = () => !/^(off|false|0|no)$/i.test(String(process.env.MD2_WEEK_GROUP || 'on').trim());

const cosine = (a, b) => { let dot = 0; for (let i = 0; i < a.length; i++) dot += a[i] * b[i]; return dot; };
const cut = (text, n) => String(text || '').replace(/\s+/g, ' ').trim().slice(0, n);
const day = (d) => (d ? String(d).slice(0, 10) : 'unknown date');
const ms = (d) => { const t = new Date(d).getTime(); return Number.isFinite(t) ? t : null; };
const places = (value) => standardPlaces(value).filter((p) => p && p !== 'Unknown');
const keysOf = (s) => new Set([s.organization, ...(Array.isArray(s.companies) ? s.companies : [])]
  .map(companyKey).filter((k) => k && k !== 'unknown'));
const keyText = (s) => `${s.event_action || ''} | ${s.event_object || ''}`.trim() || cut(s.signal_title, 200);
const newCard = (reason) => ({ card: null, match: 'new', reason });

/** Code checks b and c for one card. Returns { ok, story, why }. */
function codeCheck(signal, card, seed, members) {
  const mine = keysOf(signal);
  const story = members.some((m) => [...keysOf(m)].some((k) => mine.has(k)));
  const when = ms(signal.published_date);
  const latest = ms(card.latest_signal_at || card.last_enriched_at);
  const limit = story ? STORY_DAYS : THEME_DAYS;
  if (when !== null && latest !== null && Math.abs(when - latest) / DAY_MS > limit) {
    return { ok: false, story, why: `more than ${limit} days from the card's newest news` };
  }
  if (!story) {
    const a = places(signal.country);
    const b = places(seed.country);
    const anyGlobal = !a.length || !b.length || a.includes('Global') || b.includes('Global');
    if (!anyGlobal && !a.some((p) => b.includes(p))) return { ok: false, story, why: `different market (${a.join(', ')} vs ${b.join(', ')})` };
  }
  return { ok: true, story, why: story ? 'company already on the card' : 'same market, within the time window' };
}

/**
 * Same market as the seed, STRICT for the week rule: a country shared, or both "Global" (an unknown
 * country counts as Global). Unlike the rule below, "Global" does NOT match every country: on the real
 * data (25 Dec) that put Sudarshan/Heubach, AkzoNobel/Axalta and Rodda/Miller on an India M&A card.
 */
function sameMarket(signal, seed) {
  const a = places(signal.country);
  const b = places(seed.country);
  const ga = !a.length || a.includes('Global');
  const gb = !b.length || b.includes('Global');
  if (ga || gb) return ga && gb;
  return a.some((p) => b.includes(p));
}

/**
 * 25 Dec: the week rule for one card. ok when the card with the new signal still covers WEEK_DAYS or less
 * and the market is the same (not checked when a company of the new signal is already on the card).
 */
function weekCheck(signal, card, seed, members) {
  const when = ms(signal.published_date);
  const first = ms(card.first_signal_at) ?? ms(seed && seed.published_date);
  const latest = ms(card.latest_signal_at) ?? first;
  if (when === null || first === null || latest === null) return { ok: false, why: 'no news dates' };
  const span = (Math.max(latest, when) - Math.min(first, when)) / DAY_MS;
  if (span > WEEK_DAYS) return { ok: false, why: `the card would cover ${Math.round(span)} days (more than ${WEEK_DAYS})` };
  const mine = keysOf(signal);
  const story = members.some((m) => [...keysOf(m)].some((k) => mine.has(k)));
  if (!story && !sameMarket(signal, seed)) return { ok: false, why: 'different market' };
  return { ok: true, story, span };
}

/**
 * @param signal { signal_title, summary, organization, country, published_date, event_action, event_object }
 * @param ctx    { clientId, signalId }
 */
async function findCard(signal, { clientId, signalId }) {
  const when = ms(signal.published_date) ?? Date.now();
  const from = new Date(when - STORY_DAYS * DAY_MS).toISOString();
  const to = new Date(when + STORY_DAYS * DAY_MS).toISOString();

  // a. cards under the same signal, close enough in time to be possible at all
  const { data: cards, error } = await supabase.from(T.CARDS)
    .select('*')
    .eq('client_id', clientId).eq('signal_id', signalId)
    .in('status', ['active', 'fading'])
    .gte('latest_signal_at', from).lte('first_signal_at', to)
    .limit(200);
  if (error) return newCard(`card lookup failed (${error.message})`);
  if (!cards || !cards.length) return newCard('no card under this signal near this date');

  // the signals on those cards (seed + companies)
  const { data: members, error: mErr } = await supabase.from(T.SIGNALS)
    .select('id, insight_id, signal_title, organization, companies, country, published_date, event_action, event_object, created_at')
    .in('insight_id', cards.map((c) => c.id));
  if (mErr) return newCard(`card signals lookup failed (${mErr.message})`);
  const byCard = new Map();
  for (const m of members || []) {
    if (!byCard.has(m.insight_id)) byCard.set(m.insight_id, []);
    byCard.get(m.insight_id).push(m);
  }
  const seedOf = (card) => {
    const list = byCard.get(card.id) || [];
    return list.find((m) => m.id === card.seed_signal_id)
      || [...list].sort((x, y) => String(x.created_at).localeCompare(String(y.created_at)))[0];
  };

  // 25 Dec: the week rule first (same signal, same market, the card still covers a week or less)
  if (weekOn()) {
    const week = [];
    for (const card of cards) {
      const seed = seedOf(card);
      if (!seed) continue;
      const w = weekCheck(signal, card, seed, byCard.get(card.id) || []);
      if (w.ok) week.push({ card, ...w });
    }
    if (week.length) {
      week.sort((a, b) => (Number(b.story) - Number(a.story)) || String(b.card.latest_signal_at || '').localeCompare(String(a.card.latest_signal_at || '')));
      const p = week[0];
      return {
        card: p.card,
        match: 'same_week',
        reason: `same signal within ${WEEK_DAYS} days (card news ${day(p.card.first_signal_at)} to ${day(p.card.latest_signal_at)}, new ${day(signal.published_date)}; ${p.story ? 'company already on the card' : 'same market'})`,
      };
    }
  }

  // b + c. code checks
  const passed = [];
  const failed = [];
  for (const card of cards) {
    const seed = seedOf(card);
    if (!seed) continue;
    const check = codeCheck(signal, card, seed, byCard.get(card.id) || []);
    if (check.ok) passed.push({ card, seed, story: check.story, why: check.why });
    else failed.push(check.why);
  }
  if (!passed.length) return newCard(`${cards.length} card(s) under this signal, none passed the time/market check`);

  // closest seeds first (meaning of the event keys)
  const mine = await embedText(keyText(signal));
  for (const p of passed) p.score = cosine(mine, await embedText(keyText(p.seed)));
  const ranked = passed.filter((p) => p.story || p.score >= MIN_KEY_SCORE)
    .sort((a, b) => (Number(b.story) - Number(a.story)) || (b.score - a.score))
    .slice(0, MAX_AI_QUESTIONS);
  if (!ranked.length) return newCard(`${passed.length} card(s) passed time/market, none with a close event (best ${Math.max(...passed.map((p) => p.score)).toFixed(2)})`);

  // d. the AI compares the new event with each seed (one small yes/no question per card)
  const tpl = await getPrompt('md_card_match_v1');
  if (!tpl) return newCard('prompt md_card_match_v1 missing');
  const notSame = [];
  for (const p of ranked) {
    const a = await askJson(fillPrompt(tpl, {
      seed_org: p.seed.organization || 'Unknown', seed_country: p.seed.country || 'Global', seed_date: day(p.seed.published_date),
      seed_action: p.seed.event_action || '', seed_object: p.seed.event_object || '', seed_title: cut(p.seed.signal_title, 250),
      new_org: signal.organization || 'Unknown', new_country: signal.country || 'Global', new_date: day(signal.published_date),
      new_action: signal.event_action || '', new_object: signal.event_object || '', new_title: cut(signal.signal_title, 250),
    }), { max_tokens: 100 });
    const same = a && (a.same === true || String(a.same).toLowerCase() === 'true');
    if (same) {
      return { card: p.card, match: p.story ? 'same_story' : 'same_theme', reason: `${p.why}; same event as seed "${p.seed.signal_title}" (${cut(a.reason, 150)})` };
    }
    notSame.push(`"${p.seed.signal_title}": ${a ? cut(a.reason, 100) : 'no AI answer'}`);
  }
  return newCard(`not the same event as any close card (${notSame.join(' | ')})`);
}

// sameMarket + keysOf + WEEK_DAYS: also used by scripts/mdJoinWeekCards.js (one-time join of older cards, same rule)
module.exports = { findCard, codeCheck, weekCheck, sameMarket, keysOf, WEEK_DAYS };
