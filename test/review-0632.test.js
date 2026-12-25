/**
 * review-0632.test.js  (0.6.32 r6, fixes from the review of r5)
 *
 *  1. A finished game recorded by 0.6.30 / 0.6.31 (no generalIds field) was reopened by a streamer campaign.
 *  2. A leftover, already complete streamer campaign finished a game that was never watched.
 *  3. The 3 h safety net counted time while the Inventory was not being read at all.
 *  4. #45: many refusals with no success between them warn; #46: "overwatch" -> "overwatch-2", and slugs
 *     learned from the Inventory GQL's game.slug.
 */
const assert = require("assert");
const { world, gql, skit, card, skitCard, popupRows, extract, DST, DST_ID, RUST, SKIT, SKIT_TIERS, gameIdMap, MIN, HOUR, clone } = require("./watch-complete-0632.test.js");
const { realCard, gqlCampaign, GENERAL, TAC, RUST_ID } = require("./campaign-matching.test.js");
const { flush } = require("./claim-harness");

const scanning = async (w, ms, cards = [], claimed = []) => { for (let t = 0; t < ms; t += 4 * MIN) { await w.page(cards, claimed); await w.run(4 * MIN); } };
const tac = (cur, claimed = false, linked = true) => gql(TAC, { tiers: [{ name: TAC.name, cur, claimed }], linked });
const tacCard = (percent) => realCard({ campaign: TAC, percent });

// ---- 1. records of 0.6.30 / 0.6.31 ------------------------------------------------------------------------------
async function testOldRecordKeepsItsGeneralCampaign() {
  const base = { campaignIds: [GENERAL.id], total: 6, campaignNames: [GENERAL.name], updatedAt: 1, missingScans: 0 };
  const cases = {
    finished: { ...base, claimed: 6, allComplete: true },
    "partly done": { ...base, claimed: 2, allComplete: false },
    expired: { ...base, claimed: 2, allComplete: false, expired: true },
    "finished, no ids": { total: 6, claimed: 6, allComplete: true },
  };
  for (const [name, record] of Object.entries(cases)) {
    const w = await world({ watchList: [RUST], local: { campaignProgress: { rust: clone(record) } } });
    await w.gql([tac(20)]);
    await w.page([tacCard(33)]);
    await w.tick();
    const p = w.p("rust");
    assert.deepStrictEqual([p.total, p.claimed, !!p.restrictedOnly], [record.total, record.claimed, false], `${name}: the record is untouched`);
    if (record.allComplete || record.expired) assert.ok(!w.tab("rust"), `${name}: no tab opens`);
  }
  console.log("  OK  a record written by 0.6.30 / 0.6.31 is not reopened by a streamer campaign");
}

// ---- 2. leftovers -----------------------------------------------------------------------------------------------
async function testLeftoverDoesNotFinishAGame() {
  const leftovers = {
    "claimed": [tac(60, true), [TAC.name]],
    "100%, waiting to claim": [tac(60), []],
    "100%, not linked": [tac(60, false, false), []],
  };
  for (const [name, [record, claimed]] of Object.entries(leftovers)) {
    const w = await world({ watchList: [RUST] });
    await w.gql([record]);
    await w.page([tacCard(100)], claimed);
    await w.tick();
    assert.ok(w.tab("rust"), `${name}: watched`);
    const p = w.p("rust") || {};
    assert.ok(!p.allComplete && !p.watchState, `${name}: not finished`);
    assert.notStrictEqual(w.phase(), "all-done");
    await w.onChannel("rust", "somebody");
    await scanning(w, 3 * HOUR + 20 * MIN, [tacCard(100)], claimed);
    assert.ok(!w.tab("rust"), `${name}: the leftover card does not reset the 3 h`);
    assert.ok(/without one progress reading/.test(w.logs()));
    assert.notStrictEqual(w.phase(), "all-done", "waiting, not done");
  }
  // claimed by the extension after the first reading: still nothing was earned here
  const w = await world({ watchList: [RUST] });
  await w.gql([tac(60)]);
  await w.page([tacCard(100)]);
  await w.tick();
  await w.gql([tac(60, true)]);
  await w.page([tacCard(100)], [TAC.name]);
  await w.page([], [TAC.name]);
  await w.page([], [TAC.name]);
  await w.tick();
  assert.ok(w.tab("rust") && !(w.p("rust") || {}).allComplete, "a claim of a full leftover is not earning it");
  console.log("  OK  a leftover complete streamer campaign never finishes a game that was not seen earning it");
}

