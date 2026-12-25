/**
 * Twitch Drop Auto-Claimer - background script
 * (loaded after shared.js - toSlug/channelFromUrl/directoryUrl come from there)
 *
 * Three independent jobs (plus a passive snapshot, see 4):
 *
 * 1. Inventory upkeep (unchanged from before): Twitch's inventory page
 *    doesn't always update progress live, so if a tab is open on
 *    twitch.tv/drops/inventory we reload it every 15 minutes so the content
 *    script can click any newly-available Claim buttons.
 *
 * 2. Auto-watch orchestration: given an ordered list of games
 *    (browser.storage.local `watchList`), keep one pinned background tab per
 *    eligible game open at once (up to `tabQuota` concurrently, default 3),
 *    each pointed at a live, low-viewer channel of its own game. Games
 *    beyond the quota queue up in priority order. A game's tab closes on its
 *    own the moment that game is fully claimed / expired / invalid / removed
 *    from the list - the other tabs are unaffected. Once every game in the
 *    list is done, all watch tabs close and the badge shows "done".
 *
 *    An entry typed as "@channel" (see parseWatchList in shared.js) pins a
 *    specific channel instead of a game: its tab goes straight to that
 *    channel (never the directory), waits for it to go live rather than
 *    rotating to another channel, and is never blocklisted/rotated by
 *    verifyDropStatus for stalling - see handleChannelPlayingGame for how
 *    it gets bound to whatever game the channel is actually playing.
 *
 * 3. Drop-status verification: a channel a watch tab is parked on might
 *    never credit us - either it's a "fake category" stream (listed under a
 *    game's drops directory without that game's drop campaign actually
 *    attached) or it genuinely went offline/got raided away after being
 *    picked. Both cases have the exact same observable symptom (campaign
 *    progress stops moving) and the exact same fix (rotate to a different
 *    channel), so there is deliberately only ONE decision-maker for both:
 *    verifyDropStatus() cross-checks each watched channel against the
 *    campaign progress already scraped from the DOM of the always-open
 *    /drops/inventory tab (content.js's parseInventoryCampaigns, fed via the
 *    "inventoryProgress" message / mergeInventoryProgress()) a while after
 *    it's picked, and rotates the tab to the next channel if that campaign's
 *    numbers haven't moved. See the "drop-status verification" section below
 *    for the full decision logic.
 *
 *    content.js's own DOM check (looksLive()/looksOffline(), every 60s)
 *    still runs and still bounces the tab back to the directory as soon as
 *    it thinks a channel went offline or got raided - that's a real,
 *    valuable speedup (the tab physically leaves faster than waiting on
 *    campaign progress). What it must NOT do, and no longer does, is decide
 *    on its own that the channel should be rejected/blocklisted: a false
 *    positive there (DOM selectors are unverified against Twitch's actual
 *    markup, same caveat as every other DOM heuristic in this project)
 *    would blocklist a channel that was actually fine. Only
 *    verifyDropStatus's campaign-progress comparison may reject a channel.
 *    A prior version of this file also tried a DOM-independent GQL
 *    "playback beacon silence" signal (SendEvents) as a second, faster,
 *    independent rotation trigger - reverted after it produced false
 *    positives against live, crediting channels in practice; see HISTORY.md.
 *    Known accepted cost of the current single-decision-maker design: an
 *    offline channel can take up to VERIFY_DELAY_MS (17 min) to rotate away,
 *    traded deliberately for never wrongly rejecting a channel that's fine.
 *
 *    verifyDropStatus() used to instead sniff Twitch's own GraphQL
 *    responses from the *channel* tab itself (gql-bridge.js/inject.js)
 *    looking for DropsHighlightService_AvailableDrops. Verified with real
 *    instrumentation against a real pinned/hidden watch tab (195+ GQL
 *    operations captured over one session) that this operation - and every
 *    other drops-related one tried so far - never fires at all in a
 *    background (active:false) tab; Twitch apparently only issues it from a
 *    mounted, visible player UI component. gql-bridge.js/inject.js are kept
 *    only for the id->name / id->slug / open-campaign snapshot extractors
 *    (see inject.js), not for anything verifyDropStatus currently relies on.
 *
 * 4. Open-campaign snapshot (PASSIVE ONLY): whenever the user themselves has
 *    /drops/campaigns open, inject.js extracts the ViewerDropsDashboard GQL
 *    response and it is stored as `openCampaigns`, which drives
 *    annotateWatchListFromCampaigns() and autoWatchTick's lacksOpenCampaign()
 *    gate (that gate fails open once the snapshot is older than
 *    OPEN_CAMPAIGNS_MAX_AGE_MS). This file NEVER opens /drops/campaigns
 *    itself any more - a former transient background tab for it (refreshed
 *    every 45 min) got in the way of the user browsing other campaigns and
 *    was removed in 0.6.14. See the "open drop-campaign snapshot" section.
 *
 * The three tab-driving jobs are fully gated on the `enabled` flag in browser.storage.local -
 * once switched off, nothing here may open a tab, reload one, or fire a
 * request again. Auto-watch is additionally gated on `autoWatchEnabled`.
 *
 * Tab etiquette (verified below, not just assumed):
 *   - every tabs.create/tabs.update call below passes an explicit
 *     `active: false`, with ONE deliberate, narrow exception:
 *     flashTabToStartPlayback() briefly sets `active: true` then back to
 *     `false` a few seconds later, and ONLY after the caller has confirmed
 *     (via tab.windowId) the tab is inside the dedicated watch window from
 *     getOrCreateWatchWindow() - never the window the user is actually
 *     using. It exists because live RDP capture (2026-09-04) found Twitch's
 *     own player sometimes never starts video at all in a tab that was
 *     created active:false and never once became its window's active tab -
 *     no console error, intermittent per channel. A background window kept
 *     minimized was tried first instead (avoids ever touching `active` at
 *     all) but live-verified NOT to work: `document.visibilityState` stays
 *     `"hidden"` for a minimized window (also for one positioned off-screen
 *     - Firefox's occlusion tracking, not just the `minimized` flag,
 *     decides this) and Twitch's player never starts either way. The flash
 *     was the only thing confirmed to reliably fix it.
 *   - muting is done at the browser level via tabs.update({muted:true})
 *     right after a watch tab is created - never by clicking Twitch's own
 *     mute button (that part was removed from content.js).
 *   - windows.update({focused:true}) is never called anywhere in this file.
 *     The one window-focus-adjacent call, getOrCreateWatchWindow()'s
 *     windows.create(), is a one-time (per browser session) creation of the
 *     dedicated watch window - not a per-tab focus grab.
 *   - content.js's own same-tab `location.href = ...` navigation (picking a
 *     channel from the directory, bouncing back to the directory on
 *     offline/raid) never changes tab activation - navigating a page's own
 *     location is not a WebExtension action and has no "active" concept, so
 *     a background tab navigating itself stays in the background. This is
 *     inherent browser behavior, not something this file needs to enforce.
 */

// unconditional, first thing this script does on every load/reload - proves
// which build of background.js is actually running, independent of
// anything else. Compare against the BUILD_MARKER value in shared.js.
console.log(
  "[DropClaimer] BUILD_MARKER =", BUILD_MARKER,
  "| manifest version =", browser.runtime.getManifest().version,
  "| loaded at", new Date().toISOString()
);

const RELOAD_ALARM = "reload-inventory";
const RELOAD_PERIOD_MIN = 15;
const AUTO_OFF_ALARM = "auto-off-check";
const AUTO_OFF_PERIOD_MIN = 10;
const AUTO_WATCH_ALARM = "auto-watch-tick";
const AUTO_WATCH_PERIOD_MIN = 1;
const INVENTORY_URL = "https://www.twitch.tv/drops/inventory";
// small always-on relay (Python stdlib HTTP server on a GCE VM, see
// scripts/ - not checked into this repo) that turns a POST'd debug log into
// a GitHub issue on foolshang/twitch-drop-claimer. Exists so "send bug
// report" can be one click without ever shipping a GitHub write token
// inside this extension's own public, fully-inspectable source - the token
// lives only in that relay's environment. X-Client is not a secret, just a
// noise filter against generic internet scanners hitting the endpoint.
// HTTPS on purpose: a plain http:// IP:port endpoint is blocked outright by
// Firefox's HTTPS-Only Mode (fetch -> "NetworkError", live-verified
// 2026-09-28 - with it on, even a GET failed while curl worked). Caddy on
// the VM terminates TLS for this sslip.io name (wildcard DNS that resolves
// to the VM's static IP, so no domain purchase) and proxies to the relay.
const REPORT_BUG_URL = "https://35-188-24-245.sslip.io/report";
const REPORT_BUG_CLIENT_HEADER = "twitch-drop-claimer";
// how stale the openCampaigns snapshot may be before autoWatchTick refuses
// to act on "this game has no open campaign" (fail open on older data)
const OPEN_CAMPAIGNS_MAX_AGE_MS = 6 * 60 * 60 * 1000;
const DEFAULT_TAB_QUOTA = 3;
const EMPTY_COOLDOWN_MS = 5 * 60 * 1000; // how long a "nobody live" game sits out before retrying
// how long a game sits out after its directory page looked "invalid"
// (content.js's directoryIntervalId found the tab redirected away from
// /directory/category/<slug>) before automatically retrying. Used to be
// permanent (never retried at all) until a real, confirmed-real category
// ("path-of-exile-2" - actively watched with real progress minutes earlier
// the same session) got marked invalid, meaning "invalid" can be a
// transient false read (timing/redirect race), not always a genuinely
// wrong slug - same principle as EMPTY_COOLDOWN_MS/CHANNEL_BLOCK_COOLDOWN_MS
// above: never permanently give up on a signal that might be wrong.
const INVALID_SLUG_RETRY_MS = 45 * 60 * 1000;

// drop-status verification: catches channels that are listed under a game's
// drops directory but aren't actually broadcasting with that game's drop
// campaign attached ("fake category"), so watching them never accrues
// progress. See verifyDropStatus() below.
//
// This has to be long enough that the /drops/inventory tab's own numbers
// have had a real chance to change, not just long enough for our own code
// to re-check. content.js re-scrapes the inventory DOM every 60s regardless
// of whether Twitch's underlying data changed, so a short delay here would
// mostly measure "did content.js happen to re-scan" rather than "did this
// channel actually credit us" - a false-positive rotation trap. The one
// guaranteed-fresh data point we have is RELOAD_ALARM's periodic hard
// reload of the inventory tab (RELOAD_PERIOD_MIN), so this is set to
// comfortably outlast one full reload cycle.
const VERIFY_DELAY_MS = (RELOAD_PERIOD_MIN + 2) * 60 * 1000; // 17 min
const CHANNEL_BLOCK_COOLDOWN_MS = 45 * 60 * 1000; // don't immediately re-pick a channel we just rejected
const UNUSABLE_CHANNEL_COOLDOWN_MS = 20 * 60 * 1000; // offline / switched game (see handleChannelUnusable)

// A watched game's card vanishing from /drops/inventory's "In Progress"
// section (parseInventoryCampaigns returning nothing for its slug) usually
// means every reward tier just got claimed and Twitch moved/removed the card
// - but a single miss could just be a mid-render hiccup. Require this many
// consecutive scans (each ~60s apart, content.js's inventoryScanIntervalId)
// with the card absent before inferring allComplete, matching the fail-closed
// posture used everywhere else in this file.
const REQUIRED_MISSING_SCANS = 2;
// A card that vanished while the Claimed section does not (yet) list its rewards:
// "probably done", not closed, not counted as finished - until the Claimed section
// shows them or, with no card back and the Inventory GQL still not listing the
// campaign, this long has passed (then it is accepted as done, logged as inferred)
const PROBABLY_DONE_TIMEOUT_MS = 30 * 60 * 1000;
// A card that vanished while the Inventory GQL still lists its campaign as ACTIVE with an unclaimed tier
// (or says nothing about claims): the "still ACTIVE" guard waits this long (3 reload cycles) for the GQL to
// catch up, then the Claimed section decides like for any vanished card. 0.6.26 waited for ever, silently
// (a real report: a row stuck at 4/5 and a channel watched for 22 h).
const GUARD_TIMEOUT_MS = 45 * 60 * 1000;
// earnedDropRewards read this recently = as current as the card it is compared with (exact); older: it can only raise a count
const EARNED_FRESH_MS = 10 * 60 * 1000;

// In-memory ring buffer of every log() line this file emits (rejectChannel,
// handleChannelUnusable's "unusable (offline|game:<slug>)" line, verify, ...).
// exportDebugLogToFile() below writes it to a plain-text file so it can be
// read without needing remote-debugging access to the user's real, logged-in
// browser profile - see HISTORY.md 2026-09-27.
const DEBUG_LOG_MAX_LINES = 1000;
const debugLogBuffer = [];
function pushDebugLog(line) {
  debugLogBuffer.push(line);
  if (debugLogBuffer.length > DEBUG_LOG_MAX_LINES) debugLogBuffer.shift();
}

const renderLogArgs = (args) => args.map((a) => {
  if (typeof a === "string") return a;
  try { return JSON.stringify(a); } catch { return String(a); }
}).join(" ");

const log = (...args) => {
  pushDebugLog(`[${new Date().toISOString()}] [bg] ${renderLogArgs(args)}`);
  console.log("[DropClaimer]", ...args);
};

// Window / session lifecycle lines (window created / adopted / tagged / closed /
// could not create, a new browser session, the master switch on/off) also go to
// this small buffer of their own: a busy hour of ordinary lines pushes them out
// of the 1000-line ring, and they are exactly what is needed to tell how a tab
// ended up in which window. Never pushed out by ordinary lines, attached to
// every bug report and to the exported file.
const LIFECYCLE_LOG_MAX_LINES = 200;
const lifecycleLogBuffer = [];
const logLifecycle = (...args) => {
  const line = `[${new Date().toISOString()}] [bg] ${renderLogArgs(args)}`;
  lifecycleLogBuffer.push(line);
  if (lifecycleLogBuffer.length > LIFECYCLE_LOG_MAX_LINES) lifecycleLogBuffer.shift();
  pushDebugLog(line);
  console.log("[DropClaimer]", ...args);
};

// which build is running: in the lifecycle buffer (never pushed out), so every bug report starts with it
logLifecycle("BUILD_MARKER", BUILD_MARKER, "| manifest version", browser.runtime.getManifest().version);

// What a report / the exported file contains: the lifecycle lines first, then the ordinary ring
const LIFECYCLE_LOG_HEADER = "=== window / session lifecycle (kept separately, never pushed out) ===";
const ORDINARY_LOG_HEADER = "=== log ===";
function allLogLines() {
  return [
    LIFECYCLE_LOG_HEADER,
    ...(lifecycleLogBuffer.length ? lifecycleLogBuffer : ["(none yet)"]),
    ORDINARY_LOG_HEADER,
    ...(debugLogBuffer.length ? debugLogBuffer : ["(no log lines yet)"]),
  ];
}

// What a bug report adds to the log (0.6.27): the state the log lines cannot show - the progress record of every
// watch-list entry, a summary of the Inventory GQL's campaigns and the latest Claimed section with the time it was
// read. A stuck row could not be diagnosed without it.
// What real use has answered so far (0.6.30), kept across restarts: did the Inventory GQL's isClaimed ever turn true
// (and after a claim), did earnedDropRewards' campaign ids match the cards'. Read-modify-write one at a time.
let diagFactsChain = Promise.resolve();
function diagFactsUpdate(fn) {
  const run = diagFactsChain.then(async () => {
    const { diagFacts } = await browser.storage.local.get("diagFacts");
    const f = { ...(diagFacts || {}) };
    if (fn(f) !== false) await browser.storage.local.set({ diagFacts: f });
  });
  diagFactsChain = run.catch(() => {});
  return diagFactsChain;
}
const noteDiagClaim = () => diagFactsUpdate((f) => { f.claimsObserved = (f.claimsObserved || 0) + 1; f.lastClaimAt = Date.now(); });
const noteDiagIdCheck = (idCheck) => diagFactsUpdate((f) => { if (f.idCheck === idCheck) return false; f.idCheck = idCheck; f.idCheckAt = Date.now(); });
// what a real response carried, structure only: kept in diagFacts (written only when it changed), exported by buildDiagnostics
const noteDiagShape = (field, shape, sub) => diagFactsUpdate((f) => {
  const same = (a, b) => JSON.stringify({ ...a, at: 0 }) === JSON.stringify({ ...b, at: 0 });
  const next = { ...shape, at: Date.now() };
  if (sub) {
    const cur = (f[field] && typeof f[field] === "object") ? f[field] : {};
    if (cur[sub] && same(cur[sub], next)) return false;
    f[field] = { ...cur, [sub]: next };
  } else {
    if (f[field] && same(f[field], next)) return false;
    f[field] = next;
  }
}).catch(() => {});
const noteDiagInventory = (campaigns) => diagFactsUpdate((f) => {
  const anyTrue = campaigns.some((c) => c && c.tiersClaimed > 0);
  if (f.lastClaimAt) { if (anyTrue) f.trueAfterClaim = true; else f.readsAfterClaimNoTrue = (f.readsAfterClaimNoTrue || 0) + 1; f.readsAfterClaim = (f.readsAfterClaim || 0) + 1; }
  if (anyTrue && !f.isClaimedTrueAt) f.isClaimedTrueAt = Date.now();
  else if (!f.lastClaimAt) return false;
});

// the diagnostics summary (shared.js buildDiagnostics) of what is stored right now: in every bug report's state dump
// and in the popup's "Export diagnostics" file
async function diagnosticsObject() {
  const cfg = await browser.storage.local.get(["inventoryDiag", "inventoryCampaigns", "watchList", "gameSlugMap", "earnedRewards", "diagFacts", "campaignProgress", "campaignLastVisit"]);
  return buildDiagnostics({
    version: browser.runtime.getManifest().version, build: BUILD_MARKER, now: Date.now(),
    inventoryDiag: cfg.inventoryDiag, byId: cfg.inventoryCampaigns && cfg.inventoryCampaigns.byId, watchList: cfg.watchList,
    gameSlugMap: cfg.gameSlugMap, earned: cfg.earnedRewards, facts: cfg.diagFacts, progress: cfg.campaignProgress, lastVisit: cfg.campaignLastVisit,
  });
}
async function exportDiagnosticsToFile() {
  return saveTextFile(DIAGNOSTICS_FILENAME, JSON.stringify(await diagnosticsObject(), null, 2) + "\n", "application/json");
}

const STATE_DUMP_HEADER = "=== state dump ===";
const STATE_DUMP_MAX_CLAIMED = 200;
async function stateDumpLines() {
  try {
    const cfg = await browser.storage.local.get(["watchList", "campaignProgress", "inventoryCampaigns", "earnedRewards", "roundState", "retiredCampaignIds", "gameWaitUntil", "noReading"]);
    const iso = (t) => (typeof t === "number" ? new Date(t).toISOString() : t == null ? null : t);
    const lines = [STATE_DUMP_HEADER];
    const progress = cfg.campaignProgress || {};
    for (const g of cfg.watchList || []) {
      const p = progress[g.slug];
      if (!p) { lines.push(`campaignProgress[${g.slug}]: (none)`); continue; }
      const out = {};
      for (const k of ["label", "claimed", "total", "allComplete", "expired", "probablyDone", "probablyDoneSince", "missingScans", "guardSince", "guardTimedOut",
        "allTiersFull", "watchState", "watchedTiers", "watchTiers", "linkEnd", "generalIds", "restrictedOnly", "campaignTotals", "earnedConfirmed", "gqlConfirmed", "claimedDecided", "inferredDone", "timeRemainingMin", "accountNotConnected", "updatedAt", "campaignIds", "campaignNames", "tierNames", "unnamedTiers"]) {
        if (p[k] !== undefined) out[k] = /At$|Since$/.test(k) ? iso(p[k]) : p[k];
      }
      lines.push(`campaignProgress[${g.slug}]: ${JSON.stringify(out)}`);
    }
    for (const g of cfg.watchList || []) {
      const r = (cfg.roundState || {})[g.slug];
      const ret = (cfg.retiredCampaignIds || {})[g.slug];
      const nr = (cfg.noReading || {})[g.slug];
      if (nr && (nr.phase || nr.watchedMs)) lines.push(`noReading[${g.slug}]: ${JSON.stringify({ phase: nr.phase || null, watchedMin: Math.round((nr.watchedMs || 0) / 60000), retryAt: iso(nr.retryAt), lastReading: iso(nr.readingAt || null) })}`);
      if (r || (ret && ret.length)) lines.push(`round[${g.slug}]: ${JSON.stringify({ ...r, scheduledFor: iso(r && r.scheduledFor), startedAt: iso(r && r.startedAt), retryAt: iso(r && r.retryAt), lastCountAt: undefined, watchedMin: r && r.watchedMs != null ? Math.round(r.watchedMs / 60000) : undefined, watchedMs: undefined, startDate: iso((cfg.gameWaitUntil || {})[g.slug]), retiredCampaignIds: ret || [] })}`);
    }
    const inv = cfg.inventoryCampaigns;
    if (!inv || !inv.byId) lines.push("inventoryCampaigns: (no Inventory GQL read yet)");
    else {
      const list = Object.values(inv.byId);
      lines.push(`inventoryCampaigns: snapshot at ${iso(inv.at)}, ${list.length} campaign(s)`);
      for (const c of list) {
        lines.push(`  ${JSON.stringify({ id: c.id, name: c.name, game: c.gameName, status: c.status, tiers: c.tiers, tiersClaimed: c.tiersClaimed, isClaimed: c.claimFlags == null ? null : c.claimFlags, channels: c.channels ? c.channels.length : null, accountConnected: typeof c.linked === "boolean" ? c.linked : "unknown", drops: c.drops || null })}`);
      }
    }
    lines.push("diagnostics: " + JSON.stringify(await diagnosticsObject()));
    const er = cfg.earnedRewards;
    if (!er || !er.byCampaign) lines.push("earnedDropRewards: (none read)");
    else lines.push(`earnedDropRewards: read at ${iso(er.at)}, ${er.total} claimed in ${er.campaigns} campaign(s), id check ${earnedIdCheck || "not yet"}; for the campaigns above: ${JSON.stringify(Object.fromEntries(Object.keys((inv && inv.byId) || {}).map((id) => [id, er.byCampaign[id] ? er.byCampaign[id].n : 0])))}`);
    if (!lastInventoryCards || !Array.isArray(lastInventoryCards.claimed)) lines.push("Claimed section: (no inventory scan since the background page loaded)");
    else {
      const names = lastInventoryCards.claimed;
      lines.push(`Claimed section: read at ${iso(lastInventoryCards.at)}, ${names.length} name(s)${names.length > STATE_DUMP_MAX_CLAIMED ? ` (first ${STATE_DUMP_MAX_CLAIMED} shown)` : ""}: ${JSON.stringify(names.slice(0, STATE_DUMP_MAX_CLAIMED))}`);
    }
    return lines;
  } catch (e) {
    return [STATE_DUMP_HEADER, `(could not be read: ${String(e)})`];
  }
}
const allLogLinesWithState = async () => [...allLogLines(), ...(await stateDumpLines())];

// A line that repeats every tick (the [verify] progress checks, the pinned-channel
// live/flash decisions) is logged only when its state CHANGES, plus one short
// summary per LOG_SUMMARY_MS while the state stays the same. `state` is the
// category of the line, not its numbers (which change every time).
const LOG_SUMMARY_MS = 15 * 60 * 1000;
const onChangeLog = new Map();
function logOnChange(key, state, ...args) {
  const now = Date.now();
  const e = onChangeLog.get(key);
  if (!e || e.state !== state) {
    onChangeLog.set(key, { state, since: now, lastSummaryAt: now, suppressed: 0 });
    log(...args);
    return;
  }
  e.suppressed++;
  if (now - e.lastSummaryAt >= LOG_SUMMARY_MS) {
    log("[summary]", key, `- still "${state}" for ${Math.round((now - e.since) / 60000)} min,`, `${e.suppressed} identical lines not logged; latest:`, ...args);
    e.lastSummaryAt = now;
    e.suppressed = 0;
  }
}

// Firefox's downloads API resolves a bare relative filename against whatever
// folder the browser is actually configured to save downloads to
// (browser.download.dir) - NOT necessarily a folder literally named
// "Downloads" (confirmed live: this project's own test profile has it set to
// D:\Browser). conflictAction "overwrite" + a fixed name keeps this one file
// up to date across writes instead of piling up "(1)", "(2)", ... copies.
// exportDebugLogToFile() resolves the real on-disk path via
// downloads.search() rather than asserting one, so the popup can show where
// the file actually landed instead of guessing wrong.
const DEBUG_LOG_FILENAME = "twitch-drop-claimer-debug.log";
const DIAGNOSTICS_FILENAME = "twitch-drop-claimer-diagnostics.json";
async function exportDebugLogToFile() {
  return saveTextFile(DEBUG_LOG_FILENAME, (await allLogLinesWithState()).join("\n") + "\n", "text/plain");
}
async function saveTextFile(filename, text, mime) {
  const url = URL.createObjectURL(new Blob([text], { type: mime }));
  try {
    const id = await browser.downloads.download({
      url,
      filename,
      conflictAction: "overwrite",
      saveAs: false,
    });
    for (let i = 0; i < 20; i++) {
      const [item] = await browser.downloads.search({ id });
      if (item && item.state === "complete") return { ok: true, path: item.filename };
      if (item && item.state === "interrupted") return { ok: false, error: item.error || "interrupted" };
      await new Promise((r) => setTimeout(r, 250));
    }
    return { ok: true, path: null }; // still in progress - unusual for a small text blob, don't block on it forever
  } catch (e) {
    return { ok: false, error: String(e) };
  } finally {
    // give the download time to actually read the blob before revoking
    setTimeout(() => URL.revokeObjectURL(url), 30_000);
  }
}

// manual "send bug report" button in popup.js - posts the same log text
// exportDebugLogToFile() writes locally to REPORT_BUG_URL instead, which
// creates a GitHub issue and hands back its number/URL. Never sends
// anything except this log text (channel/game names, timestamps, internal
// decisions - never login/tokens, same content as the local export).
//
// The relay rejects a body over 60,000 bytes - and does so with a 413 it
// sends before reading the body, so the connection is reset and fetch()
// only surfaces an opaque "NetworkError" (a full 1000-line buffer easily
// exceeds that). So the whole log is never sent as one request: it is cut
// on line boundaries into parts whose `log` field stays under
// REPORT_CHUNK_MAX_BYTES (measured as JSON-escaped UTF-8, i.e. what goes on
// the wire), each sent as its own request/issue, tagged "part i/n" plus a
// shared report id so the issues can be matched up.
const REPORT_CHUNK_MAX_BYTES = 49_000; // + header/JSON wrapper stays under 50 KB

const jsonEscapedBytes = (s) => new TextEncoder().encode(JSON.stringify(s)).length - 2;

// slices one over-long line so every piece fits maxBytes even if every char
// escapes to \uXXXX (6 bytes); never cuts a surrogate pair in half
function sliceLongLine(line, maxBytes) {
  if (jsonEscapedBytes(line) <= maxBytes) return [line];
  const maxChars = Math.floor(maxBytes / 6);
  const pieces = [];
  for (let i = 0; i < line.length;) {
    let end = Math.min(i + maxChars, line.length);
    const c = line.charCodeAt(end - 1);
    if (end < line.length && c >= 0xd800 && c <= 0xdbff) end--;
    pieces.push(line.slice(i, end));
    i = end;
  }
  return pieces;
}

function splitLogForReport(lines, maxBytes = REPORT_CHUNK_MAX_BYTES) {
  const chunks = [];
  let cur = [];
  let size = 0;
  for (const line of lines) {
    for (const piece of sliceLongLine(line, maxBytes)) {
      const cost = jsonEscapedBytes(piece) + 2; // the joining "\n" escapes to 2 bytes
      if (cur.length && size + cost > maxBytes) {
        chunks.push(cur.join("\n"));
        cur = [];
        size = 0;
      }
      cur.push(piece);
      size += cost;
    }
  }
  if (cur.length) chunks.push(cur.join("\n"));
  return chunks;
}

async function postBugReportPart(text, meta) {
  try {
    const res = await fetch(REPORT_BUG_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Client": REPORT_BUG_CLIENT_HEADER },
      body: JSON.stringify({ log: text, ...meta }),
    });
    const data = await res.json().catch(() => null);
    if (!res.ok || !data || !data.ok) {
      return { ok: false, error: (data && data.error) || `HTTP ${res.status}` };
    }
    return { ok: true, issue: data.issue, url: data.url };
  } catch (e) {
    return { ok: false, error: String(e) };
  }
}

