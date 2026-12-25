/**
 * watch-complete-0632.test.js  (0.6.32, issues #47 / #48)
 *
 *  1. Every watch tier earned but not claimable (no linked game account, or only subscription rewards left): the
 *     entry was watched for hours. It now closes its tab; "need link" / "subscription only" count as finished,
 *     "waiting to claim" does not.
 *  2. A game entry never owned a channel-restricted campaign (Don't Starve Together: all rewards claimed, no
 *     progress for 855 min). With no unrestricted campaign of the game known, it does now.
 *  3. An entry watched 3 hours without any reading of its own is paused (waiting, not done).
 *
 * Real background.js, content.js card parsing, inject.js extractor and popup.js; fake clock; no browser.
 */
const vm = require("vm");
const assert = require("assert");
const { JSDOM } = require("jsdom");
const { realCard, parseCards, gqlCampaign, pinnedEntry, GENERAL, TAC, RUST_ID } = require("./campaign-matching.test.js");
const { makeClock, makeBackground, flush, read } = require("./claim-harness");

const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const clone = (x) => (x === undefined ? undefined : JSON.parse(JSON.stringify(x)));

const ENSH_ID = "737987407";
const DST_ID = "488634";
const ENSH = { input: "Enshrouded", slug: "enshrouded" };
const DST = { input: "Don't Starve Together", slug: "dont-starve-together" };
const RUST = { input: "Rust", slug: "rust" };
const gameIdMap = { [RUST_ID]: "Rust", [ENSH_ID]: "Enshrouded", [DST_ID]: "Don't Starve Together" };
const LINK = "https://example.com/link-account";

const FAE = { id: "56a88752-5893-48df-aae1-e3ae685e62fe", name: "Enshrouded Fae Deer", channels: null };
const FAE_TIERS = ["Animal Pillow Trio", "Cylinder Pillow", "Fae Bottom", "Fae Shirt", "Fae Gloves", "Fae Hood"];
const SKIT = { id: "dddddddd-0000-4000-8000-000000000001", name: "DST Skittering", channels: ["klei_one", "klei_two"] };
const SKIT_TIERS = ["Skittering Icon", "Skittering Portrait", "Skittering Bird Trap"];

// a GQL record with its tiers. tiers: [{ name, min?, subs?, cur?, claimed? }]; linked: true / false / undefined
function gql(campaign, { tiers, linked, gameName, gameId, status = "ACTIVE" }) {
  const c = gqlCampaign(campaign, { status, gameName, gameId });
  c.endAt = "2027-01-05T13:59:59.999Z";
  c.accountLinkURL = LINK;
  c.self = linked === undefined ? {} : { isAccountConnected: linked };
  c.timeBasedDrops = tiers.map((t, i) => ({
    id: "d" + i, name: t.name, requiredMinutesWatched: t.min === undefined ? 60 : t.min, requiredSubs: t.subs || 0,
    benefitEdges: [{ benefit: { id: `${campaign.id}-b${i}`, name: t.name } }],
    self: { currentMinutesWatched: t.cur || 0, currentSubs: 0, isClaimed: !!t.claimed, dropInstanceID: null },
  }));
  return c;
}
const fae = (linked, tiers = FAE_TIERS.map((name) => ({ name, cur: 60 }))) => gql(FAE, { tiers, linked, gameName: "Enshrouded", gameId: ENSH_ID });
const skit = (claimed = 0) => gql(SKIT, { tiers: SKIT_TIERS.map((name, i) => ({ name, claimed: i < claimed, cur: i < claimed ? 60 : 0 })), linked: true, gameName: "Don't Starve Together", gameId: DST_ID });

