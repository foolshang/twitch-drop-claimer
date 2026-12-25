# History

Chronological log of notable problems found and how they were fixed.

## 2026-08-13 — Initial build

Built the core extension: a master enable/disable toggle (popup + toolbar
badge) that fully stops all timers, observers, and tab activity the moment
it's switched off, plus a first version of auto-watch that followed a
prioritized game list, picked the lowest-viewer live channel with drops
enabled, tracked per-campaign inventory progress, and auto-skipped games
that were already completed, expired, or invalid. Added a Node-based test
harness that runs the real `content.js`/`background.js` logic (via a
stubbed `browser.*` API) to check for toggle-leak and no-activity-after-off
regressions, plus the initial `scripts/submit-amo.js` AMO submit workflow.

## 2026-08-13 — AMO credential leak via npx debug logging

**Problem:** `submit-amo.js` invoked `web-ext` through `npx`, which under
its own debug logging captured the plaintext `--api-secret` argument —
meaning the AMO secret could end up in npm/npx debug logs on disk.

**Fix:** Invoke a locally-installed `web-ext` binary directly instead of
going through `npx`, and add a blanket redaction safeguard over all script
output for any environment variable whose name contains `SECRET`, `KEY`,
or `TOKEN`. Also added `WEB_EXT_API_KEY`/`WEB_EXT_API_SECRET` as an
accepted fallback credential pair (matching `web-ext`'s own flag naming),
alongside the original `AMO_JWT_ISSUER`/`AMO_JWT_SECRET`.

## 2026-08-13 — Auto-watch redesigned from single-tab to multi-tab

**Problem:** The original auto-watch scheduler watched one game at a time
("one game at a time" model), but Twitch watch-time actually accrues
independently per tab/channel — so serializing games behind each other was
leaving watch-time on the table for no reason.

**Fix:** Replaced it with a concurrent one-tab-per-eligible-game model, up
to a configurable quota (default 3). Each game's tab closes on its own the
instant that game is fully claimed, expires, or becomes invalid, without
affecting the other open tabs; once every game in the list is done, all
tabs close and the badge shows done. Added a priority mode setting
(list-order default, or soonest-expiry-first with a fail-closed fallback
to list order when an expiry date can't be parsed) to decide which queued
games get a tab first once the list exceeds the quota. Also moved muting
from clicking Twitch's own in-page mute button to the browser-level
`browser.tabs.update({muted: true})`, and added
`test/auto-watch-multi-tab.test.js` plus a grep-audit to verify every
`tabs.create`/`tabs.update` call explicitly passes `active: false` and
that `windows.update({focused: true})` is never called anywhere.

## 2026-08-14 — AMO metadata shape wrong; pending review mistaken for failure

**Problem:** The first real submission to AMO (v0.4.0, listed channel)
surfaced two issues that only showed up by actually submitting:
1. `scripts/amo-metadata.json` had `license` at the top level; AMO expects
   it nested under `version.license`, and listed submissions also require
   `categories`, which weren't being sent at all.
2. The submission passed validation and was correctly awaiting manual
   review (expected/normal for a first listed version), but `web-ext`'s
   CLI was timing out waiting for that approval and `submit-amo.js` was
   treating the timeout as a hard failure.

**Fix:** Corrected `amo-metadata.json` to nest `license` under
`version.license` and added `categories`. Changed `submit-amo.js` to tee
the sign step's output (instead of only inheriting stdio) so it can detect
the specific "Approval: timeout exceeded" message, log the AMO
review-status URL, and record the submission in
`.amo-submitted-versions.json` as `pending` rather than throwing.

## 2026-08-14 — No working way to prevent sleep during auto-watch

**Problem:** Auto-watch's background tabs stop accruing Twitch watch-time
if the machine sleeps. Investigated two potential fixes and confirmed live
that neither works in Firefox:
- `browser.power` — the API doesn't exist in Firefox at all.
- Screen Wake Lock API (`navigator.wakeLock.request()`) — throws
  `NotAllowedError: The requesting document is hidden`, because every
  auto-watch tab is created with `active: false` (by design, to avoid
  stealing focus), and the Wake Lock API refuses to grant a lock to a
  hidden document.

**Fix:** No programmatic mitigation exists, so a manual-workaround path
was added instead: the popup now shows a collapsible warning whenever
auto-watch actually has a tab open, explaining why sleep isn't prevented
automatically and linking the Windows power-settings steps (plus a
`powercfg` one-liner) to disable sleep manually.

## 2026-08-25 — Auto-watch tabs wasted on "fake category" streams

**Problem:** A game's drops directory can list a channel that isn't
actually broadcasting with that game's drop campaign attached (wrong/fake
category), so a watch tab parked there never accrues progress - silently
burning a slot out of the tab quota for as long as that channel stays live.

**Fix:** Added a drop-status verification layer. Two new content scripts,
`gql-bridge.js` (isolated world, `document_start`) and `inject.js` (page
world, injected as an external `<script src>` since twitch.tv's CSP blocks
inline scripts), passively observe Twitch's own GraphQL traffic to
`gql.twitch.tv` - matched by the request array's `operationName` (stable
across deploys, unlike the paired persisted-query hash) rather than by
issuing any request of its own - and relay two signals to background.js:
`DropsHighlightService_AvailableDrops` (which campaigns, if any, are
attached to the channel actually live right now) and `Inventory`
(account-wide minutes-watched per campaign). `verifyDropStatus()` in
background.js combines these with the existing `campaignProgress` data: an
empty campaign list on the channel is an immediate "fake category" verdict
(after a short settle window); otherwise, if minutes-watched hasn't moved
since the channel was picked after a longer verify delay, it's treated the
same way. Either case rotates the same tab back to its directory page via
`rejectChannel()` (same-tab `tabs.update`, `active:false`, matching the
file's existing tab-etiquette rule) and records the channel in a
per-slug `blockedChannels` cooldown so the directory-page picker in
content.js (`pickBestChannel()`) skips it on the re-pick. Added
`test/drop-verification.test.js` covering both signal paths and the
tab-etiquette audit for the new `tabs.update` call; GQL operation names and
field paths are flagged as best-effort, same as the file's existing DOM
selectors, since Twitch's API is private/undocumented and needs
verification against real traffic before relying on it in production.

## 2026-08-26 — Drop-status verification's GQL signal never fired; redesigned around the inventory page instead

**Problem:** The channel-tab GQL signal added the day before (previous
entry) never actually worked. Root-caused with real instrumentation rather
than guessing: added a `debugGql`-gated `[gql-debug]` logging layer plus a
throwaway unconditional "bisect" layer (raw execution-proof pings from
every link in the chain: content script injection, the MAIN-world script,
every message reaching background.js, storage reads) to narrow it down
step by step. Two separate root causes were found along the way, one
red herring and one real:
- First bisect round found *zero* instrumentation output at all, including
  lines that should have been unconditional. Cause: the loaded extension
  in Firefox was a stale `.xpi` built before the debug edits, not the
  live source folder - about:debugging's "Reload" reloads whatever was
  originally selected, not the "correct" copy. Fixed by reloading from
  `manifest.json` directly; also added a `BUILD_MARKER` string
  (`shared.js`) logged unconditionally by `background.js` at startup, so
  "am I running the current code" is a one-glance check going forward
  (see `~/.claude/CLAUDE.md`'s new global rule on this).
- With the correct build actually loaded, real logs from a real pinned
  watch tab (`tab=225`, `slug=marvel-rivals`) showed 195+ real GQL
  operationNames captured over one session - none of them
  `DropsHighlightService_AvailableDrops`, or drops-related at all. Twitch
  apparently only issues that query from a mounted, visible player UI
  component, which a background/pinned `active:false` tab never mounts.
  This data source cannot work for this extension's tab model, full stop.
  (Also found along the way, and initially mis-recorded here as "the
  `Inventory` name was simply wrong": `Inventory` *is* a real operationName -
  it did fire, once, on a real `/drops/inventory` page session (`seq=11` in
  the captured log) - but only once per page load, not on any cadence
  useful for tracking live progress. `DropsInventoryRewardGroupStatus`,
  also real, fires there repeatedly instead, making it the more promising
  candidate if a future extractor is written for it.)

**Fix:** Redesigned `verifyDropStatus()` in `background.js` to stop
depending on any channel-tab GQL signal and read `campaignProgress[slug]`
instead - the same DOM-scraped-from-`/drops/inventory` data
`mergeInventoryProgress()` already maintained for the auto-skip logic
(`content.js`'s `parseInventoryCampaigns()`). It baselines a channel's
`claimed` reward-tier count and `timeRemainingMin` shortly after picking
it, and rotates the tab if neither has moved by a later reading; if
neither number is usable at all (`timeRemainingMin` never parsed and
`claimed` never moved), that's "can't tell" rather than "it's stuck" and
fails closed to keep watching. `VERIFY_DELAY_MS` was bumped from 100s to
`RELOAD_PERIOD_MIN + 2` minutes (~17 min) - short enough was actively
dangerous here, since content.js re-scrapes the DOM every 60s regardless
of whether Twitch's underlying numbers actually changed, so a short delay
would mostly measure "did we happen to re-scan" and false-positive-reject
working channels; the delay needs to span the inventory tab's own 15-minute
hard-reload cycle to have a real chance at a genuinely fresh number.
`gql-bridge.js`/`inject.js` (MAIN-world content script, replacing an
earlier `<script src>` approach - unrelated to this fix, done during the
same debugging session once a stale-CSP theory needed ruling out) are kept
only for `[gql-debug]` exploration of `DropsInventoryRewardGroupStatus`'s
payload shape (a `RAW_DUMP_OPS` raw-body dump), in case a future extractor
for it turns out to be more precise than the DOM scrape. Rewrote
`test/drop-verification.test.js` for the new `campaignProgress`-based
signal (4 cases: stuck → rotates, `timeRemainingMin` decreasing → keeps
watching, `claimed` increasing → keeps watching, no usable signal at all →
fails closed).

## 2026-08-26 — Watch tab stuck on an offline channel; added a fast, DOM-independent detector

**Problem:** A different failure mode from "fake category" (previous
entry): a channel that *was* live and crediting drops stopped broadcasting
while its watch tab was still parked on it, and nothing rotated it away.
content.js's `looksLive()`/`looksOffline()` DOM check already existed
(60s interval) but its selectors were never verified against Twitch's
actual current markup - same unverified-best-effort caveat as the rest of
this file's DOM heuristics.

**Fix, two parts:**
- `handleChannelLeft()` (fires on `channelOffline`/`channelRedirected`,
  content.js's existing DOM-based detection) now also blocklists the
  channel it just left for a short cooldown (`OFFLINE_BLOCK_COOLDOWN_MS`,
  20 min - shorter than the fake-category `CHANNEL_BLOCK_COOLDOWN_MS`,
  since going offline isn't a permanent property of a channel). Without
  this, content.js's directory picker (`pickBestChannel()`, no live-status
  check of its own) could immediately re-pick the same channel again before
  Twitch's own directory listing caught up, producing a tight
  pick→bounce→re-pick loop.
- Added a second, DOM-independent detection layer:
  `verifyPlaybackSweep()` in `background.js` watches for silence on
  `SendEvents` (Spade video-playback telemetry - confirmed firing every
  few seconds on a real watch tab via `[gql-debug] op` capture) relayed
  through the existing gql-bridge.js/inject.js `opSeen` messages, which
  are otherwise unrelated to drops. `ClientSideAdEventHandling_
  RecordAdEvent` (also confirmed firing periodically) is tracked as a
  supplementary "any sign of life" signal only, deliberately never trusted
  alone - it's ad telemetry, so an ad-free account (Turbo, or subscribed to
  the channel) would never fire it even while genuinely watching a live,
  crediting stream. Silence past `PLAYBACK_SILENCE_MS` (3 min, generous
  enough to survive an ad break or buffering stall) triggers the same
  blocklist-and-bounce-to-directory flow, and can catch a stopped stream
  in minutes instead of the fake-category check's 17-minute
  `VERIFY_DELAY_MS`. Beacon timestamps are kept in an in-memory map
  (`beaconHeartbeat`), not `storage.local` - SendEvents fires too often for
  that to be worth persisting.
- Refactored the shared "stop watching this channel" bookkeeping
  (blocklist + clear `watchMeta`/`dropSignals`) out of `rejectChannel()`
  into a plain `clearWatchAndBlocklist()` helper, now used by all three
  triggers (fake-category rejection, offline/raid, playback-beacon
  silence) so they can't drift apart. Deliberately never wraps itself in
  `serialized()` - nesting a second `serialized()` call inside a caller
  that's already the running task at the end of the shared chain would
  deadlock.
- Added `test/playback-beacon.test.js` (4 cases: silence past the
  threshold → rotates, recent SendEvents → keeps watching, a recent
  ad-event alone → also keeps watching, never having seen any beacon at
  all → fails closed).

Left as-is for now: content.js's DOM check and its unverified selectors -
not touched, kept running in parallel as a second, independent signal.

## 2026-08-26 — Playback-beacon silence rotated live channels; reverted to a single decision-maker

**Problem:** The playback-beacon-silence mechanism from the previous entry
rotated channels that were still genuinely live and crediting drops -
worse than the tab-stuck-on-offline problem it was built to fix, since it
actively threw away good progress instead of just being slow to react to
bad channels.

**Fix:** Removed the mechanism entirely - `PLAYBACK_BEACON_OP`/
`AD_BEACON_OP`/`PLAYBACK_SILENCE_MS`/`beaconHeartbeat`/
`recordPlaybackBeacon()`/`verifyPlaybackSweep()`, its wiring into the
1-minute alarm and `handleGqlOpSeen`, and `test/playback-beacon.test.js`,
all gone. Went further than a plain revert, though, per explicit
direction: unified "fake category" and "genuinely went offline" into a
single decision-maker instead of the two-mechanism design both this and
the previous entry had, since they're the same observable symptom
(campaign progress stops moving) with the same fix (rotate) - no reason to
let either DOM state or GQL beacons decide on their own ever again, only
`verifyDropStatus`'s campaign-progress comparison may reject a channel now:
- `handleChannelLeft()` (still fired by content.js's DOM `looksLive()`/
  `looksOffline()` check) no longer touches `watchMeta`/blocklists
  anything - it's now log-only. The DOM check still provides its one real
  benefit (the tab physically leaves a dead channel fast, via content.js's
  own same-tab navigation, which was never something background.js
  controlled anyway) without being able to reject a channel on a possibly-
  wrong read.
- New failure mode that came with removing the DOM-triggered blocklist:
  content.js's directory picker has no live-status check of its own, so it
  can re-select the exact same (possibly dead) channel right after content.js
  bounces away from it, before Twitch's own listing catches up. Fixed by
  making `handleDirectoryPicked()` recognize a same-channel re-pick and
  preserve the existing `watchStartedAt`/baseline instead of resetting -
  otherwise the verify clock would restart every bounce and a genuinely
  dead channel would never accumulate the elapsed time `verifyDropStatus`
  needs to ever judge it, stalling forever instead of eventually rotating.
- `rejectChannel()` reverted back to fully self-contained (undoing the
  `clearWatchAndBlocklist()` extraction from the previous entry) - once
  `handleChannelLeft()`/`verifyPlaybackSweep()` no longer needed it, it had
  exactly one caller, so the shared-helper abstraction wasn't earning its
  keep any more.
- Accepted, explicit tradeoff: an offline channel can now take up to
  `VERIFY_DELAY_MS` (17 min) to rotate away, same as a fake-category
  stream - worse latency, but nothing can ever again wrongly reject a
  channel that's actually fine, which matters more.
- `test/drop-verification.test.js`: replaced the now-wrong "offline
  blocklists the channel" test with three that lock in the corrected
  behavior - a DOM-only offline/redirect report never rejects on its own,
  a same-channel re-pick preserves the verify clock, and a genuinely
  different channel still resets it as before.

Also captured along the way, not yet used for anything: real traffic from
a watch tab showed `DropChannelCampaignsProgress` firing (unlike
`DropsHighlightService_AvailableDrops`, which never fires there at all) -
added to `inject.js`'s `RAW_DUMP_OPS` to read its actual payload via
`[gql-debug] rawOp` before deciding whether it's a viable faster
alternative to the DOM-scraped campaign progress. Investigation only, not
wired into any decision - the point of this entry was to stop letting
anything but campaign progress make that decision.

## 2026-08-27 — Two bugs found from an overnight run: DOM false-positive, and a one-shot verify clock

**Problem, found from a real overnight auto-watch run:** a watch tab sat
on `coachdsr` long after that channel had actually ended its stream -
`[dom-debug]` showed `looksLive=true` on every single check for the rest
of the run. Two separate root causes, not one:

1. `looksLive()`'s second check - a broad, unscoped
   `[class*='live-indicator']` match - was reading some *other* channel's
   "LIVE" badge out of the sidebar (Followed/Live Channels list), not
   anything about the channel actually being watched. Confirmed from the
   same `[dom-debug]` capture: `hasAnimatedViewers` correctly tracked
   live/offline the whole session (`true` for a real live channel later in
   the run, `false` throughout the dead `coachdsr` session), while
   `hasLiveIndicatorClass` stayed stuck `true` through the whole offline
   session, and the `bodyTextSnippet` captured at the same moments showed
   only sidebar content - no player-related text at all. Because
   `!looksLive() && looksOffline()` short-circuits, `looksOffline()`'s own
   selectors were never even evaluated the entire time, so this one check
   alone explains the whole stuck tab.
2. Separately, and worse: `verifyDropStatus()` never re-baselined after a
   channel passed its first progress check. Once `claimed`/`timeRemainingMin`
   showed *any* movement relative to the original baseline, the code just
   returned - leaving that original baseline in `watchMeta` forever. Every
   later sweep then compared the *current* reading against that same
   ever-more-stale original baseline, which will show "moved since then" for
   as long as *any* progress ever happened after the channel was first
   picked - permanently, even if the channel then went completely dead.
   Effectively a one-shot check disguised as a recurring one: it ran every
   minute like it was supposed to, but after the first successful pass a
   channel became permanently exempt from ever being judged again.

**Fix:**
- `looksLive()` (`content.js`) now checks only the animated-viewer-count
  selector - the one confirmed correct in both directions from real
  capture. The broad live-indicator-class check is dropped rather than
  reintroduced scoped to a player container, since there's no real DOM
  captured yet to build that scoped selector from; `hasLiveIndicatorClass`
  stays in `reportChannelDomDebug`'s diagnostic payload in case that's
  useful data for a future scoped version.
- `verifyDropStatus()` (`background.js`) now re-baselines
  (`baselineCapturedAt`/`baselineClaimed`/`baselineTimeRemainingMin`) every
  time it finds real progress, instead of only capturing a baseline once
  and comparing against it forever. The verify-delay gate itself moved from
  "time since `watchStartedAt`" to "time since `baselineCapturedAt`" to
  match - this is what actually makes it a rolling, repeating check: every
  `VERIFY_DELAY_MS` window either shows movement (re-baseline, keep
  watching) or doesn't (reject), and a channel can never again become
  permanently exempt just by passing once.
- Added `[verify]`-tagged logging (unconditional, not gated on `debugGql` -
  this is normal operational visibility, not a diagnostic toggle) at every
  decision point in `verifyDropStatus()`: waiting on a fresh reading,
  baseline captured, waiting out the verify window, re-baselining with the
  before/after numbers, no usable signal (fail closed), and rejecting -
  so what each verify round actually decided is visible from the
  background console without needing to reason about the code.
- `test/drop-verification.test.js`: added
  `testStopsProgressingAfterOneGoodWindowStillRotates`, which locks in the
  fix directly - a channel that re-baselines after one good window must
  still get rejected on the *next* window if it stops progressing, not be
  shielded forever by the earlier good check. The four pre-existing
  progress-comparison tests were updated to backdate `baselineCapturedAt`
  (not just `watchStartedAt`) to match the new gating.

## 2026-08-28 — A genuinely correct category got permanently blacklisted as "invalid"

**Problem:** The popup showed `path-of-exile-2` as "ไม่พบเกมนี้" (category not
found) even though it's a real, correct slug that had been actively
watched with real progress earlier in the same session. `handleDirectoryInvalid()`
- triggered when content.js's directory-page check finds the tab redirected
away from `/directory/category/<slug>` - recorded slugs in a plain array
with no way to ever clear an entry short of removing and re-adding the
game in the popup (which resets `invalidSlugs` via the `watchList` change
listener). Whatever caused the false "redirected away" read here (not yet
diagnosed - a timing/race in the 5s directory-check interval is the likely
suspect, not a wrong slug), the real bug is that a *transient* misread
became a *permanent* one.

**Fix:** `invalidSlugs` changed from an array (permanent) to an object
mapping slug -> retry-after timestamp (`INVALID_SLUG_RETRY_MS`, 45 min -
same pattern `EMPTY_COOLDOWN_MS`/`CHANNEL_BLOCK_COOLDOWN_MS` already use
elsewhere in this file: never permanently give up on a signal that might
be wrong). `isGameDone()` now checks the timestamp instead of array
membership; the existing per-minute `autoWatchTick` sweep picks the game
back up on its own once the cooldown passes - no popup action needed. Old
array-shaped `invalidSlugs` data from before this change is tolerated
(treated as empty) rather than crashing anything, in `background.js` and
`popup.js` both. content.js's redirect-detection message now also carries
the actual `location.pathname`/`location.href` it landed on, logged
unconditionally in `handleDirectoryInvalid()`, so a real recurrence can
actually be root-caused instead of guessed at - the same instrumentation-
first approach used throughout this file's history. popup.js's detail text
for the "invalid" badge now says how long until the automatic retry and
that persistent recurrence against a correct name is probably a detection
bug, not a typo. Added `testInvalidSlugRetriesAfterCooldown` to
`test/auto-watch-multi-tab.test.js`.

Still open: why the false redirect happened in the first place. Watching
for the `location.pathname`/`href` this now logs the next time it recurs.

## 2026-08-28 — Inventory progress selector was completely stale; Twitch also dropped game names from cards entirely

**Problem:** `[verify]` sat on "no fresh inventory reading yet" indefinitely
- `parseInventoryCampaigns()`'s reward-element selector
(`[data-test-selector*="DropsCampaignInProgressRewardPresentation"]`)
matched zero elements on a real, logged-in `/drops/inventory` page,
confirmed live via a browser-console script rather than assumed. Twitch
renamed the whole component family to `DropsCampaignInProgressDescription-*`.
Worse: even fixing the selector name wouldn't have been enough - further
live capture found the current cards don't display the game's name as text
anywhere at all any more (the `h1-h5` heading `closestCampaignCard()` used
to find only ever matched unrelated page-level headings like "Drops &
Rewards"/"Claimed"; a page-wide text search for "Marvel Rivals"/"Path of
Exile 2" only found matches in the unrelated followed/live-channels
sidebar, never inside a drop card). The DOM-only "read a name off the
card" design this whole file was built on no longer has a name to read.

**Fix:**
- Card boundary: found live that each card is only identifiable by its
  boxart `<img data-test-selector="DropsCampaignInProgressDescription-
  game-card-image">`. `findCampaignCardBoundary()` walks up from that img
  counting `querySelectorAll` matches of the same selector, stopping at
  the ancestor that uniquely contains exactly one - robust to the
  surrounding styled-components hash classes (which carry no stable
  meaning across Twitch deploys), confirmed against 7 real cards on one
  page, correctly separated every time.
- Game identification: the boxart `<img>` src encodes a numeric id
  (`.../{id}_IGDB-285x380.jpg`) confirmed live to equal Twitch's own GQL
  `game.id` field exactly (checked against a real, non-tracked Division 2
  campaign - id `504463` matched on both sides). `inject.js` gained a
  `DropChannelCampaignsProgress` extractor whose only job is teaching
  `background.js` that `game.id -> game.name` mapping (`gameIdMap` in
  `storage.local`, merged in `handleGqlDropSignal`'s new `"gameIds"`
  branch, handled before - not through - the per-slug/per-tab gate since
  it's global data, not tied to any one watch tab). `parseInventoryCampaigns()`
  now takes `gameIdMap` and looks a card's boxart id up in it instead of
  reading any name from the page; an id not learned yet is skipped, not
  guessed at - it picks itself up on a later scan once background.js has
  seen that game.id somewhere.
- Reward-tier progress: switched from regex-parsing "N/M min" text (a
  pattern that no longer appears anywhere) to reading each tier's own
  `[role="progressbar"]` `aria-valuenow`/`aria-valuemax` directly - real
  capture confirmed this is already a clean 0-100 percentage. Remaining
  minutes are still estimated (for `timeRemainingMin`, unchanged field
  name/shape for `verifyDropStatus`/popup) from "N% of X hours"/"N% of X
  minutes" text found right next to each tier's own bar, best-effort like
  everything else DOM-based in this file - if that text isn't found for a
  tier, its percentage still counts correctly, only its contribution to
  the minutes estimate is skipped.
- Also found and fixed along the way, from the same live captures: the
  `expired` regex required the literal phrase "this drop...no longer/
  unavailable", but the real text is "This reward is no longer
  available." (confirmed only appearing on cards whose campaign period
  had actually already passed, never on still-active ones) - loosened to
  match "no longer available"/"unavailable" without requiring "drop" or
  "reward" specifically.
- Added `jsdom` as a devDependency (test-only - content.js itself still
  has zero runtime dependencies) and `test/inventory-parse.test.js` (5
  cases, built from real captured card structure): matches by boxart id
  ignoring the visible campaign-period text, an unlearned id is skipped
  rather than guessed, percent/claimed read directly from the progress
  bar, two adjacent cards stay independent, and the corrected expired/
  accountNotConnected text detection.

Still open: whether `DropChannelCampaignsProgress` (the `gameIdMap`
source) ever actually fires with `game.id`/`game.name` for the specific
games being tracked (`marvel-rivals`, `path-of-exile-2`) rather than just
the unrelated Division 2 campaign it's been observed on so far - if it
never does, `gameIdMap` never learns those ids and this whole fix stays
inert (fails closed: no progress reported, same symptom as before, not a
regression). Needs a live run to confirm.

## 2026-08-28 — `DropChannelCampaignsProgress` never fired for tracked games; trying `Inventory` instead

A ~85s real capture (BUILD_MARKER `2026-08-28-r2`) covering all three
tracked watch tabs (`marvel-rivals`, `path-of-exile-2`,
`tom-clancys-the-division-2`, all headless/`active:false` auto-watch
tabs) showed zero `DropChannelCampaignsProgress` operations and
therefore zero `[gameIdMap] learned:` lines - only `SendEvents` (Spade
telemetry) and unrelated named operations
(`BulkAllActiveHypeTrainStatusesQuery`, `WithIsStreamLiveQuery`, etc).
This is consistent with the same "needs a mounted, visible player UI"
gating already confirmed for `DropsHighlightService_AvailableDrops` -
the one earlier `DropChannelCampaignsProgress` sighting was from an
untracked tab, likely one the user had open and visible themselves, not
a headless auto-watch tab.

Rather than keep waiting on a signal that may never fire for headless
tabs, re-added `Inventory` to `inject.js`'s `RAW_DUMP_OPS` (it was
removed earlier as "confirmed real but useless for live progress since
it only fires once per page load" - true, but irrelevant for
`gameIdMap`, which only ever needs one fresh id->name read per inventory
reload cycle anyway, and the inventory page is reloaded every
`RELOAD_PERIOD_MIN` regardless). Its pre-redesign extractor only ever
read `game.displayName`; whether `game.id` sits right next to it in the
same response was never actually checked. If it does, `Inventory` is a
strictly better `gameIdMap` source than `DropChannelCampaignsProgress` -
it's confirmed to fire on the inventory page itself, with no dependency
on any channel tab's player UI being mounted. Not yet wired into
`EXTRACTORS`/`gameIdMap` - this only captures the raw body so the real
schema can be confirmed instead of guessed. BUILD_MARKER bumped to
`2026-08-28-r3`.

Still open: same as above, plus whether `Inventory`'s response actually
carries `game.id` alongside `game.displayName`. Needs a live capture of
its raw body (`[gql-debug] rawOp` for `op=Inventory`) to confirm before
wiring it into `gameIdMap`.

## 2026-08-28 — `Inventory`'s raw body confirmed `game.id`; wired it into `gameIdMap` as the primary source

Live capture (BUILD_MARKER `2026-08-28-r3`, tab=2, the visible
/drops/inventory tab) caught `op=Inventory`'s real response:
`currentUser.inventory.dropCampaignsInProgress[].game` carries `id`,
`slug`, `name`, and `boxArtURL` together - and it fired with entries for
*both* currently-tracked games in the same response
(`{"id":"1264310518","slug":"marvel-rivals","name":"Marvel Rivals",...}`
and `{"id":"504463","slug":"tom-clancys-the-division-2","name":"Tom
Clancy's The Division 2",...}`), not just the previously-seen untracked
Division 2 campaign. Confirms the schema and resolves the "still open"
question from the previous entry.

Added an `Inventory` extractor to `inject.js`'s `EXTRACTORS` (alongside
the existing `DropChannelCampaignsProgress` one, kept as a harmless
bonus in case it ever fires) - both emit the same `{kind: "gameIds",
games}` signal shape already handled by `handleGqlDropSignal` in
background.js, so no change was needed there. `Inventory` is now the
reliable, confirmed-firing-on-the-actual-inventory-page source for
`gameIdMap`; `DropChannelCampaignsProgress` (confirmed, in the previous
entry, to never fire from a headless auto-watch tab) is no longer
depended on for anything. BUILD_MARKER bumped to `2026-08-28-r4`.

Not yet confirmed: whether `parseInventoryCampaigns()` in content.js now
actually matches cards and reports moving percentages end-to-end with a
populated `gameIdMap` - the reload that will exercise this new
`Inventory` extractor for the first time has not happened yet at the
time of this entry. Needs a live run: reload the extension (not just the
page - the extractor change lives in `inject.js`, a content script,
which only re-injects on a full extension reload), then check for
`[gameIdMap] learned:` in the background console and watch the popup's
"เหลือดูอีก ~N นาที" for movement.

## 2026-08-28 — `gameIdMap` confirmed working live; found and fixed a same-slug/multiple-campaign-cards bug it exposed

Reload confirmed the `Inventory` extractor works exactly as expected:
`[gql-debug] signal ... op=Inventory kind=gameIds` fired with both
tracked games' ids resolved (`1264310518` -> Marvel Rivals, `504463` ->
Tom Clancy's The Division 2).

That same reload's log immediately showed a second, previously-invisible
problem: `marvel-rivals expired - closed its tab` followed right away by
`opened watch tab for marvel-rivals tab=46 (3/3)` - a pointless
close-then-reopen that throws away the just-picked channel's verify
baseline/watch clock for no reason. Root cause: the real inventory page
had *two* Marvel Rivals campaign cards showing at once - an old one past
its end date ("Ignite MSF 2026 Day 1", `status:"EXPIRED"` in the GQL
data) alongside a current active one - both sharing the same boxart id
and therefore the same slug. `parseInventoryCampaigns()` was returning
one result *per card*, so a game with two simultaneous campaigns
produced two same-slug entries in the array background.js's
`mergeInventoryProgress` sends to `progress[slug]`; whichever entry
landed last in DOM order silently won. In the order this reload actually
had (expired card first, active card second), the tab got closed
because of the expired entry, then the active entry immediately
overwrote `progress["marvel-rivals"]` back to non-expired, so the very
next `autoWatchTick()` saw the game as still eligible and reopened a
fresh tab - explaining the exact log sequence observed, at the cost of a
wasted channel pick and reset verify clock. Worse, reasoned through (not
observed this time, since DOM order happened to favor recovery): if the
expired card had landed *last* in DOM order instead, the opposite would
happen - a genuinely still-active campaign would get permanently marked
`expired` and the game would be dropped from the watch list for good.

Fixed in `content.js`: added `dedupeBySlugPreferringActive()`, run on
`parseInventoryCampaigns()`'s results before they leave the function -
collapses same-slug entries to one, preferring any non-expired card over
an expired one regardless of DOM order, and only lets a slug end up
`expired` when every one of its cards is. Added two regression tests to
`test/inventory-parse.test.js` covering both DOM orderings (expired
card first / active card first) - both must resolve to the single
active, non-expired result. BUILD_MARKER bumped to `2026-08-28-r5`.

Still open: whether `parseInventoryCampaigns()` now reports correctly
moving percentages end-to-end for `path-of-exile-2` too - no
path-of-exile-2 campaign card appeared in any capture so far (only
marvel-rivals and tom-clancys-the-division-2), so `gameIdMap` has not
yet had a chance to learn that game's id. Not a regression - just not
yet observed live.

## 2026-09-01 — `looksOffline()` selector verified against a real channel-page DOM (was stale)

**Problem:** `content.js`'s `looksOffline()` still led with
`.channel-status-info--offline`, a selector that had never been checked
against Twitch's current channel-page markup - same unverified-best-effort
caveat the earlier entries kept flagging. `[dom-debug]` logs also showed
`liveIndicatorClass=true` sticking on an offline channel, which read as a
recurrence of the 2026-08-27 sidebar-contamination bug even though that
selector had already been demoted to diagnostic-only.

**How it was captured (no more guessing at selectors):** copied the real
logged-in Firefox profile (`Profiles/yr6i5i91.default-release`, the one
whose `cookies.sqlite` was current) to `D:\ff-twitch-profile`, stripped
the permanently-installed `twitch-drop-auto-claimer@foolshang` 0.5.0 .xpi
out of the *copy* so it wouldn't clash with web-ext's temporary install
(without this, `web-ext run` would have been debugging the stale signed
build, not the working tree - exactly the "are you even running the new
code" trap), then `web-ext run --firefox-profile=D:\ff-twitch-profile
--verbose` (no `--keep-profile-changes`). web-ext launches Firefox with
`-start-debugger-server <port>` (port read from the `--verbose`
`Firefox args:` line); a second RDP client (same wire format as
`node_modules/web-ext/lib/firefox/rdp-client.js`) attached to that port,
found the twitch.tv tab's `consoleActor`, and dumped
`document.documentElement.outerHTML` + a targeted selector probe for a
live channel (`warframe`) and an offline one (`ghazzytv`, autohosting).

**What the capture showed:**
- `.channel-root` - the single element wrapping the whole channel page -
  carries React-state-driven, viewed-channel-scoped modifiers:
  `.channel-root--live` when live; `.channel-root__player--offline` +
  `.channel-root__info--offline` when offline. Cleanly mutually exclusive
  (1/0 either way) across 2 live + 2 offline channels. Never in the
  sidebar.
- `.channel-status-info--offline` (the old selector) matched **zero**
  elements in *both* dumps - fully stale. An autohosting-while-offline
  channel now uses `.channel-status-info--autohost`;
  `.channel-root__info--offline` covers that too.
- `[data-a-target="animated-channel-viewers-count"]` (current
  `looksLive()`) still tracked correctly: 1 live / 0 offline. Left as-is.
- The old `[class*='live-indicator']` fragment would have matched *more*
  on the offline page (3) than the live one (2) - a `live-indicator-container`
  in the offline-hero recommendations plus sidebar badges. Confirms it was
  right to drop.

**Fix (`content.js`):** `looksOffline()` now checks
`.channel-root__player--offline, .channel-root__info--offline` (verified
scoped offline signal) instead of the stale `.channel-status-info--offline`;
the content-gate guard and the offline-recommendations-carousel / text
checks are unchanged. `reportChannelDomDebug()` gained `hasChannelRootLive`
/ `hasChannelRootOffline`, logged by `background.js`'s `[dom-debug]` line.
New `test/channel-live-detection.test.js` runs the real `looksLive()`/
`looksOffline()` against jsdom fixtures built from the capture, including
a sidebar full of *other* channels' LIVE badges that must not keep a dead
channel's tab from rotating (the 2026-08-27 regression, locked in). The
new predicate was also re-evaluated live over RDP on all four channels:
live -> stay, offline -> rotate, 4/4. BUILD_MARKER bumped to
`2026-09-01-r1`.

## 2026-09-01 — Inventory parser re-verified live; `extractExpiresAt()` didn't handle the real date format

**Context:** while the RDP session (previous entry) was still up, also
dumped the real `/drops/inventory` and `/drops/campaigns` DOM to answer
"does drop-progress parsing still work" directly rather than by assumption.

**What held up:** `parseInventoryCampaigns()`'s selectors are all still
correct against today's markup - `DropsCampaignInProgressDescription-game-card-image`
(5 image elements found), `[role="progressbar"]` + `aria-valuenow` (22),
`findCampaignCardBoundary()` cleanly separated all 5 cards, and
claimed/total/`timeRemainingMin` computed correctly (e.g. a card with
tiers 53%/100%/100% at "4 hours"/"1 hour"/"30 minutes" -> claimed 2,
total 3, 113 min remaining). The `"N% of X hours"` text
`extractTierDurationMin()` needs is present again in the live element's
text content (it reads via `.innerText`, which concatenates across the
per-word `<span>`s).

**What was broken:** `extractExpiresAt()` only matched `"N days left"` or
`"ends on <Month> <day>"`. The text an actual campaign card shows is
`"End Date: Wed, Aug 26, 7:59 AM GMT+7"` - never matched, so every card's
`expiresAt` came back `null` and the "soonest expiry first" priority mode
had nothing to sort on.

**Fix (`content.js`):** `extractExpiresAt()` now also matches
`"End Date: [<weekday>,] <Month> <day>"`. Because that string is an
absolute date shown on ended cards too, a parsed date in the past is
returned as-is (it really did end then) rather than rolled forward a year
- only the relative `"ends on ..."` phrasing, which is used on in-progress
campaigns only, still rolls a past-looking date to next year. Added
`testExpiresAtParsedFromEndDateFormat` to `test/inventory-parse.test.js`.
BUILD_MARKER bumped to `2026-09-01-r2`.

**Not a bug, just the current state:** every campaign in the account's
inventory right now (`"3rd Drop 8/12-8/26"` + `"Ignite MSF 2026 Day 1-4"`)
already ended Aug 26-29 and is flagged `expired: true` correctly - there
is no active campaign in progress to watch numbers move on. `/drops/campaigns`
does list ~70 games with currently-open drops (Marvel Rivals -> Sep 4,
The Division 2 -> Sep 3, WoW, Don't Starve Together, League of Legends,
ARC Raiders, ...), so an end-to-end "progress actually increments" check
is possible against one of those but needs a real ~15-20 min watch.

## 2026-09-01 — Open-campaign check: resolve typed game names + skip games with no live drop

**Feature (requested):** when a game is added to the watch list, check
Twitch's "All Campaigns" page for it - only auto-watch games that actually
have an open drop campaign right now, and rewrite the typed name to
Twitch's own spelling.

**Data source, found by RDP capture:** `/drops/campaigns` fires a
`ViewerDropsDashboard` GQL op carrying `currentUser.dropCampaigns[]` -
every campaign Twitch knows about, each with `game.id`/`game.displayName`
(no slug), `status` (`ACTIVE`/`EXPIRED`), `endAt`, and
`self.isAccountConnected`. `/drops/inventory` does *not* fire it, so it
can't ride the existing always-open inventory tab.

**How it works:**
- `inject.js`: new `ViewerDropsDashboard` extractor emits a full-snapshot
  `openCampaigns` signal.
- `background.js`: `refreshOpenCampaigns()` opens `/drops/campaigns` in a
  transient background tab, waits for that one signal, closes the tab.
  Triggered on watch-list change, on enable, on the 15-min inventory-reload
  alarm (only if the snapshot is >45 min old), and by a popup button.
  `handleGqlDropSignal` stores the snapshot as `openCampaigns.bySlug`
  (`toSlug(displayName)` -> `{gameId, displayName, active, endAt,
  accountConnected}`, one row per game, aggregated across a game's
  multiple campaigns) and seeds `gameIdMap` from it.
- `annotateWatchListFromCampaigns()` (shared matcher `matchOpenCampaign` in
  `shared.js`: slug/alias, exact normalized name, or unambiguous
  containment - never a wrong bind) binds each watch-list entry to the
  matched campaign's `displayName`/`slug`/`gameId` and a
  `campaign: {open, endAt, accountConnected}` annotation.
- `autoWatchTick`'s eligibility gains `lacksOpenCampaign()` - excludes a
  game only when a fresh, non-empty snapshot positively has no active
  campaign for it (fails open on missing/stale/empty data). "Everything is
  merely waiting" now tears down to `idle`, not `all-done`.
- `popup`: per-game badges ("ดรอปเปิดอยู่" / "ไม่มีดรอปเปิดตอนนี้" /
  "ยังไม่เชื่อมบัญชีเกม"), the resolved canonical name in the row and the
  textarea (original kept as "พิมพ์ไว้:"), a "เช็ค All Campaigns ตอนนี้"
  button, and a per-game `<input type="date">` writing `gameWaitUntil`
  (manual "don't start before this date" - for a campaign that's announced
  but not yet listed; also gates `autoWatchTick`, released automatically
  once the date passes).

**Bug found and fixed during live testing (RDP-driven, real logged-in
profile):** `annotateWatchListFromCampaigns` ended with
`await serialized(autoWatchTick)` while itself being called from inside the
`serialized()` block in `handleGqlDropSignal` - the inner `serialized` wait
deadlocked the task chain, so the post-snapshot `autoWatchTick` never ran
and a no-campaign game's tab stayed open. Fixed by making
`annotateWatchListFromCampaigns` own its serialization (its watchList
read-modify-write is a `serialized` unit, then a separate
`serialized(autoWatchTick)`) and never calling it from inside another
`serialized` block. Also added a `gameWaitUntil` storage-change reaction so
the date picker takes effect immediately.

**Verified live over RDP** (web-ext against a copy of the logged-in
profile): snapshot captured 88 games / 74 active; `"the division 2"` ->
`"Tom Clancy's The Division 2"`, `campaign.open:true`, watched;
`poe2` -> no match, `campaign.open:false`, **not** watched, phase `idle`
not `all-done`; setting a future date on a watched game closed its tab,
clearing it reopened one; the popup date picker persisted `gameWaitUntil`
and the textarea auto-corrected to the canonical name.

New tests: `test/open-campaigns.test.js` (real `inject.js` extractor +
`matchOpenCampaign`), plus `testSkipsGameWithNoOpenCampaign` and
`testWaitUntilDateGatesAutoWatch` in `test/auto-watch-multi-tab.test.js`.
BUILD_MARKER bumped to `2026-09-01-r3`.

## 2026-09-01 — Follow-ups on the open-campaign check: wrong slug for renamed games, date-picker clipped, stale account-link warning

Three issues found while the user tested the previous entry's feature live
with a real watch list (Call of Duty: Modern Warfare 4 / Rainbow Six Siege
/ HITMAN World of Assassination):

**1. "Rainbow Six Siege" never found a channel.** `ViewerDropsDashboard`
carries only `game.displayName`, no slug, so the resolver derived the slug
as `toSlug("Rainbow Six Siege")` = `rainbow-six-siege`. Confirmed live:
`/directory/category/rainbow-six-siege` renders blank (no `<h1>`, 0 cards,
title just "Twitch"), while `/directory/category/tom-clancys-rainbow-six-siege`
is the real one ("Rainbow Six Siege - Twitch", 30 cards) — Twitch renamed
the *display* but kept the legacy slug. Fixes:
- `shared.js` ALIASES: `r6` / `r6s` / `rainbow six` / `rainbow six siege`
  / `rainbow 6 siege` -> `tom-clancys-rainbow-six-siege` (was a single
  `r6` entry). `toSlug()` is alias-aware, and the open-campaign snapshot
  builder goes through it, so this alone fixes the resolution.
- General safety net: new `SideNav` extractor in `inject.js` (that query
  fires on every twitch page and its stream nodes carry `game.id` +
  `game.slug` + `game.displayName` together) -> `gameSlugs` signal ->
  `gameSlugMap` (id -> real slug) in `background.js`.
  `buildOpenCampaignsSnapshot()` now prefers `gameSlugMap[id]` over
  `toSlug(displayName)`. Only covers games that appear in the user's
  sidebar, so the alias table is still the reliable path for a game like
  R6 that the user doesn't follow.

**2. The per-game date picker was unreachable.** `.game-status-list` had
`max-height: 180px; overflow-y: auto`; with 3 games the 3rd row's
`<input type="date">` rendered below the clip region, visually under the
tab-quota / priority settings controls. Bumped to `max-height: 300px` (fits
~3 rows without scrolling; Firefox's native date popup isn't clipped by the
container anyway).

**3. False "connect your account" warning.** `ViewerDropsDashboard`'s
`self.isAccountConnected` was `false` for HITMAN even though its
`/drops/inventory` progress was actively moving (`timeRemainingMin`
59 -> 41 -> 31 over ~30 min of real watching). The popup now suppresses the
"ยังไม่เชื่อมบัญชีเกม" badge whenever `campaignProgress` has an in-progress
card for that game (`total > 0`) — an inventory card is proof the account
is linked, and it's fresher than the cached dashboard flag.

**Also verified this round (live, RDP-driven, real logged-in profile):**
the full watch pipeline end to end — HITMAN watch tab -> real channel
(`domhak24`) -> Twitch watch-time -> `/drops/inventory` "N% of X hours" DOM
-> `parseInventoryCampaigns` -> `campaignProgress.timeRemainingMin`
decreasing -> `verifyDropStatus` sees movement and keeps the channel. Call
of Duty's numbers did NOT move and its channel got rotated — consistent
with that campaign's account genuinely not being linked (correctly
surfaced, not silently farmed). BUILD_MARKER -> `2026-09-01-r5`.

## 2026-09-01 — Permanent slug fix: resolve a wrong guessed slug via Twitch search

The previous entry fixed Rainbow Six Siege with an alias and a SideNav
id->slug learner, but a game that (a) is renamed on Twitch's display while
keeping its old category slug, (b) isn't in the user's sidebar (so SideNav
never learns it), and (c) has no alias, would still guess wrong forever.
Now it self-corrects, once, permanently.

**How, without clicking anything:** `/search?term=<game name>` renders the
category result as `<a data-a-target="search-result-category"
href="/directory/category/<REAL SLUG>">` - a *stable* selector (not a
styled-components hash), and its href carries the canonical slug even when
the display name no longer matches it. Confirmed live: searching
"Rainbow Six Siege" yields `/directory/category/tom-clancys-rainbow-six-siege`.
(The `/drops/campaigns` "How to Earn the Drop" section also has this, but
only after clicking each campaign row open - rejected as too fragile.)

**Flow:**
- `content.js`: when a watch tab's directory page trips
  `looksLikeUnknownCategory()`, it now posts `directoryUnknownCategory`
  (with the game name) instead of going straight to `directoryInvalid`.
  A new `/search` branch scrapes `a[data-a-target="search-result-category"]`
  and posts `searchCategoryResult { term, slug }`.
- `background.js`: `handleDirectoryUnknownCategory()` parks the bad slug,
  opens a transient `/search?term=` tab, waits (25s) for
  `searchCategoryResult` matching the term (normalized), then
  `applyResolvedSlug()` - rewrites the watch-list entry's slug, re-keys
  every per-slug map (`invalidSlugs` / `emptyUntil` / `gameWaitUntil` /
  `campaignProgress`), caches `gameSlugMap[gameId] = realSlug` so
  `buildOpenCampaignsSnapshot` never guesses that game wrong again, closes
  the stale tab, and re-runs the scheduler. If search resolves nothing, it
  falls back to the normal `handleDirectoryInvalid` cooldown.
- `shared.js`: `searchUrl(term)` helper.

**Verified live (RDP-driven):** with the R6 aliases temporarily removed,
seeding "Rainbow Six Siege" (guessed slug `rainbow-six-siege`) ->
directory rendered blank -> search tab opened -> slug corrected to
`tom-clancys-rainbow-six-siege` in `watchList` **and** cached in
`gameSlugMap["460630"]` -> directory reopened with the real slug ->
watching `pascal0_4`. Total ~25s, one time. The aliases were restored
afterwards (an instant shortcut; search is the fallback).

New tests: `testUnknownCategorySlugResolvedViaSearch` and
`testUnknownCategoryFallsBackToInvalidWhenSearchFails` in
`test/auto-watch-multi-tab.test.js`. BUILD_MARKER -> `2026-09-01-r7`.

## 2026-09-01 — Auto-off is now completion-based; expiry priority uses the GQL campaign end date

**Auto-off, redesigned (user request):** the "turn off if idle for N hours"
toggle was time-based and needed an hours input. It's now
completion-based: with the toggle on, the master switch flips off the
moment every tracked game is done (fully claimed / expired / no open
campaign). Driven by `finishAllDone()` calling `checkAutoOff()` the instant
that state is reached; the `AUTO_OFF_ALARM` run is kept only as a backstop.
A 3-minute grace window after a manual re-enable stops flipping the switch
back on (to add games / wait for new campaigns) from being instantly
undone. `completedAllAt` is recorded so the popup's off-note can say
"🎉 collected everything - turned off automatically" instead of the
generic message. Removed `autoOffHours` / `DEFAULT_AUTO_OFF_HOURS` and the
hours `<input>`.

**Expiry priority improvement:** "soonest expiry first" ordered only on the
inventory card's parsed "End Date" (`campaignProgress.expiresAt`), which
exists for a minority of games. It now prefers Twitch's own campaign
`endAt` from the open-campaigns snapshot - known for *every* game that has
an open campaign - and falls back to the inventory date. The popup's
per-game detail and the mode hint were updated to match.

**Verified live (RDP-driven):**
- auto-off: one game marked fully claimed -> `enabled` went `false`,
  `completedAllAt` set, popup showed the 🎉 note.
- looksLive/looksOffline in a real watch tab: injecting
  `.channel-root__player--offline` + removing the animated-viewer-count
  element into a live R6 watch tab (`ruoling_`) -> content.js's 60s check
  bounced it back to `/directory/category/tom-clancys-rainbow-six-siege?filter=drops`
  within 45s.
- open-campaign snapshot refresh cadence: ageing `openCampaigns.fetchedAt`
  to 50 min -> the next `autoWatchTick` opened a transient `/drops/campaigns`
  tab and reset `fetchedAt` to ~1 min.
- popup "check All Campaigns now" button: click -> "checking..." ->
  "checked: 79 games with an open drop (of 82)" in ~8s.
- drop progress end to end: HITMAN `timeRemainingMin` fell 59 -> 41 -> 31
  -> ~1 over ~40 min of real watching, then the drop completed.

New tests: `testAutoOffOnAllDone`, `testAutoOffRespectsReenableGrace`,
`testExpiryPriorityUsesCampaignEndAt`. BUILD_MARKER -> `2026-09-01-r8`.

## 2026-09-02 — Released 0.6.0

`manifest.json` 0.6.0. `README.md` rewritten (open-campaign check,
permanent slug resolution, completion-based auto-off, updated test list)
with a Changelog section. Committed as `8fc06d4` on `master` (+ a
`release/0.6.0` branch), pushed to GitHub. Submitted to the public AMO
listed channel via `npm run submit:listed` - lint clean (0/0/0), signed
and auto-approved to `web-ext-artifacts/33d37586a96d443fa884-0.6.0.xpi`,
recorded in `.amo-submitted-versions.json`. Firefox installs auto-update
from the AMO listing.

## 2026-09-02 — Released 0.6.1 (debug instrumentation stripped)

0.6.0 shipped the GQL/DOM debugging layer that had accumulated across the
August drop-verification work. It was gated off by default, but the popup
still showed a "Debug: log GQL operations" toggle to end users, and
`inject.js` posted an `opSeen` message per GraphQL operation (plus a
one-shot `install` and `rawOp` dumps) on every twitch.tv page regardless of
the flag - real overhead for no user benefit.

Removed for 0.6.1:
- `inject.js`: the `install` / `opSeen` / `rawOp` posts, `RAW_DUMP_OPS`,
  `safeStringify`, `opSeq`. Only the signal `EXTRACTORS`
  (`DropChannelCampaignsProgress`, `Inventory`, `SideNav`,
  `ViewerDropsDashboard`) and the fetch/XHR hooks that feed them remain.
- `gql-bridge.js`: collapsed to a single `gqlDropSignal` relay - the
  `gqlInstall` / `gqlOpSeen` / `gqlRawOp` branches are gone.
- `background.js`: `handleGqlInstall`, `handleGqlOpSeen`,
  `handleChannelDomDebug`, `handleGqlRawOp`, `debugTag`, the `debugGql`
  block at the top of `handleGqlDropSignal`, and the four message-dispatch
  cases for them.
- `content.js`: `reportChannelDomDebug()` and its call site in the
  channel-watch interval.
- `popup.html` / `popup.js`: the Debug toggle row and all `debugGql`
  read/write/listener code.

Kept: the unconditional `BUILD_MARKER` startup log (`background.js`, per the
global "am I running the current code" rule) and the unconditional
`[verify]` logging in `verifyDropStatus()` (normal operational visibility,
never a diagnostic toggle). `BUILD_MARKER` bumped to `2026-09-02-r1`,
`manifest.json` to 0.6.1. All six test files still pass unchanged.

Committed as `02fa4da` on `master`, pushed to GitHub. Submitted to the
public AMO listed channel via `npm run submit:listed` - lint clean
(0/0/0), signed and auto-approved to
`web-ext-artifacts/33d37586a96d443fa884-0.6.1.xpi`, recorded in
`.amo-submitted-versions.json`. Firefox installs auto-update from the AMO
listing.

## 2026-09-02 — Popup UI language switcher (0.6.2)

**Feature (requested):** the popup was Thai-only. Added a language picker
at the top of the popup with nine languages: Thai, English, Simplified
Chinese, Japanese, Korean, Russian, French, Portuguese, Traditional
Chinese (Taiwan).

**How it works:**
- New `i18n.js` (loaded first in the popup and as a background script,
  same slot as `shared.js`) holds one flat string table per language plus
  four helpers: `i18nResolveLang(stored, navLang)`, `i18nT(lang, key,
  params)` (`{name}` interpolation, falls back English → raw key so a
  missing string is never blank), `i18nLocale(lang)` (BCP-47 tag for
  `toLocaleDateString`), and `applyI18n(root, lang)` (walks `[data-i18n]`
  / `[data-i18n-placeholder]` — text/placeholder only, never `innerHTML`,
  so lint stays at 0 warnings).
- The choice is stored as `browser.storage.local.uiLang`. When unset,
  `i18nResolveLang` maps the browser's own language (`navigator.language`),
  falling back to English; `zh-*` splits Traditional/HK/Macao → `zh-TW`,
  everything else `zh` → `zh-CN`.
- `popup.html` static text became `data-i18n` keys; `popup.js`'s
  dynamically built strings (relative times, per-game badges/details,
  campaign-check status, save confirmation) go through a local
  `t(key, params)` bound to the current `LANG`. The picker persists and
  re-renders live (no "save"); a `storage.onChanged` reaction keeps a
  second open popup in sync.
- `background.js`'s `refreshBadge()` now localizes the three toolbar
  tooltip strings (`tt_off` / `tt_all_done` / `tt_running`) from `uiLang`,
  and re-runs on a `uiLang` change. `navigator` is accessed defensively
  (`typeof navigator !== "undefined"`) so the vm-based tests don't need a
  stub.

**Tests:** new `test/i18n.test.js` — key parity across all nine languages
(same key set as `en`, no empty values, matching `{placeholder}` tokens),
`i18nResolveLang` mapping (stored choice > browser locale > English,
including the `zh` Simplified/Traditional split), `i18nT` interpolation
and fallback, and a static check that every `data-i18n` key in
`popup.html` and every `t(...)`/`i18nT(...)` key literal in `popup.js` /
`background.js` exists in `en`. The three vm-based suites
(`toggle-behavior`, `auto-watch-multi-tab`, `drop-verification`) now load
`i18n.js` into the sandbox alongside `shared.js`. All seven test files
pass; `web-ext lint` clean (0/0/0). `BUILD_MARKER` → `2026-09-02-r2`,
`manifest.json` → 0.6.2.

**Versioning going forward:** bump the patch component by exactly 0.0.1
per release (0.6.1 → 0.6.2 → 0.6.3 …) unless told otherwise.

**Dev workflow going forward:** `master` always mirrors what's live on
AMO. New features are built on a `dev` branch (test locally with
`npx web-ext run`), then merged to `master` with the version bump in the
same merge, and only then submitted to AMO.

Committed as `0f003dd` on `master`, pushed to GitHub. Submitted to the
public AMO listed channel via `npm run submit:listed` - lint clean
(0/0/0), signed and auto-approved to
`web-ext-artifacts/33d37586a96d443fa884-0.6.2.xpi`, recorded in
`.amo-submitted-versions.json`. Firefox installs auto-update from the AMO
listing. Created the `dev` branch off this commit for the next feature.

## 2026-09-03 — Per-game "watch from" picker: popup-safe + a time of day (0.6.3)

**Problem (reported):** the per-game "watch from" date picker
(`<input type="date">`, added in 0.6.0) opened its calendar panel *behind*
the popup and couldn't be used. This is a long-standing Firefox platform
bug - the native date/time picker panel is mispositioned / hidden when the
input lives inside a `browser_action` popup ([bug 1644337],
[Mozilla Discourse]), not something the extension can fix from CSS or
z-index. The same request also asked for a start *time*, not just a date,
so auto-watch can begin a game the moment its drop is released instead of
at local midnight.

[bug 1644337]: https://bugzilla.mozilla.org/show_bug.cgi?id=1644337
[Mozilla Discourse]: https://discourse.mozilla.org/t/webextensions-date-input-element-in-browser-action-does-not-work-in-desktop/27114

**Fix:** replaced the single `<input type="date">` with five plain
`<select>` dropdowns (year / month / day / hour / minute) built by a new
`waitControlEl(game, waitUntil)` in `popup.js`. Native `<select>` popups
render fine in a `browser_action` popup (the language and priority pickers
already prove that) and aren't clipped by the `overflow-y: auto` game
list. Details:
- Year offers last year … this year + 2. Minute is 5-minute steps.
- An incomplete date (year/month/day not all set) means "no gate" and
  clears any stored timestamp; hour/minute default to `00:00`.
- The chosen day is clamped to the selected month (`31` → `30` / `28`)
  instead of letting the `Date` constructor roll over into the next month.
- New `formatDateTime()` shows `HH:MM` alongside the date in the per-game
  badge / detail line whenever the timestamp isn't local midnight;
  `formatDate()` (still used for campaign end dates) is unchanged.
- The stored value is still a single epoch-ms number in
  `gameWaitUntil[slug]`, which `background.js` already compares as
  `> Date.now()` - no scheduler change, and old date-only values keep
  working.
- `popup.html`: `.g-wait` gains `flex-wrap: wrap`; the
  `input[type="date"]` rule becomes a `select` rule. `i18n.js`: one new
  key `row_wait_aria` (group aria-label) across all nine languages;
  removed the now-unused `tsToDateInput` / `dateInputToTs` helpers.

**Tests:** all seven test files pass unchanged; `test/i18n.test.js`
confirms the new key has parity across all nine languages. `web-ext lint`
clean (0/0/0). A jsdom check of `waitControlEl` verified the five selects,
populate/commit round-trip, and the Feb-31 → Feb-28 clamp. `BUILD_MARKER`
→ `2026-09-03-r1`, `manifest.json` → 0.6.3.

Authored on the `dev` branch, fast-forwarded to `master` as `de8e009`,
pushed to GitHub. Submitted to the public AMO listed channel via
`npm run submit:listed` - lint clean (0/0/0), signed and auto-approved to
`web-ext-artifacts/33d37586a96d443fa884-0.6.3.xpi`, recorded in
`.amo-submitted-versions.json`. Firefox installs auto-update from the AMO
listing.

## 2026-09-05 — Drop progress can stall while the monitor is off (0.6.4)

**Problem (reported):** with the display turned off via Windows' own idle
timer ("Turn off screen after") - not the PC sleeping, which stayed active
the whole time - drop watch-time on `/drops/inventory` stopped moving.

**Investigation (live, via `web-ext run` + Firefox RDP against a real
logged-in profile):** found two separate, real causes.

1. Twitch's own player sometimes never starts video at all in a tab this
   extension opened in the background (`active: false`) - `video.readyState`
   stuck at 0 / `currentTime` at 0 indefinitely (10+ minutes observed),
   intermittently, on some channels but not others, with no console error.
   A content-script nudge (synthetic click + `video.play()`) did not fix
   it. Only `browser.tabs.update(tabId, {active:true})` - making the tab
   genuinely the active tab of its window - reliably started playback
   within ~20s. This is independent of screen state; it can happen with
   the screen on too.
2. Separately, Firefox's own window-occlusion tracking listens to the real
   display power state, not just tab visibility - when the monitor turns
   off, Firefox can mark every window occluded even though nothing slept,
   which can suspend already-playing background video after a short delay
   (`media.suspend-bkgnd-video.enabled`). This is inside Firefox itself;
   WebExtensions have no permission to change `about:config`, so it can't
   be fixed from this extension - documented instead as a user-side
   troubleshooting section in `README.md` (three `about:config` prefs to
   try, or a `powercfg`+physical-monitor-button workaround that avoids
   needing any of them).

**Fix (cause 1, and its knock-on effect):**
- New `getOrCreateWatchWindow()` (`background.js`): every tab this
  extension opens (inventory, campaigns, watch, search) now opens inside
  one dedicated Firefox window, created once and remembered in
  `storage.local.watchWindowId` - never the window the user is actually
  using, so this can never interrupt YouTube or anything else they have
  open. `windows.update({focused:true})` is still never called anywhere.
- `flashTabToStartPlayback()`: right after `handleDirectoryPicked` picks a
  genuinely new channel, that tab is briefly set `active: true` for
  `PLAYBACK_FLASH_HOLD_MS` (8s) then back to `false` - but only after
  confirming, via `tab.windowId`, that the tab is actually inside the
  dedicated watch window. This is what reliably starts Twitch's player.
  Two alternatives that would have avoided touching `active` at all were
  tried first and live-verified NOT to work: a minimized window and a
  window positioned off-screen both leave `document.visibilityState`
  stuck at `"hidden"` (Firefox's real occlusion tracking, not just the
  `minimized` flag, decides this), and Twitch's player never starts
  either way.
- A real race found while live-testing this: re-querying `browser.tabs`
  right after `browser.windows.create()` isn't guaranteed to reflect the
  new window's own initial tab yet, which produced a genuine duplicate
  `/drops/inventory` tab. Fixed by having `getOrCreateWatchWindow()`
  return `{id, freshlyCreated}` so `openInventoryIfMissing()` never has to
  guess, and by navigating the new window's initial tab to `INVENTORY_URL`
  in place instead of passing a `url` to `windows.create()` (whose own
  tab isn't reliably queryable immediately either).

**Fix (system-wide stalls in general, not just cause 2):**
`verifySweep()` no longer rejects/blocklists each stalled watched channel
independently. It now collects a verdict per slug in the same sweep; if
2+ slugs were judged and ALL came back stalled, that's treated as a
system-wide cause (screen-off/occlusion, a network hiccup, anything that
would stall everything at once) and none are rotated that sweep - avoids
filling `blockedChannels` with channels that were actually fine while the
whole system was stalled. A single channel stalled while others progress
normally is still rotated exactly as before.

**Docs:** new README section "Known limitation: screen turns off, drop
progress stops (even with the PC not asleep)" explains both causes, what
the extension now does about cause 1, and the `about:config`/`powercfg`
options for cause 2.

**Tests:** `test/drop-verification.test.js` -
`testAllChannelsStalledTogetherSkipsRotation` /
`testOneStalledAmongOthersStillRotates` (the systemic-stall guard, and
that it doesn't shield a genuinely dead channel next to healthy ones).
`test/auto-watch-multi-tab.test.js` - `testWatchTabsIsolatedInDedicatedWindow`,
`testFreshChannelPickFlashesOnlyInsideWatchWindowThenReverts`,
`testNoDuplicateInventoryTabOnFirstWatchWindowCreation` (the dedicated
window, the guarded flash, and the duplicate-tab race respectively). All
seven test files pass; `web-ext lint` clean (0/0/0). `BUILD_MARKER` →
`2026-09-05-r1`, `manifest.json` → 0.6.4.

Committed to `master` as `1d37906`, pushed to GitHub. Submitted to the
public AMO listed channel via `npm run submit:listed` - lint clean
(0/0/0), signed and auto-approved to
`web-ext-artifacts/33d37586a96d443fa884-0.6.4.xpi`, recorded in
`.amo-submitted-versions.json`. Firefox installs auto-update from the AMO
listing.

## 2026-09-10 — "Watch from" picker gets a calendar; a lone finished campaign was never detected as done (0.6.5)

### Watch-from picker: calendar for the date, typed field for the time (requested)

**Problem (reported):** the five `<select>` dropdowns from 0.6.3 (year /
month / day / hour / minute) worked but were awkward - the user wanted to
see a calendar to pick the date, and found the hour+minute selects "too
long" to scroll. They also asked that the date read day-then-month-then-year.

**Fix:** `waitControlEl(game, waitUntil)` in `popup.js` rebuilt.
- **Date:** an inline month-grid calendar drawn in the row itself. It is
  ordinary in-flow popup DOM (`position: static`), not the native
  `<input type="date">` panel, so it cannot render behind the popup (the
  0.6.3 problem) - verified live in `web-ext run` that the rendered `.g-cal`
  computes to `position: static`. `‹` / `›` change month, today is
  outlined, the selected day is filled; weekday header is
  `Intl.DateTimeFormat(locale, {weekday:"narrow"})`, week starts Sunday;
  the month title is the locale month name + a plain Gregorian year (so it
  matches the field, no Buddhist-era mismatch for `th`). The trigger button
  shows the choice as `DD/MM/YYYY`.
- **Time:** a free-text field, not a picker. `parseTime()` accepts 24-hour
  (`14:30`, `1430`, `14`, `24:00`→`00:00`) and 12-hour (`2:30pm`,
  `2.30 PM`, `2pm`, `12am`→`00:00`, `12pm`→`12:00`), case-insensitive,
  optional space before am/pm. On a good parse the field is rewritten to
  the canonical `HH:MM` so the user sees what stuck; an unparseable
  non-empty value turns the field red (`.g-time.invalid`) and is not
  committed (the stored gate stands); blank = midnight.
- The day is still clamped to the chosen month, the stored value is still
  a single epoch-ms `gameWaitUntil[slug]`, and `formatDateTime()` /
  `background.js` are unchanged.
- `popup.html`: the `.g-wait select` rule replaced by `.g-date-field` /
  `.g-time` / `.g-cal*` rules (`.g-wait` now sits in a `.g-wait-box` so the
  calendar can be a block sibling below the flex row). `i18n.js`: seven new
  keys (`wait_pick_date`, `wait_time_ph`, `wait_time_aria`,
  `wait_date_aria`, `wait_cal_prev`, `wait_cal_next`, `wait_at`) across all
  nine languages.

### Fix: a lone finished / expired campaign was never marked done (reported)

**Problem (reported, confirmed live):** with every switch on and drops
collected, the Twitch tabs never closed, no "all claimed" badge appeared,
and the master switch never auto-off'd - even though Twitch's own inventory
showed everything done.

**Root cause (found via `web-ext run` + Firefox RDP against the reporter's
real logged-in profile):** all three symptoms share one signal,
`campaignProgress[slug].allComplete`, set from the `/drops/inventory` DOM
scrape. `findCampaignCardBoundary()` delimits a campaign card by walking up
from its boxart `<img>` until an ancestor's parent holds 2+ boxart images
(i.e. a sibling card). Once every *other* tracked game's drops are
claimed/expired - the normal end state - the "In Progress" section is down
to a single card, that delimiter never appears, and on Twitch's real deeply
nested DOM the 12-step walk runs out still inside the boxart column and
returns `img.parentElement`: a wrapper with **no progress bars and no
text**. So the last remaining game parses to `total: 0` →
`allComplete` / `expired` can never be true → its watch tab never closes →
`watchPhase` never reaches `all-done` → auto-off never fires → the
inventory / campaigns helper tabs stay open. Reproduced exactly against the
reporter's live inventory (one expired "2026 BDO Drops" card): old boundary
→ `total: 0`; new boundary → `total: 1, expired: true`, and after feeding
it through the real pipeline `campaignProgress['black-desert']` updated to
`expired: true`.

**Fix (`content.js`):**
- `findCampaignCardBoundary()`: after the existing count-the-images walk
  fails, a second walk up from the `<img>` returns the first ancestor that
  also encloses a `[role="progressbar"]` - the node where the boxart column
  and the reward-tier column meet, i.e. the card root - capped at 8 levels
  and stopping if it would span 2+ cards. The proven multi-card path is
  untouched; this only runs when the old logic returned nothing.
- `parseInventoryCampaigns()`: a reading with no tier bars and no
  expired / not-connected text is skipped instead of pushed, so a card that
  didn't finish rendering can't overwrite a real earlier
  `campaignProgress` entry with `claimed: 0, total: 0` ("not done" forever).

**Tests:** `test/inventory-parse.test.js` +
`testLoneDeeplyNestedCardStillGetsItsTiers` (one card buried ~16 levels
deep, only one boxart image on the page - still yields its tiers) and
`testEmptyReadingIsNotEmitted` (a no-bars, no-status card is dropped). All
seven test files pass; `web-ext lint` clean (0/0/0). A jsdom check of
`waitControlEl` covered the calendar grid, `DD/MM/YYYY`, the 12h/24h time
parser, invalid-time rejection, and the round-trip from a stored timestamp.
`BUILD_MARKER` → `2026-09-10-r1`, `manifest.json` → 0.6.5.

Committed to `master` as `2c3980b`, pushed to GitHub (`dev` fast-forwarded
to match, local and remote). Submitted to the public AMO listed channel
via `npm run submit:listed` - lint clean (0/0/0), signed and auto-approved
to `web-ext-artifacts/33d37586a96d443fa884-0.6.5.xpi`, recorded in
`.amo-submitted-versions.json`. Firefox installs auto-update from the AMO
listing.

## 2026-09-12 — Experiment: does spoofing Page Visibility help the screen-off stall? (no code shipped)

**Question asked:** for the 0.6.4 cause-2 stall (Firefox suspending
already-playing background video when the monitor turns off), is the
actual culprit Twitch's own JS reading `document.hidden` and pausing
itself, or Firefox's engine suspending decode directly? If the latter,
spoofing `document.hidden`/`visibilityState` from a content script would
be useless. Explicit instruction from the user: find out live before
writing any spoofing code, and do not ship anything from this session.

**Method:** `web-ext run` + Firefox RDP against copies of the real logged-in
profile (same technique as [[rdp-live-testing]]), each copy given a
different `about:config` state, driven by a small reusable RDP client
script (`rdp.mjs`, not checked in) that can eval in both the content world
(`document.*`) and the background page world (`browser.*`, via
`listAddons` → `getWatcher` → `watchTargets`). A tab was forced into a
"background" state via `browser.tabs.update` (selecting a different tab in
the same window), then polled every 3s for `document.hidden`,
`visibilityState`, and the `<video>` element's `paused` / `readyState` /
`currentTime`.

**Finding 1 — the freeze signature is engine-side, not a page script:**
every freeze reproduced (see table below) showed `video.paused` flipping
to `true` **at the same instant** `readyState` dropped from 4 to 3, with
`currentTime` frozen for the duration. A page script calling `pause()`
would not touch `readyState` (HLS segment buffering continues regardless
of the paused flag) - this signature is Gecko's own media pipeline
suspending decode, not Twitch's JS. Confirmed live, four separate profile
configurations, same channel, same harness:

| `about:config` state | Result |
|---|---|
| All defaults (nothing changed) | Froze at ~100s, recovered on its own ~15s later |
| The 3 prefs already documented in the README (`widget.windows.window_occlusion_tracking.enabled`, `media.suspend-bkgnd-video.enabled`, `network.http.throttle.enable`, all `false`) | Froze at ~139s, had **not** recovered 57s later when the run ended |
| Same 3 prefs **+** `dom.ipc.processPriorityManager.backgroundUsesEcoQoS` = `false` (Windows 11's per-process "Efficiency Mode" throttling for background content processes, landed Firefox 108, [bug 1796525](https://bugzilla.mozilla.org/show_bug.cgi?id=1796525)) | No freeze across a 220s run |

**Conclusion on the question asked:** the culprit is the Firefox engine,
confirmed live, not Twitch reading `document.hidden`. **No
`document.hidden`/`visibilityState` spoofing code was written** - the
evidence never supported it, since Gecko's suspend logic never consults
that JS-visible property.

**Finding 2 - the finding above almost led to the wrong fix.** All of the
above used `browser.tabs.update` to force the tab into a plain background
tab (non-selected, in a window shared with other tabs) - which is *not*
how this extension's own 0.6.4 dedicated-window architecture keeps a
watch tab. In production, a watch tab is normally the sole/active tab of
its own dedicated window ([[screen-off-video-stall]]), which is a
different Page Visibility state than "a background tab in a shared
window." Retested against that exact shape: a genuinely separate window
holding only the watch tab (active within it), OS focus given back to a
different window (matching that `background.js` never calls
`windows.update({focused:true})`), then a real 15-minute idle-triggered
screen-off (`display timeout` already at 60s on the test machine; no
synthetic `SC_MONITORPOWER` call this time).

Result: **`document.hidden` stayed `false` for all 300 samples across the
full 15 minutes**, `paused` never flipped, `readyState` never left 4,
`currentTime` advanced in a straight line the entire time. Firefox's
Page Visibility state for a tab is driven by whether it's the *selected*
tab of its own window, not by whether that window has OS focus - so the
0.6.4 dedicated-window design already keeps the watch tab "visible" from
Firefox's point of view even while genuinely off-screen behind other
windows with the monitor off, and none of the suspend paths above ever
engage.

**Decision:** no code changes. The three-run pref comparison (row 2 vs
row 3 of the table) is a real, reproducible difference, but it doesn't
generalize into a fix worth shipping: it was only ever observed against
an artificial same-window-background tab, a shape this extension's own
tabs are not normally in. On the actual shipped tab shape, the stall
did not reproduce at all in 15 real minutes, pref changes or not. README
and the popup are left as they are - the existing three-pref
troubleshooting section stays as a fallback for anyone whose tab
genuinely ends up backgrounded some other way (e.g. manually clicking
into the dedicated window and switching its tab away from the watch
tab), and the `backgroundUsesEcoQoS` pref is not added to it, since one
220-second run isn't enough to promote it and, per this session's second
finding, it likely isn't the operative variable for this extension's own
tabs anyway.

## 2026-09-12 (follow-up) — Repeat runs confirm pref #4 and the dedicated-window finding (0.6.6)

**Why repeat this:** the experiment above drew its `backgroundUsesEcoQoS`
conclusion from a single ~220-second run, and its dedicated-window
conclusion from a single 15-minute run - both explicitly flagged as not
enough to promote into README/popup. This follow-up reruns both, longer
and multiple times, to actually settle it.

**Method:** identical harness and `rdp.mjs` driver as above (not checked
in), run via several `web-ext` instances (staggered, sometimes 2-3
running concurrently against independent fresh copies of the same
profile) to fit the whole matrix into one sitting. Every run used the
real 60-second AC display-idle timeout already set on the test machine
(confirmed via `powercfg /query SCHEME_CURRENT SUB_VIDEO VIDEOIDLE` =
`0x3c`) for a genuine idle-triggered screen-off - no synthetic
`SC_MONITORPOWER` calls this time. `GetLastInputInfo` (Win32, checked
independently of the test harness) confirmed 0 real keyboard/mouse input
for the full test window, so the idle timer was never reset by the
testing process itself.

**Freeze signature, restated so it doesn't need re-deriving next time:**
a real freeze is `video.paused` flipping to `true` at the exact same
polled instant `video.readyState` drops from `4` to `3`, with
`currentTime` frozen for the duration - Gecko's own media pipeline
suspending decode. A page script calling `.pause()` would leave
`readyState` alone, since HLS segment buffering doesn't care about the
paused flag. **Do not mistake an ordinary `readyState` 3/4 fluctuation
for a freeze** - Twitch's own stream sits at `readyState:3` for long
healthy stretches with `paused:false` and `currentTime` still advancing
every single sample (visible throughout both tables below); only
`paused:true` at the same instant means anything.

**Round A - pref #4, same artificial shared-window background-tab shape
as the original experiment above.** Profile: the 3 documented prefs +
`dom.ipc.processPriorityManager.backgroundUsesEcoQoS` = `false`. Three
independent 13-minute (780s) runs, fresh `web-ext` launch and fresh live
channel each time:

| Run | Channel | Samples | `document.hidden` | Freeze? |
|---|---|---|---|---|
| A1 | fubgun | 156 | `true` for all samples (correctly - this shape *is* a real background tab) | None |
| A2 | sappyar | 156 | `true` for all samples | None |
| A3 | sappyar | 155 | `true` for all samples | None |

**Round B - the production dedicated-window shape**, profile = the 3
baseline prefs only, **no pref #4** (testing whether the 0.6.x
architecture alone is enough without any pref). One 13-minute (780s) run,
reusing the extension's own real `watchWindowId` window and real
temporarily-installed background.js (not a hand-rolled substitute),
`autoWatchEnabled` turned off first so the extension's own automation
didn't fight the manually-arranged tab:

| Run | Channel | Samples | `document.hidden` | Screen state | Freeze? |
|---|---|---|---|---|---|
| B | fubgun | 156 | `false` for all 156 samples | ON for ~60-90s, then genuine idle screen-off for the rest | None |

**Verdict on pref #4: confirmed**, not just n=1 anymore. Zero freezes
across all three Round A runs, each over 3x longer than the original
220-second trial that first surfaced it, and well past the ~139s mark
where the baseline-3-prefs-only run froze and never recovered (original
experiment above). `dom.ipc.processPriorityManager.backgroundUsesEcoQoS`
= `false` is promoted to the README's numbered pref list and the popup's
sleep-warning (see "Doc updates" below).

**Verdict on the dedicated-window architecture alone: confirmed
sufficient.** This reproduces the original single 15-minute finding with
an independent run and a longer/more faithful setup (the real production
window and code path, not a re-implementation). With **zero `about:config`
changes at all**, a watch tab that stays the active tab of its own
dedicated window never sees `document.hidden` flip to `true` and never
freezes, even through a genuine idle screen-off.

**None of the four `about:config` prefs (README's numbered list, items
1-4, `backgroundUsesEcoQoS` included) are required for normal use of this
extension, and installing it does not require touching `about:config` at
all.** The dedicated watch window (`getOrCreateWatchWindow()`,
[[screen-off-video-stall]]) already handles the screen-off case on its
own, unconditionally, for every user. All four prefs exist purely as a
troubleshooting fallback for one specific edge case: a watch tab that has
somehow stopped being the active tab of its own dedicated window (e.g. the
user manually clicked into that window and switched its tab away from the
watch tab). Outside that edge case they do nothing observable. A future
session should not read this file and conclude a pref needs to be set
before or during normal operation - it doesn't.

**On Page Visibility spoofing - do not revisit this.** Already ruled out
earlier today (Finding 1 above) and reconfirmed by every sample in both
tables here: every freeze this investigation has ever found is Gecko's
engine suspending decode, never a script reading `document.hidden`. There
is no `document.hidden`/`visibilityState` value a content script could
report that would change Gecko's own suspend decision - spoofing it
cannot work and should not be attempted again by a future session.

**Doc updates from this follow-up:** README.md's numbered `about:config`
list under "Known limitation: screen turns off, drop progress stops" gets
a 4th entry for `dom.ipc.processPriorityManager.backgroundUsesEcoQoS`.
The popup's `#sleepWarning` block (previously about full machine sleep
only) gets one added line per locale in `i18n.js` pointing to that README
section, since it's the same warning surface users already see and the
screen-off case is a distinct failure mode from full sleep that the
existing copy never mentioned.

**Process note:** every test `web-ext`/Firefox/RDP process from this
follow-up (5 `web-ext` runs total: A1, A2, A3, B, plus the initial
connectivity trial) was torn down after its round; the machine was
confirmed free of stray `node.exe`/`firefox.exe` afterward. `rdp.mjs`
remains a disposable scratchpad script, not checked in. The real Firefox
profile the user browses with day-to-day was never touched - all of this
ran against throwaway copies of `D:\ff-twitch-profile`.

Docs/i18n/popup only - no `background.js`/`content.js` changes, so
`BUILD_MARKER` stays `2026-09-10-r1`. `web-ext lint` clean (0/0/0);
`node -c i18n.js` clean. `manifest.json` → 0.6.6.

Committed to `master` as `34e2a05`, pushed to GitHub (`dev` fast-forwarded
to match, local and remote). Submitted to the public AMO listed channel
via `npm run submit:listed` - lint clean (0/0/0), signed and auto-approved
to `web-ext-artifacts/33d37586a96d443fa884-0.6.6.xpi`, recorded in
`.amo-submitted-versions.json`. Firefox installs auto-update from the AMO
listing.

## 2026-09-15 — Fix: a fully-claimed campaign's vanished card never marked the game done (0.6.7)

**Problem (reported):** with every drop for a game actually claimed
(confirmed by the user directly on `/drops/inventory`), the popup kept
showing stale progress (e.g. "5/6") indefinitely, and the game's watch tab
never closed.

**Root cause:** `campaignProgress[slug].allComplete` (the single signal
`isGameDone()` and the popup's "all claimed" badge both key off) is only
ever set inside `mergeInventoryProgress()`, and only for slugs actually
present in the `campaigns` array `content.js` reports. `parseInventoryCampaigns()`
finds cards via a selector scoped to Twitch's "In Progress" section
(`DropsCampaignInProgressDescription-game-card-image`) - once every reward
tier of a campaign is claimed, Twitch removes that card from this section
entirely (it has nothing left "in progress" to show), so the card simply
stops appearing in any future scan. Compounding this, `content.js`'s
`scanInventory()` only sent its `inventoryProgress` message when
`campaigns.length > 0`, so the case where a watched game's card disappeared
- including the common end state where every remaining watched game just
finished at once, leaving zero cards at all - was silently dropped before
it ever reached `background.js`. The last real reading (`claimed: 5, total:
6`) had no path to ever being overwritten.

**Fix:**
- `content.js`: `scanInventory()` now always sends the `inventoryProgress`
  message, even with an empty `campaigns` array - a watched game's card
  being missing is itself a signal, not something to swallow.
- `background.js`: `mergeInventoryProgress()` no longer early-returns on an
  empty `campaigns` array. New reconciliation pass: for every game still on
  `watchList` that has a prior reading with real progress (`total > 0`, not
  already `allComplete`/`expired`) but is absent from the current scan,
  track a per-slug `missingScans` counter. Once a slug has been missing for
  `REQUIRED_MISSING_SCANS` (2) consecutive scans (~2 minutes apart,
  `content.js`'s `inventoryScanIntervalId`), it's inferred `allComplete:
  true` and its watch tab closes - matching the badge Twitch's own
  inventory page already shows. Requiring 2 consecutive misses (not 1)
  keeps this fail-closed against a single mid-render hiccup, the same
  posture as every other DOM-scrape heuristic in this file.

**Tests:** `test/auto-watch-multi-tab.test.js` -
`testCardVanishedFromInProgressMarksComplete` (two watched games; one
game's card vanishes for 2 consecutive scans while the other keeps
reporting normally - asserts the tab stays open after 1 miss, only closes
after the 2nd, and the still-reporting game is untouched throughout). All
seven test files pass; `web-ext lint` clean (0/0/0).

`BUILD_MARKER` → `2026-09-15-r1`, `manifest.json` → 0.6.7.

Committed to `master` as `fe143a4`, pushed to GitHub (`dev` fast-forwarded
to match, local and remote). Submitted to the public AMO listed channel
via `npm run submit:listed` - lint clean (0/0/0), signed and auto-approved
to `web-ext-artifacts/33d37586a96d443fa884-0.6.7.xpi`, recorded in
`.amo-submitted-versions.json`. Firefox installs auto-update from the AMO
listing.

## 2026-09-25 — Fix: a reward counted as claimed at 100% progress, before the claim actually happened (0.6.8)

**Problem (found while checking what a drop card actually shows):** a live
capture of `/drops/inventory` showed a nopixel card with four reward tiers all
at 100% but each still carrying a "Claim Now" button - none of them were in
the page's own Claimed list yet. `parseInventoryCampaigns()` counted any tier
whose `[role="progressbar"]` was at 100% as claimed, so this card read as
4/4 -> `allComplete`, closing its watch tab and marking the game done while
the rewards were still unclaimed.

**Fix:** a tier now counts as claimed only when its reward name is present in
the inventory's Claimed section AND its bar is at 100%.
- `content.js`: `extractTierName(bar)` reads the reward name (real card: name
  `<p>` and bar sit in sibling divs under a per-tier wrapper). New
  `extractClaimedCounts()` reads the Claimed section into a `Map<name, count>`.
  Located structurally, not by text (heading "Claimed" and "N hours ago" are
  locale-dependent): the `<h5>` after the last campaign card, up to the next
  `<h4>`, taking each `<p>` whose parent's previous sibling holds another `<p>`
  (a claimed row is `(div (div time+qty) (div (p NAME)))`).
- Same-named tiers match Claimed entries one-for-one (the nopixel card has two
  "GTA$250K" tiers, so it needs two entries). The 100% guard stops a same-named
  reward from an older campaign marking an unfinished tier claimed.
- `scanInventory()` skips the scan when the Claimed section isn't rendered yet
  (`null` = can't tell) instead of reporting every tier unclaimed; the next
  60s scan retries. Twitch's `DropsListPresentation` (read out of the live JS
  bundle) renders the heading + description whenever it is not loading, and an
  empty-state message (not a list row) for an account with no claims, so an
  empty Map is distinguishable from "not loaded" and the empty-state text is
  never mistaken for a drop name.
- Known limits: Claimed shows only the first page (a "Load More" button we
  never click) so a very old claim can read as unclaimed; a game whose card
  has vanished from In Progress is still handled by the 0.6.7 inference.

**Verified live** against the real page: 20 Claimed entries; WoW BlizzCon
card -> "Cuddly Blue Grrgle" and "200 Trader's Tender" claimed (2 of 4),
nopixel card -> 0 of 4 (all pending "Claim Now"). Noted in passing: campaign
cards still show no game name, and the WoW boxart URL (`ttv-boxart/18122-285x380.jpg`)
has no `_IGDB-` segment, which `extractGameIdFromBoxart()`'s regex would not
match - not changed here, worth a separate look.

**Tests:** `test/inventory-parse.test.js` fixtures rebuilt to the real tier
and Claimed-row structure; added a 100%-but-not-in-Claimed case, duplicate
names, name-in-Claimed-with-bar-below-100%, and missing vs. empty Claimed
section. All seven test files pass; `web-ext lint` clean (0/0/0).

`BUILD_MARKER` -> `2026-09-25-r1`, `manifest.json` -> 0.6.8.

Committed to `master` as `7fa3508`, pushed to GitHub (`dev` fast-forwarded
to match, local and remote). Submitted to the public AMO listed channel
via `npm run submit:listed` - lint clean (0/0/0), signed and auto-approved
to `web-ext-artifacts/33d37586a96d443fa884-0.6.8.xpi`, recorded in
`.amo-submitted-versions.json`. Firefox installs auto-update from the AMO
listing.

## 0.6.9 - leave a channel that went offline or switched game

**Problem:** a watched streamer ending the stream or switching to another game
did not make the extension change channel. content.js only recognised an
offline page by Twitch's offline marker classes/text, and had no check for a
category change at all, so both cases waited for `verifyDropStatus`'s
17-minute progress comparison (which also fails closed when no
`timeRemainingMin` can be read). Even after bouncing to the directory,
`pickBestChannel()` could re-pick the same channel while Twitch's listing
still showed it.

**Fix:**
- `channelProblem()` (content.js) returns `"offline"` or `"game:<slug>"`. The
  game comes from `[data-a-target="stream-game-link"]` (href
  `/directory/category/<slug>`, captured live) compared with the slug the tab
  was picked for. A page that was live (viewer count seen) and lost the
  viewer count without any offline marker also counts as offline; a player
  content gate never does.
- The same problem must be seen again 10s later before acting, so a page
  mid-render does not bounce a good channel. Checked on the existing 60s tick.
- background.js `handleChannelUnusable()` (new `channelGameChanged` message,
  plus the existing `channelOffline`) blocks that channel for 20 min
  (`UNUSABLE_CHANNEL_COOLDOWN_MS`) so it is not re-picked. Deliberately
  shorter than `rejectChannel`'s 45 min and it leaves `watchMeta`/`dropSignals`
  alone; raids/redirects stay log-only.

**Verified live** (web-ext + RDP against a logged-in profile, watch tab on
Halo Infinite): rewriting the stream game link to `just-chatting` on the
channel page -> within ~1.5 min the tab returned to the directory, picked a
different channel and the old one was in `blockedChannels` with a ~20 min
expiry; removing the viewer-count element on the next channel -> same, moved
to a third channel and blocked.

**Tests:** `test/channel-live-detection.test.js` gains game-change (same,
case-insensitive, different, link not rendered) and ended-stream-without-
marker (was live / never live / content gate / explicit offline) cases. All
test files pass.

`BUILD_MARKER` -> `2026-09-27-r1`, `manifest.json` -> 0.6.9.

Committed to `master` as `53ffe98`, pushed to GitHub (`dev` fast-forwarded to
match, local and remote). Submitted to the public AMO listed channel via
`npm run submit:listed` - lint clean (0/0/0), signed and auto-approved to
`web-ext-artifacts/33d37586a96d443fa884-0.6.9.xpi`, recorded in
`.amo-submitted-versions.json`. Firefox installs auto-update from the AMO
listing.

## 0.6.10 - game-change check no longer depends on the directory slug

**Problem:** 0.6.9's game-change check compared the channel page's category
slug with the slug the tab was picked for. Those can legitimately differ (a
renamed/aliased game whose directory slug isn't the one Twitch puts on the
channel page), which would bounce a perfectly good channel every time - the
limitation flagged when 0.6.9 shipped.

**Fix:** `channelProblem(baselineGame, seenLive)` now compares against the
category the channel showed the first time it was seen live (`baselineGame`,
set on the first 60s tick), so only a real change while watching counts.
A channel already under the wrong category at pick time is still the drop-
progress verification's job.

**Verified live** (web-ext + RDP, Halo Infinite watch tab): rewriting the
stream game link to a slug unlike the expected one before the first tick ->
no bounce after 100s (the 0.6.9 logic would have bounced); changing it again
afterwards -> tab returned to the directory, picked another channel, old one
blocked ~20 min.

**Tests:** game-change test now uses a baseline (same, case-insensitive,
changed, link missing, no baseline yet). All test files pass.

`BUILD_MARKER` -> `2026-09-27-r2`, `manifest.json` -> 0.6.10.

Committed to `master` as `9345155`, pushed to GitHub (`dev` fast-forwarded
to match). Submitted to the public AMO listed channel via
`npm run submit:listed` - lint clean (0/0/0), signed and auto-approved to
`web-ext-artifacts/33d37586a96d443fa884-0.6.10.xpi`, recorded in
`.amo-submitted-versions.json`.

## 0.6.11 - local debug log export (no remote-debugging access needed)

**Why:** diagnosing a live "no longer usable:" report (see 0.6.9/0.6.10)
required either remote-debugging access to the user's real, logged-in
Firefox profile (opens a debugger port capable of controlling that browser
session - too much access for reading one log line) or asking the user to
manually copy console output. Neither scales, and this extension has other
users too, so what gets captured needed to be documented plainly.

**What was added:**
- `background.js` keeps an in-memory ring buffer (last 1000 lines) of its
  own log() output: channel/game names it watched or rejected, timestamps,
  drop-campaign progress numbers, and its own rotation decisions (e.g.
  `channel X unusable (offline)`). Nothing in these lines reads Twitch
  login/session/token data in the first place - confirmed by inspecting
  every `log(...)` call site.
- A popup button ("Export debug log") and an automatic, throttled
  (at most every 5 min) write right after a channel is dropped, both write
  this buffer to a plain text file via `browser.downloads.download`
  (new `downloads` permission). The real on-disk path is resolved via
  `downloads.search()` and shown back to the user - Firefox's configured
  download folder isn't necessarily one literally named "Downloads" (this
  project's own test profile has it set to `D:\Browser`, confirmed live).
- **Never leaves the device.** No server involved, nothing uploaded
  automatically - a user shares the local file only if they choose to.
  Documented in README.md (new "Debug log" section) and in the popup
  itself (a hint under the button, localized in all 9 languages).

**Verified live** (web-ext + RDP): `exportDebugLogToFile()` returned
`{ok:true, path:"D:\Browser\twitch-drop-claimer-debug.log"}` matching the
test profile's actual configured download folder (not a hardcoded guess),
and the file on disk contained real recent log lines in the documented
format with no credentials/tokens.

**Tests:** the three test files that load background.js in a vm sandbox
(`auto-watch-multi-tab`, `drop-verification`, `toggle-behavior`) gained
`browser.downloads` + `URL`/`Blob` stubs so `rejectChannel`/
`handleChannelUnusable`'s new auto-export call doesn't crash under test.
`test/i18n.test.js` key-parity extended to the 4 new strings across all 9
languages. All test files pass; lint clean (0/0/0).

`BUILD_MARKER` -> `2026-09-27-r3`, `manifest.json` -> 0.6.11.

Committed to `master` as `e63aec3`, pushed to GitHub (`dev` fast-forwarded to
match). Submitted to the public AMO listed channel via `npm run
submit:listed` - lint clean (0/0/0), signed and auto-approved to
`web-ext-artifacts/33d37586a96d443fa884-0.6.11.xpi`, recorded in
`.amo-submitted-versions.json`. Firefox installs auto-update from the AMO
listing; existing users will see a permission-upgrade prompt for the new
`downloads` permission.

**2026-09-27 addendum:** at the user's request, disabled the 0.6.11 file on
AMO (`PATCH /api/v5/addons/addon/{addon}/versions/{id}/` with
`is_disabled: true`, version id `6518459`) so it's no longer offered for
install/auto-update - confirmed via the addon detail endpoint that
`current_version` reverted to `0.6.10` (id `6518047`) for everyone else,
while the listing itself stays public (`status: public`). The signed 0.6.11
xpi stays available locally for the user's own private testing at
`web-ext-artifacts/33d37586a96d443fa884-0.6.11.xpi` (install manually via
`about:addons` -> gear icon -> "Install Add-on From File..."). Re-enabling
later (if the debug-log feature is confirmed working and meant for
everyone) is the same PATCH with `is_disabled: false`.

## 0.6.12 - pin a specific channel with `@name`; one-click bug reports

**Why:** two separate user requests. First: auto-watch always auto-picked
the lowest-viewer live channel in a game's directory - no way to say "watch
*this* streamer specifically" (e.g. a trusted channel known to reliably run
the drop). Second: reporting a bug meant exporting the local debug log file
and manually attaching/pasting it somewhere - more friction than necessary,
and no standard way for other users to get diagnostics back to the
developer at all.

**What was added - pinned channels:**
- `parseWatchList` (shared.js) now treats a line starting with `@` (e.g.
  `@somestreamer`) as a pinned channel instead of a game. It starts under a
  synthetic `channel:<name>` slug (a stable, unique storage key before the
  played game is known) and shares the same priority-ordered list / tab
  quota as game entries - no separate pool.
- `autoWatchTick` (background.js) opens a pinned entry's tab straight at
  `channelUrl(channel)`, never the directory, and immediately populates
  `watchMeta` + fires the existing fresh-tab playback flash (previously only
  reachable via `handleDirectoryPicked`, which pinned tabs never go
  through).
- `lacksOpenCampaign` and `annotateWatchListFromCampaigns` skip pinned
  entries entirely - trusted by virtue of being pinned, never gated on
  whether the campaigns snapshot happens to know about the game yet.
- content.js's channel-page monitor gained a pinned branch: never bounces
  to the directory for offline/game-changed (both expected states, not
  failures - it just keeps waiting/tracking in place), and on a raid/
  redirect returns to the pinned channel itself rather than following the
  raid or falling back to a directory pick. It reports the currently-played
  game via a new `currentStreamGame()` (name -> `toSlug()` the *same* way
  `parseInventoryCampaigns` derives its own card slug, not the channel
  page's raw category href, so a renamed game like Rainbow Six Siege still
  lines up with the ALIASES-corrected slug the inventory page uses).
- `handleChannelPlayingGame` (background.js) rebinds a pinned entry's slug
  from the synthetic key to the real game slug the first time it's learned,
  and again if the channel later switches to a different game - migrating
  `watchTabs`/`watchMeta`/`invalidSlugs`/`emptyUntil`/`gameWaitUntil`/
  `blockedChannels` to the new key without touching the tab itself, always
  resetting `watchMeta` fresh (never carrying a stale baseline from before
  the game was known) and dropping `campaignProgress` for the old slug on a
  genuine game switch (never misattributing one game's progress to
  another). Refuses to bind onto a slug another watch-list entry already
  owns rather than corrupting either entry.
- `verifySweep` excludes pinned entries from both channel rotation and the
  "all stalled together" system-wide heuristic - a pinned channel that
  stalls is only logged, never rejected/rotated.
- Popup: heading changed to "game/@channel list", hint documents the `@`
  syntax, preview line and per-row status handle pinned entries (showing
  `@name (Detected Game)` once resolved, never a bogus "no open drop"
  badge).

**What was added - one-click bug reports:**
- A small stdlib-only Python HTTP relay (`report-service/`, not part of the
  extension bundle - excluded via `submit-amo.js`'s `EXTENSION_FILES`
  whitelist) deployed on an existing always-on GCE VM (`poe-bot-vm`,
  project `poe-discord-bot-501417`; its ephemeral IP was promoted to a
  static reservation so the endpoint address never changes under the
  extension). Accepts a POST'd log + version + UI language, rate-limits
  itself (20/hour, in-memory), and creates a GitHub issue on this repo via
  a fine-grained PAT (scoped to only this repo, Issues: Read/write) that
  lives solely in the VM's `/opt/report-service/.env` - never inside the
  extension's own public, fully-inspectable source. Verified end-to-end
  live: a test POST created and was confirmed at
  github.com/foolshang/twitch-drop-claimer/issues/1, then deleted via
  `gh issue delete`.
- New "Send bug report" button next to "Export debug log" in the popup:
  posts the same log-buffer text `reportBugToGitHub()` (background.js) and
  shows the resulting issue link (or error) inline - no file to attach, no
  GitHub account needed, one click.
- README's "Debug log" section corrected: the previous "never leaves your
  computer, no server involved" claim no longer holds for this one new
  button (it was accurate for the local export/auto-export, which is
  unchanged) - split into its own paragraph naming exactly what this button
  sends and why a server is involved at all (avoiding a shipped write
  token).

**Tests:** new `test/pinned-channel.test.js` (7 cases: `@channel` parsing/
dedup, direct-to-channel tab opening bypassing the campaigns gate, shared
tab quota across games and pinned channels, slug resolution + rebinding
in place without touching the tab, dropping stale progress on a game
switch, refusing a colliding slug, and stalled-pinned-channel never being
rotated/blocklisted). All 8 test files pass; lint clean (0/0/0).

`BUILD_MARKER` -> `2026-09-27-r5`, `manifest.json` -> 0.6.12.

Committed to `master` as `9e8bad0`, pushed to GitHub (`dev` fast-forwarded
to match). Submitted to the public AMO listed channel via `npm run
submit:listed` - lint clean (0/0/0), signed and auto-approved to
`web-ext-artifacts/33d37586a96d443fa884-0.6.12.xpi`, recorded in
`.amo-submitted-versions.json`. Firefox installs auto-update from the AMO
listing; existing users will see a permission-upgrade prompt for the new
host permission to the bug-report relay's address.

## 0.6.13 - remove the manual "Export debug log" button

**Why:** at the user's request, right after 0.6.12 shipped "Send bug
report" - having both a manual file-export button and a one-click
send-to-GitHub button was redundant clutter; the one-click path covers what
the file export was for.

**What changed:** removed the popup button, its click handler, and the
`"exportDebugLog"` message-handler case in background.js. The underlying
`exportDebugLogToFile()` function and the automatic, throttled
(`maybeAutoExportDebugLog()`, at most every 5 min, right after auto-watch
drops a channel) write to a local file are untouched - that mechanism isn't
tied to the button and is still useful on its own. Dropped the 5 now-unused
i18n keys (`btn_export_debug_log`/`export_debug_log_{hint,working,done,
failed}`) across all 9 languages, and split README's "Debug log" section so
the "never leaves your computer" claim is scoped correctly to just the
automatic local copy (it stopped being true for the whole section the
moment 0.6.12 added a button that does talk to a server).

**Tests:** all 8 test files pass unchanged; i18n key parity re-verified at
81 keys/language (was 86). Lint clean (0/0/0).

`BUILD_MARKER` -> `2026-09-27-r6`, `manifest.json` -> 0.6.13.

Committed to `master` as `606c393`, pushed to GitHub (`dev` fast-forwarded
to match). Submitted to the public AMO listed channel via `npm run
submit:listed` - lint clean (0/0/0), signed and auto-approved to
`web-ext-artifacts/33d37586a96d443fa884-0.6.13.xpi`, recorded in
`.amo-submitted-versions.json`.

## 0.6.14 - bug-report parts, no more campaigns tab, pinned channels catch going live

**Problem 1 - "Send bug report" failed with `NetworkError when attempting to
fetch resource`:** the button POSTed the whole 1000-line log buffer as one
request. The relay (`report-service/main.py`) rejects a body over 60,000 bytes
with a 413 it sends *before reading the body*, so the connection was reset
and `fetch()` only surfaced an opaque NetworkError. Reproduced against the
relay with a 70 KB body (413 headers, then `ConnectionAbortedError`; rejected
before any issue is created). The relay's own "a 1000-line log is nowhere
near this" comment was wrong for a long multi-tab run.

**Fix 1:** `reportBugToGitHub()` now cuts the log on line boundaries into
parts whose JSON-escaped `log` field stays under 49,000 bytes (whole request
body under 50 KB), sends each as its own request/issue tagged
`=== bug report <id> - part i/n ===` with a shared id, and stops at the first
failure with `part i/n (k sent): <error>`. A small log is still one plain
request. A single over-long line is sliced without splitting surrogate
pairs. The popup shows the first issue URL plus `(+N)` for extra parts. No
relay change or redeploy needed. Note the relay's 20 requests/hour global
limit: a big report can now use several of them.

**Problem 2 - a transient pinned `/drops/campaigns` tab got in the way of
browsing other campaigns:** `refreshOpenCampaigns()` opened it on enable,
every 45 min, on every watch-list save and from a popup button.

**Fix 2:** the tab-opening code is gone (function, all five callers, the
`refreshCampaigns` message, the popup "Check All Campaigns now" button/status
and their i18n keys in all 9 languages, and the two `games_hint` sentences
that promised a check after saving). The `openCampaigns` snapshot is now
passive only: it is stored whenever the user has `/drops/campaigns` open
themselves (inject.js extractor unchanged), still feeds
`annotateWatchListFromCampaigns()` and the `lacksOpenCampaign()` gate, and
that gate still fails open once the snapshot is older than 6 h.

**Problem 3 - a pinned `@channel` that was offline and later went live was
never watched:** the only "flash the tab so Twitch's player starts"
(`flashTabToStartPlayback`) ran at tab creation, when an offline channel has
no stream to start; the pinned branch of content.js's channel-page monitor
just returned while offline, and nothing reloaded the page. Whether Twitch
flips an offline page to live by itself in a hidden tab was not established,
so the fix covers both cases.

**Fix 3:** while a pinned channel's page shows explicit offline markers
(`looksOffline()`), content.js reloads it every 3rd 60 s tick (never for a
loading page or a subscriber-only content gate); the first time it sees the
channel live it sends `pinnedChannelLive`, and background.js flashes that tab
(pinned entries only, dedicated watch window only, not twice within 2 min).
An early trigger reloads on the next tick when the left sidebar already lists
the channel as live while the page says offline: scoped strictly to that one
channel's own entry (the bare word "Live"/any LIVE badge is other channels' -
the 2026-08-27 contamination), rate-limited to one such reload per 2 min via
`sessionStorage` so a stale sidebar can't cause a reload loop. Sidebar DOM
live-verified over RDP on 2026-09-28 in both modes: expanded
(`a.side-nav-card__link`, offline = `side-nav-card__link--offline`, only 5
followed shown until "Show More") and collapsed to avatars (`a.side-nav-card`,
offline = `.side-nav-card__avatar--offline` inside, lists every followed
channel); channels under "Live Channels" count as live too; a channel not in
the sidebar gives no opinion and the 3-tick reload still applies.

**Investigated and dropped:** a "Drops Enabled" tag preference (tagged
channels first when picking, tag/game/live status logged when progress
stalls). Live-verified the tag is readable (directory card
`button.tw-tag[data-a-target]`, channel page `a.tw-tag`, also in a hidden
tab), but it is a freeform tag the streamer types (spellings vary by
language/typo, no tag id in the DOM), and campaign progress stays the ground
truth - the user cut the whole feature before commit.

**Tests:** new `test/bug-report-chunking.test.js` (5 cases: small log =
one plain request, 1000 lines -> 5 lossless parts all under 50 KB, escape-
heavy log, giant single line, stop at first failed part),
`test/no-campaigns-tab.test.js` (every former trigger against a stale
snapshot opens no campaigns tab; the passive path still stores a snapshot)
and `test/pinned-live-wait.test.js` (11 cases: reload cadence, no reload for
loading/content-gate pages, live reported once per session, sidebar early
reload in expanded/collapsed/recommended forms, rate limit, non-pinned tabs
unchanged, background flash rules). `channel-live-detection.test.js` /
`inventory-parse.test.js` unchanged. All 11 test files pass; lint clean
(0/0/0); i18n key parity 76/language (was 81).

`BUILD_MARKER` -> `2026-09-28-r7`, `manifest.json` -> 0.6.14.

Committed to `master` as `5bed89f`, pushed to GitHub (`dev` fast-forwarded
to match). Submitted to the public AMO listed channel via `npm run
submit:listed` - lint clean (0/0/0), signed and auto-approved to
`web-ext-artifacts/33d37586a96d443fa884-0.6.14.xpi`, recorded in
`.amo-submitted-versions.json`. No new permissions, so no upgrade prompt.

## 0.6.15 - HTTPS bug relay, one watch window per Firefox start

**Problem 1 - "Send bug report" still failed with `NetworkError` on 0.6.14:**
the message had no `part i/n` prefix, so it was a single small request - not
the 60 KB body cap fixed in 0.6.14. Reproduced live: in a copy of the user's
profile (`dom.security.https_only_mode = true`), a plain
`GET http://35.188.24.245:8090/` from the extension's own popup page failed
with `TypeError: NetworkError` while `curl` from the same machine returned
200; relaunched with `--pref=dom.security.https_only_mode=false` the same GET
gave 200 and a POST got the relay's own JSON answer. Firefox's HTTPS-Only Mode
blocks the relay's plain `http://IP:port` outright, so every user with that
mode on could never send a report (0.6.14's part splitting was a real but
different bug).

**Fix 1:** the relay is now reachable over HTTPS. On the VM (`poe-bot-vm`):
Caddy from its official apt repo terminates TLS for
`35-188-24-245.sslip.io` (public wildcard-DNS name that resolves to the VM's
static IP - no domain purchase; Caddy gets and renews the Let's Encrypt cert
itself) and reverse-proxies to the unchanged relay on `127.0.0.1:8090`; new
firewall rule `allow-report-https` (tcp:80,443). The old `http://...:8090`
endpoint is left open for 0.6.14-and-older clients. `REPORT_BUG_URL` and the
manifest host permission now use `https://35-188-24-245.sslip.io`. Verified
with HTTPS-Only Mode ON: GET 200, POST -> relay JSON, and one real report sent
through the popup's own `reportBug` message (issue #2, checked and deleted).
Steps recorded in `report-service/report-service.service` (undo:
`systemctl disable --now caddy`, delete the firewall rule). The changed host
permission means Firefox asks existing users to approve the update.

**Problem 2 - three Firefox windows on every start, plus stale tabs:** window
and tab ids are numbered from 1 again each session and Firefox restores last
session's windows. The user's session file showed the old watch window
restored next to a freshly created one (6 tabs: pinned inventory, two watch
channels, two leftover pinned `/drops/campaigns` tabs from the removed
transient tab, and an `about:home` tab left by `windows.create()`), and a
remembered `watchWindowId`/`watchTabs` id can equal one of the USER's own
windows/tabs after a restart.

**Fix 2:** `resetStateForNewBrowserSession()` (marker in `storage.session`,
verified present in Firefox 140+) forgets remembered tab/window ids in a new
session; `getOrCreateWatchWindow()` first adopts an existing window that looks
like ours (only pinned twitch.tv tabs / the inventory / blank tabs, with an
inventory tab; a looser form - a lone inventory tab - is adopted but never
closed) and closes its stale tabs; `sweepStaleWatchLeftovers()` at the start
of every auto-watch tick closes further look-alike windows that session restore
landed late and any pinned `/drops/campaigns` tab in the watch window, then
reopens the inventory if it only lived in a closed window. Any ordinary tab
(YouTube, the user's own unpinned Twitch tab, an extension page) marks a window
as the user's - it is never adopted-over or closed. Live check in Firefox: a
simulated restored watch window was closed by the sweep within the first tick
while a window with an extension page + pinned inventory was left alone.
An extension reload with a lone-inventory watch window opened no new window.
Not established: whether `storage.session` survives an extension reload (the
design is correct either way; if it is cleared, a reload just re-adopts the
window and reopens the watch tabs once).

**Not reproduced:** the user's `/drops/campaigns` page spinning forever when
they open All Campaigns themselves. In a copy of their profile with 0.6.14
loaded the page rendered normally (it showed "There are no Drops campaigns
available currently" at the time). Suggested isolation: Troubleshoot Mode /
a private window; inject.js only wraps `fetch`/XHR passively and cannot block a
response.

**Correction (found in 0.6.16):** that empty page was not a rendering bug of
this extension. See "0.6.16" below: the page's Drops-only GQL operations
(`ViewerDropsDashboard` etc.) were answered with `failed integrity check`, and
the same empty list reproduces with the extension removed.

**Tests:** new `test/session-windows.test.js` (7 cases, fake windows/tabs
registry including the id-collision case - fails against the 0.6.14 code at
"adopted, not the user's window 2"). All 12 test files pass; lint clean
(0/0/0).

`BUILD_MARKER` -> `2026-09-29-r8`, `manifest.json` -> 0.6.15.

## Follow-up to 0.6.15, before commit — pinned-channel reload moved to background.js

**Problem:** the pinned-`@channel` offline-reload fix above (Fix 3, still
uncommitted) put its `setInterval` + `location.reload()` in content.js - a
tab Firefox discards for memory has no content script left running at all, so
that timer could silently stop firing forever, reintroducing the exact bug it
was meant to fix. This project already solved the equivalent problem for the
inventory tab (`RELOAD_ALARM`, background.js-driven, unconditional
`tabs.reload()` every 15 min) - the pinned-channel code didn't follow that
same, already-established, more robust pattern.

**Fix:** content.js's pinned branch now only reports what the DOM shows every
60s tick (`pinnedChannelStatus`: `live` true/false/null, plus a `sidebarLive`
hint while offline) and never reloads itself. background.js owns the decision
and the actual `browser.tabs.reload()`:
`handlePinnedChannelStatus()` reloads after 3 consecutive offline reports or
immediately on a sidebar-live hint (rate-limited to one reload per 2 min per
tab); `sweepStalePinnedHeartbeats()`, run every minute off the existing
`AUTO_WATCH_ALARM`/`autoWatchTick()` cadence, force-reloads any pinned tab
that has reported nothing at all for 5 minutes - the safety net for a tab
whose content script died outright, which `tabs.reload()` recovers even
though the tab was discarded. The playback-start "flash" (unchanged) still
only ever fires inside the dedicated watch window - this only changes who
decides to reload, not the tab-activation etiquette.

**Verified live** (not just unit tests): pinned `@ds_lily` (offline at the
time) against a copy of the user's profile; background.js's own log showed
the exact designed sequence - three ~60s-apart "no fresh inventory reading
yet" ticks, then `pinned channel ds_lily - still offline - reloading to catch
it going live - reloading its tab`, called from background.js while the tab
was never the active tab of any window. Tab remained tracked and normal after
the reload.

**Tests:** `test/pinned-live-wait.test.js` rewritten (14 cases): content.js
side (status message shape per DOM state, non-pinned tabs send nothing,
content.js's own `location.reload` spy never fires) and background.js side
(flash-once-live, 3-tick reload, sidebar-hint immediate reload + rate limit,
live resets the counter, `live:null` never acts, ignores untracked/off,
heartbeat safety net recovers a "dead" tab via a fake-clock `Date.now` passed
into the vm context - overriding the host's `Date.now` has no effect on code
running in a separate `vm.createContext`, discovered while writing this). All
12 test files pass; lint clean (0/0/0). `HISTORY.md`'s 0.6.15 entry above is
otherwise unchanged; this section documents the pre-commit correction.

Committed to `master` as `c136598`, pushed to GitHub (`dev` fast-forwarded
to match). Submitted to the public AMO listed channel via `npm run
submit:listed` - lint clean (0/0/0), signed and auto-approved to
`web-ext-artifacts/33d37586a96d443fa884-0.6.15.xpi`, recorded in
`.amo-submitted-versions.json`. Existing users see an upgrade prompt for
the new bug-relay host permission (now https://35-188-24-245.sslip.io).

## 0.6.16 - claim scan limited to inventory/channel pages, shared claim backoff, integrity + account-link detection, adoption race

**Reported:** with 0.6.15 installed, `/drops/campaigns` showed "There are no
Drops campaigns available currently" under Open Drop Campaigns and only
CONTROL under Open Reward Campaigns, while another browser (no extension) at
the same time listed Pokémon, Special Events, The Blood of Dawnwalker, etc.

**Root cause of the empty list: not this extension.** In a copy of the user's
profile, normal Firefox launch (no web-ext, no RDP), with only this extension
removed, the page shows exactly the same empty list. Through web-ext + RDP the
page's GQL traffic (all HTTP 200) shows why: `ViewerDropsDashboard` (the
campaign list), `DropsInventoryRewardGroupStatus` (the drops inside a
campaign) and `DropsPage_ClaimDropRewards` (the claim mutation) all come back
with `errors: [{message: "failed integrity check"}]` and null data, while
ordinary operations sent with the same `Client-Integrity` token succeed and
`gql.twitch.tv/integrity` itself answers 200 - Twitch applies a stricter
integrity bar to Drops-only operations. It is identical with a do-nothing
extension, with a probe extension that only observes, and with 0.6.15, so
`inject.js` wrapping `fetch`/XHR is not the cause (the page's own `fetch` is
already non-native without any extension of ours). The 0.6.15 "Not reproduced"
note above was this same failure. **Confirmed by the user in their real
Firefox on 2026-09-30:** clearing the twitch.tv cookies and logging in again
brought the `/drops/campaigns` list back - Twitch had flagged the old
session/device (a Drops-only integrity failure); it was not this extension's
code and not any other extension. Not proven, only suspected, why that session
was flagged: (a) 0.6.15 re-clicking rejected claims every few seconds (see
Problem 3), (b) the web-ext/RDP live tests run since 2026-09-10 with a copy of
the user's real cookies/profile (see "Testing note" and the README rule).
web-ext/RDP launches are themselves rated the same way, so they cannot show a
working list on demand (one early run did).

**Consequence:** in such a session the claim mutation fails too - the
inventory's four "Claim Now" buttons stayed unclaimed and the extension
re-clicked them every cooldown, dozens of rejected `DropsPage_ClaimDropRewards`
calls in a few minutes (and each click also made background.js reload the
inventory tab). Auto-claim itself works (it clicks); Twitch refuses the claim.
See Problem 3.

**Problem 1 (real, found while ruling out suspects):** content.js scanned for
claim buttons on every twitch.tv page, and its generic fallback matched by
`startsWith`, so the bare Thai "รับ" matched "รับชม…" and "claim" matched
"claimed…". Live on `/drops/campaigns` with 0.6.15, four decoy buttons ("Claim
Now", "รับ", aria "รับชมสตรีม", aria "Claimed") were ALL clicked, three rounds in
30 s; with 0.6.16 none were. No such button exists on the real page today
(none of its 17 buttons matched), so this did not cause the report, but it is
one Thai label away from doing so.

**Fix 1:** `clickClaims()` returns unless the current path is the inventory or a
channel page (`isClaimScanPage()`, checked on every call because Twitch
navigates without reloading the content script). "รับ", "claim" and the other
short labels match the whole string; only an aria-label that carries the
reward name after the verb ("Claim Drop: <name>", "รับรางวัล <name>") matches by
prefix, never the already-claimed forms ("claimed…", "รับรางวัลแล้ว").

**Problem 2 (real):** at Firefox start a tab the user just opened with a URL is
`about:blank` until its navigation commits. `findWatchWindowCandidates()`
treated blank tabs as ignorable, so the user's window (pinned twitch tabs +
inventory + that tab) looked like our restored watch window and
`adoptExistingWatchWindow()` closed every tab but the inventory. Observed live
with the signed 0.6.15 in a normal Firefox launch on a copy of the profile:
the `/drops/campaigns` tab given on the command line came up as
`/drops/inventory`.
`sweepStaleWatchLeftovers()` shared the flaw (it closes whole windows).

**Fix 2:** a tab whose `status` is `loading` is never blank; and a window that
only qualifies thanks to a blank tab is looked at again after
`ADOPT_SETTLE_MS` (1.5 s) and adopted/closed only if it still qualifies, using
the second look's tab list (`findSettledWatchWindowCandidates()`, used by both
adoption and the sweep). Windows without a blank tab are handled immediately as
before.

**Problem 3 - a rejected claim was retried every few seconds for ever:**
content.js clicked a claim button and never looked whether the claim went
through, so a button that stays (Twitch rejecting the claim, see above) was
clicked again at every 5 s scan - by every open tab that shows it; every click
also wrote `lastClaim` and made background.js reload the inventory tab.

**Fix 3:** the claim state lives in background.js, per reward and shared by
every tab (first built per tab in `sessionStorage`, replaced before release:
a per-tab count restarts whenever the inventory tab is closed/reopened - it is
reloaded every 15 min - and several tabs each ran their own schedule).
- Before clicking, content.js asks background.js (`claimAsk`); background says
  no while the reward is backing off, once it is given up for the browser
  session, and while another tab holds it (`inflightAt`, held from the yes
  until the verdict or `CLAIM_INFLIGHT_TTL_MS` = 60 s, so a tab that dies
  costs no failure) - of several tabs looking at the same button one clicks
  per round. The decision and the bookkeeping have no `await` between them,
  so two tabs asking in the same instant cannot both get a yes.
- `CLAIM_VERIFY_MS` (12 s) after a click the tab judges it (`verifyClaim()`):
  no claim button for that reward left (checked by reward key, not by element -
  React may replace the node) = claimed, and only now is it recorded as the last
  claim and the inventory refresh requested; still there = rejected. The tab
  sends `claimResult {key, ok}` and background.js counts: waits 1 -> 5 -> 15 min
  (`CLAIM_BACKOFF_MS`) and gives up on the reward after `CLAIM_MAX_FAILURES` = 4
  failures in a row (no 60 min step). A success forgets the reward. A tab that
  switches off or navigates away before its verdict sends `claimRelease`.
- The state is kept in memory and mirrored into `storage.session` (without the
  in-flight hold), so it survives closing/reopening the inventory tab and a
  background-page reload inside one browser session; a new browser session
  (`resetStateForNewBrowserSession`) clears both and `claimHealth`.
- Reward key = the alt text of the reward image in the button's own card, else
  the button's label (all anonymous buttons then back off together). No answer
  from background = no click.
- background.js logs one line per verdict into the debug log (`claim rejected,
  likely integrity - backing off N min for "<reward>" (failure k/4)`, `... not
  retrying "<reward>" this session`, `claim went through: "<reward>"`) - the
  lines a bug report shows, unlike content.js's console - and keeps
  `claimHealth.streak` (rejected claims in a row across rewards, reset by any
  success) for the popup: at `CLAIM_WARN_STREAK` (3) it shows `claim_fail_warning`
  (all 9 languages) telling the user to claim by hand on the inventory page or
  check their session. Scans that find only buttons that are backing off are
  throttled like clicks.
Not verified: what Twitch's real claim button DOM looks like (the reward-key
lookup is best effort).

**Problem 4 - the user was never told that Twitch was refusing Drops:** the
extension kept clicking (and, with Fix 3, backing off) while the popup said
nothing, and the campaign list quietly stayed empty.

**Fix 4 (integrity detection, passive - inject.js only reads what Twitch
answers):** `INTEGRITY_EXTRACTORS` watch `ViewerDropsDashboard`, `Inventory`,
`DropsInventoryRewardGroupStatus` and `DropsPage_ClaimDropRewards` for an
`errors[]` message containing "failed integrity" and send `integrityFailed`.
`dropsOpOk` is sent when `ViewerDropsDashboard`, `DropsInventoryRewardGroupStatus`
or the claim answer normally - deliberately NOT `Inventory`, which kept working
in a flagged session (seen live), so it proves nothing. background.js, on
`integrityFailed`: `claimAsk` answers no for every reward in every tab at once
(no waiting for a backoff), one log line (`Twitch refused <op> with "failed
integrity check" - this session looks flagged for Drops. Auto-claim is stopped
in every tab; clear twitch.tv cookies and log in again`; repeats, which come
several times per page load, are not logged again), and the flag goes into
`storage.session` (`integrityFlag`). It clears on `dropsOpOk` (the per-reward
backoff state, the streak and the account-link list are reset with it: those
refusals were the session's fault) and on a new browser session. Not counted as
claim failures. The popup shows `integrity_warning` (all 9 languages: Twitch is
rejecting Drops for this session - clear twitch.tv cookies and log in again),
follows `storage.session` live, and hides the vaguer claim-streak warning while
it shows.

**Problem 5 - a claim refused because the game account is not connected looked
like any other failed claim:** it would have backed off 1 -> 5 -> 15 min and
fed the "Twitch keeps rejecting claims" warning although nothing is wrong with
the session.

**Fix 5:** inject.js reports `claimNotLinked` when a claim response says the
account is not connected (an error message such as "Connect your Twitch and
game accounts", an error code about an unconnected/unlinked account, or
`claimDropRewards.isUserAccountConnected === false`; an integrity refusal is
never classified this way). inject.js also numbers claim requests
(`claimRequest`, `seq`, in request order, as they go out); content.js pairs
each request with the oldest click of its own that has no request yet, so it
knows WHICH reward was refused, and tells background.js (`claimNotLinked`): only
that reward stops for the browser session (`{stop: true, notLinked: true}`), all
other rewards keep claiming, and it never touches `claimHealth` or the integrity
flag. The popup shows one line per refused reward - `claim_not_linked_warning`
with the game name when the reward's card carries the boxart id that
`gameIdMap` resolves, else the reward name - and a button opening
`https://www.twitch.tv/drops/campaigns`. When `ViewerDropsDashboard` later
reports `accountConnected` for that game the reward is released again.
**Not verified:** the real shape of Twitch's "account not connected" claim
response was never captured (the three detectors above are guesses from the
wording the user gave and from `isUserAccountConnected` on the campaign data),
so on a real refusal it may not fire - it then falls back to the ordinary
failed-claim backoff, which is safe.

**Testing note - do not use web-ext/RDP to decide this:** Drops-only GQL
operations failed the integrity check in EVERY web-ext/RDP test environment
used for this entry (do-nothing extension, observe-only probe, 0.6.15, 0.6.16;
one early run listed campaigns, all later ones did not, including pristine
profile copies), so what happens in a user's normal Firefox cannot be read off
those launches - they are rated differently, and driving a real logged-in
session that way may itself count against the account. From here on: unit tests
with a fake DOM/clock only, no live runs with the user's cookies. The live
observations below were made before that rule and are kept as recorded.

**Verified live** (copy of the user's profile, web-ext + RDP, extension
0.6.16 confirmed running: `BUILD_MARKER = 2026-09-30-r1`, manifest 0.6.16 -
this is the state before Fix 3, which has unit tests only):
decoy buttons on `/drops/campaigns` not clicked in 30 s (0.6.15: clicked, see
above); the start-URL tab survived and the watch window opened normally; on
the inventory page the real "Claim Now" buttons are still clicked (the
mutation is then rejected by Twitch, see above). Not verified live: the
adoption race with 0.6.16 (needs the installed, signed extension in a normal
launch - the temporary web-ext install starts differently and the tab
survived there with 0.6.15 too, so only the unit tests exercise the fix);
that `/drops/campaigns` lists the same campaigns as a browser without the
extension, and `openCampaigns` (both need a session Twitch's integrity check
accepts - not available in any test launch).

**Tests:** new `test/claim-scan-scope.test.js` (4 cases: no scan on
campaigns/directory/home/settings/VOD, still claims on inventory and channel
pages, single-page navigation honoured at click time, 15-label matching table)
- fails against 0.6.15 at "campaigns page must never be scanned".
`test/session-windows.test.js` gains 3 race cases (still-loading user tab,
blank tab that navigates during the settle wait, sweep leaving a window whose
blank tab navigates) - each fails alone against 0.6.15's background.js; its
`bgSrc()` shortens the settle delay for speed. New
`test/claim-backoff.test.js` (10 cases: fake tabs, each with its own fake DOM and
the real content.js, talking to ONE real background.js on a fake clock): an
unclaimable button is clicked at 0, 75, 390, 1305 s (1 -> 5 -> 15 min, then
given up) and never again in 4 hours - against 0.6.15 the same fixture is
clicked every 5 s (2881 clicks); three tabs seeing the same button at the same
instant produce exactly one click per round (4 rounds, the same schedule);
closing and reopening the inventory tab keeps the count (clicks at 0, 75, 391,
1306 s - 4 attempts in all, not 4 more); a claim that goes through is recorded
only after the verdict and leaves no state; rewards back off independently; a
tab that dies before its verdict frees the reward after 60 s at no cost;
switching a tab off releases it; state survives a background reload
(`storage.session`) and a new browser session clears it and the popup
warning; streak / given-up list / log lines / reset on success; schedule
helpers and popup wiring. Mutation-checked: dropping the in-flight hold,
ignoring stored state, or not clearing `storage.session` on a new session each
fail a test. `claim-scan-scope.test.js` answers `claimAsk` with yes (it tests
which buttons/pages, not backoff). All 14 test files pass; `web-ext lint`
clean (0/0/0); i18n key parity holds (77/language).

New `test/integrity-signals.test.js` (11 cases; shared fixtures in
`test/claim-harness.js`, which `claim-backoff.test.js` now uses too): fake GQL
responses through the real inject.js - integrity errors of the 4 operations
give `integrityFailed`, other errors/operations and normal responses do not
(`dropsOpOk` only where it is proof, never for `Inventory`), old extractors
intact, claim requests numbered in request order, an unconnected game account
is its own signal and never an integrity failure; the real background.js with
three real content.js tabs - after `integrityFailed` not one click in any tab
for 90 s, any reward refused, one log line, `storage.session` flag, streak
untouched; a normal response changes nothing; the flag clears only on a proof
operation and resets the old refusals; a new browser session clears it, a
background reload keeps it; tabs resume at the next scan; an account-link error
stops only that reward (with its game), a manual claim request is not paired
with a click, the other reward keeps being claimed, neither the streak nor the
integrity flag move; connecting the account (campaign data) releases it;
popup wiring and 9-language strings. They fail against the previous commit
(`ViewerDropsDashboard: one integrityFailed signal`) and each of five mutants
(claimAsk ignoring the flag, account-link counted in the streak, an integrity
refusal reported as not-linked, `Inventory` as proof, no request/click pairing)
fails a test. All 15 test files pass; `web-ext lint` clean (0/0/0); i18n key
parity holds (80/language).

`README.md` (Install (development)) now carries the permanent rule: never run live tests
with a copy of a real user's cookies/profile; if live testing is needed, use a
separate Twitch test account only.

`BUILD_MARKER` -> `2026-09-30-r4`, `manifest.json` -> 0.6.16.

Signed to the UNLISTED channel on 2026-09-30 (`npm run submit`, no
`--listed`) for a few days of testing in the user's real Firefox:
`web-ext-artifacts/33d37586a96d443fa884-0.6.16.xpi`, built from `76f224e`
(`BUILD_MARKER` `2026-09-30-r4`); the version is in the local, git-ignored
`.amo-submitted-versions.json`. Not submitted to the listed channel. AMO does
not allow reusing a version number, so if the test goes well the same code
ships to listed as 0.6.17 (manifest + `BUILD_MARKER` bump only).


## 0.6.17 - "Rust" and "@streamer" side by side: progress per campaign, not per game

(Not released together with 0.6.16, which was signed to the unlisted channel
for testing; this is the next version after it.)

**Request:** a game entry ("Rust") and a pinned channel ("@streamer", a channel
that plays Rust) on the same list, each with its own tab and its own progress -
"Rust" = the regular campaign (any channel), "@streamer" = the campaign
restricted to that channel - and the pinned row shown like a game row.

**Problem 1 - they could not coexist:** `handleChannelPlayingGame` rewrote a
pinned entry's key to the game's slug and, when another entry already had that
slug, refused (`pinned channel X - won't bind to rust - already tracked by
another watch-list entry`), leaving the pinned entry parked under its synthetic
`channel:<name>` key with no game known.

**Problem 2 - progress was per game, so the wrong card could decide:**
`parseInventoryCampaigns` collapsed all cards of a game into the first active one
(`dedupeBySlugPreferringActive`). A game can have a general campaign and many
campaigns that only count on named channels, and their inventory cards share the
boxart. So a "Rust" entry took the numbers of whichever card came first in the
DOM - possibly a campaign restricted to other channels, one that watching the
directory's lowest-viewer channel can never earn - and could be called done on
it. (Real inventory on 2026-10-01: five Rust cards, all restricted to two
channels each; the general campaign, "Rust Isles General Drops", had none yet.)

**What the real data shows** (one-time capture on 2026-10-01 from a copy of the
user's profile, per the user's explicit exception to the README rule; read-only,
our extension removed from the copy, only POST data/responses and card HTML
saved, copy deleted afterwards):
- The inventory card's title is a link to `/drops/campaigns?dropID=<campaign id>`;
  a restricted campaign's card also says "including /a and /b" with real
  `https://www.twitch.tv/<login>` links (possibly only some channels of many).
  Neither the campaign nor the reward name contains a channel name.
- The Inventory GQL's `dropCampaignsInProgress[]` carries `id`, `name`,
  `status`, `game{id,name}`, `self.isAccountConnected`, `timeBasedDrops[]`
  (reward names, `requiredMinutesWatched`, `self.currentMinutesWatched`) and the
  complete `allow.channels[{id,name,url}]` (`null` for a campaign that is not
  restricted). `DropCampaignDetails` returns the same list (plus
  `allow.isEnabled`), matched to the inventory by campaign `id`; the dashboard
  (161 campaigns) has no `allow`. A campaign appears in the inventory only once
  minutes accrue. A channel can be in several campaigns (an expired one and an
  active one in the capture).

**Fix (D1: type just `@streamer`, matching by channel):**
- A pinned entry keeps its `channel:<name>` key for good; `handleChannelPlayingGame`
  only records `gameSlug`/`pinnedGameName` on it (a switch to another game drops
  its progress and restarts its verify clock). Popup Save carries these over.
- inject.js sends the Inventory GQL's campaigns as an `inventoryCampaigns`
  snapshot (`CAMPAIGN_EXTRACTORS`); background.js stores it
  (`inventoryCampaigns`) and re-judges the latest card scan when it arrives late.
- content.js reports every inventory card of a tracked game/pinned channel with
  its campaign id/name (title link) and the channels it names; nothing is merged
  by game any more (`dedupeByCampaign`, only a re-render duplicate of the same id).
- shared.js `entryOwnsCard`: a game entry owns the cards of its game that are
  NOT restricted; a pinned entry owns the cards of ACTIVE campaigns whose channel
  list contains its channel (the GQL's complete list beats the card's possibly
  partial one; the card's own links are used until the GQL arrives; a campaign
  of another game than the channel plays is skipped). `aggregateEntryProgress`:
  an entry is done only when EVERY card it owns is complete and the GQL lists no
  campaign for it that has no card; expired only when all are; claimed/total/time
  left add up. `mergeInventoryProgress` now writes per ENTRY.
- No card yet = no progress: unknown, never done, and the tab stays open (a card
  only appears once minutes accrue). A vanished card counts as claimed only after
  the usual corroboration AND once the Inventory GQL no longer lists the entry's
  campaigns.
- A game entry's directory pick never lands on a channel another entry watches or
  pins (`isWatchTab` blocked list).
- Popup: a pinned row shows the matched campaign name(s) and progress/time
  left/done state like a game row; without a card it says "progress unknown -
  waiting for the first minutes to accrue" (`detail_pinned_unknown`,
  `row_campaign`, 9 languages).

**Not verified:** the card of a campaign that is NOT restricted was never captured
(the account had none in progress) - it is assumed to show no channel links, and
the Inventory GQL (`allow.channels` null) is the primary classifier anyway, the
card's links only the fallback. No live run of 0.6.17 (README rule: no live tests
with a real session); the matching is exercised with fixtures that follow the
captured structure, scrubbed of any user id/name.

**Tests:** new `test/campaign-matching.test.js` (13 cases, real content.js on a
jsdom page + real background.js + real popup.js): Rust with a restricted card at
100% first and the general card at 6% = 6% and not done, while `@itsryanhiga`
gets its own card and is done; each entry shows its own numbers; finishing one
closes only its own tab (both directions); no card = unknown, never done, nothing
borrowed; a channel in two active campaigns is done only when both are (and not
when one card is missing); expired campaigns ignored; classification from the
card's links until the GQL arrives, then re-judged; a vanished card is not
"claimed" while the GQL lists the campaign; directory pick avoids the pinned
channel; ownership rules; popup rows (campaign name, progress, done, unknown);
Save keeps the learned game; the Inventory GQL extractor. `pinned-channel.test.js`
rewritten for keys that stay (no rekey, coexistence with a game entry) plus
"an entry without a card is still watched" through the real scheduler;
`inventory-parse.test.js` now expects one record per card. Every new or rewritten case of the first two files fails
against 0.6.16 (run one by one). All 16 test files pass; `web-ext lint` clean
(0/0/0); i18n key parity holds (82/language).

`BUILD_MARKER` -> `2026-10-02-r1`, `manifest.json` -> 0.6.17.

Signed to the UNLISTED channel on 2026-10-02 (`npm run submit`, no
`--listed`) for a few days of testing in the user's real Firefox (replacing
0.6.16 as the build under test):
`web-ext-artifacts/33d37586a96d443fa884-0.6.17.xpi`, built from `96d1df0`
(`BUILD_MARKER` `2026-10-02-r1`); the version is in the local, git-ignored
`.amo-submitted-versions.json`. Not submitted to the listed channel. AMO does
not allow reusing a version number, so if the test goes well the same code
ships to listed as 0.6.18 (manifest + `BUILD_MARKER` bump only).