async function reportBugToGitHub() {
  const lines = await allLogLinesWithState();
  const cfg = await browser.storage.local.get("uiLang");
  const meta = { version: browser.runtime.getManifest().version, lang: cfg.uiLang || "?" };
  const chunks = splitLogForReport(lines);
  const reportId = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);

  const urls = [];
  let firstIssue = null;
  for (let i = 0; i < chunks.length; i++) {
    const text = chunks.length > 1
      ? `=== bug report ${reportId} - part ${i + 1}/${chunks.length} ===\n${chunks[i]}`
      : chunks[i];
    const r = await postBugReportPart(text, meta);
    if (!r.ok) {
      // stop at the first failure: later parts would only pile more
      // half-reports onto the relay's hourly rate limit
      const where = chunks.length > 1 ? `part ${i + 1}/${chunks.length} (${urls.length} sent): ` : "";
      return { ok: false, error: where + r.error, sent: urls.length, parts: chunks.length };
    }
    if (firstIssue == null) firstIssue = r.issue;
    urls.push(r.url);
  }
  return { ok: true, issue: firstIssue, url: urls[0], urls, parts: chunks.length };
}

// Auto-export is throttled (rather than firing on every single event) so a
// burst of channel rotations doesn't spam the user's Downloads folder/toolbar
// with repeated overwrites of the same file.
const AUTO_EXPORT_MIN_INTERVAL_MS = 5 * 60 * 1000;
let lastAutoExportAt = 0;
function maybeAutoExportDebugLog() {
  const now = Date.now();
  if (now - lastAutoExportAt < AUTO_EXPORT_MIN_INTERVAL_MS) return;
  lastAutoExportAt = now;
  exportDebugLogToFile().then((r) => {
    if (!r.ok) log("auto debug-log export failed:", r.error);
  });
}

// serializes every auto-watch mutation so concurrent tab events (multiple
// games finishing/going offline near-simultaneously) can't race each other
// on a storage.local read-modify-write
let taskChain = Promise.resolve();
function serialized(fn) {
  const run = taskChain.then(fn, fn);
  taskChain = run.catch(() => {});
  return run;
}

// ============================================================================
// badge
// ============================================================================
async function refreshBadge() {
  const cfg = await browser.storage.local.get(["enabled", "watchPhase", "uiLang", "watchList", "campaignProgress"]);
  const enabled = cfg.enabled ?? true;
  const navLang = typeof navigator !== "undefined" ? navigator.language : "";
  const lang = i18nResolveLang(cfg.uiLang, navLang);

  if (!enabled) {
    browser.browserAction.setBadgeText({ text: "OFF" });
    browser.browserAction.setBadgeBackgroundColor({ color: "#6d6d75" });
    browser.browserAction.setTitle({ title: i18nT(lang, "tt_off") });
    return;
  }

  if (cfg.watchPhase === "all-done") {
    browser.browserAction.setBadgeText({ text: "✓" });
    browser.browserAction.setBadgeBackgroundColor({ color: "#00f593" });
    browser.browserAction.setTitle({ title: i18nT(lang, anyFinishedUnclaimed(cfg.watchList, cfg.campaignProgress) ? "tt_all_done_unclaimed" : "tt_all_done") });
    return;
  }

  browser.browserAction.setBadgeText({ text: "" });
  browser.browserAction.setBadgeBackgroundColor({ color: "#00f593" });
  browser.browserAction.setTitle({ title: i18nT(lang, "tt_running") });
}

// ============================================================================
// dedicated watch window ("window 2") - isolates every tab this extension opens
// from whatever the user is actually doing (see the tab-etiquette comment at the
// top of this file). Needed for the brief active:true flash in
// handleDirectoryPicked below: Twitch's own player does not reliably start
// video in a tab that has never been the active tab of its window (live RDP
// capture, 2026-09-04 - some channels' players simply never issue the
// PlaybackAccessToken/usher fetch otherwise, no console error). A flash is
// the only thing confirmed to fix that, so it must happen somewhere the
// user is never looking - a separate window they didn't ask to see, not a
// tab switch in whatever window they're using for YouTube/anything else.
// ============================================================================
// How the extension knows which window is its own (0.6.19; the earlier versions
// guessed from what a window's tabs looked like, which could leave duplicates
// or - worse - touch the user's window):
//   - Window 2 carries a tag, "dropClaimerWatch", set with
//     sessions.setWindowValue() the moment it is created. Firefox keeps that
//     value in its session store, so it survives an unclean shutdown (Windows
//     restarting after an update, a power cut, shutting down with Firefox
//     open) and comes back on the restored window - the ONLY reliable marker,
//     because window and tab ids are numbered from 1 again on every start.
//   - Every other window belongs to the user, whatever it looks like and
//     whenever it appeared (also windows the user opens after switching on).
//     They are recorded when the switch goes on (recordUserWindows) and are
//     never adopted, never used for a tab and never closed. The tag is only
//     ever read from a window to see whether it is there - never written to,
//     and nothing else is read from the session store (no closed tabs/windows,
//     no history).
//   - There is ONE path that finds or creates window 2: getOrCreateWatchWindow().
//     Every tab the extension opens goes through createWatchTab(), which waits
//     for it and passes windowId explicitly; when there is no verified window 2
//     the job is skipped until the next tick - there is no fallback to "the
//     current window".
//   - Back to square one when a new browser session starts
//     (resetStateForNewBrowserSession) or window 2 is closed/disappears.
// ============================================================================
const WINDOW_TAG = "dropClaimerWatch";
// a restored window's session values may not be readable yet when it is created:
// an untagged new window is looked at again after these delays
const WINDOW_RECHECK_MS = [2_000, 10_000, 30_000];
// When Firefox has just started (a new browser session) its restored windows
// arrive over the first seconds - one of them may be the tagged watch window of
// last time. A window 2 is not created before this has passed, so a late
// restored one is adopted instead of ending up next to a new one.
const WINDOW_RESTORE_GRACE_MS = 8_000;
let windowCreateNotBefore = 0;
let graceFollowUpScheduled = false;
const ownWindowIds = new Set(); // windows this background page created or adopted (the tag, cached)
let userWindowIds = new Set(); // windows that belong to the user (every window that is not window 2)

const isTwitchUrl = (u) => /^https?:\/\/([^/]+\.)?twitch\.tv(\/|$)/.test(u || "");
// A tab that is still loading is never "blank": a tab the user just opened with
// a URL reports about:blank until its navigation commits.
const isBlankTab = (t) => /^about:(blank|home|newtab)$/.test(t.url || "") && t.status !== "loading";
const isInventoryTab = (t) => isTwitchUrl(t.url) && /\/drops\/inventory/.test(t.url || "");
// a tab the extension itself could have opened (a pinned twitch.tv watch/campaigns/
// inventory tab, or the blank tab windows.create() leaves) - the only kind it
// ever closes inside a window of its own; anything else is the user's
const looksLikeOurTab = (t) => (t.pinned && isTwitchUrl(t.url)) || isInventoryTab(t) || isBlankTab(t);

async function resetStateForNewBrowserSession() {
  if (!browser.storage.session) return false; // no per-session storage -> nothing to compare against
  const { tdcSessionStarted } = await browser.storage.session.get("tdcSessionStarted");
  if (tdcSessionStarted) return false;
  await browser.storage.session.set({ tdcSessionStarted: Date.now() });
  await browser.storage.local.set({ watchTabs: {}, watchMeta: {}, dropSignals: {}, watchWindowId: null, claimHealth: null, claimNotLinked: null, idlePinned: {}, pinnedLive: {}, slotChangeAt: {} });
  ownWindowIds.clear(); // window ids start from 1 again: nothing remembered about windows means anything now
  userWindowIds = new Set();
  try {
    // Firefox restores its windows over the next seconds (only when there are windows at all)
    if ((await browser.windows.getAll({ windowTypes: ["normal"] })).length > 0) windowCreateNotBefore = Date.now() + WINDOW_RESTORE_GRACE_MS;
  } catch { /* no windows API yet: nothing to wait for */ }
  claimBackoff = new Map(); // and every reward's claim backoff (see getClaimBackoff)
  integrityFlag = null; // and Twitch's verdict on the session (see getIntegrityFlag)
  integrityEpisode = null;
  refusalRun = { n: 0, lastAt: 0 };
  try { await browser.storage.session.set({ claimBackoff: {}, integrityFlag: null, integrityRepeat: null }); } catch { /* best effort */ }
  logLifecycle("new browser session (or the extension was just loaded): forgot remembered watch tab/window ids");
  return true;
}

async function windowIsTagged(id) {
  try { return (await browser.sessions.getWindowValue(id, WINDOW_TAG)) === true; } catch { return false; }
}
async function tagWindow(id) {
  try { await browser.sessions.setWindowValue(id, WINDOW_TAG, true); return true; }
  catch (e) { logLifecycle("could not tag the watch window (it will not be recognised after a restore):", e); return false; }
}
const windowIsOurs = async (id) => ownWindowIds.has(id) || windowIsTagged(id);

// step 1: every window that exists now and is not tagged is the user's
async function recordUserWindows() {
  let wins;
  try { wins = await browser.windows.getAll({ windowTypes: ["normal"] }); } catch { return; }
  const next = new Set();
  for (const w of wins || []) if (!(await windowIsOurs(w.id))) next.add(w.id);
  userWindowIds = next;
  logLifecycle("recorded the user's windows (never used, adopted or closed):", JSON.stringify([...next]));
}

// windows carrying our tag, with their tabs (a restore, or an extension reload inside one session)
async function findTaggedWindows() {
  let wins;
  try { wins = await browser.windows.getAll({ populate: true, windowTypes: ["normal"] }); } catch { return []; }
  const out = [];
  for (const w of wins || []) if (await windowIsOurs(w.id)) out.push(w);
  return out;
}

// a tagged window found by the tag: ours, so its stale tabs may go - but only
// tabs that look like ones the extension opened (never anything else in it)
async function adoptTaggedWindow(w) {
  await browser.storage.local.set({ watchWindowId: w.id });
  ownWindowIds.add(w.id);
  userWindowIds.delete(w.id);
  let keptInventory = false;
  for (const t of w.tabs || []) {
    if (isInventoryTab(t) && !keptInventory) { keptInventory = true; continue; } // the one the extension refreshes
    if (looksLikeOurTab(t)) { try { await browser.tabs.remove(t.id); } catch { /* already gone */ } }
  }
  logLifecycle("adopted the tagged watch window", w.id, "(still open or restored) instead of opening another");
  return w.id;
}

// A second tagged window (a restore that landed late, next to the one in use) is a
// leftover of ours - closed only when nothing but our own tabs is in it.
async function closeLeftoverTaggedWindow(w) {
  if (!Array.isArray(w.tabs) || !w.tabs.every(looksLikeOurTab)) { // unknown tabs count as "not ours" too
    logLifecycle("a second tagged window", w.id, "has tabs that are not ours - leaving it alone");
    return false;
  }
  logLifecycle("closing a leftover tagged watch window", w.id);
  try { await browser.windows.remove(w.id); ownWindowIds.delete(w.id); return true; } catch { return false; }
}

async function resolveWatchWindow() {
  // 1. the window already in use, if it is still there and still ours
  const { watchWindowId } = await browser.storage.local.get("watchWindowId");
  if (watchWindowId != null) {
    try {
      await browser.windows.get(watchWindowId);
      if (await windowIsOurs(watchWindowId)) return { id: watchWindowId, freshlyCreated: false };
      logLifecycle("the remembered watch window id", watchWindowId, "is not tagged - it is the user's now, forgetting it");
    } catch {
      logLifecycle("the watch window", watchWindowId, "is gone - starting over");
    }
    await browser.storage.local.set({ watchWindowId: null });
  }
  // 2. a tagged window that is still around (restore after an unclean shutdown, extension reload)
  const tagged = await findTaggedWindows();
  if (tagged.length > 0) return { id: await adoptTaggedWindow(tagged[0]), freshlyCreated: false };
  // 3. make one - not while Firefox may still be restoring last session's windows
  if (Date.now() < windowCreateNotBefore) {
    logLifecycle("waiting for Firefox's session restore before opening a watch window");
    if (!graceFollowUpScheduled) {
      graceFollowUpScheduled = true;
      setTimeout(async () => {
        graceFollowUpScheduled = false;
        const { enabled } = await browser.storage.local.get("enabled");
        if (enabled !== false) { await serialized(openInventoryIfMissing); await serialized(autoWatchTick); }
      }, windowCreateNotBefore - Date.now() + 50);
    }
    return { id: null, freshlyCreated: false };
  }
  try {
    const win = await browser.windows.create({ type: "normal" }); // blank - navigated below
    ownWindowIds.add(win.id);
    userWindowIds.delete(win.id);
    const tagged = await tagWindow(win.id);
    await browser.storage.local.set({ watchWindowId: win.id });
    logLifecycle("created the watch window", win.id, tagged ? "(tagged)" : "(NOT tagged)");
    const initialTab = win.tabs && win.tabs[0];
    if (initialTab) {
      try { await browser.tabs.update(initialTab.id, { url: INVENTORY_URL, active: false }); } catch { /* best-effort */ }
    }
    return { id: win.id, freshlyCreated: true };
  } catch (e) {
    logLifecycle("could not create the watch window - nothing is opened until the next tick (never in your window):", e);
    return { id: null, freshlyCreated: false };
  }
}

// Returns { id, freshlyCreated }; id is null when there is no window 2 right now.
// The single path: concurrent callers (switch-on handler, inventory upkeep,
// scheduler, flashes) share one in-flight resolution.
let watchWindowEnsureInFlight = null;
function getOrCreateWatchWindow() {
  if (watchWindowEnsureInFlight) return watchWindowEnsureInFlight;
  watchWindowEnsureInFlight = resolveWatchWindow().finally(() => { watchWindowEnsureInFlight = null; });
  return watchWindowEnsureInFlight;
}

// freshlyCreated tells a caller whether the window it got is the one that just had
// its initial tab navigated to INVENTORY_URL right here - openInventoryIfMissing()
// relies on that instead of re-querying browser.tabs right after, because whether
// browser.tabs.query() reflects a just-created/just-navigated tab by the very
// next call is not guaranteed (produced a real duplicate inventory tab in a live
// test, 2026-09-04).

// Every tab the extension opens: in window 2, verified right now, or not at all.
async function createWatchTab(props) {
  // switched off (or auto-watch off for a watch tab) while this job was queued or running: open nothing
  const { enabled } = await browser.storage.local.get("enabled");
  if (enabled === false) { log("switched off - not opening", props.url); return null; }
  const win = await getOrCreateWatchWindow();
  if (win.id == null) {
    log("no watch window yet - not opening", props.url, "(it waits for the next tick; never in your window)");
    return null;
  }
  if (userWindowIds.has(win.id)) {
    logLifecycle("refusing to open", props.url, "in window", win.id, "- it is recorded as the user's");
    return null;
  }
  try {
    await browser.windows.get(win.id);
  } catch {
    await browser.storage.local.set({ watchWindowId: null });
    logLifecycle("the watch window", win.id, "vanished just before opening", props.url, "- not opening it anywhere else");
    return null;
  }
  return browser.tabs.create({ ...props, windowId: win.id });
}

// a window that is not ours showed up: remembered as the user's, unless it turns
// out (a restore may attach its session values a moment later) to carry the tag
async function reviewNewWindow(id) {
  if (watchWindowEnsureInFlight || ownWindowIds.has(id)) return; // we are the one creating/adopting it
  const cfg = await browser.storage.local.get(["enabled", "watchWindowId"]);
  if (cfg.enabled === false) return;
  let win;
  try {
    win = await browser.windows.get(id);
    win = { ...win, tabs: await browser.tabs.query({ windowId: id }) };
  } catch { return; }
  if (win.type && win.type !== "normal") return;
  if (!(await windowIsTagged(id))) { userWindowIds.add(id); return; }
  userWindowIds.delete(id);
  // tagged: ours. Window 2 is missing -> this is it; one exists already -> a leftover
  let current = null;
  if (cfg.watchWindowId != null) { try { current = await browser.windows.get(cfg.watchWindowId); } catch { /* gone */ } }
  if (!current) {
    logLifecycle("a tagged watch window came back late:", id);
    await getOrCreateWatchWindow(); // finds it by its tag
    await openInventoryIfMissing();
    await autoWatchTick();
  } else if (cfg.watchWindowId !== id) {
    await closeLeftoverTaggedWindow(win);
  }
}

browser.windows?.onCreated?.addListener((win) => {
  if (!win || (win.type && win.type !== "normal")) return;
  if (!watchWindowEnsureInFlight && !ownWindowIds.has(win.id)) userWindowIds.add(win.id);
  for (const ms of [0, ...WINDOW_RECHECK_MS]) {
    setTimeout(() => { serialized(() => reviewNewWindow(win.id)).catch(() => {}); }, ms);
  }
});

// window 2 closed: forget it; the next tick opens a new one (a user who closes it
// is not fought with on the spot)
browser.windows?.onRemoved?.addListener((id) => {
  ownWindowIds.delete(id);
  userWindowIds.delete(id);
  serialized(async () => {
    const { watchWindowId } = await browser.storage.local.get("watchWindowId");
    if (watchWindowId === id) {
      await browser.storage.local.set({ watchWindowId: null });
      logLifecycle("the watch window", id, "was closed - starting over at the next tick");
    }
  }).catch(() => {});
});

// at the start of every tick: a late-restored second tagged window, and the
// pinned /drops/campaigns tab versions before 0.6.14 left in the watch window
async function sweepStaleWatchLeftovers() {
  const { watchWindowId } = await browser.storage.local.get("watchWindowId");
  if (watchWindowId == null) return;
  // a remembered id is only believed while the window it names is still tagged
  // (ids are renumbered: it may be the user's window by now)
  if (!(await windowIsOurs(watchWindowId))) return;
  let closedWindow = false;
  for (const w of await findTaggedWindows()) {
    if (w.id === watchWindowId) continue;
    if (await closeLeftoverTaggedWindow(w)) closedWindow = true;
  }
  try {
    const visit = await getVisit();
    for (const t of await browser.tabs.query({ windowId: watchWindowId, pinned: true })) {
      if (visit && t.id === visit.tabId && (await isVisitTab(t))) continue; // the check that is running now
      if (/\/drops\/campaigns/.test(t.url || "")) {
        log("closing a leftover pinned /drops/campaigns tab", t.id);
        try { await browser.tabs.remove(t.id); } catch { /* already gone */ }
      }
    }
  } catch { /* window gone - the next getOrCreateWatchWindow starts over */ }
  if (closedWindow) await openInventoryIfMissing();
}

// ============================================================================
// inventory tab upkeep
// ============================================================================
async function openInventoryIfMissing() {
  if ((await browser.storage.local.get("enabled")).enabled === false) return; // no window either while switched off
  const tabs = await browser.tabs.query({ url: "*://www.twitch.tv/drops/inventory*" });
  if (tabs.length > 0) return;
  const { id, freshlyCreated } = await getOrCreateWatchWindow();
  if (id == null) {
    log("no watch window yet - the inventory tab waits for the next tick (never opened in your window)");
    return;
  }
  if (freshlyCreated) {
    // its initial tab was already navigated to INVENTORY_URL
    logLifecycle("dedicated watch window created with the inventory tab already open");
  } else if (await createWatchTab({ url: INVENTORY_URL, active: false, pinned: true })) {
    log("opened inventory tab");
  }
}

// ---- claim backoff, one state for every tab --------------------------------
// content.js (any tab) asks `claimAsk` before it clicks a claim button and
// reports the verdict 12 s later (`claimResult`, see verifyClaim there);
// background.js owns the per-reward state (shared.js: CLAIM_*):
//   { f: failures in a row, next: earliest next click, stop: given up }
// plus, in memory only, `inflightAt`: a tab holds the reward's claim from the
// moment `claimAsk` said yes until its verdict, so of several tabs looking at
// the same button only one clicks per round (a tab that dies before reporting
// stops holding it after CLAIM_INFLIGHT_TTL_MS, no failure counted). The state
// outlives any tab (closing/reopening the inventory does not reset it) and is
// mirrored into storage.session; a new browser session forgets it (see
// resetStateForNewBrowserSession). The decision + bookkeeping in each handler
// has no await between reading and writing the map, so two tabs asking in the
// same instant cannot both be told yes.
const CLAIM_INFLIGHT_TTL_MS = 60_000;
// Rewards of games that are not on the watch list and that Twitch refused as "account not linked" are remembered
// in storage.local (`claimNotLinkedMemo`: key -> { game, slugs, reward, at }) across browser sessions, so a new
// session does not click them again; cleared when the game's account is seen linked. At most this many.
const CLAIM_MEMO_MAX = 100;
const CLAIM_NOTICE_MAX = 50; // claimNotLinked / claimLinkReminders never grow past this
const memoLogged = new Set(); // keys already logged as "not clicking" in this background page's life
let claimBackoff = null; // Map: reward key -> { f, next, stop, inflightAt? }

async function getClaimBackoff() {
  if (claimBackoff) return claimBackoff;
  let stored = {};
  try {
    if (browser.storage.session) stored = (await browser.storage.session.get("claimBackoff")).claimBackoff || {};
  } catch { /* no per-session storage: memory only */ }
  if (!claimBackoff) claimBackoff = new Map(Object.entries(stored)); // a concurrent caller / reset may have set it meanwhile
  return claimBackoff;
}

function saveClaimBackoff() {
  if (!browser.storage.session || !claimBackoff) return;
  const out = {};
  for (const [key, st] of claimBackoff) out[key] = { f: st.f, next: st.next, stop: st.stop };
  browser.storage.session.set({ claimBackoff: out }).catch(() => {});
}

// ---- Twitch refusing Drops for this session (integrity) ---------------------
// inject.js reports `integrityFailed` when ViewerDropsDashboard / Inventory /
// DropsInventoryRewardGroupStatus / DropsPage_ClaimDropRewards come back with
// "failed integrity ..." (Twitch has flagged the session/device: seen live,
// fixed by clearing twitch.tv cookies and logging in again). From that moment
// no tab claims anything - claimAsk says no at once, no waiting for the
// per-reward backoff - and the flag (storage.session `integrityFlag`) makes
// the popup say what to do. It clears when an operation that fails in a
// flagged session works again (`dropsOpOk`; Inventory is no proof, it works
// even when flagged) and on a new browser session. Not counted as claim
// failures, so nothing in the backoff state changes while it is set.
let integrityFlag; // undefined = not loaded yet, null = clear, else { since, op, lastAt }

async function getIntegrityFlag() {
  if (integrityFlag !== undefined) return integrityFlag;
  let stored = null;
  try {
    if (browser.storage.session) stored = (await browser.storage.session.get("integrityFlag")).integrityFlag || null;
  } catch { /* no per-session storage: memory only */ }
  if (integrityFlag === undefined) integrityFlag = stored; // a concurrent caller / reset may have set it meanwhile
  return integrityFlag;
}

function saveIntegrityFlag() {
  if (!browser.storage.session) return;
  browser.storage.session.set({ integrityFlag: integrityFlag ? { since: integrityFlag.since, op: integrityFlag.op } : null }).catch(() => {});
}

// A single refusal is not a verdict: real use showed one operation answering
// "failed integrity check" once and working again a second later (twice in an
// hour, each time with the session fine). So the first failure only starts an
// episode; the flag is set - claims stopped, the popup warns - when the failures
// keep happening past INTEGRITY_CONFIRM_MS, or a SECOND operation fails in the
// same episode (a really flagged session refuses several at once). Any
// operation that works again (`dropsOpOk`) ends the episode: logged, nothing else.
// An episode with no failure for INTEGRITY_EPISODE_GAP_MS is over (the next one
// is a first blip again). In memory only: a restart starts clean.
const INTEGRITY_CONFIRM_MS = 60_000;
const INTEGRITY_EPISODE_GAP_MS = 10 * 60_000;
let integrityEpisode = null; // { firstAt, lastAt, ops: Set<operationName> }

// A second, softer count (#45): one operation refused again and again, further apart than the episode above can
// see. INTEGRITY_REPEAT_WARN refusals with no success between them = the popup warns; claims are NOT stopped.
// Refusals within INTEGRITY_CONFIRM_MS are one (a page load fires several). storage.session `integrityRepeat` = the
// count once it warns, for the popup.
const INTEGRITY_REPEAT_WARN = 5;
let refusalRun = { n: 0, lastAt: 0 };
async function countRefusals(refused, op, now, flagged) {
  if (!refused) {
    refusalRun = { n: 0, lastAt: 0 };
  } else if (!flagged && now - refusalRun.lastAt > INTEGRITY_CONFIRM_MS) {
    refusalRun = { n: refusalRun.n + 1, lastAt: now };
    if (refusalRun.n === INTEGRITY_REPEAT_WARN) log(`Twitch refused ${op}: ${refusalRun.n} refusals in a row with no success between them - warning in the popup, auto-claim goes on`);
  } else return;
  if (!browser.storage.session) return;
  const shown = refusalRun.n >= INTEGRITY_REPEAT_WARN ? refusalRun.n : null;
  const { integrityRepeat } = await browser.storage.session.get("integrityRepeat");
  if ((integrityRepeat || null) !== shown) await browser.storage.session.set({ integrityRepeat: shown });
}

async function handleIntegritySignal(signal) {
  const flag = await getIntegrityFlag();
  const now = Date.now();
  const op = signal.operationName || "?";
  await countRefusals(signal.kind === "integrityFailed", op, now, !!flag);
  if (signal.kind === "integrityFailed") {
    if (flag) { flag.lastAt = now; return; } // already known: no log/storage spam (it fires on every page load, several times)
    if (!integrityEpisode || now - integrityEpisode.lastAt > INTEGRITY_EPISODE_GAP_MS) {
      integrityEpisode = { firstAt: now, lastAt: now, ops: new Set([op]) };
      log(`Twitch refused ${op} with "failed integrity check" - first failure, not acting on it unless it keeps happening (over ${INTEGRITY_CONFIRM_MS / 1000} s) or a second operation fails too`);
      return;
    }
    integrityEpisode.lastAt = now;
    integrityEpisode.ops.add(op);
    const spanMs = now - integrityEpisode.firstAt;
    if (spanMs <= INTEGRITY_CONFIRM_MS && integrityEpisode.ops.size < 2) return; // the same blip repeating (every page load does)
    const why = integrityEpisode.ops.size >= 2 ? `${integrityEpisode.ops.size} operations refused` : `still failing after ${Math.round(spanMs / 1000)} s`;
    const firstOp = [...integrityEpisode.ops][0];
    integrityEpisode = null;
    integrityFlag = { since: now, op: firstOp, lastAt: now };
    saveIntegrityFlag();
    log(`Twitch refused ${firstOp} with "failed integrity check" (${why}) - this session looks flagged for Drops. Auto-claim is stopped in every tab; clear twitch.tv cookies and log in again`);
    return;
  }
  // dropsOpOk
  if (integrityEpisode) {
    log(`transient integrity failure - ignored (${[...integrityEpisode.ops].join(", ")} failed and ${op} works again after ${Math.round((now - integrityEpisode.firstAt) / 1000)} s)`);
    integrityEpisode = null;
  }
  if (!flag) return;
  integrityFlag = null;
  saveIntegrityFlag();
  // the refusals were the session's fault, not the rewards': start them all afresh
  (await getClaimBackoff()).clear();
  saveClaimBackoff();
  await browser.storage.local.set({ claimHealth: null, claimNotLinked: null });
  log(`Drops operations work again (${signal.operationName || "?"}) - integrity flag cleared, auto-claim resumes`);
}

async function handleClaimAsk(msg) {
  if (await getIntegrityFlag()) return { allowed: false, reason: "integrity" };
  const key = String(msg.key || "");
  // refused as "account not linked" in an earlier browser session, for a game that is still not on the list
  const { claimNotLinkedMemo, watchList, campaignProgress } = await browser.storage.local.get(["claimNotLinkedMemo", "watchList", "campaignProgress"]);
  const memo = claimNotLinkedMemo && claimNotLinkedMemo[key];
  if (memo && claimGameMatch({ key, ...memo }, watchList, campaignProgress) === "off") {
    if (!memoLogged.has(key)) {
      memoLogged.add(key);
      log(`not clicking "${claimEntryLabel({ key, ...memo })}": Twitch refused it as "game account not linked" earlier, ${memo.game || "its game"} is not on your watch list - remembered until the account is seen linked`);
    }
    return { allowed: false, reason: "not-linked-remembered" };
  }
  // (no await from here to map.set below: two tabs asking in the same instant cannot both be told yes)
  const map = await getClaimBackoff();
  const now = Date.now();
  const st = map.get(key);
  if (!claimBackoffAllows(st, now)) return { allowed: false, reason: st.stop ? "stopped" : "backoff" };
  if (st && st.inflightAt && now - st.inflightAt < CLAIM_INFLIGHT_TTL_MS) return { allowed: false, reason: "in-flight" };
  map.set(key, { f: 0, next: 0, stop: false, ...(st || {}), inflightAt: now });
  return { allowed: true };
}

// the tab that was told yes will not click after all (switched off, navigated away)
async function handleClaimRelease(msg) {
  const map = await getClaimBackoff();
  const st = map.get(String(msg.key || ""));
  if (!st) return;
  delete st.inflightAt;
  if (!st.f && !st.stop) map.delete(String(msg.key || ""));
}

