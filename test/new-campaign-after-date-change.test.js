/**
 * new-campaign-after-date-change.test.js  (0.6.31: a new ROUND of a finished entry)
 *
 * Reported scenario:
 *  1. Path of Exile 2 (start date: the 17th). Every drop of its campaign is claimed -> done.
 *  2. Another game (Rust) is unfinished, so the extension keeps running.
 *  3. The user moves PoE2's start date to the 20th, for a different drop that opens that day.
 *  4. On the 20th the popup said "all claimed" and the new drop was never tracked: campaignProgress is keyed by the
 *     entry, "done" was forever, and a new campaign only gets an Inventory card after minutes accrue - which never
 *     happened, because a done entry is never watched.
 *
 * Fix (option A): setting a start date on a FINISHED entry starts a round when the date is reached; the ids of the
 * campaigns it finished are retired for that entry and ignored before anything is judged (cards, expected ids of the
 * Inventory GQL, the replay of the last scan, earnedDropRewards); same-named rewards of retired campaigns in the Claimed
 * section are no evidence for the new one; the time actually watched without a new campaign is counted and a round that
 * finds nothing in 3 hours WATCHED pauses (waiting, not done) and retries 6 hours later.
 *
 * Real background.js / popup.js / inject.js (vm sandbox / jsdom), real content.js card parsing, fake clock. The popup's
 * "start from" picker writes storage.local.gameWaitUntil; the test fires the REAL storage.onChanged listener for it.
 */
const vm = require("vm");
const assert = require("assert");
const { JSDOM } = require("jsdom");
const { realCard, parseCards, gqlCampaign, pinnedEntry, renderPopupRows, GENERAL, RUST_ID } = require("./campaign-matching.test.js");
const { makeClock, makeBackground, flush, read } = require("./claim-harness");

const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const POE_ID = "29307";
const POE = { input: "Path of Exile 2", slug: "path-of-exile-2" };
const RUST = { input: "Rust", slug: "rust" };
const POE_OLD = { id: "aaaaaaaa-0000-4000-8000-000000000017", name: "PoE 2 1.0 Drops Week 1", channels: null };
const POE_NEW = { id: "bbbbbbbb-0000-4000-8000-000000000020", name: "PoE 2 1.0 Drops Week 2", channels: null };
const gameIdMap = { [RUST_ID]: "Rust", [POE_ID]: "Path of Exile 2" };
const poeGql = (c, status = "ACTIVE") => gqlCampaign(c, { status, gameName: "Path of Exile 2", gameId: POE_ID });
// what inject.js's Inventory extractor makes of a campaign record (the fields background.js reads)
const toSignal = (c) => {
  const drops = c.timeBasedDrops || [];
  const flags = drops.map((d) => (d.self.isClaimed === true ? "T" : "F")).join("");
  return { id: c.id, name: c.name, status: c.status, startAt: Date.parse(c.startAt), endAt: Date.parse(c.endAt), gameId: c.game.id, gameName: c.game.name, channels: c.allow.channels ? c.allow.channels.map((x) => x.name) : null,
    tiers: drops.length, tiersClaimed: flags.split("T").length - 1, allClaimed: drops.length > 0 && !flags.includes("F"), benefits: drops.length, claimFlags: flags };
};
const clone = (x) => (x === undefined ? undefined : JSON.parse(JSON.stringify(x))); // out of the vm's realm, for deepStrictEqual
const earnedOf = (byId) => {
  const byCampaign = {};
  let total = 0;
  for (const [id, names] of Object.entries(byId)) { byCampaign[id] = { n: names.length, names }; total += names.length; }
  return { ok: true, total, edges: total, campaigns: Object.keys(byCampaign).length, newestAt: 1, oldestAt: 0, newestFirst: true, pageInfo: false, byCampaign };
};

