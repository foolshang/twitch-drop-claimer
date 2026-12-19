/**
 * notice-filter.test.js  (0.6.28)
 *
 * Real use of 0.6.27: the popup showed a long stack of "Twitch - claimed <reward> but your game account isn't
 * linked" reminders for games that are not on the watch list. "Twitch" was not a game name: it is the popup's
 * placeholder for a game nobody could name, and 0.6.27's "hide unwatched games" filter failed OPEN for exactly
 * those (and for the records 0.6.26 left in storage, which have no game slugs at all). Now:
 *   - a notice (not-linked warning / link reminder) is shown only when its game is POSITIVELY matched to an entry on
 *     the watch list (a game slug, or a campaign an entry owns); an unknown game, the campaign owner's name
 *     ("Twitch", "Twitch Gaming") and a game that is not on the list are log-only;
 *   - the records that do not pass are dropped once when the background page loads (and on every Inventory GQL);
 *   - the accepted-but-not-linked reminders are ONE summary line, expandable, with "clear all"; the "claim really
 *     refused, link it to claim" warnings stay separate and prominent;
 *   - a notice whose campaign has ended (endAt) is removed; the Inventory GQL's startAt is stored.
 *
 * Real background.js / popup.js / inject.js (via campaign-matching's extractor test); no browser, no network.
 */

const assert = require("assert");
const { JSDOM } = require("jsdom");
const { SEC, flush, read, makeClock, makeBackground } = require("./claim-harness");

const rec = (key, game, extra = {}) => ({ key, game, slugs: game ? [game.toLowerCase().replace(/\s+/g, "-")] : [], reward: key.split(":")[1], ...extra });
const RUST = { slug: "rust", input: "Rust" };