// A claim was refused because the game account is not connected (content.js
// saw `claimNotLinked` for a reward it just clicked). Not an integrity problem
// and not a failed attempt: that reward stops for the session, everything else
// keeps claiming, and the popup (storage.local `claimNotLinked`) tells the user
// to connect the account on the campaigns page. Never touches `claimHealth`.
// The game and reward a claim key stands for, for the popup and the log (never the
// key itself: it carries the campaign id). The game comes from the Inventory GQL's
// campaign (by the key's campaign id), else from what content.js read off the card.
async function claimNames(key, game, reward) {
  let campaign = null;
  let gameSlugMap = {};
  try {
    const cfg = await browser.storage.local.get(["inventoryCampaigns", "gameSlugMap"]);
    campaign = (cfg.inventoryCampaigns && cfg.inventoryCampaigns.byId && cfg.inventoryCampaigns.byId[String(key).split(":")[0]]) || null;
    gameSlugMap = cfg.gameSlugMap || {};
  } catch { /* the game name is only a nicety */ }
  // The campaign owner's name ("Twitch", "Twitch Gaming") is never the game (0.6.28: the popup used to say
  // "Twitch - claimed ..." for a game nobody could name)
  const candidates = [campaign && campaign.gameName, game ? String(game) : null];
  const gameFinal = candidates.find((n) => n && !isOwnerLikeGameName(n)) || null;
  // every slug the game can be known by: what the watch list is compared with (a renamed game's slug is
  // not toSlug(name)) - empty when the game is unknown
  let slugs = [...cardGameSlugs(null, campaign, gameSlugMap)];
  if (gameFinal && !slugs.includes(toSlug(gameFinal))) slugs.push(toSlug(gameFinal));
  slugs = slugs.filter((x) => x && !isOwnerLikeGameName(x.replace(/-/g, " ")));
  const why = gameFinal ? null
    : `game unknown (campaign in the Inventory GQL: ${campaign ? `yes, its game "${campaign.gameName || ""}"` : "no"}; the page said "${game || ""}")`;
  return {
    game: gameFinal, slugs, reward: reward ? String(reward) : rewardNameOfKey(key),
    ...(campaign && typeof campaign.endAt === "number" ? { endAt: campaign.endAt } : {}), why,
  };
}
const claimLabelOf = async (key, game, reward) => {
  const names = await claimNames(key, game, reward);
  return claimEntryLabel({ key, ...names }) || "a reward";
};

// claimHealth / claimNotLinked / claimLinkReminders are read, changed and written back: two messages in
// the same instant lost one of the updates. One queue for every writer of them.
let claimStateChain = Promise.resolve();
function claimQueued(fn) {
  const run = claimStateChain.then(fn, fn);
  claimStateChain = run.catch(() => {});
  return run;
}

async function handleClaimNotLinked(msg) {
  const map = await getClaimBackoff();
  const key = String(msg.key || "");
  if (!key) return;
  map.set(key, { f: 0, next: 0, stop: true, notLinked: true });
  saveClaimBackoff();
  const { why, ...names } = await claimNames(key, msg.game, msg.reward);
  const { claimNotLinked, watchList, campaignProgress, claimNotLinkedMemo } = await browser.storage.local.get(["claimNotLinked", "watchList", "campaignProgress", "claimNotLinkedMemo"]);
  const list = Array.isArray(claimNotLinked) ? claimNotLinked.filter((e) => e && e.key !== key) : [];
  list.push({ key, ...names });
  await browser.storage.local.set({ claimNotLinked: list.slice(-CLAIM_NOTICE_MAX) });
  // a game that is positively known and NOT on the watch list is remembered across browser sessions (see claimNotLinkedMemo)
  const match = claimGameMatch({ key, ...names }, watchList, campaignProgress);
  if (match === "off") {
    const memo = { ...(claimNotLinkedMemo || {}), [key]: { game: names.game, slugs: names.slugs, reward: names.reward, at: Date.now() } };
    const keys = Object.keys(memo).sort((a, b) => memo[a].at - memo[b].at);
    for (const k of keys.slice(0, Math.max(0, keys.length - CLAIM_MEMO_MAX))) delete memo[k]; // never grows
    await browser.storage.local.set({ claimNotLinkedMemo: memo });
  }
  log(`claim needs a linked game account - not retrying "${claimEntryLabel({ key, ...names })}" this session; connect it on the campaigns page`,
    match === "on" ? "" : `(${match === "off" ? "game not on your watch list" : why || "game unknown"} - not shown in the popup)`);
}

// A claim judged refused (and stopped / backing off) turned out to have gone
// through: the reward appeared in the Claimed list after the verdict. Counts as a
// success (backoff, stop and the failure streak cleared, as claimResult ok), the
// "blocked" warning is withdrawn, and when the cause was an unlinked game
// account the reminder to link it takes its place.
async function handleClaimRetroSuccess(msg) {
  const key = String(msg.key || "");
  if (!key) return;
  await handleClaimResult({ key, ok: true });
  const { claimNotLinked } = await browser.storage.local.get("claimNotLinked");
  if (Array.isArray(claimNotLinked) && claimNotLinked.some((e) => e && e.key === key)) {
    await browser.storage.local.set({ claimNotLinked: claimNotLinked.filter((e) => !(e && e.key === key)) });
  }
  if (msg.notLinked) await handleClaimLinkReminder({ key, game: msg.game, reward: msg.reward });
}

// Twitch accepted a claim but said the game account is not connected (content.js
// saw the reward in the Claimed list / its button gone): the reward is claimed on
// Twitch and will not arrive in-game until the account is linked. A reminder for
// the popup (storage.local `claimLinkReminders`) - nothing is stopped, and the
// claim itself was reported as a success (claimResult ok) by content.js.
async function handleClaimLinkReminder(msg) {
  const key = String(msg.key || "");
  if (!key) return;
  const { claimLinkReminders, watchList, campaignProgress } = await browser.storage.local.get(["claimLinkReminders", "watchList", "campaignProgress"]);
  const list = Array.isArray(claimLinkReminders) ? claimLinkReminders.filter((e) => e && e.key !== key) : [];
  const { why, ...names } = await claimNames(key, msg.game, msg.reward);
  list.push({ key, ...names });
  await browser.storage.local.set({ claimLinkReminders: list.slice(-CLAIM_NOTICE_MAX) });
  const match = claimGameMatch({ key, ...names }, watchList, campaignProgress);
  log(`claimed "${claimEntryLabel({ key, ...names }) || "a reward"}", but the game account is not linked - it will not arrive in-game until it is linked on the campaigns page`,
    match === "on" ? "" : `(${match === "off" ? "game not on your watch list" : why || "game unknown"} - not shown in the popup)`);
}

// ViewerDropsDashboard says which games have a connected account: those
// rewards can be claimed again, and the reminders for them are done
async function clearNotLinkedForConnectedGames(games) {
  const connected = new Set((games || []).filter((g) => g && g.accountConnected).map((g) => String(g.name)));
  const { claimLinkReminders } = await browser.storage.local.get("claimLinkReminders");
  if (Array.isArray(claimLinkReminders) && claimLinkReminders.some((e) => e && e.game && connected.has(e.game))) {
    await browser.storage.local.set({ claimLinkReminders: claimLinkReminders.filter((e) => !(e && e.game && connected.has(e.game))) });
  }
  const { claimNotLinkedMemo } = await browser.storage.local.get("claimNotLinkedMemo");
  if (claimNotLinkedMemo) {
    const left = { ...claimNotLinkedMemo };
    for (const [k, m] of Object.entries(claimNotLinkedMemo)) {
      if (m && m.game && connected.has(m.game)) {
        delete left[k];
        memoLogged.delete(k);
        log(`game account of ${m.game} is connected now - "${claimEntryLabel({ key: k, ...m }) || m.game}" is no longer remembered as not linked`);
      }
    }
    if (Object.keys(left).length !== Object.keys(claimNotLinkedMemo).length) await browser.storage.local.set({ claimNotLinkedMemo: left });
  }
  const { claimNotLinked } = await browser.storage.local.get("claimNotLinked");
  if (!Array.isArray(claimNotLinked) || claimNotLinked.length === 0) return;
  const gone = claimNotLinked.filter((e) => e && e.game && connected.has(e.game));
  if (gone.length === 0) return;
  const map = await getClaimBackoff();
  for (const e of gone) {
    const st = map.get(e.key);
    if (st && st.notLinked) map.delete(e.key);
    log(`game account of ${e.game} is connected now - claiming "${claimEntryLabel(e) || e.game}" resumes`);
  }
  saveClaimBackoff();
  await browser.storage.local.set({ claimNotLinked: claimNotLinked.filter((e) => !gone.includes(e)) });
}

// Verdict on a claim. Also keeps storage.local `claimHealth` for the popup:
// `streak` is the number of rejected claims in a row with no success in
// between (across rewards), `stopped` the rewards given up on this session.
// The lines logged here are the ones a bug report shows (content.js's own
// console lines never reach the report).
async function handleClaimResult(msg) {
  const map = await getClaimBackoff();
  const key = String(msg.key || "?");
  const now = Date.now();
  const { claimHealth } = await browser.storage.local.get("claimHealth");
  const h = claimHealth && typeof claimHealth === "object" ? claimHealth : {};
  const stopped = new Set(Array.isArray(h.stopped) ? h.stopped : []);
  let streak;
  if (msg.ok) {
    streak = 0;
    stopped.delete(key);
    map.delete(key);
    memoLogged.delete(key);
    const { claimNotLinkedMemo } = await browser.storage.local.get("claimNotLinkedMemo");
    if (claimNotLinkedMemo && claimNotLinkedMemo[key]) { // it went through after all: no longer "stuck on not linked"
      const left = { ...claimNotLinkedMemo };
      delete left[key];
      await browser.storage.local.set({ claimNotLinkedMemo: left });
    }
    log(`claim went through: "${await claimLabelOf(key)}"`);
  } else {
    streak = (h.streak || 0) + 1;
    const next = claimBackoffAfterFailure(map.get(key), now); // no inflightAt: the round is over
    map.set(key, next);
    if (next.stop) {
      stopped.add(key);
      log(`claim rejected ${next.f} times in a row, likely integrity - not retrying "${await claimLabelOf(key)}" this session`);
    } else {
      log(`claim rejected, likely integrity - backing off ${Math.round((next.next - now) / 60_000)} min for "${await claimLabelOf(key)}" (failure ${next.f}/${CLAIM_MAX_FAILURES})`);
    }
  }
  saveClaimBackoff();
  await browser.storage.local.set({
    claimHealth: { streak, stopped: [...stopped], lastFailureAt: msg.ok ? (h.lastFailureAt || null) : now },
  });
}

// Which open inventory tabs may be reloaded. A tab the user is looking at (the active tab of
// THEIR window) is left alone. The extension's own inventory tab lives in the watch window,
// where it can be that window's active tab (the window's selected tab - nobody is looking at
// it): skipping it for being "active" meant it was never reloaded again, the inventory data
// (rewards, "done" counts) went stale and rows stayed at 0/1 until the user refreshed the
// page by hand (real report, 0.6.23). So: skip only an active tab that is NOT in our window.
// `reason` ("scheduled" / "after a claim") goes in every line: each reload and each skip is logged
// (0.6.27 - a stuck row could not be told apart from "the inventory never reloaded")
async function reloadInventoryTabs(reason) {
  const tabs = await browser.tabs.query({ url: "*://www.twitch.tv/drops/inventory*" });
  const reloaded = [];
  for (const tab of tabs) {
    if (tab.active && !(await windowIsOurs(tab.windowId))) {
      log(`inventory tab ${tab.id} NOT reloaded (${reason}): it is the active tab of your own window`);
      continue; // the user is on it
    }
    browser.tabs.reload(tab.id);
    reloaded.push(tab.id);
    log(`reloaded inventory tab ${tab.id}${tab.active ? " (the active tab of the watch window)" : ""} - ${reason}`);
  }
  if (tabs.length === 0) log(`no inventory tab to reload (${reason})`);
  return { found: tabs.length, reloaded };
}

let dropClaimedDebounce = null;
async function handleDropClaimed() {
  noteDiagClaim().catch(() => {});
  if (dropClaimedDebounce) { log("inventory reload after a claim skipped: one was already scheduled in the last 60 s"); return; }
  dropClaimedDebounce = setTimeout(() => { dropClaimedDebounce = null; }, 60_000);
  await reloadInventoryTabs("after a claim");
}

// ============================================================================
// open drop-campaign snapshot  (/drops/campaigns -> ViewerDropsDashboard GQL)
// ============================================================================
// Lets the watch list tell, per game, whether Twitch has an OPEN drop
// campaign for that game right now, and resolves the user's typed name to
// Twitch's own game.displayName/slug. /drops/campaigns is the only page that
// fires ViewerDropsDashboard (confirmed live 2026-09-01), and this file no
// longer opens it - the snapshot is only ever (re)written when the user has
// that page open themselves (inject.js's extractor -> handleGqlDropSignal
// below).

// set true only while annotateWatchListFromCampaigns() writes watchList back,
// so the storage.onChanged handler doesn't treat our own rewrite as a
// user edit and loop
let suppressWatchListReaction = false;

// One entry per real category slug, aggregating across a game's multiple
// campaigns (a game can list an ACTIVE and an EXPIRED campaign at once).
// `gameSlugMap` (id -> slug, learned from SideNav GQL) is preferred over
// toSlug(displayName) because ViewerDropsDashboard carries no slug and
// toSlug guesses wrong for renamed games (Rainbow Six Siege etc.).
function buildOpenCampaignsSnapshot(games, gameSlugMap = {}, replacedSlugs = {}) {
  const bySlug = {};
  for (const g of games) {
    const guess = gameSlugMap[String(g.id)] || toSlug(g.name);
    const slug = replacedSlugs[guess] || guess; // a slug found to be wrong stays replaced
    if (!slug) continue;
    const cur = bySlug[slug] || {
      slug, gameId: String(g.id), displayName: g.name,
      active: false, endAt: null, accountConnected: false,
    };
    cur.active = cur.active || !!g.active;
    cur.accountConnected = cur.accountConnected || !!g.accountConnected;
    if (g.endAt != null) {
      if (g.active) {
        // latest end among the game's ACTIVE campaigns (last one to expire)
        cur.endAt = cur.endAt == null ? g.endAt : Math.max(cur.endAt, g.endAt);
      } else if (!cur.active && cur.endAt == null) {
        // no open campaign: keep the most recent end so the popup can still
        // say when the last one ended
        cur.endAt = g.endAt;
      }
    }
    bySlug[slug] = cur;
  }
  return bySlug;
}

// Re-resolves every watch-list entry against the current openCampaigns
// snapshot: binds it to Twitch's own displayName/slug/gameId when a matching
// OPEN campaign exists and records whether one is open (`campaign.open`).
// Only writes watchList back when a meaningful field changed. MUST NOT be
// called from inside a serialized() block - it runs its own, and then a
// serialized(autoWatchTick), so nesting would deadlock the task chain.
async function annotateWatchListFromCampaigns() {
  await serialized(async () => {
    const cfg = await browser.storage.local.get(["watchList", "openCampaigns"]);
    const list = cfg.watchList || [];
    const oc = cfg.openCampaigns;
    if (list.length === 0 || !oc || !oc.bySlug) return;

    const activeCampaigns = Object.values(oc.bySlug).filter((c) => c.active);
    let listChanged = false;

    const next = list.map((g) => {
      // pinned-channel entries have no typed game name to match against a
      // campaign display name (g.input is "@channelname") - their slug is
      // resolved dynamically from what the channel is actually playing (see
      // handleChannelPlayingGame), never from this snapshot
      if (g.pinnedChannel) return g;

      const match =
        matchOpenCampaign(g.input, activeCampaigns) ||
        (oc.bySlug[g.slug] && oc.bySlug[g.slug].active ? oc.bySlug[g.slug] : null);

      const slug = match ? match.slug : g.slug;
      const displayName = match ? match.displayName : (g.displayName || null);
      const gameId = match ? match.gameId : (g.gameId || null);
      const campaign = match
        ? { open: true, endAt: match.endAt ?? null, accountConnected: !!match.accountConnected, checkedAt: oc.fetchedAt }
        : { open: false, checkedAt: oc.fetchedAt };

      const prev = g.campaign || {};
      if (
        g.slug !== slug || g.displayName !== displayName || g.gameId !== gameId ||
        prev.open !== campaign.open || prev.endAt !== campaign.endAt ||
        prev.accountConnected !== campaign.accountConnected
      ) {
        listChanged = true;
      }
      return { ...g, slug, displayName, gameId, campaign };
    });

    if (listChanged) {
      // an entry that resolved to another slug takes ALL its per-slug state along (0.6.31), in the same write as the list
      const moves = [];
      list.forEach((g, i) => { if (g.slug !== next[i].slug) moves.push([g.slug, next[i].slug]); });
      const moved = moves.length ? await moveSlugState(moves) : {};
      suppressWatchListReaction = true;
      try {
        await browser.storage.local.set({ watchList: next, ...moved });
      } finally {
        suppressWatchListReaction = false;
      }
    }
  });
  await serialized(autoWatchTick);
}

// ============================================================================
// auto-off - turn the master switch off once there's nothing left to watch
// (every tracked game fully claimed / expired / has no open campaign). Driven
// mainly by finishAllDone() the instant that happens; the AUTO_OFF_ALARM run
// is just a backstop in case that path was somehow missed.
// ============================================================================
async function checkAutoOff() {
  const cfg = await browser.storage.local.get(["enabled", "autoOffEnabled", "watchPhase", "enabledSince"]);
  if (cfg.enabled === false || !cfg.autoOffEnabled) return;
  if (cfg.watchPhase !== "all-done") return;
  // grace window right after a manual re-enable so flipping the switch back
  // on (e.g. to add games / wait for new campaigns) isn't instantly undone
  if (cfg.enabledSince && Date.now() - cfg.enabledSince < 3 * 60 * 1000) return;
  log("auto-off: every tracked game is done -> turning the master switch off");
  await browser.storage.local.set({ enabled: false, completedAllAt: Date.now() });
}

// ============================================================================
// auto-watch orchestration - one tab per eligible game, up to tabQuota
// ============================================================================
function isGameDone(slug, campaignProgress) {
  const p = campaignProgress && campaignProgress[slug];
  if (!p) return false;
  return entryFinished(p);
}

// ============================================================================
// a new round of a finished entry (0.6.31) - see shared.js ("a new round of a finished entry")
// ============================================================================
// An entry whose round gave up (no new campaign after ROUND_WATCH_BUDGET_MS of actual watching) is WAITING - not done:
// it is not watched until retryAt, and it never counts toward finishAllDone / auto-off.
const roundParked = (rounds, slug, now) => { const r = rounds && rounds[slug]; return !!(r && r.phase === "no-new" && (r.retryAt || 0) > now); };

const claimedMapNow = () => (lastInventoryCards && Array.isArray(lastInventoryCards.claimed) ? new Map(lastInventoryCards.claimed) : null);

// Start the round of a FINISHED entry now: retire what it finished, forget the verdict. maps: { progress, rounds, retired }
// (plain copies, mutated). The caller persists them.
function startRound(maps, slug, now, why) {
  const p = maps.progress[slug];
  if (!entryRoundable(p)) return false;
  const ret = roundRetirement(p, claimedMapNow());
  const prev = maps.rounds[slug] || {};
  const names = { ...(prev.retiredNames || {}) };
  for (const [n, c] of Object.entries(ret.names)) names[n] = (names[n] || 0) + c;
  maps.retired[slug] = [...new Set([...(maps.retired[slug] || []), ...ret.ids])].slice(-RETIRED_IDS_MAX);
  maps.rounds[slug] = {
    ...prev, scheduledFor: null, phase: "searching", startedAt: now, watchedMs: 0, lastCountAt: now, retryAt: null,
    attempt: 0, budgetMs: ROUND_WATCH_BUDGET_MS, attemptStartedAt: now,
    retiredNames: names, namesUnknown: !!(prev.namesUnknown || ret.namesUnknown), fp: ret.fp,
  };
  delete maps.progress[slug];
  log(slug, `new round (${why}): retired ${ret.ids.length} finished campaign id(s)${ret.fp ? " - the record had no campaign id, so its card is recognised by its reward names / tier count / end date while it is complete" : ""}${ret.namesUnknown ? " - its reward names are not all known, so the Claimed section can no longer confirm this entry" : ""}; the old verdict (${p.allComplete ? "all claimed" : p.expired ? "expired" : "watched, " + p.watchState}) is dropped and the entry is watched again`);
  return true;
}

// Runs at the start of every scheduler pass (inside serialized): schedules / cancels / starts rounds, finds out whether
// the new campaign has shown up, counts the time actually watched and parks an entry that waited long enough in vain.
async function roundPrelude(cfg, list, now) {
  const maps = { progress: { ...(cfg.campaignProgress || {}) }, rounds: { ...(cfg.roundState || {}) }, retired: { ...(cfg.retiredCampaignIds || {}) } };
  const wait = cfg.gameWaitUntil || {};
  const watchTabs = cfg.watchTabs || {};
  const ctx = { metaById: (cfg.inventoryCampaigns && cfg.inventoryCampaigns.byId) || {}, gameSlugMap: cfg.gameSlugMap || {}, activeSlugs: new Set(), watchList: list, progress: maps.progress };
  let changed = false;
  for (const g of list) {
    const slug = g.slug;
    const w = wait[slug] || 0;
    let r = maps.rounds[slug] ? { ...maps.rounds[slug] } : null;
    const p = maps.progress[slug];
    if (r && r.scheduledFor) {
      if (!entryRoundable(p)) { // a card of something new showed up before the date: nothing finished to retire
        maps.rounds[slug] = { ...r, scheduledFor: null }; changed = true;
      } else if (!w) { // the date was cleared before it was reached: no round, the finished state stands
        maps.rounds[slug] = { ...r, scheduledFor: null }; changed = true;
        log(slug, "start date cleared before it was reached - no new round, the entry stays finished");
      } else if (w !== r.scheduledFor && w > now) {
        maps.rounds[slug] = { ...r, scheduledFor: w }; changed = true;
      } else if (w <= now) { // the date is reached (or was moved into the past)
        changed = startRound(maps, slug, now, "start date reached") || changed;
      }
    } else if (w > now && entryRoundable(p)) {
      maps.rounds[slug] = { ...(r || {}), retiredNames: (r && r.retiredNames) || {}, scheduledFor: w }; changed = true;
      log(slug, `finished and a start date was set (${new Date(w).toISOString()}) - a new round starts then; until then nothing changes`);
    }
    r = maps.rounds[slug] ? { ...maps.rounds[slug] } : null;
    if (r && (r.phase === "searching" || r.phase === "no-new")) {
      const retiredSet = new Set(maps.retired[slug] || []);
      const ids = entryExpectedCampaignIds(g, ctx).filter((id) => !retiredSet.has(id));
      if (maps.progress[slug] || ids.length > 0) { // the new campaign is there (a card, or in the Inventory GQL's list)
        maps.rounds[slug] = { ...r, phase: "found", fp: null, foundAt: now }; changed = true;
        log(slug, "new round: the new campaign showed up" + (ids.length ? ` (${ids.join(", ")})` : " (its card)"));
      } else if (r.phase === "no-new") {
        if ((r.retryAt || 0) <= now) {
          maps.rounds[slug] = { ...r, phase: "searching", watchedMs: 0, lastCountAt: now, retryAt: null, attempt: (r.attempt || 0) + 1, budgetMs: ROUND_RETRY_WATCH_MS, attemptStartedAt: now };
          changed = true;
          log(slug, `new round: looking for the new campaign again (retry ${(r.attempt || 0) + 1}: ${Math.round(ROUND_RETRY_WATCH_MS / 60000)} min of watching)`);
        }
      } else {
        // time actually watched: only a gap the scheduler itself bridged counts (a PC that was off / asleep does not)
        const since = r.lastCountAt || now;
        const gap = now - since;
        const watching = watchTabs[slug] != null && !(cfg.idlePinned || {})[slug] && !(cfg.pinnedNoDrops || {})[slug] && !(w > now);
        const watchedMs = (r.watchedMs || 0) + (watching && inventoryScanning(now) && gap > 0 && gap <= ROUND_COUNT_GAP_MAX_MS ? gap : 0);
        if (watchedMs >= (r.budgetMs || ROUND_WATCH_BUDGET_MS)) {
          // the first pause: 6 h from now; after a retry: 6 h after that retry STARTED (a retry every 6 hours)
          const retryAt = (r.attempt || 0) === 0 ? now + ROUND_RETRY_MS : Math.max(now, (r.attemptStartedAt || now) + ROUND_RETRY_MS);
          maps.rounds[slug] = { ...r, watchedMs, lastCountAt: now, phase: "no-new", retryAt }; changed = true;
          log(slug, `new round: watched ${Math.round(watchedMs / 60000)} min and no new campaign showed up - not watching it now (it is waiting, not done), looking again ${new Date(retryAt).toISOString()} for ${Math.round(ROUND_RETRY_WATCH_MS / 60000)} min of watching`);
        } else if (gap !== 0 || watchedMs !== (r.watchedMs || 0)) {
          maps.rounds[slug] = { ...r, watchedMs, lastCountAt: now }; changed = true;
        }
      }
    }
  }
  if (changed) await browser.storage.local.set({ campaignProgress: maps.progress, roundState: maps.rounds, retiredCampaignIds: maps.retired });
  return maps;
}

const INVENTORY_SCAN_FRESH_MS = 5 * 60_000; // content.js sends one every minute while the Inventory page can be read
// no Inventory scan lately = no reading could have arrived: that time counts for no "watched without ..." limit
const inventoryScanning = (now) => !!lastInventoryCards && now - lastInventoryCards.at <= INVENTORY_SCAN_FRESH_MS;

// Safety net (0.6.32): an entry that has been WATCHED for ROUND_WATCH_BUDGET_MS without one progress reading of its
// own (no card it owns) is paused like a round that found nothing: waiting, not done; retried ROUND_RETRY_MS later for
// ROUND_RETRY_WATCH_MS. Any new reading ends it. An entry in a round has the round's own pause.
async function readingPrelude(cfg, list, progress, rounds, now) {
  const prev = cfg.noReading || {};
  const next = {};
  const scanning = inventoryScanning(now);
  const watchTabs = cfg.watchTabs || {};
  const watched = (g) => {
    const slug = g.slug;
    if (watchTabs[slug] == null || (cfg.idlePinned || {})[slug] || (cfg.pinnedNoDrops || {})[slug] || ((cfg.gameWaitUntil || {})[slug] || 0) > now) return false;
    if (!g.pinnedChannel) return !!((cfg.watchMeta || {})[slug] || {}).channel; // on a channel, not looking for one
    const rec = (cfg.pinnedLive || {})[slug]; // offline / not heard from = not watched
    return !!rec && rec.tabId === watchTabs[slug] && (rec.state === "live" || rec.state === "unknown") && !entryPlaysWrongGame(g, progress[slug]);
  };
  for (const g of list) {
    const slug = g.slug;
    const p = progress[slug];
    const r = rounds[slug];
    if (entryFinished(p) || waitingToClaim(p) || (r && (r.phase === "searching" || r.phase === "no-new"))) continue;
    let rec = prev[slug] || { readingAt: 0, watchedMs: 0, lastCountAt: now };
    const readingAt = (p && p.updatedAt) || 0;
    if (readingAt > (rec.readingAt || 0)) {
      if (rec.phase === "paused") log(slug, "a progress reading arrived - no longer paused");
      rec = { readingAt, watchedMs: 0, lastCountAt: now };
    } else if (rec.phase === "paused") {
      if ((rec.retryAt || 0) <= now) {
        rec = { readingAt: rec.readingAt, watchedMs: 0, lastCountAt: now, phase: null, retryAt: null, attempt: (rec.attempt || 0) + 1, budgetMs: ROUND_RETRY_WATCH_MS, attemptStartedAt: now };
        log(slug, `no progress reading: trying again (${Math.round(ROUND_RETRY_WATCH_MS / 60000)} min of watching)`);
      }
    } else {
      const gap = now - (rec.lastCountAt || now);
      const watchedMs = (rec.watchedMs || 0) + (scanning && watched(g) && gap > 0 && gap <= ROUND_COUNT_GAP_MAX_MS ? gap : 0);
      rec = { ...rec, watchedMs, lastCountAt: now };
      if (watchedMs >= (rec.budgetMs || ROUND_WATCH_BUDGET_MS)) {
        const retryAt = (rec.attempt || 0) === 0 ? now + ROUND_RETRY_MS : Math.max(now, (rec.attemptStartedAt || now) + ROUND_RETRY_MS);
        rec = { ...rec, phase: "paused", retryAt };
        log(slug, `watched ${Math.round(watchedMs / 60000)} min without one progress reading of its own - not watching it now (it is waiting, not done), trying again ${new Date(retryAt).toISOString()}`);
      }
    }
    next[slug] = rec;
  }
  if (JSON.stringify(next) !== JSON.stringify(prev)) await browser.storage.local.set({ noReading: next });
  return next;
}

