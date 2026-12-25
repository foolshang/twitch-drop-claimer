/**
 * inject.js - runs in the PAGE's own JS context (not the content-script
 * isolated world). Declared as a `"world": "MAIN"` content script in
 * manifest.json (matches *://www.twitch.tv/*, run_at document_start) - the
 * browser puts it directly into the page's JS realm itself, so it is never
 * subject to the page's own CSP. It still has no access to `browser.*`
 * extension APIs from MAIN world - nothing running in a page's own realm
 * does - so it talks back to the extension via window.postMessage, picked
 * up by gql-bridge.js (isolated world, same page) and relayed with
 * browser.runtime.sendMessage from there.
 *
 * Purpose: passively observe Twitch's own GraphQL traffic to
 * https://gql.twitch.tv/gql. Never issues a request of its own - read-only.
 *
 * Twitch batches GraphQL calls as a single POST whose body is an array of
 * {operationName, ...} entries, and the JSON response array comes back in
 * the same order as the request array (standard Apollo batch-link
 * behavior) - so requests and responses are paired up by index, and only
 * `operationName` (far more stable across Twitch deploys than the
 * accompanying persisted-query sha256 hash) is used to decide what to read.
 *
 * EXTRACTORS has two entries (DropChannelCampaignsProgress and Inventory,
 * see below), neither for drop-progress itself. It originally had a
 * DropsHighlightService_AvailableDrops extractor meant to catch "fake
 * category" streams (a channel listed under a game's drops directory that
 * isn't actually broadcasting with that game's drop campaign attached) from
 * the channel page's own per-channel GQL response. Verified with real
 * instrumentation against a real pinned/hidden auto-watch tab (195+ GQL
 * operations captured over one session) that this specific operation never
 * fires in a background (active:false) tab; Twitch only seems to issue it
 * from a mounted, visible player UI component. background.js's
 * verifyDropStatus() no longer depends on anything from this file for its
 * rotate-or-keep decision; it reads campaign progress scraped from the
 * /drops/inventory page's DOM instead (see content.js), specifically so a
 * DOM/GQL selector drifting can never again cause a live, crediting channel
 * to get wrongly rotated away (see HISTORY.md for a case where a second,
 * GQL-based signal - unrelated to this extractor - did exactly that).
 *
 * Both DropChannelCampaignsProgress and Inventory exist purely to teach
 * background.js the game.id -> game.name mapping (`gameIdMap` in
 * storage.local, see handleGqlDropSignal's "gameIds" branch) - neither
 * one's own per-campaign progress numbers are used for anything; the
 * /drops/inventory DOM scrape (content.js) stays the sole source of record
 * for actual progress, same "never let a drifting GQL/DOM selector alone
 * reject a live, crediting channel" reasoning as above. This mapping is
 * needed because real capture found the /drops/inventory page's own
 * campaign cards stopped showing the game name anywhere in their DOM at
 * all ("Marvel Rivals"/"Path of Exile 2" text only exists in the unrelated
 * followed/live-channels sidebar) - but each card's boxart <img> src does
 * encode a numeric id (".../{id}_IGDB-285x380.jpg") confirmed to equal
 * this game's own `game.id` exactly, so content.js can look a card's
 * boxart id up in gameIdMap instead of reading a name off the card.
 *
 * DropChannelCampaignsProgress fires from a real watch tab, but was
 * confirmed (via an ~85s real capture across all three tracked auto-watch
 * tabs, all headless/active:false) to never fire at all from a headless
 * tab - the one earlier sighting was from an untracked, presumably
 * visible tab. Inventory (fires once per /drops/inventory page load - an
 * earlier version of this file had this extractor and removed it for
 * being "useless for live progress" at that once-per-load cadence, which
 * is true but irrelevant here) was confirmed live to carry game.id
 * alongside game.name for every campaign shown there, including both
 * currently-tracked games - so it's the reliable source; the
 * DropChannelCampaignsProgress extractor is kept as a free bonus in case
 * it ever does fire, not as anything depended on.
 * DropsInventoryRewardGroupStatus, also real and fires there repeatedly,
 * has no game field at all (just per-reward-group claim status) - not
 * useful for the id->name mapping, so no extractor for it.
 *
 * Besides those, INTEGRITY_EXTRACTORS (below) watch five Drops operations for
 * Twitch refusing them: seen live (2026-09-30) a session/device Twitch had
 * flagged got `errors: [{message: "failed integrity check"}]` + null data for
 * ViewerDropsDashboard, DropsInventoryRewardGroupStatus and
 * DropsPage_ClaimDropRewards (the campaign list, the drops inside a campaign,
 * the claim itself) while every ordinary operation - Inventory included -
 * kept working. Clearing twitch.tv cookies and logging in again fixed it.
 */