## 0.6.18 - a pinned channel on the wrong game is not "watching" and holds no slot

**Problem (found in real use of 0.6.17):** the row "@mrwobblestwitch (I'm Only
Sleeping)" was matched to the campaign "Rust Isles Facemask", but the channel was
streaming I'm Only Sleeping, not Rust. Drops do not credit in that state, yet the
popup said "watching" and the entry held a tab slot (quota 3 = one slot burnt on
nothing, and the queued entries behind it waited).

**Cause, two layers:** (1) 0.6.17 only let a pinned entry own a campaign's card
while the channel's current game matched the card's game, and deleted the entry's
progress on a game switch - so when the channel changed game, whatever was
matched before stayed in the row as a stale reading (neither refreshed nor
cleared); (2) nothing compared the channel's current game with the matched
campaign's game at all.

**Fix:**
- Which campaigns a pinned entry tracks depends only on the CHANNEL (allow
  lists); the game it streams at the moment no longer plays a part in the
  matching (`entryOwnsCard`, `entryExpectedCampaignIds`), and a game switch keeps
  its progress (`handleChannelPlayingGame` only records `gameSlug` /
  `pinnedGameName`; it re-runs the scheduler when the game changed).
- The progress record carries the games of the campaigns still to be earned
  (`campaignGameSlugs` / `campaignGameNames`). `entryPlaysWrongGame()` (shared.js):
  a pinned entry matched to a campaign whose game is not the one the channel is
  streaming (a renamed game whose slug differs but whose name is the same is not
  mistaken for another game). False while the entry has no matched campaign yet
  (it then watches whatever the channel plays, as before), is done/expired, or
  either game is unknown.