// ---- campaign checks (0.6.32) ------------------------------------------------------------------------------------
// The All Campaigns list is read passively (campaignStore). The extension also opens it itself, in one background tab of
// the watch window: (D) for a game entry watched 45 min without a reading, (E) once a day when an entry is finished.
// content.js opens only the rows asked for (visitStep); the tab is closed in every case. Limits are in `visitState`.
const CAMPAIGNS_URL = "https://www.twitch.tv/drops/campaigns#tdc-visit";
const VISIT_TAG = "tdcVisit";
const VISIT_ALARM = "campaign-visit-timeout";
const VISIT_TIMEOUT_MS = 60_000;
const VISIT_NO_READING_MS = 45 * 60_000;
const VISITS_PER_DAY = 3;
const VISIT_ROWS_MAX = 3;
const VISIT_EVERY_MS = 24 * 60 * 60_000;
const CAMPAIGN_STORE_MAX = 600;
const REMEMBERED_IDS_MAX = 100;

async function campaignCtx(extra = {}) {
  const cfg = await browser.storage.local.get(["campaignStore", "inventoryCampaigns", "earnedRewards", "gameSlugMap", "replacedSlugs", "watchList"]);
  return {
    store: cfg.campaignStore || null, metaById: (cfg.inventoryCampaigns && cfg.inventoryCampaigns.byId) || {},
    earned: earnedUsable(cfg.earnedRewards) ? cfg.earnedRewards : null, gameSlugMap: cfg.gameSlugMap || {},
    replaced: cfg.replacedSlugs || {}, watchList: cfg.watchList || [], now: Date.now(), ...extra,
  };
}

// (B) entries without a record that are finished already, and (C) finished entries with a new campaign. Mutates maps.
async function campaignPrelude(cfg, list, maps, now) {
  const got = await browser.storage.local.get(["ignoredCampaigns", "reopenedCampaigns", "newCampaigns"]);
  const ignored = { ...(got.ignoredCampaigns || {}) };
  const reopened = { ...(got.reopenedCampaigns || {}) };
  const found = {};
  let changed = false;
  const base = await campaignCtx({ now });
  const remember = (map, slug, ids) => { map[slug] = [...new Set([...(map[slug] || []), ...ids])].slice(-REMEMBERED_IDS_MAX); };
  for (const g of list) {
    const slug = g.slug;
    if (((cfg.gameWaitUntil || {})[slug] || 0) > now) continue; // the user's own start date always wins
    const ctx = { ...base, retired: new Set(maps.retired[slug] || []), ignored: ignored[slug] || [], reopened: reopened[slug] || [] };
    const p = maps.progress[slug];
    if (!p) {
      const judged = judgeEntry(g, ctx);
      if (judged.state !== "finished") continue;
      maps.progress[slug] = finishedRecord(g, judged, now);
      changed = true;
      log(slug, `every watch reward of its campaign(s) ${judged.counted.map((c) => `"${c.name || c.id}"`).join(", ")} is already claimed (All Campaigns + earnedDropRewards) - finished`);
      continue;
    }
    if (!entryFinished(p)) continue;
    // an old list compares nothing - and takes back nothing that was found while it was fresh
    if (!storeFresh(ctx.store, now)) { const was = (got.newCampaigns || {})[slug]; if (was) found[slug] = was; continue; }
    const fresh = newCampaigns(g, p, ctx);
    if (fresh.ignore.length) {
      remember(ignored, slug, fresh.ignore);
      log(slug, `new campaign(s) not counted for this entry (subscription only, or restricted to channels): ${fresh.ignore.join(", ")}`);
    }
    if (fresh.reopen.length) {
      remember(reopened, slug, fresh.reopen);
      if (startRound(maps, slug, now, `new campaign ${fresh.reopen.join(", ")}`)) changed = true;
    } else if (fresh.unknown.length) found[slug] = { ids: fresh.unknown, failed: !!(((got.newCampaigns || {})[slug] || {}).failed) };
  }
  if (changed) await browser.storage.local.set({ campaignProgress: maps.progress, roundState: maps.rounds, retiredCampaignIds: maps.retired });
  const set = {};
  if (JSON.stringify(ignored) !== JSON.stringify(got.ignoredCampaigns || {})) set.ignoredCampaigns = ignored;
  if (JSON.stringify(reopened) !== JSON.stringify(got.reopenedCampaigns || {})) set.reopenedCampaigns = reopened;
  if (JSON.stringify(found) !== JSON.stringify(got.newCampaigns || {})) set.newCampaigns = found;
  if (Object.keys(set).length) await browser.storage.local.set(set);
  return found;
}

async function refusedByTwitch() {
  if (await getIntegrityFlag()) return true;
  try { return !!(browser.storage.session && (await browser.storage.session.get("integrityRepeat")).integrityRepeat); } catch { return false; }
}

const getVisit = async () => (await browser.storage.local.get("campaignVisit")).campaignVisit || null;

// is this tab one the extension opened for a check? Tab ids are renumbered after a restart: the tag (or the marker in
// its own URL) decides, never an id alone - the user's own campaigns tab has neither.
async function isVisitTab(tab) {
  try { if (browser.sessions.getTabValue && (await browser.sessions.getTabValue(tab.id, VISIT_TAG))) return true; } catch { /* no tag */ }
  return /\/drops\/campaigns#tdc-visit$/.test(tab.url || "");
}

async function sweepVisitTabs(keepId) {
  try {
    for (const t of await browser.tabs.query({ url: "*://www.twitch.tv/drops/campaigns*" })) {
      if (t.id !== keepId && (await isVisitTab(t))) {
        log("closing a leftover campaign-check tab", t.id);
        try { await browser.tabs.remove(t.id); } catch { /* already gone */ }
      }
    }
  } catch { /* no windows yet */ }
}

// opens the tab (the caller is inside serialized and has checked the limits)
async function startVisit(kind, slugs) {
  // an automatic visit is also the daily look: its rows are decided once the list is read
  const visit = { kind, slugs, games: kind === "manual" ? slugs : null, startedAt: Date.now(), seen: [], listed: false };
  let tab = null;
  try { tab = await createWatchTab({ url: CAMPAIGNS_URL, active: false, pinned: true }); } catch (e) { log("campaign check: could not open the page:", e); }
  if (!tab) return false;
  try { await browser.sessions.setTabValue(tab.id, VISIT_TAG, true); } catch { /* the URL marker is left */ }
  await browser.storage.local.set({ campaignVisit: { ...visit, tabId: tab.id } });
  browser.alarms.create(VISIT_ALARM, { delayInMinutes: VISIT_TIMEOUT_MS / 60_000 });
  log(`campaign check (${kind}${slugs.length ? ": " + slugs.join(", ") : ""}): opened All Campaigns in a background tab`);
  return true;
}

// closes it, whatever happened (inside serialized)
async function endVisit(why) {
  const visit = await getVisit();
  if (!visit) return;
  try {
    const tab = await browser.tabs.get(visit.tabId);
    if (await isVisitTab(tab)) await browser.tabs.remove(visit.tabId);
  } catch { /* already gone */ }
  browser.alarms.clear(VISIT_ALARM);
  endedVisitTabId = visit.tabId;
  const answered = !!visit.listed; // a list with campaigns in it
  if (visit.refused && !answered) await blockVisits(); // refused, and no dashboard either
  await browser.storage.local.set({ campaignLastVisit: {
    kind: visit.kind, startedAt: visit.startedAt, endedAt: Date.now(), endedBecause: why, dashboardAnswered: answered,
    rowsFound: visit.rowsFound || 0, rowsClicked: visit.rowsClicked || 0, detailsAnswers: visit.detailsAnswers || 0,
    allowShapes: visit.allowShapes || [], ...(visit.unreadableKeys ? { unreadableDetailsKeys: visit.unreadableKeys } : {}),
    ...(visit.refused ? { refusedOperation: visit.refused } : {}),
  } });
  const { newCampaigns: found } = await browser.storage.local.get("newCampaigns");
  // what this visit was for and could not find out: the popup offers a check by hand
  const asked = visit.games || visit.slugs;
  const next = Object.fromEntries(Object.entries(found || {}).map(([slug, f]) => [slug, asked.includes(slug) ? { ...f, failed: true } : f]));
  await browser.storage.local.set({ campaignVisit: null, newCampaigns: next });
  log("campaign check over:", why);
}

// every tick: a visit that ran too long, leftovers; then whether D or E is due
async function campaignChecks(cfg, list, progress, noReading, found, now) {
  const visit = await getVisit();
  if (visit && now - visit.startedAt >= VISIT_TIMEOUT_MS) await endVisit("timeout");
  else if (visit) { try { await browser.tabs.get(visit.tabId); } catch { await endVisit("the tab is gone"); } }
  const current = await getVisit();
  await sweepVisitTabs(current ? current.tabId : null);
  if (current) return;
  const got = await browser.storage.local.get(["campaignCheckEnabled", "visitState"]);
  if (got.campaignCheckEnabled === false) return;
  const state = got.visitState || {};
  const visits = (state.visits || []).filter((t) => now - t < VISIT_EVERY_MS);
  if ((state.blockedUntil || 0) > now || visits.length >= VISITS_PER_DAY || (await refusedByTwitch())) return;
  const checked = state.checked || {};
  const dated = (slug) => ((cfg.gameWaitUntil || {})[slug] || 0) > now;
  const base = await campaignCtx({ now });
  const open = async (kind, slugs, patch) => {
    if (await startVisit(kind, slugs)) await browser.storage.local.set({ visitState: { ...state, ...patch, visits: [...visits, now] } });
  };
  const stuck = list.find((g) => !g.pinnedChannel && !progress[g.slug] && !dated(g.slug) && inventoryScanning(now) &&
    ((noReading[g.slug] || {}).watchedMs || 0) >= VISIT_NO_READING_MS && now - (checked[g.slug] || 0) >= VISIT_EVERY_MS &&
    judgeEntry(g, { ...base, retired: new Set() }).state === "unknown");
  if (stuck) return open("noReading", [stuck.slug], { checked: { ...checked, [stuck.slug]: now } });
  if (now - (state.dailyAt || 0) < VISIT_EVERY_MS) return;
  if (!list.some((g) => entryFinished(progress[g.slug]) && !dated(g.slug))) return;
  await open("daily", [], { dailyAt: now });
}

// content.js's row counts only ever grow (a restarted content script counts from 0 again)
const rowCounts = (msg, was) => (typeof msg.rowsFound === "number"
  ? { rowsFound: Math.max(was.rowsFound || 0, msg.rowsFound), rowsClicked: Math.max(was.rowsClicked || 0, msg.rowsClicked || 0) } : {});
let endedVisitTabId = null; // the tab of the last check: its counts may be handled after the check is over

// sent at the click itself; only stored, for the check's own tab
async function handleVisitCounts(msg, tab) {
  await serialized(async () => {
    if (!tab) return;
    const visit = await getVisit();
    if (visit && tab.id === visit.tabId) {
      await browser.storage.local.set({ campaignVisit: { ...visit, ...rowCounts(msg, visit) } });
    } else if (tab.id === endedVisitTabId) {
      const { campaignLastVisit: last } = await browser.storage.local.get("campaignLastVisit");
      if (last) await browser.storage.local.set({ campaignLastVisit: { ...last, ...rowCounts(msg, last) } });
    }
  });
}

// content.js on the visit tab, once a second: which game's row to open next
async function handleVisitStep(msg, tab) {
  return serialized(async () => {
    const visit = await getVisit();
    if (!tab || !visit || tab.id !== visit.tabId) return { visit: false };
    Object.assign(visit, rowCounts(msg, visit));
    if (!visit.listed) return { visit: true }; // waiting for the list itself
    const cfg = await browser.storage.local.get(["newCampaigns", "campaignProgress"]);
    const games = visit.games || [...new Set([...visit.slugs, ...Object.keys(cfg.newCampaigns || {})])].slice(0, VISIT_ROWS_MAX);
    const ctx = await campaignCtx();
    const missing = new Set(visit.missing || []);
    const done = async () => { await endVisit("done"); serialized(autoWatchTick).catch(() => {}); return { visit: false }; };
    for (const slug of games) {
      const g = ctx.watchList.find((x) => x.slug === slug);
      if (!g || missing.has(slug)) continue;
      const live = entryCampaigns(g, ctx);
      const want = live.filter((c) => !campaignInfo(c.id, ctx) && !visit.seen.includes(c.id));
      if (!live.length || !want.length) continue;
      await browser.storage.local.set({ campaignVisit: { ...visit, games } });
      return { visit: true, gameId: live[0].gameId, matched: live.some((c) => visit.seen.includes(c.id)) };
    }
    await browser.storage.local.set({ campaignVisit: { ...visit, games } });
    return done();
  });
}

async function handleVisitMissing(msg, tab) {
  return serialized(async () => {
    const visit = await getVisit();
    if (!tab || !visit || tab.id !== visit.tabId) return;
    const ctx = await campaignCtx();
    const gone = (visit.games || []).filter((slug) => { const g = ctx.watchList.find((x) => x.slug === slug); return g && entryCampaigns(g, ctx).some((c) => c.gameId === msg.gameId); });
    log("campaign check: no row (or no answer) for game id", msg.gameId);
    await browser.storage.local.set({ campaignVisit: { ...visit, ...rowCounts(msg, visit), missing: [...(visit.missing || []), ...gone] } });
  });
}

// the popup's button: the user asks for a check of one entry
async function handleCheckCampaigns(msg) {
  await serialized(async () => {
    const { enabled } = await browser.storage.local.get("enabled");
    const { visitState } = await browser.storage.local.get("visitState");
    if (enabled === false || ((visitState && visitState.blockedUntil) || 0) > Date.now() || (await getVisit()) || (await refusedByTwitch())) return;
    await startVisit("manual", [msg.slug]);
  });
}

// the All Campaigns list: what Twitch has right now
async function handleCampaignList(signal, tab) {
  const all = (signal.campaigns || []).filter((c) => c && c.id);
  if (!all.length) return; // an empty or refused answer changes nothing
  await serialized(async () => {
    const now = Date.now();
    const cfg = await browser.storage.local.get(["campaignStore", "campaignProgress"]);
    // the start of a finished record's campaigns, while the list still names them (ended ones are not stored)
    const starts = new Map(all.map((c) => [c.id, c.startAt]));
    const progress = { ...(cfg.campaignProgress || {}) };
    let stamped = false;
    for (const [slug, p] of Object.entries(progress)) {
      const s = ((p && p.campaignIds) || []).map((id) => starts.get(id)).filter((t) => typeof t === "number");
      if (s.length && !(p.campaignStartAt >= Math.max(...s))) { progress[slug] = { ...p, campaignStartAt: Math.max(...s) }; stamped = true; }
    }
    const live = all.filter((c) => (c.status === "ACTIVE" || c.status === "UPCOMING") && !(c.endAt < now)).slice(0, CAMPAIGN_STORE_MAX);
    const byId = Object.fromEntries(live.map(({ id, ...c }) => [id, c]));
    const details = Object.fromEntries(Object.entries((cfg.campaignStore && cfg.campaignStore.details) || {}).filter(([id, d]) => byId[id] && !(d.endAt < now)));
    await browser.storage.local.set({ campaignStore: { at: now, byId, details }, ...(stamped ? { campaignProgress: progress } : {}) });
  });
  await serialized(autoWatchTick); // judge (B) and compare (C) with the new list first
  await serialized(async () => {
    const visit = await getVisit();
    if (!visit || !tab || tab.id !== visit.tabId) return;
    await browser.storage.local.set({ campaignVisit: { ...visit, listed: true } });
    if (visit.kind !== "manual") {
      const { visitState } = await browser.storage.local.get("visitState");
      await browser.storage.local.set({ visitState: { ...(visitState || {}), dailyAt: Date.now() } });
    }
    // something else was refused on this page while the list was on its way: the list is fine, so no block
    if (visit.refused) await endVisit(`Twitch refused ${visit.refused} on the check's page`);
  });
}

async function handleCampaignDetails(signal, tab) {
  if (!signal.id) return;
  if (!signal.details || signal.details.channels === "unknown") await noteDiagShape("campaignDetails", { allow: signal.allowShape, drops: signal.details ? "as expected" : "not as expected" }).catch(() => {});
  if (signal.allowShape && signal.allowShape.isEnabled === false) { // nothing acts on it: only reported
    log("campaign details: allow.isEnabled = false seen (not acted on) for campaign", signal.id);
    await diagFactsUpdate((f) => { f.allowIsEnabledFalseAt = Date.now(); }).catch(() => {});
  }
  await noteVisitAnswer(tab, { allowShape: signal.allowShape });
  await serialized(async () => {
    const cfg = await browser.storage.local.get(["campaignStore", "campaignVisit"]);
    const store = cfg.campaignStore || { at: 0, byId: {}, details: {} };
    if (signal.details) { // a response of another shape never replaces what is known
      const details = Object.fromEntries(Object.entries({ ...store.details, [signal.id]: signal.details }).slice(-CAMPAIGN_STORE_MAX));
      await browser.storage.local.set({ campaignStore: { ...store, details } });
    }
    const visit = cfg.campaignVisit;
    if (visit && tab && tab.id === visit.tabId && !visit.seen.includes(signal.id)) {
      await browser.storage.local.set({ campaignVisit: { ...visit, seen: [...visit.seen, signal.id] } });
    }
  });
  serialized(autoWatchTick).catch(() => {});
}

// what the visit tab's details answers looked like, for the diagnostics
async function noteVisitAnswer(tab, { allowShape, unreadableKeys }) {
  await serialized(async () => {
    const visit = await getVisit();
    if (!visit || !tab || tab.id !== visit.tabId) return;
    const shapes = visit.allowShapes || [];
    if (allowShape && shapes.length < 5 && !shapes.some((s) => JSON.stringify(s) === JSON.stringify(allowShape))) shapes.push(allowShape);
    await browser.storage.local.set({ campaignVisit: { ...visit, detailsAnswers: (visit.detailsAnswers || 0) + 1, allowShapes: shapes, ...(unreadableKeys ? { unreadableKeys } : {}) } });
  });
}

async function blockVisits() {
  const { visitState } = await browser.storage.local.get("visitState");
  await browser.storage.local.set({ visitState: { ...(visitState || {}), blockedUntil: Date.now() + VISIT_EVERY_MS } });
  log("no campaign checks for 24 h");
}

// Twitch refused `op` in `tab` while a check was open (called after the refusal has been counted). A flagged or warned
// session, or a refused list / details of the check's own page: close, no checks for a day, no retry. Another operation
// on that page: close without the block, once it is clear the list itself answers. Another tab's refusal: nothing
// (the Inventory tab gets short ones that recover by themselves).
async function visitOnRefusal(op, tab) {
  await serialized(async () => {
    const visit = await getVisit();
    if (!visit) return;
    const own = !!tab && tab.id === visit.tabId;
    if ((await refusedByTwitch()) || (own && (op === "ViewerDropsDashboard" || op === "DropCampaignDetails"))) {
      await blockVisits();
      await endVisit(`Twitch refused ${op} (integrity) - no campaign checks for 24 h`);
    } else if (own) {
      await browser.storage.local.set({ campaignVisit: { ...visit, refused: op } });
      if (visit.listed) await endVisit(`Twitch refused ${op} on the check's page`);
    }
  });
}

// The USER edited an entry's start date (popup.js writes startDateEdit together with the date; nothing else ever writes it).
// Rounds are scheduled, moved, cancelled and (for a date already past) started HERE, whether or not the extension is on: the
// scheduler (and with it roundPrelude) does not run while it is off, and auto-off switches it off exactly when everything is
// done - the usual moment to set the next date. The scheduler pass after the switch is turned on starts a scheduled round
// whose date has passed (roundPrelude).
// Only this edit record counts, never a change of gameWaitUntil itself: the extension rewrites that map too (a renamed slug
// moves its date), and with Firefox 66+ the onChanged event of such a write can arrive after set() resolved - after any
// flag we could have raised around it - and would look like a newly set date.
async function handleStartDateEdit(edit) {
  if (!edit || typeof edit !== "object") return;
  await serialized(async () => {
    const cfg = await browser.storage.local.get(["watchList", "gameWaitUntil", "campaignProgress", "roundState", "retiredCampaignIds", "noReading"]);
    const list = cfg.watchList || [];
    // the entry the edit was made on: by its slug, or - if it was renamed since the popup drew it - by its name
    const entry = list.find((g) => g.slug === edit.slug) || (edit.input ? list.find((g) => g.input === edit.input) : null);
    if (!entry) return;
    const slug = entry.slug;
    const w = Number(edit.ts) || 0;
    const maps = { progress: { ...(cfg.campaignProgress || {}) }, rounds: { ...(cfg.roundState || {}) }, retired: { ...(cfg.retiredCampaignIds || {}) } };
    const gameWaitUntil = { ...(cfg.gameWaitUntil || {}) };
    let dateMoved = false;
    if (edit.slug !== slug && !list.some((g) => g.slug === edit.slug)) { // a stale slug: the date belongs to the renamed entry
      if (edit.slug in gameWaitUntil) { delete gameWaitUntil[edit.slug]; dateMoved = true; } // a leftover key goes either way
      const stored = gameWaitUntil[slug] || 0;
      // the popup was drawn before the rename and shows the value the entry has now: not a change (popup.js already writes
      // no edit then; this is the same check where the rename is known)
      if (w === stored && (Number(edit.was) || 0) === w) {
        if (dateMoved) await browser.storage.local.set({ gameWaitUntil });
        return;
      }
      if (w) gameWaitUntil[slug] = w; else delete gameWaitUntil[slug];
      dateMoved = true;
    }
    const now = Date.now();
    const p = maps.progress[slug];
    const r = maps.rounds[slug];
    let changed = false;
    if (cfg.noReading && cfg.noReading[slug]) { // the user's own edit: the no-reading count starts again
      const noReading = { ...cfg.noReading };
      delete noReading[slug];
      await browser.storage.local.set({ noReading });
    }
    if (!entryRoundable(p)) { // nothing finished: no round to schedule; a scheduled one has nothing to retire any more
      if (r && r.scheduledFor) { maps.rounds[slug] = { ...r, scheduledFor: null }; changed = true; }
    } else if (!w) { // cleared before it was reached: the finished state stands
      if (r && r.scheduledFor) {
        maps.rounds[slug] = { ...r, scheduledFor: null }; changed = true;
        log(slug, "start date cleared before it was reached - no new round, the entry stays finished");
      }
    } else if (w > now) { // a future date (new or moved): the round starts when it is reached
      if (!r || r.scheduledFor !== w) {
        maps.rounds[slug] = { ...(r || {}), retiredNames: (r && r.retiredNames) || {}, scheduledFor: w }; changed = true;
        log(slug, `finished and a start date was set (${new Date(w).toISOString()}) - a new round starts then; until then nothing changes`);
      }
    } else { // a date already past
      changed = startRound(maps, slug, now, "a past start date was set") || changed;
    }
    if (changed || dateMoved) {
      await browser.storage.local.set({ ...(dateMoved ? { gameWaitUntil } : {}), campaignProgress: maps.progress, roundState: maps.rounds, retiredCampaignIds: maps.retired });
    }
  });
}

// A game whose slug Twitch did not know is blocked for a while (invalidSlugs: slug -> retry-after
// time). That is WAITING, not done: it is not eligible, but it must never count toward "everything
// is finished" (finishAllDone + auto-off would switch the extension off for good).
const isGameBlocked = (slug, invalidSlugs) => !!invalidSlugs && !Array.isArray(invalidSlugs) && (invalidSlugs[slug] || 0) > Date.now();

// True only when we have a reasonably fresh /drops/campaigns snapshot that
// positively shows NO open campaign for this game - never on missing or
// stale data (fail open), and never overriding a per-game campaign
// annotation that already says one is open.
function lacksOpenCampaign(game, openCampaigns) {
  // a pinned channel is trusted to be worth watching by virtue of being
  // pinned - never gated on the /drops/campaigns snapshot, which has no way
  // to know in advance what game an unresolved (or just-switched) pinned
  // channel is even playing
  if (game.pinnedChannel) return false;
  if (!openCampaigns || !openCampaigns.bySlug || !openCampaigns.fetchedAt) return false;
  // an empty snapshot is a failed/partial capture, not "Twitch has no
  // campaigns" - a real one always lists 100+ - so don't act on it
  if (Object.keys(openCampaigns.bySlug).length === 0) return false;
  if (Date.now() - openCampaigns.fetchedAt > OPEN_CAMPAIGNS_MAX_AGE_MS) return false;
  if (game.campaign && game.campaign.open) return false;
  const entry = openCampaigns.bySlug[game.slug];
  if (entry && entry.active) return false;
  return true;
}

async function tabExists(tabId) {
  if (!tabId) return false;
  try { await browser.tabs.get(tabId); return true; } catch { return false; }
}

// closes (if open) and removes the tab tracked for one game - mutates the
// passed-in watchTabs object in place, caller is responsible for persisting it
async function closeWatchTab(watchTabs, slug) {
  const tabId = watchTabs[slug];
  if (tabId) {
    try { await browser.tabs.remove(tabId); } catch { /* already closed by the user */ }
  }
  delete watchTabs[slug];
}

// list-order (default): original priority order, with any game currently in
// its "nobody live" cooldown pushed to the back.
// expiry: soonest-expiring-first among games with a known expiry date;
// unknown-expiry games fall back to list order and sort after the known
// ones - never guessed. The expiry date is Twitch's own campaign endAt
// (from the open-campaigns snapshot, known for every game that has an open
// campaign) when available, otherwise the inventory card's parsed "End
// Date" as a fallback.
function orderByPriority(games, mode, campaignProgress, emptyUntil) {
  const now = Date.now();
  const tagged = games.map((g, i) => ({
    g, i, cooling: (emptyUntil[g.slug] || 0) > now,
  }));

  if (mode === "expiry") {
    const withExpiry = tagged.map((x) => {
      const p = campaignProgress[x.g.slug];
      const fromCampaign = x.g.campaign && typeof x.g.campaign.endAt === "number" ? x.g.campaign.endAt : null;
      const fromInventory = p && typeof p.expiresAt === "number" ? p.expiresAt : null;
      const expiresAt = fromCampaign != null ? fromCampaign : fromInventory;
      return { ...x, expiresAt };
    });
    const known = withExpiry.filter((x) => x.expiresAt != null && !x.cooling)
      .sort((a, b) => a.expiresAt - b.expiresAt);
    const unknown = withExpiry.filter((x) => x.expiresAt == null && !x.cooling)
      .sort((a, b) => a.i - b.i);
    const cooling = withExpiry.filter((x) => x.cooling).sort((a, b) => a.i - b.i);
    return [...known, ...unknown, ...cooling].map((x) => x.g);
  }

  const active = tagged.filter((x) => !x.cooling).sort((a, b) => a.i - b.i);
  const cooling = tagged.filter((x) => x.cooling).sort((a, b) => a.i - b.i);
  return [...active, ...cooling].map((x) => x.g);
}

async function teardownAllWatch(reason) {
  const cfg = await browser.storage.local.get(["watchTabs", "watchPhase"]);
  const watchTabs = cfg.watchTabs || {};
  for (const tabId of Object.values(watchTabs)) {
    try { await browser.tabs.remove(tabId); } catch { /* already closed */ }
  }
  if (cfg.watchPhase !== "idle") {
    await browser.storage.local.set({ watchTabs: {}, watchPhase: "idle", watchMeta: {}, dropSignals: {}, idlePinned: {}, slotChangeAt: {} });
  }
  log("auto-watch idle:", reason);
  await refreshBadge();
}

async function finishAllDone() {
  const cfg = await browser.storage.local.get(["watchPhase", "watchTabs"]);
  if (cfg.watchPhase === "all-done") return; // already handled
  const watchTabs = cfg.watchTabs || {};
  log("every tracked game is finished (nothing left that watching can earn) - closing all watch tabs");
  for (const tabId of Object.values(watchTabs)) {
    try { await browser.tabs.remove(tabId); } catch { /* already closed */ }
  }
  await browser.storage.local.set({ watchTabs: {}, watchPhase: "all-done", watchMeta: {}, dropSignals: {}, idlePinned: {}, slotChangeAt: {} });
  await refreshBadge();
  // if the user asked for it, switch the whole extension off now that every
  // tracked game is collected - nothing more for it to do until they change
  // the list (see checkAutoOff)
  await checkAutoOff();
}

// At most this many pinned tabs that hold no quota slot (offline, or live but
// waiting for a slot) stay open; offline entries beyond it wait without a tab
const OFFLINE_PINNED_TAB_CAP = 5;
// Flapping protection for slot swaps: a pinned channel must have been live for this
// long, in an unbroken run of live reports, before it may swap another entry out; and
// an entry that was just swapped out - or that just took a slot - is left alone by
// swaps for the cooldown (a channel going offline still frees its slot at once).
const SWAP_MIN_LIVE_MS = 2 * 60 * 1000;
const SWAP_COOLDOWN_MS = 10 * 60 * 1000;

