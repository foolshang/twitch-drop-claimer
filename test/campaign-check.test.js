/**
 * campaign-check.test.js  (0.6.32): the extension finds out by itself whether a game was claimed before it was tracked,
 * and whether a finished game has a new campaign.
 *
 * Real inject.js extractors, background.js, content.js (on the campaigns-page fixture) and popup.js; fake clock, fake
 * tabs; no browser. The fixture and the DropCampaignDetails shape are NOT captures - see the fixture's header.
 */
const vm = require("vm");
const assert = require("assert");
const { JSDOM } = require("jsdom");
const { makeClock, makeBackground, flush, read } = require("./claim-harness");
const { popupRows, clone, MIN, HOUR } = require("./watch-complete-0632.test.js");
const { realCard, parseCards } = require("./campaign-matching.test.js");

const DAY = 24 * HOUR;
const CAMPAIGNS = /\/drops\/campaigns/;
const G = { rust: ["263490", "Rust"], dst: ["488634", "Don't Starve Together"], poe: ["1702520304", "Path of Exile 2"], ow: ["515025", "Overwatch"], ensh: ["737987407", "Enshrouded"], gone: ["999999", "Gone Game"] };
const gameIdMap = Object.fromEntries(Object.values(G));
const DST = { input: "Don't Starve Together", slug: "dont-starve-together" };
const POE = { input: "Path of Exile 2", slug: "path-of-exile-2" };
const RUST = { input: "Rust", slug: "rust" };
const ENSH = { input: "Enshrouded", slug: "enshrouded" };
const OW = { input: "Overwatch", slug: "overwatch" };

let T0 = 0; // set by world(): campaign dates are relative to the fake clock
const iso = (t) => new Date(t).toISOString();
// a campaign: tiers = [[reward name, minutes, subs]]; channels null | [names] | "absent"
const camp = (id, game, name, tiers, { channels = null, start = -10 * DAY, end = 30 * DAY, status = "ACTIVE" } = {}) => ({ id, game: G[game], name, tiers, channels, start, end, status });
const watch3 = (p) => [[`${p} Icon`, 30, 0], [`${p} Portrait`, 90, 0], [`${p} Trap`, 180, 0]];
const SKIT = camp("skit", "dst", "Skittering", watch3("Skittering"), { channels: ["klei_one", "klei_two"] });
const WEEK1 = camp("w1", "poe", "Week 1", [["W1 Wings", 60, 0]], { start: -10 * DAY });
const WEEK2 = camp("w2", "poe", "Week 2", [["W2 Portal", 60, 0]], { start: -1 * DAY });
const XMAS = camp("xmas", "rust", "Rustmas 2026", [1, 2, 3, 4, 5, 6].map((n) => [`Xmas ${n}`, 60 * n, 0]));
const XMAS_SUB = camp("xmassub", "rust", "Rustmas 2026", [["Sub Box", 0, 2]]);
const STREAMER = camp("str", "rust", "Streamer Gloves", [["Gloves", 60, 0]], { channels: ["somebody"], start: -1 * DAY });

const gqlGame = (c) => ({ id: c.game[0], displayName: c.game[1], name: c.game[1] });
const gqlBase = (c) => ({ id: c.id, name: c.name, status: c.status, startAt: iso(T0 + c.start), endAt: iso(T0 + c.end), game: gqlGame(c), self: { isAccountConnected: true } });
const gqlDrops = (c, claimed = 0) => c.tiers.map(([name, min, subs], i) => ({
  id: `${c.id}-d${i}`, name, requiredMinutesWatched: min, requiredSubs: subs,
  benefitEdges: [{ benefit: { id: c.tiers[i][3] || `${c.id}-b${i}`, name } }], self: { isClaimed: i < claimed, currentMinutesWatched: 0 },
}));
const gqlAllow = (c) => (c.channels === "absent" ? {} : { allow: { channels: c.channels && c.channels.map((n, i) => ({ id: String(i + 1), name: n })) } });

// the real inject.js: every signal it posts for one GQL response
async function extract(operationName, data, now = Date.now()) {
  const posted = [];
  const response = JSON.stringify([{ data }]);
  class At extends Date { static now() { return now; } }
  const window = { location: { origin: "https://www.twitch.tv" }, postMessage: (m) => posted.push(m.payload), fetch: () => Promise.resolve({ clone: () => ({ text: () => Promise.resolve(response) }) }) };
  function XHR() {}
  XHR.prototype.open = XHR.prototype.send = function () {};
  vm.runInContext(read("inject.js"), vm.createContext({ window, XMLHttpRequest: XHR, URL, TextDecoder, Promise, Date: At, JSON }));
  await window.fetch("https://gql.twitch.tv/gql", { body: JSON.stringify([{ operationName }]) });
  await new Promise((r) => setTimeout(r, 5));
  return clone(posted.map((p) => p.signal));
}