- `autoWatchTick`: such an entry keeps its tab - that is how it notices the
  channel coming back, like an offline pinned channel waiting to go live (the
  content script keeps reporting the game) - but does not count against
  `tabQuota`, so the next queued entry gets the slot; a parked entry that has no
  tab (after a restart) gets one without taking a slot. Back on the campaign's
  game it counts again; nothing is closed to make room, so the number of tabs can
  exceed the quota until one finishes. The scheduler re-runs when the channel's
  game changes and when a scan flips the state.
- Popup: `badge_other_game` ("playing another game - not earning drops", 9
  languages) instead of "watching" for such a row; the game in brackets and the
  matched campaign name stay on the row. An unmatched pinned row says "watching"
  as before.

**Not verified live** (README rule): checked with the real background.js tab
registry (quota 1: pinned on its game holds the slot; on another game the next
queued entry gets it and a third gets none; switching back opens/closes nothing)
and the real popup.js in jsdom.

**Tests:** `pinned-channel.test.js`: slot freed on the wrong game and restored on
the way back; an unmatched pinned channel keeps watching whatever it plays; a game
switch now keeps the campaign progress (replaces the test that required it to be
dropped). `campaign-matching.test.js`: `entryPlaysWrongGame` rules (incl. renamed
game, unknown games, finished, not pinned), a pinned channel stays matched while
it streams something else, the popup badge on the wrong game / back on the right
game / unmatched (9 languages), ownership independent of the game played. Each
new case fails against 0.6.17 (run one by one: e.g. the popup showed "watching",
and the slot went to nobody). All 16 test files pass; `web-ext lint` clean
(0/0/0); i18n key parity holds (83/language).