// the core scheduler - not self-serializing, callers must go through
// serialized(autoWatchTick)
async function autoWatchTick() {
  const cfg = await browser.storage.local.get([
    "enabled", "autoWatchEnabled", "watchList", "invalidSlugs", "campaignProgress",
    "watchTabs", "tabQuota", "priorityMode", "emptyUntil", "watchMeta", "dropSignals",
    "gameWaitUntil", "openCampaigns", "pinnedLive", "idlePinned", "slotChangeAt", "inventoryCampaigns", "blockedChannels",
    "roundState", "retiredCampaignIds", "pinnedNoDrops", "gameSlugMap", "noReading",
  ]);
  if (cfg.enabled === false || !cfg.autoWatchEnabled) return;

  // blocked channels are kept until their time is up - and then dropped (they only ever accumulated)
  if (cfg.blockedChannels) {
    const nowMs = Date.now();
    const pruned = {};
    for (const [slug, byName] of Object.entries(cfg.blockedChannels)) {
      const live = Object.fromEntries(Object.entries(byName || {}).filter(([, until]) => until > nowMs));
      if (Object.keys(live).length) pruned[slug] = live;
    }
    if (JSON.stringify(pruned) !== JSON.stringify(cfg.blockedChannels)) await browser.storage.local.set({ blockedChannels: pruned });
  }

  const list = cfg.watchList || [];
  if (list.length === 0) {
    await teardownAllWatch("no games in list");
    return;
  }

  await sweepStaleWatchLeftovers();
  await sweepStalePinnedHeartbeats();
  await sweepStuckPinnedTabs();

  const invalidSlugs = cfg.invalidSlugs || [];
  const roundMaps = await roundPrelude(cfg, list, Date.now());
  const foundNew = await campaignPrelude(cfg, list, roundMaps, Date.now());
  const campaignProgress = roundMaps.progress;
  const rounds = roundMaps.rounds;
  const emptyUntil = cfg.emptyUntil || {};
  const gameWaitUntil = cfg.gameWaitUntil || {};
  const quota = Math.max(1, cfg.tabQuota || DEFAULT_TAB_QUOTA);
  const priorityMode = cfg.priorityMode === "expiry" ? "expiry" : "list-order";
  let watchTabs = { ...(cfg.watchTabs || {}) };
  let watchMeta = { ...(cfg.watchMeta || {}) };
  let dropSignals = { ...(cfg.dropSignals || {}) };

  const now = Date.now();
  const noReading = await readingPrelude(cfg, list, campaignProgress, rounds, now);
  await campaignChecks(cfg, list, campaignProgress, noReading, foundNew, now);
  // waiting, not done: every watch tier earned but not claimed yet, or paused for lack of any reading (0.6.32)
  const onHold = (slug) => waitingToClaim(campaignProgress[slug]) || noReadingPaused(noReading[slug], now);
  const eligible = list.filter((g) =>
    !isGameDone(g.slug, campaignProgress) &&
    !onHold(g.slug) &&
    !isGameBlocked(g.slug, invalidSlugs) &&
    !((gameWaitUntil[g.slug] || 0) > now) &&
    !roundParked(rounds, g.slug, now) &&
    !lacksOpenCampaign(g, cfg.openCampaigns)
  );

  if (eligible.length === 0) {
    // nothing to watch right now - but this can be purely "every game is
    // waiting on a start date / has no open campaign yet", which is not the
    // same as "all done". Only call it done when at least one game is
    // genuinely finished/expired and none are merely waiting.
    const anyWaiting = list.some((g) =>
      onHold(g.slug) || (gameWaitUntil[g.slug] || 0) > now || roundParked(rounds, g.slug, now) || lacksOpenCampaign(g, cfg.openCampaigns) || isGameBlocked(g.slug, invalidSlugs)
    );
    if (anyWaiting) {
      await teardownAllWatch("all games waiting on a start date / open campaign / slug retry / claim / progress reading");
    } else {
      await finishAllDone();
    }
    return;
  }

  // drop tabs for games that are no longer eligible (done, invalid, or
  // removed from the list) - every other game's tab is untouched
  const eligibleSlugs = new Set(eligible.map((g) => g.slug));
  for (const slug of Object.keys(watchTabs)) {
    if (!eligibleSlugs.has(slug)) {
      await closeWatchTab(watchTabs, slug);
      delete watchMeta[slug];
      delete dropSignals[slug];
    }
  }

  // drop bookkeeping for tabs the user closed manually
  for (const slug of Object.keys(watchTabs)) {
    if (!(await tabExists(watchTabs[slug]))) { delete watchTabs[slug]; delete watchMeta[slug]; delete dropSignals[slug]; }
  }

  // A pinned channel that is matched to a campaign but streams another game earns
  // nothing right now: its tab stays (that is how it notices the channel coming
  // back, like an offline one waiting to go live) but it is not "watching", so it
  // does not hold a quota slot - the next queued entry may use it. When the
  // channel is back on the campaign's game it counts again; the tabs open at that
  // moment are not closed to make room, so the total may briefly exceed the quota.
  const parked = new Set(eligible.filter((g) => entryPlaysWrongGame(g, campaignProgress[g.slug])).map((g) => g.slug));
  // An unmatched pinned channel playing a game with no open campaign at all (positively shown by
  // fresh data - see entryPlaysNoDropsGame; no data = it stays watched) is parked the same way.
  const noDrops = new Set(eligible
    .filter((g) => entryPlaysNoDropsGame(g, campaignProgress[g.slug], { inventoryCampaigns: cfg.inventoryCampaigns, openCampaigns: cfg.openCampaigns, now, maxAgeMs: OPEN_CAMPAIGNS_MAX_AGE_MS }))
    .map((g) => g.slug));
  for (const slug of noDrops) {
    parked.add(slug);
    const g = eligible.find((x) => x.slug === slug);
    logOnChange(`pinned-slot:${slug}`, "no-drops-game", "pinned channel", g.channel, `is playing ${g.pinnedGameName || entryGameSlug(g)}, which has no open drops campaign, and is not matched to one - its tab stays open but holds no quota slot`);
  }

  const ordered = orderByPriority(eligible, priorityMode, campaignProgress, emptyUntil);
  const rank = new Map(ordered.map((g, i) => [g.slug, i]));

  // An OFFLINE pinned channel is not earning either: the same - its tab stays,
  // it holds no quota slot (`idlePinned`: slug -> true), at most
  // OFFLINE_PINNED_TAB_CAP such tabs; the rest of the offline entries wait without
  // a tab (no checking at all) until a place in the cap frees up. What the page
  // says comes from pinnedLive (written by handlePinnedChannelStatus; trusted only
  // for the tab it came from - a closed tab's "offline" record still marks an
  // entry as known offline).
  const pinnedLive = cfg.pinnedLive || {};
  const idlePinned = { ...(cfg.idlePinned || {}) };
  const pinnedStateOf = (g) => {
    const rec = g.pinnedChannel && pinnedLive[g.slug];
    if (!rec) return null;
    if (watchTabs[g.slug] != null) return rec.tabId === watchTabs[g.slug] ? rec.state : null;
    return rec.state === "offline" ? "offline" : null;
  };
  for (const slug of Object.keys(idlePinned)) {
    if (watchTabs[slug] == null || !eligibleSlugs.has(slug)) delete idlePinned[slug];
  }
  // 3. a pinned channel that went offline stops holding its slot (the slot goes to the next queued entry below)
  for (const g of ordered) {
    if (!g.pinnedChannel || watchTabs[g.slug] == null || idlePinned[g.slug] || pinnedStateOf(g) !== "offline") continue;
    idlePinned[g.slug] = true;
    logOnChange(`pinned-slot:${g.slug}`, "idle-offline", "pinned channel", g.channel, "is offline - its tab stays open but no longer holds a quota slot");
  }
  const countedTabs = () => Object.keys(watchTabs).filter((k) => !parked.has(k) && !idlePinned[k]);
  // 2. a live pinned channel waiting without a slot: a free slot, else a swap with the lowest-ranked
  // entry being watched - but only if the pinned one outranks it (the current priority mode decides),
  // has been live without a break for SWAP_MIN_LIVE_MS, and neither side changed slots in the last
  // SWAP_COOLDOWN_MS (no flapping back and forth)
  const slotChangeAt = {};
  for (const [slug, at] of Object.entries(cfg.slotChangeAt || {})) if (now - at < SWAP_COOLDOWN_MS) slotChangeAt[slug] = at;
  const recentlyChanged = (slug) => slotChangeAt[slug] != null;
  for (const g of ordered) {
    if (!idlePinned[g.slug] || watchTabs[g.slug] == null || noDrops.has(g.slug) || !["live", "unknown"].includes(pinnedStateOf(g))) continue;
    const counted = countedTabs();
    if (counted.length < quota) {
      delete idlePinned[g.slug];
      slotChangeAt[g.slug] = now;
      log("pinned channel", g.channel, "went live - takes a free quota slot", `(${counted.length + 1}/${quota})`);
      continue;
    }
    const waitLog = (state, why) => logOnChange(`pinned-slot:${g.slug}`, state, "pinned channel", g.channel, `went live but waits for a slot (${priorityMode}): ${why} - its tab stays open without a slot`);
    const liveSince = (pinnedLive[g.slug] && pinnedLive[g.slug].liveSince) || now;
    if (now - liveSince < SWAP_MIN_LIVE_MS) { waitLog("wait-live-time", `live for only ${Math.round((now - liveSince) / 1000)} s of the ${SWAP_MIN_LIVE_MS / 1000} s needed before it may swap anything`); continue; }
    if (recentlyChanged(g.slug)) { waitLog("wait-recent", "it changed slots less than 10 minutes ago"); continue; }
    const victims = counted.filter((k) => !recentlyChanged(k));
    if (victims.length === 0) { waitLog("wait-no-victim", "every entry being watched changed slots less than 10 minutes ago"); continue; }
    const lowest = victims.reduce((x, y) => ((rank.get(x) ?? Infinity) >= (rank.get(y) ?? Infinity) ? x : y));
    if ((rank.get(g.slug) ?? Infinity) < (rank.get(lowest) ?? Infinity)) {
      await closeWatchTab(watchTabs, lowest);
      delete watchMeta[lowest];
      delete dropSignals[lowest];
      delete idlePinned[g.slug];
      slotChangeAt[g.slug] = now;
      slotChangeAt[lowest] = now;
      log(`slot swap (${priorityMode}): pinned channel ${g.channel} went live and ranks above ${lowest} (#${rank.get(g.slug) + 1} vs #${rank.get(lowest) + 1} of ${ordered.length}) - closed the tab of ${lowest}, ${g.channel} takes its slot`);
    } else {
      waitLog("wait-rank", "it ranks below every entry that may be swapped");
    }
  }
  // the cap: only the highest-ranked idle tabs stay; the others close and wait without a tab
  const nonQuota = (slug) => !!idlePinned[slug] || noDrops.has(slug); // tabs that hold no slot and count toward the cap
  const idleTabs = ordered.filter((g) => nonQuota(g.slug) && watchTabs[g.slug] != null);
  for (const g of idleTabs.slice(OFFLINE_PINNED_TAB_CAP)) {
    await closeWatchTab(watchTabs, g.slug);
    delete watchMeta[g.slug];
    delete dropSignals[g.slug];
    delete idlePinned[g.slug];
    logOnChange(`pinned-slot:${g.slug}`, "over-cap", "pinned channel", g.channel, `: more than ${OFFLINE_PINNED_TAB_CAP} pinned tabs are waiting without a slot - closed its tab, it waits without one (not checked) until a place frees up`);
  }

  // fill remaining quota with the next-priority eligible games not already watched
  let openCount = countedTabs().length;
  let idleCount = Object.keys(watchTabs).filter((k) => nonQuota(k)).length;
  for (const game of ordered) {
    if (watchTabs[game.slug]) continue; // already has a tab
    const knownOffline = game.pinnedChannel && pinnedStateOf(game) === "offline"; // no tab, last seen offline
    const isParked = parked.has(game.slug);
    if (knownOffline || noDrops.has(game.slug)) {
      if (idleCount >= OFFLINE_PINNED_TAB_CAP) continue; // waits without a tab: no extra checking
    } else if (!isParked && openCount >= quota) continue;

    const url = game.pinnedChannel ? channelUrl(game.channel) : directoryUrl(game.slug);
    const tab = await createWatchTab({ url, active: false, pinned: true });
    if (!tab) break; // no verified watch window right now: the rest waits for the next tick
    await browser.tabs.update(tab.id, { active: false, muted: true });
    watchTabs[game.slug] = tab.id;
    if (knownOffline) {
      idlePinned[game.slug] = true;
      idleCount++;
    } else if (noDrops.has(game.slug)) idleCount++;
    else if (!isParked) openCount++;
    log("opened watch tab for", game.slug, `tab=${tab.id}`, knownOffline ? `(last seen offline - not counted, ${idleCount}/${OFFLINE_PINNED_TAB_CAP} waiting)` : isParked ? "(on another game than its campaign - not counted)" : `(${openCount}/${quota})`);

    if (game.pinnedChannel) {
      // the destination channel is already known (no directory pick to wait
      // on) - go straight to tracking it, same shape handleDirectoryPicked
      // uses for a freshly-picked channel
      watchMeta[game.slug] = { channel: game.channel, tabId: tab.id, watchStartedAt: Date.now() };
      // fire-and-forget - never block opening the tab on this (see
      // flashTabToStartPlayback's top comment for why a fresh tab needs it)
      (async () => {
        const { id: wwId } = await getOrCreateWatchWindow();
        if (wwId == null) return;
        try {
          const liveTab = await browser.tabs.get(tab.id);
          if (liveTab.windowId === wwId) await flashTabToStartPlayback(tab.id);
        } catch {
          // tab already gone
        }
      })();
    }
  }

  // a tab that is gone (closed by the user, discarded, swapped out) takes its verify baseline and signals
  // with it: reopening the same channel must not be judged against the old tab's baseline
  for (const k of Object.keys(watchMeta)) if (watchTabs[k] == null || (watchMeta[k] && watchMeta[k].tabId != null && watchMeta[k].tabId !== watchTabs[k])) delete watchMeta[k];
  for (const k of Object.keys(dropSignals)) if (watchTabs[k] == null) delete dropSignals[k];
  await browser.storage.local.set({ watchTabs, watchPhase: "watching", watchMeta, dropSignals, idlePinned, slotChangeAt, pinnedNoDrops: Object.fromEntries([...noDrops].map((k) => [k, true])) });
  await refreshBadge();
}

async function handleDirectoryInvalid(slug, actualPathname, actualHref) {
  if (await applyFallbackSlug(slug)) return;
  return serialized(async () => {
    const cfg = await browser.storage.local.get(["invalidSlugs", "watchTabs"]);
    // invalidSlugs is slug -> retry-after timestamp (was a permanent array
    // until INVALID_SLUG_RETRY_MS was added - see its comment); tolerate
    // old array-shaped data left over from before that change by just
    // ignoring it rather than crashing on it.
    const prevInvalidSlugs = cfg.invalidSlugs;
    const invalidSlugs = { ...(prevInvalidSlugs && !Array.isArray(prevInvalidSlugs) ? prevInvalidSlugs : {}) };
    invalidSlugs[slug] = Date.now() + INVALID_SLUG_RETRY_MS;
    const watchTabs = { ...(cfg.watchTabs || {}) };
    await closeWatchTab(watchTabs, slug);
    await browser.storage.local.set({ invalidSlugs, watchTabs });
    log(
      "slug looks invalid (directory redirected away), retrying automatically in",
      Math.round(INVALID_SLUG_RETRY_MS / 60000), "min:", slug,
      "- landed on", actualPathname || "(unknown)", actualHref ? `(${actualHref})` : ""
    );
    await autoWatchTick();
  });
}

async function handleDirectoryEmpty(slug) {
  return serialized(async () => {
    const cfg = await browser.storage.local.get(["watchTabs", "emptyUntil"]);
    const watchTabs = { ...(cfg.watchTabs || {}) };
    await closeWatchTab(watchTabs, slug);
    const emptyUntil = { ...(cfg.emptyUntil || {}) };
    emptyUntil[slug] = Date.now() + EMPTY_COOLDOWN_MS;
    await browser.storage.local.set({ watchTabs, emptyUntil });
    log("no live channels for", slug, "- freed its slot for", Math.round(EMPTY_COOLDOWN_MS / 60000), "min");
    await autoWatchTick();
  });
}

// ============================================================================
// slug resolution via Twitch search  (permanent fix for "wrong guessed slug")
// ============================================================================
// content.js's directory-page check found a slug that renders a blank
// unknown-category page (no redirect, no <h1>/title - see
// looksLikeUnknownCategory). Rather than just parking it, look up the real
// directory slug from Twitch's own search results: content.js scrapes the
// `a[data-a-target="search-result-category"]` link (a stable selector, and
// its href carries the canonical slug even when the game's display name no
// longer matches it) on the /search page and posts `searchCategoryResult`.
// On success the watch-list slug is corrected in place and cached in
// `gameSlugMap` so it's a one-time cost per game; on failure it falls back
// to the normal invalid-slug retry cooldown.

// normalizeGameName(term) -> resolve(slug) for an in-flight search lookup
const pendingSlugResolves = new Map();

function handleSearchCategoryResult(msg) {
  if (!msg || !msg.term || !msg.slug) return;
  const resolver = pendingSlugResolves.get(normalizeGameName(msg.term));
  if (resolver) resolver(msg.slug);
}

async function handleDirectoryUnknownCategory(msg) {
  const badSlug = msg.slug;
  if (!badSlug || (await applyFallbackSlug(badSlug))) return;

  // park the dud slug briefly so autoWatchTick doesn't reopen its tab while
  // the search runs (extended to the full retry window, or cleared, below)
  await serialized(async () => {
    const cfg = await browser.storage.local.get(["invalidSlugs", "watchTabs"]);
    const invalidSlugs = { ...(cfg.invalidSlugs && !Array.isArray(cfg.invalidSlugs) ? cfg.invalidSlugs : {}) };
    invalidSlugs[badSlug] = Date.now() + 3 * 60 * 1000;
    const watchTabs = { ...(cfg.watchTabs || {}) };
    await closeWatchTab(watchTabs, badSlug);
    await browser.storage.local.set({ invalidSlugs, watchTabs });
  });
  await serialized(autoWatchTick);

  let gameName = msg.gameName;
  if (!gameName) {
    const { watchList } = await browser.storage.local.get("watchList");
    const g = (watchList || []).find((x) => x.slug === badSlug);
    gameName = g && (g.displayName || g.input);
  }
  if (!gameName) {
    log("unknown category for", badSlug, "- no game name to search with, leaving it parked");
    return;
  }

  const key = normalizeGameName(gameName);
  let searchTab = null;
  const found = await new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), 25_000);
    pendingSlugResolves.set(key, (slug) => { clearTimeout(timer); resolve(slug); });
    createWatchTab({ url: searchUrl(gameName), active: false, pinned: true })
      .then((t) => { if (!t) { clearTimeout(timer); resolve(null); } else searchTab = t; })
      .catch((e) => { clearTimeout(timer); log("slug-resolve: could not open search tab:", e); resolve(null); });
  });
  pendingSlugResolves.delete(key);
  if (searchTab) { try { await browser.tabs.remove(searchTab.id); } catch { /* gone */ } }

  if (found && found !== badSlug) {
    log("resolved real category slug for", JSON.stringify(gameName), ":", badSlug, "->", found);
    await applyResolvedSlug(badSlug, found);
  } else {
    log("search could not resolve a real slug for", JSON.stringify(gameName), "- keeping", badSlug, "parked for the normal retry window");
    await handleDirectoryInvalid(badSlug, "(unknown category; search resolution failed)", null);
  }
}

// Move the per-slug state of entries whose slug changes (moves: [[from, to], ...]); returns what to write. Must run inside
// serialized(). If the new slug already has state, ITS state wins (it is the live one) - except what only ever grows and is
// safe to unite: the retired campaign ids and the retired reward names of its round. The old key is gone afterwards. The
// watch tab of the old slug is closed and its transient records dropped (its page is the old slug's directory): the next
// scheduler pass opens one tab under the new slug, so none is orphaned or opened twice.
const SLUG_STATE_MAPS = ["gameWaitUntil", "campaignProgress", "blockedChannels", "slotChangeAt", "pinnedNoDrops", "noReading", "ignoredCampaigns", "reopenedCampaigns", "newCampaigns"];
const SLUG_RESET_MAPS = ["invalidSlugs", "emptyUntil"]; // about the OLD slug's directory page: dropped, the new slug starts fresh (as applyResolvedSlug does)
const SLUG_TAB_MAPS = ["watchTabs", "watchMeta", "dropSignals", "idlePinned"];
async function moveSlugState(moves) {
  const cfg = await browser.storage.local.get([...SLUG_STATE_MAPS, ...SLUG_RESET_MAPS, ...SLUG_TAB_MAPS, "roundState", "retiredCampaignIds"]);
  const out = {};
  const plain = (v) => (v && typeof v === "object" && !Array.isArray(v) ? { ...v } : {});
  for (const k of [...SLUG_STATE_MAPS, ...SLUG_RESET_MAPS, ...SLUG_TAB_MAPS, "roundState", "retiredCampaignIds"]) out[k] = plain(cfg[k]);
  for (const [from, to] of moves) {
    if (from === to) continue;
    const tabId = out.watchTabs[from];
    if (tabId) { try { await browser.tabs.remove(tabId); } catch { /* already closed */ } }
    for (const k of SLUG_TAB_MAPS) delete out[k][from];
    for (const k of SLUG_RESET_MAPS) { delete out[k][from]; delete out[k][to]; }
    for (const k of SLUG_STATE_MAPS) {
      if (!(from in out[k])) continue;
      if (!(to in out[k])) out[k][to] = out[k][from];
      delete out[k][from];
    }
    if (out.retiredCampaignIds[from] || out.retiredCampaignIds[to]) {
      out.retiredCampaignIds[to] = [...new Set([...(out.retiredCampaignIds[to] || []), ...(out.retiredCampaignIds[from] || [])])].slice(-RETIRED_IDS_MAX);
    }
    delete out.retiredCampaignIds[from];
    const a = out.roundState[from];
    const b = out.roundState[to];
    if (a && b) {
      const names = { ...(b.retiredNames || {}) };
      for (const [n, c] of Object.entries(a.retiredNames || {})) names[n] = (names[n] || 0) + c;
      out.roundState[to] = { ...b, retiredNames: names, namesUnknown: !!(a.namesUnknown || b.namesUnknown) };
    } else if (a) out.roundState[to] = a;
    delete out.roundState[from];
    log(from, `resolved to ${to}: its progress, start date, round, retired campaigns and tab were moved${a && b ? " (the new slug already had state: its own state wins, retired campaigns united)" : ""}`);
  }
  return out;
}

// a known replacement for a slug whose directory page proved invalid (SLUG_FALLBACKS)
async function applyFallbackSlug(slug) {
  const good = SLUG_FALLBACKS[slug];
  if (!good) return false;
  const { watchList } = await browser.storage.local.get("watchList");
  if (!(watchList || []).some((g) => !g.pinnedChannel && g.slug === slug)) return false;
  log("the directory page of", slug, "is invalid - using the known slug", good);
  await applyResolvedSlug(slug, good);
  return true;
}

// Learn the real slug from the Inventory GQL's game.slug, matched by game id, ONLY for an entry whose slug is known
// to be invalid. A slug already replaced once is never taken back.
async function learnSlugsFromInventory(campaigns) {
  const cfg = await browser.storage.local.get(["watchList", "invalidSlugs", "openCampaigns", "gameIdMap", "replacedSlugs"]);
  const invalid = cfg.invalidSlugs && !Array.isArray(cfg.invalidSlugs) ? cfg.invalidSlugs : {};
  const bad = (slug) => (invalid[slug] || 0) > Date.now();
  for (const g of cfg.watchList || []) {
    if (g.pinnedChannel || !bad(g.slug)) continue;
    const open = cfg.openCampaigns && cfg.openCampaigns.bySlug && cfg.openCampaigns.bySlug[g.slug];
    const ids = [g.gameId || (open && open.gameId)].filter(Boolean).map(String);
    if (!ids.length) ids.push(...Object.entries(cfg.gameIdMap || {}).filter(([, name]) => toSlug(name) === g.slug).map(([id]) => id));
    const found = campaigns.find((c) => c.gameSlug && ids.includes(c.gameId) && c.gameSlug !== g.slug && !bad(c.gameSlug) && !(cfg.replacedSlugs || {})[c.gameSlug]);
    if (!found) continue;
    log("the Inventory GQL gives the real slug of", g.slug, "->", found.gameSlug);
    await applyResolvedSlug(g.slug, found.gameSlug, found.gameId);
  }
}

// swap a wrong slug for the resolved one everywhere it's keyed, cache it in
// gameSlugMap so future openCampaigns snapshots get it right first time, and
// re-run the scheduler so the directory tab reopens with the correct slug.
async function applyResolvedSlug(badSlug, goodSlug, gameId) {
  await serialized(async () => {
    const cfg = await browser.storage.local.get(["watchList", "gameSlugMap", "watchTabs", "openCampaigns", "replacedSlugs"]);
    const list = cfg.watchList || [];
    // an entry that already has the right slug keeps its place; the renamed one would be its double
    const hasGood = list.some((g) => g.slug === goodSlug);
    const watchList = list
      .filter((g) => !(hasGood && g.slug === badSlug))
      .map((g) => (g.slug === badSlug ? { ...g, slug: goodSlug } : g));

    const bySlug = cfg.openCampaigns && cfg.openCampaigns.bySlug;
    const ocEntry = bySlug && (bySlug[badSlug] || bySlug[goodSlug]);
    const gid = gameId || (ocEntry && ocEntry.gameId) || (list.find((g) => g.slug === badSlug || g.slug === goodSlug) || {}).gameId;
    const gameSlugMap = { ...(cfg.gameSlugMap || {}) };
    if (gid) gameSlugMap[gid] = goodSlug;
    const replacedSlugs = { ...(cfg.replacedSlugs || {}), [badSlug]: goodSlug };
    delete replacedSlugs[goodSlug];
    const extra = {};
    if (bySlug && bySlug[badSlug]) {
      const next = { ...bySlug, [goodSlug]: bySlug[goodSlug] || { ...bySlug[badSlug], slug: goodSlug } };
      delete next[badSlug];
      extra.openCampaigns = { ...cfg.openCampaigns, bySlug: next };
    }

    const watchTabs = { ...(cfg.watchTabs || {}) };
    await closeWatchTab(watchTabs, badSlug);
    await browser.storage.local.set({ watchTabs });
    const moved = await moveSlugState([[badSlug, goodSlug]]); // ALL per-slug state goes along

    suppressWatchListReaction = true;
    try {
      await browser.storage.local.set({ ...moved, ...extra, watchList, gameSlugMap, replacedSlugs });
    } finally {
      suppressWatchListReaction = false;
    }
  });
  await serialized(autoWatchTick);
}

// ============================================================================
// pinned-channel resolution - a watch-list entry typed as "@channel" has the
// synthetic key "channel:<name>" (see parseWatchList) for good: every per-entry
// storage map (watchTabs, watchMeta, campaignProgress, blockedChannels, ...) is
// indexed by it, so "Rust" and "@streamer" (whose channel plays Rust) are two
// entries with a tab and a state of their own. When content.js's channel-page
// monitor sees the channel live it reports what game it is playing (msg.slug,
// already run through toSlug()+ALIASES the same way parseInventoryCampaigns
// derives its own card slug - see currentStreamGame() in content.js); that
// goes into the entry's `gameSlug` / `pinnedGameName`, which only say which
// game the channel is on - never the key. (0.6.16 and older rewrote the key to
// the game slug and refused when another entry already had it.) Which campaigns
// the entry is tracking depends on the CHANNEL (inventory allow lists), not on
// the game it plays at the moment, so a switch keeps its progress; what it
// changes is whether the channel is earning them (entryPlaysWrongGame) - and
// with that whether its tab holds a quota slot (see autoWatchTick). The tab
// itself is untouched either way: it stays on the channel to see it come back.
// ============================================================================
async function handleChannelPlayingGame(msg, tab) {
  const { channel, slug, gameName } = msg;
  if (!tab || !channel || !slug) return;

  const changed = await serialized(async () => {
    const cfg = await browser.storage.local.get(["watchList", "watchTabs"]);
    const watchTabs = cfg.watchTabs || {};
    const key = Object.keys(watchTabs).find((s) => watchTabs[s] === tab.id);
    if (!key) return false;

    const watchList = cfg.watchList || [];
    const game = watchList.find((g) => g.slug === key);
    if (!game || !game.pinnedChannel) return false; // not a pinned-channel watch tab

    const prevGame = entryGameSlug(game);
    if (prevGame === slug && game.pinnedGameName === (gameName || game.pinnedGameName || null)) return false;

    const nextWatchList = watchList.map((g) =>
      g.slug === key ? { ...g, gameSlug: slug, pinnedGameName: gameName || null } : g
    );

    const switched = !!prevGame && prevGame !== slug;
    suppressWatchListReaction = true;
    try {
      await browser.storage.local.set({ watchList: nextWatchList });
    } finally {
      suppressWatchListReaction = false;
    }
    log("pinned channel", channel, prevGame ? (switched ? "switched game to" : "game is") : "resolved to game", slug, gameName ? `(${gameName})` : "");
    return prevGame !== slug; // a new game can change whether it earns (and so hold a slot): re-run the scheduler
  });

  if (changed) await serialized(autoWatchTick);
}