// a card with several tiers
function card(campaign, gameId, tiers) {
  const parts = tiers.map((t) => realCard({ campaign: { ...campaign, name: t.name }, percent: t.percent, gameId }));
  const tierHtml = parts.map((h) => h.slice(h.indexOf('<div class="tier">'), h.indexOf("<div></div><div></div>"))).join("");
  const first = realCard({ campaign, percent: 0, gameId });
  return first.slice(0, first.indexOf('<div class="tier">')) + tierHtml + first.slice(first.indexOf("<div></div><div></div>"));
}
const faeCard = (percent = 100) => card(FAE, ENSH_ID, FAE_TIERS.map((name) => ({ name, percent })));
const skitCard = (percents) => card(SKIT, DST_ID, SKIT_TIERS.map((name, i) => ({ name, percent: percents[i] })));

// the real inject.js on a fake page: what it posts for one Inventory response
async function extract(campaigns) {
  const posted = [];
  const response = JSON.stringify([{ data: { currentUser: { id: "1", inventory: { dropCampaignsInProgress: campaigns } } } }]);
  const window = {
    location: { origin: "https://www.twitch.tv" },
    postMessage: (m) => posted.push(m.payload),
    fetch: () => Promise.resolve({ clone: () => ({ text: () => Promise.resolve(response) }) }),
  };
  function XHR() {}
  XHR.prototype.open = XHR.prototype.send = function () {};
  vm.runInContext(read("inject.js"), vm.createContext({ window, XMLHttpRequest: XHR, URL, TextDecoder, Promise, Date, JSON }));
  await window.fetch("https://gql.twitch.tv/gql", { body: JSON.stringify([{ operationName: "Inventory" }]) });
  await new Promise((r) => setTimeout(r, 10));
  return clone(posted.find((p) => p.signal.kind === "inventoryCampaigns").signal);
}

async function world({ watchList, local = {}, session = { tdcSessionStarted: 1 } }) {
  const clock = makeClock();
  const bg = await makeBackground({ clock, session, local: { watchList, gameIdMap, ...local } });
  const tabs = [];
  vm.runInContext(`
    getOrCreateWatchWindow = async () => ({ id: 100, freshlyCreated: false });
    flashTabToStartPlayback = async () => {};
    createWatchTab = async (o) => { __tabs.push(o.url); return { id: __next.n++ }; };
    browser.tabs.get = async (id) => ({ id, windowId: 100 });
  `, Object.assign(bg.ctx, { __tabs: tabs, __next: { n: 10 } }));
  Object.assign(bg.local, { enabled: true, autoWatchEnabled: true, tabQuota: 3, openCampaigns: { fetchedAt: clock.now, bySlug: {} } });
  const w = {
    clock, bg, tabs, watchList,
    gql: async (list) => { await bg.send({ type: "gqlDropSignal", operationName: "Inventory", at: 0, signal: await extract(list) }, 1); await flush(); },
    page: async (cards, claimed = []) => {
      await bg.send({ type: "inventoryProgress", campaigns: parseCards({ cards, claimed, watchList, gameIdMap }), claimed: claimed.map((n) => [n, 1]) }, 1);
      await flush();
    },
    tick: async () => { await vm.runInContext("serialized(autoWatchTick)", bg.ctx); await flush(); },
    // the tab is on a channel: what content.js reports after picking one
    onChannel: async (slug, channel) => { await bg.send({ type: "directoryPicked", slug, channel }, bg.local.watchTabs[slug]); await flush(); },
    // let time pass with the scheduler running every minute
    run: async (ms) => { for (let t = 0; t < ms; t += 2 * MIN) { clock.advanceTo(clock.now + 2 * MIN); await w.tick(); } },
    p: (slug) => clone((bg.local.campaignProgress || {})[slug]),
    tab: (slug) => !!(bg.local.watchTabs || {})[slug],
    phase: () => bg.local.watchPhase,
    logs: () => bg.logLines().join("\n"),
  };
  return w;
}