async function world({ watchList = [DST], local = {}, session = { tdcSessionStarted: 1 }, clock = makeClock(), tabs = new Map(), page = {} } = {}) {
  if (!T0 || clock.now === 1_000_000_000_000) T0 = clock.now;
  let nextId = 10 + tabs.size;
  const log = { created: [], removed: [] };
  const fakes = (browser) => {
  Object.assign(browser.tabs, {
    create: async (o) => { const t = { id: nextId++, windowId: 100, values: {}, ...o }; tabs.set(t.id, t); log.created.push(t); return t; },
    remove: async (id) => { tabs.delete(id); log.removed.push(id); },
    get: async (id) => { const t = tabs.get(id); if (!t) throw new Error("no tab"); return t; },
    query: async (q) => [...tabs.values()].filter((t) => (!q.windowId || t.windowId === q.windowId) && (q.pinned === undefined || !!t.pinned === q.pinned) && (!q.url || t.url.includes(q.url.replace(/^\*:\/\//, "").replace(/\*$/, "")))),
  });
  browser.windows.get = async (id) => ({ id });
  browser.sessions = { setTabValue: async (id, k, v) => { tabs.get(id).values[k] = v; }, getTabValue: async (id, k) => tabs.get(id) && tabs.get(id).values[k], getWindowValue: async () => true, setWindowValue: async () => {} };
  };
  const bg = await makeBackground({ clock, session, local: { watchList, gameIdMap, ...local }, setup: fakes });
  vm.runInContext(`getOrCreateWatchWindow = async () => ({ id: 100, freshlyCreated: false }); flashTabToStartPlayback = async () => {};`, bg.ctx);
  if (local.enabled !== false) Object.assign(bg.local, { enabled: true, autoWatchEnabled: true, tabQuota: 3 });

  const signal = async (signals, tabId = 1) => { for (const s of signals) await bg.send({ type: "gqlDropSignal", operationName: s.operationName || "x", at: clock.now, signal: s }, tabId); await flush(); };
  const w = {
    clock, bg, tabs, log, page: { campaigns: [], rows: {}, clicks: [], dashboardFails: false, ...page },
    // what Twitch has: the campaigns of the dashboard and of each row
    inventory: async (inProgress = [], earned = {}) => {
      const list = inProgress.map(([c, claimed]) => ({ ...gqlBase(c), ...gqlAllow(c), timeBasedDrops: gqlDrops(c, claimed) }));
      const edges = [];
      for (const [c, n] of earned) for (const d of gqlDrops(c).slice(0, n)) edges.push({ node: { status: "CLAIMED", campaign: { id: c.id }, item: { name: d.name }, earnedAt: iso(clock.now - HOUR) } });
      w.earned = edges;
      await signal(await extract("Inventory", { currentUser: { id: "1", inventory: { dropCampaignsInProgress: list, earnedDropRewards: { edges } } } }, clock.now));
    },
    dashboard: async (campaigns, tabId) => { await signal(await extract("ViewerDropsDashboard", { currentUser: { dropCampaigns: campaigns.map(gqlBase) } }, clock.now), tabId); },
    details: async (c, tabId) => { await signal(await extract("DropCampaignDetails", { user: { dropCampaign: { ...gqlBase(c), ...gqlAllow(c), timeBasedDrops: gqlDrops(c) } } }, clock.now), tabId); },
    scan: async (cards = [], claimed = []) => { await bg.send({ type: "inventoryProgress", campaigns: parseCards({ cards, claimed, watchList, gameIdMap }), claimed: claimed.map((n) => [n, 1]) }, 1); await flush(); },
    tick: async () => { await vm.runInContext("serialized(autoWatchTick)", bg.ctx); await flush(30); },
    // ms of time with the Inventory read and the scheduler running; entries get a channel once they have a tab
    watch: async (ms, { scans = true } = {}) => {
      const step = ms > 4 * HOUR ? 4 * MIN : MIN; // long waits in bigger steps (still within the scans' freshness)
      for (let t = 0; t < ms; t += step) {
        clock.advanceTo(clock.now + step);
        if (scans) await w.scan();
        await w.tick();
        for (const [slug, id] of Object.entries(bg.local.watchTabs || {})) if (!((bg.local.watchMeta || {})[slug] || {}).channel) await bg.send({ type: "directoryPicked", slug, channel: `ch_${slug}` }, id);
        if (w.visitTab() && !w.hold) await w.runVisit();
        if (w.visitTab() && w.hold) break; // held open for the test to look at
      }
    },
    visitTab: () => [...tabs.values()].find((t) => CAMPAIGNS.test(t.url) && t.values.tdcVisit),
    visits: () => log.created.filter((t) => CAMPAIGNS.test(t.url)),
    p: (slug) => clone((bg.local.campaignProgress || {})[slug]),
    tab: (slug) => !!(bg.local.watchTabs || {})[slug],
    logs: () => bg.logLines().join("\n"),
    // the visit tab loads: the real content.js on the fixture; Twitch answers the dashboard, then each row that is opened
    runVisit: async ({ seconds = 70 } = {}) => {
      const tab = w.visitTab();
      const dom = new JSDOM(read("test/fixtures/campaigns-page.html"));
      const doc = dom.window.document;
      for (const [gid, gone] of Object.entries(w.page.removeRows || {})) if (gone) for (const img of doc.querySelectorAll(`img[src*="ttv-boxart/${gid}_"]`)) img.closest(".row").remove();
      const clicked = [];
      for (const b of doc.querySelectorAll("button[aria-expanded]")) {
        b.addEventListener("click", () => {
          b.setAttribute("aria-expanded", "true");
          const gid = (b.querySelector("img").getAttribute("src").match(/ttv-boxart\/(\d+)/) || [])[1];
          const kind = b.closest(".row").getAttribute("data-fixture");
          w.page.clicks.push(`${kind}:${gid}`);
          if (kind === "open") clicked.push(...w.page.campaigns.filter((c) => c.game[0] === gid && c.status === "ACTIVE"));
        });
      }
      const timers = [];
      const ctx = vm.createContext({
        console: { log() {}, warn() {}, error() {} }, document: doc, window: dom.window, MutationObserver: dom.window.MutationObserver, Date: clock.FakeDate,
        location: { pathname: "/drops/campaigns", href: tab.url, search: "" }, setInterval: (fn) => timers.push(fn), clearInterval() {}, setTimeout: () => 0, clearTimeout() {},
        browser: { storage: { local: { get: async () => ({ enabled: bg.local.enabled !== false }) }, onChanged: { addListener() {} } }, runtime: { sendMessage: (m) => (w.page.send ? w.page.send(m, () => bg.send(m, tab.id)) : bg.send(m, tab.id)), onMessage: { addListener() {} } } },
      });
      vm.runInContext(read("shared.js"), ctx);
      vm.runInContext(read("content.js"), ctx);
      await flush(20);
      if (!w.page.dashboardFails) await w.dashboard(w.page.campaigns, tab.id);
      for (let s = 0; s < seconds && tabs.has(tab.id); s++) {
        clock.advanceTo(clock.now + 1000);
        for (const fn of timers) fn();
        await flush(30);
        while (clicked.length) {
          await w.details(clicked.shift(), tab.id);
          // the check ends on this answer: before content.js has another step to report its counts with
          if (w.page.endOnDetails) { await vm.runInContext('serialized(() => endVisit("done"))', bg.ctx); await flush(30); }
        }
      }
      await w.tick();
    },
  };
  return w;
}

const skitEarned = (n) => [[SKIT, n]];
async function dstWorld({ claimed = 3, channels, local } = {}) {
  const w = await world({ watchList: [DST], local });
  w.page.campaigns = [channels === undefined ? SKIT : { ...SKIT, channels }];
  await w.inventory([], skitEarned(claimed));
  await w.tick();
  return w;
}

// ---- D + B -------------------------------------------------------------------------------------------------------
async function testClaimedBeforeItWasTracked() {
  const w = await dstWorld();
  await w.watch(43 * MIN);
  assert.strictEqual(w.visits().length, 0, "44 min: not yet");
  w.hold = true;
  await w.watch(4 * MIN);
  const tab = w.visitTab();
  assert.ok(tab && tab.active === false && tab.pinned === true && tab.windowId === 100, "45 min: one background tab in the watch window");
  await w.runVisit();
  assert.deepStrictEqual(w.page.clicks, ["open:488634"], "only the row of the game is expanded");
  const p = w.p(DST.slug);
  assert.deepStrictEqual([p.allComplete, p.claimed, p.total], [true, 3, 3], JSON.stringify(p));
  assert.ok(!w.visitTab() && !w.tab(DST.slug), "both tabs closed");
  await w.scan([realCard({ campaign: { id: "skit", name: "Skittering", channels: SKIT.channels }, percent: 100, gameId: G.dst[0] })]);
  await w.tick();
  assert.strictEqual(w.p(DST.slug).allComplete, true, "a leftover card does not undo it");
  console.log("  OK  claimed before it was tracked: watched 45 min -> one visit -> 3/3 finished");
}

async function testStillSomethingToEarn() {
  const w = await dstWorld({ claimed: 2 });
  await w.watch(50 * MIN);
  assert.strictEqual(w.visits().length, 1);
  assert.ok(!w.visitTab() && !w.p(DST.slug) && w.tab(DST.slug), "2 of 3: keeps being watched");
  await w.watch(HOUR);
  assert.strictEqual(w.visits().length, 1, "stored details answer now: no second visit");
  const absent = await dstWorld({ channels: "absent" });
  await absent.watch(50 * MIN);
  assert.ok(absent.visits().length === 1 && !absent.p(DST.slug) && absent.tab(DST.slug), "allow.channels absent = unknown, never unrestricted, not finished");
  const none = await dstWorld({ claimed: 0 });
  await none.watch(50 * MIN);
  assert.ok(!none.p(DST.slug) && none.tab(DST.slug), "nothing in earnedDropRewards for it: not finished");
  console.log("  OK  2/3, missing from earnedDropRewards, or details unknown: not finished");
}

async function testNoTriggerWithoutScansOrWithAReading() {
  const w = await dstWorld();
  await w.watch(2 * HOUR, { scans: false });
  assert.strictEqual(w.visits().length, 0, "no Inventory scans: no check");
  const r = await dstWorld({ claimed: 1 });
  await r.inventory([[SKIT, 1]], skitEarned(1));
  for (let i = 0; i < 60; i++) { await r.scan([realCard({ campaign: { name: "Skittering Portrait" }, percent: 40, gameId: G.dst[0] })]); r.clock.advanceTo(r.clock.now + MIN); await r.tick(); }
  assert.ok(r.p(DST.slug) && r.visits().length === 0, "an entry with a reading is never checked");
  console.log("  OK  no check without scans, and none for an entry that has a reading");
}

// ---- E + C -------------------------------------------------------------------------------------------------------
async function finishedPoe(extra = {}) {
  const w = await world({ watchList: [POE], ...extra });
  w.page.campaigns = [WEEK1];
  await w.dashboard([WEEK1]);
  await w.details(WEEK1);
  await w.inventory([], [[WEEK1, 1]]);
  await w.tick();
  assert.strictEqual(w.p(POE.slug).allComplete, true, "setup: week 1 finished");
  if (w.visitTab()) await w.runVisit(); // the first daily look comes as soon as something is finished: nothing new yet
  assert.ok(!w.visitTab() && w.page.clicks.length === 0, "nothing new: nothing is expanded");
  return w;
}

async function testDailyLookFindsTheNextWeek() {
  const w = await finishedPoe();
  w.page.campaigns = [WEEK1, WEEK2];
  w.hold = true;
  w.clock.advanceTo(w.clock.now + DAY + MIN);
  await w.tick();
  assert.ok(w.visitTab(), "once a day, for a finished entry");
  await w.runVisit();
  assert.deepStrictEqual(w.page.clicks, ["open:1702520304"]);
  assert.deepStrictEqual(clone(w.bg.local.retiredCampaignIds[POE.slug]), ["w1"], "one new round, week 1 not counted");
  assert.ok(w.tab(POE.slug) && !w.visitTab(), "watched again with no user action");
  w.hold = false;
  await w.inventory([], [[WEEK1, 1]]);
  await w.tick();
  assert.ok(!(w.p(POE.slug) || {}).allComplete, "week 1 alone does not finish it");
  await w.inventory([], [[WEEK1, 1], [WEEK2, 1]]);
  await w.tick();
  assert.strictEqual(w.p(POE.slug).allComplete, true, "finished when week 2 is claimed");
  await w.watch(26 * HOUR);
  assert.deepStrictEqual(clone(w.bg.local.retiredCampaignIds[POE.slug]), ["w1"], "week 2 never reopens it again");
  assert.ok(!w.tab(POE.slug));
  console.log("  OK  PoE2: week 1 done, the daily look finds week 2, one new round, finished when week 2 is claimed");
}

async function testRustSubOnlyAndStreamerCampaigns() {
  const w = await world({ watchList: [RUST] });
  w.page.campaigns = [XMAS, XMAS_SUB];
  await w.dashboard(w.page.campaigns);
  await w.details(XMAS);
  await w.details(XMAS_SUB);
  await w.inventory([], [[XMAS, 6]]);
  await w.watch(2 * MIN);
  assert.strictEqual(w.p("rust").allComplete, true, "6/6 watch rewards + a sub-only campaign: finished: " + JSON.stringify(w.p("rust")));
  assert.ok(!w.p("rust").watchState && !w.tab("rust"), "and no 'subs-only' text");
  let ui = await popupRows(w);
  assert.ok(!/new campaign found/.test(ui.text), ui.text);
  // the in-progress list shows the sub-only one too: still finished
  await w.inventory([[XMAS_SUB, 0]], [[XMAS, 6]]);
  await w.watch(2 * MIN);
  assert.ok(w.p("rust").allComplete && !w.tab("rust"));

  w.page.campaigns = [XMAS, XMAS_SUB, STREAMER];
  w.page.clicks.length = 0;
  await w.watch(26 * HOUR);
  assert.strictEqual(w.page.clicks.filter((c) => c === "open:263490").length, 1, "a new streamer campaign: expanded once: " + w.page.clicks);
  assert.deepStrictEqual(clone(w.bg.local.ignoredCampaigns.rust), ["str"]);
  w.page.clicks.length = 0;
  await w.watch(26 * HOUR);
  assert.deepStrictEqual(w.page.clicks, [], "ignored: not expanded the next day");
  assert.ok(w.p("rust").allComplete && !w.tab("rust") && !(w.bg.local.roundState || {}).rust, "not reopened");
  console.log("  OK  Rust: sub-only campaign keeps it finished; streamer campaigns are expanded once and ignored");
}

async function testNoDailyLookWithoutAFinishedEntryAndFutureDate() {
  const w = await world({ watchList: [ENSH] });
  w.clock.advanceTo(w.clock.now + 3 * DAY);
  await w.tick();
  assert.strictEqual(w.visits().length, 0, "nothing finished: no daily look");
  const f = await finishedPoe();
  f.bg.local.gameWaitUntil = { [POE.slug]: f.clock.now + 10 * DAY };
  f.page.campaigns = [WEEK1, WEEK2];
  await f.dashboard([WEEK1, WEEK2]);
  await f.details(WEEK2);
  const before = f.visits().length;
  await f.watch(26 * HOUR);
  assert.ok(f.visits().length === before && !(f.bg.local.retiredCampaignIds || {})[POE.slug], "a future start date always wins");
  console.log("  OK  no daily look without a finished entry; a future start date wins");
}

async function testStaleEndedAndEmptyData() {
  const w = await world({ watchList: [DST] });
  await w.dashboard([SKIT]);
  await w.details(SKIT);
  w.clock.advanceTo(w.clock.now + 2 * DAY); // the list is two days old
  await w.inventory([], skitEarned(3));
  await w.tick();
  assert.strictEqual(w.p(DST.slug), undefined, "a stale list finishes nothing");
  const stored = clone(w.bg.local.campaignStore);
  await w.dashboard([]);
  await w.bg.send({ type: "gqlDropSignal", operationName: "ViewerDropsDashboard", signal: { kind: "campaignList", campaigns: [] } }, 1);
  assert.deepStrictEqual(clone(w.bg.local.campaignStore), stored, "an empty response deletes nothing");
  const e = await world({ watchList: [DST] });
  const over = { ...SKIT, end: -HOUR, status: "EXPIRED" };
  await e.dashboard([over, WEEK1]);
  await e.details(over);
  await e.inventory([], skitEarned(3));
  await e.tick();
  assert.ok(!e.bg.local.campaignStore.byId.skit && !e.p(DST.slug), "an ended campaign is not kept and finishes nothing");
  console.log("  OK  stale list, empty response and ended campaign");
}

// ---- the visit itself ------------------------------------------------------------------------------------------
const OWN = () => new Map([[1, { id: 1, windowId: 7, url: "https://www.twitch.tv/drops/campaigns", values: {}, pinned: false }]]);
async function openVisit(extra = {}) {
  const w = await world({ watchList: [DST], tabs: OWN(), ...extra });
  w.page.campaigns = [SKIT];
  await w.inventory([], skitEarned(3));
  await w.tick();
  w.hold = true;
  await w.watch(47 * MIN);
  assert.ok(w.visitTab(), "setup: a visit is open");
  return w;
}
const closed = (w, why) => { assert.ok(!w.visitTab(), `${why}: the visit tab is closed`); assert.ok(w.tabs.has(1) && !w.log.removed.includes(1), `${why}: the user's own campaigns tab is left alone`); };

const makeClockAt = (from) => { const c = makeClock(); c.now = from.now; return c; };

async function testEveryWayTheTabCloses() {
  let w = await openVisit();
  w.page.removeRows = { [G.dst[0]]: true };
  await w.runVisit();
  closed(w, "not found");

  w = await openVisit();
  w.page.dashboardFails = true;
  await w.runVisit({ seconds: 5 });
  assert.ok(w.visitTab(), "still waiting");
  w.clock.advanceTo(w.clock.now + 61_000);
  await w.tick();
  closed(w, "timeout");

  w = await openVisit();
  w.bg.local.enabled = false;
  await w.bg.storageChanged({ enabled: { oldValue: true, newValue: false } });
  await flush(30);
  closed(w, "switched off");

  w = await openVisit();
  const again = await world({ watchList: [DST], local: { ...clone(w.bg.local), enabled: false }, session: {}, clock: w.clock, tabs: w.tabs });
  closed(again, "browser restart");

  w = await openVisit();
  await w.bg.send({ type: "gqlDropSignal", operationName: "ViewerDropsDashboard", signal: { kind: "integrityFailed" } }, w.visitTab().id);
  await flush(30);
  closed(w, "refusal");
  assert.ok(/no campaign checks for 24 h/.test(w.logs()));
  const later = await world({ watchList: [DST], local: clone(w.bg.local), session: {}, clock: makeClockAt(w.clock), tabs: OWN() });
  await later.watch(2 * HOUR);
  assert.strictEqual(later.visits().length, 0, "the 24 h block survives a restart");
  delete later.bg.session.integrityFlag;
  await later.bg.send({ type: "checkCampaigns", slug: DST.slug }, 1);
  await flush(30);
  assert.strictEqual(later.visits().length, 0, "nor does the popup's button open it during the block");
  w.hold = false;
  await w.bg.send({ type: "gqlDropSignal", operationName: "Inventory", signal: { kind: "dropsOpOk" } }, 1);
  await w.watch(23 * HOUR);
  assert.strictEqual(w.visits().length, 1, "no retry for 24 h");

  // the tab cannot be opened: nothing is left behind
  w = await world({ watchList: [DST], tabs: OWN() });
  w.page.campaigns = [SKIT];
  await w.inventory([], skitEarned(3));
  const create = w.bg.ctx.browser.tabs.create;
  w.bg.ctx.browser.tabs.create = async (o) => { if (CAMPAIGNS.test(o.url)) throw new Error("boom"); return create(o); };
  await w.tick();
  await w.watch(50 * MIN);
  assert.strictEqual(w.bg.local.campaignVisit || null, null, "an error leaves no visit behind");
  console.log("  OK  the visit tab closes on not found / timeout / off / restart / refusal / error; the user's tab is never touched");
}

async function testSweepAndRefusedStates() {
  const w = await openVisit();
  await w.tick();
  assert.ok(w.visitTab(), "the scheduler's leftover sweep leaves the current visit alone");
  const r = await dstWorld();
  r.bg.session.integrityRepeat = 5;
  await r.watch(2 * HOUR);
  assert.strictEqual(r.visits().length, 0, "no visit while integrityRepeat is set");
  console.log("  OK  the sweep exempts the current visit; no visit while Twitch is refusing");
}

async function testLimits() {
  // two entries need a check at once: one visit at a time, each at most once a day, 3 a day - across a restart
  const list = [DST, ENSH, OW, RUST];
  const w = await world({ watchList: list, local: { tabQuota: 4 } });
  w.bg.local.tabQuota = 4;
  w.hold = true;
  await w.watch(50 * MIN);
  assert.strictEqual(w.visits().length, 1, "one visit at a time");
  w.clock.advanceTo(w.clock.now + 61_000);
  w.hold = false;
  await w.watch(10 * MIN);
  assert.strictEqual(w.visits().length, 3, "at most 3 a day");
  const again = await world({ watchList: list, local: clone(w.bg.local), session: {}, clock: w.clock });
  again.bg.local.tabQuota = 4;
  await again.watch(2 * HOUR);
  assert.strictEqual(again.visits().length, 0, "the counts survive a restart");
  console.log("  OK  one visit at a time, once a day per entry, 3 a day, across a restart");
}

async function testSeveralCampaignsAndNotOnThePage() {
  const a = camp("a", "dst", "A", [["A1", 30, 0]]);
  const b = camp("b", "dst", "B", [["B1", 30, 0]]);
  const w = await world({ watchList: [DST] });
  w.page.campaigns = [a, b];
  await w.inventory([], [[a, 1]]);
  await w.tick();
  await w.watch(50 * MIN);
  assert.ok(!w.p(DST.slug) && w.tab(DST.slug), "the second campaign is not claimed: not finished");
  const g = await world({ watchList: [{ input: "Gone Game", slug: "gone-game" }] });
  g.page.campaigns = [camp("g", "gone", "G", [["G1", 30, 0]])];
  await g.watch(50 * MIN);
  assert.ok(g.visits().length === 1 && !g.visitTab() && g.tab("gone-game"), "not on the page: closed, nothing decided");
  console.log("  OK  several campaigns are all waited for; a game not on the page closes the tab");
}

// an @channel entry follows the same rules for the campaigns that list its channel
async function testPinnedEntryAndShapes() {
  const pinned = { input: "@klei_one", slug: "channel:klei_one", channel: "klei_one", pinnedChannel: true };
  const w = await world({ watchList: [pinned] });
  await w.dashboard([SKIT, WEEK1]);
  await w.details(SKIT);
  await w.details(WEEK1); // not restricted: not the pinned entry's business
  await w.inventory([], skitEarned(3));
  await w.tick();
  const p = w.p(pinned.slug);
  assert.deepStrictEqual([p && p.allComplete, p && p.claimed], [true, 3], JSON.stringify(p));

  // shapes of allow other than the Inventory GQL's are "unknown", never "not restricted", and go to diagnostics
  const data = (allow) => ({ user: { dropCampaign: { ...gqlBase(SKIT), ...allow, timeBasedDrops: gqlDrops(SKIT) } } });
  const channelsOf = async (allow) => (await extract("DropCampaignDetails", data(allow))).find((s) => s.kind === "campaignDetails").details.channels;
  assert.strictEqual(await channelsOf({}), "unknown");
  assert.strictEqual(await channelsOf({ allow: null }), "unknown");
  assert.strictEqual(await channelsOf({ allow: { channels: ["a"] } }), "unknown");
  assert.strictEqual(await channelsOf({ allow: { isEnabled: false } }), "unknown");
  assert.strictEqual(await channelsOf({ allow: { channels: null } }), null);
  assert.deepStrictEqual(await channelsOf({ allow: { channels: [{ id: "1", name: "Aa" }] } }), ["aa"]);
  const odd = await world({ watchList: [DST] });
  await odd.details({ ...SKIT, channels: "absent" });
  await flush(30);
  assert.ok(/allow absent/.test(JSON.stringify(odd.bg.local.diagFacts)), JSON.stringify(odd.bg.local.diagFacts));

  // subscription rewards are claimed items too: only the reward names say which tiers were claimed
  const mixed = camp("mix", "ensh", "Mixed", [["Watch A", 60, 0], ["Sub B", 0, 1]]);
  const e = await world({ watchList: [ENSH] });
  await e.dashboard([mixed]);
  await e.details(mixed);
  await e.inventory([], [[mixed, 1]]);
  await e.tick();
  assert.strictEqual(e.p(ENSH.slug).watchState, "subs-only", "the watch reward is claimed, the sub one is not");
  console.log("  OK  @channel entry; unknown allow shapes; mixed watch + sub campaign");
}

// several tiers giving the SAME reward: every one counts, one claimed item never finishes it
async function testRepeatedRewards() {
  const tier = (min, subs = 0) => ["Coal", min, subs, "coal"];
  const same = camp("rep", "ensh", "Coal Rush", [tier(30), tier(60), tier(90)]);
  const mixed = camp("repmix", "ensh", "Coal Mix", [tier(30), tier(60), tier(90), tier(0, 1)]);
  const state = async (c, n, { details = true } = {}) => {
    const w = await world({ watchList: [ENSH] });
    await w.dashboard([c]);
    if (details) await w.details(c);
    await w.inventory(details ? [] : [[c, 0]], [[c, n]]);
    await w.tick();
    const p = w.p(ENSH.slug) || {};
    return p.allComplete ? "finished" : p.watchState || "not finished";
  };
  for (const n of [1, 2]) assert.strictEqual(await state(same, n), "not finished", `${n} of 3`);
  assert.strictEqual(await state(same, 3), "finished", "3 of 3");
  for (const n of [1, 2, 3]) assert.strictEqual(await state(mixed, n), "not finished", `mixed, ${n}: a claimed item may be the sub reward`);
  assert.strictEqual(await state(mixed, 4), "finished", "mixed, all 4");

  // the same from the Inventory record alone (no stored details)
  const ctx = vm.createContext({ console });
  vm.runInContext(read("shared.js"), ctx);
  const [rec] = (await extract("Inventory", { currentUser: { id: "1", inventory: { dropCampaignsInProgress: [{ ...gqlBase(same), ...gqlAllow(same), timeBasedDrops: gqlDrops(same) }], earnedDropRewards: { edges: [] } } } })).find((s) => s.kind === "inventoryCampaigns").campaigns;
  assert.strictEqual(rec.benefits, 3, "every reward of every tier, repeats included");
  for (const n of [1, 2, 3]) {
    ctx.args = [rec, n];
    assert.strictEqual(vm.runInContext('watchRewardsClaimed("rep", campaignInfo("rep", { metaById: { rep: args[0] } }), { byCampaign: { rep: { n: args[1], names: [] } } })', ctx), n === 3, `inventory record, ${n} of 3`);
  }
  console.log("  OK  repeated rewards: never finished from fewer items than the tiers give");
}

// a refusal somewhere else is not the visit's business; the visit tab's own refusal is
async function testWhoseRefusal() {
  const refuse = async (w, op, tabId) => { await w.bg.send({ type: "gqlDropSignal", operationName: op, signal: { kind: "integrityFailed", operationName: op } }, tabId); await flush(30); };
  const blocked = (w) => ((w.bg.local.visitState || {}).blockedUntil || 0) > w.clock.now;

  let w = await openVisit();
  await refuse(w, "Inventory", 1);
  assert.ok(w.visitTab() && !blocked(w), "one refusal in another tab leaves the visit alone");

  w = await openVisit();
  await refuse(w, "Inventory", 1);
  await refuse(w, "DropsInventoryRewardGroupStatus", 1); // a second operation: integrityFlag
  closed(w, "integrityFlag");
  assert.ok(blocked(w), "a flagged session: closed and blocked");

  w = await openVisit();
  vm.runInContext("refusalRun = { n: 4, lastAt: 0 }", w.bg.ctx); // four earlier ones with no success since
  await refuse(w, "Inventory", 1);
  closed(w, "integrityRepeat");
  assert.ok(blocked(w));

  for (const op of ["ViewerDropsDashboard", "DropCampaignDetails"]) {
    w = await openVisit();
    await w.dashboard([SKIT], w.visitTab().id); // even after it had answered
    await refuse(w, op, w.visitTab().id);
    closed(w, op + " refused");
    assert.ok(blocked(w), op + " refused in the visit tab: 24 h block");
  }

  w = await openVisit();
  await w.dashboard([SKIT], w.visitTab().id);
  await refuse(w, "Inventory", w.visitTab().id);
  closed(w, "other operation");
  assert.ok(!blocked(w), "another operation, dashboard fine: no 24 h block");
  assert.strictEqual(w.bg.local.visitState.visits.length, 1, "it counts as one of the 3");

  w = await openVisit();
  await refuse(w, "Inventory", w.visitTab().id);
  assert.ok(w.visitTab() && !blocked(w), "the dashboard may still be on its way");
  await w.dashboard([SKIT], w.visitTab().id);
  await flush(30);
  closed(w, "other operation, dashboard answers afterwards");
  assert.ok(!blocked(w), "it answered normally: no block");

  w = await openVisit();
  await refuse(w, "Inventory", w.visitTab().id);
  w.clock.advanceTo(w.clock.now + 61_000);
  await w.tick();
  closed(w, "other operation, no dashboard");
  assert.ok(blocked(w), "refused and the dashboard never answered: blocked");

  // inject.js reports a refused DropCampaignDetails (and a fine one does not end an episode)
  const refused = async (op) => {
    const posted = [];
    const response = JSON.stringify([{ errors: [{ message: "failed integrity check" }], data: null }]);
    const window = { location: { origin: "https://www.twitch.tv" }, postMessage: (m) => posted.push(m.payload.signal.kind), fetch: () => Promise.resolve({ clone: () => ({ text: () => Promise.resolve(response) }) }) };
    function XHR() {}
    XHR.prototype.open = XHR.prototype.send = function () {};
    vm.runInContext(read("inject.js"), vm.createContext({ window, XMLHttpRequest: XHR, URL, TextDecoder, Promise, Date, JSON }));
    await window.fetch("https://gql.twitch.tv/gql", { body: JSON.stringify([{ operationName: op }]) });
    await new Promise((r) => setTimeout(r, 5));
    return clone(posted);
  };
  assert.deepStrictEqual(await refused("DropCampaignDetails"), ["integrityFailed"]);
  const ok = await extract("DropCampaignDetails", { user: { dropCampaign: { ...gqlBase(SKIT), timeBasedDrops: gqlDrops(SKIT) } } });
  assert.ok(!ok.some((s) => s.kind === "dropsOpOk"), "a fine one is no proof either way");
  console.log("  OK  refusals: another tab leaves the visit alone unless flagged; the visit tab's own close it");
}

// what the real test needs to see in Export diagnostics / the state dump
async function testVisitDiagnostics() {
  const last = async (w) => clone(await vm.runInContext("diagnosticsObject()", w.bg.ctx)).lastCampaignCheck;
  const w = await dstWorld();
  await w.watch(50 * MIN);
  const d = await last(w);
  assert.deepStrictEqual([d.kind, d.endedBecause, d.dashboardAnswered, d.rowsFound, d.rowsClicked, d.detailsAnswers], ["noReading", "done", true, 1, 1, 1], JSON.stringify(d));
  assert.ok(Date.parse(d.startedAt) < Date.parse(d.endedAt), JSON.stringify(d));
  assert.deepStrictEqual(d.allowShapes, [{ keys: ["channels"] }]);
  assert.ok(!/klei_|skittering|dont-starve/i.test(JSON.stringify(d)), "no channel, reward or game names: " + JSON.stringify(d));
  const dump = (await vm.runInContext("stateDumpLines()", w.bg.ctx)).join("\n");
  assert.ok(/"lastCampaignCheck":\{"kind":"noReading"/.test(dump), "in the state dump too");

  // isEnabled is reported when present (behaviour unchanged: allow.channels still decides)
  const data = (allow) => ({ user: { dropCampaign: { ...gqlBase(SKIT), allow, timeBasedDrops: gqlDrops(SKIT) } } });
  const sig = async (allow) => (await extract("DropCampaignDetails", data(allow))).find((s) => s.kind === "campaignDetails");
  const off = await sig({ isEnabled: false, channels: [{ id: "1", name: "Aa", url: "x" }] });
  assert.deepStrictEqual([off.details.channels, off.allowShape], [["aa"], { keys: ["channels", "isEnabled"], isEnabled: false }]);
  const e = await world({ watchList: [DST] });
  await e.bg.send({ type: "gqlDropSignal", operationName: "DropCampaignDetails", signal: off }, 1);
  await flush(30);
  assert.ok(/isEnabled = false/.test(e.logs()), "and logged when seen");
  assert.deepStrictEqual((await last(e)), null);
  assert.ok(clone(await vm.runInContext("diagnosticsObject()", e.bg.ctx)).allowIsEnabledFalseSeen);

  const t = await openVisit();
  t.page.dashboardFails = true;
  await t.runVisit({ seconds: 5 });
  t.clock.advanceTo(t.clock.now + 61_000);
  await t.tick();
  const td = await last(t);
  assert.deepStrictEqual([td.endedBecause, td.dashboardAnswered, td.rowsFound, td.rowsClicked, td.detailsAnswers], ["timeout", false, 0, 0, 0], JSON.stringify(td));
  console.log("  OK  the last check is in Export diagnostics and the state dump, without names");
}

// the check can end right after the click: the counts go out at the click itself
async function testCountsAtTheClick() {
  const last = (w) => { const v = w.bg.local.campaignLastVisit; return [v.endedBecause, v.rowsFound, v.rowsClicked]; };
  const w = await openVisit();
  w.page.endOnDetails = true;
  await w.runVisit({ seconds: 5 });
  assert.deepStrictEqual(last(w), ["done", 1, 1], "ended on the first details answer");

  // the message is handled only after the visit is over
  const late = await openVisit();
  const held = [];
  late.page.endOnDetails = true;
  late.page.send = (m, send) => {
    if (m.type === "visitCounts") { held.push(send); return Promise.resolve(); }
    return send();
  };
  await late.runVisit({ seconds: 5 });
  assert.strictEqual(held.length, 1, "one click, one message");
  await held[0]();
  await flush(30);
  assert.deepStrictEqual(last(late), ["done", 1, 1], "a late count updates the record of that visit");
  await late.bg.send({ type: "visitCounts", rowsFound: 9, rowsClicked: 9 }, 1);
  await flush(30);
  assert.deepStrictEqual(last(late), ["done", 1, 1], "only from the visit tab");

  // a message that fails (rejects, or throws at once) never stops the click
  for (const fail of [() => Promise.reject(new Error("gone")), () => { throw new Error("gone"); }]) {
    const f = await openVisit();
    f.page.send = (m, send) => (m.type === "visitCounts" ? fail() : send());
    await f.runVisit();
    assert.deepStrictEqual(f.page.clicks, ["open:488634"], "the row is still clicked");
    assert.strictEqual(f.p(DST.slug).allComplete, true);
  }
  console.log("  OK  row counts are sent at the click, kept after the end, and never block the click");
}

async function testSwitchOffPopupAndRename() {
  const w = await finishedPoe({ local: { campaignCheckEnabled: false } });
  w.page.campaigns = [WEEK1, WEEK2];
  await w.dashboard([WEEK1, WEEK2]);
  await w.watch(26 * HOUR);
  assert.strictEqual(w.visits().length, 0, "switch off: no visit");
  assert.ok(w.p(POE.slug).allComplete, "details unknown: not reopened");
  const ui = await popupRows(w);
  assert.ok(/new campaign found/.test(ui.text), ui.text);
  assert.ok(ui.doc.querySelector(".game-status-row button.check-campaign"), "with a button that runs the check");
  await w.dashboard([WEEK1, WEEK2]);
  w.hold = true;
  await w.bg.send({ type: "checkCampaigns", slug: POE.slug }, 1);
  await flush(30);
  assert.ok(w.visitTab(), "the button opens the page");
  await w.runVisit();
  assert.ok(w.tab(POE.slug), "and the new week is watched");

  const r = await world({ watchList: [OW], local: { ignoredCampaigns: { overwatch: ["x"] } } });
  await vm.runInContext('applyResolvedSlug("overwatch", "overwatch-2")', r.bg.ctx);
  assert.deepStrictEqual(clone(r.bg.local.ignoredCampaigns), { "overwatch-2": ["x"] }, "a slug rename moves what is remembered");

  const dom = new JSDOM(read("popup.html"));
  assert.ok(dom.window.document.querySelector("#campaignCheck"), "the popup switch");
  assert.ok(dom.window.document.querySelector('[data-i18n="autooff_no_lookup"]'), "the auto-off note");
  console.log("  OK  switch off -> 'new campaign found' + button; rename; popup switch and auto-off note");
}

(async () => {
  const tests = [testClaimedBeforeItWasTracked, testStillSomethingToEarn, testNoTriggerWithoutScansOrWithAReading, testDailyLookFindsTheNextWeek,
    testRustSubOnlyAndStreamerCampaigns, testNoDailyLookWithoutAFinishedEntryAndFutureDate, testStaleEndedAndEmptyData, testEveryWayTheTabCloses,
    testSweepAndRefusedStates, testLimits, testSeveralCampaignsAndNotOnThePage, testPinnedEntryAndShapes, testRepeatedRewards, testWhoseRefusal, testVisitDiagnostics, testCountsAtTheClick, testSwitchOffPopupAndRename];
  let failed = 0;
  for (const f of tests) {
    try { await f(); } catch (e) { failed++; console.error(`FAILED ${f.name}:`, (e.stack || e.message).split("\n").slice(0, 7).join("\n")); if (!process.env.ALL) break; }
  }
  if (!failed) console.log("\nALL PASSED");
  process.exit(failed ? 1 : 0);
})();