async function world({ watchList = [POE, RUST], local = {}, events = null } = {}) {
  const clock = makeClock();
  const day17 = clock.now;
  const bg = await makeBackground({ clock, session: { tdcSessionStarted: 1 }, local: { watchList, gameIdMap, ...local }, events });
  const tabs = [];
  let nextTab = 10;
  vm.runInContext(`
    getOrCreateWatchWindow = async () => ({ id: 100, freshlyCreated: false });
    flashTabToStartPlayback = async () => {};
    createWatchTab = async (o) => { __tabs.push(o.url); return { id: __next.n++ }; };
    browser.tabs.get = async (id) => ({ id, windowId: 100 });
  `, Object.assign(bg.ctx, { __tabs: tabs, __next: { n: nextTab } }));
  Object.assign(bg.local, { enabled: true, autoWatchEnabled: true, tabQuota: 3, openCampaigns: { fetchedAt: clock.now, bySlug: {} } });
  let popup = null;
  const popupWin = () => {
    if (popup) return popup;
    const dom = new JSDOM(read("popup.html").replace(/<script[^>]*src="[^"]*"[^>]*><\/script>/g, ""), { runScripts: "outside-only", url: "moz-extension://test/popup.html" });
    popup = dom.window;
    popup.browser = {
      storage: { local: { get: (k) => bg.ctx.browser.storage.local.get(k), set: (o) => bg.ctx.browser.storage.local.set(o) }, session: { get: () => Promise.resolve({}) }, onChanged: { addListener() {} } },
      runtime: { sendMessage: () => Promise.resolve({}), getManifest: () => ({ version: "0.0.0-test" }) },
      tabs: { query: () => Promise.resolve([]), create() {} },
    };
    Object.defineProperty(popup.navigator, "language", { value: "en-US" });
    popup.eval([read("i18n.js"), read("shared.js"), read("popup.js")].join("\n"));
    return popup;
  };
  const w = {
    clock, bg, tabs, day17,
    gql: (list, earned) => bg.send({ type: "gqlDropSignal", operationName: "Inventory", at: 0, signal: { kind: "inventoryCampaigns", operationName: "Inventory", campaigns: list.map((c) => toSignal(c)), earned: earned || null } }, 1),
    scan: (cards, claimed) => bg.send({ type: "inventoryProgress", campaigns: cards, claimed }, 1),
    tick: async () => { await vm.runInContext("serialized(autoWatchTick)", bg.ctx); await flush(); },
    p: (slug = POE.slug) => clone((bg.local.campaignProgress || {})[slug]),
    round: (slug = POE.slug) => clone((bg.local.roundState || {})[slug]),
    retired: (slug = POE.slug) => clone((bg.local.retiredCampaignIds || {})[slug] || []),
    tab: (slug = POE.slug) => !!bg.local.watchTabs[slug],
    // What the popup's picker does: the REAL popup.js setGameWaitUntil writes the date (and the user's edit record) to the
    // same storage; background.js reacts in storage.onChanged. In an events:"after" world the event is queued and delivered
    // when deliver is true (or by the test), like Firefox; otherwise it is fired here right after the write.
    setStartDate: async (ts, slug = POE.slug, { deliver = true, entry = null } = {}) => {
      const g = entry || (bg.local.watchList || []).find((x) => x.slug === slug) || { slug, input: slug };
      const before = clone({ gameWaitUntil: bg.local.gameWaitUntil, startDateEdit: bg.local.startDateEdit });
      await popupWin().setGameWaitUntil({ slug: g.slug === undefined ? slug : slug, input: g.input }, ts);
      if (!events) {
        await bg.storageChanged({
          gameWaitUntil: { oldValue: before.gameWaitUntil, newValue: clone(bg.local.gameWaitUntil) },
          startDateEdit: { oldValue: before.startDateEdit, newValue: clone(bg.local.startDateEdit) },
        });
      } else if (deliver) await bg.deliverEvents();
      await flush();
    },
    clearStartDate: async (slug = POE.slug) => w.setStartDate(null, slug),
    deliver: async () => { await bg.deliverEvents(); await flush(); },
    cards: (list, claimed = [], wl = watchList) => parseCards({ cards: list, claimed, watchList: wl, gameIdMap }),
    rustCard: (percent = 10) => realCard({ campaign: GENERAL, percent }),
    poeCard: (c, percent) => realCard({ campaign: c, percent, gameId: POE_ID }),
    // one scan of the Inventory page: cards + the Claimed section's names
    page: (cardList, claimedNames = []) => w.scan(w.cards(cardList, claimedNames), claimedNames.map((n) => [n, 1])),
    at: async (t) => { clock.advanceTo(t); await w.tick(); },
  };
  return w;
}

// PoE2's first campaign fully claimed (card 100% + in the Claimed section), Rust still at 10%; its start date is the 17th
async function finishedOnThe17th(w, { claimedNames = [POE_OLD.name] } = {}) {
  w.bg.local.gameWaitUntil = { [POE.slug]: w.day17 };
  await w.gql([poeGql(POE_OLD), gqlCampaign(GENERAL)]);
  await w.page([w.poeCard(POE_OLD, 100), w.rustCard()], claimedNames);
  await w.tick();
  assert.strictEqual(w.p().allComplete, true, "setup: PoE2's first campaign is done");
  assert.ok(!w.tab() && w.tab("rust"), "setup: only Rust is being watched");
}
// the user moves the start date to the 20th; the day itself has come (the new campaign has no card yet)
async function round20th(w) {
  await w.at(w.day17 + 1 * DAY);
  await w.setStartDate(w.day17 + 3 * DAY);
  await w.at(w.day17 + 3 * DAY + MIN);
}
const summary = (w, slug) => { const p = w.p(slug); return p ? `allComplete=${!!p.allComplete} expired=${!!p.expired} ${p.claimed}/${p.total} ids=${JSON.stringify((p.campaignIds || []).map((x) => x.slice(-2)))}` : "(no progress)"; };

// a card with several tiers (name + percent each), like PoE2's Week 2: a watch reward and a subscription reward
function multiTierCard({ campaign, tiers, gameId }) {
  const parts = tiers.map((t) => realCard({ campaign: { ...campaign, name: t.name }, percent: t.percent, gameId }));
  const first = parts[0];
  const a = first.indexOf('<div class="tier">');
  const b = first.indexOf("<div></div><div></div>");
  const tierHtml = parts.map((h) => h.slice(h.indexOf('<div class="tier">'), h.indexOf("<div></div><div></div>"))).join("");
  return first.slice(0, a) + tierHtml + first.slice(b);
}

// ======================================================================================
async function testNewCampaignAfterDateChange() { // the reported scenario (failed on 0.6.30)
  const w = await world();
  await finishedOnThe17th(w);
  await w.at(w.day17 + 1 * DAY);
  await w.setStartDate(w.day17 + 3 * DAY);
  assert.strictEqual(w.p().allComplete, true, "before the 20th the finished verdict stands (the row says 'waits until')");
  assert.strictEqual(w.bg.local.watchPhase, "watching", "Rust keeps the extension running");
  await w.at(w.day17 + 3 * DAY + MIN);
  assert.strictEqual(!!(w.p() && w.p().allComplete), false, `after the 20th the entry must NOT say "all claimed" (${summary(w)})`);
  assert.ok(w.tab(), `after the 20th PoE2 gets a watch tab so the new drop can start accruing (tabs: ${JSON.stringify(w.bg.local.watchTabs)})`);
  assert.deepStrictEqual(w.retired(), [POE_OLD.id], "the finished campaign is retired");
  assert.strictEqual(w.round().phase, "searching");
  console.log("  OK  reported scenario: finished game, start date moved to the 20th -> watched again on the 20th, nothing 'all claimed'");
}

async function testRetiredCampaignIsIgnoredEverywhere() { // 3a, 3b, 3d + item 4
  // 3a: the old campaign's 100% card is still on the Inventory page
  let w = await world();
  await finishedOnThe17th(w);
  await round20th(w);
  await w.page([w.poeCard(POE_OLD, 100), w.rustCard()], [POE_OLD.name]);
  assert.ok(!w.p(), `3a: the old 100% card does not mark the entry done again (${summary(w)})`);
  assert.ok(w.tab(), "3a: and the entry is still being watched");
  // ...and the new campaign's card, next to the old one, is what the entry shows
  await w.gql([poeGql(POE_OLD), poeGql(POE_NEW), gqlCampaign(GENERAL)]);
  await w.page([w.poeCard(POE_OLD, 100), w.poeCard(POE_NEW, 0), w.rustCard()], [POE_OLD.name]);
  assert.deepStrictEqual([w.p().claimed, w.p().total, !!w.p().allComplete], [0, 1, false], `3a: the new card alone counts (${summary(w)})`);
  assert.deepStrictEqual(w.p().campaignIds, [POE_NEW.id], "3a: the old card is not in the record");
  assert.strictEqual(w.round().phase, "found", "the round knows the new campaign showed up");
  console.log("  OK  3a: the retired campaign's 100% card still on the page is ignored; the new card alone is what counts");

  // 3b: the old campaign is still ACTIVE in the Inventory GQL (every tier claimed), its card gone from the page, a new
  // campaign complete: the 'covered' rule must not ask for a card of the retired id
  w = await world();
  await finishedOnThe17th(w);
  await round20th(w);
  const oldDone = poeGql(POE_OLD);
  oldDone.timeBasedDrops[0].self.isClaimed = true;
  await w.gql([oldDone, poeGql(POE_NEW), gqlCampaign(GENERAL)]);
  await w.page([w.poeCard(POE_NEW, 100), w.rustCard()], [POE_OLD.name, POE_NEW.name]);
  assert.strictEqual(w.p().allComplete, true, `3b: the new campaign is done although the retired one is still listed ACTIVE without a card (${summary(w)})`);
  console.log("  OK  3b: a retired campaign still ACTIVE in the Inventory GQL does not hold the new one back (expected ids)");

  // 3d: a late scan / GQL replay right after the round starts
  w = await world();
  await finishedOnThe17th(w);
  await w.at(w.day17 + 2 * MIN); // within 5 minutes of the last scan: lastInventoryCards would be replayed
  await w.setStartDate(w.day17 + MIN); // a past date on a finished entry: the round starts now
  assert.ok(!w.p(), "3d: the round started at once");
  await w.gql([poeGql(OLD_ACTIVE()), gqlCampaign(GENERAL)]); // any Inventory GQL replays the stale scan (old 100% card)
  assert.ok(!w.p(), `3d: the replay of the stale scan does not bring the old verdict back (${summary(w)})`);
  console.log("  OK  3d: a late Inventory GQL replaying the stale scan does not revive the old verdict");

  // item 4: earnedDropRewards lists the retired campaign as claimed - it is not the new campaign's count
  w = await world();
  await finishedOnThe17th(w);
  await round20th(w);
  await w.gql([poeGql(POE_OLD), poeGql(POE_NEW), gqlCampaign(GENERAL)], earnedOf({ [POE_OLD.id]: [POE_OLD.name], "zzz-other": ["x"] }));
  await w.page([w.poeCard(POE_OLD, 100), w.poeCard(POE_NEW, 0), w.rustCard()], [POE_OLD.name]);
  assert.deepStrictEqual([w.p().claimed, w.p().total, !!w.p().allComplete], [0, 1, false], `item 4: earnedDropRewards of the retired campaign is not the new one's count (${summary(w)})`);
  console.log("  OK  item 4: earnedDropRewards of a retired campaign does not count for the new one");
}
const OLD_ACTIVE = () => POE_OLD;

async function testSameNamedRewardsAreNoEvidence() { // 3c + item 6
  const NEWSAME = { ...POE_NEW, name: POE_OLD.name };
  // the card vanishes (campaign left "In Progress") while the Claimed section holds only the OLD same-named reward
  let w = await world();
  await finishedOnThe17th(w);
  await round20th(w);
  await w.gql([poeGql(NEWSAME), gqlCampaign(GENERAL)]);
  await w.page([w.poeCard(NEWSAME, 50), w.rustCard()], [POE_OLD.name]);
  assert.deepStrictEqual([w.p().claimed, w.p().allComplete], [0, false], "the new card at 50%");
  await w.gql([gqlCampaign(GENERAL)]);
  for (let i = 0; i < 3; i++) await w.page([w.rustCard()], [POE_OLD.name]);
  await w.at(w.clock.now + 2 * HOUR); // far past the 30 min 'inferred done' timeout
  await w.page([w.rustCard()], [POE_OLD.name]);
  assert.ok(w.p() && !w.p().allComplete && w.p().probablyDone, `3c: a same-named reward of the retired campaign never confirms the new one, not even by the 30 min inference (${summary(w)})`);
  // the real claim of the new campaign adds a second copy to the Claimed section: now it is evidence
  await w.page([w.rustCard()], [POE_OLD.name, POE_OLD.name].slice(0, 1));
  const two = w.cards([w.rustCard()], [POE_OLD.name]);
  await w.scan(two, [[POE_OLD.name, 2]]);
  assert.strictEqual(w.p().allComplete, true, `...a second copy in the Claimed section IS (${summary(w)})`);
  console.log("  OK  3c / item 6: a same-named reward of a retired campaign is no claim of the new one; a newer copy is");

  // the card itself at 100% with a pending claim (not in Claimed yet) next to the old same-named reward: not claimed
  w = await world();
  await finishedOnThe17th(w);
  await round20th(w);
  await w.gql([poeGql(NEWSAME), gqlCampaign(GENERAL)]);
  await w.page([w.poeCard(NEWSAME, 100), w.rustCard()], [POE_OLD.name]);
  assert.deepStrictEqual([w.p().claimed, !!w.p().allComplete], [0, false], `a 100% bar whose reward name is only the old campaign's is not claimed yet (${summary(w)})`);
  console.log("  OK  item 6: card level - a full bar plus the OLD same-named reward in Claimed is not a claim");

  // names of a retired campaign that cannot be told: the Claimed section is not used at all, evidence must be tied to an id
  w = await world();
  await finishedOnThe17th(w);
  w.bg.local.campaignProgress[POE.slug] = { ...w.p(), tierNames: [], unnamedTiers: 1 }; // the finished record knew no reward name
  await round20th(w);
  assert.strictEqual(w.round().namesUnknown, true);
  await w.gql([poeGql(POE_NEW), gqlCampaign(GENERAL)]);
  await w.page([w.poeCard(POE_NEW, 100), w.rustCard()], [POE_NEW.name]);
  assert.ok(!w.p().allComplete, "no id-tied evidence and the retired names unknown: not called done");
  const done = poeGql(POE_NEW);
  done.timeBasedDrops[0].self.isClaimed = true;
  await w.gql([done, gqlCampaign(GENERAL)]); // the Inventory GQL says every tier of THIS campaign is claimed: tied to the id
  assert.strictEqual(w.p().allComplete, true, "...the GQL's isClaimed of the new campaign's id decides");
  console.log("  OK  item 6: when the retired names are unknown only id-tied evidence (GQL isClaimed / earnedDropRewards) can finish it");
}

async function testOnlyReallyFinishedCampaignsAreRetired() { // item 3: Pet claimed, Portal not
  const W2 = { id: "cccccccc-0000-4000-8000-000000000002", name: "PoE 2 1.0 Drops Week 2", channels: null };
  const PORTAL = "Bell Shrine Portal";
  const PET = "Corruption Harvester Pet";
  const w = await world();
  w.bg.local.gameWaitUntil = { [POE.slug]: w.day17 };
  const g = poeGql(W2);
  g.timeBasedDrops = [
    { id: "d1", name: PORTAL, requiredMinutesWatched: 180, self: { currentMinutesWatched: 60, isClaimed: false } },
    { id: "d2", name: PET, requiredMinutesWatched: 0, requiredSubs: 2, self: { currentMinutesWatched: 0, isClaimed: true } },
  ];
  await w.gql([g, gqlCampaign(GENERAL)], earnedOf({ [W2.id]: [PET] })); // earnedDropRewards lists the Pet
  await w.page([multiTierCard({ campaign: W2, gameId: POE_ID, tiers: [{ name: PORTAL, percent: 33 }, { name: PET, percent: 100 }] }), w.rustCard()], [PET]);
  await w.tick();
  const before = JSON.stringify(w.p());
  assert.strictEqual(!!w.p().allComplete, false, `setup: Week 2 is partly claimed (${summary(w)})`);
  assert.ok(w.tab(), "setup: and it is watched");
  await w.at(w.day17 + 1 * DAY);
  await w.setStartDate(w.day17 + 2 * DAY); // the user sets a date on an entry that is NOT finished
  await w.at(w.day17 + 2 * DAY + MIN);
  assert.deepStrictEqual(w.retired(), [], "nothing is retired: partly claimed, and an item in earnedDropRewards is not a verdict");
  assert.ok(!w.round() || !w.round().phase, "no round");
  assert.strictEqual(w.p().campaignIds[0], W2.id, "its progress is kept");
  assert.strictEqual(JSON.stringify({ ...w.p(), updatedAt: 0, missingScans: 0 }), JSON.stringify({ ...JSON.parse(before), updatedAt: 0, missingScans: 0 }), "...unchanged");
  assert.ok(w.tab(), "and it is still watched after the date");
  console.log("  OK  item 3 / 7: Pet claimed, Portal not -> Week 2 is not retired, keeps its progress and is still watched");
}

async function testFinishedWhileWaiting() { // item 2
  const w = await world();
  w.bg.local.gameWaitUntil = { [POE.slug]: w.day17 + 5 * DAY }; // a future gate on an unfinished entry (the user watches by hand)
  await w.gql([poeGql(POE_OLD), gqlCampaign(GENERAL)]);
  await w.page([w.poeCard(POE_OLD, 60), w.rustCard()], []);
  await w.tick();
  assert.ok(!w.round() || !w.round().scheduledFor, "an unfinished entry: no round scheduled");
  assert.ok(!w.tab(), "waiting for the date: no tab");
  await w.at(w.day17 + 1 * DAY);
  await w.page([w.poeCard(POE_OLD, 100), w.rustCard()], [POE_OLD.name]); // finished by hand while it waits
  await w.tick();
  assert.strictEqual(w.p().allComplete, true);
  assert.strictEqual(w.round().scheduledFor, w.day17 + 5 * DAY, "finished while waiting: a round is scheduled for the date");
  assert.deepStrictEqual(w.retired(), [], "...nothing is retired before the date");
  await w.at(w.day17 + 5 * DAY + MIN);
  assert.deepStrictEqual(w.retired(), [POE_OLD.id], "retired by the verdict AT the date");
  assert.ok(!w.p() && w.tab(), "the entry starts a round at the date");
  console.log("  OK  item 2: a campaign that finishes while the entry waits is retired when the date is reached");
}

async function testFinishedRecordWithoutCampaignIds() { // item 5
  const noId = (html) => html.replace(/href="\/drops\/campaigns\?dropID=[^"]*"/, 'href="/drops/campaigns"');
  const w = await world();
  w.bg.local.gameWaitUntil = { [POE.slug]: w.day17 };
  const oldCard = noId(w.poeCard(POE_OLD, 100));
  await w.page([oldCard, w.rustCard()], [POE_OLD.name]);
  await w.tick();
  assert.strictEqual(w.p().allComplete, true, "setup: a finished record whose card has no campaign id");
  assert.deepStrictEqual(w.p().campaignIds, [], "no ids");
  await round20th(w);
  assert.strictEqual(w.round().phase, "searching");
  assert.deepStrictEqual(w.retired(), [], "no id to retire");
  assert.ok(w.round().fp, "its fingerprint (reward names, tier count, end date) is kept instead");
  await w.page([oldCard, w.rustCard()], [POE_OLD.name]);
  assert.ok(!w.p(), `the old id-less card, still complete, does not mark the entry done again (${summary(w)})`);
  // a new campaign with the SAME rewards that is not complete is a new campaign, not the old card
  await w.page([noId(w.poeCard(POE_OLD, 20)), w.rustCard()], [POE_OLD.name]);
  assert.deepStrictEqual([w.p().claimed, w.p().total, !!w.p().allComplete], [0, 1, false], `a not-yet-complete card is accepted even with the old reward names (${summary(w)})`);
  console.log("  OK  item 5: a finished record without campaign ids starts a round; its old card is recognised by fingerprint while complete");
}

async function testDateRules() { // item 7
  // partly done: the date changes, progress is kept
  let w = await world();
  w.bg.local.gameWaitUntil = { [POE.slug]: w.day17 };
  await w.gql([poeGql(POE_OLD), gqlCampaign(GENERAL)]);
  await w.page([w.poeCard(POE_OLD, 60), w.rustCard()], []);
  const before = { ...w.p() };
  await w.at(w.day17 + DAY);
  await w.setStartDate(w.day17 + 3 * DAY);
  assert.deepStrictEqual([w.p().claimed, w.p().total, w.p().campaignIds], [before.claimed, before.total, before.campaignIds], "partly done: progress kept when the date changes");
  console.log("  OK  item 7: a partly done entry keeps its progress when its date changes");

  // clearing the date before it is reached cancels the round and restores the finished state
  w = await world();
  await finishedOnThe17th(w);
  await w.at(w.day17 + DAY);
  await w.setStartDate(w.day17 + 3 * DAY);
  await w.tick();
  assert.strictEqual(w.round().scheduledFor, w.day17 + 3 * DAY, "scheduled");
  await w.clearStartDate();
  await w.tick();
  assert.strictEqual(!!(w.round() && w.round().scheduledFor), false, "cancelled");
  assert.strictEqual(w.p().allComplete, true, "the finished state stands");
  assert.deepStrictEqual(w.retired(), [], "nothing was retired");
  await w.at(w.day17 + 4 * DAY);
  assert.ok(!w.tab() && w.p().allComplete, "the entry stays done after the (cleared) date");
  console.log("  OK  item 7: clearing the date before it is reached cancels the round, the finished state is restored");

  // the date moved again before it was reached: the round follows the new date
  w = await world();
  await finishedOnThe17th(w);
  await w.at(w.day17 + DAY);
  await w.setStartDate(w.day17 + 3 * DAY);
  await w.tick();
  await w.setStartDate(w.day17 + 6 * DAY);
  await w.at(w.day17 + 4 * DAY);
  assert.ok(w.p() && w.p().allComplete && !w.tab(), "not at the old date");
  await w.at(w.day17 + 6 * DAY + MIN);
  assert.ok(!w.p() && w.tab(), "at the new date");

  // a past date on a finished entry starts a round now
  w = await world();
  await finishedOnThe17th(w);
  await w.at(w.day17 + 2 * DAY);
  await w.setStartDate(w.day17 + DAY); // yesterday
  assert.ok(!w.p() && w.tab() && w.round().phase === "searching", `a past date on a finished entry starts a round now (${summary(w)})`);
  assert.deepStrictEqual(w.retired(), [POE_OLD.id]);
  console.log("  OK  item 7: a moved date follows; a past date on a finished entry starts a round now");

  // expired counts as finished too
  w = await world();
  w.bg.local.gameWaitUntil = { [POE.slug]: w.day17 };
  await w.gql([poeGql(POE_OLD, "EXPIRED"), gqlCampaign(GENERAL)]);
  await w.page([w.poeCard(POE_OLD, 40), w.rustCard()], []);
  await w.tick();
  assert.strictEqual(w.p().expired, true, "setup: expired");
  await round20th(w);
  assert.ok(!w.p() && w.tab(), "an expired entry starts a round too");
  assert.deepStrictEqual(w.retired(), [POE_OLD.id]);
  console.log("  OK  item 1: an expired entry starts a round as well");
}

async function testNoNewCampaignWaitsAndRetries() { // item 8
  const w = await world({ watchList: [POE] }); // ONLY PoE2: nothing else keeps the extension running
  w.bg.local.autoOffEnabled = true;
  w.bg.local.enabledSince = 0;
  await finishedOnThe17th2(w);
  assert.strictEqual(w.bg.local.watchPhase, "all-done", "setup: the only entry is finished -> all-done (and auto-off)");
  assert.strictEqual(w.bg.local.enabled, false);
  // the user switches the extension back on (the scheduler has nothing to do until a date is set)
  w.bg.local.enabled = true;
  w.bg.local.enabledSince = w.clock.now;
  w.bg.local.watchPhase = "idle";
  w.clock.advanceTo(w.day17 + DAY);
  await w.setStartDate(w.day17 + 3 * DAY);
  assert.strictEqual(w.bg.local.enabled, true, "a date in the future = waiting, not done");
  await w.at(w.day17 + 3 * DAY + MIN);
  assert.ok(w.tab() && w.round().phase === "searching");
  const t0 = w.clock.now;

  // wall-clock is not watch time: the PC was off for 10 hours (one huge gap between two scheduler runs)
  await w.at(t0 + 10 * HOUR);
  assert.strictEqual(w.round().phase, "searching", "10 hours with the PC off are not 10 hours of watching");
  assert.ok(w.round().watchedMs < 10 * MIN, `watched ${w.round().watchedMs} ms`);

  // 3 hours really watched (a scheduler run every minute)
  let guard = 0;
  while (w.round().phase === "searching" && guard++ < 400) {
    await w.page([], []); // the Inventory is being read (only then does the time count)
    await w.at(w.clock.now + MIN);
  }
  assert.strictEqual(w.round().phase, "no-new", `after 3 h watched with no new campaign the round pauses (watched ${Math.round(w.round().watchedMs / MIN)} min, ${guard} runs)`);
  assert.ok(guard >= 170 && guard <= 190, `about 180 one-minute runs, not fewer (${guard})`);
  assert.ok(!w.tab(), "it stops watching");
  assert.notStrictEqual(w.bg.local.watchPhase, "all-done", "waiting is not done: no finishAllDone");
  assert.strictEqual(w.bg.local.enabled, true, "and no auto-off");
  assert.strictEqual(w.round().retryAt, w.clock.now + 6 * HOUR);
  // ...also not later, when the backstop alarm runs
  await vm.runInContext("checkAutoOff()", w.bg.ctx);
  assert.strictEqual(w.bg.local.enabled, true, "the auto-off backstop leaves it alone");
  // the popup: "no new campaign found", with the retry time
  const rows = await renderPopupRows({ watchList: [POE], campaignProgress: w.bg.local.campaignProgress, roundState: { [POE.slug]: { ...w.round(), retryAt: Date.now() + HOUR } } /* the popup reads the real clock, the test's is fake */, gameWaitUntil: {}, watchTabs: {}, uiLang: "en" });
  assert.strictEqual(rows[0].badge, "no new campaign found", JSON.stringify(rows));
  // retry 6 hours later (wall-clock), with a fresh budget
  await w.at(w.clock.now + 6 * HOUR + MIN);
  assert.strictEqual(w.round().phase, "searching", "retried after 6 hours");
  assert.ok(w.tab(), "and watching again");
  assert.strictEqual(w.round().watchedMs, 0);
  // and when the new campaign shows up, the round is over
  await w.gql([poeGql(POE_OLD), poeGql(POE_NEW)]);
  await w.page([w.poeCard(POE_NEW, 0)], [POE_OLD.name]);
  assert.strictEqual(w.round().phase, "found");
  assert.strictEqual(w.p().total, 1);
  console.log("  OK  item 8: 3 h watched (not wall-clock) -> pauses as waiting (no all-done / auto-off), retries after 6 h, ends when the card shows up");
}
async function finishedOnThe17th2(w) { // the single-entry list: PoE2 alone
  w.bg.local.gameWaitUntil = { [POE.slug]: w.day17 };
  await w.gql([poeGql(POE_OLD)]);
  await w.page([w.poeCard(POE_OLD, 100)], [POE_OLD.name]);
  await w.tick();
  assert.strictEqual(w.p().allComplete, true);
}

async function testPopupBeforeTheNewCard() { // item 9, all 9 languages
  const { I18N, I18N_LANGS } = require("../i18n.js");
  const langs = (I18N_LANGS || Object.keys(I18N)).map((l) => (typeof l === "string" ? l : l.code));
  assert.strictEqual(langs.length, 9);
  const finished = { allComplete: true, claimed: 1, total: 1, campaignIds: [POE_OLD.id] };
  const base = { watchList: [POE], watchTabs: { [POE.slug]: 5 } };
  for (const lang of langs) {
    const en = I18N[lang];
    // the round is searching, the old verdict gone
    let rows = await renderPopupRows({ ...base, uiLang: lang, campaignProgress: {}, roundState: { [POE.slug]: { phase: "searching" } } });
    assert.strictEqual(rows[0].badge, en.badge_new_round, `${lang}: waiting for the new campaign (${rows[0].badge})`);
    assert.notStrictEqual(rows[0].badge, en.badge_all_claimed);
    assert.ok(!rows[0].details.join(" ").includes("1/1"), `${lang}: no old count`);
    // the date is reached but the scheduler has not run yet: still never "all claimed"
    rows = await renderPopupRows({ ...base, uiLang: lang, campaignProgress: { [POE.slug]: finished }, roundState: { [POE.slug]: { scheduledFor: Date.now() - 1000 } } });
    assert.strictEqual(rows[0].badge, en.badge_new_round, `${lang}: date reached, record not yet cleared (${rows[0].badge})`);
    assert.ok(!rows[0].details.join(" ").includes("1/1"));
    // gave up for a while
    rows = await renderPopupRows({ ...base, uiLang: lang, campaignProgress: {}, roundState: { [POE.slug]: { phase: "no-new", retryAt: Date.now() + HOUR } } });
    assert.strictEqual(rows[0].badge, en.badge_no_new_campaign, `${lang}: no new campaign found (${rows[0].badge})`);
    // scheduled in the future: still the old verdict and "waits until"
    rows = await renderPopupRows({ ...base, uiLang: lang, campaignProgress: { [POE.slug]: finished }, gameWaitUntil: { [POE.slug]: Date.now() + DAY }, roundState: { [POE.slug]: { scheduledFor: Date.now() + DAY } } });
    assert.ok(rows[0].badge.length > 0 && rows[0].badge !== en.badge_all_claimed, `${lang}: while the date is ahead the row says it waits (${rows[0].badge})`);
  }
  console.log("  OK  item 9: popup before the new card: 'waiting for the new campaign' / 'no new campaign found', never 'all claimed' or the old count - 9 languages");
}

async function testRenameRemovalRestartPinned() { // item 10
  // slug rename: the round and the retired ids move with the entry
  let w = await world();
  await finishedOnThe17th(w);
  await round20th(w);
  const rec = { ...w.round() };
  w.bg.local.watchList = [{ ...POE, slug: "bad-poe-slug" }, RUST];
  w.bg.local.roundState = { "bad-poe-slug": rec };
  w.bg.local.retiredCampaignIds = { "bad-poe-slug": [POE_OLD.id] };
  w.bg.local.campaignProgress = {};
  await vm.runInContext(`applyResolvedSlug("bad-poe-slug", "path-of-exile-2")`, w.bg.ctx);
  assert.deepStrictEqual(w.retired("path-of-exile-2"), [POE_OLD.id], "retired ids follow the rename");
  assert.strictEqual(w.round("path-of-exile-2").phase, "searching");
  assert.ok(!w.bg.local.roundState["bad-poe-slug"] && !w.bg.local.retiredCampaignIds["bad-poe-slug"], "nothing left under the old key");
  console.log("  OK  item 10: a slug rename keeps the round and the retired ids");

  // removal from the list cleans up
  w = await world();
  await finishedOnThe17th(w);
  await round20th(w);
  assert.ok(w.round() && w.retired().length === 1);
  const newList = [RUST];
  w.bg.local.watchList = newList;
  await w.bg.storageChanged({ watchList: { oldValue: [POE, RUST], newValue: newList } });
  assert.ok(!w.bg.local.roundState[POE.slug] && !w.bg.local.retiredCampaignIds[POE.slug], "round + retired ids are cleaned up with the entry");
  console.log("  OK  item 10: removing the entry from the list cleans up its round and retired ids");

  // browser restart: the round and what was watched survive; the old campaign stays retired
  w = await world();
  await finishedOnThe17th(w);
  await round20th(w);
  for (let i = 0; i < 30; i++) { await w.page([], []); await w.at(w.clock.now + MIN); }
  const kept = { roundState: JSON.parse(JSON.stringify(w.bg.local.roundState)), retiredCampaignIds: JSON.parse(JSON.stringify(w.bg.local.retiredCampaignIds)), campaignProgress: JSON.parse(JSON.stringify(w.bg.local.campaignProgress || {})), gameWaitUntil: { ...w.bg.local.gameWaitUntil }, watchList: [POE, RUST], gameIdMap };
  const watched = kept.roundState[POE.slug].watchedMs;
  assert.ok(watched >= 25 * MIN, `setup: ${Math.round(watched / MIN)} min watched`);
  const clock = w.clock;
  const bg2 = await makeBackground({ clock, session: {}, local: kept }); // a NEW browser session: tabs are forgotten, storage is not
  vm.runInContext(`
    getOrCreateWatchWindow = async () => ({ id: 100, freshlyCreated: false });
    createWatchTab = async (o) => ({ id: 77 });
    browser.tabs.get = async (id) => ({ id, windowId: 100 });
  `, bg2.ctx);
  Object.assign(bg2.local, { enabled: true, autoWatchEnabled: true, openCampaigns: { fetchedAt: clock.now, bySlug: {} } });
  clock.advanceTo(clock.now + 2 * HOUR); // the browser was closed for 2 hours
  await vm.runInContext("serialized(autoWatchTick)", bg2.ctx);
  await flush();
  assert.deepStrictEqual(bg2.local.retiredCampaignIds[POE.slug], [POE_OLD.id], "restart: still retired");
  assert.strictEqual(bg2.local.roundState[POE.slug].phase, "searching");
  assert.ok(bg2.local.roundState[POE.slug].watchedMs - watched < 6 * MIN, "restart: the 2 hours with the browser closed were not counted");
  assert.ok(!(bg2.local.campaignProgress || {})[POE.slug], "restart: no old verdict");
  assert.ok(bg2.local.watchTabs[POE.slug], "restart: watched again");
  console.log("  OK  item 10: a browser restart keeps the round, the retired ids and the watched time (the closed hours do not count)");
}

async function testPinnedChannel() { // item 10, pinned @channel (tested, not only read)
  const CH = "streamerone";
  const A = { id: "dddddddd-0000-4000-8000-00000000000a", name: "Streamer Week A", channels: [CH] };
  const B = { id: "eeeeeeee-0000-4000-8000-00000000000b", name: "Streamer Week B", channels: [CH] };
  const pin = pinnedEntry(CH, { gameSlug: "rust", pinnedGameName: "Rust" });
  const w = await world({ watchList: [pin, RUST] });
  const pk = pin.slug;
  const cardsOf = (list, claimed) => parseCards({ cards: list, claimed, watchList: [pin, RUST], gameIdMap });
  const page = (list, claimed = []) => w.scan(cardsOf(list, claimed), claimed.map((n) => [n, 1]));
  w.bg.local.pinnedLive = {};
  w.bg.local.gameWaitUntil = { [pk]: w.day17 };
  await w.gql([gqlCampaign(A), gqlCampaign(GENERAL)]);
  await page([realCard({ campaign: A, percent: 100 }), w.rustCard()], [A.name]);
  await w.tick();
  assert.strictEqual(w.p(pk).allComplete, true, "setup: the pinned entry finished its campaign");
  await w.at(w.day17 + DAY);
  await w.setStartDate(w.day17 + 3 * DAY, pk);
  await w.at(w.day17 + 3 * DAY + MIN);
  assert.deepStrictEqual(w.retired(pk), [A.id], "pinned: the finished campaign is retired");
  assert.ok(!w.p(pk), "pinned: no old verdict");
  assert.ok(w.tab(pk), `pinned: its channel tab is open again (${JSON.stringify(w.tabs)})`);
  await page([realCard({ campaign: A, percent: 100 }), w.rustCard()], [A.name]);
  assert.ok(!w.p(pk), "pinned: the old campaign's card is ignored");
  await w.gql([gqlCampaign(A), gqlCampaign(B), gqlCampaign(GENERAL)]);
  await page([realCard({ campaign: A, percent: 100 }), realCard({ campaign: B, percent: 5 }), w.rustCard()], [A.name]);
  assert.deepStrictEqual([w.p(pk).campaignIds, !!w.p(pk).allComplete], [[B.id], false], `pinned: the new campaign's card (${summary(w, pk)})`);
  assert.strictEqual(w.round(pk).phase, "found");
  console.log("  OK  item 10: a pinned @channel entry: date on a finished entry -> round, old card ignored, new campaign picked up");
}

// ======================================================================================
// Review round 2 (0.6.31): three reproduced problems + the retry length
// ======================================================================================

// 1. the start date is set while the extension is OFF (auto-off switches it off when everything is done)
async function testStartDateWhileTheExtensionIsOff() {
  for (const off of [{ enabled: false }, { autoWatchEnabled: false }]) {
    const label = Object.keys(off)[0];
    // set a future date while off, the date passes, switch on
    let w = await world({ watchList: [POE] });
    await finishedOnThe17th2(w);
    Object.assign(w.bg.local, off);
    w.clock.advanceTo(w.day17 + DAY);
    await w.setStartDate(w.day17 + 3 * DAY);
    assert.strictEqual(w.round() && w.round().scheduledFor, w.day17 + 3 * DAY, `${label}=false: the round is scheduled although the scheduler is off`);
    w.clock.advanceTo(w.day17 + 3 * DAY + MIN);
    await w.tick(); // off: does nothing
    assert.strictEqual(w.p().allComplete, true, "still off: the record is untouched");
    const rows = await renderPopupRows({ watchList: [POE], campaignProgress: { [POE.slug]: w.p() }, roundState: { [POE.slug]: { ...w.round(), scheduledFor: Date.now() - 1000 } }, gameWaitUntil: { [POE.slug]: Date.now() - 1000 }, watchTabs: {}, uiLang: "en", ...off });
    assert.strictEqual(rows[0].badge, "waiting for the new campaign", `${label}=false: the popup never says 'all claimed' once the date has passed (${rows[0].badge})`);
    Object.assign(w.bg.local, { enabled: true, autoWatchEnabled: true });
    await w.tick();
    assert.ok(!w.p() && w.tab() && w.round().phase === "searching", `${label}: switched on after the date -> the round starts (${summary(w)})`);
    assert.deepStrictEqual(w.retired(), [POE_OLD.id]);

    // moved while off: follows the new date; cleared while off: cancelled
    w = await world({ watchList: [POE] });
    await finishedOnThe17th2(w);
    Object.assign(w.bg.local, off);
    w.clock.advanceTo(w.day17 + DAY);
    await w.setStartDate(w.day17 + 3 * DAY);
    await w.setStartDate(w.day17 + 6 * DAY);
    assert.strictEqual(w.round().scheduledFor, w.day17 + 6 * DAY, "moved while off");
    w.clock.advanceTo(w.day17 + 4 * DAY);
    Object.assign(w.bg.local, { enabled: true, autoWatchEnabled: true });
    await w.tick();
    assert.ok(w.p() && w.p().allComplete && !w.tab(), "switched on before the NEW date: still finished, not watched");
    Object.assign(w.bg.local, off);
    await w.clearStartDate();
    assert.ok(!w.round().scheduledFor, "cleared while off: cancelled");
    w.clock.advanceTo(w.day17 + 7 * DAY);
    Object.assign(w.bg.local, { enabled: true, autoWatchEnabled: true });
    await w.tick();
    assert.ok(w.p() && w.p().allComplete && !w.tab() && w.retired().length === 0, "cancelled: the finished state stands after the old date");

    // a browser restart between setting the date and switching on
    w = await world({ watchList: [POE] });
    await finishedOnThe17th2(w);
    Object.assign(w.bg.local, off);
    w.clock.advanceTo(w.day17 + DAY);
    await w.setStartDate(w.day17 + 3 * DAY);
    const kept = JSON.parse(JSON.stringify({ ...w.bg.local, ...off }));
    w.clock.advanceTo(w.day17 + 5 * DAY);
    const bg2 = await makeBackground({ clock: w.clock, session: {}, local: kept });
    vm.runInContext(`getOrCreateWatchWindow = async () => ({ id: 100, freshlyCreated: false }); createWatchTab = async () => ({ id: 77 }); browser.tabs.get = async (id) => ({ id, windowId: 100 });`, bg2.ctx);
    Object.assign(bg2.local, { enabled: true, autoWatchEnabled: true, openCampaigns: { fetchedAt: w.clock.now, bySlug: {} } });
    await vm.runInContext("serialized(autoWatchTick)", bg2.ctx);
    await flush();
    assert.ok(!(bg2.local.campaignProgress || {})[POE.slug] && bg2.local.watchTabs[POE.slug], `${label}: restart in between - the round starts when it is switched on`);
    assert.deepStrictEqual(clone(bg2.local.retiredCampaignIds[POE.slug]), [POE_OLD.id]);
  }
  console.log("  OK  review 1: a start date set / moved / cleared while the extension is off (either switch), also across a restart, schedules and starts the round; the popup never says 'all claimed'");
}

// 2. a sub-only reward in earnedDropRewards must not finish an entry
async function testEarnedNeverFinishesWithoutAKnownBenefitCount() {
  const W2 = { id: "cccccccc-0000-4000-8000-000000000002", name: "PoE 2 1.0 Drops Week 2", channels: null };
  const PORTAL = "Bell Shrine Portal", PET = "Corruption Harvester Pet";
  const oneBar = (percent) => multiTierCard({ campaign: W2, gameId: POE_ID, tiers: [{ name: PORTAL, percent }] });
  // no GQL record for the campaign, the Pet in earnedDropRewards, one bar at 40%
  let w = await world();
  w.bg.local.gameWaitUntil = { [POE.slug]: w.day17 };
  await w.gql([gqlCampaign(GENERAL)], earnedOf({ [W2.id]: [PET] }));
  await w.scan(w.cards([oneBar(40), w.rustCard()], [PET]), [[PET, 1]]);
  await w.tick();
  assert.deepStrictEqual([w.p().claimed, !!w.p().allComplete], [0, false], `no GQL record: the benefit count is unknown, earnedDropRewards is not used (${summary(w)})`);
  assert.ok(w.tab(), "and its tab is not closed");
  // the benefit count is known and equals the tier count, but a bar is below 100%: never complete from earnedDropRewards
  w = await world();
  w.bg.local.gameWaitUntil = { [POE.slug]: w.day17 };
  const g1 = poeGql(W2);
  await w.gql([g1, gqlCampaign(GENERAL)], earnedOf({ [W2.id]: [PORTAL] }));
  await w.scan(w.cards([oneBar(40), w.rustCard()], []), []);
  assert.deepStrictEqual([w.p().claimed, !!w.p().allComplete], [0, false], `a bar at 40% is never judged complete from earnedDropRewards (${summary(w)})`);
  // card gone: the GQL record is gone too. Benefit count 1 = tiers 1 was remembered -> earned confirms; 2 != 1 -> it does not
  for (const [benefits, expectDone] of [[1, true], [2, false]]) {
    w = await world();
    w.bg.local.gameWaitUntil = { [POE.slug]: w.day17 };
    const g = poeGql(W2);
    g.timeBasedDrops = [{ id: "d1", name: PORTAL, requiredMinutesWatched: 180, self: { currentMinutesWatched: 60, isClaimed: false } }, ...(benefits === 2 ? [{ id: "d2", name: PET, requiredMinutesWatched: 0, self: { currentMinutesWatched: 0, isClaimed: true } }] : [])];
    await w.gql([g, gqlCampaign(GENERAL)]);
    await w.scan(w.cards([oneBar(100), w.rustCard()], []), []); // 100% with a pending claim: the card is known, with its benefit count
    assert.strictEqual(w.p().campaignBenefits[W2.id], benefits, "the benefit count is remembered in the progress record");
    await w.gql([gqlCampaign(GENERAL)], earnedOf({ [W2.id]: benefits === 2 ? [PET] : [PORTAL] })); // the campaign left the GQL list; earned lists what is claimed
    for (let i = 0; i < 2; i++) await w.scan(w.cards([w.rustCard()], []), []);
    assert.strictEqual(!!(w.p() && w.p().allComplete), expectDone, `card gone, benefit count ${benefits}: earnedDropRewards ${expectDone ? "confirms" : "does not confirm"} (${summary(w)})`);
  }
  console.log("  OK  review 2: earnedDropRewards is used only with a known benefit count equal to the tier count (cards and card-gone), and never for a bar below 100%");
}

// 3. annotateWatchListFromCampaigns renames the slug: the entry's state moves with it
async function testAnnotateRenameMovesTheState() {
  const OLD = "poe-old-slug", NEWS = "path-of-exile-2";
  const entry = { input: "Path of Exile 2", slug: OLD };
  const oc = { fetchedAt: 0, bySlug: { [NEWS]: { slug: NEWS, gameId: POE_ID, displayName: "Path of Exile 2", active: true, endAt: null, accountConnected: true } } };
  const state = () => ({
    roundState: { [OLD]: { phase: "searching", retiredNames: { A: 1 }, watchedMs: 5 } }, retiredCampaignIds: { [OLD]: ["id-1"] },
    gameWaitUntil: { [OLD]: 111 }, campaignProgress: { [OLD]: { allComplete: false, claimed: 0, total: 1, campaignIds: ["id-2"] } },
    emptyUntil: { [OLD]: 5 }, invalidSlugs: { [OLD]: Date.now() + 1e9 }, watchTabs: { [OLD]: 9 }, watchMeta: { [OLD]: { tabId: 9 } },
    dropSignals: { [OLD]: { a: 1 } }, idlePinned: { [OLD]: true }, blockedChannels: { [OLD]: { x: 1 } }, slotChangeAt: { [OLD]: 1 }, pinnedNoDrops: { [OLD]: true },
  });
  const keysOf = (bg) => Object.keys(state()).filter((k) => bg.local[k] && Object.keys(bg.local[k]).length);
  let w = await world({ watchList: [entry] });
  const removed = [];
  vm.runInContext("browser.tabs.remove = async (id) => { __removed.push(id); }", Object.assign(w.bg.ctx, { __removed: removed }));
  Object.assign(w.bg.local, state(), { openCampaigns: { ...oc, fetchedAt: w.clock.now } });
  await vm.runInContext("annotateWatchListFromCampaigns()", w.bg.ctx);
  await flush();
  assert.strictEqual(w.bg.local.watchList[0].slug, NEWS, "the list has the new slug");
  assert.deepStrictEqual(clone(w.bg.local.retiredCampaignIds), { [NEWS]: ["id-1"] }, "retired ids moved");
  assert.deepStrictEqual(clone(w.bg.local.roundState[NEWS].retiredNames), { A: 1 }, "the round moved (the scheduler pass after it saw the card: found)");
  assert.strictEqual(w.bg.local.gameWaitUntil[NEWS], 111, "the start date moved");
  assert.strictEqual(w.bg.local.campaignProgress[NEWS].total, 1);
  for (const k of keysOf(w.bg)) assert.ok(!(OLD in w.bg.local[k]), `nothing left under the old slug in ${k}`);
  assert.deepStrictEqual(removed, [9], "the old tab was closed, not orphaned");
  assert.ok(!Object.values(w.bg.local.watchTabs).includes(9));
  assert.ok(Object.keys(w.bg.local.watchTabs).every((k) => k === NEWS), "at most one tab, under the new slug");
  // the scheduler does not open it twice
  w.bg.local.gameWaitUntil = {};
  await w.tick();
  await w.tick();
  assert.strictEqual(w.tabs.length, 1, `one tab opened for the renamed entry (${JSON.stringify(w.tabs)})`);

  // the new slug already has state: the new slug's own state wins, retired ids and names are united, the old key is gone
  w = await world({ watchList: [entry] });
  Object.assign(w.bg.local, state(), { openCampaigns: { ...oc, fetchedAt: w.clock.now } });
  w.bg.local.retiredCampaignIds[NEWS] = ["id-9"];
  w.bg.local.roundState[NEWS] = { phase: "found", retiredNames: { B: 2 } };
  w.bg.local.gameWaitUntil[NEWS] = 222;
  w.bg.local.campaignProgress[NEWS] = { allComplete: false, claimed: 1, total: 2, campaignIds: ["id-3"] };
  await vm.runInContext("annotateWatchListFromCampaigns()", w.bg.ctx);
  await flush();
  assert.deepStrictEqual(clone(w.bg.local.retiredCampaignIds[NEWS]).sort(), ["id-1", "id-9"], "retired ids united");
  assert.deepStrictEqual(clone(w.bg.local.roundState[NEWS].retiredNames), { A: 1, B: 2 }, "retired names united");
  assert.strictEqual(w.bg.local.roundState[NEWS].phase, "found", "the live state of the new slug wins");
  assert.strictEqual(w.bg.local.gameWaitUntil[NEWS], 222);
  assert.strictEqual(w.bg.local.campaignProgress[NEWS].total, 2);
  assert.ok(!(OLD in w.bg.local.retiredCampaignIds) && !(OLD in w.bg.local.roundState) && !(OLD in w.bg.local.gameWaitUntil));
  console.log("  OK  review 3: annotateWatchListFromCampaigns moves round / retired ids / date / progress / tabs with the slug; the new slug's own state wins, retired ids are united");
}

// 4. retry length: the first search 3 h watched, each retry 1 h watched, every 6 h
async function testRetryIsOneHourWatched() {
  const w = await world({ watchList: [POE, RUST] });
  await finishedOnThe17th(w);
  await round20th(w);
  assert.strictEqual(w.round().budgetMs, 3 * HOUR, "the first search: 3 hours");
  const watchUntilPaused = async () => { let n = 0; while (w.round().phase === "searching" && n++ < 400) { await w.page([], []); await w.at(w.clock.now + MIN); } return n; };
  const first = await watchUntilPaused();
  assert.ok(first >= 170 && first <= 190, `first search paused after ~180 watched minutes (${first})`);
  const pausedAt = w.clock.now;
  const startOfRetry1 = pausedAt + 6 * HOUR;
  await w.at(startOfRetry1 + MIN);
  assert.strictEqual(w.round().phase, "searching");
  assert.strictEqual(w.round().budgetMs, HOUR, "a retry: 1 hour");
  const second = await watchUntilPaused();
  assert.ok(second >= 55 && second <= 65, `a retry pauses after ~60 watched minutes (${second})`);
  assert.ok(w.round().retryAt >= startOfRetry1 && w.round().retryAt - (startOfRetry1 + MIN) <= 6 * HOUR + MIN, "the next retry is 6 hours after the previous one STARTED");
  const { I18N } = require("../i18n.js");
  for (const lang of Object.keys(I18N)) {
    for (const [k, h] of [["detail_new_round", "3"], ["detail_new_round", "1"], ["detail_no_new_campaign", "1"]]) {
      assert.ok(I18N[lang][k].includes("{h}"), `${lang}.${k} carries the number of hours`);
    }
  }
  // the popup says 3 on the first search and 1 on a retry
  const first3 = await renderPopupRows({ watchList: [POE], watchTabs: {}, campaignProgress: {}, roundState: { [POE.slug]: { phase: "searching", attempt: 0, budgetMs: 3 * HOUR } }, uiLang: "en" });
  const retry1 = await renderPopupRows({ watchList: [POE], watchTabs: {}, campaignProgress: {}, roundState: { [POE.slug]: { phase: "searching", attempt: 2, budgetMs: HOUR } }, uiLang: "en" });
  assert.ok(/3 h/.test(first3[0].details.join(" ")) && /1 h/.test(retry1[0].details.join(" ")), JSON.stringify([first3, retry1]));
  console.log("  OK  review 4: first search 3 h watched, each retry 1 h watched every 6 h; the popup says so in 9 languages");
}

// ---- Part 3: what the extension records for the open questions (structure only; no behaviour change) ----------------
async function runInject(operationName, responseBody) {
  const posted = [];
  const nativeFetch = () => Promise.resolve({ clone: () => ({ text: () => Promise.resolve(JSON.stringify([responseBody])) }) });
  const win = { fetch: nativeFetch, postMessage: (m) => posted.push(m), location: { href: "https://www.twitch.tv/drops/campaigns", origin: "https://www.twitch.tv" } };
  const sandbox = { console: { log() {}, warn() {}, error() {} }, Date, JSON, Math, Set, Map, Promise, RegExp, Object, Array, String, Number, window: win, XMLHttpRequest: function XMLHttpRequest() {} };
  sandbox.XMLHttpRequest.prototype = { open() {}, send() {}, addEventListener() {} };
  vm.runInContext(read("inject.js"), vm.createContext(sandbox));
  await win.fetch("https://gql.twitch.tv/gql", { method: "POST", body: JSON.stringify([{ operationName }]) });
  await flush();
  return JSON.parse(JSON.stringify(posted.map((m) => m.payload.signal)));
}
async function testDiagnosticsRecordTheResponseShapes() {
  const SECRET_USER = "user-id-123456789", SECRET_NAME = "Secret Campaign Name", TOKEN = "oauth:abcdef";
  const dash = { data: { currentUser: { id: SECRET_USER, login: TOKEN, dropCampaigns: [
    { id: "c-1", name: SECRET_NAME, status: "ACTIVE", startAt: "2026-12-18T11:00:00Z", endAt: "2026-12-26T10:59:00Z", game: { id: "29307", displayName: "Path of Exile 2" }, self: { isAccountConnected: true } },
    { id: "c-2", name: "x", status: "EXPIRED", endAt: "2026-12-01T00:00:00Z", game: { id: "29307", displayName: "Path of Exile 2" }, self: { isAccountConnected: false } },
  ] } } };
  const sigs = await runInject("ViewerDropsDashboard", dash);
  assert.ok(sigs.some((s) => s.kind === "openCampaigns"), "the existing signal is still sent, unchanged");
  const shape = sigs.find((s) => s.kind === "dashboardShape");
  assert.ok(shape, "a dashboardShape signal");
  assert.deepStrictEqual(shape.shape.has, { id: 2, name: 2, startAt: 1, endAt: 2, status: 2 }, "how many campaigns carry each field");
  assert.strictEqual(shape.shape.startAtParsable, 1);
  assert.deepStrictEqual(shape.shape.statuses, { ACTIVE: 1, EXPIRED: 1 });
  assert.strictEqual(shape.shape.gamesWithSeveralCampaigns, 1);
  const detail = { data: { user: { dropCampaign: { id: "c-9", name: SECRET_NAME, timeBasedDrops: [
    { id: "d1", name: "Portal", requiredMinutesWatched: 180, requiredSubs: 0, benefitEdges: [{ benefit: { id: "b1", name: "Portal" } }], self: { isClaimed: false } },
    { id: "d2", name: "Pet", requiredMinutesWatched: 0, requiredSubs: 2, benefitEdges: [{ benefit: { id: "b2", name: "Pet" } }], self: { isClaimed: true } },
  ] } } } };
  const dsig = (await runInject("DropCampaignDetails", detail)).find((s) => s.kind === "dropShape");
  assert.ok(dsig, "a dropShape signal");
  assert.strictEqual(dsig.shape.zeroMinuteDrops, 1);
  assert.strictEqual(dsig.shape.dropsAskingForSubs, 1);
  assert.deepStrictEqual(dsig.shape.subFieldNames, ["requiredSubs"]);
  assert.ok(dsig.shape.dropKeys.includes("requiredMinutesWatched") && dsig.shape.dropKeys.includes("requiredSubs"));
  assert.deepStrictEqual(dsig.shape.campaignsWithSubOrZeroMinuteDrops[0].id, "c-9");

  // background: stored in diagFacts and exported by Export diagnostics, and nothing else changes
  const clock = makeClock();
  const bg = await makeBackground({ clock, session: { tdcSessionStarted: 1 }, local: { watchList: [POE] } });
  const keysBefore = Object.keys(bg.local).sort();
  await bg.send({ type: "gqlDropSignal", operationName: "ViewerDropsDashboard", at: 0, signal: shape }, 1);
  await bg.send({ type: "gqlDropSignal", operationName: "DropCampaignDetails", at: 0, signal: dsig }, 1);
  await flush();
  assert.deepStrictEqual(Object.keys(bg.local).sort(), [...keysBefore, "diagFacts"].sort(), "only diagFacts was written: no behaviour change");
  const diag = await vm.runInContext("diagnosticsObject()", bg.ctx);
  assert.strictEqual(diag.dashboardResponse.has.id, 2);
  assert.strictEqual(diag.dashboardResponse.has.startAt, 1);
  assert.deepStrictEqual(diag.dropFields.DropCampaignDetails.subFieldNames, ["requiredSubs"]);
  const text = JSON.stringify(diag);
  for (const secret of [SECRET_USER, SECRET_NAME, TOKEN]) assert.ok(!text.includes(secret), `the export holds no "${secret}"`);
  console.log("  OK  part 3: ViewerDropsDashboard (id / startAt / status counts) and drop field names are recorded for Export diagnostics, structure only");
}

// ---- review r2: a late onChanged (Firefox 66+ resolves set() BEFORE the event) must not be taken for a user's date change ----
const FIN = (ids = ["id-a"]) => ({ allComplete: true, claimed: 1, total: 1, campaignIds: ids, campaignTotals: { [ids[0]]: 1 }, finishedAt: 1 });
const PARTLY = { allComplete: false, claimed: 0, total: 1, campaignIds: ["id-b"], campaignTotals: { "id-b": 1 } };
const OLDSLUG = "poe-old-slug", NEWSLUG = "path-of-exile-2";
const renameOc = (at) => ({ fetchedAt: at, bySlug: { [NEWSLUG]: { slug: NEWSLUG, gameId: POE_ID, displayName: "Path of Exile 2", active: true, endAt: null, accountConnected: true } } });

async function testLateEventsAfterARenameChangeNothing() {
  const cases = [
    ["finished, past date, no round", (w) => ({ campaignProgress: { [OLDSLUG]: FIN() }, gameWaitUntil: { [OLDSLUG]: w.clock.now - HOUR } }),
      (w) => { assert.strictEqual(w.p(NEWSLUG).allComplete, true, "the finished verdict stands"); assert.ok(!w.round(NEWSLUG), "no round"); assert.deepStrictEqual(w.retired(NEWSLUG), [], "nothing retired"); assert.ok(!w.tab(NEWSLUG), "no tab"); }],
    ["a scheduled future round", (w) => ({ campaignProgress: { [OLDSLUG]: FIN() }, gameWaitUntil: { [OLDSLUG]: w.clock.now + 2 * DAY }, roundState: { [OLDSLUG]: { scheduledFor: w.clock.now + 2 * DAY, retiredNames: {} } } }),
      (w) => { const r = w.round(NEWSLUG); assert.ok(r && r.scheduledFor === w.clock.now + 2 * DAY && !r.phase, "still scheduled, not started"); assert.strictEqual(w.p(NEWSLUG).allComplete, true); assert.deepStrictEqual(w.retired(NEWSLUG), []); assert.ok(!w.tab(NEWSLUG)); }],
    ["a partly done entry", (w) => ({ campaignProgress: { [OLDSLUG]: PARTLY }, gameWaitUntil: { [OLDSLUG]: w.clock.now - HOUR } }),
      (w) => { assert.ok(!w.round(NEWSLUG), "no round"); assert.deepStrictEqual(w.retired(NEWSLUG), []); assert.deepStrictEqual(clone(w.p(NEWSLUG).campaignIds), ["id-b"], "its progress is kept"); }],
  ];
  for (const how of ["annotateWatchListFromCampaigns", "applyResolvedSlug"]) {
    for (const [label, setup, check] of cases) {
      const w = await world({ watchList: [{ input: "Path of Exile 2", slug: OLDSLUG }], events: "after" });
      Object.assign(w.bg.local, setup(w), { openCampaigns: renameOc(w.clock.now) });
      if (how === "applyResolvedSlug") await vm.runInContext(`applyResolvedSlug("${OLDSLUG}", "${NEWSLUG}")`, w.bg.ctx);
      else await vm.runInContext("annotateWatchListFromCampaigns()", w.bg.ctx);
      await flush();
      assert.strictEqual(w.bg.local.watchList[0].slug, NEWSLUG, `${how}: renamed`);
      assert.ok(w.bg.pendingEvents() > 0, "the rename's own onChanged events are still to come (set() resolved first)");
      await w.deliver(); // the late events, suppressWatchListReaction is long back to false
      await w.tick();
      try { check(w); } catch (e) { e.message = `${how} / ${label}: ${e.message}`; throw e; }
    }
  }
  console.log("  OK  review r2-1: a late onChanged after a rename (annotate and applyResolvedSlug) changes nothing: finished+past date, scheduled round, partly done");
}

async function testUserChangeRightAfterARenameStillWorks() {
  for (const order of ["rename, then the user sets a date", "the user sets a date, then the rename", "a stale popup (old slug) sets a date after the rename"]) {
    for (const off of [false, true]) {
      const w = await world({ watchList: [{ input: "Path of Exile 2", slug: OLDSLUG }], events: "after", local: off ? { enabled: false } : {} });
      Object.assign(w.bg.local, { campaignProgress: { [OLDSLUG]: FIN() }, openCampaigns: renameOc(w.clock.now) });
      const future = w.clock.now + 3 * DAY;
      const rename = async () => { await vm.runInContext("annotateWatchListFromCampaigns()", w.bg.ctx); await flush(); };
      if (order.startsWith("rename")) { await rename(); await w.setStartDate(future, NEWSLUG, { deliver: false }); }
      else if (order.startsWith("the user")) { await w.setStartDate(future, OLDSLUG, { deliver: false }); await rename(); }
      else { await rename(); await w.setStartDate(future, OLDSLUG, { deliver: false, entry: { slug: OLDSLUG, input: "Path of Exile 2" } }); }
      await w.deliver(); // everything late, in order
      const r = w.round(NEWSLUG);
      assert.ok(r && r.scheduledFor === future, `${order}${off ? " (extension off)" : ""}: the user's date schedules the round under the new slug (${JSON.stringify(r)})`);
      assert.strictEqual(w.bg.local.gameWaitUntil[NEWSLUG], future, "the date is under the new slug");
      assert.ok(!(OLDSLUG in w.bg.local.gameWaitUntil), "and not under the old one");
      assert.strictEqual(w.p(NEWSLUG).allComplete, true, "until the date is reached the finished verdict stands");
    }
  }
  console.log("  OK  review r2-2: a real date change right after a rename (either order, stale popup, extension on or off) still schedules the round");
}

async function testALateWatchListEventNeverPrunesCurrentState() {
  // the watchList listener prunes the state of entries that are gone: it must use the list that is stored NOW, not the (older)
  // list of a late event
  const w = await world({ watchList: [POE, RUST], events: "after" });
  Object.assign(w.bg.local, { campaignProgress: { rust: { allComplete: false, claimed: 0, total: 1, campaignIds: ["x"] } }, gameWaitUntil: { rust: w.clock.now + DAY }, roundState: { rust: { scheduledFor: w.clock.now + DAY, retiredNames: {} } }, retiredCampaignIds: { rust: ["x"] } });
  await w.bg.storageChanged({ watchList: { oldValue: [POE, RUST], newValue: [POE] } }); // an older list's event arrives while [POE, RUST] is stored
  await flush();
  for (const k of ["campaignProgress", "gameWaitUntil", "roundState", "retiredCampaignIds"]) assert.ok("rust" in w.bg.local[k], `${k}: the state of an entry that is still listed survives a late event`);
  // and a real removal still prunes
  w.bg.local.watchList = [POE];
  await w.bg.storageChanged({ watchList: { oldValue: [POE, RUST], newValue: [POE] } });
  await flush();
  for (const k of ["campaignProgress", "gameWaitUntil", "roundState", "retiredCampaignIds"]) assert.ok(!("rust" in w.bg.local[k]), `${k}: a removed entry is pruned`);
  console.log("  OK  review r2-3: a late watchList event prunes by the list stored now, never by an older one");
}

// ---- review r3: focus + blur (and other commits of the value that is already there) are not edits ----
// a popup drawn from the world's storage; its storage writes go to the same fake storage (queued for late delivery), and
// every edit record it writes is counted. All interaction is by real DOM events on the real popup.js controls.
async function drawPopup(w) {
  const dom = new JSDOM(read("popup.html").replace(/<script[^>]*src="[^"]*"[^>]*><\/script>/g, ""), { runScripts: "outside-only", url: "moz-extension://test/popup.html" });
  const win = dom.window;
  const edits = [];
  win.browser = {
    storage: {
      local: { get: (k) => w.bg.ctx.browser.storage.local.get(k), set: (o) => { if (o.startDateEdit) edits.push(clone(o.startDateEdit)); return w.bg.ctx.browser.storage.local.set(o); } },
      session: { get: () => Promise.resolve({}) }, onChanged: { addListener() {} },
    },
    runtime: { sendMessage: () => Promise.resolve({}), getManifest: () => ({ version: "0.0.0-test" }) },
    tabs: { query: () => Promise.resolve([]), create() {} },
  };
  Object.defineProperty(win.navigator, "language", { value: "en-US" });
  win.eval([read("i18n.js"), read("shared.js"), read("popup.js")].join("\n"));
  for (let i = 0; i < 40 && !win.document.querySelector(".g-time"); i++) await new Promise((r) => setTimeout(r, 25));
  const q = (sel) => win.document.querySelector(sel);
  const fire = async (el, type) => { el.dispatchEvent(new win.Event(type, { bubbles: type !== "blur" && type !== "focus" })); await new Promise((r) => setTimeout(r, 20)); await flush(); };
  return {
    win, edits, q,
    focusBlur: async () => { const f = q(".g-time"); f.focus(); await fire(f, "focus"); await fire(f, "blur"); },
    type: async (text, { blur = true } = {}) => { const f = q(".g-time"); f.focus(); f.value = text; await fire(f, "change"); if (blur) await fire(f, "blur"); },
    openCalendar: async () => { q(".g-date-field").click(); await flush(); },
    pickDay: async (text) => { const d = [...win.document.querySelectorAll(".g-cal-day:not(.blank)")].find((b) => b.textContent === String(text)); d.click(); await new Promise((r) => setTimeout(r, 20)); await flush(); },
    clear: async () => { q(".g-wait-clear").click(); await new Promise((r) => setTimeout(r, 20)); await flush(); },
  };
}
const wholeMinute = (t) => Math.floor(t / MIN) * MIN;
const snap = (w, slug) => JSON.stringify({ p: w.p(slug), r: w.round(slug), ret: w.retired(slug), d: (w.bg.local.gameWaitUntil || {})[slug], tab: w.tab(slug) });

async function testFocusBlurIsNotAnEdit() {
  const eight46 = (clockNow) => { const d = new Date(clockNow - 2 * HOUR); d.setHours(8, 46, 0, 0); return d.getTime(); };
  const cases = [
    ["finished, past date", (w) => ({ campaignProgress: { [POE.slug]: FIN() }, gameWaitUntil: { [POE.slug]: eight46(w.clock.now) } })],
    ["finished, scheduled future round", (w) => { const d = wholeMinute(w.clock.now + 2 * DAY); return { campaignProgress: { [POE.slug]: FIN() }, gameWaitUntil: { [POE.slug]: d }, roundState: { [POE.slug]: { scheduledFor: d, retiredNames: {} } } }; }],
    ["an active round", (w) => ({ roundState: { [POE.slug]: { phase: "searching", startedAt: w.clock.now - HOUR, watchedMs: 5 * MIN, lastCountAt: w.clock.now, retiredNames: {}, attempt: 0, budgetMs: 3 * HOUR } }, retiredCampaignIds: { [POE.slug]: ["id-a"] }, gameWaitUntil: { [POE.slug]: eight46(w.clock.now) } })],
    ["partly done", (w) => ({ campaignProgress: { [POE.slug]: PARTLY }, gameWaitUntil: { [POE.slug]: eight46(w.clock.now) } })],
  ];
  for (const [label, setup] of cases) {
    const w = await world({ watchList: [POE], events: "after" });
    Object.assign(w.bg.local, setup(w));
    const ui = await drawPopup(w);
    const before = snap(w, POE.slug), editBefore = JSON.stringify(w.bg.local.startDateEdit);
    await ui.focusBlur();
    await ui.focusBlur();
    await w.deliver();
    assert.strictEqual(ui.edits.length, 0, `${label}: focus + blur writes no edit`);
    assert.strictEqual(JSON.stringify(w.bg.local.startDateEdit), editBefore, `${label}: no edit record`);
    assert.strictEqual(snap(w, POE.slug), before, `${label}: nothing changed`);
    assert.strictEqual(w.bg.pendingEvents(), 0, `${label}: not even a storage write`);
  }
  console.log("  OK  review r3-1: focus + blur on the time field writes no edit and changes nothing (finished past / scheduled / active round / partly done)");
}

async function testFocusBlurOnAPopupDrawnBeforeARename() {
  for (const [label, setup] of [
    ["finished, past date", (w) => ({ campaignProgress: { [OLDSLUG]: FIN() }, gameWaitUntil: { [OLDSLUG]: wholeMinute(w.clock.now - 2 * HOUR) } })],
    ["scheduled", (w) => { const d = wholeMinute(w.clock.now + 2 * DAY); return { campaignProgress: { [OLDSLUG]: FIN() }, gameWaitUntil: { [OLDSLUG]: d }, roundState: { [OLDSLUG]: { scheduledFor: d, retiredNames: {} } } }; }],
  ]) {
    const w = await world({ watchList: [{ input: "Path of Exile 2", slug: OLDSLUG }], events: "after" });
    Object.assign(w.bg.local, setup(w), { openCampaigns: renameOc(w.clock.now) });
    const ui = await drawPopup(w); // drawn with the OLD slug
    await vm.runInContext("annotateWatchListFromCampaigns()", w.bg.ctx);
    await flush();
    assert.strictEqual(w.bg.local.watchList[0].slug, NEWSLUG);
    const before = snap(w, NEWSLUG);
    await w.deliver(); await w.tick();
    const settled = snap(w, NEWSLUG);
    await ui.focusBlur();
    await ui.type(ui.q(".g-time").value); // the same text again
    await w.deliver(); await w.tick();
    assert.strictEqual(ui.edits.length, 0, `${label}: a stale popup writes no edit for an unchanged blur`);
    assert.strictEqual(snap(w, NEWSLUG), settled, `${label}: nothing changed (${before === settled ? "" : "after the rename's own events"})`);
    assert.ok(!w.round(NEWSLUG) || !w.round(NEWSLUG).phase, `${label}: no round started`);
  }
  console.log("  OK  review r3-2: focus + blur on a popup drawn before a rename is not an edit");
}

async function testSameTimeInAnotherFormatIsNotAnEdit() {
  const d = new Date(Date.now()); d.setHours(8, 46, 0, 0);
  const w = await world({ watchList: [POE], events: "after" });
  const at = d.getTime() - 3 * DAY;
  Object.assign(w.bg.local, { campaignProgress: { [POE.slug]: FIN() }, gameWaitUntil: { [POE.slug]: at } });
  const ui = await drawPopup(w);
  assert.strictEqual(ui.q(".g-time").value, "08:46", "setup: the stored time is shown");
  for (const text of ["8:46", "0846", "08.46", "8:46 am", "8h46", "08:46"]) {
    await ui.type(text);
    assert.strictEqual(ui.q(".g-time").value, "08:46", `"${text}" is echoed canonically`);
  }
  await w.deliver();
  assert.strictEqual(ui.edits.length, 0, "the same time in another format is not an edit");
  assert.ok(!w.round(POE.slug), "no round");
  assert.strictEqual(w.p(POE.slug).allComplete, true);
  console.log("  OK  review r3-3: the same time typed as 8:46 / 0846 / 08.46 / 8:46 am is not an edit");
}

async function testRealEditsAreExactlyOneEach() {
  // a real change of TIME: change + blur = one edit, the round is scheduled at the new moment
  let w = await world({ watchList: [POE], events: "after" });
  const base = new Date(); base.setDate(base.getDate() + 3); base.setHours(8, 46, 0, 0); // later than the fake clock's "now" (2001)
  const D = (() => { const x = new Date(w.clock.now + 3 * DAY); x.setHours(8, 46, 0, 0); return x.getTime(); })();
  Object.assign(w.bg.local, { campaignProgress: { [POE.slug]: FIN() }, gameWaitUntil: { [POE.slug]: D }, roundState: { [POE.slug]: { scheduledFor: D, retiredNames: {} } } });
  let ui = await drawPopup(w);
  await ui.type("9:15");
  await w.deliver();
  const newTs = D + 29 * MIN;
  assert.strictEqual(ui.edits.length, 1, `a real change of time: exactly one edit (${ui.edits.length})`);
  assert.strictEqual(w.bg.local.gameWaitUntil[POE.slug], newTs);
  assert.strictEqual(w.round(POE.slug).scheduledFor, newTs, "the scheduled round moved to the new time");

  // a real change of DATE through the calendar: one edit
  w = await world({ watchList: [POE], events: "after" });
  const D2 = (() => { const x = new Date(w.clock.now + 3 * DAY); x.setHours(8, 46, 0, 0); return x.getTime(); })();
  Object.assign(w.bg.local, { campaignProgress: { [POE.slug]: FIN() }, gameWaitUntil: { [POE.slug]: D2 }, roundState: { [POE.slug]: { scheduledFor: D2, retiredNames: {} } } });
  ui = await drawPopup(w);
  const shownDay = new Date(D2).getDate();
  const otherDay = shownDay === 20 ? 21 : 20;
  await ui.openCalendar();
  await ui.pickDay(otherDay);
  await w.deliver();
  assert.strictEqual(ui.edits.length, 1, "a real change of date: exactly one edit");
  const moved = new Date(D2); moved.setDate(otherDay);
  assert.strictEqual(w.bg.local.gameWaitUntil[POE.slug], moved.getTime());
  assert.strictEqual(w.round(POE.slug).scheduledFor, moved.getTime(), "the scheduled round moved to the new day");

  // clear: one edit, the scheduled round is cancelled, the finished verdict stands
  await ui.clear();
  await w.deliver();
  assert.strictEqual(ui.edits.length, 2, "clearing: one more edit");
  assert.ok(!w.bg.local.gameWaitUntil[POE.slug], "the date is gone");
  assert.ok(!w.round(POE.slug).scheduledFor, "the scheduled round is cancelled");
  assert.strictEqual(w.p(POE.slug).allComplete, true);

  // change followed by blur is ONE edit, even when the two events come back to back
  w = await world({ watchList: [POE], events: "after" });
  const D3 = (() => { const x = new Date(w.clock.now + 3 * DAY); x.setHours(8, 46, 0, 0); return x.getTime(); })();
  Object.assign(w.bg.local, { campaignProgress: { [POE.slug]: FIN() }, gameWaitUntil: { [POE.slug]: D3 } });
  ui = await drawPopup(w);
  const f = ui.q(".g-time");
  f.value = "10:00";
  f.dispatchEvent(new ui.win.Event("change", { bubbles: true }));
  f.dispatchEvent(new ui.win.Event("blur"));
  await new Promise((r) => setTimeout(r, 80)); await flush();
  assert.strictEqual(ui.edits.length, 1, "change + blur back to back: one edit, not two");
  console.log("  OK  review r3-4: a real change of time, of date, and clear are exactly one edit each with the right effect; change + blur is one edit");
}

async function testCalendarOpenCloseAndSameDayAreNotEdits() {
  const w = await world({ watchList: [POE], events: "after" });
  const D = (() => { const x = new Date(w.clock.now - 2 * DAY); x.setHours(8, 46, 0, 0); return x.getTime(); })();
  Object.assign(w.bg.local, { campaignProgress: { [POE.slug]: FIN() }, gameWaitUntil: { [POE.slug]: D } });
  const ui = await drawPopup(w);
  const before = snap(w, POE.slug);
  await ui.openCalendar();
  await ui.openCalendar(); // closed again
  await ui.openCalendar();
  await ui.pickDay(new Date(D).getDate()); // the day that is already selected
  await ui.focusBlur();
  await w.deliver();
  assert.strictEqual(ui.edits.length, 0, "opening / closing the calendar and picking the selected day: no edit");
  assert.strictEqual(snap(w, POE.slug), before);
  assert.ok(!w.round(POE.slug));
  console.log("  OK  review r3-5: opening and closing the calendar, and picking the day that is already selected, are not edits");
}

module.exports = { world, multiTierCard, poeGql, earnedOf, POE, RUST, POE_ID, DAY, MIN, HOUR };

if (require.main === module) (async () => {
  const tests = [
    testNewCampaignAfterDateChange, testRetiredCampaignIsIgnoredEverywhere, testSameNamedRewardsAreNoEvidence,
    testOnlyReallyFinishedCampaignsAreRetired, testFinishedWhileWaiting, testFinishedRecordWithoutCampaignIds, testDateRules,
    testNoNewCampaignWaitsAndRetries, testPopupBeforeTheNewCard, testRenameRemovalRestartPinned, testPinnedChannel,
    testDiagnosticsRecordTheResponseShapes,
    testStartDateWhileTheExtensionIsOff, testEarnedNeverFinishesWithoutAKnownBenefitCount, testAnnotateRenameMovesTheState, testRetryIsOneHourWatched,
    testLateEventsAfterARenameChangeNothing, testUserChangeRightAfterARenameStillWorks, testALateWatchListEventNeverPrunesCurrentState,
    testFocusBlurIsNotAnEdit, testFocusBlurOnAPopupDrawnBeforeARename, testSameTimeInAnotherFormatIsNotAnEdit, testRealEditsAreExactlyOneEach, testCalendarOpenCloseAndSameDayAreNotEdits,
  ];
  if (process.argv[2]) tests.splice(0, tests.length, ...tests.filter((t) => t.name === process.argv[2]));
  console.log("Running new-campaign-after-date-change (new rounds)...\n");
  try { for (const t of tests) await t(); console.log("\nALL PASSED"); process.exit(0); }
  catch (e) { console.error("\nFAILED:", e.stack || e.message); process.exit(1); }
})();