// The latest DOM scan of /drops/inventory's cards and, from the Inventory GQL
// (inject.js `inventoryCampaigns`), what each campaign is: either may arrive
// first, so a late snapshot re-judges the scan that is already here.
let lastInventoryCards = null; // { at, cards, claimed }
const guardLogged = new Map(); // entry key -> true while its "still ACTIVE" guard was logged (logged once per engagement)
const INVENTORY_REJUDGE_MAX_AGE_MS = 5 * 60 * 1000;

// One line per Inventory GQL: how many campaigns, and for those a watch-list entry owns their status, tiers,
// tiers claimed and the raw self.isClaimed of every tier (T/F/?) - what tells "no new GQL arrived" from "it
// arrives but never says claimed" (0.6.27)
async function logInventoryGql(byId) {
  const cfg = await browser.storage.local.get(["watchList", "gameSlugMap", "campaignProgress"]);
  const ctx = { metaById: byId, gameSlugMap: cfg.gameSlugMap || {}, activeSlugs: new Set(), watchList: cfg.watchList || [], progress: cfg.campaignProgress || {} };
  const seen = new Set();
  const parts = [];
  for (const g of cfg.watchList || []) {
    for (const c of Object.values(byId)) {
      if (!entryOwnsCard(g, { campaignId: c.id, slug: null }, ctx)) continue;
      seen.add(c.id);
      parts.push(`${g.slug}: "${c.name}" ${c.status} tiers=${c.tiers} claimed=${c.tiersClaimed} isClaimed=[${c.claimFlags == null ? "n/a" : c.claimFlags}] accountConnected=${typeof c.linked === "boolean" ? c.linked : "unknown"}`);
    }
  }
  const unowned = Object.values(byId).filter((c) => !seen.has(c.id));
  for (const c of unowned.slice(0, 10)) {
    parts.push(`not owned by any entry: "${c.name}" (${c.channels && c.channels.length ? `restricted to ${c.channels.length} channel(s)` : "unrestricted"}, ${c.status}, game "${c.gameName || "?"}")`);
  }
  const total = Object.keys(byId).length;
  log(`[inventory GQL] ${total} campaign(s) in progress;`, parts.length ? parts.join("; ") : "none");
}

// Claim notices (the not-linked reminders / warnings in storage.local) that must not stay: the campaign ended
// (the record's endAt - refreshed from the Inventory GQL when it knows the campaign) or the game is not
// positively one the watch list is about (records of 0.6.26/0.6.27 may hold a game nobody could name). Run when the
// background page loads and whenever an Inventory GQL arrives. Returns how many were dropped.
async function purgeClaimNotices() {
  const cfg = await browser.storage.local.get(["claimNotLinked", "claimLinkReminders", "watchList", "campaignProgress", "inventoryCampaigns"]);
  const byId = (cfg.inventoryCampaigns && cfg.inventoryCampaigns.byId) || {};
  const now = Date.now();
  let dropped = 0;
  const keep = (list) => (Array.isArray(list) ? list : []).filter((e) => {
    if (!e) return false;
    const c = byId[String(e.key || "").split(":")[0]];
    const rec = c && typeof c.endAt === "number" ? { ...e, endAt: c.endAt } : e;
    const ok = !claimNoticeEnded(rec, now) && claimGameMatch(rec, cfg.watchList, cfg.campaignProgress) === "on";
    if (!ok) dropped++;
    return ok;
  });
  const set = {};
  const nl = keep(cfg.claimNotLinked);
  const lr = keep(cfg.claimLinkReminders);
  if (Array.isArray(cfg.claimNotLinked) && nl.length !== cfg.claimNotLinked.length) set.claimNotLinked = nl;
  if (Array.isArray(cfg.claimLinkReminders) && lr.length !== cfg.claimLinkReminders.length) set.claimLinkReminders = lr;
  if (Object.keys(set).length) {
    await browser.storage.local.set(set);
    log(`dropped ${dropped} claim notice(s) that are for a game not on your watch list, a game that could not be named, or a campaign that has ended`);
  }
  return dropped;
}

// What the page's real Inventory response contains beyond what is used (0.6.28; asked for to decide whether the
// claimed list can say which game / when): logged when it changes, never any names
let lastInventoryShape = null;
function logInventoryShape(shape) {
  if (!shape) return;
  const text = JSON.stringify(shape);
  if (text === lastInventoryShape) return;
  lastInventoryShape = text;
  log("[inventory shape]", text);
}

// Do the campaign ids of earnedDropRewards match the ones the page uses (cards' dropID / dropCampaignsInProgress[].id)?
// "match" once any id of the page was seen among the summary's; "mismatch" (earnedDropRewards is then NOT used)
// when a card shows claimed tiers and the summary knows nothing of its campaign while no match was ever seen.
let earnedIdCheck = null;
let lastEarnedLog = null;
const earnedUsable = (earned) => !!(earned && earned.ok === true && earned.byCampaign) && earnedIdCheck !== "mismatch";
function noteEarnedMatch(ids, earned, where) {
  if (!earned || !earned.byCampaign) return;
  const hit = ids.filter((id) => earned.byCampaign[id]);
  if (hit.length > 0 && earnedIdCheck !== "match") {
    earnedIdCheck = "match";
    noteDiagIdCheck("MATCH");
    log(`[earnedDropRewards] campaign ids MATCH ${where}: ${hit.length} of ${ids.length} campaign id(s) are in it (e.g. ${hit[0]} with ${earned.byCampaign[hit[0]].n} claimed) - used as the claimed count`);
  }
}

// The game account of a campaign has been connected since the last Inventory GQL: the rewards stopped as "not
// linked" may be claimed again. Only on that change, so a refusal that persists is not retried for ever.
async function resumeLinkedClaims(ids) {
  if (ids.length === 0) return;
  const mine = (key) => ids.includes(String(key).split(":")[0]);
  const map = await getClaimBackoff();
  for (const [key, st] of [...map]) if (st && st.notLinked && mine(key)) map.delete(key);
  saveClaimBackoff();
  const cfg = await browser.storage.local.get(["claimNotLinked", "claimNotLinkedMemo"]);
  const set = {};
  if (Array.isArray(cfg.claimNotLinked)) set.claimNotLinked = cfg.claimNotLinked.filter((e) => !(e && mine(e.key)));
  if (cfg.claimNotLinkedMemo) set.claimNotLinkedMemo = Object.fromEntries(Object.entries(cfg.claimNotLinkedMemo).filter(([k]) => !mine(k)));
  if (Object.keys(set).length) await browser.storage.local.set(set);
  log(`the game account of ${ids.length} campaign(s) is connected now - claiming resumes`);
}

async function handleInventoryCampaigns(signal) {
  const byId = {};
  for (const c of signal.campaigns || []) if (c && c.id) byId[c.id] = c;
  const before = ((await browser.storage.local.get("inventoryCampaigns")).inventoryCampaigns || {}).byId || {};
  await claimQueued(() => resumeLinkedClaims(Object.keys(byId).filter((id) => byId[id].linked === true && before[id] && before[id].linked === false)));
  const set = { inventoryCampaigns: { at: Date.now(), byId } };
  const earned = signal.earned && signal.earned.ok ? { ...signal.earned, at: Date.now() } : null;
  set.earnedRewards = earned;
  if (signal.diag && typeof signal.diag === "object") set.inventoryDiag = { at: Date.now(), structure: signal.diag.structure || null, campaigns: signal.diag.campaigns || {} };
  if (signal.emptyWhy && Object.keys(byId).length === 0) {
    log(`[inventory GQL] dropCampaignsInProgress is ${signal.emptyWhy} in a normal response (no errors, inventory present) - an EMPTY snapshot: the stored campaigns are cleared`);
  }
  await browser.storage.local.set(set);
  await noteDiagInventory(Object.values(byId)).catch(() => {});
  if (signal.dropFields && typeof signal.dropFields === "object") await noteDiagShape("dropFields", signal.dropFields, "Inventory");
  if (earned) {
    const text = `${earned.total} claimed in ${earned.campaigns} campaign(s) of ${earned.edges} item(s), newest ${earned.newestAt ? new Date(earned.newestAt).toISOString() : "?"}, oldest ${earned.oldestAt ? new Date(earned.oldestAt).toISOString() : "?"}, newest first: ${earned.newestFirst}, pageInfo: ${earned.pageInfo}`;
    if (text !== lastEarnedLog) { lastEarnedLog = text; log("[earnedDropRewards]", text); }
    noteEarnedMatch(Object.keys(byId), earned, "the campaigns in progress");
  } else if (lastEarnedLog !== "missing") {
    lastEarnedLog = "missing";
    log("[earnedDropRewards] not in this Inventory response - the Claimed section's names are the fallback for the claimed count");
  }
  await learnSlugsFromInventory(Object.values(byId)).catch((e) => log("could not learn a slug from the Inventory:", e));
  await logInventoryGql(byId).catch(() => {});
  logInventoryShape(signal.shape);
  await purgeClaimNotices().catch(() => {});
  if (lastInventoryCards && Date.now() - lastInventoryCards.at < INVENTORY_REJUDGE_MAX_AGE_MS) {
    await mergeInventoryProgress(lastInventoryCards.cards, lastInventoryCards.claimed, { replay: true });
  }
  serialized(autoWatchTick).catch(() => {}); // whether a pinned channel's game has open drops may have changed
}

// Turns the cards content.js scanned into per-ENTRY progress. A game entry owns
// the cards of its game that are not restricted to named channels (its general
// campaign); a pinned entry owns the cards of ACTIVE campaigns that name its
// channel; an entry that owns no card yet simply has no progress - "unknown",
// never done, and still watched (shared.js: entryOwnsCard). Finished = every
// owned card complete (aggregateEntryProgress).
async function mergeInventoryProgress(campaigns, claimedList, { replay = false } = {}) {
  // campaigns may legitimately be [] (every watched entry's card is gone from
  // "In Progress") - still need to run so the missing-card reconciliation
  // below gets a chance to fire. Only a genuinely missing/malformed message
  // short-circuits.
  if (!campaigns) return;
  // `replay`: the SAME scan judged again because a newer Inventory GQL arrived - not a new page reading, so
  // it must not count as another scan with the card missing (REQUIRED_MISSING_SCANS means DOM scans)
  if (!replay) lastInventoryCards = { at: Date.now(), cards: campaigns, claimed: claimedList };
  const claimedMap = Array.isArray(claimedList) ? new Map(claimedList) : null; // the Claimed section: name -> count

  return serialized(async () => {
    const cfg = await browser.storage.local.get([
      "campaignProgress", "watchTabs", "watchMeta", "dropSignals", "gameIdMap", "gameActiveIds", "watchList",
      "inventoryCampaigns", "gameSlugMap", "earnedRewards", "roundState", "retiredCampaignIds",
    ]);
    const rounds = { ...(cfg.roundState || {}) };
    let roundsChanged = false;
    const progress = { ...(cfg.campaignProgress || {}) };
    const watchTabs = { ...(cfg.watchTabs || {}) };
    const watchMeta = { ...(cfg.watchMeta || {}) };
    const dropSignals = { ...(cfg.dropSignals || {}) };
    const watchList = cfg.watchList || [];
    let anyJustFinished = false;

    // GQL's own campaign.status ("ACTIVE"/"EXPIRED") is the reliable "is this
    // campaign over" check (see cardIsExpired); without a record for a card the
    // old per-game rule applies: a game with an ACTIVE campaign is never called
    // expired by the card's "no longer available" text alone (real capture:
    // marvel-rivals showed an ended card next to a current one). Slug set built
    // once per merge.
    const gameIdMap = cfg.gameIdMap || {};
    const gameActiveIds = cfg.gameActiveIds || {};
    const activeSlugs = new Set();
    for (const [id, name] of Object.entries(gameIdMap)) {
      if (gameActiveIds[id]) activeSlugs.add(toSlug(name));
    }
    const metaById = (cfg.inventoryCampaigns && cfg.inventoryCampaigns.byId) || {};
    const ctx = { metaById, gameSlugMap: cfg.gameSlugMap || {}, activeSlugs, watchList, progress, cards: campaigns };

    // earnedDropRewards (0.6.29): the claimed count of a card = the CLAIMED items of its campaign id, whatever the
    // names say. Only when the summary exists and its ids are the page's ids (checked here against the cards).
    const earned = cfg.earnedRewards && cfg.earnedRewards.ok ? cfg.earnedRewards : null;
    if (earned) {
      noteEarnedMatch(campaigns.map((c) => c && c.campaignId).filter(Boolean), earned, "the cards on the page");
      if (earnedIdCheck !== "match") {
        const orphan = campaigns.find((c) => c && c.campaignId && c.claimed > 0 && !earned.byCampaign[c.campaignId]);
        if (orphan && earnedIdCheck !== "mismatch") {
          earnedIdCheck = "mismatch";
          noteDiagIdCheck("DO NOT MATCH");
          log(`[earnedDropRewards] campaign ids DO NOT MATCH the page's: a card shows ${orphan.claimed} claimed tier(s) but its campaign id is not in earnedDropRewards (${earned.campaigns} campaign(s) there) and no id ever matched - NOT used, the Claimed section's names stay the claimed count`);
        }
      }
    }
    const earnedOn = earnedUsable(earned);
    const earnedCtx = { verified: earnedIdCheck === "match", fresh: !!earned && Date.now() - earned.at <= EARNED_FRESH_MS };

    const matchedKeys = new Set();
    for (const game of watchList) {
      const key = game.slug;
      // 0.6.31: campaigns this entry finished in an earlier round are ignored before anything is judged, and a
      // same-named reward of a retired campaign in the Claimed section is not a claim of the new one
      const rs = rounds[key] || null;
      const retiredSet = new Set((cfg.retiredCampaignIds || {})[key] || []);
      // 0.6.32: a record built only from restricted campaigns gives way when a general one shows up
      if (!game.pinnedChannel && progress[key] && progress[key].restrictedOnly && generalCampaignKnown(game, ctx)) {
        delete progress[key];
        anyJustFinished = true;
        log(key, "a campaign open to every channel showed up - the channel-restricted ones are not this entry's any more, and their verdict is dropped");
      }
      // a campaign with only subscription rewards does not count beside one that can be watched for
      const mine = campaigns.filter((c) => entryOwnsCard(game, c, ctx));
      const subOnly = (id) => isSubOnlyMeta(metaById[id]);
      const skipSubOnly = mine.some((c) => !subOnly(c.campaignId)) || Object.values(progress[key] && progress[key].campaignTotals ? progress[key].campaignTotals : {}).length > 0;
      const owned = mine
        .filter((c) => !(skipSubOnly && subOnly(c.campaignId)))
        .filter((c) => !roundCardIsRetired(c, retiredSet, rs))
        .map((c) => roundRecountCard(c, claimedMap, rs))
        .map((c0) => {
          const meta = c0.campaignId ? metaById[c0.campaignId] || null : null;
          let c = c0;
          if (earnedOn) {
            const n = earnedClaimedForCard(c0, meta, earned, earnedCtx);
            if (n != null && n !== c0.claimed) {
              c = { ...c0, claimed: n };
              logOnChange(`earned:${key}:${c0.campaignId}`, `${c0.claimed}>${n}`, key, `[claimed count] earnedDropRewards says ${n}/${c0.total} claimed for "${c0.campaignName || c0.campaignId}", the card/Claimed-section names said ${c0.claimed}/${c0.total} - using earnedDropRewards (${earnedCtx.fresh ? "fresh" : "older reading: only raises"})`);
            }
          }
          return {
            ...c,
            expiredFinal: cardIsExpired(c, meta, activeSlugs),
            gameSlugs: [...cardGameSlugs(c, meta, ctx.gameSlugMap)],
            gameNames: meta && meta.gameName ? [normalizeGameName(meta.gameName)] : [],
          };
        });
      const expected = entryExpectedCampaignIds(game, ctx).filter((id) => !retiredSet.has(id) && !(skipSubOnly && subOnly(id)));
      const agg = aggregateEntryProgress(owned, expected);
      if (!agg) continue;
      matchedKeys.add(key);
      // Second layer of evidence: the Inventory GQL says every tier of its campaigns is claimed
      // (a fully claimed campaign is still sent as ACTIVE until it ends, and the page can be
      // stale). It can only CONFIRM done - and what it confirmed stays confirmed while the same
      // campaigns match, even if a stale card says 0/1 again.
      const prevP = progress[key];
      // the reward count of each campaign, remembered while the GQL record is known (earnedConfirmsEntry needs it when the card is gone)
      agg.campaignBenefits = {};
      for (const id of agg.campaignIds || []) {
        const m = metaById[id];
        const b = m && m.benefits > 0 ? m.benefits : prevP && prevP.campaignBenefits ? prevP.campaignBenefits[id] : null;
        if (b > 0) agg.campaignBenefits[id] = b;
      }
      const sameCampaigns = !!prevP && (agg.campaignIds || []).length > 0 && (agg.campaignIds || []).every((id) => (prevP.campaignIds || []).includes(id));
      if (!agg.allComplete && !agg.expired && agg.total > 0 &&
          (gqlCampaignsAllClaimed(agg.campaignIds, metaById) || (prevP && prevP.gqlConfirmed && prevP.allComplete && sameCampaigns))) {
        if (!(prevP && prevP.allComplete)) log(key, `the Inventory GQL says every tier of its campaign(s) is claimed - done (${agg.total}/${agg.total}), whatever the page shows`);
        agg.allComplete = true;
        agg.claimed = agg.total;
        agg.gqlConfirmed = true;
      }
      if (!game.pinnedChannel) {
        const general = owned.filter((c) => cardChannels(c, c.campaignId ? metaById[c.campaignId] || null : null).length === 0).map((c) => c.campaignId || "?");
        const before = prevP ? ("generalIds" in prevP ? prevP.generalIds || [] : prevP.campaignIds || []) : [];
        agg.generalIds = [...new Set([...before, ...general])];
        agg.restrictedOnly = agg.generalIds.length === 0 && !(prevP && !("generalIds" in prevP) && prevP.total > 0);
      }
      // 0.6.32: every watch tier earned - watching earns nothing more, claimable or not
      if (!agg.expired) {
        const watch = entryWatchState(owned, expected, metaById);
        if (watch) {
          Object.assign(agg, watch);
          if (watch.watchState === "subs-only") agg.allComplete = false; // never "all claimed"
          if (agg.allComplete) delete agg.watchState;
        }
      }
      // the GQL record is gone while the card is still (or once more) here: a card says nothing about the link or about
      // subscription rewards, so what was last known stays
      if (!agg.expired && sameCampaigns && (prevP.watchState === "need-link" || prevP.watchState === "subs-only") && agg.watchState !== prevP.watchState &&
          !(agg.campaignIds || []).some((id) => metaById[id])) {
        const { watchState, watchedTiers, watchTiers, linkUrl, linkEnd } = prevP;
        Object.assign(agg, { watchState, watchedTiers, watchTiers, linkUrl, linkEnd });
        if (watchState === "subs-only" || agg.claimed < agg.total) agg.allComplete = false;
        else delete agg.watchState;
      }
      // 0.6.32: channel-restricted campaigns may finish a game entry only if the entry was SEEN earning one (a
      // reading, taken while it had a watch tab, with a watch tier not earned yet). A leftover of some streamer's
      // campaign is otherwise no reading at all: keep watching, the 3 h safety net keeps counting.
      const startTimes = (agg.campaignIds || []).map((id) => metaById[id] && metaById[id].startAt).filter((t) => typeof t === "number");
      agg.campaignStartAt = Math.max(0, ...startTimes, (prevP && prevP.campaignStartAt) || 0) || null;
      const fromCatalog = !!(prevP && prevP.fromCatalog) && (agg.campaignIds || []).every((id) => (prevP.campaignIds || []).includes(id));
      if (fromCatalog) agg.fromCatalog = true;
      if (agg.restrictedOnly) {
        const seen = new Set((prevP && prevP.earningSeen) || []);
        if (watchTabs[key]) {
          for (const c of owned) {
            if (!c.expiredFinal && c.claimed < c.total && !campaignWatchState(c, c.campaignId ? metaById[c.campaignId] || null : null)) seen.add(c.campaignId || c.campaignName || "?");
          }
        }
        agg.earningSeen = [...seen];
        const ids = [...(agg.campaignIds || []), ...((prevP && prevP.campaignIds) || [])];
        const proven = fromCatalog || (ids.length ? ids.some((id) => seen.has(id)) : seen.size > 0);
        if ((agg.allComplete || agg.expired || agg.watchState) && !proven) {
          delete progress[key];
          logOnChange(`leftover:${key}`, ids.join(","), key, `ignoring ${(agg.campaignNames || []).map((n) => `"${n}"`).join(", ") || "a channel-restricted campaign"}: already ${agg.expired ? "over" : "complete"} and this entry was never seen earning it - it does not finish the game, watching goes on`);
          continue;
        }
      }
      if (rs && (rs.phase === "searching" || rs.phase === "no-new")) {
        rounds[key] = { ...rs, phase: "found", fp: null, foundAt: Date.now() };
        roundsChanged = true;
        log(key, "new round: the new campaign showed up (its card)");
      }
      if ((prevP && prevP.watchState) !== agg.watchState) {
        anyJustFinished = true;
        if (agg.watchState) log(key, `watch complete (${agg.watchedTiers}/${agg.watchTiers} tiers earned, ${agg.claimed}/${agg.total} claimed): ${agg.watchState}`);
      }
      if (entryPlaysWrongGame(game, progress[key]) !== entryPlaysWrongGame(game, agg)) anyJustFinished = true; // parked <-> watching: re-run the scheduler
      progress[key] = { ...agg, updatedAt: Date.now(), missingScans: 0 };
      guardLogged.delete(key); // its card is back: a later guard is news again
      if ((agg.allComplete || agg.expired || agg.watchState) && watchTabs[key]) {
        await closeWatchTab(watchTabs, key);
        delete watchMeta[key];
        delete dropSignals[key];
        anyJustFinished = true;
        log(key, agg.allComplete ? "fully claimed" : agg.expired ? "expired" : "watched", "- closed its tab");
      }
    }

    // Reconcile watched entries whose card wasn't in this scan at all. Only
    // acts on an entry that: is still on the watch list, has a prior reading
    // with real progress (total > 0 - never invent completion for an entry we
    // never actually saw a card for), and isn't already resolved. See
    // REQUIRED_MISSING_SCANS above for why this waits for corroboration
    // instead of acting on the first miss. And never while the Inventory GQL
    // still lists one of its campaigns as in progress: then the card is merely
    // not (yet) readable, not claimed.
    for (const game of watchList) {
      const key = game.slug;
      if (matchedKeys.has(key)) continue;
      let p = progress[key];
      if (!p || p.allComplete || p.expired || !(p.total > 0)) continue;
      if (p.restrictedOnly && !(p.earningSeen || []).length) continue; // never seen being earned: nothing to infer

      // The Inventory GQL says every tier is claimed: done, even if it still lists the campaign as
      // ACTIVE (it does until the campaign ends) - the "still ACTIVE" guard below only applies
      // while the GQL shows an unclaimed tier. Every entry on the same campaign is done together.
      if (gqlCampaignsAllClaimed(p.campaignIds, metaById)) {
        const { probablyDone, probablyDoneSince, ...rest } = p;
        progress[key] = { ...rest, claimed: p.total, allComplete: true, gqlConfirmed: true, missingScans: 0, updatedAt: Date.now() };
        if (watchTabs[key]) {
          await closeWatchTab(watchTabs, key);
          delete watchMeta[key];
          delete dropSignals[key];
        }
        anyJustFinished = true;
        log(key, `card gone from In Progress and the Inventory GQL says every tier of its campaign(s) is claimed - confirmed fully claimed (${p.total}/${p.total}) [layer: GQL isClaimed]`);
        continue;
      }

      // earnedDropRewards lists as many CLAIMED rewards of every campaign of this entry as it has tiers: done,
      // whatever the Claimed section's names or the GQL's ACTIVE status say. Only confirms, never takes back.
      if (earnedOn) {
        const ec = earnedConfirmsEntry(p, earned);
        const oddBenefits = Object.keys(p.campaignTotals || {}).some((id) => metaById[id] && metaById[id].benefits > 0 && metaById[id].benefits !== p.campaignTotals[id]);
        if (ec.confirmed && !oddBenefits) {
          const { probablyDone, probablyDoneSince, guardSince, guardTimedOut, ...rest } = p;
          progress[key] = { ...rest, claimed: p.total, allComplete: true, earnedConfirmed: true, missingScans: 0, updatedAt: Date.now() };
          guardLogged.delete(key);
          if (watchTabs[key]) {
            await closeWatchTab(watchTabs, key);
            delete watchMeta[key];
            delete dropSignals[key];
          }
          anyJustFinished = true;
          log(key, `card gone from In Progress and earnedDropRewards lists ${JSON.stringify(ec.counts)} claimed (tiers ${JSON.stringify(p.campaignTotals)}) - confirmed fully claimed (${p.total}/${p.total}) [layer: earnedDropRewards]`);
          continue;
        }
      }

      // 0.6.32: a card that goes away while its rewards could not be claimed (not linked / subscription only) is
      // never "inferred" as claimed: only the Claimed section (not linked) confirms it, else it ends as expired
      if (watchStateFinished(p) && !(p.watchState === "need-link" && claimedConfirmsEntry(p, roundClaimedMap(claimedMap, rounds[key])).confirmed)) {
        const end = p.linkEnd || p.expiresAt;
        if (typeof end === "number" && end < Date.now()) { progress[key] = { ...p, expired: true }; anyJustFinished = true; }
        continue;
      }

      const missingScans = (p.missingScans || 0) + (replay ? 0 : 1);
      const activeIds = (p.campaignIds || []).filter((id) => metaById[id] && metaById[id].status === "ACTIVE");
      if (activeIds.length > 0) {
        // The GQL still lists a campaign of this entry as ACTIVE without every tier claimed (or stale).
        // 0.6.27: that no longer silences the entry for ever.
        //  1. The Claimed section decides at once when the last reading had every tier at 100% (a claim
        //     pending or done) and it lists every reward in the right count - a same-named reward of an
        //     older campaign cannot do that for a card that still had a tier below 100%.
        //  2. Otherwise wait for the GQL (GUARD_TIMEOUT_MS), then fall through to the normal path below.
        if (missingScans < REQUIRED_MISSING_SCANS) {
          progress[key] = { ...p, missingScans };
          continue;
        }
        const gqlText = activeIds.map((id) => `${metaById[id].tiersClaimed}/${metaById[id].tiers} isClaimed=[${metaById[id].claimFlags == null ? "n/a" : metaById[id].claimFlags}]`).join(", ");
        const snapAge = cfg.inventoryCampaigns && cfg.inventoryCampaigns.at ? Math.round((Date.now() - cfg.inventoryCampaigns.at) / 60_000) : null;
        const early = claimedConfirmsEntry(p, roundClaimedMap(claimedMap, rounds[key]));
        if (p.allTiersFull && early.confirmed) {
          const { probablyDone, probablyDoneSince, guardSince, guardTimedOut, ...rest } = p;
          progress[key] = { ...rest, claimed: p.total, allComplete: true, claimedDecided: true, missingScans: 0, updatedAt: Date.now() };
          guardLogged.delete(key);
          if (watchTabs[key]) {
            await closeWatchTab(watchTabs, key);
            delete watchMeta[key];
            delete dropSignals[key];
          }
          anyJustFinished = true;
          log(key, `card gone from In Progress, every tier was at 100% and the Claimed section lists all ${p.tierNames.length} reward(s) - confirmed fully claimed (${p.total}/${p.total}) although the Inventory GQL still lists the campaign as ACTIVE (${gqlText}) [layer: Claimed section names, every tier at 100%]`);
          continue;
        }
        const guardSince = p.guardSince || Date.now();
        if (Date.now() - guardSince < GUARD_TIMEOUT_MS) {
          if (!guardLogged.has(key)) {
            guardLogged.set(key, true);
            log(key, `card gone from In Progress but the Inventory GQL still lists its campaign(s) as ACTIVE (${gqlText}) - waiting up to`,
              Math.round(GUARD_TIMEOUT_MS / 60_000), `min for it; last reading ${p.claimed}/${p.total}, every tier at 100%: ${!!p.allTiersFull}, tierNames ${JSON.stringify(p.tierNames || [])}, Claimed section ${claimedMap ? "read" : "unavailable"}${early.missing.length ? ", missing from it " + JSON.stringify(early.missing) : ""}, GQL snapshot age ${snapAge == null ? "?" : snapAge + " min"}`);
          }
          progress[key] = { ...p, missingScans, guardSince };
          continue;
        }
        if (!p.guardTimedOut) {
          log(key, `card gone from In Progress for ${Math.round((Date.now() - guardSince) / 60_000)} min while the Inventory GQL still lists its campaign(s) as ACTIVE (${gqlText}, snapshot ${snapAge == null ? "?" : snapAge + " min"} old) - not waiting for it any longer: the Claimed section decides (confirmed, else probably done, inferred done after`, Math.round(PROBABLY_DONE_TIMEOUT_MS / 60_000), "min)");
        }
        p = { ...p, guardSince, guardTimedOut: true };
        guardLogged.delete(key);
      }

      if (missingScans < REQUIRED_MISSING_SCANS) {
        progress[key] = { ...p, missingScans };
        continue;
      }

      // The card is gone (the last tier claimed leaves "In Progress"). Done only
      // once the Claimed section lists the rewards - that also makes the count
      // 5/5 instead of the 4/5 of the last reading; if it does not (yet), the
      // entry is "probably done" and nothing is closed or counted as finished.
      const check = claimedConfirmsEntry(p, roundClaimedMap(claimedMap, rounds[key]));
      const since = p.probablyDoneSince || Date.now();
      // in a new round whose reward names collide with a retired campaign's, "30 minutes without the card" is no
      // evidence for THIS campaign: inferred done only once the campaign itself has ended
      const collide = roundNamesCollide(rounds[key], p.tierNames);
      const inferred = !check.confirmed && Date.now() - since >= PROBABLY_DONE_TIMEOUT_MS && (!collide || (typeof p.expiresAt === "number" && Date.now() > p.expiresAt));
      if (check.confirmed || inferred) {
        const { probablyDone, probablyDoneSince, ...rest } = p;
        progress[key] = { ...rest, claimed: p.total, allComplete: true, inferredDone: inferred, missingScans: 0, updatedAt: Date.now() };
        if (watchTabs[key]) {
          await closeWatchTab(watchTabs, key);
          delete watchMeta[key];
          delete dropSignals[key];
          anyJustFinished = true;
        }
        log(key, check.confirmed
          ? `card vanished from In Progress and the Claimed section lists all ${p.tierNames.length} reward(s) - confirmed fully claimed (${p.total}/${p.total}) [layer: Claimed section names]`
          : `card vanished from In Progress ${Math.round((Date.now() - since) / 60_000)} min ago, the Claimed section still lacks ${JSON.stringify(check.missing)} and no card came back - INFERRED fully claimed (not confirmed) [layer: inferred]`);
      } else {
        if (!p.probablyDone) {
          log(key, "card vanished from In Progress but the Claimed section does not list",
            check.missing.length ? JSON.stringify(check.missing) : "its rewards (names or Claimed section unavailable)",
            "- probably done, not confirmed: its tab stays open until the Claimed section shows them or", Math.round(PROBABLY_DONE_TIMEOUT_MS / 60_000), "min pass");
        }
        progress[key] = { ...p, missingScans, probablyDone: true, probablyDoneSince: since };
      }
    }

    await browser.storage.local.set({ campaignProgress: progress, watchTabs, watchMeta, dropSignals, ...(roundsChanged ? { roundState: rounds } : {}) });
    if (anyJustFinished) await autoWatchTick();
  });
}