`BUILD_MARKER` -> `2026-10-02-r2`, `manifest.json` -> 0.6.18.


## 0.6.19 - the watch window is recognised by a tag, not by a guess; "done" means 5/5

**Problem 1 - the watch tabs duplicated into the user's own window (reported in
real use of 0.6.18):** switching the extension on left Firefox window 1 (the
user's, with no Twitch tab before) with exactly the same tabs as the watch
window, window 2. The user normally closes Firefox with the X (no restore);
windows only come back after an unclean shutdown (Windows restarting after an
update, a power cut, shutting Windows down with Firefox open).

**Investigation (honest):** there is no auto-report newer than #5 (2026-09-29,
v0.6.15), so no log shows which path dropped a tab into window 1. From the code:
the only way a tab lands in "the current window" is `tabs.create(...)` without a
`windowId` - the three `...(watchWindowId ? { windowId } : {})` spreads (inventory
tab, watch tabs, the slug-resolve search tab) when `getOrCreateWatchWindow()`
returned `{ id: null }` (its `windows.create()` failed, or its adoption threw: "could
not create a dedicated window, falling back to the current window"). A fake
windows/tabs registry reproduces exactly that: with `windows.create` failing, 0.6.18
puts the tabs in the user's window. The race the user suspected (the enabled
handler + `openInventoryIfMissing` + `autoWatchTick` at once) did NOT reproduce a
duplicate window or a stray tab on 0.6.18 in that registry (the shared in-flight
promise holds); that hypothesis stays unconfirmed. Separately, 0.6.15-0.6.18
recognised "their" window after a restore by how its tabs looked (all pinned
twitch.tv, one the inventory): a user window of that shape could be adopted and
have its tabs closed, and a look-alike could win over the real one.

