/**
 * guard-and-claim-memo.test.js  (0.6.27)
 *
 * Real report (0.6.26, 2026-12-19): a campaign whose rewards were all in the inventory's Claimed section stayed
 * at 4/5 in the popup for 22 hours and its channel was watched all that time. The card had left "In Progress"
 * and the Inventory GQL still listed the campaign as ACTIVE without every tier `isClaimed: true`; the
 * "still ACTIVE" guard of the missing-card reconciliation then skipped the entry on every scan, silently and
 * for ever (no log line, `updatedAt` never touched). Now:
 *   - the Claimed section decides while the GQL is still ACTIVE, when the last reading had every tier at 100%
 *     and it lists every reward in the right count;
 *   - the guard waits GUARD_TIMEOUT_MS (45 min) and then falls through to the normal path (confirmed /
 *     probably done / inferred done after 30 min), loudly;
 *   - diagnostics: the GQL's per-tier isClaimed values, every inventory reload and skip, BUILD_MARKER at load,
 *     and a state dump in the bug report;
 *   - a reward of a game that is NOT on the watch list and that Twitch refused as "account not linked" is
 *     remembered across browser sessions (not clicked again) and never warned about in the popup.
 *
 * Real background.js / content.js / popup.js; no browser, no network.
 */

const vm = require("vm");
const assert = require("assert");
const { JSDOM } = require("jsdom");
const { realCard, parseCards, world, RUST, GENERAL, RUST_ID } = require("./campaign-matching.test.js");
const { SEC, MIN, flush, read, makeClock, makeBackground, claimButton, openTab, run, K } = require("./claim-harness");

// what inject.js's Inventory extractor makes of one campaign
const sig = (c, { tiers = 5, tiersClaimed = 4, flags = "TTTTF" } = {}) => ({
  id: c.id, name: c.name, status: "ACTIVE", endAt: Date.parse("2026-12-30T00:00:00Z"), gameId: RUST_ID, gameName: "Rust",
  channels: null, tiers, tiersClaimed, allClaimed: tiers > 0 && tiersClaimed === tiers, claimFlags: flags,
});
const gql = (w, campaigns) => w.bg.send({ type: "gqlDropSignal", operationName: "Inventory", at: 0,
  signal: { kind: "inventoryCampaigns", operationName: "Inventory", campaigns } }, 1);
const REQUIRED = (w) => vm.runInContext("REQUIRED_MISSING_SCANS", w.bg.ctx);
const GUARD = (w) => vm.runInContext("GUARD_TIMEOUT_MS", w.bg.ctx);
const PROBABLY = (w) => vm.runInContext("PROBABLY_DONE_TIMEOUT_MS", w.bg.ctx);

// a Rust entry with an open watch tab, a campaign the GQL lists as ACTIVE with an unclaimed tier, and the
// card read once at `percent`
async function guardWorld(percent) {
  const watchList = [RUST];
  const w = await world({ watchList });
  Object.assign(w.bg.local, { watchTabs: { rust: 11 }, watchMeta: { rust: { channel: "someone", tabId: 11, watchStartedAt: 1 } } });
  await gql(w, [sig(GENERAL)]);
  await w.scan(parseCards({ cards: [realCard({ campaign: GENERAL, percent })], claimed: [], watchList }), []);
  assert.ok(w.progress("rust").total > 0 && !w.progress("rust").allComplete, "sanity: the card was read");
  return w;
}
const goneScans = async (w, claimed, n = REQUIRED(w)) => { for (let i = 0; i < n; i++) await w.scan([], claimed); };
const logs = (w) => w.bg.logLines();

async function testClaimedSectionDecidesWhileTheGqlIsStillActive() {
  const w = await guardWorld(100); // every tier at 100%: the last one waiting to be claimed
  assert.strictEqual(w.progress("rust").allTiersFull, true, "the reading says every tier was at 100%");
  await goneScans(w, [[GENERAL.name, 1]]); // the card is gone, the Claimed section lists the reward, the GQL says 4/5
  const p = w.progress("rust");
  assert.strictEqual(p.allComplete, true, "done: " + JSON.stringify(p));
  assert.strictEqual(p.claimed, p.total);
  assert.ok(!w.bg.local.watchTabs.rust, "its tab is closed");
  assert.ok(logs(w).some((l) => /confirmed fully claimed.*although the Inventory GQL still lists the campaign as ACTIVE.*4\/5 isClaimed=\[TTTTF\]/.test(l)), "logged, with the GQL's flags: " + logs(w).slice(-3).join("\n"));
  console.log("  OK  card gone + GQL ACTIVE with an unclaimed tier + Claimed complete (every tier was 100%) = done, tab closed, logged");
}