// ============================================================================
// drop-status verification - catches "fake category" streams: a channel
// listed under a game's drops-filtered directory that isn't actually
// broadcasting with that game's drop campaign attached, so watching it
// never accrues progress.
//
// Signal source: campaignProgress[slug], the same data content.js already
// scrapes from the /drops/inventory page's DOM for the auto-skip logic
// (mergeInventoryProgress() above) - specifically .claimed (reward tiers
// fully claimed) and .timeRemainingMin (best-effort parse of Twitch's own
// "N min left" text, see extractRemainingMinutes() in content.js). A
// baseline of both is captured the first time a fresh-enough reading is
// seen after switching to a channel; on a later sweep, once VERIFY_DELAY_MS
// has passed AND a newer reading than the baseline has come in, neither
// number having moved is treated as "not crediting us" and the channel gets
// rotated. If neither number is usable at all (timeRemainingMin never
// parsed and claimed never moved) that's "can't tell", not "it's stuck" -
// fails closed to keep watching rather than risk rejecting a channel that's
// actually fine.
//
// This intentionally does NOT use gql-bridge.js/inject.js's channel-tab GQL
// sniffing (dropSignals) - see the top-of-file comment for why that data
// source turned out to be a dead end for a background/pinned watch tab.
//
// Already-claimed campaigns are NOT this function's job: mergeInventoryProgress
// / isGameDone already close a game's tab the moment its campaign is fully
// claimed or expired. verifyDropStatus only runs for games still eligible
// and currently on a channel, and only ever *rotates* the channel - it never
// removes a game from the watch list.
//
// rejectChannel() is deliberately the ONLY place that blocklists a channel -
// see the top-of-file comment on why content.js's DOM offline/raid check
// (handleChannelLeft below) must not do this on its own.
// ============================================================================
async function rejectChannel(slug, channelName, tabId) {
  const cfg = await browser.storage.local.get(["blockedChannels", "watchMeta", "dropSignals"]);
  const blockedChannels = { ...(cfg.blockedChannels || {}) };
  const forSlug = { ...(blockedChannels[slug] || {}) };
  forSlug[(channelName || "").toLowerCase()] = Date.now() + CHANNEL_BLOCK_COOLDOWN_MS;
  blockedChannels[slug] = forSlug;

  const watchMeta = { ...(cfg.watchMeta || {}) };
  delete watchMeta[slug];
  const dropSignals = { ...(cfg.dropSignals || {}) };
  delete dropSignals[slug];

  await browser.storage.local.set({ blockedChannels, watchMeta, dropSignals });
  maybeAutoExportDebugLog();

  try {
    // same tab, bounced back to the directory - cheaper than closing and
    // reopening, and content.js's existing directory-page picker takes it
    // from here (it will read blockedChannels back via isWatchTab and skip
    // this channel on the re-pick).
    await browser.tabs.update(tabId, { url: directoryUrl(slug), active: false });
  } catch (e) {
    log("rejectChannel: tab already gone for", slug, e);
  }
}

async function verifyDropStatus(slug) {
  const cfg = await browser.storage.local.get(["watchTabs", "watchMeta", "campaignProgress"]);
  const tabId = (cfg.watchTabs || {})[slug];
  const meta = (cfg.watchMeta || {})[slug];
  if (!tabId || !meta) return; // no tab, or no channel picked yet for it

  const progress = (cfg.campaignProgress || {})[slug];
  if (progress && (progress.allComplete || progress.expired || progress.watchState)) return; // autoWatchTick handles closing this tab

  // No inventory reading at all yet since this channel started - fail
  // closed (can't judge on nothing), whether that's because the inventory
  // tab hasn't scanned yet or this game isn't showing on that page at all.
  if (!progress || !progress.updatedAt || progress.updatedAt < meta.watchStartedAt) {
    logOnChange(`verify:${slug}`, "no-reading", "[verify]", slug, "channel", meta.channel, "- no fresh inventory reading yet since this channel started, waiting");
    return;
  }

  // First fresh-enough reading since this channel started: record it as the
  // baseline and judge on a later sweep, rather than comparing against a
  // stale number left over from a previous channel.
  if (meta.baselineCapturedAt == null) {
    const watchMeta = { ...(cfg.watchMeta || {}) };
    watchMeta[slug] = {
      ...meta,
      baselineCapturedAt: Date.now(),
      baselineClaimed: progress.claimed,
      baselineTimeRemainingMin: progress.timeRemainingMin,
    };
    await browser.storage.local.set({ watchMeta });
    logOnChange(
      `verify:${slug}`, "healthy",
      "[verify]", slug, "channel", meta.channel, "- baseline captured:",
      `claimed=${progress.claimed}`, `timeRemainingMin=${progress.timeRemainingMin}`
    );
    return;
  }

  // Gated on time-since-*this*-baseline, not time-since-watchStartedAt -
  // this is what makes verification a repeating rolling check instead of a
  // one-shot: once a window's judgment re-baselines below (the "progressing"
  // branch), the very next window starts counting from that fresh point,
  // so a channel doesn't become permanently exempt from ever being
  // re-checked again just because it passed once.
  const elapsedSinceBaseline = Date.now() - meta.baselineCapturedAt;
  if (elapsedSinceBaseline < VERIFY_DELAY_MS) {
    logOnChange(
      `verify:${slug}`, "healthy",
      "[verify]", slug, "channel", meta.channel, "- waiting,",
      Math.round(elapsedSinceBaseline / 1000), "/", Math.round(VERIFY_DELAY_MS / 1000), "s since baseline"
    );
    return;
  }
  if (progress.updatedAt <= meta.baselineCapturedAt) {
    logOnChange(`verify:${slug}`, "no-newer-reading", "[verify]", slug, "channel", meta.channel, "- verify window elapsed but no reading newer than the baseline yet, waiting");
    return;
  }

  const claimedMoved = progress.claimed > meta.baselineClaimed;
  const timeMoved =
    meta.baselineTimeRemainingMin != null &&
    progress.timeRemainingMin != null &&
    progress.timeRemainingMin < meta.baselineTimeRemainingMin;

  if (claimedMoved || timeMoved) {
    // Progressing - re-baseline against *this* reading instead of just
    // returning and leaving the old baseline in place. Comparing every
    // future window against a stale, ever-further-in-the-past baseline
    // would mean "moved at all since the very first reading" stays true
    // forever even after the channel stops crediting entirely (e.g. goes
    // offline) - this bug is exactly why a real offline channel sat
    // un-rotated for an entire overnight run instead of being caught
    // within one VERIFY_DELAY_MS window. See HISTORY.md.
    logOnChange(
      `verify:${slug}`, "healthy",
      "[verify]", slug, "channel", meta.channel, "- progressing, re-baselining:",
      `claimed ${meta.baselineClaimed} -> ${progress.claimed},`,
      `timeRemainingMin ${meta.baselineTimeRemainingMin} -> ${progress.timeRemainingMin}`
    );
    const watchMeta = { ...(cfg.watchMeta || {}) };
    watchMeta[slug] = {
      ...meta,
      baselineCapturedAt: Date.now(),
      baselineClaimed: progress.claimed,
      baselineTimeRemainingMin: progress.timeRemainingMin,
    };
    await browser.storage.local.set({ watchMeta });
    return;
  }

  if (meta.baselineTimeRemainingMin == null && progress.timeRemainingMin == null) {
    // never got a usable timeRemainingMin reading at all for this campaign
    // (DOM parsing probably isn't matching this card's text - best-effort,
    // see extractRemainingMinutes in content.js) and reward-tier completion
    // is too coarse a signal to trust alone this early - can't tell, so
    // fail closed rather than risk rejecting a channel that's actually fine
    logOnChange(`verify:${slug}`, "no-signal", "[verify]", slug, "channel", meta.channel, "- no usable timeRemainingMin signal at all, can't tell, keeping watching (fail closed)");
    return;
  }

  log(
    "[verify]", slug, "channel", meta.channel, "- no progress for a full verify window",
    `(claimed ${meta.baselineClaimed} -> ${progress.claimed},`,
    `timeRemainingMin ${meta.baselineTimeRemainingMin} -> ${progress.timeRemainingMin})`,
    "- flagged stalled"
  );
  return { stalled: true, channelName: meta.channel, tabId };
}

// Every slug reaching a stalled verdict in the SAME sweep - with 2+ slugs
// actually judged - points at a system-wide cause (network/GPU/OS hiccup,
// e.g. the display-power-off/window-occlusion interaction reported
// 2026-09-04: Windows turning the monitor off is not sleep, but Firefox's
// window-occlusion tracking can still treat every window as invisible and
// suspend background video, which would stall every watched channel at
// once) rather than any one channel actually going bad. rejectChannel()
// blocklists by channel NAME, so blindly rejecting every slug in that
// situation would fill blockedChannels with channels that were fine,
// working through them one sweep at a time until nothing usable is left.
// Only reject when it's not unanimous - a single stalled slug alongside
// others still progressing normally is real evidence against that one
// channel specifically.
async function verifySweep() {
  const cfg = await browser.storage.local.get(["watchMeta", "watchList"]);
  const slugs = Object.keys(cfg.watchMeta || {});
  const pinnedSlugs = new Set(
    (cfg.watchList || []).filter((g) => g.pinnedChannel).map((g) => g.slug)
  );
  const verdicts = [];
  for (const slug of slugs) {
    const verdict = await verifyDropStatus(slug);
    if (verdict) verdicts.push({ slug, ...verdict });
  }

  // a user-pinned channel is never rotated away for stalling - they chose it
  // deliberately, so just note it and leave it watching. Excluded from both
  // the rotation below AND the "stalled together" system-wide heuristic,
  // which is about deciding whether to rotate at all.
  for (const v of verdicts) {
    if (v.stalled && pinnedSlugs.has(v.slug)) {
      logOnChange(`verify-pinned:${v.slug}`, "stalled-pinned", "[verify]", v.slug, "channel", v.channelName, "- stalled, but it's a pinned channel, not rotating away");
    }
  }
  const rotatable = verdicts.filter((v) => !pinnedSlugs.has(v.slug));

  const allStalledTogether = rotatable.length >= 2 && rotatable.every((v) => v.stalled);
  if (allStalledTogether) {
    log(
      "[verify] all", rotatable.length, "watched channels stalled in the same sweep",
      `(${rotatable.map((v) => v.slug).join(", ")})`,
      "- treating as a system-wide cause, not rotating any of them this sweep"
    );
    return;
  }

  for (const v of rotatable) {
    if (v.stalled) await rejectChannel(v.slug, v.channelName, v.tabId);
  }
}

// How long a freshly-picked watch tab is briefly brought to the foreground
// of the dedicated watch window (getOrCreateWatchWindow above) so Twitch's
// own player actually starts. Live RDP capture (2026-09-04) found
// video.readyState/currentTime stuck at 0 indefinitely without this on some
// channels - Twitch's player never issues the PlaybackAccessToken/usher
// fetch for a tab that has never been the active tab of its window. Only
// ever called after confirming (via tab.windowId, in the caller) the tab is
// actually inside the isolated watch window - never anywhere the user could
// be looking. holdMs is a parameter (not just the constant) purely so tests
// can exercise the revert without a real 8s wait.
const PLAYBACK_FLASH_HOLD_MS = 8_000;
// tabId -> when it was last flashed, so a pinned channel's "it's live now"
// report right after the creation-time flash doesn't flash the tab twice
const lastPlaybackFlashAt = new Map();
const PINNED_LIVE_FLASH_MIN_GAP_MS = 2 * 60 * 1000;
async function flashTabToStartPlayback(tabId, holdMs = PLAYBACK_FLASH_HOLD_MS) {
  lastPlaybackFlashAt.set(tabId, Date.now());
  // `tabs.update(id, { active: false })` does nothing in Firefox (its implementation has no answer to "which
  // tab then?" - a tab stops being active only when ANOTHER one is activated), so the flashed tab used to
  // stay the window's active tab for good. Remember the tab that was active and activate it again.
  let previous = null;
  try {
    const flashed = await browser.tabs.get(tabId);
    const [active] = await browser.tabs.query({ windowId: flashed.windowId, active: true });
    if (active && active.id !== tabId) previous = active.id;
  } catch { /* no way to know: nothing to restore */ }
  try {
    await browser.tabs.update(tabId, { active: true });
  } catch (e) {
    log("flashTabToStartPlayback: could not activate tab", tabId, e);
    return;
  }
  setTimeout(async () => {
    try {
      if (previous != null) await browser.tabs.update(previous, { active: true });
    } catch {
      // the previous tab is gone - nothing to put back
    }
  }, holdMs);
}

// A pinned "@channel" tab is created straight on the channel page, so the
// creation-time flash (see autoWatchTick) is wasted if the channel was
// offline then - Twitch's player never starts in a tab that was never
// active while the stream was live. content.js reports the moment it sees
// the channel live (first sighting after a page load / after being offline);
// flash the tab then, exactly as for a freshly-picked channel. Only for a
// tab this file tracks as a pinned entry, only inside the dedicated watch
// window, and not twice within PINNED_LIVE_FLASH_MIN_GAP_MS.
// Returns true only when the tab was actually flashed (callers record "this live session was flashed"
// from it - a skipped flash must not count as one).
async function flashPinnedTabOnceLive(tabId, channel, why = "went live") {
  if (Date.now() - (lastPlaybackFlashAt.get(tabId) || 0) < PINNED_LIVE_FLASH_MIN_GAP_MS) {
    logOnChange(`pinned-live:${channel}`, "flash-skipped", "pinned channel", channel, "is live - tab was flashed moments ago, not again");
    return false;
  }
  const { id: watchWindowId } = await getOrCreateWatchWindow();
  if (watchWindowId == null) return false; // no isolated window - never flash in the user's own
  try {
    const liveTab = await browser.tabs.get(tabId);
    if (liveTab.windowId !== watchWindowId) return false;
  } catch {
    return false; // tab already gone
  }
  logOnChange(`pinned-live:${channel}`, "flashed", "pinned channel", channel, why + " - flashing its tab to start playback");
  await flashTabToStartPlayback(tabId);
  return true;
}

// ============================================================================
// pinned-channel offline recovery
// ============================================================================
// content.js's pinned branch ONLY reports what the DOM currently shows
// (msg.live: true/false/null) every 60s tick - it never reloads its own page
// any more. Deliberately: a tab Firefox has discarded to free memory has no
// content script left running at all, so reload logic living there could
// silently stop firing forever - exactly the failure mode this replaces. Both
// the decision and the actual browser.tabs.reload() live here instead, in the
// persistent background page, which is unaffected by any one tab's content
// script dying - and a reload works even on an already-discarded tab (it
// fully reconstructs it, not a no-op against dead content).
//
// pinnedTabState: tabId -> { offlineTicks, lastHeartbeatAt, offlineStep }. In-memory only
// (like lastPlaybackFlashAt above) - lost on an extension reload/restart,
// which is fine: the next status report (or the safety-net sweep once one
// arrives) rebuilds it, and one spurious extra reload right after a restart
// is harmless.
const pinnedTabState = new Map();
// Routine reload cadence while a pinned channel's page keeps showing offline: a
// growing interval per channel (in 60 s status ticks = minutes), the last step
// repeating, back to the first when the channel is seen live. A channel that is
// offline for hours is not reloaded every 3 minutes (4 channels = ~80 reloads an
// hour was too much automated activity); the sidebar-live hint below still
// reloads at once, so going live is caught quickly.
const PINNED_OFFLINE_RELOAD_SCHEDULE_TICKS = [3, 6, 10, 15];
// a status report (including "still loading/gated", live===null) counts as
// proof of life; this is the safety net for when NO report arrives at all -
// generously longer than PINNED_OFFLINE_RELOAD_TICKS*60s so it only fires for
// a genuinely stuck/discarded tab, not a slow-but-alive one
const PINNED_HEARTBEAT_TIMEOUT_MS = 5 * 60 * 1000;
const PINNED_RELOAD_MIN_GAP_MS = 2 * 60 * 1000;
const lastPinnedReloadAt = new Map();

async function getPinnedGameForTab(tabId) {
  const cfg = await browser.storage.local.get(["watchTabs", "watchList", "enabled"]);
  if (cfg.enabled === false) return null; // disabling clears watchTabs anyway - this is belt-and-braces
  const watchTabs = cfg.watchTabs || {};
  const slug = Object.keys(watchTabs).find((s) => watchTabs[s] === tabId);
  const game = slug && (cfg.watchList || []).find((g) => g.slug === slug);
  return game && game.pinnedChannel ? game : null;
}

// `logState`: the state this reload belongs to for logOnChange (one line when it
// changes, one summary per 15 min while it repeats)
async function reloadPinnedTab(tabId, channel, reason, logState = "reload") {
  if (Date.now() - (lastPinnedReloadAt.get(tabId) || 0) < PINNED_RELOAD_MIN_GAP_MS) return;
  lastPinnedReloadAt.set(tabId, Date.now());
  const prev = pinnedTabState.get(tabId);
  pinnedTabState.set(tabId, { offlineTicks: 0, lastHeartbeatAt: Date.now(), offlineStep: (prev && prev.offlineStep) || 0 });
  logOnChange(`pinned-live:${channel}`, logState, "pinned channel", channel, "-", reason, "- reloading its tab");
  try { await browser.tabs.reload(tabId); } catch (e) { log("reloadPinnedTab: tab already gone", tabId, e); }
}

// What the popup shows for a pinned channel: what its page last reported (live /
// offline / loading). Written only when it changes, keyed with the tab it came from
// (the popup ignores it once the entry has another tab) - an offline channel is not
// "watching", a page that has not reported yet is "checking".
// Writes go through ONE chain: two pages reporting in the same instant (four tabs on the
// same 60 s beat - seen in a real report, reloads 43 ms apart) each read the whole
// `pinnedLive` object and wrote it back, the last write dropping the other's record - and
// the in-memory "already written" guard then never wrote it again, so that entry sat in
// "checking" for good. The stored record itself now decides whether a write is needed.
let pinnedWriteChain = Promise.resolve();
const pinnedLastDiag = new Map(); // tabId -> what a page without a verdict last looked like (see content.js)

function writePinnedRecord(tabId, slug, state, { onlyIf } = {}) {
  const run = async () => {
    const { pinnedLive } = await browser.storage.local.get("pinnedLive");
    const all = pinnedLive || {};
    const prev = all[slug];
    const same = !!prev && prev.tabId === tabId;
    if (onlyIf && !onlyIf(same ? prev : null)) return false;
    if (same && prev.state === state) return false; // already stored
    const now = Date.now();
    // `liveSince`: when the current unbroken run of live reports began. A reloading page
    // (no verdict) neither starts nor breaks it; an offline report ends it.
    const prevSince = same ? prev.liveSince || null : null;
    const liveSince = state === "live" ? prevSince || now : state === "loading" || state === "unknown" ? prevSince : null;
    await browser.storage.local.set({ pinnedLive: { ...all, [slug]: { tabId, state, at: now, liveSince } } });
    return true;
  };
  const p = pinnedWriteChain.then(run, run);
  pinnedWriteChain = p.catch(() => {});
  return p;
}

async function recordPinnedLiveState(tabId, slug, live, diag) {
  const state = live === true ? "live" : live === false ? "offline" : "loading";
  if (state === "loading" && diag) pinnedLastDiag.set(tabId, diag);
  // a page that keeps having no verdict after we declared it "unknown" stays unknown
  const changed = await writePinnedRecord(tabId, slug, state, state === "loading" ? { onlyIf: (prev) => !prev || prev.state !== "unknown" } : {});
  // offline <-> live changes who holds a quota slot (autoWatchTick): no waiting for the next minute
  if (changed) serialized(autoWatchTick).catch(() => {});
}

// The channel went live while its tab sat on the offline home (content.js: a "Live Now"
// card / the avatar's LIVE badge): Twitch does not start the player there. Getting the tab
// into the player: RELOAD it - a channel page that loads while the stream is live shows the
// player directly (that is how every pinned tab opened on a live channel has always worked);
// clicking the card's "Watch now" link is an SPA navigation to the very same URL whose effect
// was not verified. So: reload first; if the fresh page still shows the card (answered with
// clickWatchNow, once), content.js clicks "Watch now" as the fallback. At most one reload per
// 10 minutes per tab, never a loop. The flash follows when the player page reports live.
const PINNED_CARD_RELOAD_GAP_MS = 10 * 60 * 1000;
const pinnedCardState = new Map(); // tabId -> { at, clicked }
const pinnedFlashedRun = new Map(); // tabId -> the live run (liveSince) that was already flashed
async function handlePinnedLiveHome(tabId, msg) {
  const now = Date.now();
  const st = pinnedCardState.get(tabId);
  if (!st || now - st.at >= PINNED_CARD_RELOAD_GAP_MS) {
    pinnedCardState.set(tabId, { at: now, clicked: false });
    lastPinnedReloadAt.delete(tabId); // this is not a routine reload: the 2-minute gap does not apply
    await reloadPinnedTab(tabId, msg.channel, `is live${msg.liveHome.game ? ` (${msg.liveHome.game})` : ""} but its page only shows the offline home with a Live Now card / LIVE badge`, "live-card");
    return { clickWatchNow: false };
  }
  if (!st.clicked) {
    st.clicked = true;
    log("pinned channel", msg.channel, "still shows the Live Now card after the reload - asking its page to click Watch now");
    return { clickWatchNow: true };
  }
  return { clickWatchNow: false };
}

async function handlePinnedChannelStatus(msg, tab) {
  if (!tab) return;
  const game = await getPinnedGameForTab(tab.id);
  if (!game) return; // not (or no longer) a tracked pinned-channel tab
  await recordPinnedLiveState(tab.id, game.slug, msg.live, msg.diag);
  if (msg.live === false) { pinnedCardState.delete(tab.id); pinnedFlashedRun.delete(tab.id); } // offline: the next live spell is a new session (a reloading page, live === null, is not the end of one)

  const state = pinnedTabState.get(tab.id) || { offlineTicks: 0, lastHeartbeatAt: 0, offlineStep: 0 };
  state.lastHeartbeatAt = Date.now();

  if (msg.live === true) {
    state.offlineTicks = 0;
    state.offlineStep = 0; // live again: the next offline spell starts at the short interval
    pinnedTabState.set(tab.id, state);
    if (msg.liveHome) return handlePinnedLiveHome(tab.id, msg);
    // Flash ONCE per live session (an unbroken run of live reports - `liveSince`), when the
    // player is really there: not on every report (it was every 2 minutes for as long as a
    // channel stayed live) and not while only the Live Now card shows.
    const { pinnedLive } = await browser.storage.local.get("pinnedLive");
    const rec = pinnedLive && pinnedLive[game.slug];
    const run = (rec && rec.tabId === tab.id && rec.liveSince) || null;
    if (run != null && pinnedFlashedRun.get(tab.id) === run) return;
    // recorded only when the flash really happened: one skipped (flashed moments ago, no window yet)
    // is tried again with the next live report, not given up for the whole live session
    if (await flashPinnedTabOnceLive(tab.id, msg.channel) && run != null) pinnedFlashedRun.set(tab.id, run);
    return;
  }
  if (msg.live === false) {
    state.offlineTicks++;
    pinnedTabState.set(tab.id, state);
    if (msg.sidebarLive) {
      await reloadPinnedTab(tab.id, msg.channel, "is live in the sidebar but this page still shows offline", "sidebar-live");
    } else {
      const steps = PINNED_OFFLINE_RELOAD_SCHEDULE_TICKS;
      const due = steps[Math.min(state.offlineStep || 0, steps.length - 1)];
      if (state.offlineTicks >= due) {
        state.offlineStep = (state.offlineStep || 0) + 1;
        await reloadPinnedTab(tab.id, msg.channel, `still offline (next check in ${steps[Math.min(state.offlineStep, steps.length - 1)]} min) - reloading to catch it going live`, "offline-reload");
      }
    }
    return;
  }
  // live === null (loading / content-gated): heartbeat only, no action
  pinnedTabState.set(tab.id, state);
}

// Safety net for a pinned tab that stops reporting ENTIRELY (Firefox
// discarded it for memory, or its content script otherwise died) - no
// message from it can ever arrive, so this has to be driven independently, on
// the existing per-minute AUTO_WATCH_ALARM cadence rather than waiting on a
// report that will never come. tabs.reload() also works on an already-
// discarded tab (fully reconstructs it), which is the actual point.
async function sweepStalePinnedHeartbeats() {
  const cfg = await browser.storage.local.get(["watchTabs", "watchList"]);
  const watchTabs = cfg.watchTabs || {};
  const now = Date.now();
  for (const game of cfg.watchList || []) {
    if (!game.pinnedChannel) continue;
    const tabId = watchTabs[game.slug];
    if (tabId == null) continue;
    const state = pinnedTabState.get(tabId);
    // no state yet just means this tab hasn't had time to report in since it
    // was opened/discovered - give it PINNED_HEARTBEAT_TIMEOUT_MS from now,
    // don't reload a brand-new tab
    if (!state) { pinnedTabState.set(tabId, { offlineTicks: 0, lastHeartbeatAt: now }); continue; }
    if (now - state.lastHeartbeatAt > PINNED_HEARTBEAT_TIMEOUT_MS) {
      const idleMin = Math.round((now - state.lastHeartbeatAt) / 60000);
      await reloadPinnedTab(tabId, game.channel, `stopped reporting entirely (tab likely discarded) for ${idleMin} min`, "no-heartbeat");
    }
  }
}