async function testEarnedRestrictedSurvivesARestart() {
  const skitTiers = (claimed, cur) => gql(SKIT, { tiers: SKIT_TIERS.map((name, i) => ({ name, claimed: i < claimed, cur: cur[i] })), linked: true, gameName: "Don't Starve Together", gameId: DST_ID });
  const w = await world({ watchList: [DST] });
  await w.gql([skit(0)]);
  await w.page([skitCard([30, 0, 0])]);
  await w.tick();
  await w.gql([skitTiers(1, [60, 20, 0])]);
  await w.page([skitCard([100, 33, 0])], [SKIT_TIERS[0]]);
  // browser restart: a new background page on the same local storage, no watch tab left
  const w2 = await world({ watchList: [DST], local: clone(w.bg.local), session: {} });
  await w2.gql([]);
  await w2.page([], SKIT_TIERS);
  await w2.page([], SKIT_TIERS);
  await w2.tick();
  const p = w2.p(DST.slug);
  assert.deepStrictEqual([p.allComplete, p.claimed, p.total], [true, 3, 3], JSON.stringify(p));
  assert.ok(!w2.tab(DST.slug));
  console.log("  OK  Don't Starve Together: still 3/3 across a restart, card gone before a 3/3 scan");
}

// ---- 3. no Inventory scans --------------------------------------------------------------------------------------
async function testNoScansNoPause() {
  const w = await world({ watchList: [DST] });
  await w.tick();
  await w.onChannel(DST.slug, "somebody");
  await w.run(8 * HOUR);
  assert.ok(w.tab(DST.slug), "the Inventory is not being read: nothing is paused");
  await w.page([]); // one scan, then silence again: only the time around it counts
  await w.run(8 * HOUR);
  assert.ok(w.tab(DST.slug));
  await scanning(w, 3 * HOUR + 20 * MIN);
  assert.ok(!w.tab(DST.slug), "with scans arriving (empty ones too) it is paused");
  console.log("  OK  the 3 h safety net only counts time while Inventory scans arrive");
}

async function testRoundCountNeedsScans() {
  const round = { phase: "searching", watchedMs: 0, retiredNames: {}, attempt: 0, budgetMs: 3 * HOUR };
  const w = await world({ watchList: [RUST], local: { roundState: { rust: round } } });
  w.bg.local.roundState = { rust: { ...round, lastCountAt: w.clock.now } };
  await w.tick();
  await w.run(8 * HOUR);
  assert.ok(w.tab("rust") && w.bg.local.roundState.rust.phase === "searching", "no Inventory scan: the round's 3 h do not run");
  await scanning(w, 3 * HOUR + 20 * MIN);
  assert.strictEqual(w.bg.local.roundState.rust.phase, "no-new", "with scans arriving they do");
  console.log("  OK  the 3 h of a new round only count while Inventory scans arrive");
}

