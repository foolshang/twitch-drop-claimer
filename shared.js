/**
 * shared.js - loaded first in every context (content script, background,
 * popup) so game-name <-> slug conversion stays identical everywhere.
 */

// bump this string on every meaningful source edit, and say the expected
// value out loud when asking for a fresh test - lets whoever's testing
// confirm from the background console alone that Firefox is actually running
// this exact source tree, not a stale reload/cached build/old .xpi.
const BUILD_MARKER = "2026-12-26-r10";

const ALIASES = {
  // Path of Exile
  "poe": "path-of-exile",
  "poe1": "path-of-exile",
  "poe2": "path-of-exile-2",
  "path of exile": "path-of-exile",
  "path of exile 2": "path-of-exile-2",
  // a few other popular games (add more as needed)
  "dota2": "dota-2",
  "lol": "league-of-legends",
  "wow": "world-of-warcraft",
  "gtav": "grand-theft-auto-v",
  "cs2": "counter-strike-2",
  "d4": "diablo-iv",
  "diablo 4": "diablo-iv",
  "ff14": "final-fantasy-xiv-online",
  "ffxiv": "final-fantasy-xiv-online",
  // Twitch shows this game as "Rainbow Six Siege" now, but the directory
  // category slug still keeps the legacy "tom-clancys-" prefix - confirmed
  // live 2026-09-01: /directory/category/rainbow-six-siege renders blank
  // (no h1, 0 cards), /directory/category/tom-clancys-rainbow-six-siege is
  // the real one ("Rainbow Six Siege - Twitch", 30 cards). So the
  // displayName -> toSlug path (used by the open-campaign resolver too) has
  // to be redirected here.
  "r6": "tom-clancys-rainbow-six-siege",
  "r6s": "tom-clancys-rainbow-six-siege",
  "rainbow six": "tom-clancys-rainbow-six-siege",
  "rainbow six siege": "tom-clancys-rainbow-six-siege",
  "rainbow 6 siege": "tom-clancys-rainbow-six-siege",
};

// Accents are folded, not deleted: "Pokémon UNITE" is "pokemon-unite" (it was "pok-mon-unite", so its
// campaign never matched). Combining marks are dropped after a canonical decomposition.
const foldAccents = (s) => String(s || "").normalize("NFD").replace(/\p{M}/gu, "");

// Slugs a game's name leads to that are not its directory: used only once that directory page proved invalid (#46).
const SLUG_FALLBACKS = { overwatch: "overwatch-2" };