async function renderPopup(data) {
  const dom = new JSDOM(read("popup.html").replace(/<script[^>]*src="[^"]*"[^>]*><\/script>/g, ""), { runScripts: "outside-only", url: "moz-extension://test/popup.html" });
  const w = dom.window;
  data = { enabled: true, autoWatchEnabled: true, ...data };
  const pick = (keys) => {
    if (keys == null) return { ...data };
    if (typeof keys === "string") return { [keys]: data[keys] };
    const out = {};
    for (const k of keys) out[k] = data[k];
    return out;
  };
  w.browser = {
    storage: { local: { get: (k) => Promise.resolve(pick(k)), set: (o) => { Object.assign(data, o); return Promise.resolve(); } }, session: { get: () => Promise.resolve({}) }, onChanged: { addListener() {} } },
    runtime: { sendMessage: () => Promise.resolve({}), getManifest: () => ({ version: "0.0.0-test" }) },
    tabs: { query: () => Promise.resolve([]), create() {} },
  };
  Object.defineProperty(w.navigator, "language", { value: "en-US" });
  w.eval([read("i18n.js"), read("shared.js"), read("popup.js")].join("\n"));
  await new Promise((r) => setTimeout(r, 60));
  const doc = w.document;
  return {
    w, data,
    refused: [...doc.querySelectorAll("#notLinkedWarnings .claim-warning")].map((d) => d.textContent),
    refusedProminent: [...doc.querySelectorAll("#notLinkedWarnings .claim-warning.must-act")].length,
    summaries: [...doc.querySelectorAll("#linkReminders summary")].map((d) => d.textContent),
    items: [...doc.querySelectorAll("#linkReminders li")].map((d) => d.textContent),
    clear: doc.querySelector("#linkReminders #clearLinkReminders"),
  };
}

async function testOnlyAGameOnTheListIsShown() {
  const reminders = [
    rec("c1:Gems", "Genshin Impact"),                 // known, not on the list
    rec("c2:Elite Hero Badge", null),                  // nobody could name the game (what "Twitch" was)
    rec("c3:Battle Manual", "Twitch", { slugs: ["twitch"] }), // the campaign owner's name, not a game
    rec("c4:Stamina", "Twitch Gaming", { slugs: ["twitch-gaming"] }),
    { key: "c5:Old", game: null, reward: "Old" },     // a record of 0.6.26: no slugs at all
    rec("c6:Boots", "Rust"),                           // on the list
  ];
  const r = await renderPopup({ watchList: [RUST], claimLinkReminders: reminders, claimNotLinked: reminders });
  assert.strictEqual(r.summaries.length, 1, "one summary line: " + JSON.stringify(r.summaries));
  assert.ok(/\b1\b/.test(r.summaries[0]), "it counts only the game on the list: " + r.summaries[0]);
  assert.deepStrictEqual(r.items, ["Rust - Boots"], "and lists only that one");
  assert.deepStrictEqual(r.refused.map((t) => /Rust - Boots/.test(t)), [true], "the refused warnings are filtered the same way: " + JSON.stringify(r.refused));
  assert.ok(![...r.items, ...r.refused, ...r.summaries].some((t) => /\bTwitch\b/.test(t) && !/Twitch's/.test(t)), "no 'Twitch' pseudo-game anywhere");
  console.log("  OK  popup: unknown game / 'Twitch' / not on the list = not shown; a game on the list = shown");
}

async function testACampaignAnEntryOwnsMatchesWhateverTheGameIsCalled() {
  const KEYCAMP = "7a1e0000-0000-4000-8000-000000000001";
  const r = await renderPopup({
    watchList: [{ slug: "channel:streamer", input: "@streamer", pinnedChannel: true, channel: "streamer" }],
    campaignProgress: { "channel:streamer": { campaignIds: [KEYCAMP], claimed: 0, total: 1 } },
    claimLinkReminders: [rec(`${KEYCAMP}:Gloves`, null), rec("other-campaign:Boots", null)],
  });
  assert.deepStrictEqual(r.items, ["Gloves"], "matched by the campaign the entry owns: " + JSON.stringify(r.items));
  console.log("  OK  popup: a notice for a campaign a (pinned) entry owns is shown even without a game name");
}

async function testOneSummaryExpandableAndRefusedStaysProminent() {
  const reminders = [rec("c1:Gem", "Rust"), rec("c2:Badge", "Rust"), rec("c3:Manual", "Rust")];
  const r = await renderPopup({ watchList: [RUST], claimLinkReminders: reminders, claimNotLinked: [rec("c9:Boots", "Rust")] });
  assert.strictEqual(r.summaries.length, 1);
  assert.ok(/3/.test(r.summaries[0]), "N in the summary: " + r.summaries[0]);
  assert.strictEqual(r.items.length, 3, "the list is inside the same element");
  assert.ok(r.w.document.querySelector("#linkReminders details"), "expandable (details/summary)");
  assert.ok(r.clear, "with a clear-all button");
  assert.strictEqual(r.refusedProminent, 1, "the claim that was really refused is its own, prominent warning (must-act)");
  assert.ok(!r.w.document.querySelector("#linkReminders .must-act"), "and the summary is not one");
  console.log("  OK  popup: N reminders = one expandable summary + clear all; the refused warning stays separate and prominent");
}

async function testClearAllIsGoneAndOnlyANewClaimBringsOneBack() {
  const stored = [rec("c1:Gem", "Rust"), rec("c2:Hidden", "Genshin Impact")];
  const r = await renderPopup({ watchList: [RUST], claimLinkReminders: stored });
  assert.strictEqual(r.items.length, 1);
  r.clear.click();
  await flush();
  assert.strictEqual(JSON.stringify(r.data.claimLinkReminders), "[]", "every stored reminder is gone, the hidden ones too");
  const again = await renderPopup(r.data);
  assert.strictEqual(again.summaries.length, 0, "and nothing comes back on the next open");

  // a new accepted claim for a game on the list adds a new one
  const clock = makeClock();
  const bg = await makeBackground({ clock, local: { watchList: [RUST], claimLinkReminders: [] } });
  await bg.send({ type: "claimLinkReminder", key: "c7:New", game: "Rust", reward: "New" }, 1);
  const third = await renderPopup(bg.local);
  assert.deepStrictEqual(third.items, ["Rust - New"], "a new claim shows again");
  console.log("  OK  clear all: reminders gone (also hidden ones), nothing returns until a new claim");
}

async function testStartupDropsWhatDoesNotPassTheFilter() {
  const clock = makeClock();
  const now = clock.now;
  const bg = await makeBackground({
    clock,
    local: {
      watchList: [RUST],
      claimLinkReminders: [
        { key: "c0:Old", game: null, reward: "Old" },          // 0.6.26 leftover: nobody can say whose
        rec("c1:Gems", "Genshin Impact"),
        rec("c2:Badge", "Twitch", { slugs: ["twitch"] }),
        rec("c3:Boots", "Rust"),
        rec("c4:Ended", "Rust", { endAt: now - 1000 }),
        rec("c5:Open", "Rust", { endAt: now + 86_400_000 }),
      ],
    },
  });
  assert.deepStrictEqual(bg.local.claimLinkReminders.map((e) => e.key), ["c3:Boots", "c5:Open"], "only a game on the list whose campaign is open stays: " + JSON.stringify(bg.local.claimLinkReminders));
  assert.ok(bg.logLines().some((l) => /dropped 4 claim notice\(s\)/.test(l)), "logged: " + bg.logLines().slice(-3).join("|"));
  console.log("  OK  startup: records for unlisted / unnamed / owner-named games and ended campaigns are dropped once (logged)");
}

async function testTheOwnersNameIsNeverTheGame() {
  const clock = makeClock();
  const bg = await makeBackground({ clock, local: { watchList: [RUST] } });
  // the campaign's GQL record names the owner as its game; the tab read nothing from the card
  await bg.send({ type: "gqlDropSignal", operationName: "Inventory", at: 0, signal: { kind: "inventoryCampaigns", operationName: "Inventory", campaigns: [{ id: "camp-9", name: "Twitch Gaming Drop", status: "ACTIVE", gameId: "1", gameName: "Twitch Gaming", channels: null, startAt: null, endAt: null }] } }, 1);
  await bg.send({ type: "claimLinkReminder", key: "camp-9:Speedup", game: "Twitch", reward: "Speedup" }, 1);
  const e = bg.local.claimLinkReminders[0];
  assert.strictEqual(e.game, null, "the owner's name is not kept as the game: " + JSON.stringify(e));
  assert.strictEqual(JSON.stringify(e.slugs), "[]", "and gives no slug to match on");
  assert.ok(bg.logLines().some((l) => /Speedup/.test(l) && /game unknown \(campaign in the Inventory GQL: yes, its game "Twitch Gaming"; the page said "Twitch"\).*not shown in the popup/.test(l)), "the log says why: " + bg.logLines().slice(-2).join("|"));
  const r = await renderPopup(bg.local);
  assert.strictEqual(r.summaries.length, 0, "not shown");
  // and a refusal for it is not remembered as 'unwatched' (it cannot be told whose it is)
  await bg.send({ type: "claimNotLinked", key: "camp-9:Speedup", game: "Twitch", reward: "Speedup" }, 1);
  assert.ok(!bg.local.claimNotLinkedMemo || !bg.local.claimNotLinkedMemo["camp-9:Speedup"], "an unknown game is still clicked again next session");
  console.log("  OK  the campaign owner's name ('Twitch', 'Twitch Gaming') is not a game: unknown, hidden, logged with the reason");
}

async function testAnEndedCampaignsNoticeIsRemovedWhenTheGqlSaysSo() {
  const clock = makeClock();
  const bg = await makeBackground({ clock, local: { watchList: [RUST], claimLinkReminders: [rec("camp-1:Boots", "Rust"), rec("camp-2:Hat", "Rust")] } });
  const campaign = (id, endAt) => ({ id, name: id, status: "ACTIVE", gameId: "1", gameName: "Rust", channels: null, startAt: clock.now - 10 * 86_400_000, endAt });
  await bg.send({ type: "gqlDropSignal", operationName: "Inventory", at: 0, signal: { kind: "inventoryCampaigns", operationName: "Inventory", campaigns: [campaign("camp-1", clock.now - 1000), campaign("camp-2", clock.now + 86_400_000)] } }, 1);
  assert.deepStrictEqual(bg.local.claimLinkReminders.map((e) => e.key), ["camp-2:Hat"], "the ended campaign's reminder is removed, the open one stays");
  assert.ok(typeof bg.local.inventoryCampaigns.byId["camp-2"].startAt === "number", "startAt is stored with the campaign");
  console.log("  OK  an ended campaign's notice is removed automatically; startAt is stored");
}

async function testTheInventoryShapeIsLoggedOnceForTheBugReport() {
  const clock = makeClock();
  const bg = await makeBackground({ clock, local: { watchList: [RUST] } });
  const shape = { inventory: ["dropCampaignsInProgress", "gameEventDrops"], claimedList: { count: 3, keys: ["game", "id", "lastAwardedAt", "name", "totalCount"], game: ["id", "name"], lastAwardedAt: "string", totalCount: "number" }, campaign: ["id", "startAt"], startAt: "string", drop: ["id"], benefit: ["id", "name"] };
  const send = () => bg.send({ type: "gqlDropSignal", operationName: "Inventory", at: 0, signal: { kind: "inventoryCampaigns", operationName: "Inventory", campaigns: [], shape } }, 1);
  await send(); await send();
  assert.strictEqual(bg.logLines().filter((l) => /\[inventory shape\]/.test(l) && /gameEventDrops/.test(l)).length, 1, "logged once per change");
  console.log("  OK  the real Inventory response's field names are logged (once) for the next report");
}

(async () => {
  console.log("Running 0.6.28 notice-filter tests (real popup.js + background.js)...\n");
  try {
    await testOnlyAGameOnTheListIsShown();
    await testACampaignAnEntryOwnsMatchesWhateverTheGameIsCalled();
    await testOneSummaryExpandableAndRefusedStaysProminent();
    await testClearAllIsGoneAndOnlyANewClaimBringsOneBack();
    await testStartupDropsWhatDoesNotPassTheFilter();
    await testTheOwnersNameIsNeverTheGame();
    await testAnEndedCampaignsNoticeIsRemovedWhenTheGqlSaysSo();
    await testTheInventoryShapeIsLoggedOnceForTheBugReport();
    console.log("\nALL PASSED");
    process.exit(0);
  } catch (e) {
    console.error("\nFAILED:", e.stack || e.message);
    process.exit(1);
  }
})();