// ---- 4a. #45 ----------------------------------------------------------------------------------------------------
async function testRepeatedRefusalsWarn() {
  const w = await world({ watchList: [RUST] });
  const signal = async (kind) => { await w.bg.send({ type: "gqlDropSignal", operationName: "DropsInventoryRewardGroupStatus", at: 0, signal: { kind } }, 1); await flush(); };
  const refuse = async (n) => { for (let i = 0; i < n; i++) { await signal("integrityFailed"); await signal("integrityFailed"); w.clock.advanceTo(w.clock.now + 15 * MIN); } };
  const repeat = () => w.bg.session.integrityRepeat || null;

  await refuse(3);
  await signal("dropsOpOk");
  await refuse(4);
  assert.strictEqual(repeat(), null, "3, a success, then 4: no warning (#47 / #48 had at most 3)");
  await refuse(1);
  assert.strictEqual(repeat(), 5, "the 5th in a row warns, 15 min apart or not");
  assert.ok(!w.bg.session.integrityFlag, "but claims are not stopped");
  assert.strictEqual((await w.bg.send({ type: "claimAsk", key: "c:t" })).allowed, true);
  await signal("dropsOpOk");
  assert.strictEqual(repeat(), null, "a success clears it");
  console.log("  OK  5 refusals in a row warn without stopping auto-claim; a success clears it");
}

// ---- 4b. #46 ----------------------------------------------------------------------------------------------------
const OW = { input: "Overwatch", slug: "overwatch", gameId: "515025", startNote: 1 };

async function testOverwatchFallback() {
  for (const type of ["directoryUnknownCategory", "directoryInvalid"]) {
    const rec = { claimed: 1, total: 3, campaignIds: ["o1"], generalIds: ["o1"], updatedAt: 1 };
    const w = await world({ watchList: [OW], local: { campaignProgress: { overwatch: rec }, retiredCampaignIds: { overwatch: ["old"] } } });
    await w.tick();
    await w.bg.send({ type, slug: "overwatch", gameName: "Overwatch" }, w.bg.local.watchTabs.overwatch);
    await flush(30);
    assert.strictEqual(w.bg.local.watchList[0].slug, "overwatch-2", type);
    assert.strictEqual(w.p("overwatch-2").total, 3, "progress moved");
    assert.strictEqual(w.p("overwatch"), undefined);
    assert.deepStrictEqual(clone(w.bg.local.retiredCampaignIds["overwatch-2"]), ["old"]);
    assert.ok(w.tab("overwatch-2") && !w.tab("overwatch"));
    assert.ok(!w.tabs.some((u) => /\/search/.test(u)), "no search needed");
  }
  console.log("  OK  an invalid 'overwatch' category becomes overwatch-2, state and all");
}

async function testSlugLearnedFromInventory() {
  const renamed = () => {
    const c = gqlCampaign({ id: "g1", name: "Renamed drops", channels: null }, { gameName: "Old Name", gameId: "999" });
    c.game.slug = "new-name";
    return c;
  };
  const signal = await extract([renamed()]);
  assert.strictEqual(signal.campaigns[0].gameSlug, "new-name");

  const entry = { input: "Old Name", slug: "old-name", gameId: "999" };
  const ok = await world({ watchList: [entry] });
  await ok.gql([renamed()]);
  await flush(30);
  assert.strictEqual(ok.bg.local.watchList[0].slug, "old-name", "a slug not known to be invalid is left alone");

  const bad = await world({ watchList: [entry], local: { invalidSlugs: { "old-name": Date.now() + 10 * 365 * 24 * HOUR } } });
  await bad.gql([renamed()]);
  await flush(30);
  assert.strictEqual(bad.bg.local.watchList[0].slug, "new-name");
  assert.strictEqual(bad.bg.local.gameSlugMap["999"], "new-name");
  console.log("  OK  an invalid slug is replaced by game.slug from the Inventory GQL (matched by game id)");
}

(async () => {
  try {
    await testOldRecordKeepsItsGeneralCampaign();
    await testLeftoverDoesNotFinishAGame();
    await testEarnedRestrictedSurvivesARestart();
    await testNoScansNoPause();
    await testRoundCountNeedsScans();
    await testRepeatedRefusalsWarn();
    await testOverwatchFallback();
    await testSlugLearnedFromInventory();
    console.log("\nALL PASSED");
    process.exit(0);
  } catch (e) {
    console.error("\nFAILED:", e.stack || e.message);
    process.exit(1);
  }
})();