async function testAGuardNeverLoopsSilentlyForEver() {
  const w = await guardWorld(100);
  await goneScans(w, []); // Claimed section does NOT list the reward
  let p = w.progress("rust");
  assert.ok(!p.allComplete && !p.probablyDone, "within the wait: still watched, not done");
  assert.ok(p.guardSince, "the guard started its clock");
  assert.ok(logs(w).some((l) => /still lists its campaign\(s\) as ACTIVE \(4\/5 isClaimed=\[TTTTF\]\) - waiting up to 45 min.*tierNames \["Rust Isles General"?/.test(l) || /waiting up to 45 min/.test(l)), "the guard says so: " + logs(w).slice(-2).join("\n"));
  const before = logs(w).filter((l) => /waiting up to/.test(l)).length;
  await goneScans(w, [], 5);
  assert.strictEqual(logs(w).filter((l) => /waiting up to/.test(l)).length, before, "logged once per engagement, not on every scan");

  w.clock.advanceTo(w.clock.now + GUARD(w) + MIN); // more than 45 min, the GQL still says ACTIVE
  await w.scan([], []);
  p = w.progress("rust");
  assert.strictEqual(p.probablyDone, true, "falls through to 'probably done': " + JSON.stringify(p));
  assert.ok(!p.allComplete, "not confirmed, not done yet");
  assert.ok(!w.bg.local.watchTabs.rust, "0.6.32: every tier was at 100% (watch complete), so no tab is held open while the verdict waits");
  assert.strictEqual(p.watchState, "claim-wait");
  assert.ok(logs(w).some((l) => /not waiting for it any longer/.test(l)), "and it says so");

  w.clock.advanceTo(w.clock.now + PROBABLY(w) + MIN); // the existing 30-minute rule
  await w.scan([], []);
  p = w.progress("rust");
  assert.strictEqual(p.allComplete, true, "inferred done after 30 more minutes");
  assert.strictEqual(p.inferredDone, true);
  assert.ok(!w.bg.local.watchTabs.rust, "tab closed");
  console.log("  OK  card gone + GQL ACTIVE + Claimed incomplete: waits 45 min (logged once), then probably done, then inferred done - never stuck");
}

async function testAfterTheTimeoutTheClaimedSectionStillConfirms() {
  const w = await guardWorld(100);
  await goneScans(w, []);
  w.clock.advanceTo(w.clock.now + GUARD(w) + MIN);
  await w.scan([], [[GENERAL.name, 1]]);
  assert.strictEqual(w.progress("rust").allComplete, true, "Claimed lists it now: confirmed, not merely inferred");
  assert.ok(!w.progress("rust").inferredDone);
  console.log("  OK  after the guard's wait the Claimed section confirms like for any vanished card");
}

async function testASameNamedOldRewardIsNotEnoughWhileATierWasBelow100() {
  const w = await guardWorld(60); // the last reading: a tier at 60% - nothing was claimable yet
  assert.strictEqual(w.progress("rust").allTiersFull, false);
  // the Claimed section holds a reward of that name from an OLDER campaign
  await goneScans(w, [[GENERAL.name, 1]], REQUIRED(w) + 5);
  const p = w.progress("rust");
  assert.ok(!p.allComplete, "NOT a false done: " + JSON.stringify(p));
  assert.ok(w.bg.local.watchTabs.rust, "its tab is still open");
  console.log("  OK  a same-named reward from an old campaign does not finish a card that still had a tier below 100% (guard against false done)");
}

async function testAnOlderRecordWithoutTheFlagIsNeverTreatedAsFull() {
  const w = await guardWorld(100);
  delete w.bg.local.campaignProgress.rust.allTiersFull; // a record written by 0.6.26
  await goneScans(w, [[GENERAL.name, 1]]);
  assert.ok(!w.progress("rust").allComplete, "no flag = no early decision (the guard's wait applies)");
  console.log("  OK  a progress record from 0.6.26 (no allTiersFull) keeps the conservative behaviour");
}

async function testDiagnosticsInTheLogAndTheReport() {
  const w = await guardWorld(100);
  assert.ok(logs(w).some((l) => /\[inventory GQL\] 1 campaign\(s\) in progress; rust: "Rust Isles General[^"]*" ACTIVE tiers=5 claimed=4 isClaimed=\[TTTTF\]/.test(l)), "per GQL: count + status/tiers/claimed + raw flags: " + logs(w).filter((l) => /inventory GQL/.test(l)).join("|"));
  await gql(w, [sig(GENERAL, { flags: "TTTT?" }), { ...sig({ id: "other-1", name: "Someone else's" }), gameName: "Other", gameId: "999" }]);
  assert.ok(logs(w).some((l) => /2 campaign\(s\) in progress; rust: .*isClaimed=\[TTTT\?\]/.test(l) && /not owned by any entry: "Someone else's" \(unrestricted/.test(l)), "owned campaigns with their tiers, the others named as not owned");

  const life = vm.runInContext("lifecycleLogBuffer.slice()", w.bg.ctx);
  assert.ok(life.some((l) => /BUILD_MARKER 2026-12-\d\d-r\d/.test(l)), "BUILD_MARKER is logged at load, in the lifecycle buffer: " + life.join("|"));

  await goneScans(w, [[GENERAL.name, 1]], 1);
  const dump = (await vm.runInContext("stateDumpLines()", w.bg.ctx)).join("\n");
  assert.ok(/=== state dump ===/.test(dump) && /campaignProgress\[rust\]: \{.*"allTiersFull":true.*"tierNames":\[.*\]/.test(dump), "progress of the entry: " + dump);
  assert.ok(/inventoryCampaigns: snapshot at .*1 campaign|inventoryCampaigns: snapshot at .*2 campaign/.test(dump) && /"isClaimed":"TTTT\?"/.test(dump), "GQL summary with the raw flags");
  assert.ok(/Claimed section: read at .*1 name\(s\).*Rust Isles General/.test(dump), "latest Claimed map with its time");
  const report = (await vm.runInContext("allLogLinesWithState()", w.bg.ctx)).join("\n");
  assert.ok(report.includes("=== state dump ===") && report.includes("=== log ==="), "the report carries the log and the dump");

  // reloads: every one is logged, with why; so is a skip
  await vm.runInContext('reloadInventoryTabs("scheduled")', w.bg.ctx);
  assert.ok(logs(w).some((l) => /no inventory tab to reload \(scheduled\)/.test(l)), "nothing to reload says so");
  await w.bg.send({ type: "dropClaimed" }, 1);
  await w.bg.send({ type: "dropClaimed" }, 1);
  assert.ok(logs(w).some((l) => /no inventory tab to reload \(after a claim\)/.test(l)), "after a claim");
  assert.ok(logs(w).some((l) => /reload after a claim skipped/.test(l)), "and the debounced second one says it was skipped");
  console.log("  OK  diagnostics: GQL line with raw isClaimed, BUILD_MARKER in the lifecycle buffer, state dump in the report, reload / skip lines");
}

// ---- claims of games that are not on the watch list ----------------------------------------------------------
const GAME_ID = "777";
const REWARD = "Genshin Primogems";
const KEY = K(REWARD);

async function refuseAsNotLinked(bg, clock) {
  const tab = await openTab({ clock, bg, id: 1, gameIdMap: { [GAME_ID]: "Genshin Impact" } });
  const btn = claimButton(tab, REWARD, { gameId: GAME_ID });
  await tab.scan();
  await flush();
  assert.strictEqual(btn.clicks, 1, "clicked the first time");
  tab.postSignal("DropsPage_ClaimDropRewards", { kind: "claimRequest", seq: 1 });
  tab.postSignal("DropsPage_ClaimDropRewards", { kind: "claimNotLinked", seq: 1 });
  await flush();
  await run([tab], 30 * SEC); // the verdict: the button is still there = really refused
  tab.close();
}
async function newBrowserSession(bg) {
  delete bg.session.tdcSessionStarted;
  await vm.runInContext("resetStateForNewBrowserSession()", bg.ctx);
}

async function testAnUnwatchedGameRefusedAsNotLinkedIsNotClickedAgainInANewSession() {
  const clock = makeClock();
  const bg = await makeBackground({ clock, local: { watchList: [{ slug: "rust", input: "Rust" }] } }); // Genshin is not on the list
  await refuseAsNotLinked(bg, clock);
  assert.strictEqual(bg.local.claimNotLinked.length, 1, "this session: the refusal is recorded");
  assert.ok(bg.local.claimNotLinkedMemo && bg.local.claimNotLinkedMemo[KEY], "and remembered beyond the session: " + JSON.stringify(bg.local.claimNotLinkedMemo));

  await newBrowserSession(bg);
  assert.deepStrictEqual(bg.local.claimNotLinked, null, "the session-bound warning list is cleared (as before)");
  assert.ok(bg.local.claimNotLinkedMemo[KEY], "the memo survives the new session");
  const tab2 = await openTab({ clock, bg, id: 2, gameIdMap: { [GAME_ID]: "Genshin Impact" } });
  const btn2 = claimButton(tab2, REWARD, { gameId: GAME_ID });
  await run([tab2], 20 * SEC);
  assert.strictEqual(btn2.clicks, 0, "NOT clicked again in the new session");
  assert.strictEqual((await bg.send({ type: "claimAsk", key: KEY }, 2)).reason, "not-linked-remembered");
  assert.strictEqual(logs2(bg).filter((l) => /not clicking .*Genshin Primogems/.test(l)).length, 1, "said once, not on every scan");

  // the user starts tracking the game: the memo no longer applies
  bg.local.watchList = [{ slug: "rust", input: "Rust" }, { slug: "genshin-impact", input: "Genshin Impact" }];
  assert.strictEqual((await bg.send({ type: "claimAsk", key: KEY }, 2)).allowed, true, "a game that is on the list is tried again");
  await bg.send({ type: "claimRelease", key: KEY }, 2); // (that ask took the reward's in-flight slot)
  bg.local.watchList = [{ slug: "rust", input: "Rust" }];

  // the account is seen linked: forgotten
  await bg.send({ type: "gqlDropSignal", operationName: "ViewerDropsDashboard", signal: { kind: "openCampaigns", operationName: "ViewerDropsDashboard", snapshot: true, games: [{ id: GAME_ID, name: "Genshin Impact", active: true, endAt: null, accountConnected: true }] }, at: 0 }, 1);
  assert.ok(!bg.local.claimNotLinkedMemo[KEY], "memo cleared once the account is seen linked");
  assert.strictEqual((await bg.send({ type: "claimAsk", key: "other-key" }, 2)).allowed, true);
  assert.strictEqual((await bg.send({ type: "claimAsk", key: KEY }, 2)).allowed, true, "claiming resumes");
  console.log("  OK  unwatched game refused as 'not linked': remembered across sessions, not clicked again, cleared when linked / when the game is added");
}
const logs2 = (bg) => bg.logLines();

async function testAWatchedGameIsStillRetriedEachSession() {
  const clock = makeClock();
  const bg = await makeBackground({ clock, local: { watchList: [{ slug: "genshin-impact", input: "Genshin Impact" }] } });
  await refuseAsNotLinked(bg, clock);
  assert.ok(!bg.local.claimNotLinkedMemo || !bg.local.claimNotLinkedMemo[KEY], "a game on the list is not remembered");
  await newBrowserSession(bg);
  assert.strictEqual((await bg.send({ type: "claimAsk", key: KEY }, 2)).allowed, true, "tried again in the new session, as before");
  console.log("  OK  a game on the watch list keeps the old behaviour (one try per browser session)");
}

async function testAClaimThatWentThroughForgetsTheMemo() {
  const clock = makeClock();
  const bg = await makeBackground({ clock, local: { watchList: [], claimNotLinkedMemo: { [KEY]: { game: "Genshin Impact", slugs: ["genshin-impact"], reward: REWARD, at: 1 } } } });
  await bg.send({ type: "claimResult", key: KEY, ok: true }, 1);
  assert.ok(!bg.local.claimNotLinkedMemo[KEY], "a success clears it");
  console.log("  OK  a claim that went through forgets the memo");
}

async function renderPopup(storage) {
  const dom = new JSDOM(read("popup.html").replace(/<script[^>]*src="[^"]*"[^>]*><\/script>/g, ""), { runScripts: "outside-only", url: "moz-extension://test/popup.html" });
  const w = dom.window;
  const data = { enabled: true, autoWatchEnabled: true, ...storage };
  const pick = (keys) => {
    if (keys == null) return { ...data };
    if (typeof keys === "string") return { [keys]: data[keys] };
    const out = {};
    for (const k of keys) out[k] = data[k];
    return out;
  };
  w.browser = {
    storage: { local: { get: (k) => Promise.resolve(pick(k)), set: () => Promise.resolve() }, session: { get: () => Promise.resolve({}) }, onChanged: { addListener() {} } },
    runtime: { sendMessage: () => Promise.resolve({}), getManifest: () => ({ version: "0.0.0-test" }) },
    tabs: { query: () => Promise.resolve([]), create() {} },
  };
  Object.defineProperty(w.navigator, "language", { value: "en-US" });
  w.eval([read("i18n.js"), read("shared.js"), read("popup.js")].join("\n"));
  await new Promise((r) => setTimeout(r, 60));
  const text = (id) => [...w.document.querySelectorAll(`#${id} .claim-warning`)].map((d) => d.textContent);
  return { notLinked: text("notLinkedWarnings"), reminders: [...w.document.querySelectorAll("#linkReminders li")].map((d) => d.textContent) };
}

async function testThePopupWarnsOnlyForGamesOnTheList() {
  const notLinked = [
    { key: "c1:Gems", game: "Genshin Impact", slugs: ["genshin-impact"], reward: "Gems" },
    { key: "c2:Boots", game: "Rust", slugs: ["rust"], reward: "Boots" },
    { key: "c3:Mystery", game: null, reward: "Mystery" }, // game unknown: not shown (0.6.28)
  ];
  const reminders = [{ key: "c1:Gems", game: "Genshin Impact", slugs: ["genshin-impact"], reward: "Gems" }, { key: "c2:Boots", game: "Rust", slugs: ["rust"], reward: "Boots" }];
  const shown = await renderPopup({ watchList: [{ slug: "rust", input: "Rust" }], claimNotLinked: notLinked, claimLinkReminders: reminders });
  assert.strictEqual(shown.notLinked.length, 1, "Genshin (not on the list) and the unnamed game are not warned about: " + JSON.stringify(shown.notLinked));
  assert.ok(shown.notLinked.some((t) => /Rust - Boots/.test(t)) && !shown.notLinked.some((t) => /Genshin|Mystery/.test(t)));
  assert.strictEqual(shown.reminders.length, 1, "nor reminded: " + JSON.stringify(shown.reminders));
  assert.ok(/Rust/.test(shown.reminders[0]));
  const all = await renderPopup({ watchList: [{ slug: "rust", input: "Rust" }, { slug: "genshin-impact", input: "Genshin Impact" }], claimNotLinked: notLinked, claimLinkReminders: reminders });
  assert.strictEqual(all.notLinked.length, 2, "on the list: shown (the unnamed game still is not)");
  assert.strictEqual(all.reminders.length, 2);
  console.log("  OK  popup: not-linked warnings and reminders only for games on the watch list");
}

(async () => {
  console.log("Running 0.6.27 guard / diagnostics / claim-memo tests (real background.js + content.js + popup.js)...\n");
  try {
    await testClaimedSectionDecidesWhileTheGqlIsStillActive();
    await testAGuardNeverLoopsSilentlyForEver();
    await testAfterTheTimeoutTheClaimedSectionStillConfirms();
    await testASameNamedOldRewardIsNotEnoughWhileATierWasBelow100();
    await testAnOlderRecordWithoutTheFlagIsNeverTreatedAsFull();
    await testDiagnosticsInTheLogAndTheReport();
    await testAnUnwatchedGameRefusedAsNotLinkedIsNotClickedAgainInANewSession();
    await testAWatchedGameIsStillRetriedEachSession();
    await testAClaimThatWentThroughForgetsTheMemo();
    await testThePopupWarnsOnlyForGamesOnTheList();
    console.log("\nALL PASSED");
    process.exit(0);
  } catch (e) {
    console.error("\nFAILED:", e.stack || e.message);
    process.exit(1);
  }
})();