// the real popup's status rows for the background's storage
async function popupRows(w) {
  const dom = new JSDOM(read("popup.html").replace(/<script[^>]*src="[^"]*"[^>]*><\/script>/g, ""), { runScripts: "outside-only", url: "moz-extension://test/popup.html" });
  const win = dom.window;
  const opened = [];
  win.browser = {
    storage: { local: { get: (k) => w.bg.ctx.browser.storage.local.get(k), set: () => Promise.resolve() }, session: { get: () => Promise.resolve({}) }, onChanged: { addListener() {} } },
    runtime: { sendMessage: () => Promise.resolve({}), getManifest: () => ({ version: "0.0.0-test" }) },
    tabs: { query: () => Promise.resolve([]), create: (o) => opened.push(o.url) },
  };
  Object.defineProperty(win.navigator, "language", { value: "en-US" });
  win.Date.now = () => w.clock.now;
  win.eval([read("i18n.js"), read("shared.js"), read("popup.js")].join("\n"));
  await new Promise((r) => setTimeout(r, 30));
  const rows = [...win.document.querySelectorAll(".game-status-row")];
  return { rows, text: rows.map((r) => r.textContent).join("\n"), opened, doc: win.document };
}

// ---- 1. watch complete ------------------------------------------------------------------------------------------
async function watchedEnshrouded(linked, extra = {}) {
  const w = await world({ watchList: [ENSH], ...extra });
  await w.gql([fae(linked, FAE_TIERS.map((name) => ({ name, cur: 30 })))]);
  await w.page([faeCard(50)]);
  await w.tick();
  assert.ok(w.tab("enshrouded") && !w.p("enshrouded").watchState, "setup: half watched, a tab is open");
  await w.gql([fae(linked)]);
  await w.page([faeCard(100)]);
  await w.tick();
  return w;
}

async function testExtractorSendsWhatWatchCompleteNeeds() {
  const s = await extract([fae(false, [{ name: "A", min: 60, cur: 12 }, { name: "B", min: 0, subs: 2 }])]);
  const c = s.campaigns[0];
  assert.strictEqual(c.linked, false);
  assert.strictEqual(c.linkUrl, LINK);
  assert.deepStrictEqual(c.drops, [{ min: 60, subs: 0, cur: 12, claimed: false }, { min: 0, subs: 2, cur: 0, claimed: false }]);
  assert.strictEqual((await extract([fae(undefined)])).campaigns[0].linked, null, "missing = unknown, never false");
  console.log("  OK  inject.js sends linked / linkUrl / per drop minutes, subs, current minutes, isClaimed");
}

async function testNotLinkedIsFinished() {
  const w = await watchedEnshrouded(false, { local: { autoOffEnabled: true, enabledSince: 1 } });
  const p = w.p("enshrouded");
  assert.strictEqual(p.watchState, "need-link");
  assert.strictEqual(!!p.allComplete, false, "never 'all claimed'");
  assert.ok(!w.tab("enshrouded"), "the tab is closed");
  assert.strictEqual(w.phase(), "all-done");
  assert.strictEqual(w.bg.local.enabled, false, "auto-off");
  const ui = await popupRows(w);
  assert.ok(/watched 6\/6 - link your account to claim, before /.test(ui.text), ui.text);
  assert.ok(!/all claimed/.test(ui.text), ui.text);
  ui.rows[0].querySelector("button.link").click();
  assert.deepStrictEqual(ui.opened, [LINK]);
  assert.ok(/accountConnected=false/.test(w.logs()), "the value is logged");
  const diag = await vm.runInContext("diagnosticsObject()", w.bg.ctx);
  assert.strictEqual(diag.campaignsOwnedByWatchList[0].accountConnected, false, "and it is in diagnostics");
  console.log("  OK  Enshrouded, not linked: tab closed, finished (auto-off), 'watched 6/6 - link your account' with the link");
}

async function testLinkedOrUnknownWaitsToClaim() {
  for (const linked of [true, undefined]) {
    const w = await watchedEnshrouded(linked, { local: { autoOffEnabled: true, enabledSince: 1 } });
    assert.strictEqual(w.p("enshrouded").watchState, "claim-wait", String(linked));
    assert.ok(!w.tab("enshrouded"), "the tab is closed");
    assert.notStrictEqual(w.phase(), "all-done", "not finished");
    assert.notStrictEqual(w.bg.local.enabled, false, "no auto-off");
    const ui = await popupRows(w);
    assert.ok(/watched, waiting to claim/.test(ui.text), ui.text);
    assert.ok(new RegExp(`accountConnected=${linked === undefined ? "unknown" : linked}`).test(w.logs()));
    // the claim goes through
    await w.page([faeCard(100)], FAE_TIERS);
    await w.tick();
    assert.strictEqual(w.p("enshrouded").allComplete, true);
    assert.strictEqual(w.phase(), "all-done");
  }
  console.log("  OK  linked or unknown: 'watched, waiting to claim', no auto-off; claimed -> all claimed");
}

async function testLinkingLaterResumesClaims() {
  const w = await watchedEnshrouded(false);
  const key = `${FAE.id}:Fae Hood`;
  await w.bg.send({ type: "claimNotLinked", key, game: "Enshrouded", reward: "Fae Hood" });
  assert.strictEqual((await w.bg.send({ type: "claimAsk", key })).allowed, false, "setup: stopped as not linked");
  await w.gql([fae(true)]);
  await w.page([faeCard(100)]);
  assert.strictEqual((await w.bg.send({ type: "claimAsk", key })).allowed, true, "claiming resumes once Twitch says it is linked");
  assert.strictEqual(w.p("enshrouded").watchState, "claim-wait");
  await w.page([faeCard(100)], FAE_TIERS);
  assert.strictEqual(w.p("enshrouded").allComplete, true);
  console.log("  OK  linked later: claims resume on the next inventory read, the entry becomes all claimed");
}

async function testSubscriptionOnlyLeft() {
  const w = await world({ watchList: [ENSH] });
  const tiers = [{ name: "A", claimed: true, cur: 60 }, { name: "Pet", min: 0, subs: 2 }];
  await w.gql([fae(true, tiers)]);
  await w.page([card(FAE, ENSH_ID, [{ name: "A", percent: 100 }])], ["A"]);
  await w.tick();
  assert.strictEqual(w.p("enshrouded").watchState, "subs-only");
  assert.strictEqual(!!w.p("enshrouded").allComplete, false);
  assert.strictEqual(w.phase(), "all-done");
  const ui = await popupRows(w);
  assert.ok(/paid sub/.test(ui.text) && !/all claimed/.test(ui.text), ui.text);
  console.log("  OK  only subscription rewards left: finished, the popup says a paid sub is needed");
}

async function testMinutesCountWithoutAFullBarAndUnearnedTiersKeepWatching() {
  const w = await world({ watchList: [ENSH] });
  await w.gql([fae(false, [{ name: "A", cur: 60 }, { name: "B", cur: 59 }])]);
  await w.page([card(FAE, ENSH_ID, [{ name: "A", percent: 100 }, { name: "B", percent: 98 }])]);
  await w.tick();
  assert.ok(!w.p("enshrouded").watchState && w.tab("enshrouded"), "one watch tier still unearned: watched");
  await w.gql([fae(false, [{ name: "A", cur: 60 }, { name: "B", cur: 60 }])]);
  await w.page([card(FAE, ENSH_ID, [{ name: "A", percent: 100 }, { name: "B", percent: 98 }])]);
  await w.tick();
  assert.strictEqual(w.p("enshrouded").watchState, "need-link", "the GQL minutes are enough");
  console.log("  OK  a tier counts as watched by its minutes or a full bar; one unearned tier keeps the entry watched");
}

async function testRoundsWithWatchStates() {
  for (const linked of [false, true]) {
    const w = await watchedEnshrouded(linked);
    w.bg.local.gameWaitUntil = { enshrouded: w.clock.now - MIN };
    await w.bg.storageChanged({ startDateEdit: { newValue: { slug: "enshrouded", ts: w.clock.now - MIN, nonce: "x" } } });
    await flush();
    assert.deepStrictEqual(clone(w.bg.local.retiredCampaignIds.enshrouded), [FAE.id], "watch complete: a new start date retires it");
    await w.tick();
    assert.ok(w.tab("enshrouded"), "and the entry is watched again");
  }
  const w = await world({ watchList: [ENSH] });
  await w.gql([fae(false, [{ name: "A", cur: 60 }, { name: "B", cur: 10 }])]);
  await w.page([card(FAE, ENSH_ID, [{ name: "A", percent: 100 }, { name: "B", percent: 16 }])]);
  await w.bg.storageChanged({ startDateEdit: { newValue: { slug: "enshrouded", ts: w.clock.now - MIN, nonce: "y" } } });
  assert.deepStrictEqual(clone((w.bg.local.retiredCampaignIds || {}).enshrouded || []), [], "an unearned watch tier is never retired");
  console.log("  OK  rounds: a watch-complete campaign can be retired by a new start date, an unearned one never");
}

async function testNeedLinkThatEndsIsNotInferredAsClaimed() {
  const w = await watchedEnshrouded(false);
  await w.gql([]);
  for (let i = 0; i < 3; i++) { await w.page([]); w.clock.advanceTo(w.clock.now + HOUR); }
  await w.page([]);
  assert.strictEqual(!!w.p("enshrouded").allComplete, false, "a card that goes away unclaimed is not 'all claimed'");
  console.log("  OK  a need-link card that disappears is never inferred as claimed");
}

// ---- 2. restricted campaigns ------------------------------------------------------------------------------------
async function testRestrictedOnlyGameRealCase() {
  const w = await world({ watchList: [DST] });
  await w.tick();
  await w.gql([skit(0)]);
  await w.page([skitCard([40, 0, 0])]);
  await w.tick();
  assert.deepStrictEqual([w.p(DST.slug).claimed, w.p(DST.slug).total], [0, 3], "the game entry owns the restricted campaign");
  const info = await w.bg.send({ type: "isWatchTab" }, w.bg.local.watchTabs[DST.slug]);
  assert.deepStrictEqual(clone(info.preferredChannels), SKIT.channels, "channels of the allow list are preferred");
  await w.onChannel(DST.slug, "drmindbenderphd");
  await w.gql([skit(1)]);
  await w.page([skitCard([100, 30, 0])], [SKIT_TIERS[0]]);
  await w.onChannel(DST.slug, "nanahugs"); // the channel changes halfway: it does not matter
  await w.gql([skit(2)]);
  await w.page([skitCard([100, 100, 50])], SKIT_TIERS.slice(0, 2));
  await w.tick();
  assert.deepStrictEqual([w.p(DST.slug).claimed, w.p(DST.slug).total], [2, 3]);
  assert.ok(w.tab(DST.slug));
  await w.gql([]); // the last one claimed: card and GQL record are gone
  await w.page([], SKIT_TIERS);
  await w.page([], SKIT_TIERS);
  await w.tick();
  const p = w.p(DST.slug);
  assert.deepStrictEqual([p.allComplete, p.claimed, p.total], [true, 3, 3]);
  assert.ok(!w.tab(DST.slug), "the tab closes");
  console.log("  OK  Don't Starve Together: 3 tiers, channel changed halfway, card gone -> 3/3 all claimed, tab closed");
}

async function testRustRuleAndPinnedException() {
  const rustTiers = (c) => gql(c, { tiers: [{ name: c.name }], linked: true });
  const w = await world({ watchList: [RUST] });
  await w.gql([rustTiers(TAC), rustTiers(GENERAL)]);
  await w.page([realCard({ campaign: TAC, percent: 100 }), realCard({ campaign: GENERAL, percent: 6 })], [TAC.name]);
  assert.deepStrictEqual(clone(w.p("rust").campaignIds), [GENERAL.id], "with a general campaign, streamer campaigns are not the game's");
  assert.ok(/not owned by any entry: "Rust Isles Tac Gloves" \(restricted to 2 channel/.test(w.logs()), "unowned campaigns are logged");

  const pinned = pinnedEntry("itsryanhiga");
  const w2 = await world({ watchList: [RUST, pinned] });
  await w2.gql([rustTiers(TAC)]);
  await w2.page([realCard({ campaign: TAC, percent: 50 })]);
  assert.strictEqual(w2.p("rust"), undefined, "a campaign of an @channel entry on the list stays with it");
  assert.ok(w2.p(pinned.slug));
  console.log("  OK  Rust rule kept; an @channel entry keeps its campaigns; unowned campaigns are logged");
}

// the entry is watched while the restricted campaign goes from half way to claimed
async function earnTac(w) {
  await w.gql([gql(TAC, { tiers: [{ name: TAC.name, cur: 30 }], linked: true })]);
  await w.page([realCard({ campaign: TAC, percent: 50 })]);
  await w.tick();
  await w.gql([gql(TAC, { tiers: [{ name: TAC.name, cur: 60, claimed: true }], linked: true })]);
  await w.page([realCard({ campaign: TAC, percent: 100 })], [TAC.name]);
}

async function testRestrictedDoneThenGeneralAppears() {
  const w = await world({ watchList: [RUST] });
  await earnTac(w);
  assert.strictEqual(w.p("rust").allComplete, true, "setup: only a restricted campaign, done");
  await w.gql([gql(TAC, { tiers: [{ name: TAC.name, cur: 60, claimed: true }], linked: true }), gql(GENERAL, { tiers: [{ name: GENERAL.name, cur: 5 }], linked: true })]);
  await w.page([realCard({ campaign: TAC, percent: 100 }), realCard({ campaign: GENERAL, percent: 8 })], [TAC.name]);
  await w.tick();
  assert.strictEqual(!!w.p("rust").allComplete, false);
  assert.ok(w.tab("rust"), "watched again for the general campaign");
  // the same when the general one is only in the GQL so far
  const w2 = await world({ watchList: [RUST] });
  await earnTac(w2);
  await w2.gql([gql(TAC, { tiers: [{ name: TAC.name, cur: 60, claimed: true }], linked: true }), gql(GENERAL, { tiers: [{ name: GENERAL.name, cur: 5 }], linked: true })]);
  await w2.page([realCard({ campaign: TAC, percent: 100 })], [TAC.name]);
  await w2.tick();
  assert.ok(!w2.p("rust") || !w2.p("rust").allComplete);
  assert.ok(w2.tab("rust"));
  console.log("  OK  a restricted campaign finishing first does not keep the game done once a general one appears");
}

async function testContentPrefersAllowListChannels() {
  const dom = new JSDOM(`<!doctype html><body>${["small:5", "klei_one:90", "klei_two:40"].map((s) => { const [n, v] = s.split(":"); return `<article><a data-a-target="preview-card-image-link" href="/${n}"></a><p>${v} viewers</p></article>`; }).join("")}</body>`);
  const { window } = dom;
  Object.defineProperty(window.HTMLElement.prototype, "innerText", { get() { return [...this.querySelectorAll("p")].map((p) => p.textContent).join("\n"); } });
  const src = read("content.js");
  const ctx = vm.createContext({ console: { log() {} }, document: window.document, location: { pathname: "/x", href: "https://www.twitch.tv/x" }, window: {}, MutationObserver: class {}, setInterval: () => 0, setTimeout: () => 0, clearInterval() {}, clearTimeout() {}, browser: { storage: { local: { get: () => Promise.resolve({ enabled: false }) }, onChanged: { addListener() {} } }, runtime: { sendMessage: () => Promise.resolve() } } });
  vm.runInContext(read("shared.js"), ctx);
  vm.runInContext(src.slice(src.indexOf("(() => {") + 8, src.lastIndexOf("})();")), ctx);
  const pick = vm.runInContext("pickBestChannel", ctx);
  assert.strictEqual(pick([], ["klei_one", "klei_two"]).name, "klei_two", "lowest viewers among the allow list");
  assert.strictEqual(pick(["klei_one", "klei_two"], ["klei_one", "klei_two"]).name, "small", "falls back to any drops channel");
  assert.strictEqual(pick([]).name, "small");
  console.log("  OK  the directory pick prefers the allow list and falls back to any channel");
}

// time passes while the Inventory tab keeps reporting scans with no card in them
async function scanning(w, ms) { for (let t = 0; t < ms; t += 4 * MIN) { await w.page([]); await w.run(4 * MIN); } }

// ---- 3. no reading ----------------------------------------------------------------------------------------------
async function testNoReadingPauses() {
  const w = await world({ watchList: [DST] });
  await w.tick();
  await w.onChannel(DST.slug, "somebody");
  await scanning(w, 2 * HOUR + 50 * MIN);
  assert.ok(w.tab(DST.slug), "not yet 3 h");
  await scanning(w, 20 * MIN);
  assert.ok(!w.tab(DST.slug), "3 h watched without a reading: paused");
  assert.notStrictEqual(w.phase(), "all-done", "waiting, not done");
  const ui = await popupRows(w);
  assert.ok(/no progress reading/.test(ui.text), ui.text);
  await scanning(w, 6 * HOUR + 4 * MIN);
  assert.ok(w.tab(DST.slug), "retried after 6 h");
  await w.onChannel(DST.slug, "somebody");
  await scanning(w, HOUR + 10 * MIN);
  assert.ok(!w.tab(DST.slug), "for 1 h");
  // a reading arrives: the pause is over
  await w.gql([skit(0)]);
  await w.page([skitCard([10, 0, 0])]);
  await w.tick();
  assert.ok(w.tab(DST.slug));
  console.log("  OK  3 h watched without a reading of its own: paused (not done), retried every 6 h for 1 h");
}

async function testReadingsAndOfflinePinnedDoNotPause() {
  const w = await world({ watchList: [DST] });
  await w.gql([skit(0)]);
  await w.tick();
  await w.onChannel(DST.slug, "somebody");
  for (let i = 0; i < 24; i++) { await w.page([skitCard([10, 0, 0])]); await w.run(10 * MIN); }
  assert.ok(w.tab(DST.slug), "an entry with readings is never paused by this");

  const pinned = pinnedEntry("sleepy");
  const w2 = await world({ watchList: [pinned] });
  await w2.tick();
  w2.bg.local.pinnedLive = { [pinned.slug]: { tabId: w2.bg.local.watchTabs[pinned.slug], state: "offline" } };
  await w2.run(5 * HOUR);
  assert.ok(w2.tab(pinned.slug), "offline time is not watched time");
  console.log("  OK  readings reset the count; an offline pinned channel does not count as watched");
}

module.exports = { world, gql, fae, skit, card, skitCard, popupRows, extract, DST, DST_ID, RUST, ENSH, SKIT, SKIT_TIERS, gameIdMap, MIN, HOUR, clone };

if (require.main === module) (async () => {
  try {
    await testExtractorSendsWhatWatchCompleteNeeds();
    await testNotLinkedIsFinished();
    await testLinkedOrUnknownWaitsToClaim();
    await testLinkingLaterResumesClaims();
    await testSubscriptionOnlyLeft();
    await testMinutesCountWithoutAFullBarAndUnearnedTiersKeepWatching();
    await testRoundsWithWatchStates();
    await testNeedLinkThatEndsIsNotInferredAsClaimed();
    await testRestrictedOnlyGameRealCase();
    await testRustRuleAndPinnedException();
    await testRestrictedDoneThenGeneralAppears();
    await testContentPrefersAllowListChannels();
    await testNoReadingPauses();
    await testReadingsAndOfflinePinnedDoNotPause();
    console.log("\nALL PASSED");
    process.exit(0);
  } catch (e) {
    console.error("\nFAILED:", e.stack || e.message);
    process.exit(1);
  }
})();