// A pinned tab whose page gives no verdict - neither live nor offline: still
// loading, content-gated, or its markers not recognised - is neither idle nor
// watching and would sit in "checking" for ever. The known cause (the Live Now card
// on an offline page, 0.6.22 report) is handled by handlePinnedLiveHome; this stays as
// a slow safety net for causes not known yet (the page description is logged), 10 min
// instead of the 3 it started with. Once per tab:
//   after PINNED_STUCK_RELOAD_MS without a verdict -> reload its tab ONCE (logged);
//   still none PINNED_STUCK_UNKNOWN_MS after that -> "live unknown": treated as
//   being watched (the popup says so), and its tab is flashed to start the
//   player (again every PINNED_UNKNOWN_FLASH_GAP_MS while still unknown) - the
//   way pinned tabs behaved before 0.6.20. A real verdict from the page (live /
//   offline) always takes over.
const PINNED_STUCK_RELOAD_MS = 10 * 60 * 1000;
const PINNED_STUCK_UNKNOWN_MS = 10 * 60 * 1000;
const PINNED_UNKNOWN_FLASH_GAP_MS = 10 * 60 * 1000;
const pinnedStuck = new Map(); // tabId -> { since, reloadedAt, flashedAt }

async function sweepStuckPinnedTabs() {
  const cfg = await browser.storage.local.get(["watchTabs", "watchList", "pinnedLive", "watchMeta"]);
  const watchTabs = cfg.watchTabs || {};
  const pinnedLive = cfg.pinnedLive || {};
  const now = Date.now();
  const present = new Set();
  for (const game of cfg.watchList || []) {
    if (!game.pinnedChannel) continue;
    const tabId = watchTabs[game.slug];
    if (tabId == null) continue;
    present.add(tabId);
    const rec = pinnedLive[game.slug];
    const state = rec && rec.tabId === tabId ? rec.state : null;
    if (state === "live" || state === "offline") { pinnedStuck.delete(tabId); continue; }
    let st = pinnedStuck.get(tabId);
    if (state === "unknown") {
      if (st && now - (st.flashedAt || 0) >= PINNED_UNKNOWN_FLASH_GAP_MS) {
        st.flashedAt = now;
        await flashPinnedTabOnceLive(tabId, game.channel, "still has no verdict (live unknown)");
      }
      continue;
    }
    if (!st) {
      const since = state === "loading" ? rec.at : ((cfg.watchMeta || {})[game.slug] || {}).watchStartedAt || now;
      st = { since, reloadedAt: null, flashedAt: 0 };
      pinnedStuck.set(tabId, st);
    }
    const diag = pinnedLastDiag.get(tabId);
    const diagText = diag ? ` (page: ${JSON.stringify(diag)})` : " (the page has not reported at all)";
    if (!st.reloadedAt) {
      if (now - st.since < PINNED_STUCK_RELOAD_MS) continue;
      st.reloadedAt = now;
      log("pinned channel", game.channel, `has had no live/offline verdict for ${Math.round((now - st.since) / 60000)} min${diagText} - reloading its tab once`);
      await reloadPinnedTab(tabId, game.channel, "stuck without a verdict", "stuck-reload");
    } else if (now - st.reloadedAt >= PINNED_STUCK_UNKNOWN_MS) {
      st.flashedAt = now;
      log("pinned channel", game.channel, `still has no verdict ${Math.round((now - st.reloadedAt) / 60000)} min after the reload${diagText} - treating it as live (unknown) and flashing its tab so the stream gets a chance to play`);
      await writePinnedRecord(tabId, game.slug, "unknown");
      await flashPinnedTabOnceLive(tabId, game.channel, "has no verdict (live unknown)");
    }
  }
  for (const tabId of [...pinnedStuck.keys()]) if (!present.has(tabId)) pinnedStuck.delete(tabId);
}

async function handleDirectoryPicked(slug, channel, tab) {
  return serialized(async () => {
    if (!tab) return;
    const cfg = await browser.storage.local.get(["watchTabs", "watchMeta", "dropSignals"]);
    if ((cfg.watchTabs || {})[slug] !== tab.id) return; // stale message from a tab no longer tracked for this slug

    const watchMeta = { ...(cfg.watchMeta || {}) };
    const dropSignals = { ...(cfg.dropSignals || {}) };
    const prev = watchMeta[slug];
    let freshChannel = false;

    if (prev && prev.channel === channel) {
      // Same channel re-picked - happens when content.js's DOM offline/raid
      // check (handleChannelLeft below) bounces the tab to the directory
      // but Twitch's own listing hasn't dropped this channel yet, so
      // pickBestChannel() re-selects it. Deliberately keep the existing
      // watchStartedAt/baseline going rather than resetting the verify
      // clock: only verifyDropStatus's campaign-progress comparison may
      // decide to reject a channel (see the top-of-file comment) - if this
      // reset on every re-pick, a channel that keeps getting re-picked
      // before the listing catches up would never accumulate enough
      // elapsed time for that check to ever fire, and would sit there
      // indefinitely instead of eventually rotating.
      log("watch tab for", slug, `tab=${tab.id}`, "re-picked the same channel", channel, "- keeping existing verify clock");
    } else {
      watchMeta[slug] = { channel, tabId: tab.id, watchStartedAt: Date.now() };
      delete dropSignals[slug]; // fresh channel, fresh signals
      freshChannel = true;
      log("watch tab for", slug, `tab=${tab.id}`, "now on channel", channel);
    }

    await browser.storage.local.set({ watchMeta, dropSignals });

    if (freshChannel) {
      // fire-and-forget - never block picking the channel on this
      (async () => {
        const { id: watchWindowId } = await getOrCreateWatchWindow();
        if (watchWindowId == null) return; // no isolated window - never flash in the user's own
        try {
          const liveTab = await browser.tabs.get(tab.id);
          if (liveTab.windowId === watchWindowId) await flashTabToStartPlayback(tab.id);
        } catch {
          // tab already gone
        }
      })();
    }
  });
}

// content.js's own DOM offline/raid check already navigates its own tab
// back to the directory immediately on its own (see content.js,
// looksLive()/looksOffline(), a same-tab location.href - not a
// WebExtension action, so it's not something this file commands or could
// prevent even if it wanted to). This handler is deliberately NOT allowed
// to reject/blocklist the channel or touch watchMeta/dropSignals on its
// own - see the top-of-file comment on why: that decision belongs solely
// to verifyDropStatus's campaign-progress comparison. Left as a log-only
// hint. watchMeta is deliberately left untouched here so
// handleDirectoryPicked's same-channel re-pick handling (above) can keep
// the verify clock running across any bounce this DOM check causes.
async function handleChannelLeft(slug) {
  if (!slug) return;
  log(slug, "- DOM check reported offline/redirected (informational only, does not reject the channel)");
}

// Exception to the rule above: an offline channel, or one whose own stream
// info now names a different game, is confirmed twice by content.js
// (channelProblem(), 10s apart) and is unambiguous, not a heuristic - and the
// tab is already on its way back to the directory, where Twitch's listing
// often still shows the channel for a while and pickBestChannel() would
// re-pick it. So it only gets a short block (not rejectChannel's 45 min, and
// watchMeta/dropSignals stay untouched).
async function handleChannelUnusable(msg) {
  const { slug, channel, reason } = msg;
  if (!slug || !channel) return;
  return serialized(async () => {
    const cfg = await browser.storage.local.get(["blockedChannels"]);
    const blockedChannels = { ...(cfg.blockedChannels || {}) };
    blockedChannels[slug] = {
      ...(blockedChannels[slug] || {}),
      [channel.toLowerCase()]: Date.now() + UNUSABLE_CHANNEL_COOLDOWN_MS,
    };
    await browser.storage.local.set({ blockedChannels });
    log(slug, "- channel", channel, "unusable (" + reason + "), skipped for", UNUSABLE_CHANNEL_COOLDOWN_MS / 60000, "min");
    maybeAutoExportDebugLog();
  });
}

async function handleGqlDropSignal(msg, tab) {
  if (!tab) return;

  // Twitch refusing Drops for this session / clearing up again - account-wide,
  // handled before anything slug-related. (`claimRequest` / `claimNotLinked`
  // are for content.js, which knows which reward it clicked: nothing to do here.)
  if (msg.signal.kind === "integrityFailed" || msg.signal.kind === "dropsOpOk") {
    await claimQueued(() => handleIntegritySignal(msg.signal));
    if (msg.signal.kind === "integrityFailed") await visitOnRefusal(msg.signal.operationName || msg.operationName || "?", tab);
    return;
  }
  if (msg.signal.kind === "detailsUnreadable") return noteVisitAnswer(tab, { unreadableKeys: msg.signal.keys });
  if (msg.signal.kind === "campaignList") return handleCampaignList(msg.signal, tab);
  if (msg.signal.kind === "campaignDetails") return handleCampaignDetails(msg.signal, tab);
  if (msg.signal.kind === "claimNotLinked" || msg.signal.kind === "claimRequest") return;
  if (msg.signal.kind === "inventoryCampaigns") return handleInventoryCampaigns(msg.signal);
  // structure of real responses, for Export diagnostics only (0.6.31): nothing acts on it
  if (msg.signal.kind === "dashboardShape" && msg.signal.shape) return noteDiagShape("dashboard", msg.signal.shape);
  if (msg.signal.kind === "dropShape" && msg.signal.shape) return noteDiagShape("dropFields", msg.signal.shape, msg.signal.shape.source || "DropCampaignDetails");
  if (msg.signal.kind === "inventoryUnreadable") { // errors / integrity failure / no currentUser or inventory: NOT "nothing in progress"
    logOnChange("inventory-unreadable", String(msg.signal.why), "[inventory GQL] response not usable (" + msg.signal.why + ") - the stored snapshot of campaigns is kept as it was");
    return;
  }

  // openCampaigns is a full snapshot of every drop campaign Twitch currently
  // lists (captured while the user has /drops/campaigns open)
  // - account-wide, not tied to a watch tab, so handled before the slug-gate.
  // id -> real category slug, learned from SideNav (which carries id + slug
  // together). Global, not tab-scoped - handled before the slug gate.
  if (msg.signal.kind === "gameSlugs") {
    return serialized(async () => {
      const cfg = await browser.storage.local.get(["gameSlugMap", "gameIdMap"]);
      const gameSlugMap = { ...(cfg.gameSlugMap || {}) };
      const gameIdMap = { ...(cfg.gameIdMap || {}) };
      let changed = false;
      for (const g of msg.signal.games) {
        if (g.slug && gameSlugMap[g.id] !== g.slug) { gameSlugMap[g.id] = g.slug; changed = true; }
        if (g.name && gameIdMap[g.id] !== g.name) { gameIdMap[g.id] = g.name; changed = true; }
      }
      if (changed) await browser.storage.local.set({ gameSlugMap, gameIdMap });
    });
  }

  if (msg.signal.kind === "openCampaigns") {
    await serialized(async () => {
      const cfg = await browser.storage.local.get(["gameIdMap", "gameSlugMap", "replacedSlugs"]);
      const gameIdMap = { ...(cfg.gameIdMap || {}) };
      for (const g of msg.signal.games) {
        if (g.id && g.name && gameIdMap[String(g.id)] !== g.name) gameIdMap[String(g.id)] = g.name;
      }
      const bySlug = buildOpenCampaignsSnapshot(msg.signal.games, cfg.gameSlugMap || {}, cfg.replacedSlugs || {});
      await browser.storage.local.set({
        gameIdMap,
        openCampaigns: { fetchedAt: Date.now(), bySlug },
      });
      const activeCount = Object.values(bySlug).filter((c) => c.active).length;
      log("[openCampaigns] snapshot:", Object.keys(bySlug).length, "games,", activeCount, "with an open campaign");
    });
    await claimQueued(() => clearNotLinkedForConnectedGames(msg.signal.games));
    // not inside the serialized block above - annotateWatchListFromCampaigns
    // runs its own serialized units (see its comment)
    await annotateWatchListFromCampaigns();
    return;
  }

  // gameIds is global (game.id -> game.name), not tied to any particular
  // watch tab/slug - deliberately handled before the slug-gate below, which
  // would otherwise drop it whenever it comes from a tab that isn't
  // currently one of our own watch tabs (which, so far, is the only place
  // it's actually been observed - see inject.js's top-of-file comment).
  if (msg.signal.kind === "gameIds") {
    return serialized(async () => {
      const cfg = await browser.storage.local.get(["gameIdMap", "gameActiveIds"]);
      const gameIdMap = { ...(cfg.gameIdMap || {}) };
      const gameActiveIds = { ...(cfg.gameActiveIds || {}) };
      let changed = false;
      for (const g of msg.signal.games) {
        if (gameIdMap[g.id] !== g.name) {
          gameIdMap[g.id] = g.name;
          changed = true;
        }
      }
      // active is only present on extractors that actually carry Twitch's
      // own campaign.status (currently just Inventory - see inject.js);
      // OR within this one batch so a game with both an active and an
      // expired campaign card still counts as active. Each fresh batch
      // fully replaces the previous verdict for the ids it mentions (not
      // sticky-true-forever) so a game that later truly finishes for good
      // still becomes correctly detectable as done.
      const activeThisBatch = {};
      for (const g of msg.signal.games) {
        if (g.active === undefined) continue;
        activeThisBatch[g.id] = activeThisBatch[g.id] || !!g.active;
      }
      for (const [id, active] of Object.entries(activeThisBatch)) {
        if (gameActiveIds[id] !== active) {
          gameActiveIds[id] = active;
          changed = true;
        }
      }
      if (changed) {
        await browser.storage.local.set({ gameIdMap, gameActiveIds });
        log("[gameIdMap] learned:", msg.signal.games.map((g) => `${g.id}=${g.name}`).join(", "));
      }
    });
  }

  return serialized(async () => {
    const cfg = await browser.storage.local.get(["watchTabs", "dropSignals"]);
    const watchTabs = cfg.watchTabs || {};
    const slug = Object.keys(watchTabs).find((s) => watchTabs[s] === tab.id);
    if (!slug) return; // signal from a tab we're not tracking (e.g. the user's own browsing)

    const dropSignals = { ...(cfg.dropSignals || {}) };
    const entry = { ...(dropSignals[slug] || {}) };

    if (msg.signal.kind === "channelCampaigns") {
      entry.channelCampaigns = { campaignIds: msg.signal.campaignIds, at: msg.at };
    } else if (msg.signal.kind === "inventory") {
      // Inventory is account-wide, covering every in-progress campaign at
      // once - pick out the entry for the game this tab is watching by
      // matching its display name back to our slug (shared.js's toSlug is
      // already loaded in this context).
      const match = (msg.signal.campaigns || []).find(
        (c) => c.gameName && toSlug(c.gameName) === slug
      );
      if (match) {
        entry.latestMinutesWatched = match.minutesWatched;
        entry.latestMinutesAt = msg.at;
      }
    }

    dropSignals[slug] = entry;
    await browser.storage.local.set({ dropSignals });
  });
}

// ============================================================================
// alarms
// ============================================================================
async function applyEnabledState(enabled) {
  if (enabled) {
    browser.alarms.create(RELOAD_ALARM, { periodInMinutes: RELOAD_PERIOD_MIN });
    browser.alarms.create(AUTO_OFF_ALARM, { periodInMinutes: AUTO_OFF_PERIOD_MIN });
    browser.alarms.create(AUTO_WATCH_ALARM, { periodInMinutes: AUTO_WATCH_PERIOD_MIN });
    await serialized(recordUserWindows); // step 1: every window that exists now (and is not tagged) is the user's
    await serialized(openInventoryIfMissing);
    await serialized(autoWatchTick);
  } else {
    await serialized(() => endVisit("switched off"));
    await browser.alarms.clear(RELOAD_ALARM);
    await browser.alarms.clear(AUTO_OFF_ALARM);
    await browser.alarms.clear(AUTO_WATCH_ALARM);
    // through the queue: a tick that is running finishes first (its tabs are then closed too) - a
    // teardown beside it left the tab the tick was opening playing while the extension was off
    await serialized(() => teardownAllWatch("master switch off"));
  }
  await refreshBadge();
}

browser.alarms.onAlarm.addListener(async (alarm) => {
  const cfg = await browser.storage.local.get("enabled");
  if (cfg.enabled === false) return;

  if (alarm.name === VISIT_ALARM) {
    serialized(() => endVisit("timeout"));
    return;
  }
  if (alarm.name === RELOAD_ALARM) {
    try {
      const { found } = await reloadInventoryTabs("scheduled");
      if (found === 0) await serialized(openInventoryIfMissing);
    } catch (e) {
      log("reload failed:", e);
    }
  } else if (alarm.name === AUTO_OFF_ALARM) {
    checkAutoOff();
  } else if (alarm.name === AUTO_WATCH_ALARM) {
    serialized(autoWatchTick);
    serialized(verifySweep);
  }
});

// ============================================================================
// messages from content scripts
// ============================================================================
browser.runtime.onMessage.addListener((msg, sender) => {
  if (!msg || !msg.type) return;

  switch (msg.type) {
    case "isWatchTab":
      return (async () => {
        const cfg = await browser.storage.local.get([
          "enabled", "autoWatchEnabled", "watchTabs", "watchList", "blockedChannels", "watchMeta",
          "inventoryCampaigns", "gameSlugMap", "campaignProgress",
        ]);
        if (cfg.enabled === false || !cfg.autoWatchEnabled || !sender.tab) {
          return { isWatchTab: false, activeGame: null, blockedChannels: [] };
        }
        const watchTabs = cfg.watchTabs || {};
        const slug = Object.keys(watchTabs).find((s) => watchTabs[s] === sender.tab.id);
        if (!slug) return { isWatchTab: false, activeGame: null, blockedChannels: [] };
        const game = (cfg.watchList || []).find((g) => g.slug === slug) || { slug, input: slug };
        const now = Date.now();
        const blockedForSlug = (cfg.blockedChannels || {})[slug] || {};
        const blockedChannels = Object.keys(blockedForSlug).filter((name) => blockedForSlug[name] > now);
        // a game entry's directory pick must not land on a channel another entry
        // already watches or pins ("Rust" next to "@streamer" playing Rust)
        if (!game.pinnedChannel) {
          const meta = cfg.watchMeta || {};
          for (const g of cfg.watchList || []) {
            if (g.slug === slug) continue;
            const taken = [g.pinnedChannel ? g.channel : null, meta[g.slug] && meta[g.slug].channel];
            for (const ch of taken) if (ch && !blockedChannels.includes(lcChannel(ch))) blockedChannels.push(lcChannel(ch));
          }
        }
        // a game entry that owns channel-restricted campaigns: a channel of their allow lists is picked first
        const preferredChannels = [];
        if (!game.pinnedChannel) {
          const byId = (cfg.inventoryCampaigns && cfg.inventoryCampaigns.byId) || {};
          const ctx = { metaById: byId, gameSlugMap: cfg.gameSlugMap || {}, watchList: cfg.watchList || [], progress: cfg.campaignProgress || {} };
          for (const id of entryExpectedCampaignIds(game, ctx)) preferredChannels.push(...cardChannels(null, byId[id]));
        }
        return { isWatchTab: true, activeGame: game, blockedChannels, preferredChannels: [...new Set(preferredChannels)] };
      })();

    case "directoryInvalid":
      return handleDirectoryInvalid(msg.slug, msg.actualPathname, msg.actualHref);

    case "directoryEmpty":
      return handleDirectoryEmpty(msg.slug);

    case "directoryUnknownCategory":
      return handleDirectoryUnknownCategory(msg);

    case "searchCategoryResult":
      return handleSearchCategoryResult(msg);

    case "visitCounts":
      return handleVisitCounts(msg, sender.tab);
    case "visitStep":
      return handleVisitStep(msg, sender.tab);

    case "visitGameMissing":
      return handleVisitMissing(msg, sender.tab);

    case "checkCampaigns":
      return handleCheckCampaigns(msg);

    case "reportBug":
      return reportBugToGitHub();

    case "exportDiagnostics":
      return exportDiagnosticsToFile();

    case "directoryPicked":
      return handleDirectoryPicked(msg.slug, msg.channel, sender.tab);

    case "channelOffline":
    case "channelGameChanged":
      return handleChannelUnusable(msg);

    case "channelRedirected":
      return handleChannelLeft(msg.slug);

    case "channelPlayingGame":
      return handleChannelPlayingGame(msg, sender.tab);

    case "pinnedChannelStatus":
      return handlePinnedChannelStatus(msg, sender.tab);

    case "gqlDropSignal":
      return handleGqlDropSignal(msg, sender.tab);

    case "inventoryProgress":
      return mergeInventoryProgress(msg.campaigns, msg.claimed);

    case "dropClaimed":
      return handleDropClaimed();

    case "claimAsk":
      return handleClaimAsk(msg);

    case "claimRelease":
      return handleClaimRelease(msg);

    case "claimNotLinked":
      return claimQueued(() => handleClaimNotLinked(msg));

    case "claimLinkReminder":
      return claimQueued(() => handleClaimLinkReminder(msg));

    case "claimRetroSuccess":
      return claimQueued(() => handleClaimRetroSuccess(msg));

    case "claimResult":
      return claimQueued(() => handleClaimResult(msg));

    default:
      return undefined;
  }
});

// ============================================================================
// react to relevant storage changes without needing a reload
// ============================================================================
browser.storage.onChanged.addListener(async (changes, area) => {
  if (area !== "local") return;

  if (changes.enabled) {
    const enabled = changes.enabled.newValue ?? true;
    logLifecycle("master switch", enabled ? "ON" : "OFF");
    if (enabled && !changes.enabled.oldValue) {
      // turned back on - drop the "auto-off: all collected" marker and the
      // stale all-done phase so the scheduler starts fresh
      await browser.storage.local.set({ enabledSince: Date.now(), completedAllAt: null, watchPhase: "idle" });
    }
    await applyEnabledState(enabled);
  }

  if (changes.autoWatchEnabled) {
    if (changes.autoWatchEnabled.newValue) {
      await serialized(autoWatchTick);
    } else {
      await serialized(() => teardownAllWatch("auto-watch turned off"));
    }
  }

  if (changes.watchList && !suppressWatchListReaction) {
    // read-modify-write of invalidSlugs / gameWaitUntil: through the same queue as every other writer of them
    await serialized(async () => {
      const cfg = await browser.storage.local.get(["watchList", "invalidSlugs", "gameWaitUntil", "campaignProgress", "roundState", "retiredCampaignIds", "noReading"]);
      // the list that is stored NOW, not the one in the event: with Firefox 66+ an event can arrive after later writes, and
      // pruning by an older list would delete the state of an entry that has been added (or renamed) since
      const slugs = new Set((cfg.watchList || []).map((g) => g.slug));
      const prevInvalidSlugs = cfg.invalidSlugs;
      const invalidSlugs = { ...(prevInvalidSlugs && !Array.isArray(prevInvalidSlugs) ? prevInvalidSlugs : {}) };
      for (const s of Object.keys(invalidSlugs)) {
        if (!slugs.has(s)) delete invalidSlugs[s];
      }
      // drop any manual wait-until date for a game that's no longer listed
      const gameWaitUntil = { ...(cfg.gameWaitUntil || {}) };
      let waitPruned = false;
      for (const s of Object.keys(gameWaitUntil)) {
        if (!slugs.has(s)) { delete gameWaitUntil[s]; waitPruned = true; }
      }
      // and the progress of an entry that is gone (it only grew)
      const campaignProgress = { ...(cfg.campaignProgress || {}) };
      let progressPruned = false;
      for (const s of Object.keys(campaignProgress)) {
        if (!slugs.has(s)) { delete campaignProgress[s]; progressPruned = true; }
      }
      // the round of an entry that is gone (and the campaigns it had retired) goes with it
      const roundState = { ...(cfg.roundState || {}) };
      const retiredCampaignIds = { ...(cfg.retiredCampaignIds || {}) };
      let roundPruned = false;
      for (const s of Object.keys(roundState)) if (!slugs.has(s)) { delete roundState[s]; roundPruned = true; }
      for (const s of Object.keys(retiredCampaignIds)) if (!slugs.has(s)) { delete retiredCampaignIds[s]; roundPruned = true; }
      const noReading = Object.fromEntries(Object.entries(cfg.noReading || {}).filter(([s]) => slugs.has(s)));
      if (Object.keys(noReading).length !== Object.keys(cfg.noReading || {}).length) await browser.storage.local.set({ noReading });
      const remembered = await browser.storage.local.get(["ignoredCampaigns", "reopenedCampaigns", "newCampaigns"]);
      for (const [k, v] of Object.entries(remembered)) {
        const kept = Object.fromEntries(Object.entries(v || {}).filter(([s]) => slugs.has(s)));
        if (Object.keys(kept).length !== Object.keys(v || {}).length) await browser.storage.local.set({ [k]: kept });
      }
      await browser.storage.local.set({ invalidSlugs, ...(waitPruned ? { gameWaitUntil } : {}), ...(progressPruned ? { campaignProgress } : {}), ...(roundPruned ? { roundState, retiredCampaignIds } : {}) });
    });
    await serialized(autoWatchTick);
    // re-resolve names / open-campaign status for the new list against
    // whatever snapshot is already stored (account-wide, so it covers a
    // just-added game too). Not awaited, so the popup's save returns
    // immediately.
    annotateWatchListFromCampaigns()
      .catch((e) => log("campaign annotate after watchList change failed:", e));
  }

  if (changes.tabQuota || changes.priorityMode) {
    await serialized(autoWatchTick);
  }

  // popup's language picker writes uiLang - the toolbar tooltip is localized
  if (changes.campaignCheckEnabled && changes.campaignCheckEnabled.newValue === false) {
    await serialized(async () => { const v = await getVisit(); if (v && v.kind !== "manual") await endVisit("automatic checks switched off"); });
  }

  if (changes.uiLang) {
    await refreshBadge();
  }

  // popup's per-game "start watching from <date>" picker writes gameWaitUntil
  // directly - re-run the scheduler so a newly-set date pulls a tab now, and
  // a cleared/passed one lets the game back in
  if (changes.startDateEdit && changes.startDateEdit.newValue) {
    await handleStartDateEdit(changes.startDateEdit.newValue); // the user's own edit (see handleStartDateEdit): a round is scheduled / moved / cancelled / started
  }
  if (changes.gameWaitUntil && !suppressWatchListReaction) {
    await serialized(autoWatchTick);
  }
});

// A tab that closes (by the user, Firefox, or us) leaves nothing behind: its entry in watchTabs / watchMeta /
// dropSignals / idlePinned and every in-memory per-tab map.
if (browser.tabs.onRemoved) {
  browser.tabs.onRemoved.addListener((tabId) => {
    for (const m of [pinnedTabState, lastPinnedReloadAt, lastPlaybackFlashAt, pinnedLastDiag, pinnedStuck, pinnedCardState, pinnedFlashedRun]) m.delete(tabId);
    serialized(async () => {
      const cfg = await browser.storage.local.get(["watchTabs", "watchMeta", "dropSignals", "idlePinned"]);
      const watchTabs = { ...(cfg.watchTabs || {}) };
      const slug = Object.keys(watchTabs).find((k) => watchTabs[k] === tabId);
      if (!slug) return;
      delete watchTabs[slug];
      const watchMeta = { ...(cfg.watchMeta || {}) }; delete watchMeta[slug];
      const dropSignals = { ...(cfg.dropSignals || {}) }; delete dropSignals[slug];
      const idlePinned = { ...(cfg.idlePinned || {}) }; delete idlePinned[slug];
      await browser.storage.local.set({ watchTabs, watchMeta, dropSignals, idlePinned });
    }).catch(() => {});
  });
}

// ---- runs when the background script loads (extension enabled / browser just started) ----
(async () => {
  const cfg = await browser.storage.local.get(["enabled", "enabledSince"]);
  // A fresh install has no `enabled` value: the popup shows "on" for it and so does this
  // function, but every scheduler check used to read a missing value as OFF - a new user saw
  // "on" and nothing happened. Write the default so the stored state is what everyone reads.
  if (cfg.enabled === undefined) await browser.storage.local.set({ enabled: true });
  const enabled = cfg.enabled !== false;
  if (enabled && !cfg.enabledSince) {
    await browser.storage.local.set({ enabledSince: Date.now() });
  }
  await resetStateForNewBrowserSession();
  // a check page left by the last run (restart, reload of the extension) is closed; the user's own tabs are not
  await serialized(async () => { await endVisit("left over from the last run"); await sweepVisitTabs(null); });
  await purgeClaimNotices().catch(() => {});
  await applyEnabledState(enabled);
})();

if (browser.runtime.onInstalled) {
  browser.runtime.onInstalled.addListener(async () => {
    const { enabled } = await browser.storage.local.get("enabled");
    if (enabled === undefined) await browser.storage.local.set({ enabled: true });
  });
}