function toSlug(input) {
  const key = foldAccents((input || "").trim().toLowerCase());
  if (!key) return "";
  if (ALIASES[key]) return ALIASES[key];
  return key
    .replace(/['’:]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

// paths that are not channel names
const RESERVED_PATHS = new Set([
  "directory", "drops", "search", "settings", "subscriptions", "wallet",
  "inventory", "friends", "videos", "downloads", "jobs", "turbo", "p",
]);

function channelFromUrl(urlStr) {
  try {
    const u = new URL(urlStr);
    if (!/(^|\.)twitch\.tv$/.test(u.hostname)) return null;
    const parts = u.pathname.split("/").filter(Boolean);
    if (parts.length === 1 && !RESERVED_PATHS.has(parts[0].toLowerCase())) {
      return parts[0];
    }
  } catch {
    // ignore
  }
  return null;
}

// "poe2, Diablo 4\n path of exile\n @favoritestreamer" -> [{input, slug}, ...],
// de-duplicated, order preserved (priority = list order, shared by games and
// pinned channels alike - one combined tabQuota, not a separate pool per type).
//
// A line starting with "@" pins a specific channel instead of a game: the
// user wants that exact channel watched (bypassing the directory's
// lowest-viewer auto-pick), whatever game it happens to be playing.
// `slug` starts out as a synthetic "channel:<name>" key (there's no real
// game slug yet - the channel might not even be live) so every existing
// per-slug storage map (watchTabs/watchMeta/campaignProgress/...) still has
// a stable, unique key to index by. Once background.js observes what game
// the pinned channel is actually streaming, it rewrites this entry's slug to
// the real category slug (see handleChannelPlayingGame) and everything
// downstream (inventory-progress matching, badges, isGameDone) treats it
// exactly like an ordinary typed-game entry from that point on.
// One line of the watch-list text as a pinned channel: { channel } for "@name", for a twitch.tv channel URL
// (with or without a leading "@", with or without "https://"), { invalid: true } for a line that is meant as one
// but cannot work ("@@x", "@ a b", "@https://example.com/x", a twitch.tv URL that is not a channel page), and
// null for an ordinary game line. A login is letters, digits and underscores (1-25).
const CHANNEL_LOGIN = /^[A-Za-z0-9_]{1,25}$/;
function pinnedLineOf(line) {
  const t = String(line || "").trim();
  const bare = t.replace(/^@/, "");
  if (/^(?:https?:\/\/)?(?:www\.|m\.)?twitch\.tv\//i.test(bare)) {
    const ch = channelFromUrl(/^https?:/i.test(bare) ? bare : "https://" + bare);
    return ch && CHANNEL_LOGIN.test(ch) ? { channel: ch } : { invalid: true };
  }
  if (/^@?https?:\/\//i.test(t)) return { invalid: true }; // some other site's URL
  if (!t.startsWith("@")) return null;
  const channel = t.slice(1).trim();
  return CHANNEL_LOGIN.test(channel) ? { channel } : { invalid: true };
}

function parseWatchList(raw) {
  const lines = (raw || "").split("\n").map((l) => l.trim()).filter(Boolean);
  const seen = new Set();
  const list = [];
  for (const input of lines) {
    const pinned = pinnedLineOf(input);
    if (pinned) {
      if (pinned.invalid) continue; // reported by invalidWatchLines, never turned into a broken URL
      const channel = pinned.channel;
      const key = "channel:" + channel.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      list.push({ input: "@" + channel, slug: key, channel, pinnedChannel: true });
      continue;
    }
    const slug = toSlug(input);
    if (!slug || seen.has(slug)) continue;
    seen.add(slug);
    list.push({ input, slug });
  }
  return list;
}

function directoryUrl(slug) {
  return `https://www.twitch.tv/directory/category/${slug}?filter=drops`;
}

function channelUrl(channel) {
  return `https://www.twitch.tv/${encodeURIComponent(channel)}`;
}

function searchUrl(term) {
  return `https://www.twitch.tv/search?term=${encodeURIComponent(term)}`;
}

// loose key for comparing game names across the typo/spacing/punctuation
// differences between what a user types and Twitch's own displayName
// ("Tom Clancy's The Division 2" -> "tomclancysthedivision2")
function normalizeGameName(s) {
  return foldAccents((s || "").toLowerCase()).replace(/[^a-z0-9]+/g, "");
}

// The lines of the watch-list text that cannot be used: a game line with nothing a category slug can be
// built from (only non-Latin letters, symbols) was dropped silently. The popup lists them instead.
function invalidWatchLines(raw) {
  const out = [];
  for (const line of (raw || "").split("\n").map((l) => l.trim()).filter(Boolean)) {
    const pinned = pinnedLineOf(line);
    if (pinned) { if (pinned.invalid) out.push(line); continue; }
    if (!toSlug(line)) out.push(line);
  }
  return out;
}

// Given a user's typed game name and the list of games that currently have
// an OPEN drop campaign ([{ slug, displayName, ... }] from background.js's
// openCampaigns snapshot), return the campaign entry that game name resolves
// to, or null. Deliberately loose on the name - once matched, Twitch's own
// displayName/slug is the source of truth - but never loose enough to bind
// the wrong game:
//   1. slug / alias equality (shared toSlug)
//   2. exact normalized displayName equality
//   3. one normalized name fully contains the other, the shorter is >= 4
//      chars, AND exactly one campaign matches that way (no ambiguous pick)
function matchOpenCampaign(input, campaigns) {
  if (!input || !Array.isArray(campaigns) || campaigns.length === 0) return null;
  const inSlug = toSlug(input);
  const inNorm = normalizeGameName(input);
  if (!inNorm) return null;

  let hit = campaigns.find((c) => c.slug && c.slug === inSlug);
  if (hit) return hit;

  hit = campaigns.find((c) => normalizeGameName(c.displayName) === inNorm);
  if (hit) return hit;

  const contained = campaigns.filter((c) => {
    const cn = normalizeGameName(c.displayName);
    if (!cn) return false;
    const [short, long] = cn.length < inNorm.length ? [cn, inNorm] : [inNorm, cn];
    return short.length >= 4 && long.includes(short);
  });
  return contained.length === 1 ? contained[0] : null;
}

// ---- claim backoff --------------------------------------------------------
// A clicked claim button that is still there CLAIM_VERIFY_MS later means Twitch
// rejected the claim (seen live: every DropsPage_ClaimDropRewards answered
// "failed integrity check" and the button stayed, so it used to be re-clicked
// every few seconds for ever). The state is kept by background.js, per reward
// and shared by every tab (content.js asks before it clicks): a failure in a
// row waits CLAIM_BACKOFF_MS[failures - 1] before the next click, and
// CLAIM_MAX_FAILURES in a row stops that reward for the rest of the browser
// session (so 1 -> 5 -> 15 min, then stop). A success forgets the reward.
// State is a plain JSON object { f, next, stop } (f = failures in a row, next =
// earliest next click, stop = given up), so it can live in storage.session.
const CLAIM_VERIFY_MS = 12_000;
const CLAIM_BACKOFF_MS = [60_000, 300_000, 900_000];
const CLAIM_MAX_FAILURES = 4;
// consecutive rejected claims (across all rewards, no success in between)
// before the popup tells the user to claim by hand / check their session
const CLAIM_WARN_STREAK = 3;

function claimBackoffAllows(state, now) {
  if (!state) return true;
  if (state.stop) return false;
  return now >= (state.next || 0);
}

function claimBackoffAfterFailure(state, now) {
  const f = ((state && state.f) || 0) + 1;
  if (f >= CLAIM_MAX_FAILURES) return { f, next: 0, stop: true };
  return { f, next: now + CLAIM_BACKOFF_MS[Math.min(f - 1, CLAIM_BACKOFF_MS.length - 1)], stop: false };
}

// ---- inventory campaigns -> watch-list entries (0.6.17) ---------------------
// A game can have several campaigns at once: one for everybody ("Rust Isles
// General Drops": no channel restriction) and many that only count on named
// channels ("Rust Isles Tac Gloves": allow.channels = [itsryanhiga, welyn]).
// Their inventory cards share the game's boxart, so the card's game says
// nothing about WHICH campaign it is. What does (real captures, 2026-10-01):
//   - the card's title link `/drops/campaigns?dropID=<campaign id>` and, for a
//     restricted campaign, the channel links of its "including /a and /b" hint;
//   - the Inventory GQL's dropCampaignsInProgress[] (inject.js
//     `inventoryCampaigns` signal): id, name, status, game and the complete
//     allow.channels (null for an unrestricted campaign).
// Entries then own cards like this (a "card" is what content.js's
// parseInventoryCampaigns reports, `meta` the GQL record of its campaign id):
//   a game entry ("Rust")        - cards of that game that are NOT restricted;
//   a pinned entry ("@streamer") - cards of ACTIVE campaigns whose allowed
//                                  channels include that channel (any number:
//                                  it is done only when all of them are). The
//                                  game the channel happens to be playing
//                                  right now plays no part in WHICH campaigns
//                                  those are - only in whether it is earning
//                                  them (entryPlaysWrongGame).
// A card that cannot be told apart is never lent to an entry it may not
// belong to - the entry just has no progress yet ("unknown", still watched).

// the game an entry is about: its slug, or for a pinned channel the game it was
// last seen playing (null until known; legacy entries rewritten by 0.6.16 and
// older keep the game slug in `slug`)
function entryGameSlug(g) {
  if (!g) return null;
  if (!g.pinnedChannel) return g.slug || null;
  if (g.gameSlug) return g.gameSlug;
  return g.slug && !String(g.slug).startsWith("channel:") ? g.slug : null;
}

const lcChannel = (s) => String(s || "").trim().replace(/^@/, "").toLowerCase();

// lower-case logins of the channels a card's campaign is restricted to ([] =
// not restricted): the GQL record of its campaign id when known, else the
// channel links the card itself shows
function cardChannels(card, meta) {
  const list = meta ? meta.channels : (card && card.channels);
  return Array.isArray(list) ? list.map(lcChannel).filter(Boolean) : [];
}

// every slug the card's game can be known by
function cardGameSlugs(card, meta, gameSlugMap) {
  const out = new Set();
  if (card && card.slug) out.add(card.slug);
  if (meta) {
    if (meta.gameName) out.add(toSlug(meta.gameName));
    if (meta.gameId && gameSlugMap && gameSlugMap[meta.gameId]) out.add(gameSlugMap[meta.gameId]);
  }
  return out;
}

// is the card's campaign over? Twitch's own status when the GQL record is
// there, else the card's "no longer available" text - but a game whose GQL
// campaigns include an ACTIVE one is never called expired by text alone (the
// real capture of two same-game cards, one ended and one current)
function cardIsExpired(card, meta, activeSlugs) {
  if (meta && meta.status) return meta.status !== "ACTIVE";
  if (!card || !card.expired) return false;
  return !(activeSlugs && card.slug && activeSlugs.has(card.slug));
}

// Is an unrestricted ("general") campaign of a game entry's game known: in progress in the Inventory GQL, on the
// page, or already part of the entry's record? Then the restricted ones are for @channel entries only (Rust).
function generalCampaignKnown(g, ctx = {}) {
  const record = ctx.progress && ctx.progress[g.slug];
  if (record && Array.isArray(record.generalIds) && record.generalIds.length > 0) return true;
  // a record of 0.6.31 or older (no generalIds field): a game entry could only own unrestricted campaigns then
  if (record && !("generalIds" in record) && ((record.campaignIds || []).length > 0 || record.total > 0)) return true;
  for (const meta of Object.values(ctx.metaById || {})) {
    if (meta && meta.status === "ACTIVE" && !isSubOnlyMeta(meta) && cardChannels(null, meta).length === 0 && cardGameSlugs(null, meta, ctx.gameSlugMap).has(g.slug)) return true;
  }
  return (ctx.cards || []).some((card) => {
    const meta = card && card.campaignId && ctx.metaById ? ctx.metaById[card.campaignId] || null : null;
    return cardChannels(card, meta).length === 0 && cardGameSlugs(card, meta, ctx.gameSlugMap).has(g.slug) && !cardIsExpired(card, meta, ctx.activeSlugs);
  });
}

// May a GAME entry own this restricted campaign (0.6.32)? Only when there is no general one, and no @channel entry
// on the list is named by it. Whichever channel was watched does not matter: drops of one campaign are earned on any
// of its channels.
function gameOwnsRestricted(g, channels, ctx = {}) {
  if ((ctx.watchList || []).some((p) => p.pinnedChannel && channels.includes(lcChannel(p.channel)))) return false;
  return !generalCampaignKnown(g, ctx);
}

// ctx: { metaById, gameSlugMap, activeSlugs, watchList, progress, cards } - all optional
function entryOwnsCard(g, card, ctx = {}) {
  const meta = card && card.campaignId && ctx.metaById ? ctx.metaById[card.campaignId] || null : null;
  const channels = cardChannels(card, meta);
  const games = cardGameSlugs(card, meta, ctx.gameSlugMap);
  if (g.pinnedChannel) {
    if (!channels.includes(lcChannel(g.channel))) return false;
    return !cardIsExpired(card, meta, ctx.activeSlugs); // only ACTIVE campaigns count
  }
  if (!games.has(g.slug)) return false;
  if (channels.length === 0) return true;
  // restricted: in progress, or one the entry's record already holds (so it can read as expired when it ends)
  const record = ctx.progress && ctx.progress[g.slug];
  const held = !!(record && card.campaignId && (record.campaignIds || []).includes(card.campaignId));
  if (cardIsExpired(card, meta, ctx.activeSlugs) && !held) return false;
  return gameOwnsRestricted(g, channels, ctx);
}

// the campaigns the Inventory GQL says an entry has in progress (for "is every
// one of them accounted for"): same rules as entryOwnsCard on the GQL records
function entryExpectedCampaignIds(g, ctx = {}) {
  const out = [];
  for (const meta of Object.values(ctx.metaById || {})) {
    if (!meta || meta.status !== "ACTIVE") continue;
    const channels = cardChannels(null, meta);
    const games = cardGameSlugs(null, meta, ctx.gameSlugMap);
    if (g.pinnedChannel) {
      if (!channels.includes(lcChannel(g.channel))) continue;
    } else if (!games.has(g.slug) || (channels.length > 0 && !gameOwnsRestricted(g, channels, ctx))) {
      continue;
    }
    out.push(meta.id);
  }
  return out;
}

// the progress record of an entry from the cards it owns. "Done" needs EVERY
// owned active card complete (and, when the GQL tells which campaigns the entry
// has in progress, every one of those to have a card); "expired" only when
// every owned card is expired. A card that is not complete is never hidden
// behind one that is.
function aggregateEntryProgress(cards, expectedIds) {
  if (!cards || cards.length === 0) return null;
  const expiredOf = (c) => !!c.expiredFinal;
  const active = cards.filter((c) => !expiredOf(c));
  const use = active.length ? active : cards;
  const complete = (c) => c.total > 0 && c.claimed >= c.total && !c.accountNotConnected;
  const seen = new Set(cards.map((c) => c.campaignId).filter(Boolean));
  const covered = !(expectedIds || []).some((id) => !seen.has(id));
  const known = use.every((c) => c.timeRemainingMin != null || complete(c));
  const expiries = use.map((c) => c.expiresAt).filter((t) => typeof t === "number");
  // the games of the campaigns still to be earned (all of them once every card is complete)
  const pending = use.filter((c) => !complete(c));
  const earn = pending.length ? pending : use;
  const uniq = (list) => [...new Set(list.filter(Boolean))];
  return {
    label: use[0].label,
    claimed: use.reduce((n, c) => n + c.claimed, 0),
    total: use.reduce((n, c) => n + c.total, 0),
    accountNotConnected: use.some((c) => c.accountNotConnected),
    expired: active.length === 0,
    allComplete: active.length > 0 && active.every(complete) && covered,
    expiresAt: expiries.length ? Math.min(...expiries) : null,
    timeRemainingMin: known ? use.reduce((n, c) => n + (c.timeRemainingMin || 0), 0) : null,
    campaignNames: use.map((c) => c.campaignName || (c.campaignId ? c.campaignId : null)).filter(Boolean),
    campaignIds: cards.map((c) => c.campaignId).filter(Boolean),
    // tiers per ACTIVE campaign of the entry (card total): what earnedDropRewards must reach for it to be done
    campaignTotals: Object.fromEntries(use.filter((c) => c.campaignId && c.total > 0).map((c) => [c.campaignId, c.total])),
    // every tier's reward name (duplicates kept) - what the Claimed section must list once the cards are gone
    tierNames: use.flatMap((c) => (c.tiers || []).map((t) => t.name).filter(Boolean)),
    // every tier of every card was at 100% in this reading (a claim pending or done): what lets the
    // Claimed section decide while the Inventory GQL still lists the campaign as unfinished
    allTiersFull: use.length > 0 && use.every((c) => (c.tiers || []).length > 0 && c.tiers.every((t) => t.full === true)),
    unnamedTiers: use.reduce((n, c) => n + (c.tiers || []).filter((t) => !t.name).length, 0),
    campaignGameSlugs: uniq(earn.flatMap((c) => c.gameSlugs || [])),
    campaignGameNames: uniq(earn.flatMap((c) => c.gameNames || [])),
  };
}

// ---- watch complete (0.6.32) -------------------------------------------------------------------------------------
// Every tier that needs watching is earned (claimed, its minutes are there, or its bar is full): watching longer
// earns nothing, whether or not the rewards can be claimed. card: what the page shows (may be null), meta: the
// Inventory GQL record (may be null). Returns null (something left to watch, or it cannot be told) or
//   { state: "complete"   - nothing left to claim,
//            "subs-only"  - only rewards that need a paid subscription are left,
//            "need-link"  - earned, unclaimed, and Twitch says the game account is NOT connected,
//            "claim-wait" - earned, unclaimed, account connected or unknown,
//     watched, total }   - tiers that need watching
function campaignWatchState(card, meta) {
  const tiers = card && Array.isArray(card.tiers) ? card.tiers : [];
  const full = tiers.length > 0 && tiers.every((t) => t && t.full === true);
  const cardClaimed = !!card && card.total > 0 && card.claimed >= card.total;
  const drops = meta && Array.isArray(meta.drops) ? meta.drops : [];
  if (drops.length === 0) {
    if (cardClaimed) return { state: "complete", watched: card.total, total: card.total };
    return full ? { state: "claim-wait", watched: tiers.length, total: tiers.length } : null;
  }
  const watch = drops.filter((d) => d.min > 0);
  const rest = drops.filter((d) => !(d.min > 0));
  const subs = rest.filter((d) => d.subs > 0 && d.claimed !== true);
  // a tier that asks for neither minutes nor a subscription (or whose minutes are not said): cannot be told
  if (rest.some((d) => d.claimed !== true && !(d.min === 0 && d.subs > 0))) return null;
  const barsCover = full && tiers.length >= watch.length;
  if (!watch.every((d) => d.claimed === true || (d.cur != null && d.cur >= d.min) || barsCover)) return null;
  const claimedAll = watch.every((d) => d.claimed === true) || (cardClaimed && card.total >= watch.length);
  const state = claimedAll ? (subs.length ? "subs-only" : "complete") : meta.linked === false ? "need-link" : "claim-wait";
  return { state, watched: watch.length, total: watch.length };
}

// The watch state of an entry: every one of its campaigns (the cards, and those the Inventory GQL lists without a
// card) watch complete. null = keep watching, or everything is claimed (allComplete says that).
function entryWatchState(cards, expectedIds, metaById = {}) {
  const active = (cards || []).filter((c) => !c.expiredFinal);
  if (active.length === 0) return null;
  const seen = new Set((cards || []).map((c) => c.campaignId).filter(Boolean));
  const items = active.map((c) => ({ card: c, meta: c.campaignId ? metaById[c.campaignId] || null : null }))
    .concat((expectedIds || []).filter((id) => !seen.has(id)).map((id) => ({ card: null, meta: metaById[id] || null })));
  const states = items.map((x) => ({ ...x, s: campaignWatchState(x.card, x.meta) }));
  if (states.some((x) => !x.s)) return null;
  const state = ["claim-wait", "need-link", "subs-only"].find((name) => states.some((x) => x.s.state === name));
  if (!state) return null;
  const linkOf = states.filter((x) => x.s.state === "need-link");
  const ends = linkOf.map((x) => (x.meta && x.meta.endAt) || (x.card && x.card.expiresAt)).filter((t) => typeof t === "number");
  return {
    watchState: state,
    watchedTiers: states.reduce((n, x) => n + x.s.watched, 0),
    watchTiers: states.reduce((n, x) => n + x.s.total, 0),
    linkUrl: linkOf.map((x) => x.meta && x.meta.linkUrl).find(Boolean) || null,
    linkEnd: ends.length ? Math.min(...ends) : null,
  };
}

// does any entry count as finished although something of it is not claimed (so no text may say "all claimed")?
const anyFinishedUnclaimed = (watchList, progress) => (watchList || []).some((g) => watchStateFinished((progress || {})[g.slug]));

// ---- what Twitch has (0.6.32) ---------------------------------------------------------------------------------
// campaignStore = { at: when the All Campaigns list was last read,
//   byId: { id: { gameId, gameName, name, startAt, endAt, status } }   - the campaigns that have not ended,
//   details: { id: { watch, subs, benefits, watchBenefits, watchNames, channels: null | [..] | "unknown", endAt } } }
const CAMPAIGN_STORE_FRESH_MS = 24 * 60 * 60 * 1000;

// a campaign the Inventory GQL shows to have no watch tier at all, only subscription rewards
function isSubOnlyMeta(meta) {
  const drops = meta && Array.isArray(meta.drops) ? meta.drops : [];
  return drops.length > 0 && drops.every((d) => d && d.min === 0 && d.subs > 0);
}

// what a campaign asks for: its stored details, else the Inventory GQL record. null = unknown.
function campaignInfo(id, ctx) {
  const d = ctx.store && ctx.store.details && ctx.store.details[id];
  if (d) return d;
  const m = ctx.metaById && ctx.metaById[id];
  const drops = m && Array.isArray(m.drops) ? m.drops : [];
  if (!drops.length || !drops.every((t) => t && (t.min > 0 || (t.min === 0 && t.subs > 0)))) return null;
  const watch = drops.filter((t) => t.min > 0).length;
  const subs = drops.length - watch;
  const benefits = m.benefits >= drops.length ? m.benefits : 0; // fewer rewards than tiers: some tier's are unknown
  return { watch, subs, benefits, watchBenefits: subs ? 0 : benefits, watchNames: [], channels: m.channels || null, claimedAllWatch: watch > 0 && drops.every((t) => !(t.min > 0) || t.claimed === true) };
}

// Are the CLAIMED items of this campaign enough for every watch tier? false = not, or it cannot be told.
function watchRewardsClaimed(id, info, earned) {
  if (info.claimedAllWatch) return true;
  const rec = earned && earned.byCampaign && earned.byCampaign[id];
  if (!rec || !(info.benefits > 0)) return false;
  if (rec.n >= info.benefits) return true;
  if (!info.subs) return info.watchBenefits > 0 && rec.n >= info.watchBenefits;
  // subscription rewards are claimed items too: only the names say which ones were claimed
  if (info.namesAmbiguous || !info.watchNames.length || info.watchNames.length !== info.watchBenefits) return false;
  const have = new Map();
  for (const n of rec.names || []) have.set(n, (have.get(n) || 0) + 1);
  return info.watchNames.every((n) => { const k = have.get(n) || 0; have.set(n, k - 1); return k > 0; });
}

const campaignLive = (c, now) => !!c && c.status === "ACTIVE" && !(c.endAt < now);
const storeFresh = (store, now) => !!store && !!store.byId && now - store.at <= CAMPAIGN_STORE_FRESH_MS;

// the live campaigns of the list that are this entry's game
function entryCampaigns(g, ctx) {
  const map = ctx.gameSlugMap || {};
  const slug = g.pinnedChannel ? g.gameSlug : g.slug;
  return Object.entries((ctx.store && ctx.store.byId) || {})
    .filter(([, c]) => campaignLive(c, ctx.now) && ((g.gameId && c.gameId === String(g.gameId)) || (slug && (map[c.gameId] || (ctx.replaced || {})[toSlug(c.gameName)] || toSlug(c.gameName)) === slug)))
    .map(([id, c]) => ({ id, ...c }));
}

const onPinnedEntry = (channels, ctx) => (ctx.watchList || []).some((p) => p.pinnedChannel && channels.includes(lcChannel(p.channel)));

// Is everything watching can earn for this entry's game already claimed? { state: "finished" | "open" | "unknown" }
// ("unknown" is never finished). ctx: { store, metaById, earned, gameSlugMap, replaced, watchList, retired, now }
function judgeEntry(g, ctx) {
  const unknown = { state: "unknown" };
  if (!storeFresh(ctx.store, ctx.now)) return unknown;
  let list;
  if (g.pinnedChannel) {
    const channel = lcChannel(g.channel);
    const all = Object.entries(ctx.store.byId).filter(([, c]) => campaignLive(c, ctx.now)).map(([id, c]) => ({ id, ...c }));
    const mine = all.filter((c) => { const i = campaignInfo(c.id, ctx); return i && Array.isArray(i.channels) && i.channels.includes(channel); });
    const games = new Set(mine.map((c) => c.gameId));
    list = all.filter((c) => games.has(c.gameId));
  } else list = entryCampaigns(g, ctx);
  list = list.filter((c) => !(ctx.retired && ctx.retired.has(c.id)));
  if (!list.length) return unknown;
  const withWatch = [];
  for (const c of list) {
    const info = campaignInfo(c.id, ctx);
    if (!info) return unknown;
    if (!(info.watch > 0)) continue; // subscription only: nothing to watch for
    if (info.channels === "unknown") return unknown;
    withWatch.push({ ...c, info });
  }
  let counted;
  if (g.pinnedChannel) counted = withWatch.filter((c) => (c.info.channels || []).includes(lcChannel(g.channel)));
  else {
    const general = withWatch.filter((c) => !c.info.channels);
    counted = general.length ? general : withWatch.filter((c) => !onPinnedEntry(c.info.channels, ctx));
  }
  if (!counted.length || !ctx.earned) return unknown;
  if (!counted.every((c) => watchRewardsClaimed(c.id, c.info, ctx.earned))) return { state: "open" };
  const subsOnly = counted.some((c) => c.info.subs > 0 && !((ctx.earned.byCampaign[c.id] || {}).n >= c.info.benefits));
  return { state: "finished", counted, subsOnly, restrictedOnly: !g.pinnedChannel && counted.every((c) => !!c.info.channels) };
}

// the progress record of an entry judged finished
function finishedRecord(g, judged, now) {
  const c = judged.counted;
  const tiers = c.reduce((n, x) => n + x.info.watch, 0);
  const ids = c.map((x) => x.id);
  const totals = Object.fromEntries(c.map((x) => [x.id, x.info.watch]));
  const tierNames = c.flatMap((x) => x.info.watchNames || []);
  const ends = c.map((x) => x.endAt).filter((t) => typeof t === "number");
  const starts = c.map((x) => x.startAt).filter((t) => typeof t === "number");
  return {
    label: g.input, claimed: tiers, total: tiers, allComplete: !judged.subsOnly, expired: false, accountNotConnected: false,
    ...(judged.subsOnly ? { watchState: "subs-only", watchedTiers: tiers, watchTiers: tiers } : {}),
    campaignIds: ids, campaignNames: c.map((x) => x.name).filter(Boolean), campaignTotals: totals, tierNames,
    unnamedTiers: Math.max(0, tiers - tierNames.length),
    campaignStartAt: starts.length ? Math.max(...starts) : null, expiresAt: ends.length ? Math.min(...ends) : null,
    ...(g.pinnedChannel ? {} : { generalIds: judged.restrictedOnly ? [] : ids, restrictedOnly: judged.restrictedOnly }),
    fromCatalog: true, gqlConfirmed: !judged.subsOnly, missingScans: 0, updatedAt: now,
  };
}

// Campaigns of the list that are NEW for a finished entry: { reopen: [ids], ignore: [ids], unknown: [ids] }
function newCampaigns(g, p, ctx) {
  const out = { reopen: [], ignore: [], unknown: [] };
  if (!storeFresh(ctx.store, ctx.now) || !p || typeof p.campaignStartAt !== "number" || !ctx.earned) return out;
  const skip = new Set([...(p.campaignIds || []), ...(ctx.retired || []), ...(ctx.ignored || []), ...(ctx.reopened || [])]);
  let list = entryCampaigns(g, ctx);
  if (g.pinnedChannel) {
    const channel = lcChannel(g.channel);
    list = Object.entries(ctx.store.byId).filter(([id, c]) => campaignLive(c, ctx.now) && ((campaignInfo(id, ctx) || {}).channels || []).includes(channel)).map(([id, c]) => ({ id, ...c }));
  }
  for (const c of list) {
    if (skip.has(c.id) || !(c.startAt > p.campaignStartAt)) continue;
    const info = campaignInfo(c.id, ctx);
    if (!info || (info.watch > 0 && info.channels === "unknown")) { out.unknown.push(c.id); continue; }
    if (!(info.watch > 0)) out.ignore.push(c.id);
    else if (watchRewardsClaimed(c.id, info, ctx.earned)) continue;
    else if (g.pinnedChannel) out.reopen.push(c.id);
    else if (!info.channels) out.reopen.push(c.id);
    else if (p.restrictedOnly && !onPinnedEntry(info.channels, ctx)) out.reopen.push(c.id);
    else out.ignore.push(c.id);
  }
  return out;
}

// states in which nothing more can be done by the extension: finished for the scheduler and auto-off
const watchStateFinished = (p) => !!p && !p.allComplete && !p.expired && (p.watchState === "need-link" || p.watchState === "subs-only");
const waitingToClaim = (p) => !!p && !p.allComplete && !p.expired && p.watchState === "claim-wait";

// ---- no reading (0.6.32) -----------------------------------------------------------------------------------------
// noReading[slug] = { readingAt (updatedAt of the last reading seen), watchedMs, lastCountAt, phase: null | "paused",
// retryAt, attempt, budgetMs, attemptStartedAt }: the safety net for an entry that never gets a progress reading
const noReadingPaused = (rec, now = Date.now()) => !!(rec && rec.phase === "paused" && (rec.retryAt || 0) > now);

// A pinned channel whose matched campaigns are for a game other than the one the
// channel is streaming right now (seen live, 0.6.17: "@mrwobblestwitch" playing
// I'm Only Sleeping while matched to the Rust campaign "Rust Isles Facemask"):
// watching it earns nothing, so it is not "watching" - its tab stays only to see
// the channel come back, and does not hold a quota slot meanwhile. False when
// the entry is not pinned, has no matched campaign yet (it then watches whatever
// the channel plays), is finished, or either game is unknown.
function entryPlaysWrongGame(g, progress) {
  if (!g || !g.pinnedChannel || !progress || progress.allComplete || progress.expired) return false;
  const now = entryGameSlug(g);
  const slugs = progress.campaignGameSlugs || [];
  if (!now || slugs.length === 0 || slugs.includes(now)) return false;
  const names = progress.campaignGameNames || [];
  if (g.pinnedGameName && names.includes(normalizeGameName(g.pinnedGameName))) return false;
  return true;
}

// Is a campaign whose card left "In Progress" really done? It is when the Claimed
// section lists every reward of its tiers - one entry per tier, so a reward name
// that appears on two tiers needs two entries (the same one-for-one matching
// content.js applies to a visible card). `claimedMap`: name -> count from the
// Claimed section. Unknown names or an unreadable section never confirm.
function claimedConfirmsEntry(progress, claimedMap) {
  if (!claimedMap || !progress || !Array.isArray(progress.tierNames) || progress.tierNames.length === 0 || progress.unnamedTiers > 0) {
    return { confirmed: false, missing: [] };
  }
  const need = new Map();
  for (const name of progress.tierNames) need.set(name, (need.get(name) || 0) + 1);
  const missing = [];
  for (const [name, count] of need) if ((claimedMap.get(name) || 0) < count) missing.push(name);
  return { confirmed: missing.length === 0, missing };
}

// ---- a new round of a finished entry (0.6.31) ----------------------------------------------------------------
// campaignProgress is keyed by the entry, not by the campaign: "done" used to be forever, even after the user moved the
// start date for a NEXT campaign of the same game (weekly drops) or a new campaign opened later. Setting a start date on a
// finished entry now starts a round: the ids of the finished campaigns are RETIRED for that entry (retiredCampaignIds[slug])
// and ignored everywhere before judging (cards, the Inventory GQL's expected ids, the replay of the last scan); only a
// campaign outside that set can make the entry done again. The state of the round is roundState[slug]:
//   { scheduledFor,   the start date a round will begin at (the entry was finished when it was set), or null
//     phase,          null | "searching" (watching for the new campaign to show up) | "no-new" (gave up for a while) | "found"
//     startedAt, watchedMs, lastCountAt, retryAt,   the time actually WATCHED while searching (never wall-clock)
//     retiredNames,   { reward name: how many CLAIMED copies belong to retired campaigns } - subtracted from the Claimed section
//     namesUnknown,   a retired campaign's claimed names could not be told: the Claimed section never confirms this entry
//     fp }            fingerprint of a finished record that had no campaign id (see roundCardIsRetired)
const ROUND_WATCH_BUDGET_MS = 3 * 60 * 60 * 1000; // watched this long with no new campaign -> pause
const ROUND_RETRY_MS = 6 * 60 * 60 * 1000;        // ...and look again every this long (counted from the start of the previous attempt)
const ROUND_RETRY_WATCH_MS = 60 * 60 * 1000;      // a retry only watches this long (the first search: ROUND_WATCH_BUDGET_MS)
const ROUND_COUNT_GAP_MAX_MS = 5 * 60 * 1000;     // a gap between two scheduler runs longer than this (PC asleep / off) is not watching
const RETIRED_IDS_MAX = 60;

const entryFinished = (p) => !!(p && (p.allComplete || p.expired || watchStateFinished(p)));
// what a new start date may retire: finished, or every watch tier earned - never an unearned one
const entryRoundable = (p) => entryFinished(p) || waitingToClaim(p);

// What a finished record retires. Campaign ids: every campaign of the record - those that were complete, and the ones
// that already ended (they cannot be earned any more, and would mark the entry expired again). A campaign that is only
// partly claimed and still running never gets here: the entry is not finished then. Names: the rewards of the record
// that are in the Claimed section (complete: all of its tiers; expired: at most as many as the section lists now).
// claimedMap: the Claimed section as Map(name -> count) or null.
function roundRetirement(p, claimedMap) {
  const ids = [...new Set(((p && p.campaignIds) || []).filter(Boolean))];
  const tierNames = Array.isArray(p && p.tierNames) ? p.tierNames : [];
  const names = {};
  let namesUnknown = !!(p && p.unnamedTiers > 0) || (tierNames.length === 0 && !!(p && p.total > 0));
  const need = new Map();
  for (const n of tierNames) need.set(n, (need.get(n) || 0) + 1);
  for (const [name, n] of need) {
    if (p.allComplete || p.watchState) names[name] = n; // earned: they show up in Claimed once claimed
    else if (claimedMap) { const have = Math.min(n, claimedMap.get(name) || 0); if (have > 0) names[name] = have; }
    else namesUnknown = true;
  }
  const fp = ids.length === 0 ? { names: [...tierNames].sort(), total: (p && p.total) || 0, expiresAt: typeof (p && p.expiresAt) === "number" ? p.expiresAt : null } : null;
  return { ids, names, namesUnknown, fp };
}

const cardAllTiersFull = (c) => !!c && Array.isArray(c.tiers) && c.tiers.length > 0 && c.tiers.every((t) => t && t.full === true);

function cardMatchesFingerprint(c, fp) {
  if (!c || !fp || c.total !== fp.total) return false;
  const names = (c.tiers || []).map((t) => t && t.name).filter(Boolean).sort();
  if (names.length !== fp.names.length || names.some((n, i) => n !== fp.names[i])) return false;
  return (typeof c.expiresAt === "number" ? c.expiresAt : null) === fp.expiresAt;
}

// Is this card one of a campaign the entry finished in an earlier round? By id when it has one; a finished record that
// had no id is recognised by its fingerprint (reward names, tier count, end date) - but only while the card is COMPLETE,
// so a new campaign with the same rewards that is not complete yet is never taken for the old one.
function roundCardIsRetired(card, retiredSet, rs) {
  if (card && card.campaignId && retiredSet && retiredSet.has(card.campaignId)) return true;
  return !!(rs && rs.fp && cardMatchesFingerprint(card, rs.fp) && cardAllTiersFull(card));
}

// The Claimed section without the copies that belong to retired campaigns (a same-named reward of an older campaign
// is not evidence for the new one). null = "cannot say" (section unreadable, or a retired campaign's names unknown).
function roundClaimedMap(claimedMap, rs) {
  if (!claimedMap) return null;
  if (!rs) return claimedMap;
  if (rs.namesUnknown) return null;
  const ret = rs.retiredNames || {};
  if (Object.keys(ret).length === 0) return claimedMap;
  const out = new Map(claimedMap);
  for (const [n, c] of Object.entries(ret)) out.set(n, Math.max(0, (out.get(n) || 0) - c));
  return out;
}

// A card's claimed count when the entry has retired campaigns: a tier counts only if its bar is full AND its reward name
// is in the Claimed section beyond the retired copies. (Same as content.js's count when no name collides.)
function roundRecountCard(card, claimedMap, rs) {
  if (!rs || !(rs.namesUnknown || Object.keys(rs.retiredNames || {}).length > 0)) return card;
  if (!card || !Array.isArray(card.tiers) || card.tiers.length === 0) return card;
  const left = new Map(roundClaimedMap(claimedMap, rs) || []);
  let claimed = 0;
  const tiers = card.tiers.map((t) => {
    const ok = !!(t && t.full && t.name && (left.get(t.name) || 0) > 0);
    if (ok) { left.set(t.name, left.get(t.name) - 1); claimed++; }
    return { ...t, claimed: ok };
  });
  return { ...card, claimed, tiers };
}

// do the names of this entry's current campaign collide with the retired ones (or are the retired ones unknown)?
const roundNamesCollide = (rs, tierNames) => !!rs && (!!rs.namesUnknown || (tierNames || []).some((n) => ((rs.retiredNames || {})[n] || 0) > 0));

// ---- earnedDropRewards (0.6.29) ------------------------------------------------------------
// The Inventory GQL's earnedDropRewards lists every reward the user has earned with its campaign id and a
// status (real capture 2026-12-19: 164 items of 62 campaigns, all CLAIMED, newest first). inject.js sends a
// summary: { ok, byCampaign: { <campaign id>: { n, names } }, ... }. Counting the CLAIMED items of a campaign
// is the main claimed count (names matched against the Claimed section are the fallback when the summary is
// missing or its ids do not match the cards').
//
// earnedCampaignCount(earned, id, ctx): the number of claimed items of one campaign, or null when it cannot be
// said. ctx: { verified } - true once a campaign id of the page (card / in-progress list) was seen among the
// summary's ids: only then does "this campaign is not in the list" mean "nothing claimed yet" (else unknown).
function earnedCampaignCount(earned, id, ctx = {}) {
  if (!earned || earned.ok !== true || !earned.byCampaign || !id) return null;
  const rec = earned.byCampaign[id];
  if (rec && typeof rec.n === "number") return rec.n;
  return ctx.verified ? 0 : null;
}

// The claimed count of one card from earnedDropRewards, or null when it must not be used (no summary, unknown
// id, or a campaign whose tiers give more or fewer rewards than it has tiers - the count would not be a count of
// tiers). `fresh`: the summary was read at (about) the same time as the card - then it is exact; an older one
// can only raise the count (claimed is forever).
function earnedClaimedForCard(card, meta, earned, ctx = {}) {
  if (!card || !card.campaignId || !(card.total > 0)) return null;
  // 0.6.31: only with a KNOWN reward count that equals the tier count. A reward no tier shows (a subscription-only one)
  // is in earnedDropRewards too: its claim would be read as a watch reward's. Unknown = the other layers decide.
  if (!(meta && meta.benefits > 0 && meta.benefits === card.total)) return null;
  const n = earnedCampaignCount(earned, card.campaignId, ctx);
  if (n == null) return null;
  // a tier whose bar is below 100% is not claimed, whatever the list says: the count never exceeds the full bars
  const full = Array.isArray(card.tiers) && card.tiers.length > 0 ? card.tiers.filter((t) => t && t.full === true).length : card.total;
  const capped = Math.min(card.total, full, n);
  return ctx.fresh ? capped : Math.max(card.claimed || 0, capped);
}

// Is a campaign whose card left "In Progress" done according to earnedDropRewards: every campaign the entry's
// last reading had (progress.campaignTotals) has at least as many claimed items as it has tiers. Can only CONFIRM.
function earnedConfirmsEntry(progress, earned, ctx = {}) {
  const totals = progress && progress.campaignTotals;
  const ids = totals ? Object.keys(totals) : [];
  if (ids.length === 0) return { confirmed: false, counts: {} };
  // 0.6.31: the reward count of every campaign must be known (remembered from the GQL record while it was there) and
  // equal its tier count; otherwise a reward without a tier (subscription-only) would be counted as a watch reward
  const known = (progress && progress.campaignBenefits) || {};
  if (ids.some((id) => known[id] !== totals[id])) return { confirmed: false, counts: {}, benefitsUnknown: true };
  const counts = {};
  for (const id of ids) counts[id] = earnedCampaignCount(earned, id, { verified: false }); // absent = unknown here, never "0 so not done"
  return { confirmed: ids.every((id) => counts[id] != null && counts[id] >= totals[id]), counts };
}

// ---- diagnostics (0.6.30) ----------------------------------------------------------------------------
// A safe summary of what the Inventory GQL last said, for a bug report's state dump and the popup's "Export
// diagnostics" file (the same object): the response's STRUCTURE (names / types / lengths, no values), per campaign a
// watch-list entry owns its id, status, start / end, tiers with the raw isClaimed and the reward ids, per campaign
// id the number of CLAIMED items of earnedDropRewards with the newest / oldest time, and what real use answered:
// did isClaimed ever turn true after a claim, did earnedDropRewards' campaign ids match the cards'.
// Never: a token, the user id, a name list, the raw earned list.
// d: { version, build, now, inventoryDiag, byId, watchList, gameSlugMap, earned, facts }
function buildDiagnostics(d) {
  const iso = (t) => (typeof t === "number" ? new Date(t).toISOString() : null);
  const byId = (d.byId && typeof d.byId === "object") ? d.byId : {};
  const diagById = (d.inventoryDiag && d.inventoryDiag.campaigns) || {};
  const ctx = { metaById: byId, gameSlugMap: d.gameSlugMap || {}, activeSlugs: new Set(), watchList: d.watchList || [], progress: d.progress || {} };
  const seen = new Set();
  const campaigns = [];
  for (const g of d.watchList || []) {
    for (const c of Object.values(byId)) {
      if (!c || seen.has(c.id) || !entryOwnsCard(g, { campaignId: c.id, slug: null }, ctx)) continue;
      seen.add(c.id);
      const tiers = diagById[c.id] || [];
      campaigns.push({
        entry: g.slug, id: c.id, status: c.status, startAt: iso(c.startAt), endAt: iso(c.endAt),
        tiers: tiers.length ? tiers.map((t) => ({ isClaimed: t.claimed, benefits: t.benefits, requiredMinutes: t.min, requiredSubs: t.subs, currentMinutes: t.cur })) : (c.claimFlags ? String(c.claimFlags).split("").map((f) => ({ isClaimed: f === "T" ? true : f === "F" ? false : null, benefits: [] })) : []),
        benefitCount: typeof c.benefits === "number" ? c.benefits : null,
        accountConnected: typeof c.linked === "boolean" ? c.linked : "unknown",
        restrictedChannels: Array.isArray(c.channels) ? c.channels.length : 0,
      });
    }
  }
  const er = d.earned && d.earned.byCampaign ? d.earned : null;
  const earned = er ? {
    readAt: iso(er.at), claimedItems: er.total, campaigns: er.campaigns, listLength: er.edges,
    newestEarnedAt: iso(er.newestAt), oldestEarnedAt: iso(er.oldestAt), newestFirst: er.newestFirst, pageInfo: er.pageInfo,
    claimedPerCampaign: Object.fromEntries(Object.entries(er.byCampaign).map(([id, r]) => [id, r.n])),
  } : null;
  const f = d.facts || {};
  return {
    diagnostics: "twitch-drop-claimer", version: d.version || null, build: d.build || null, generatedAt: iso(d.now),
    inventory: d.inventoryDiag ? { snapshotAt: iso(d.inventoryDiag.at), structure: d.inventoryDiag.structure || null } : null,
    campaignsOwnedByWatchList: campaigns,
    earnedDropRewards: earned,
    // what real responses carried, structure only (0.6.31): ViewerDropsDashboard (does it have each campaign's id / startAt /
    // status?) and the fields of drops, in particular those that ask for subscriptions - to decide what can be built on them
    dashboardResponse: f.dashboard || null,
    dropFields: f.dropFields || null,
    campaignDetails: f.campaignDetails || null, // which `allow` / drop shape DropCampaignDetails really has (0.6.32)
    allowIsEnabledFalseSeen: iso(f.allowIsEnabledFalseAt),
    // the last campaign check the extension ran (0.6.32): counts and structure only
    lastCampaignCheck: d.lastVisit ? { ...d.lastVisit, startedAt: iso(d.lastVisit.startedAt), endedAt: iso(d.lastVisit.endedAt) } : null,
    answers: {
      isClaimedEverTrue: !!f.isClaimedTrueAt,
      isClaimedFirstTrueAt: iso(f.isClaimedTrueAt),
      isClaimedTrueAfterAClaim: !!f.trueAfterClaim,
      claimsObserved: f.claimsObserved || 0,
      inventoryReadsAfterAClaim: f.readsAfterClaim || 0,
      inventoryReadsAfterAClaimWithoutATrue: f.readsAfterClaimNoTrue || 0,
      earnedCampaignIdsMatchCards: f.idCheck || "not yet seen",
      earnedCampaignIdCheckAt: iso(f.idCheckAt),
    },
  };
}

// The game slugs the entries of the watch list are about (a pinned channel: the game it was last seen playing)
function watchedGameSlugs(watchList) {
  const out = new Set();
  for (const g of watchList || []) {
    const s = entryGameSlug(g);
    if (s) out.add(s);
    if (g && g.gameSlug) out.add(g.gameSlug);
  }
  return out;
}

// The name of the campaign's OWNER / brand, not of a game ("Twitch", "Twitch Gaming"): never a game to match on.
const OWNER_LIKE_GAME = /^twitch(\s+(gaming|drops|rivals|studios))?$/i;
const isOwnerLikeGameName = (name) => OWNER_LIKE_GAME.test(String(name || "").trim());

// Which entry of the watch list a claim notice (`claimNotLinked` / `claimLinkReminders` / `claimNotLinkedMemo`
// record: { key, game, slugs, reward, endAt? }) is about:
//   "on"      - positively matched: one of its game slugs is a game the list is about, or its campaign (the key's
//               prefix) is one an entry owns (campaignProgress[...].campaignIds);
//   "off"     - the game is known and is NOT on the list;
//   "unknown" - the game cannot be determined (no slug, or only the campaign owner's name).
// The popup shows a notice only for "on"; the not-linked memo (clicks) is only ever made for "off".
function claimGameMatch(rec, watchList, progress) {
  const list = watchList || [];
  const cid = String((rec && rec.key) || "").split(":")[0];
  if (cid && progress) {
    for (const g of list) {
      const p = progress[g.slug];
      if (p && Array.isArray(p.campaignIds) && p.campaignIds.includes(cid)) return "on";
    }
  }
  const named = rec && rec.game && !isOwnerLikeGameName(rec.game) ? [toSlug(rec.game)] : [];
  const slugs = [...(Array.isArray(rec && rec.slugs) ? rec.slugs : []), ...named].filter((x) => x && !isOwnerLikeGameName(x.replace(/-/g, " ")));
  if (slugs.length === 0) return "unknown";
  const watched = watchedGameSlugs(list);
  return slugs.some((x) => watched.has(x)) ? "on" : "off";
}

// has the campaign a claim notice is about ended (the record carries its endAt, ms)?
const claimNoticeEnded = (rec, now = Date.now()) => !!rec && typeof rec.endAt === "number" && rec.endAt < now;

// The reward's own name out of a claim key: "<campaign id>:<name>",
// "<id>:<name>#<n>", "<id>:#<n>" (no name), "claim:<label>#<n>". null when there
// is none. The key is internal (it carries the campaign id): never shown to the user.
function rewardNameOfKey(key) {
  const k = String(key || "");
  const i = k.indexOf(":");
  if (i < 0) return /^[0-9a-f-]{20,}$/i.test(k) ? null : k.replace(/#\d+$/, "").trim() || null; // a bare id is not a name
  return k.slice(i + 1).replace(/#\d+$/, "").trim() || null;
}

// "<game> - <reward>" for the popup and the log; the reward alone when the game is
// unknown; "" when neither is - never the key.
function claimEntryLabel(entry) {
  const reward = (entry && entry.reward) || rewardNameOfKey(entry && entry.key);
  const game = entry && entry.game;
  if (game && reward) return `${game} - ${reward}`;
  return reward || game || "";
}

// Does the Inventory GQL say every tier of every one of these campaigns is claimed
// (timeBasedDrops[].self.isClaimed, summarised by inject.js as `allClaimed`)? Claimed is
// forever: this can only confirm "done" and never takes it back. false when a campaign is
// not in the record or any tier is unclaimed / unknown.
function gqlCampaignsAllClaimed(ids, metaById) {
  if (!Array.isArray(ids) || ids.length === 0) return false;
  return ids.every((id) => !!(metaById && metaById[id] && metaById[id].allClaimed === true));
}

// A pinned channel that is NOT matched to any campaign and is playing a game that has no open
// drops campaign at all earns nothing: like a channel on the wrong game it holds no quota slot
// (its tab stays). True only when the data POSITIVELY shows it - otherwise false (fail open):
//   - the entry is pinned and its progress holds no matched campaign;
//   - the game it plays is known (entryGameSlug);
//   - the Inventory GQL has been read, and no ACTIVE campaign in it lists this channel in
//     allow.channels (matched) or is for this game;
//   - the /drops/campaigns snapshot is fresh and non-empty and has no ACTIVE entry for the game.
// `data`: { inventoryCampaigns, openCampaigns, now, maxAgeMs }
function entryPlaysNoDropsGame(g, progress, data) {
  if (!g || !g.pinnedChannel) return false;
  if (progress && (progress.allComplete || progress.expired || (progress.campaignIds || []).length > 0)) return false;
  const gameSlug = entryGameSlug(g);
  if (!gameSlug) return false; // game not resolved yet
  const inv = data && data.inventoryCampaigns;
  const oc = data && data.openCampaigns;
  if (!inv || !inv.byId || !inv.at) return false;
  if (!oc || !oc.bySlug || !oc.fetchedAt || Object.keys(oc.bySlug).length === 0) return false;
  if ((data.now || Date.now()) - oc.fetchedAt > (data.maxAgeMs || 6 * 60 * 60 * 1000)) return false; // stale
  const name = normalizeGameName(g.pinnedGameName || "");
  const sameGame = (slug, displayName) =>
    slug === gameSlug || (!!name && normalizeGameName(displayName) === name) || (!!displayName && toSlug(displayName) === gameSlug);
  const channel = lcChannel(g.channel);
  for (const c of Object.values(inv.byId)) {
    if (!c || c.status !== "ACTIVE") continue;
    if (Array.isArray(c.channels) && c.channels.includes(channel)) return false; // the channel is in a campaign's allow list
    if (sameGame(null, c.gameName)) return false;
  }
  for (const e of Object.values(oc.bySlug)) {
    if (e && e.active && sameGame(e.slug, e.displayName)) return false;
  }
  return true;
}