(() => {
  const GQL_URL = "https://gql.twitch.tv/gql";
  const MSG_TYPE = "__DROP_CLAIMER_GQL__";

  function post(payload) {
    try {
      window.postMessage({ type: MSG_TYPE, payload }, window.location.origin);
    } catch { /* never let a messaging failure surface to the page */ }
  }

  // ---- extractors: operationName -> (responseBody) => signal | null --------
  const EXTRACTORS = {
    // Not drop-progress data itself - this only teaches background.js the
    // game.id -> game.name mapping for whatever campaigns it mentions
    // (fires on channel tabs, confirmed for a non-tracked game so far - see
    // HISTORY.md). Needed because the /drops/inventory page's own campaign
    // cards (content.js's parseInventoryCampaigns) stopped showing the game
    // name anywhere in their DOM - real capture confirmed "Marvel Rivals"/
    // "Path of Exile 2" text only exists in the unrelated sidebar - but each
    // card's boxart <img> src encodes a numeric ID
    // (".../{id}_IGDB-285x380.jpg") that was confirmed (for a Division 2
    // campaign, id 504463) to match this query's own game.id exactly. So:
    // learn id->name here from wherever it's seen, then content.js matches
    // a card's boxart id against that map instead of reading a name from
    // the card at all.
    DropChannelCampaignsProgress(body) {
      const campaigns = body?.data?.channelDropCampaignsProgress;
      if (!Array.isArray(campaigns)) return null;
      const games = campaigns
        .map((c) => c && c.game)
        .filter((g) => g && g.id && g.name)
        .map((g) => ({ id: String(g.id), name: g.name }));
      if (games.length === 0) return null;
      return { kind: "gameIds", games };
    },
    // Confirmed live (2026-08-28): fires once per /drops/inventory page
    // load/reload, and its dropCampaignsInProgress[].game carries both id
    // and name for every campaign actually shown there - including both
    // currently-tracked games (marvel-rivals, tom-clancys-the-division-2),
    // unlike DropChannelCampaignsProgress above which was never observed to
    // fire at all from a headless (active:false) auto-watch tab. Same
    // "gameIds" signal shape as that extractor - either firing teaches
    // background.js the same gameIdMap.
    Inventory(body) {
      const campaigns = body?.data?.currentUser?.inventory?.dropCampaignsInProgress;
      if (!Array.isArray(campaigns)) return null;
      const games = campaigns
        .filter((c) => c && c.game && c.game.id && c.game.name)
        // Twitch's own campaign.status ("ACTIVE"/"EXPIRED") rides along here
        // for free - real capture found the same game.id can appear more
        // than once (an old campaign past its end date alongside a current
        // one), so this is a strictly more reliable "is there still a live
        // campaign for this game" signal than content.js scraping "no
        // longer available" text off a DOM card, which has no way to know
        // *which* of several same-game cards it's looking at.
        .map((c) => ({ id: String(c.game.id), name: c.game.name, active: c.status === "ACTIVE" }));
      if (games.length === 0) return null;
      return { kind: "gameIds", games };
    },
    // Fires once per /drops/campaigns page load (confirmed live 2026-09-01 -
    // does NOT fire on /drops/inventory). This is the ONLY complete list of
    // every drop campaign Twitch currently knows about, active or expired -
    // background.js uses it to (a) tell whether a game a user typed into the
    // watch list actually has an open campaign right now, and (b) resolve
    // that typed name to Twitch's own game.displayName. Each entry carries
    // game.id/displayName (NO slug in this query - derived via toSlug),
    // status ("ACTIVE"/"EXPIRED"), endAt, and self.isAccountConnected.
    // Emitted as a full snapshot (`snapshot: true`) so background.js replaces
    // its stored list wholesale rather than merging - a campaign that has
    // ended must be able to disappear.
    // Fires on essentially every twitch.tv page (the left sidebar). Its
    // stream/game nodes carry game.id + game.slug + game.displayName
    // together - the one place we reliably see the real directory-category
    // slug next to the id. background.js keeps an id -> slug map from this so
    // the open-campaign resolver (ViewerDropsDashboard has no slug, only
    // displayName) doesn't have to guess a slug via toSlug() and get it
    // wrong for a renamed game (e.g. "Rainbow Six Siege" whose slug is still
    // "tom-clancys-rainbow-six-siege").
    SideNav(body) {
      const out = [];
      const seen = new Set();
      const walk = (v, depth) => {
        if (!v || typeof v !== "object" || depth > 14) return;
        if (Array.isArray(v)) { for (const x of v) walk(x, depth + 1); return; }
        if (v.__typename === "Game" && v.id && v.slug && !seen.has(String(v.id))) {
          seen.add(String(v.id));
          out.push({ id: String(v.id), slug: String(v.slug), name: v.displayName || v.name || null });
        }
        for (const k in v) walk(v[k], depth + 1);
      };
      walk(body?.data, 0);
      return out.length ? { kind: "gameSlugs", games: out } : null;
    },
    ViewerDropsDashboard(body) {
      const campaigns = body?.data?.currentUser?.dropCampaigns;
      if (!Array.isArray(campaigns)) return null;
      const now = Date.now();
      const games = [];
      for (const c of campaigns) {
        if (!c || !c.game || !c.game.id || !c.game.displayName) continue;
        const endAt = c.endAt ? Date.parse(c.endAt) : NaN;
        const endAtMs = Number.isNaN(endAt) ? null : endAt;
        games.push({
          id: String(c.game.id),
          name: c.game.displayName,
          active: c.status === "ACTIVE" && (endAtMs == null || endAtMs > now),
          endAt: endAtMs,
          accountConnected: !!(c.self && c.self.isAccountConnected),
        });
      }
      if (games.length === 0) return null;
      return { kind: "openCampaigns", snapshot: true, games };
    },
  };

  // ---- integrity / account-link detection ----------------------------------
  // Passive as everything here: read the response of Drops operations and say
  // what Twitch answered. Signals (see background.js handleGqlDropSignal):
  //   integrityFailed  the operation was refused with "failed integrity ..."
  //   dropsOpOk        the operation worked - only sent for operations that
  //                    fail in a flagged session, so it proves the flag is gone
  //                    (Inventory answers fine even when flagged: no proof)
  //   claimNotLinked   a claim was refused because the game account is not
  //                    connected (NOT an integrity problem); `seq` numbers this
  //                    tab's claim requests so content.js can tell which
  //                    reward it belongs to
  const errorMessages = (body) => (Array.isArray(body && body.errors) ? body.errors : [])
    .map((e) => String((e && e.message) || ""));
  const isIntegrityError = (body) => errorMessages(body).some((m) => /failed integrity/i.test(m));
  const hasData = (body) => !!(body && body.data && typeof body.data === "object" &&
    Object.values(body.data).some((v) => v != null));
  const integrityOrOk = (proof) => (body) => {
    if (isIntegrityError(body)) return { kind: "integrityFailed" };
    if (proof && !(body && body.errors && body.errors.length) && hasData(body)) return { kind: "dropsOpOk" };
    return null;
  };

  // The exact shape of Twitch's "connect your account" refusal was never
  // captured, so this is deliberately loose: an error whose message or
  // extension code is about an unconnected/unlinked account, or the claim
  // payload itself saying the user account is not connected.
  const NOT_LINKED_MESSAGE = /(not|isn't|aren't)\s+(yet\s+)?(connected|linked)|connect your (twitch|game|account)|link (your|the) (game )?account|account\s+(is\s+)?not\s+(connected|linked)/i;
  const NOT_LINKED_CODE = /(NOT|UN)[_ ]?(CONNECTED|LINKED)|ACCOUNT[_ ]?(NOT[_ ]?)?(CONNECT|LINK)|NEEDS?[_ ]?(ACCOUNT[_ ]?)?(CONNECT|LINK)/i;
  function claimNotLinked(body) {
    if (isIntegrityError(body)) return false;
    const errs = Array.isArray(body && body.errors) ? body.errors : [];
    if (errs.some((e) => NOT_LINKED_MESSAGE.test(String((e && e.message) || "")) ||
        NOT_LINKED_CODE.test(String((e && e.extensions && e.extensions.code) || "")))) return true;
    const claim = body && body.data && body.data.claimDropRewards;
    return !!(claim && claim.isUserAccountConnected === false);
  }

  // The claim response's own status, when it has one (shape not captured yet - see
  // HISTORY 0.6.20): forwarded with the signal so a bug report shows it, and read
  // as "claimed" only when it says so in as many words (e.g. ..._ALREADY_CLAIMED).
  function claimStatus(body) {
    const claim = body && body.data && body.data.claimDropRewards;
    return claim && typeof claim.status === "string" ? claim.status : null;
  }
  const statusSaysClaimed = (st) => !!st && /CLAIMED/i.test(st) && !/NOT[_ ]?CLAIMED|UNCLAIMED/i.test(st);

  const INTEGRITY_EXTRACTORS = {
    ViewerDropsDashboard: integrityOrOk(true),
    DropsInventoryRewardGroupStatus: integrityOrOk(true),
    DropCampaignDetails: integrityOrOk(false), // the campaign check's row (0.6.32)
    Inventory: integrityOrOk(false),
    DropsPage_ClaimDropRewards(body) {
      if (claimNotLinked(body)) {
        const status = claimStatus(body);
        return { kind: "claimNotLinked", status, claimed: statusSaysClaimed(status) };
      }
      return integrityOrOk(true)(body);
    },
  };

  // The Inventory operation also lists every campaign the user has in progress
  // with what it takes to earn it (captured 2026-10-01: id, name, status,
  // game{id,name}, and allow.channels[{id,name,url}] - null when anyone's
  // channel counts). background.js uses it to tell a game's general campaign
  // from the ones restricted to named channels, whose inventory cards look the
  // same (see entryOwnsCard in shared.js). Always a full snapshot: a campaign
  // that is no longer in progress must disappear.
  // The SHAPE of the real Inventory response (field names and counts only, never values): which fields the
  // claimed list (gameEventDrops) and the campaigns carry - a diagnostic for the bug report
  const keysOf = (o) => (o && typeof o === "object" ? Object.keys(o).sort() : null);
  function inventoryShape(inv, list) {
    try {
      const claimed = Array.isArray(inv && inv.gameEventDrops) ? inv.gameEventDrops : null;
      const first = claimed && claimed[0];
      const camp = list[0];
      const drop = camp && Array.isArray(camp.timeBasedDrops) ? camp.timeBasedDrops[0] : null;
      return {
        inventory: keysOf(inv),
        claimedList: claimed ? { count: claimed.length, keys: keysOf(first), game: first && first.game ? keysOf(first.game) : null, lastAwardedAt: first ? typeof first.lastAwardedAt : null, totalCount: first ? typeof first.totalCount : null } : null,
        campaign: keysOf(camp),
        startAt: camp ? typeof camp.startAt : null,
        drop: keysOf(drop),
        benefit: drop && Array.isArray(drop.benefitEdges) && drop.benefitEdges[0] ? keysOf(drop.benefitEdges[0].benefit) : null,
      };
    } catch { return null; }
  }

  // Why an Inventory response cannot be read as a snapshot (0.6.29): anything but a normal answer must NEVER
  // be taken for "no campaign in progress" - every campaign would look as if it had vanished. null when it is
  // normal: no errors[] at all and data.currentUser.inventory is an object.
  function inventoryUnreadableWhy(body) {
    if (Array.isArray(body && body.errors) && body.errors.length) return isIntegrityError(body) ? "integrity-error" : "errors";
    const user = body && body.data && body.data.currentUser;
    if (!user || typeof user !== "object") return "no-currentUser";
    const inv = user.inventory;
    if (!inv || typeof inv !== "object") return "no-inventory";
    return null;
  }

  // What the user has earned, per campaign (earnedDropRewards, real capture 2026-12-19: edges[].node =
  // { id, item{id,name}, campaign{id}, status, earnedAt }, newest first, no pageInfo): only a SUMMARY leaves
  // the page - campaign id -> number of CLAIMED items + their names. null when the list is not there.
  const EARNED_NAMES_MAX = 40;
  function earnedSummary(inv) {
    const conn = inv && inv.earnedDropRewards;
    const edges = conn && Array.isArray(conn.edges) ? conn.edges : null;
    if (!edges) return null;
    const byCampaign = {};
    let total = 0;
    let newest = null;
    let oldest = null;
    let first = null;
    let last = null;
    for (const e of edges) {
      const n = e && e.node;
      if (!n || n.status !== "CLAIMED" || !n.campaign || !n.campaign.id) continue;
      const id = String(n.campaign.id);
      const rec = byCampaign[id] || (byCampaign[id] = { n: 0, names: [] });
      rec.n++;
      total++;
      const name = n.item && n.item.name;
      if (name && rec.names.length < EARNED_NAMES_MAX) rec.names.push(String(name));
      const t = n.earnedAt ? Date.parse(n.earnedAt) : NaN;
      if (!Number.isNaN(t)) {
        if (newest == null || t > newest) newest = t;
        if (oldest == null || t < oldest) oldest = t;
        if (first == null) first = t;
        last = t;
      }
    }
    return {
      ok: true,
      total,
      edges: edges.length,
      campaigns: Object.keys(byCampaign).length,
      newestAt: newest,
      oldestAt: oldest,
      newestFirst: first != null && last != null ? first >= last : null,
      pageInfo: !!(conn && conn.pageInfo), // a paged list would have one: this one never did
      byCampaign,
    };
  }

  // The STRUCTURE of the response and nothing else (0.6.30): key names, value types, array lengths - never a
  // value, so no token, user id, name or list content can be in it. Capped in depth and width.
  function structureOf(v, depth = 0) {
    if (v === null) return "null";
    if (Array.isArray(v)) return depth >= 8 ? { "[]": v.length } : { "[]": v.length, item: v.length ? structureOf(v[0], depth + 1) : null };
    if (typeof v === "object") {
      if (depth >= 8) return "{...}";
      const out = {};
      for (const k of Object.keys(v).slice(0, 60)) out[k] = structureOf(v[k], depth + 1);
      return out;
    }
    return typeof v;
  }
  const numberOrNull = (v) => (typeof v === "number" && Number.isFinite(v) ? v : null);
  const httpsOrNull = (v) => (typeof v === "string" && /^https:\/\//i.test(v) ? v : null);

  // what the diagnostics keep of every campaign: its tiers' raw isClaimed (true / false / null = not a boolean) and
  // the benefit (reward) ids of each tier. Public campaign / reward ids only.
  function campaignDiag(list) {
    const out = {};
    for (const c of list) {
      if (!c || !c.id) continue;
      out[String(c.id)] = (Array.isArray(c.timeBasedDrops) ? c.timeBasedDrops : []).map((d) => ({
        claimed: d && d.self && typeof d.self.isClaimed === "boolean" ? d.self.isClaimed : null,
        min: numberOrNull(d && d.requiredMinutesWatched),
        subs: numberOrNull(d && d.requiredSubs),
        cur: numberOrNull(d && d.self && d.self.currentMinutesWatched),
        benefits: (d && Array.isArray(d.benefitEdges) ? d.benefitEdges : []).map((e) => e && e.benefit && e.benefit.id ? String(e.benefit.id) : null).filter(Boolean),
      }));
    }
    return out;
  }

  // ---- what real responses carry, STRUCTURE only (0.6.31; read by Export diagnostics, nothing acts on it) ------------------
  // ViewerDropsDashboard (the /drops/campaigns list): does each campaign carry an id, startAt and status? Counts and key
  // names only - no name, no value but the status words.
  function dashboardShape(body) {
    const list = body && body.data && body.data.currentUser && body.data.currentUser.dropCampaigns;
    if (!Array.isArray(list)) return null;
    const keys = new Set();
    const selfKeys = new Set();
    const has = { id: 0, name: 0, startAt: 0, endAt: 0, status: 0 };
    const statuses = {};
    const perGame = {};
    let startAtParsable = 0;
    for (const c of list) {
      if (!c || typeof c !== "object") continue;
      for (const k of Object.keys(c)) keys.add(k);
      if (c.self && typeof c.self === "object") for (const k of Object.keys(c.self)) selfKeys.add(k);
      for (const k of Object.keys(has)) if (typeof c[k] === "string" && c[k]) has[k]++;
      if (c.startAt && !Number.isNaN(Date.parse(c.startAt))) startAtParsable++;
      if (typeof c.status === "string") statuses[c.status.slice(0, 20)] = (statuses[c.status.slice(0, 20)] || 0) + 1;
      const gid = c.game && c.game.id;
      if (gid) perGame[gid] = (perGame[gid] || 0) + 1;
    }
    return {
      campaigns: list.length, keys: [...keys].sort(), selfKeys: [...selfKeys].sort(), has, startAtParsable, statuses,
      gamesWithSeveralCampaigns: Object.values(perGame).filter((n) => n > 1).length,
    };
  }
  // The fields of drops (timeBasedDrops[]): which key names exist, which carry a number about subscriptions, which need
  // no minutes at all. Public campaign ids only, and only for campaigns that have such a drop. list: campaigns with drops.
  function dropFieldsOf(list, source) {
    const dropKeys = new Set();
    const selfKeys = new Set();
    const subFieldNames = new Set();
    const withSub = [];
    let drops = 0;
    let zeroMinute = 0;
    let askingForSubs = 0;
    for (const c of list) {
      if (!c || !Array.isArray(c.timeBasedDrops)) continue;
      const rows = [];
      let interesting = false;
      for (const d of c.timeBasedDrops) {
        if (!d || typeof d !== "object") continue;
        drops++;
        for (const k of Object.keys(d)) dropKeys.add(k);
        if (d.self && typeof d.self === "object") for (const k of Object.keys(d.self)) selfKeys.add(k);
        const fields = {};
        for (const [k, v] of Object.entries(d)) if ((typeof v === "number" || typeof v === "boolean") && /sub|min|requir|tier|gift/i.test(k)) fields[k] = v;
        const subHits = Object.entries(d).filter(([k, v]) => /sub/i.test(k) && ((typeof v === "number" && v > 0) || v === true)).map(([k]) => k);
        const zero = d.requiredMinutesWatched === 0;
        if (zero) zeroMinute++;
        if (subHits.length) { askingForSubs++; subHits.forEach((k) => subFieldNames.add(k)); }
        if (zero || subHits.length) interesting = true;
        rows.push({ fields, isClaimed: d.self && typeof d.self.isClaimed === "boolean" ? d.self.isClaimed : null });
      }
      if (interesting && c.id && withSub.length < 10) withSub.push({ id: String(c.id), drops: rows });
    }
    return {
      source, drops, dropKeys: [...dropKeys].sort(), selfKeys: [...selfKeys].sort(),
      zeroMinuteDrops: zeroMinute, dropsAskingForSubs: askingForSubs, subFieldNames: [...subFieldNames].sort(), campaignsWithSubOrZeroMinuteDrops: withSub,
    };
  }

  // every campaign of the All Campaigns list (0.6.32)
  function campaignListOf(body) {
    const list = body && body.data && body.data.currentUser && body.data.currentUser.dropCampaigns;
    if (!Array.isArray(list)) return null;
    const time = (v) => numberOrNull(v ? Date.parse(v) : NaN);
    const campaigns = list
      .filter((c) => c && c.id && c.game && c.game.id)
      .map((c) => ({ id: String(c.id), gameId: String(c.game.id), gameName: c.game.displayName || c.game.name || null, name: c.name || null, startAt: time(c.startAt), endAt: time(c.endAt), status: c.status || null }));
    return campaigns.length ? { kind: "campaignList", campaigns } : null;
  }

  // What one campaign asks for. `details` is null when the response does not have the expected shape, and `channels` is
  // "unknown" (never "not restricted") unless allow.channels is null or a list of { id, name } as in the Inventory GQL.
  function campaignDetailsOf(c) {
    const allow = c.allow;
    let channels = "unknown";
    // structure of `allow` for the diagnostics: key names, isEnabled when present, and what was not understood
    const isObject = !!allow && typeof allow === "object";
    const allowShape = { keys: isObject ? Object.keys(allow).sort() : null };
    if (isObject && "isEnabled" in allow) allowShape.isEnabled = typeof allow.isEnabled === "boolean" ? allow.isEnabled : typeof allow.isEnabled;
    if (!isObject) allowShape.problem = "allow " + (allow === undefined ? "absent" : allow === null ? "null" : typeof allow);
    else if (!("channels" in allow)) allowShape.problem = "channels absent";
    else {
      const list = allow.channels;
      if (list === null) channels = null;
      else if (Array.isArray(list) && list.every((x) => x && x.id && typeof x.name === "string" && x.name)) {
        channels = list.length ? list.map((x) => x.name.toLowerCase()) : null;
      } else allowShape.problem = "channels " + (Array.isArray(list) ? "list of " + JSON.stringify(Object.keys(list[0] || {}).sort()) : typeof list);
    }
    let watch = 0;
    let subs = 0;
    let all = 0; // every reward of every tier, repeats included
    let watchBenefits = 0;
    const watchNames = [];
    const watchKeys = new Set();
    const subKeys = [];
    let ok = c.timeBasedDrops.length > 0;
    for (const d of c.timeBasedDrops) {
      const min = numberOrNull(d && d.requiredMinutesWatched);
      const sub = numberOrNull(d && d.requiredSubs);
      const edges = d && Array.isArray(d.benefitEdges) ? d.benefitEdges : [];
      const benefits = edges.map((e) => e && e.benefit).filter((b) => b && b.id);
      if (min == null || sub == null || !benefits.length || !(min > 0 || sub > 0)) { ok = false; break; }
      if (min > 0) watch++; else subs++;
      for (const b of benefits) {
        all++;
        const keys = ["id " + b.id, ...(typeof b.name === "string" && b.name ? ["name " + b.name] : [])];
        if (min > 0) {
          watchBenefits++;
          keys.forEach((k) => watchKeys.add(k));
          if (typeof b.name === "string" && b.name) watchNames.push(b.name);
        } else subKeys.push(...keys);
      }
    }
    return {
      kind: "campaignDetails", id: String(c.id), allowShape,
      // a subscription tier giving a reward a watch tier gives too: a claimed item's name says nothing about which it was
      details: ok ? { watch, subs, benefits: all, watchBenefits, watchNames, namesAmbiguous: subKeys.some((k) => watchKeys.has(k)), channels, endAt: numberOrNull(c.endAt ? Date.parse(c.endAt) : NaN) } : null,
    };
  }

  const CAMPAIGN_EXTRACTORS = {
    ViewerDropsDashboard(body) {
      const shape = dashboardShape(body);
      return [shape && { kind: "dashboardShape", shape }, campaignListOf(body)];
    },
    // the details of one campaign (opened on /drops/campaigns): its drops, with what each one asks for
    DropCampaignDetails(body) {
      const data = body && body.data;
      const c = data && ((data.user && data.user.dropCampaign) || (data.currentUser && data.currentUser.dropCampaign) || data.dropCampaign);
      if (!c || !Array.isArray(c.timeBasedDrops)) {
        const keys = data && typeof data === "object" ? Object.entries(data).flatMap(([k, v]) => [k, ...(v && typeof v === "object" ? Object.keys(v).map((s) => k + "." + s) : [])]) : [];
        return data ? { kind: "detailsUnreadable", keys: keys.slice(0, 30) } : null;
      }
      return [{ kind: "dropShape", shape: dropFieldsOf([c], "DropCampaignDetails") }, c.id ? campaignDetailsOf(c) : null];
    },
    Inventory(body) {
      const why = inventoryUnreadableWhy(body);
      if (why) return { kind: "inventoryUnreadable", why }; // the stored snapshot stays as it was
      const inv = body.data.currentUser.inventory;
      let list = inv.dropCampaignsInProgress;
      // A normal answer with dropCampaignsInProgress null (real capture 2026-12-19: nothing in progress) is an EMPTY snapshot
      let emptyWhy = null;
      if (list == null) { list = []; emptyWhy = "null"; }
      if (!Array.isArray(list)) return { kind: "inventoryUnreadable", why: "campaigns-not-a-list" };
      const campaigns = list
        .filter((c) => c && c.id)
        .map((c) => {
          const channels = Array.isArray(c.allow && c.allow.channels)
            ? c.allow.channels.map((ch) => String((ch && ch.name) || "").toLowerCase()).filter(Boolean)
            : [];
          const endAt = c.endAt ? Date.parse(c.endAt) : NaN;
          const startAt = c.startAt ? Date.parse(c.startAt) : NaN;
          // timeBasedDrops[].self.isClaimed (real capture): every tier claimed = the campaign is done,
          // whatever the page shows (a fully claimed campaign is still sent as ACTIVE until it ends)
          const drops = Array.isArray(c.timeBasedDrops) ? c.timeBasedDrops : [];
          const tiersClaimed = drops.filter((d) => d && d.self && d.self.isClaimed === true).length;
          const allClaimed = drops.length > 0 && drops.every((d) => d && d.self && typeof d.self.isClaimed === "boolean") && tiersClaimed === drops.length;
          // every reward of every tier, repeats included (several tiers can give the same one): earnedDropRewards must
          // show as many claimed items - counting distinct ids read one claimed item as all of them
          const benefitCount = drops.reduce((n, d) => n + (d && Array.isArray(d.benefitEdges) ? d.benefitEdges : []).filter((e) => e && e.benefit && e.benefit.id).length, 0);
          return {
            id: String(c.id),
            name: c.name || null,
            status: c.status || null,
            startAt: Number.isNaN(startAt) ? null : startAt,
            endAt: Number.isNaN(endAt) ? null : endAt,
            gameId: c.game && c.game.id ? String(c.game.id) : null,
            gameName: (c.game && (c.game.name || c.game.displayName)) || null,
            ...(c.game && typeof c.game.slug === "string" && c.game.slug ? { gameSlug: c.game.slug } : {}),
            channels: channels.length ? channels : null,
            tiers: drops.length,
            tiersClaimed,
            allClaimed,
            benefits: benefitCount,
            // the raw self.isClaimed of every tier, in order (T true, F false, ? missing / not a boolean):
            // a diagnostic for the bug report - we have never seen a true value in a real capture
            claimFlags: drops.map((d) => (d && d.self ? (d.self.isClaimed === true ? "T" : d.self.isClaimed === false ? "F" : "?") : "?")).join(""),
            // 0.6.32: is the game account connected (null = the response does not say: never taken as "no"), where to
            // connect it, and what every tier asks for and has - to know when more watching earns nothing
            linked: c.self && typeof c.self.isAccountConnected === "boolean" ? c.self.isAccountConnected : null,
            linkUrl: httpsOrNull(c.accountLinkURL),
            drops: drops.map((d) => ({
              min: numberOrNull(d && d.requiredMinutesWatched),
              subs: numberOrNull(d && d.requiredSubs),
              cur: numberOrNull(d && d.self && d.self.currentMinutesWatched),
              claimed: d && d.self && typeof d.self.isClaimed === "boolean" ? d.self.isClaimed : null,
            })),
          };
        });
      return { kind: "inventoryCampaigns", campaigns, emptyWhy, dropFields: dropFieldsOf(list, "Inventory"), earned: earnedSummary(inv), diag: { structure: structureOf(body.data.currentUser.inventory), campaigns: campaignDiag(list) }, shape: inventoryShape(inv, list) };
    },
  };

  // claim requests made by this page so far, numbered in request order and
  // announced as `claimRequest` when they go out; the response's `seq` is the
  // request's (content.js pairs them with its own clicks)
  let claimSeq = 0;
  function reserveClaimSeqs(requestEntries) {
    const seqs = [];
    (requestEntries || []).forEach((r, i) => {
      if (r && r.operationName === "DropsPage_ClaimDropRewards") {
        seqs[i] = claimSeq++;
        post({ operationName: r.operationName, signal: { kind: "claimRequest", operationName: r.operationName, seq: seqs[i] }, at: Date.now() });
      }
    });
    return seqs;
  }

  function parseJsonArray(text) {
    if (!text) return null;
    try {
      const parsed = JSON.parse(text);
      return Array.isArray(parsed) ? parsed : [parsed];
    } catch {
      return null;
    }
  }

  function handleExchange(requestEntries, responseText, claimSeqs) {
    const responseEntries = parseJsonArray(responseText);
    if (!responseEntries) return;

    responseEntries.forEach((resEntry, i) => {
      const reqEntry = requestEntries && requestEntries[i];
      const name = reqEntry && reqEntry.operationName;
      if (!name) return;
      const integrity = INTEGRITY_EXTRACTORS[name];
      if (integrity) {
        const signal = integrity(resEntry);
        if (signal) {
          if (claimSeqs && claimSeqs[i] != null) signal.seq = claimSeqs[i];
          post({ operationName: name, signal: { ...signal, operationName: name }, at: Date.now() });
        }
      }
      const campaigns = CAMPAIGN_EXTRACTORS[name];
      if (campaigns) {
        for (const signal of [].concat(campaigns(resEntry))) if (signal) post({ operationName: name, signal, at: Date.now() });
      }
      const extractor = EXTRACTORS[name];
      if (!extractor) return;
      const signal = extractor(resEntry);
      if (signal) post({ operationName: name, signal, at: Date.now() });
    });
  }

  // ---- fetch ----------------------------------------------------------------
  // `input` may be a string, a URL object or a Request (whose body is only readable from a clone made BEFORE
  // the native fetch consumes it); only a string body in `init` used to be read, so any request built from a
  // Request never announced a claim.
  const urlOf = (input) => {
    if (typeof input === "string") return input;
    if (typeof URL !== "undefined" && input instanceof URL) return input.href;
    return input && typeof input.url === "string" ? input.url : null;
  };
  const nativeFetch = window.fetch;
  window.fetch = function (input, init) {
    let bodyText = null; // sync when init.body is a string
    let bodyPromise = null; // async for a Request
    let isGql = false;
    try {
      const url = urlOf(input);
      if (url && url.startsWith(GQL_URL)) {
        isGql = true;
        if (init && typeof init.body === "string") bodyText = init.body;
        else if (typeof Request !== "undefined" && input instanceof Request) bodyPromise = input.clone().text().catch(() => null);
      }
    } catch { /* never break the page's real request */ }
    const promise = nativeFetch.call(this, input, init);
    if (isGql) {
      try {
        const entriesNow = bodyPromise ? null : parseJsonArray(bodyText);
        const seqsNow = bodyPromise ? null : reserveClaimSeqs(entriesNow);
        Promise.all([bodyPromise || Promise.resolve(null), promise])
          .then(([asyncBody, res]) => {
            const requestEntries = bodyPromise ? parseJsonArray(asyncBody) : entriesNow;
            const claimSeqs = bodyPromise ? reserveClaimSeqs(requestEntries) : seqsNow;
            return res.clone().text().then((text) => handleExchange(requestEntries, text, claimSeqs));
          })
          .catch(() => {});
      } catch { /* never break the page's real request */ }
    }
    return promise;
  };

  // ---- XHR (Twitch's client mixes fetch and XHR across code paths) ---------
  // responseText throws for responseType json / blob / arraybuffer: read the response the way its type allows.
  const nativeOpen = XMLHttpRequest.prototype.open;
  const nativeSend = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.open = function (method, url, ...rest) {
    try {
      const u = typeof url === "string" ? url : url && typeof url.href === "string" ? url.href : "";
      this.__dropClaimerIsGql = u.startsWith(GQL_URL);
    } catch { this.__dropClaimerIsGql = false; }
    return nativeOpen.call(this, method, url, ...rest);
  };
  function xhrResponseText(xhr) {
    const type = xhr.responseType;
    if (type === "" || type === "text") return Promise.resolve(xhr.responseText);
    if (type === "json") return Promise.resolve(xhr.response == null ? null : JSON.stringify(xhr.response));
    if (type === "blob") return xhr.response && typeof xhr.response.text === "function" ? xhr.response.text() : Promise.resolve(null);
    if (type === "arraybuffer") return Promise.resolve(xhr.response ? new TextDecoder().decode(xhr.response) : null);
    return Promise.resolve(null);
  }
  XMLHttpRequest.prototype.send = function (body) {
    if (this.__dropClaimerIsGql) {
      const requestEntries = parseJsonArray(typeof body === "string" ? body : null);
      const claimSeqs = reserveClaimSeqs(requestEntries);
      this.addEventListener("load", () => {
        try {
          xhrResponseText(this).then((text) => handleExchange(requestEntries, text, claimSeqs)).catch(() => {});
        } catch { /* ignore */ }
      });
    }
    return nativeSend.call(this, body);
  };
})();