**Fix - a state machine with a tag:**
1. On switch-on (and when Firefox starts with the extension already on) every
   window that exists and carries no tag is recorded as a user window
   (`recordUserWindows`); a window created later by anyone but the extension is
   recorded too (`windows.onCreated`). User windows are never adopted, never used
   for a tab, never closed.
2. Window 2 is tagged `dropClaimerWatch` with `sessions.setWindowValue` the moment
   it is created (new `sessions` permission). After a restore (or an extension
   reload) it is found with `sessions.getWindowValue`: tagged = adopt it and keep
   using it (its stale tabs are closed - but only tabs that look like ones the
   extension opened; a tab of the user's inside it is never closed), untagged =
   the user's, every time. A restored window that arrives late is caught by
   `windows.onCreated` (re-checked after 2/10/30 s, because its session values may
   not be readable at once): adopted if there is no window 2, a leftover (closed
   only if nothing but our own tabs is in it) if there is one.
3. `getOrCreateWatchWindow()` is the single path (concurrent callers share one
   in-flight resolution) and `createWatchTab()` the single way to open a tab: it
   waits for window 2, re-verifies it with `windows.get`, and passes
   `windowId` explicitly. No window 2 = the job is skipped until the next tick; all
   three fallbacks to the current window are gone.
4. Back to step 1 on a new browser session (`resetStateForNewBrowserSession`) or
   when window 2 closes (`windows.onRemoved`: forgotten, a new one follows at the
   next tick - a user who closes it is not fought with on the spot).
A found hazard on the way: `sweepStaleWatchLeftovers` closed the pinned
`/drops/campaigns` tab in the window of a REMEMBERED id - which after a restart can
be the user's window; it now believes a remembered id only while the window is
tagged. The guessing (`findWatchWindowCandidates`, the 0.6.15 adoption, the 0.6.16
settle delay) is gone; what stayed is the safety rule that a window with a tab that
is not ours is never closed.

**Differences from the spec worth knowing:** (a) a restore grace of 8 s
(`WINDOW_RESTORE_GRACE_MS`) was added: at a new browser session with windows
already open no window 2 is created before it has passed, otherwise a late restored
tagged window could only ever be a leftover next to a new window instead of being
adopted; (b) windows of 0.6.18 and older have no tag, so one of them that Firefox
restores after the upgrade is "the user's" and is left alone (it needs closing by
hand once); (c) the extension asks every normal window whether the tag is there
(that is how it finds its own and records the user's) - it only ever writes the
tag on a window it created; (d) a closed window 2 is replaced at the next tick, not
at once.

**Problem 2 - "done" with the count 4/5:** once the last tier is claimed the card
leaves "In Progress"; the missing-card reconciliation set `allComplete` from "the
card vanished for 2 scans + the Inventory GQL no longer lists it as ACTIVE" alone,
never looked at the Claimed section and never raised `claimed` to `total`.

**Fix 2:** the card record keeps every tier's reward name and claimed flag
(`tiers`), the entry's progress keeps all names (`tierNames`), and
`inventoryProgress` now carries the Claimed section. When a card vanishes
(`claimedConfirmsEntry`, shared.js): every reward name must be listed in Claimed,
one entry per tier (a name on two tiers needs two entries - 0.6.8's one-for-one
rule); all listed = CONFIRMED: `claimed = total`, `allComplete`, tab closed. Some
missing, or a tier whose name could not be read, or no Claimed list = "probably
done - not confirmed" (`probablyDone`, badge `badge_probably_done` in 9 languages):
nothing closed, nothing counted as finished, one log line; the Claimed section
showing the rewards later confirms it; with no card back and the GQL still not
listing the campaign it is accepted after `PROBABLY_DONE_TIMEOUT_MS` (30 min),
`claimed = total` too, `inferredDone`, logged as INFERRED. A returning card
withdraws "probably done". The popup shows total/total for a finished entry.

**Why the `sessions` permission, and what else was considered:** Firefox will show
"Access recently closed tabs" when the extension updates - Firefox's standard
wording for the whole permission category; only `sessions.setWindowValue` /
`getWindowValue` on one key (`dropClaimerWatch`) are used (a test pins this: no
`getRecentlyClosed`, no `restore`, no history API). Window and tab ids are numbered
from 1 again at every start, so nothing the extension can store tells a restored
window from the user's. Alternatives: (1) keep guessing from tab appearance, as
0.6.15 to 0.6.18 did - rejected: it was wrong in exactly the situation reported (a
user window adopted/closed, duplicates left, tabs next to the user's); (2) remember
the window's tabs' URLs/titles and match them after a restart - the same guess with
more state; (3) a title preface on `windows.create` - not kept by Firefox's restore
and not readable back; (4) never keep a watch window and use the user's - against
the tab etiquette the extension is built on (an active:true flash must never happen
in the user's window). The tag lives in Firefox's own session store with the window
and is the only marker that survives a restart; the cost is the permission prompt,
explained in README ("The `sessions` permission"), in the popup (`sessions_hint`,
9 languages, linking to that section) and in `docs/release-notes-0.6.19.md`.

**Not verified live** (README rule: no live tests with a real session): the fake
registry models Firefox's window/tab/session-value APIs; whether a restored window's
session value is readable at `windows.onCreated` is exactly the uncertainty the
re-checks and the grace are for. The wording of the permission prompt is the
user's report, not captured here.

**Tests:** `session-windows.test.js` rewritten (11 cases, a fake windows/tabs/sessions
registry that audits every `tabs.create`): concurrent switch-on = one tagged
window 2 and every tab in it; a tab job waits for window 2 and, when none can be
made, opens nothing (0.6.18 put it in the user's window); restore after an unclean
shutdown adopts the tagged window and leaves the user's windows - a look-alike
included - alone; a window restored late is adopted, not duplicated (and with no
restore window 2 follows the grace); an untagged window with only pinned twitch
tabs + inventory is never adopted or closed, even through a remembered id; window
2 closed mid-run starts over without touching the user's window; user windows
recorded at switch-on; a leftover tagged window closed only if it holds nothing but
our tabs; the tag survives an extension reload and a stale id is not trusted; no
sessions API; the sessions API is used only for the tag and only written on the
window we created. New `claim-confirmation.test.js` (7 cases): the parser keeps tier
names/claimed flags; vanishes with reward 5 in Claimed = confirmed 5/5, tab closed;
without it = probably done, tab kept, confirmed later; the 30-minute timeout =
inferred, 5/5, logged; a returning card withdraws it; duplicate names need one
Claimed entry each; unreadable names / no Claimed list never confirm; popup
total/total + the new badge. Shared `window-stubs.js` gives the other test sandboxes
a windows/sessions fake (they now need one: nothing opens without a verified
window). Against 0.6.18 (run one by one) every new case fails except "no sessions
API", which only guards a regression, and the concurrent-switch-on case fails only
at "it is tagged". All 17 test files pass; `web-ext lint` clean (0/0/0); i18n key
parity holds (86/language).

**Problem 3 - one reward key for every inventory reward (found in a real
0.6.17 bug report: `claim went through: "Reward Image Icon"`):** the key of a
reward was the alt text of its nearest image, which on the inventory is the same
generic "Reward Image Icon" on every tier, so every reward there shared one key:
one rejected claim would have put all of them into one backoff (and one in-flight
lock). **Fix:** the key is now the campaign id (the `dropID` of the card's title
link) + the tier's reward name (the first line of the tier that is not a progress
or date line); no readable name = campaign id + the button's order in the card;
the same name on two tiers = name + order; a button outside any card (a toast, a
callout) = its label + its position. Never one key for all.

**Problem 4 - the channel-points "Claim Bonus" was clicked as a drop (46 times in
one report, `claim went through: "claim:Claim Bonus"`):** each click recorded a
last claim, reloaded the inventory and fed the claim backoff/streak machinery.
**Fix (this extension is for drops only):** a channel-points button is never
clicked - found by where it sits (the community-points area of the chat: class /
test-selector fragments, so any UI language) with its English label as a second
net; and the claim scan itself is narrowed: the old "every button on every page
whose text says claim" fallback is gone. On the inventory a claim-labelled button
counts only inside a campaign card and only if its tier shows progress (a lone
card on an otherwise empty page makes the whole page "the card"; the progress
check keeps a header or loose "Claim" button out); elsewhere only Twitch's own
drop-notification / callout selectors are used.

**Problem 5 - the log was 1000 lines of the same message:** the `[verify] ...
waiting` ticks and the pinned live/flash line pushed everything else - the window
lines that say where a tab was opened - out of the 1000-line ring. **Fix:**
`logOnChange` writes a per-tick line when its state changes (healthy / no reading /
no newer reading / no signal; pinned: flashed / flash skipped) and one short
`[summary]` per 15 minutes while it stays; the stalled verdict is still logged
every time. The window / session lifecycle lines (created, adopted, tagged,
leftover closed, could not create, session restore wait, a window that came back
late or was closed, the user's windows recorded, a new browser session, master
switch ON/OFF) also go to a lifecycle buffer of 200 lines that ordinary lines never
push out; every export and bug report starts with it, under its own header.

**Not verified live:** the DOM selectors for the community-points area and the
progress bar in a claimable tier follow the captured card structure and Twitch's
usual markup, not a live run (README rule: no live tests with a real session);
if the Claim Bonus chest were ever not recognised by place, its label is the
second net. **Tests:** new `claim-keys-and-scope.test.js` (jsdom + real
background; two rewards in one inventory get their own keys and one rejected does
not block the other; fallback keys; a channel page with Claim Bonus - English and
Thai - clicks nothing and feeds no lastClaim/reload/backoff/streak; only claim
buttons inside campaign cards on the inventory; no loose scan on channel pages),
new `log-throttle.test.js` (state-change-only logging, a summary every 15 minutes
on a fake clock, window lines go to the lifecycle buffer) and
`bug-report-chunking.test.js` (window lines survive 1500 ordinary lines and are in
every report/export). The claim tests' fake DOM now has real card/tier structure
so the real key code runs. Against 0.6.19 as first committed (07d7124) the new
cases fail.

`BUILD_MARKER` -> `2026-10-02-r4`, `manifest.json` -> 0.6.19 (new permission:
`sessions`).

Signed to the UNLISTED channel on 2026-10-02 (`npm run submit`, no
`--listed`) for testing in the user's real Firefox:
`web-ext-artifacts/33d37586a96d443fa884-0.6.19.xpi`, built from `5ffc6cd`
(`BUILD_MARKER` `2026-10-02-r4`); the version is in the local, git-ignored
`.amo-submitted-versions.json`. Not submitted to the listed channel. AMO does
not allow reusing a version number, so if the test goes well the same code
ships to listed as 0.6.20 (manifest + `BUILD_MARKER` bump only).

## 0.6.20 - "game account not connected" after an accepted claim is a success, not a refusal

**Problem (reported from real 0.6.19 use):** the popup warned that the claim of
"Ammo Selection Pack Lv.4" was blocked because the game account is not linked, and
claiming that reward stopped for the session - yet the inventory's Claimed list showed
"Ammo Selection Pack Lv.4 - 3 minutes ago" and "Armament Voucher - 35 minutes ago" (both
after installing 0.6.19), with Twitch's own "connect" button under them. Twitch had
ACCEPTED the claim and then said "Connect your Twitch and game accounts to receive this
reward in game": claimed on Twitch, undeliverable in-game until the account is linked.
0.6.16 (account-link handling) read that answer, which was only ever guessed at, as a
refusal: the reward was stopped, the "blocked" warning shown, and "Last claimed" and the
backoff reset were skipped.

**Fix:** the answer alone decides nothing any more. content.js only notes that Twitch
sent it (`notLinkedSeen`), and judges at the verdict (12 s after the click) from what the
page shows - never from the error text:
- ACCEPTED when the reward's name appears in the Claimed list more often than before the
  click (`extractClaimedCounts`; the count is read BEFORE the click, an earlier entry
  with the same name proves nothing), or its claim button is gone, or the response's own
  status says "claimed" (`status` is forwarded by inject.js and read only when it contains
  CLAIMED, never NOT_CLAIMED/UNCLAIMED): a success - last claim recorded, `claimResult ok`
  (backoff reset, claiming not stopped) - plus a reminder (`claimLinkReminder` ->
  storage.local `claimLinkReminders`, popup `claim_link_reminder` in 9 languages: "<game> -
  claimed <reward>, but your game account is not linked yet, so it won't arrive in-game -
  link it on the campaigns page", with the campaigns link). The reminder goes away when
  ViewerDropsDashboard says the game's account is connected.
- REFUSED when the reward is not in Claimed and the button is still there: unchanged - the
  reward stops for the session and the "blocked" warning shows (`claimNotLinked`); not
  counted toward the failure streak nor the integrity warning.
The game name is read from the card at click time (a claimed card may be gone by the
verdict). A consequence: a refusal now stops the reward at the verdict (12 s), not at the
answer; the reward is not re-clicked in between (its verdict is pending).

**The real response shape is still not captured.** The claim answer is recognised as
before - a loose match of the error message/code, or `claimDropRewards.isUserAccountConnected
=== false` - and its `status` string is now forwarded and logged so the next bug report
shows it; the decision uses the page, not the shape. To capture it yourself: DevTools >
Network on /drops/inventory, tick "Persist Logs", claim a reward of a game whose account
is not linked, filter `gql`, find the request whose Payload has `DropsPage_ClaimDropRewards`,
and copy only its Request payload and Response (no headers, no cookies).

**Not verified live** (README rule: no live tests with a real session): that the Claimed
list shows the reward within 12 s of the click is not guaranteed - the "button gone" arm
covers a slow list, and a reward whose button stays and whose Claimed entry arrives late
would be treated as refused (the reward stops for the session; the Claimed list and the
inventory reload then show it, but the popup warning would be wrong until the account is
linked or the browser restarts). The status wording (`...CLAIMED`) is a guess.

**Tests:** new `claim-link-accepted.test.js` (jsdom with a real Claimed section + the real
background): claim + "not linked" answer + reward appears in Claimed = success, last
claim recorded, no backoff, a reminder with game and reward, claiming not stopped;
the button gone alone and a "claimed" status alone are accepted; the reminder clears
when the account is connected; not in Claimed with the button still there = stopped +
warning as before, no last claim, no reminder; an older Claimed entry of the same name is
no evidence; popup wiring and 9-language texts. `integrity-signals.test.js` adapted: the
stop now happens at the verdict. Against 0.6.19 + the A/B/C commit the new cases fail.

**Also in 0.6.20, from the next real report (issue #9, v0.6.19):**

*Pinned channels were reloaded every 3 minutes while offline* - four offline pinned
channels = 22 reloads each in 64 minutes (~80 an hour), too much automated activity,
and 88 identical log lines. Now the interval grows per channel: 3, 6, 10, then 15
minutes (capped); it resets to 3 when the channel is seen live. Unchanged: the
sidebar-live hint (`sidebarLive`) reloads at once (still within the 2-minute minimum
gap between reloads of one tab), and the heartbeat safety net. The reload line goes
through `logOnChange` with the live/flash lines of that channel (one line when it
changes, a `[summary]` every 15 minutes). 8 hours offline = ~33 reloads instead of 160.

*An integrity blip was taken for a flagged session* - twice in the report one operation
(`DropsInventoryRewardGroupStatus`, `ViewerDropsDashboard`) answered "failed integrity
check" and worked again within a second (the session was fine); each time the flag
was set and claiming stopped for that moment. Now the first failure only opens an
episode (one log line); the flag is set - claiming stopped, popup warns - only when
failures continue for over 60 s, or a second, different operation fails in the same
episode. Any Drops operation that works again ends the episode with one line
`transient integrity failure - ignored (...)`; an episode with no failure for 10 minutes
is over (a later blip starts fresh); the same operation repeating inside 60 s (a page load
fires it several times) is still one blip. The flag keeps the first operation's name.
Risk: a really flagged session that refuses only ONE operation, and does so rarely, is
flagged at the first failure after 60 s from the first - a little later than before
(claims in the meantime are subject to the normal backoff). The cause of the blips was
not looked for (looks transient on Twitch's side).

*Issue #9 check - were the four pinned channels really offline?* From the log: every
status report of all four pages (14:20-15:24 UTC, 22 reloads each, the first at 14:20)
said offline (`live === false`); there is no "went live" / "is live in the sidebar" line
for any of them. They also never reached "resolved to game", which is why the
`[verify]` line stayed at "no fresh inventory reading" for the whole hour: a pinned
channel's progress is keyed by the game it plays, and an offline channel has none. So
nothing shows a channel that was live yet produced no reading. What the log cannot
show: whether a page that SAID offline really was (it only has the page's own check; a
live channel mis-read as offline and not in the sidebar would look the same).
Not treated as a bug; nothing changed for it.

**Tests (this part):** new `pinned-reload-schedule.test.js` (growing intervals 3/6/10/15
and the cap, the sidebar hint reloads at once, live resets the schedule, the reload line
logged once + summaries); `integrity-signals.test.js`: one recovering blip = no flag,
claiming goes on, one "ignored" line; the same operation repeating inside 60 s = no flag;
failures past 60 s = flag as before; a second operation = flag at once; an old blip does
not add to a new one. The existing flag tests now confirm with two operations. Against the
previous background.js the new cases fail.

**Two display bugs and a risk from the account-link round (also 0.6.20):**

*The popup showed the internal key.* The account-link warning read
"5fd08c9d-4a0e-...:Ammo Selection Pack Lv.4" (campaign id : reward). It now reads
"<game> - <reward>" (`claimEntryLabel`, shared.js): the game comes from the Inventory
GQL campaign (`inventoryCampaigns.byId[<campaign id>].gameName`), else from the card's
boxart via gameIdMap; the reward from the tier (sent by content.js) or, failing that,
parsed out of the key (`rewardNameOfKey`); the reward alone when the game is unknown;
never the campaign id. The stored warnings/reminders now carry `{ key, game, reward }`
(an entry stored by 0.6.19 without a reward is read from its key). The same names are
used in every background log line about a claim (went through / rejected / backing off /
not retrying / not linked / connected again), so a bug report no longer carries campaign
ids there. content.js's own console lines still show the key (they are not in a report).

*"Last claimed: Claim Now".* `lastClaimText` was the button's text. It is now the reward's
name (the tier's name, else parsed from the key); the button text only when no name can
be found at all.

*A slow Claimed list no longer condemns a good claim for the session.* A claim judged
refused at the 12 s verdict (button still there, reward not in Claimed - either the
account-link answer or an ordinary rejection) is remembered for 30 minutes. Every later
claim scan of the inventory page looks for its name in Claimed (more than before the
click); when it shows up the claim is counted as a success after all
(`claimRetroSuccess`): backoff, stop and the failure streak cleared, the "blocked"
warning withdrawn, last claim recorded, and - when the cause was the unlinked account -
the link reminder takes its place. Not covered: a reward with no readable name (nothing to
look for), and a reward claimed on another page/tab after the inventory tab closed.

**Tests (this part):** new `claim-display-and-retro.test.js` (popup text with game +
reward / reward alone / a 0.6.19-style entry / nothing readable, no campaign id anywhere;
the game resolved by campaign id from the Inventory and no campaign id in any claim log
line; Last claimed by name, button text only without a name, also on the not-linked path;
a refusal turned into a success + reminder by a Claimed entry at 20 s; the same for an
ordinary rejection with no reminder; no Claimed entry = the refusal stands). Five of the six
fail on the previous sources (the last is a guard). Existing expectations updated: stored
warnings now include the reward, Last claimed is the reward name.

`BUILD_MARKER` -> `2026-10-02-r6`, `manifest.json` -> 0.6.20.

**Display bug found in 0.6.20 (unlisted), fixed after the signing - NOT in the signed
.xpi:** offline pinned channels (@xChocoBars, @DisguisedToast, @Blooprint, none live) showed
the "watching" badge and "no expiry date known (using list order)" in the popup although
nothing is earned while they wait. The popup only knew "this entry has a tab", not what the
tab's page says. Now the background records what each pinned page reports (live / offline /
loading, `pinnedLive` in storage.local, written only when it changes, keyed with the tab it
came from - a report from a replaced tab is ignored) and the popup shows: live ->
"watching"; offline -> "offline - waiting to go live" with a detail line saying nothing is
earned yet (and without the expiry line; the campaign progress stays); loading / no report
yet -> "checking the channel..." - never "watching" until the page says it is live. Offline
takes precedence over 0.6.18's "playing another game" (what it played last is stale); a
finished/expired/needs-link state keeps its own badge. New strings `badge_pinned_offline`,
`badge_pinned_checking`, `detail_pinned_offline` in 9 languages (key parity holds).
Tests: new `pinned-offline-badge.test.js` (badge per page state, offline -> live, a stale
tab's report, offline vs wrong game, done stays done, 9 languages, the background recording
on change only); five of six fail on the previous popup/background (the sixth guards the
done badge). The slot question was decided afterwards (option D, below).

Signed to the UNLISTED channel on 2026-10-02 (`npm run submit`, no
`--listed`) for testing in the user's real Firefox:
`web-ext-artifacts/33d37586a96d443fa884-0.6.20.xpi`, built from `edc481c`
(`BUILD_MARKER` `2026-10-02-r6`); the version is in the local, git-ignored
`.amo-submitted-versions.json`. Not submitted to the listed channel. AMO does
not allow reusing a version number, so if the test goes well the same code
ships to listed as 0.6.21 (manifest + `BUILD_MARKER` bump only).

**Offline pinned tabs no longer hold a quota slot (option D, chosen by the user; with the
display bug above these are the 0.6.21 candidate - the signed 0.6.20 .xpi has neither):**
offline pinned channels (3 of 5 tabs in the report) waited on a quota slot while games that
could earn were queued. Now, like a pinned channel on the wrong game (0.6.18), an offline
pinned tab STAYS open - that is how it notices the channel going live, as fast as before and
with no extra checking - but is not counted toward the quota (`idlePinned` in storage.local;
the page's verdict comes from `pinnedLive`, trusted only for the tab it came from).
- **Cap:** at most `OFFLINE_PINNED_TAB_CAP` = 5 such tabs (offline, or live but waiting for a
  slot). Offline entries beyond it wait WITHOUT a tab - their tab is closed, and they are not
  reopened to check (only when a place in the cap frees up, as a non-quota tab); the five
  highest-ranked (current priority mode) keep theirs. The wrong-game tabs of 0.6.18 are not
  part of this cap (unchanged).
- **Goes live, quota full:** the current priority mode decides. It outranks the lowest-ranked
  entry being watched: that tab is closed and the pinned one takes the slot - one log line
  `slot swap (<mode>): pinned channel X went live and ranks above Y (#i vs #j of n) - closed
  the tab of Y, X takes its slot`. It ranks lowest: nothing is swapped; its tab stays open as
  a non-quota tab (counting toward the cap) and is promoted by a later tick as soon as a slot is
  free (log: "takes a free quota slot"); the popup says "live - waiting for a free tab slot".
- **Live -> offline:** it becomes a non-quota tab again at once (a state change re-runs the
  scheduler, no waiting for the next minute) and the freed slot opens the next queued entry.
- A page that is reloading (no verdict yet) changes nothing: whoever was idle stays idle.
- Resets with the watch tabs (teardown, all done, a new browser session).
Trade-offs accepted: the total number of tabs can exceed the quota (offline pages stream
nothing; memory was not measured); a game swapped out for a pinned channel comes back
when a slot frees up (e.g. the pinned channel goes offline again - then the two may
alternate with the stream's state, each swap logged).
**Tests:** new `pinned-slots.test.js` (8 cases, real background.js with an in-memory tabs
registry): offline pinned entries take no slot and games get them; the cap of 5 and no
reopening to check the rest; a live pinned entry that outranks the lowest swaps it - in
list order AND expiry-first; one that ranks lowest swaps nothing and takes the slot later;
live -> offline frees the slot and live again takes it back; a reloading page changes
nothing. All eight fail on the previous background.js. `pinned-offline-badge.test.js`
covers the new "live - waiting for a free tab slot" badge (`badge_pinned_waiting_slot`, 9
languages). `BUILD_MARKER` -> `2026-10-02-r8`; the manifest version is raised to 0.6.21
when it is signed (the listed release then 0.6.22).

**Flapping protection for slot swaps (also in 0.6.21):** a channel that goes live and
offline repeatedly could make entries swap in and out. Now:
- A pinned channel must have been live for `SWAP_MIN_LIVE_MS` = 2 minutes in an UNBROKEN
  run of live reports before it may swap another entry out (`liveSince` in `pinnedLive`:
  set by the first live report, kept through a reloading page, cleared by an offline report).
  Live for 30 s then offline = no swap; a later live run counts from its own start. Taking a
  FREE slot needs no such wait.
- An entry that was just swapped out, or a pinned entry that just took a slot (by swap or
  free slot), is left alone by swaps for `SWAP_COOLDOWN_MS` = 10 minutes (`slotChangeAt`,
  pruned each tick, reset with the watch tabs): it cannot be chosen as the entry to swap
  out, and cannot swap anything itself. So "a swaps b out, a goes offline, b comes back, a
  live again" does not swap back inside 10 minutes. A channel going offline still frees its
  slot at once (not subject to the cooldown).
- The log says why a live channel waits (one line per reason on change): live for only N s of
  the 120 s needed / changed slots less than 10 minutes ago / every entry being watched
  changed slots less than 10 minutes ago / ranks below every entry that may be swapped.
Tests (`pinned-slots.test.js`, now with a fake clock, 11 cases): live 30 s then offline = no swap
and the 2 minutes must be one run; swapped in, the other side live again within 10 minutes =
no swap back, allowed once the cooldown has passed; an entry that just took a slot is not
swapped out by a higher-ranked channel until 10 minutes have passed. The three new cases
fail on the previous background.js; the swap cases now advance the clock by 2 minutes.
Cost: a channel that really went live can wait up to ~2 minutes (plus the next scheduler
tick, at most a minute) for a slot it outranks.
`BUILD_MARKER` -> `2026-10-02-r9`, `manifest.json` -> 0.6.21 (the listed release will be 0.6.22).

Signed to the UNLISTED channel on 2026-10-02 (`npm run submit`, no
`--listed`) for testing in the user's real Firefox:
`web-ext-artifacts/33d37586a96d443fa884-0.6.21.xpi`, built from `fa171dc`
(`BUILD_MARKER` `2026-10-02-r9`); the version is in the local, git-ignored
`.amo-submitted-versions.json`. Not submitted to the listed channel. AMO does
not allow reusing a version number, so if the test goes well the same code
ships to listed as 0.6.22 (manifest + `BUILD_MARKER` bump only).

## 0.6.22 - pinned channels no longer stick in "checking the channel..."

**Report (0.6.21, issue #10):** DisguisedToast, Blooprint and GEEGA sat in "checking the
channel..." for hours, Blooprint live and not watched, with free slots (Where Winds Meet
done). The user opened Blooprint in their own window about 06:00 (UTC+7); that tab is not an
extension tab (the code has ONE place that sets `watchTabs` - tab creation - there is no
adoption of a tab the user opened, and a tab that is not in `watchTabs` gets
`isWatchTab: false` and never reports; so it does not appear in the log as one).

**Investigation (from the log and the code):**
1. content.js DOES send `pinnedChannelStatus` and background DOES receive it: the log shows
   live / offline verdicts for all of them from 17:16 UTC on, and the whole path (real
   content.js on a channel page -> background, key `channel:<name>`) reproduces correctly in a
   test - the message type, the `isWatchTab` check by tab id and the key all match; the tab ids
   in "opened watch tab for channel:... tab=N" are the ones the reports come from.
2. A real bug in the recording: `recordPinnedLiveState` read the whole `pinnedLive` object,
   changed one slug and wrote it back. Four tabs report on the same 60 s beat (two reloads in
   the log are 43 ms apart), so two handlers read the same old object and the later write
   dropped the other's record - and an in-memory "already written for this tab" guard then
   never wrote it again. An entry with no record is exactly the "limbo" the user described
   (`pinnedStateOf` null: not idle, not counted as live, popup "checking"). Reproduced: three
   concurrent reports lose records on 0.6.21.
3. What the log also shows, and the code cannot explain: the "still offline - reloading" lines of
   GEEGA (last 19:05), Blooprint (19:36) and DisguisedToast (20:37) stop, there is no
   "stopped reporting entirely" line, so the pages kept sending heartbeats - with no verdict
   (`live: null`: neither live nor offline markers) - until Blooprint reported live at 22:56.
   WHY a reloaded channel page shows neither marker for hours is not known (no page capture;
   the heartbeat can also come from a content-gated page). Nothing here claims it is solved:
   content.js now sends `diag` (content gate, readyState, visibility, text length, player
   present, path - no personal data) with every no-verdict report, and the safety net logs it.

**Fix:**
- Writes of `pinnedLive` go through one chain (`writePinnedRecord`), and the STORED record -
  not a memory of having written - decides whether a write is needed: a lost or stale
  (other tab id) record comes back with the next report. A page without a verdict never
  overwrites a "live unknown" record.
- **Safety net** (`sweepStuckPinnedTabs`, every scheduler tick): a pinned tab with no
  live/offline verdict for `PINNED_STUCK_RELOAD_MS` = 3 min (no record at all counts from
  when it was opened) is reloaded ONCE, with a clear log line that includes what the page
  looked like; still none `PINNED_STUCK_UNKNOWN_MS` = 3 min after that -> "live unknown":
  recorded as `unknown`, treated as being watched (the popup says "watching"; for slots it
  is treated like live, a waiting one takes a free slot), its tab is flashed so the player
  gets a chance to start (again every 10 minutes while still unknown) - the way pinned tabs
  behaved before 0.6.20. A real live/offline verdict from the page always replaces it. Never
  a second reload.
- A content-gated page (no verdict by design) gets the same one reload and then "unknown"
  - accepted: it is flashed at most every 10 minutes.

**Seen in the same log, NOT changed:** a live pinned channel (xChocoBars, 17:18-17:48) is
flashed to the foreground of the watch window every 2 minutes for as long as it is live
(`flashPinnedTabOnceLive` runs on every live report, only throttled by a 2-minute gap).
That looks unintended (it was meant for the first sighting) - to be decided.

**Also fixed (found by the test run today):** `inventory-parse.test.js`
"parsed expiry lands on the right calendar day" failed from 3 October 2026 on - a real latent
bug: the inventory card's "End Date: Fri, Jan 1" (no year) was read as THIS year, so a
campaign ending in January looked long over when read in autumn. The year is now the one (of
last / this / next) whose calendar puts that date on the named weekday, nearest to now;
without a usable weekday, as before. (Time zone of the machine vs. GMT+7 can shift a weekday
by one; then it falls back to this year, as before.)

**Tests:** new `pinned-verdict-recovery.test.js` (6 cases): three reports in the same instant
keep all records; a lost/stale record is rewritten; the whole path content.js -> background.js
with the real key (live recorded + flashed, offline idle, no verdict recorded as loading);
no verdict for 3 min -> one reload with the page description, 3 min later -> live unknown +
flash, again every 10 min, never a second reload; a real verdict replaces unknown; pages with
a verdict are left alone. On 0.6.21's background.js the concurrency, lost-record, safety-net
and takeover cases fail (the whole-path case passes there - that path was fine).
`pinned-offline-badge.test.js`: live-unknown shows as watching. `inventory-parse.test.js`: the
End Date year. `BUILD_MARKER` -> `2026-10-03-r1`, `manifest.json` -> 0.6.22 (the listed release
will be 0.6.23).

Signed to the UNLISTED channel on 2026-10-03 (`npm run submit`, no
`--listed`) for testing in the user's real Firefox:
`web-ext-artifacts/33d37586a96d443fa884-0.6.22.xpi`, built from `3c8d91e`
(`BUILD_MARKER` `2026-10-03-r1`); the version is in the local, git-ignored
`.amo-submitted-versions.json`. Not submitted to the listed channel; the listed
release will be 0.6.23 (manifest + `BUILD_MARKER` bump only).

## 0.6.23 - a pinned channel that goes live behind its offline page is caught (the "Live Now" card)

**Root cause (found by the user, real HTML captured from GEEGA's page at 06:16 UTC+7, now in
`test/fixtures`):** a pinned tab opened on a channel while it is OFFLINE does not switch to the
player when the channel goes live. Twitch keeps the channel home and overlays a "Live Now" card -
`.home-carousel-info--live` with `.channel-status-info--live`, an `h2` "<channel> is streaming
<game>" (channel and game in their own spans) and `a[data-a-target="home-live-overlay-button"]`
("Watch now with N viewers", href `/<channel>`) - and the channel avatar gets a red LIVE badge
(`.tw-channel-status-text-indicator`). The offline banner (`.home-offline-hero`,
`.home-offline-carousel`) is gone and no player (`animated-channel-viewers-count`) is there, so
looksLive() and looksOffline() were both false: no verdict for hours (0.6.22's "no verdict" log),
the stream never played. (A 0.6.22 test run on the real HTML shows exactly that: the live card
records `loading`.)

**Fix:**
1. content.js `ownLiveHome(channel)`: this channel's OWN Live Now card (the card's "Watch now"
   link must point at `/<channel>`) or the LIVE badge inside an `<a href="/<channel>">` - never
   anything inside the sidebar (`.side-nav`, `nav`) and never another channel's badge/card -
   is reported as live (`liveHome: { via: "card"|"badge", game }`). The game name is read from
   the live card ONLY (the h2's second span, else "is streaming <game>"); a badge gives none. The
   offline page's text ("Check out this Last Epoch stream from 5 hours ago", a VOD title with
   "[DROPS+GIFT]") is never read as the game being played or as a drops signal. The game goes
   through the existing `channelPlayingGame` message, so the 0.6.18 wrong-game check works
   ("pinned channel geega resolved to game grand-theft-auto-v").
2. `looksOffline()` also takes the explicit markers `.channel-status-info--offline` and
   `.home-offline-hero` (the older selectors stay), in case they drift.
3. Getting into the player (`handlePinnedLiveHome`): the tab is RELOADED. Why: a channel page that
   loads while the stream is live shows the player directly - that is how every pinned tab opened
   on a live channel has always worked, so it needs nothing about the card's behaviour. The
   alternative, clicking the card's "Watch now" link, is an SPA navigation to the very same URL
   whose effect was not verified (and a click in a background tab). So: reload first (one per 10
   minutes per tab, never a loop); if the FRESH page still shows the card, background.js answers
   the next report with `clickWatchNow` and content.js clicks "Watch now" - once - as the fallback.
4. **Flash once per live session** (the rule from the earlier report: a live channel was flashed
   to the foreground every 2 minutes for as long as it stayed live): flashed once per unbroken
   run of live reports (`liveSince`), when the PLAYER is there - not while only the card shows,
   not on every report. Offline ends a session; live again flashes once more. A reloading page
   (no verdict) does not end it.
5. The 0.6.22 safety net is reduced, not removed (the cause of the hours-long null was this card,
   but other causes may exist, and the page description it logs is the way to find them): reload
   once after 10 minutes without a verdict (was 3), "live unknown" + flash 10 minutes after that
   (was 3). The `diag` data stays.

**Not verified live** (README rule): that a reload of a tab whose channel is live always lands
in the player, and that clicking "Watch now" works as the fallback - both follow from how
Twitch's pages behaved before, not from a capture. The language of the page: the card is
found by its class names and the h2's spans, not by English text ("is streaming" is only a
fallback for the game name).

**Tests:** new `pinned-live-card.test.js` (7 cases, built from the real fixtures - the files
are `card-live-now.html`, `avatar-live-badge.html`, `card-offlive-now.html`,
`avatar-offlive-badge.html`): live card -> live + "Grand Theft Auto V"; own LIVE badge alone ->
live, no game; the offline page -> offline, no game read, nothing of its text reaches the
background; explicit offline markers alone; a LIVE badge in the sidebar, this channel's own
sidebar entry, another channel's badge and another channel's card -> not counted; card ->
one reload -> player -> ONE flash for the whole session (8 more minutes live: none), offline ->
live again flashes once more; the card still there after the reload -> "Watch now" clicked once,
no second reload. Against 0.6.22 the live-card, badge, explicit-marker, reload/flash and click
cases fail (the offline-page and sidebar cases are guards that pass there too).
`pinned-verdict-recovery.test.js` adapted to the 10-minute safety net. `BUILD_MARKER` ->
`2026-10-03-r2`, `manifest.json` -> 0.6.23 (the listed release will be 0.6.24).

Signed to the UNLISTED channel on 2026-10-03 (`npm run submit`, no
`--listed`) for testing in the user's real Firefox:
`web-ext-artifacts/33d37586a96d443fa884-0.6.23.xpi`, built from `aac184b`
(`BUILD_MARKER` `2026-10-03-r2`); the version is in the local, git-ignored
`.amo-submitted-versions.json`. Not submitted to the listed channel; the listed
release will be 0.6.24 (manifest + `BUILD_MARKER` bump only).

## 0.6.24 (part 1) - the extension's own inventory tab was never reloaded

**Report:** the @Blooprint and @GEEGA rows stayed at 0/1 until the user refreshed the inventory
page by hand, then showed "1/1 done" at once. So the done logic is right; the inventory data was
stale.

**Cause (the `tab.active` check):** both inventory reload paths - the 15-minute alarm and the
refresh after "a drop was claimed" (`handleDropClaimed`) - skipped any inventory tab whose
`tab.active` was true, meant to leave the user's own foreground inventory page alone. The
extension's own inventory tab lives in the watch window, where it can be that window's active
(selected) tab; skipped for being "active", it was never reloaded again.

**Fix:** one function, `reloadInventoryTabs`, used by both paths: only an active tab that is NOT
in the extension's own (tagged / created) window is skipped - the user's foreground page is still
left alone, everything else (inactive tabs, the watch window's active inventory tab) is reloaded;
the log line says when it was the watch window's active tab. New `inventory-reload.test.js` (3
cases; the first fails on the previous background.js). `BUILD_MARKER` -> `2026-10-03-r3`; the
manifest version is raised when it is signed.

(The two items that were still open here - the Inventory GQL's isClaimed and the unmatched pinned
channel on a game with no drops - are in 0.6.24 below.)

## 0.6.24 (part 2) - the Inventory GQL confirms "done"; a pinned channel on a game with no drops holds no slot

**Item 2 - `isClaimed` from the Inventory GQL as a second layer of evidence.**
The real capture (`inventory.response.json`, 2026-10-01) has the field: every
`dropCampaignsInProgress[].timeBasedDrops[].self` carries `isClaimed` (all `false` there - the
capture has no claimed example, so "true" is by the field's name, not seen). inject.js now sends,
per campaign, `tiers`, `tiersClaimed` and `allClaimed` (true only when there is at least one tier and
EVERY tier has a boolean `isClaimed` that is true). Then (background.js `mergeInventoryProgress`,
`gqlCampaignsAllClaimed` in shared.js):
- the missing-card reconciliation: ACTIVE + every tier claimed = done (claimed = total, tab closed,
  logged "card gone from In Progress and the Inventory GQL says every tier ... is claimed") - the
  "GQL still lists it as ACTIVE" guard now applies only while the GQL shows an unclaimed tier or says
  nothing about claims; no waiting for the corroboration scans (the GQL is positive evidence itself);
- the matched-card path: a card that still shows progress (a stale page) while the GQL says everything is
  claimed is confirmed done too (`gqlConfirmed`);
- every entry whose campaigns are all claimed is done together (two pinned entries on one campaign:
  both done, both tabs closed, the slots free for others - a pinned entry is handled exactly like a game
  entry);
- it only ever CONFIRMS: what the GQL confirmed stays done while the same campaigns match, even if a
  stale card says 0% again or the GQL later drops the campaign. The DOM remains the main source; an entry
  never seen on a card (total 0) is never invented as done.

**Item 3 - an unmatched pinned channel playing a game with no open campaign.**
"@DisguisedToast (MECCHA CHAMELEON)" showed "watching" and held a slot for a channel that matched no
campaign on a game without drops. `entryPlaysNoDropsGame` (shared.js) is true only when ALL hold: the
entry is pinned and has no matched campaign (no card/campaign ids in its progress); its game is known
(`entryGameSlug`); the Inventory GQL has been read and no ACTIVE campaign in it lists the channel in
`allow.channels` or is for that game; the `/drops/campaigns` snapshot is fresh (the existing 6 h rule),
non-empty and has no ACTIVE entry for the game (by slug or normalised display name). Anything else
FAILS OPEN (stale or empty snapshot, no Inventory GQL yet, game not resolved: still watched). Result: like
the 0.6.18 wrong-game case the entry is parked - no quota slot, its tab stays open, it counts toward the
cap of 5 non-quota tabs (further ones wait without a tab) - the popup says "playing a game with no drops -
not earning drops" (`badge_no_drops_game`, 9 languages; an offline channel still says offline), and
once it plays a game with a campaign the next scheduler run makes it watched again (the scheduler also
re-runs after every Inventory GQL now). `pinnedNoDrops` in storage.local carries the verdict to the popup.
Known limit: the game match uses the slug and the normalised display name; a game whose slug and name both
differ between the channel page and Twitch's campaign list would be read as "no campaign" if the snapshot
and the GQL both lack it by those names - the fail-open rules above are what protect against missing data.

**Tests:** `gql-claimed.test.js` (4 cases: ACTIVE + every tier claimed + card gone = done; two pinned
entries on one campaign both done with tabs closed; an unclaimed tier or no isClaimed data = not done; a
stale 0% card confirmed done and never undone) - three fail on the previous sources;
`pinned-no-drops-game.test.js` (6 cases: no slot + marked + logged; switching to a game with a campaign =
watching; fail open for stale / empty / missing snapshot, no GQL, unresolved game; matched entries, a game
with a campaign in the GQL or the snapshot, plain game entries unaffected; the cap of 5; the popup in 9
languages) - four fail on the previous sources (the fail-open and unaffected cases are guards).
`campaign-matching.test.js`: the extractor's expected record gained `tiers/tiersClaimed/allClaimed`.
`BUILD_MARKER` -> `2026-10-03-r4`, `manifest.json` -> 0.6.24 (the listed release will be 0.6.25).

Signed to the UNLISTED channel on 2026-10-03 (`npm run submit`, no
`--listed`) for testing in the user's real Firefox:
`web-ext-artifacts/33d37586a96d443fa884-0.6.24.xpi`, built from `4f73af3`
(`BUILD_MARKER` `2026-10-03-r4`); the version is in the local, git-ignored
`.amo-submitted-versions.json`. Not submitted to the listed channel; the listed
release will be 0.6.25 (manifest + `BUILD_MARKER` bump only).

## 0.6.25 - the full code review of 0.6.24 (A: severe, B: medium, C: low, D: server/scripts)

Every item was proven first (read the code, then a test that FAILS on the 0.6.24 sources) before it was
fixed; an item that is not a real bug is marked "not real". One commit per group (A, B, C, D). No live
tests (README rule). Tests: `review-a.test.js`, `review-b-background.test.js`, `review-b-content.test.js`,
`review-b-popup.test.js`, `review-c.test.js`, `submit-amo.test.js`, `report-service.test.js` (runs
`report-service/test_main.py`), shared fixtures in `world-helpers.js`; two existing tests were adjusted
because they enshrined the old behaviour (C10, the claim-key format of B3).

### A - severe (all real)
- **A1 fresh install never ran the scheduler.** Startup and the popup read a missing `enabled` as ON, but
  autoWatchTick, the alarm listener, checkAutoOff, getPinnedGameForTab, isWatchTab and the openInventory
  grace job used `!cfg.enabled`; the popup's Save never writes it. Now `enabled:true` is written at startup /
  `runtime.onInstalled` when missing and every check is `enabled === false` = off.
- **A2 the claim tier was the wrapper of all tiers** when the other tiers had no button (claimed/unfinished):
  the first tier's name became the reward name (wrong key, baseline, Last claimed; retro-success never matched).
  `tierOf` is now the biggest ancestor of the button below the card holding exactly ONE progress bar (the
  old "one claim button" rule only when there is no progress-bar markup).
- **A3 any button in a drops toast was clickable** (`div[data-test-selector="drops-notification"] button` had
  no text check): the close "X" was clicked, vanished, and read as a successful claim. Only the two selectors
  that are claim buttons by definition (`...claim-button`, `drops-claim-button`) skip the claim-text check.
  Trade-off: a toast in a UI language whose word is not in the list is no longer clicked via that selector.
- **A4 popup Save started game entries from scratch**, losing the resolved slug/displayName/gameId/campaign (and
  with the slug gone background pruned its `gameWaitUntil` / `invalidSlugs`). An entry whose input - or display
  name, which is what the textarea shows - is unchanged keeps everything.
- **A5 a temporarily blocked slug counted as done**: `isGameDone` returned true while `invalidSlugs[slug]` was in
  the future and `anyWaiting` ignored it -> finishAllDone + auto-off could switch the extension off for good.
  `isGameBlocked` is a separate condition: not eligible, counted as waiting.

### B - medium (all real)
- **B1** teardown now runs through the task queue (a running tick finishes, then its tabs are closed); `createWatchTab`
  / `openInventoryIfMissing` open nothing while `enabled === false`.
- **B2** SPA navigation: `start()` records the page; a change of page (lower-cased path; the search term on /search)
  restarts it (`stop()` + `start()`) so the inventory timers stop on other pages and a channel reached by navigation
  gets its monitor; a claim verdict whose page changed is dropped (released, no success, no failure).
- **B3** a button outside a card gets a key per button element (`claim:<label>#e<n>`, WeakMap) - label + position was
  shared by all toasts and shifted when one disappeared (verdicts flipped). Not persistent across page loads.
- **B4** `extractTierDurationMin`: hours + minutes added, decimals read, Thai units, scoped to the tier's own element
  (`tierRootOfBar`), no `.tw-tower` wrapper.
- **B5** other UI languages: the progress line is skipped by structure (next to the bar) and by a leading `%`, not only
  by English words; viewer counts (`1,2K` = 1200, a line that is only the count wins over a title's number, Thai
  `ผู้ชม`, unreadable = left out, nothing readable = no pick instead of the MOST viewed card); `applyLowQuality` returns
  false while the settings button is missing (retry, give up after 5) and looks inside the player's own settings menu
  (`data-a-target="player-settings-menu"` / `...-item-quality`, text only as a fallback) - those two selectors are from
  memory of Twitch's markup, NOT verified here; `\bends?\b` and day-first dates ("26 Aug").
- **B6** unsaved textarea edits are never overwritten by background's list rewrites (dirty flag); the status rows are
  rebuilt only when something visible changed and never while a "watch from" calendar is open or a time is being typed
  (deferred until it closes).
- **B7** accents are folded (`Pokémon UNITE` = `pokemon-unite`, `normalizeGameName` too); a game line nothing a slug can
  be built from (only non-Latin letters) is reported in the popup preview (9 languages) instead of dropped silently.
  Such a game still cannot be watched by that name - the English name has to be typed.
- **B8** per-tab state goes with the tab: a stale `watchMeta`/`dropSignals` (verify baseline) is removed when the tab is
  gone or replaced, and a `tabs.onRemoved` listener clears watchTabs/watchMeta/dropSignals/idlePinned and the in-memory
  per-tab maps.
- **B9** `flashPinnedTabOnceLive` returns whether it flashed; the live session is recorded as flashed only then.
- **B10** one queue (`claimQueued`) for every writer of claimHealth / claimNotLinked / claimLinkReminders (and the
  integrity flag clearing them); the `invalidSlugs` / `gameWaitUntil` pruning of a list change runs through the task queue.

### C - low (all real)
- **C1** a replay of the last scan for a new Inventory GQL (`replay`) no longer counts as another missing scan.
- **C2** expired `blockedChannels` are removed at each tick; `campaignProgress` of an entry removed from the list is
  pruned; the per-tab maps are cleared by the `onRemoved` listener.
- **C3** channel names compare case-insensitively and the page key is lower-cased (a path rewritten to lower case was
  taken for a raid).
- **C4** `pinnedLineOf`: `@name`, a twitch.tv channel URL (with/without `@`, with/without scheme) become pinned
  channels; `@@x`, `@ a b`, other sites' URLs, non-channel twitch.tv URLs are not turned into broken entries and are
  listed as invalid in the preview.
- **C5** (in the popup file) `24:00` means 00:00 of the NEXT day, the end of the chosen day.
- **C6** a generation counter (`runGeneration`) stops the 10 s problem re-check, the scroll-back and the quality-menu
  timers of a run that was stopped/restarted meanwhile.
- **C7** inject.js reads `fetch(Request)` (body from a clone made before the native fetch), `fetch(URL, init)` and XHR
  responses of type json / blob / arraybuffer (`responseText` throws for them).
- **C8** the retroactive-success check reads the Claimed list at most every 5 s.
- **C9** a click and its claim request pair only within 3 s (was 10), `claimKeyBySeq` is capped and cleared per verdict.
- **C10** `tabs.update(id, { active: false })` does nothing in Firefox (its implementation has no answer to "which tab
  then"; known behaviour of the API - not run live here): after a flash the flashed tab stayed the window's active tab
  for good. The tab that was active is activated again. The old test modelled `{active:false}` as working; its fake tabs
  API now has Firefox's semantics.

### D - relay and scripts (separate from the extension - the relay needs DEPLOYING by hand)
- **D1 real.** Limits were global (20/hour), counted BEFORE validation, and `X-Client` is public. Now per client (10
  valid reports/hour; the client is the peer, or the first `X-Forwarded-For` only when the peer is the local proxy), a
  global backstop of 60, malformed requests counted separately (120/hour), and a multi-part report
  (`=== bug report <id> - part i/n ===`) counts once (max 20 parts per id).
- **D2 real, mention escape not real.** `version` / `lang` must be short plain tokens, else `?`; the fence is longer than
  any backtick run in the log. Mentions inside a fenced block do not notify on GitHub and the fields outside it are
  validated tokens, so no `@` escaping was added (the log keeps `@channel` names faithfully).
- **D3 real.** JSON that is not an object (`[]`, `3`, `null`) raised an AttributeError in the handler (no answer): 400.
- **D4 real.** `Handler.timeout` (10 s per read), a 15 s deadline for the whole body, a cap of 32 concurrent connections
  (503 beyond it).
- **D5 real (all three).** `scripts/submit-amo.js`: the version check follows every page and asks for
  `filter=all_with_unlisted` (only follows links to addons.mozilla.org: the JWT goes with every request); output
  redaction holds back the last (longest secret - 1) characters across chunks; web-ext runs as `node
  node_modules/web-ext/bin/web-ext.js` with an argument array - no shell. The script is importable (`main()` only as the
  entry point). The `deleted` versions are covered by the local ledger, not by the API filter (it needs reviewer rights).
- **Deploy the relay:** copy `report-service/main.py` to `/opt/report-service/main.py` on the VM and
  `sudo systemctl restart report-service`; check `curl https://35-188-24-245.sslip.io/` answers
  `{"ok": true, ...}`. Caddy already sets `X-Forwarded-For`. Nothing else changes (same env file, same port).

`BUILD_MARKER` -> `2026-10-03-r5`, `manifest.json` -> 0.6.25 (the listed release will be 0.6.26).

Signed to the UNLISTED channel on 2026-10-03 (`npm run submit`, no
`--listed`) for testing in the user's real Firefox:
`web-ext-artifacts/33d37586a96d443fa884-0.6.25.xpi`, built from `ddfe52e`
(`BUILD_MARKER` `2026-10-03-r5`); the version is in the local, git-ignored
`.amo-submitted-versions.json`. Not submitted to the listed channel; the listed
release will be 0.6.26 (manifest + `BUILD_MARKER` bump only). The relay
(`report-service/main.py`) is NOT part of the .xpi and still has to be deployed by hand.

## Next build (not yet signed): a pinned row shows the current game only while it is current

"@GEEGA (Grand Theft Auto V)" stayed on the last game seen after its campaign was done and its tab closed. The game in brackets is now shown only while the entry's tab is open and its page reports live (or live-unknown); otherwise the row shows a separate line "last seen: <game>" (`row_last_game`, 9 languages). Test: `pinned-last-game.test.js` (fails on the previous popup.js). No version bump yet - it goes into the next build.

## 0.6.26 - released to the LISTED channel (2026-10-03)

0.6.26 = 0.6.25 (tested unlisted) + the pinned last-game display fix (`cbe5b6f`). `BUILD_MARKER` `2026-10-03-r6`, built from `b259df4` (code) with the release notes of `docs/release-notes-0.6.26.md` as the AMO release notes (`npm run submit:listed -- --release-notes=...`; `submit-amo.js` puts the text after the first line of dashes into `version.release_notes`, en-US). AMO limits release notes to 3000 characters: the first attempt was refused by validation (nothing uploaded, nothing recorded), the notes were shortened (the `sessions` permission section kept in full, the rest condensed) and the script now checks the limit before uploading. AMO signed it at once (no manual review pause): `web-ext-artifacts/33d37586a96d443fa884-0.6.26.xpi`, recorded in the local ledger.

## 0.6.27 - a row stuck at 4/5 for 22 hours: the "still ACTIVE" guard no longer waits for ever; diagnostics; unwatched games' not-linked claims

**Real report (0.6.26, auto-report issue #41, 2026-12-19).** Division 2: five rewards claimed between 03:19 and 06:34
UTC (the log's `claim went through` lines), all of them in the inventory's Claimed section, yet the popup row stayed
at the last reading (claimed 4 of the card's tiers) and verify said `no fresh inventory reading yet` for 22 hours
while the extension kept watching a channel for a finished campaign.

**Cause (found by reading the code and reproducing it with the real background.js).** When a card leaves "In
Progress" and the Inventory GQL still lists its campaign as ACTIVE without every tier `isClaimed: true` (or says
nothing about claims), `mergeInventoryProgress` skipped the entry on every scan: no log line, no `updatedAt`, no
timeout (`background.js` 0.6.26, the `.some(... "ACTIVE")` block of the missing-card reconciliation). The Claimed
section, which lists every reward, was never consulted. The log of the report cannot tell which of two causes made the
GQL keep the campaign unfinished: (D) no new Inventory GQL arrived for 22 hours, or (A) it arrives but a tier's
`self.isClaimed` is never `true` even after a claim (no capture has ever shown a `true`). The log had neither the GQL's
values nor the reloads, so this build records them (below). The other hypotheses of the investigation were checked
and are not the cause: the tier names matched the Claimed names (the first four counted), the Claimed list is newest
first (the new reward is on the first page), `gameIdMap` is persistent and the card had matched, and the 0.6.25 claim
key fix is a different code path from the entry's `claimed` count.

**Fix 1 - the Claimed section decides while the GQL is ACTIVE.** Before the guard, `claimedConfirmsEntry` runs when
the last reading of the entry had EVERY tier at 100% (new `allTiersFull`, from a `full` flag per tier that
content.js's `parseInventoryCampaigns` now keeps) and the card has been missing for `REQUIRED_MISSING_SCANS` scans:
the Claimed section must list every reward in the right count (one entry per tier). Then it is done (`claimed =
total`, `claimedDecided`, tab closed, logged with the GQL's flags). A same-named reward of an older campaign cannot
do this for a card that still had a tier below 100% (test), and a progress record written by 0.6.26 (no
`allTiersFull`) never decides early.

**Fix 2 - a timeout on the guard.** Card gone + GQL ACTIVE-not-all-claimed for `GUARD_TIMEOUT_MS` (45 min, three
reload cycles) falls through to the normal path: the Claimed section confirms -> done; otherwise "probably done" and
the existing 30-minute rule infers done (`inferredDone`). The guard is logged once when it engages (claimed/total,
every-tier-at-100%, tierNames, what the Claimed section lacks, the GQL snapshot's age and per-tier flags) and once
when it gives up. Not done: B (using the GQL's `tiersClaimed/tiers` as the main count) - it waits until the log shows
that `isClaimed` becomes `true` after a claim.

**Diagnostics (permanent).**
- Every Inventory GQL logs `[inventory GQL] N campaign(s) in progress; <entry>: "<campaign>" <status> tiers=T
  claimed=C isClaimed=[TTTTF]` for the campaigns a watch-list entry owns (`claimFlags`, from inject.js: T true, F
  false, ? missing / not a boolean, per tier in order).
- Every inventory tab reload is logged with its reason (`scheduled` / `after a claim`), and so is every skip (the tab is
  the active tab of the user's own window, no tab to reload, the 60-second debounce after a claim).
- `BUILD_MARKER` and the manifest version are in the lifecycle buffer (never pushed out), so every report starts with
  them (before, only the browser console had them).
- Bug reports and the exported file end with `=== state dump ===`: `campaignProgress` of every watch-list entry (claimed,
  total, flags, tierNames, campaign ids, times), the Inventory GQL's campaigns (status, tiers, tiersClaimed, raw
  isClaimed, snapshot time) and the latest Claimed map (names + counts, first 200) with the time it was read.

**Claims of games that are not on the watch list (e.g. Genshin, account not linked).** The claim scan has never been
limited to the watch list: every claim button on the inventory is clicked. When Twitch accepts the claim and says
"connect your account", the reward lands in Claimed and nothing more is clicked; when it really refuses (the button
stays), the reward was stopped for the browser session only, so every new Firefox session clicked it once more and put
one more warning in the popup (`claimNotLinked` has no cap, one line per reward). Now (a) the popup shows not-linked
warnings and link reminders only for games on the watch list (a record whose game is unknown is still shown), and
(b) a refusal for a game that is not on the list is remembered in `storage.local` `claimNotLinkedMemo` (key ->
game, slugs, reward, time; at most 100) across sessions: `claimAsk` says no (`not-linked-remembered`, logged once per
reward), until the account is seen linked (`ViewerDropsDashboard` says `accountConnected`), the reward goes through
anyway, or the game is added to the list. A game on the list is retried once per session, as before. Warning records
carry `slugs` (every slug the game is known by) so a renamed game is matched correctly.

**Tests.** New `guard-and-claim-memo.test.js` (10 cases): card gone + GQL ACTIVE with an unclaimed tier + Claimed
complete = done; card gone + GQL ACTIVE + Claimed incomplete for over 45 min = probably done and then inferred done
(logged once, never silent); the Claimed section still confirms after the wait; a same-named old reward is not a false
done (a guard: it also passes on 0.6.26); a 0.6.26 record never decides early; GQL / reload / BUILD_MARKER / state dump
diagnostics; an unwatched game refused as not-linked is not clicked again after a new session and is forgotten when
linked or added to the list; a watched game is still retried; a success forgets the memo; the popup shows the warnings
only for games on the list. All but the guard cases fail on the 0.6.26 sources. Existing tests were adapted to the new
fields (`full`, `claimFlags`, `slugs`, the report's state dump) and to the rule that a game must be on the list to be
warned about. `BUILD_MARKER` -> `2026-12-19-r1`, `manifest.json` -> 0.6.27.

Signed to the UNLISTED channel on 2026-12-19 (`npm run submit`, no `--listed`) for testing in the user's real Firefox:
`web-ext-artifacts/33d37586a96d443fa884-0.6.27.xpi`, built from `140db60` (`BUILD_MARKER` `2026-12-19-r1`); the version is in
the local, git-ignored `.amo-submitted-versions.json`. The first attempt was refused by AMO (403) until the new Firefox
Add-on Distribution Agreement was accepted on the developer hub; nothing had been uploaded. Not submitted to the listed
channel; the listed release will be 0.6.28 (manifest + `BUILD_MARKER` bump only).

## 0.6.28 - the "Twitch - claimed ... not linked" stack: notices only for games positively on the watch list, one summary line, clear all

**Real use of 0.6.27.** The popup showed a long stack of "Twitch - claimed <reward> but your game account isn't linked"
(Gem, Elite Hero Badge x5, Battle Manual x5, ...) for games that are not on the watch list.

**Why "Twitch".** It is not a name Twitch sent: it is the popup's own placeholder (`e.game || "Twitch"`) for a notice whose
game is unknown. The record had no game because neither source gave one (the page's boxart id was not in `gameIdMap`
and the campaign was not in the Inventory GQL's in-progress list). I could not see the stored records of that profile, so
WHY the game was unknown for these campaigns is not proven; 0.6.28 now logs the reason for every notice it cannot name
(`game unknown (campaign in the Inventory GQL: yes/no, its game "..."; the page said "...")`). If a campaign ever names its
OWNER as the game ("Twitch", "Twitch Gaming"), that is now treated as unknown too (`isOwnerLikeGameName`).
**Why 0.6.27's filter let them through.** It failed OPEN for an unknown game (my choice, flagged at the time: a warning is
better shown than lost) - and exactly these records have no game; the 0.6.26 leftovers in `claimLinkReminders` (kept
across sessions, up to 20) have no slugs at all. So they were all "unknown", all shown.

**Fix.**
- `claimGameMatch(record, watchList, campaignProgress)` (shared.js) -> `"on"` (a game slug of the record is a game the list
  is about, or the record's campaign - the key's prefix - is one an entry owns, so a pinned channel matches by its campaign),
  `"off"` (known game, not on the list) or `"unknown"`. The popup shows a not-linked warning / reminder only for `"on"` whose
  campaign has not ended. Everything else is log-only. The click memo of 0.6.27 is made only for `"off"` (an unknown game is
  clicked again next session, as before - it might be a watched game).
- Once when the background page loads (and on every Inventory GQL) `purgeClaimNotices()` drops the stored records that do not
  pass, logged (`dropped N claim notice(s) ...`). Both lists are capped at 50.
- The accepted-but-not-linked reminders are ONE summary line ("N claimed reward(s) will not arrive in-game until the game account
  is linked"), a `<details>` with the list and "Open the campaigns page" / "Clear all" (clears every stored reminder, the hidden
  ones too; only a new accepted claim adds one). The "claim really refused, link it to claim" warnings stay one prominent box
  each (`must-act`). New strings `claim_link_summary`, `claim_link_clear_all` in 9 languages; `claim_link_reminder` is gone.
- startAt: inject.js now extracts the campaign's `startAt` (next to `endAt`) into `inventoryCampaigns.byId`. Used for: a notice
  whose campaign has ended (`endAt` of the record, refreshed from the GQL when it knows the campaign) is removed.
- Not done yet (waiting for data): counting Claimed items after a campaign's `startAt`, and the "claimed items of this game after
  startAt = number of tiers" layer of evidence. The page's Claimed cards show no game and only a relative time ("4 hours ago",
  locale-dependent); the Inventory GQL may carry a claimed list (`gameEventDrops`: name, lastAwardedAt, totalCount, game?) but no
  capture on disk shows it, and `lastAwardedAt` + `totalCount` would merge repeated awards of one benefit. inject.js now sends
  the response's SHAPE (field names / counts only) and the background logs `[inventory shape] {...}` when it changes, so the
  next bug report answers it.

**Tests.** New `notice-filter.test.js` (8 cases; the first seven fail on 0.6.27): unknown game / "Twitch" / unlisted = not shown,
a game on the list = shown; a campaign an entry owns matches without a game name; one expandable summary + clear all, refused
warning separate and prominent; clear all leaves nothing and only a new claim brings one back; startup drops what does not
pass; the owner's name is not a game (logged with the reason, not memoised); an ended campaign's notice is removed on the next
Inventory GQL, `startAt` stored; the shape is logged once. Existing tests adapted (the popup test of 0.6.20 formats, the extractor's
`startAt`, the 0.6.27 popup test). `BUILD_MARKER` -> `2026-12-19-r2`, `manifest.json` -> 0.6.28.

Signed to the UNLISTED channel on 2026-12-19 (`npm run submit`, no `--listed`) for testing in the user's real Firefox:
`web-ext-artifacts/33d37586a96d443fa884-0.6.28.xpi`, built from `cca2bde` (`BUILD_MARKER` `2026-12-19-r2`); the version is in the local,
git-ignored `.amo-submitted-versions.json`. Not submitted to the listed channel; the listed release will be 0.6.29.

## 0.6.29 - Inventory `null` = empty snapshot; earnedDropRewards is the claimed count

**What a real capture showed (2026-12-19, an account with nothing in progress; read-only, from a throw-away copy of a profile,
nothing kept).** `dropCampaignsInProgress` is `null`, not `[]`, when no campaign is in progress, and 0.6.28's extractor
(`if (!Array.isArray(list)) return null`) then sent nothing: the stored snapshot (the campaigns as they were, ACTIVE with a tier
unclaimed) lived for ever, so the "still ACTIVE" guard held a finished campaign. Probable cause of the 22 hours of issue #41 (the
`null` is confirmed; that it happened that way in #41 is not provable afterwards). `gameEventDrops` no longer exists: the claimed list
is `gameEventDropsConnection` (paged: 20 per page, `hasNextPage: true`, `game: null`, `totalCount: 1`), but the response also has
`earnedDropRewards`: `edges[].node = { id, item{id,name}, campaign{id}, status, earnedAt }`, 164 items of 62 campaigns, all `CLAIMED`,
newest first, no `pageInfo` (164 is not a page size, but whether it is capped is NOT proven - the log line below shows count, newest and
oldest every time it changes). `item.id` equals the claimed list's `benefit.id` (20/20). Not seen: any campaign in progress, so
`timeBasedDrops[].benefitEdges[].benefit.id` vs these ids, `startAt`, and a true `isClaimed` are still unverified.

**Fixes.**
- Extractor (inject.js): a NORMAL response - no `errors[]` at all and `data.currentUser.inventory` an object - with
  `dropCampaignsInProgress` null is an EMPTY snapshot (`emptyWhy: "null"`): the stored campaigns are cleared and the log says so.
  Anything else (errors, integrity failure, no currentUser, no inventory, not a list) sends `inventoryUnreadable` with the reason: the old
  snapshot is kept and the reason is logged. The `gameIds` extractor is unchanged (a null list teaches nothing).
- `earnedDropRewards` is the main claimed count. inject.js sends only a summary (campaign id -> CLAIMED count + names, plus total, newest /
  oldest time, order, whether `pageInfo` exists); background.js stores it as `earnedRewards`. For a card: claimed = the CLAIMED items of its
  campaign id (capped at its tiers) - exact when the summary was read within 10 min, otherwise it can only raise the count. Not used
  for a campaign whose tiers give a different number of rewards than it has tiers (`benefits` from the GQL). A campaign missing from the
  summary counts as 0 only after an id of the page was seen in it (`MATCH`, logged once); with a card that shows claimed tiers and no id ever
  matching, it logs `DO NOT MATCH` and the Claimed section's names stay the count. Missing summary: the names are the fallback (logged once).
- Card gone: a new layer confirms done when every campaign of the entry's last reading has at least as many CLAIMED items as tiers
  (`campaignTotals`), even while the GQL still says ACTIVE. Every "done" log now ends with its layer: `GQL isClaimed`, `earnedDropRewards`,
  `Claimed section names` (with or without the every-tier-at-100% rule), `inferred`. All layers only confirm.
- The state dump of a bug report gains an `earnedDropRewards:` line (read time, totals, id check, the count for each campaign in progress).

**Tests.** New `earned-rewards.test.js` (8 cases; the first fails on 0.6.28 - the file stops at a failure, so the others were not each run against it): null
with no errors clears the snapshot; null with errors / integrity / no currentUser / no inventory keeps it and logs why; the summary counts
only CLAIMED items per campaign id; names that do not match the Claimed section but the right earned count give the right count; one
game with a general and a channel-restricted campaign are counted separately (a same-named old reward does not leak); no earned data falls
back to names; ids that do not match are not used; card gone + earned confirms while the GQL says ACTIVE (and not without it). Adapted:
the extractor's `benefits`, the bug-report tail. `BUILD_MARKER` -> `2026-12-19-r3`, `manifest.json` -> 0.6.29.

Signed to the UNLISTED channel on 2026-12-19 (`npm run submit`, no `--listed`) for testing in the user's real Firefox:
`web-ext-artifacts/33d37586a96d443fa884-0.6.29.xpi`, built from `ad4320b` (`BUILD_MARKER` `2026-12-19-r3`); the version is in the local,
git-ignored `.amo-submitted-versions.json`. Not submitted to the listed channel.

## 0.6.30 - the extension collects the open questions itself: diagnostics summary + "Export diagnostics"

**Why.** The read-only capture of 2026-12-19 (a copy of the user's profile, an automated Firefox, README's one-off exception) was
followed by an integrity flag, exactly like 2026-09-30. Two for two: the README rule against live tests with a copy of a real
profile is now permanent and has no exception ("not even once, not even read-only"). What is still unknown about the real responses
is gathered by the extension itself, passively, in the user's normal Firefox.

**What it keeps** (`buildDiagnostics` in shared.js; inject.js sends the raw material with every Inventory snapshot, the background
stores it as `inventoryDiag`): the response's STRUCTURE (key names, value types, array lengths - never a value, depth/width capped),
per campaign a watch-list entry owns its id, status, start/end, each tier's raw `isClaimed` (true / false / null) and reward ids, per
campaign id the number of CLAIMED `earnedDropRewards` items with the newest / oldest `earnedAt`, list length and whether `pageInfo`
exists, and `answers` from real use, persisted in `diagFacts`: whether `isClaimed` was ever true, whether it turned true after a
claim (and how many Inventory reads followed a claim without one), and whether `earnedDropRewards`' campaign ids `MATCH` / `DO NOT
MATCH` the cards' (or are "not yet seen"). No token, user id, names or raw list.
**Where it goes.** One `diagnostics: {...}` line in every bug report's `=== state dump ===`, and a popup button "Export diagnostics"
(9 languages) that saves the same object to `twitch-drop-claimer-diagnostics.json` in the download folder - local only, nothing sent.
A claim is counted from the page's `dropClaimed` message, so "after a claim" is only as exact as that message; if the claimed
campaign leaves the in-progress list at once, no later read can show a true for it - the answer then stays "no" and says so.

**Tests.** New `diagnostics.test.js` (5 cases): the summary holds the structure, owned campaigns, tiers, benefit ids and earned counts
and none of a user id, token, reward name or raw list (planted in the fake response); the answers (`isClaimed` true after a claim,
MATCH / DO NOT MATCH); a bug report's state dump carries the same object; the export writes a file with the same content; the popup
button. Adapted: the bug-report chunk test compares the diagnostics line as a placeholder, the BUILD_MARKER regex.
`BUILD_MARKER` -> `2026-12-20-r1`, `manifest.json` -> 0.6.30. New popup strings in all 9 languages (i18n.js edited byte-safely: mixed line endings).

Signed to the UNLISTED channel on 2026-12-20 (`npm run submit`, no `--listed`) for testing in the user's real Firefox:
`web-ext-artifacts/33d37586a96d443fa884-0.6.30.xpi`, built from `c884d41` (`BUILD_MARKER` `2026-12-20-r1`); the version is in the local,
git-ignored `.amo-submitted-versions.json`. Not submitted to the listed channel.

## 0.6.31 - a new round for a finished entry; the shapes of real responses are recorded

**Bug (seen in real use).** Path of Exile 2 was on the list with start date the 17th; its campaign was fully claimed -> done. Another game was
unfinished, so the extension kept running. The user moved PoE2's start date to the 20th for the next weekly campaign. On the 20th the popup still said
"all claimed" and the new drop was never tracked. Cause: `campaignProgress` is keyed by the ENTRY, `isGameDone()` never asked which campaign the verdict
was about, the start-date picker only writes `gameWaitUntil`, and a new campaign only gets an Inventory card once minutes accrue - which never happens
for an entry that is "done" and therefore never watched. With nothing else on the list the same state ended in `finishAllDone()` and auto-off. The same
held without any date change: a done (or expired) entry stayed so for ever when a new campaign of its game opened later.

**Fix (option A of the 2026-12-24 report).** Setting a start date on a FINISHED entry (all claimed, or expired) starts a round when the date is
reached (at once for a date in the past):
- The campaign ids of the finished verdict are RETIRED for that entry (`retiredCampaignIds[slug]`, at most 60) and the verdict is dropped. Retired
  ids are ignored before anything is judged: the cards (`roundCardIsRetired`), the Inventory GQL's expected ids (the "covered" rule), and so the replay of
  `lastInventoryCards` and `earnedDropRewards` / GQL `isClaimed` of a retired id can never mark the entry done again. Only an entry that is really finished
  retires anything: partly claimed (Pet claimed, Portal not) or merely listed in earnedDropRewards is not a verdict.
- The round is `roundState[slug]`: `scheduledFor` (the date, set while the entry was finished - also when it finished WHILE waiting; clearing the date before it
  is reached cancels it and the finished state stands), `phase` (`searching` -> `found` when a card or a non-retired ACTIVE campaign of the entry shows up;
  `no-new` when it gave up), `watchedMs`, `retiredNames`, `namesUnknown`, `fp`. A partly done entry keeps its progress when its date changes.
- A finished record with no campaign id keeps a fingerprint (reward names, tier count, end date): its old card is ignored only while it is COMPLETE, so a new
  campaign with the same rewards that is not complete yet is taken for what it is.
- Same-named rewards: the Claimed section minus the copies that belong to retired campaigns is what confirms a card (a full bar needs a copy beyond
  them), and the 30-minute "inferred done" is held back while the names collide until the campaign itself has ended. When a retired campaign's names are
  not known the Claimed section is not used for that entry at all; only id-tied evidence (GQL `isClaimed`, earnedDropRewards) can finish it.
- No new campaign: the time actually WATCHED is counted (the scheduler's own one-minute passes; a gap over 5 minutes - PC off / asleep - counts for nothing;
  not for an offline pinned channel). After 3 hours watched without a new campaign the entry stops being watched and shows "no new campaign found";
  it looks again every 6 hours (counted from the start of the previous attempt), each retry watching 1 hour. This is WAITING: it counts as waiting for
  `finishAllDone` / auto-off, never as done.
- Popup: "waiting for the new campaign" (never "all claimed" nor the old count, also in the moment between the date and the scheduler pass) and "no new
  campaign found" with the retry time; 4 new strings in all 9 languages.
- A slug rename moves the round and the retired ids with the entry; removing the entry cleans them up; a browser restart keeps them. Pinned @channel
  entries use the same code (tested).

**Recorded for the next step (nothing acts on it).** inject.js sends the STRUCTURE of ViewerDropsDashboard (how many campaigns carry an id / startAt / status,
key names, status words, games with several campaigns) and of drops (`timeBasedDrops[]` key names, numeric fields about subscriptions or minutes,
drops that need no minutes or ask for subscriptions, with the public campaign id) from the Inventory and `DropCampaignDetails` responses. The background keeps
them in `diagFacts` and "Export diagnostics" shows them as `dashboardResponse` and `dropFields`. No token, user id or name. Option B (a new ACTIVE campaign id
reopens a finished entry on its own) waits for this data.

**Review round (same version, `BUILD_MARKER` -> `2026-12-24-r2`).** Three problems reproduced with probes, each with a failing test first:
1. A start date set while the extension was OFF (auto-off, or `autoWatchEnabled` off) left the old verdict: the scheduler returns before `roundPrelude`
   when off and `handleStartDateChanges` skipped future dates. Rounds are now scheduled, moved, cancelled and (past date) started in
   `handleStartDateChanges` itself, on or off; the first scheduler pass after the switch is turned on starts a round whose date has passed. The popup says
   "waiting for the new campaign" once the date has passed, even while off.
2. A subscription-only reward made an entry "done": no GQL record, earnedDropRewards holding only the Pet, one bar at 40% -> 1/1. earnedDropRewards is now used
   only for a campaign whose reward count is KNOWN and equals the tier count, for cards and for "card gone"; the count is remembered in the progress record
   (`campaignBenefits`) while the GQL record is there; a card never counts more claimed tiers than it has full bars. Unknown = the other layers decide.
   The sub-only tier handling itself waits for the field names Export diagnostics will show.
3. `annotateWatchListFromCampaigns` changed an entry's slug without moving its state. `moveSlugState` moves start date, progress, round, retired ids,
   blocked channels, slot / no-drops records with it in the same write as the list; the old watch tab is closed and its transient records dropped (the next pass
   opens one tab under the new slug); the old slug's "invalid" / "no live channel" cooldowns are dropped. If the new slug already has state, ITS state wins,
   retired ids and retired reward names are united. (`applyResolvedSlug` is unchanged: there the old slug's value still replaces the new one's.)
4. Retry length: the first search 3 hours watched, each retry 1 hour watched, every 6 hours; the two popup texts carry the number of hours (9 languages).

**Review round 3 (same version, `BUILD_MARKER` -> `2026-12-25-r3`).** A regression of round 2: after `annotateWatchListFromCampaigns` (or `applyResolvedSlug`) renamed
a slug, the moved `gameWaitUntil` produced an onChanged event that `handleStartDateChanges` took for a newly set past date: a finished entry (past date, no round)
lost its progress, retired its campaign and opened a tab. `suppressWatchListReaction` cannot prevent it: Firefox 66+ resolves `storage.local.set()` before
`onChanged` runs (Bugzilla 1554088, intended), so the flag is already false when the event arrives. Fix: only the USER's edit counts. `popup.js` writes the date and a
`startDateEdit` record (slug, input, value, nonce) in one storage write; `handleStartDateEdit` reacts to that record only and never to a change of `gameWaitUntil`
itself, so it does not depend on any flag or on event timing, and works with the extension off. If the entry was renamed between the popup drawing it and the
edit arriving, it is found by its name and the date moved to its current slug (no user change is lost). The `gameWaitUntil` branch of the listener now only re-runs
the scheduler. Other uses of `suppressWatchListReaction` audited: a late event of the watchList write only repeats work (prune, scheduler pass, a second
annotate that finds nothing to change) - except that the prune used the list in the EVENT; it now uses the list stored now (a late older event could delete the state
of an entry added since). The test harness can deliver onChanged after `set()` resolved (`events: "after"`, `deliverEvents()`). `shared.js` is CRLF again.

**Review round 4 (same version, `BUILD_MARKER` -> `2026-12-25-r4`).** The edit record of round 3 made every commit of the time field an edit (its nonce): focus + blur on
a finished entry with a past date wrote the same timestamp again and started a false round. Now an edit is written only when the value really changed:
`setGameWaitUntil` compares the new value (0 = cleared) with the value stored NOW for the slug and writes nothing if equal (no storage write at all); a popup drawn
before a rename (its slug is no longer in the list) compares with the value it was DRAWN with, which is also sent as `was`; `handleStartDateEdit` ignores such an
edit when the renamed entry already has that date, but still removes a leftover key under the old slug. Commits of one control run one after the other, so change +
blur is ONE edit. Not edits: focus + blur, the same time typed in another format ("8:46", "0846", "8:46 am"), opening / closing the calendar, picking the day that
is already selected. Tests drive the real popup.js controls with DOM events. `shared.js` kept CRLF.

**Known limits.** An "inferred" done counts as finished and is retired. A complete id-less new card with exactly the old names, tier count and end date is taken
for the old one. Retired names of an EXPIRED campaign are bounded by what the Claimed section listed at that moment (never too few). Claim notices of a retired
campaign are attributed by game only.

**Tests.** `new-campaign-after-date-change.test.js` (24 cases; 11 fail on 0.6.30, the twelfth - Pet claimed / Portal not -> not retired - is a guard):
the reported scenario, 3a-3d (old card still on the page, old campaign ACTIVE in the GQL, same-named rewards, late GQL replay), earnedDropRewards of a retired
campaign, finished while waiting, no campaign id, date rules (partly done, cleared, moved, past, expired), the 3 hours WATCHED (a 10-hour gap with the PC off
does not count; no all-done / auto-off; retry after 6 hours), the popup in 9 languages, rename / removal / restart / pinned, and the recorded shapes. The test
harness can now fire the real `storage.onChanged` listener (`storageChanged`). `BUILD_MARKER` -> `2026-12-24-r1`, `manifest.json` -> 0.6.31.

**Release (2026-12-25).** Final `BUILD_MARKER` `2026-12-25-r4`. Committed as 2eb2521 and submitted to the LISTED channel with
`npm run submit:listed -- --release-notes=docs/release-notes-0.6.31.md` (notes: `docs/release-notes-0.6.31.md`, 1993 characters, everything since the
last listed release 0.6.26). Manifest permissions, host permissions, content scripts and CSP checked identical to 0.6.26 (no permission prompt on update). Full suite
42/42, lint 0 / 0 / 0. AMO: validation passed, no agreement prompt, the version was approved and the signed xpi downloaded to
`web-ext-artifacts/33d37586a96d443fa884-0.6.31.xpi`; recorded in the git-ignored `.amo-submitted-versions.json`.

## 2026-12-25 - 0.6.32: watch complete, channel-restricted campaigns, entries without a reading (#47, #48)

**Watched for hours, nothing to earn (#47, Enshrouded).** Every tier was at 100%, none claimed (the game account could not be linked), and the entry
stayed watched. inject.js now sends `self.isAccountConnected`, `accountLinkURL` and each drop's `requiredMinutesWatched` / `requiredSubs` /
`currentMinutesWatched` / `isClaimed`. A campaign is *watch complete* when every tier with minutes > 0 is claimed, has its minutes or a full bar
(`campaignWatchState`); the tab is then closed. `need-link` (Twitch says not connected) and `subs-only` (only subscription rewards left) count as
finished for the scheduler and auto-off, and no text says "all claimed". `claim-wait` (connected, or the field is missing) is waiting, not done.
When a campaign flips from not connected to connected, its "not linked" claim stops are cleared. A new start date can retire any watch-complete
campaign, never one with an unearned tier. The real value of `isAccountConnected` for that report is unknown: it is now logged and in diagnostics.
This replaces 0.6.31's behaviour for an unclaimed subscription-only reward (it kept the game unfinished).

**Restricted campaigns never counted (#48, Don't Starve Together).** A game entry owned only unrestricted campaigns, so a game whose campaign has
`allow.channels` had no progress at all. It now owns the in-progress restricted campaigns when no unrestricted one of the game is known (GQL, page or
its own record) and no `@channel` entry on the list is named by them. The Rust rule is unchanged otherwise, and a verdict built only from restricted
campaigns is dropped when an unrestricted one appears. The directory pick prefers allow-list channels. Unowned campaigns are now logged.
Known limit: if the only known campaign is a restricted one that is already complete, the entry is done and the general one cannot show up by itself.

**Safety net.** An entry watched 3 h without any progress reading of its own is paused (waiting, not done) and retried every 6 h for 1 h
(`noReading`). Offline pinned channels do not count as watched time.

**Review fixes (build r6).**
- Records of 0.6.30 / 0.6.31 have no `generalIds`, so a finished game was reopened by a streamer campaign. A game record without that field counts
  as having a general campaign (before 0.6.32 a game entry could own no other kind).
- A leftover, already complete streamer campaign finished a game that was never watched. A restricted-only record now finishes a game entry only if
  the entry was seen earning it (`earningSeen`: a reading with a watch tab and an unearned watch tier). Otherwise the card is no reading at all.
  Consequence: a restricted campaign completed without the extension watching never shows as done; the entry pauses and retries instead.
- The 3 h safety net counts time only while Inventory scans arrive (within 5 min). content.js sends none while the Claimed section is not on the
  page. Per the 0.6.9 notes (Twitch's bundle, not re-checked live) an account with no claims still has the heading and an empty-state message.
- #45: 5 refusals in a row (over 60 s apart, no success between) show a warning without stopping auto-claim (storage.session `integrityRepeat`).
- #46: an invalid `overwatch` category becomes `overwatch-2`; an invalid slug is also learned from the Inventory GQL's `game.slug` by game id.
  A rename now moves all per-slug state (`moveSlugState`) and is remembered (`replacedSlugs`) so a later snapshot does not undo it.
- The 3 h count of a new round (0.6.31) also runs only while Inventory scans arrive.

**Automatic campaign checks (build r8).**
- ViewerDropsDashboard (every campaign) and DropCampaignDetails (watch / sub-only tiers, benefit count and names, `allow.channels`) are stored by
  campaign id (`campaignStore`). Any `allow` shape other than null / a list of {id, name} is "unknown" and goes to diagnostics.
- A game entry with no record is finished when every ACTIVE campaign of its game is known and every watch reward is in `earnedDropRewards`.
- A finished entry starts one new round per new campaign; subscription-only and foreign restricted campaigns are remembered and ignored.
- The extension opens All Campaigns itself (0.6.14 had removed an automatic tab because it got in the way of browsing): one inactive tab in the
  watch window, only the box-art row of the game by game id, closed in every case after at most 60 s; for a game watched 45 min without a reading,
  and once a day for finished games; at most 3 a day, 24 h per entry, none for 24 h after an integrity refusal. Switch in the popup (on by default).
  Nothing runs while the extension is off. The tab is recognised by a session tab value (and its URL marker), never by id alone.
- Not verified on real Twitch: the DropCampaignDetails field names, the row markup (the fixture was built from a description) and the visit itself.

**Review of r8 (build r9).**
- Several tiers can give the same reward: every reward of every tier now counts (stored details and the Inventory record), repeated names are kept,
  and one claimed item never finishes such a campaign. A sub tier giving a watch tier's reward makes the names useless: all items are then required.
- Only the check tab's own refusal stops a check (another tab's only when it sets `integrityFlag` / `integrityRepeat`): a refused dashboard or campaign
  details blocks for 24 h; another operation refused there while the list answers closes the check without the block (it still counts toward 3 a day).
  A refused DropCampaignDetails is now reported.
- Export diagnostics / state dump: `lastCampaignCheck` (kind, times, why it ended, dashboard answered, rows found / clicked, details answers, `allow`
  key names and isEnabled) and `allowIsEnabledFalseSeen`. `isEnabled = false` is reported, not acted on.

**Row counts at the click (build r10).** The check could end before content.js reported its counts with the next step, leaving
`lastCampaignCheck.rowsFound` / `rowsClicked` at 0. They are now also sent at the click itself (never awaited, errors swallowed), only stored for
the check's tab, added to the finished check's record when handled late, and never lowered.

**Tried on real Twitch (user's Firefox, 2026-12-26, r9).** Don't Starve Together was watched 45 min without a reading -> visit opened -> dashboard
answered -> 1 details answer (`allow` keys: __typename, channels, isEnabled=true) -> judged finished from `earnedDropRewards` -> tab closed after
7 s, no refusal. Not yet seen live: the daily look finding a new campaign, and a game with several campaigns.

**Release (2026-12-26).** Final `BUILD_MARKER` `2026-12-26-r10`. Committed as 5962353 and submitted to the LISTED channel with
`npm run submit:listed -- --release-notes=docs/release-notes-0.6.32.md` (notes: 1008 characters, everything since 0.6.31). Manifest unchanged since
0.6.31 except the version (no permission prompt on update). Full suite 45/45, lint 0 / 0 / 0. AMO: validation passed, no agreement prompt, the version
was approved and the signed xpi downloaded to `web-ext-artifacts/33d37586a96d443fa884-0.6.32.xpi`; recorded in the git-ignored
`.amo-submitted-versions.json`. The real-Twitch try above was on r9; r10 adds only the row counts at the click.
