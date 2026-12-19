/**
 * earned-rewards.test.js  (0.6.29)
 *
 * Real capture (2026-12-19, an account with nothing in progress):
 *   - dropCampaignsInProgress is `null` - not [] - when no campaign is in progress. 0.6.28's extractor ignored
 *     a non-array, so the stored snapshot (the campaigns of an hour ago, ACTIVE with a tier unclaimed) lived
 *     for ever and the "still ACTIVE" guard held a finished campaign. A NORMAL answer (no errors[],
 *     data.currentUser.inventory present) with null is now an EMPTY snapshot; anything else (errors, integrity
 *     failure, no currentUser / inventory) leaves the old snapshot alone.
 *   - the response also has earnedDropRewards: edges[].node = { id, item{id,name}, campaign{id}, status,
 *     earnedAt }, newest first, every one CLAIMED (164 of 62 campaigns). Counting the CLAIMED items of a
 *     campaign id is the claimed count; the Claimed section's names are the fallback.
 *
 * Real inject.js / content.js / background.js; no browser, no network.
 */

const vm = require("vm");
const assert = require("assert");
const { realCard, parseCards, world, pinnedEntry, gqlCampaign, inventoryResponse, RUST, TAC, GENERAL, RUST_ID } = require("./campaign-matching.test.js");
const { flush, read } = require("./claim-harness");

// ---- inject.js ---------------------------------------------------------------------------------------
async function injectInventory(responseBody) {
  const posted = [];
  const nativeFetch = () => Promise.resolve({ clone: () => ({ text: () => Promise.resolve(JSON.stringify([responseBody])) }) });
  const win = { fetch: nativeFetch, postMessage: (m) => posted.push(m), location: { href: "https://www.twitch.tv/drops/inventory", origin: "https://www.twitch.tv" } };
  const sandbox = { console: { log() {}, warn() {}, error() {} }, Date, JSON, Math, Set, Map, Promise, RegExp, Object, Array, String, Number, window: win, XMLHttpRequest: function XMLHttpRequest() {} };
  sandbox.XMLHttpRequest.prototype = { open() {}, send() {}, addEventListener() {} };
  vm.runInContext(read("inject.js"), vm.createContext(sandbox));
  await win.fetch("https://gql.twitch.tv/gql", { method: "POST", body: JSON.stringify([{ operationName: "Inventory" }]) });
  await flush();
  return JSON.parse(JSON.stringify(posted.map((m) => m.payload.signal)));
}
const earnedEdge = (campaignId, name, { status = "CLAIMED", at = "2026-12-18T06:32:51.645Z" } = {}) => ({
  node: { id: `${campaignId}-${name}`, item: { id: `i-${name}`, name }, campaign: { id: campaignId }, status, earnedAt: at, __typename: "DropEarned" },
});
const withEarned = (body, edges, extra = {}) => {
  body.data.currentUser.inventory.earnedDropRewards = { edges, ...extra };
  return body;
};

// ---- background --------------------------------------------------------------------------------------
const sig = (c, extra = {}) => ({
  id: c.id, name: c.name, status: "ACTIVE", endAt: Date.parse("2026-12-30T00:00:00Z"), gameId: RUST_ID, gameName: "Rust",
  channels: c.channels || null, tiers: 1, tiersClaimed: 0, allClaimed: false, benefits: 1, claimFlags: "F", ...extra,
});
// what inject.js makes of earnedDropRewards: { id: [names] }
const earnedOf = (byId) => {
  const byCampaign = {};
  let total = 0;
  for (const [id, names] of Object.entries(byId)) { byCampaign[id] = { n: names.length, names }; total += names.length; }
  return { ok: true, total, edges: total, campaigns: Object.keys(byCampaign).length, newestAt: 1, oldestAt: 0, newestFirst: true, pageInfo: false, byCampaign };
};
const sendGql = (w, campaigns, earned, extra = {}) => w.bg.send({
  type: "gqlDropSignal", operationName: "Inventory", at: 0,
  signal: { kind: "inventoryCampaigns", operationName: "Inventory", campaigns, earned: earned || null, ...extra },
}, 1);
const sendUnreadable = (w, why) => w.bg.send({ type: "gqlDropSignal", operationName: "Inventory", at: 0, signal: { kind: "inventoryUnreadable", operationName: "Inventory", why } }, 1);
const logs = (w) => w.bg.logLines();

// ======================================================================================================
async function testNullWithoutErrorsIsAnEmptySnapshot() {
  const normal = inventoryResponse(null);
  normal.data.currentUser.inventory.gameEventDropsConnection = { edges: [] };
  const signals = await injectInventory(normal);
  const camp = signals.find((s) => s.kind === "inventoryCampaigns");
  assert.ok(camp, "a normal answer with dropCampaignsInProgress null yields a snapshot: " + JSON.stringify(signals));
  assert.deepStrictEqual(camp.campaigns, []);
  assert.strictEqual(camp.emptyWhy, "null");

  const w = await world({ watchList: [RUST] });
  await sendGql(w, [sig(GENERAL)]);
  assert.deepStrictEqual(Object.keys(w.bg.local.inventoryCampaigns.byId), [GENERAL.id], "sanity: an old snapshot is stored");
  await sendGql(w, camp.campaigns, null, { emptyWhy: camp.emptyWhy });
  assert.deepStrictEqual(Object.keys(w.bg.local.inventoryCampaigns.byId), [], "the null cleared the stored campaigns");
  assert.ok(logs(w).some((l) => /dropCampaignsInProgress is null in a normal response.*EMPTY snapshot/.test(l)), "logged which case it was: " + logs(w).slice(-4).join("\n"));
  console.log("  OK  null with no errors = an empty snapshot: the stored campaigns are cleared (and the case is logged)");
}

async function testNullWithErrorsOrNoInventoryKeepsTheOldSnapshot() {
  const bodies = {
    errors: { errors: [{ message: "service timeout" }], data: { currentUser: { id: "1", inventory: { dropCampaignsInProgress: null } } } },
    "integrity-error": { errors: [{ message: "failed integrity check" }], data: null },
    "no-currentUser": { data: { currentUser: null } },
    "no-inventory": { data: { currentUser: { id: "1", inventory: null } } },
  };
  for (const [why, body] of Object.entries(bodies)) {
    const signals = await injectInventory(body);
    assert.ok(!signals.some((s) => s.kind === "inventoryCampaigns"), `${why}: no snapshot is sent`);
    const un = signals.find((s) => s.kind === "inventoryUnreadable");
    assert.ok(un && un.why === why, `${why}: an inventoryUnreadable signal says why: ` + JSON.stringify(signals));

    const w = await world({ watchList: [RUST] });
    await sendGql(w, [sig(GENERAL)]);
    await sendUnreadable(w, un.why);
    assert.deepStrictEqual(Object.keys(w.bg.local.inventoryCampaigns.byId), [GENERAL.id], `${why}: the old snapshot is kept`);
    assert.ok(logs(w).some((l) => l.includes(`response not usable (${why})`) && /kept/.test(l)), `${why}: logged`);
  }
  console.log("  OK  null + errors / integrity failure / no currentUser / no inventory: the old snapshot is kept, and the case is logged");
}

async function testExtractorSummarisesEarnedRewards() {
  const body = withEarned(inventoryResponse([gqlCampaign(GENERAL)]), [
    earnedEdge(GENERAL.id, "A", { at: "2026-12-18T06:00:00Z" }),
    earnedEdge(GENERAL.id, "B", { at: "2026-12-18T05:00:00Z" }),
    earnedEdge(TAC.id, "C", { at: "2026-12-17T05:00:00Z" }),
    earnedEdge(TAC.id, "not claimed", { status: "UNCLAIMED" }),
  ]);
  const camp = (await injectInventory(body)).find((s) => s.kind === "inventoryCampaigns");
  const e = camp.earned;
  assert.ok(e && e.ok);
  assert.deepStrictEqual(e.byCampaign, { [GENERAL.id]: { n: 2, names: ["A", "B"] }, [TAC.id]: { n: 1, names: ["C"] } }, "only CLAIMED items count, per campaign id, as a summary (no raw list)");
  assert.strictEqual(e.total, 3);
  assert.strictEqual(e.edges, 4);
  assert.strictEqual(e.newestFirst, true);
  assert.strictEqual(e.pageInfo, false);
  const none = (await injectInventory(inventoryResponse([gqlCampaign(GENERAL)]))).find((s) => s.kind === "inventoryCampaigns");
  assert.strictEqual(none.earned, null, "no earnedDropRewards in the response: null");
  console.log("  OK  inject.js: earnedDropRewards becomes a per-campaign summary of the CLAIMED items");
}

async function testCardNamesDoNotMatchButEarnedHasTheRightCount() {
  const watchList = [RUST];
  const w = await world({ watchList });
  await sendGql(w, [sig(GENERAL)], earnedOf({ [GENERAL.id]: ["Reward"] }));
  // the card is at 100% but its reward name is NOT in the Claimed section (a name that differs from the card's)
  await w.scan(parseCards({ cards: [realCard({ campaign: GENERAL, percent: 100 })], claimed: ["Something else"], watchList }), [["Something else", 1]]);
  const p = w.progress("rust");
  assert.strictEqual(p.claimed, 1, "earnedDropRewards says 1 claimed: " + JSON.stringify(p));
  assert.strictEqual(p.allComplete, true);
  assert.ok(logs(w).some((l) => /\[claimed count\] earnedDropRewards says 1\/1/.test(l)), "logged where the count came from: " + logs(w).slice(-4).join("\n"));
  assert.ok(logs(w).some((l) => /\[earnedDropRewards\] campaign ids MATCH/.test(l)), "the id match is logged once");
  console.log("  OK  names do not match the Claimed section but earnedDropRewards has the count: claimed counted by campaign id");
}

async function testSeveralCampaignsOfOneGameAreCountedPerCampaignId() {
  const watchList = [RUST, pinnedEntry("itsryanhiga")];
  const w = await world({ watchList });
  // the general campaign (Rust) and a channel-restricted one (@itsryanhiga); only the restricted one has a claimed reward
  await sendGql(w, [sig(GENERAL), sig(TAC)], earnedOf({ [TAC.id]: ["Tac Gloves"] }));
  // a same-named reward of an OLDER campaign sits in the Claimed section: by names the general campaign would look claimed
  const cards = parseCards({ cards: [realCard({ campaign: GENERAL, percent: 100 }), realCard({ campaign: TAC, percent: 100 })], claimed: [GENERAL.name], watchList });
  await w.scan(cards, [[GENERAL.name, 1]]);
  const rust = w.progress("rust");
  const tac = w.progress("channel:itsryanhiga");
  assert.strictEqual(tac.claimed, 1, "the restricted campaign: its own claimed item: " + JSON.stringify(tac));
  assert.strictEqual(rust.claimed, 0, "the general campaign is not claimed - the old same-named reward does not count: " + JSON.stringify(rust));
  assert.ok(!rust.allComplete && tac.allComplete);
  console.log("  OK  one game, several campaigns: counted separately by campaign id (a same-named old reward does not leak)");
}

async function testWithoutEarnedTheNamesAreTheFallback() {
  const watchList = [RUST];
  const w = await world({ watchList });
  await sendGql(w, [sig(GENERAL)], null); // no earnedDropRewards
  await w.scan(parseCards({ cards: [realCard({ campaign: GENERAL, percent: 100 })], claimed: [GENERAL.name], watchList }), [[GENERAL.name, 1]]);
  assert.strictEqual(w.progress("rust").claimed, 1, "counted by the Claimed section's names");
  assert.ok(logs(w).some((l) => /\[earnedDropRewards\] not in this Inventory response.*fallback/.test(l)), "logged once: " + logs(w).slice(-4).join("\n"));
  assert.ok(!logs(w).some((l) => /\[claimed count\]/.test(l)));
  console.log("  OK  earnedDropRewards missing: the Claimed section's names are the fallback");
}

async function testIdsThatDoNotMatchAreNotUsed() {
  const watchList = [RUST];
  const w = await world({ watchList });
  await sendGql(w, [sig(GENERAL)], earnedOf({ "some-other-id": ["x", "y"] }));
  await w.scan(parseCards({ cards: [realCard({ campaign: GENERAL, percent: 100 })], claimed: [GENERAL.name], watchList }), [[GENERAL.name, 1]]);
  assert.strictEqual(w.progress("rust").claimed, 1, "names still decide");
  assert.ok(logs(w).some((l) => /campaign ids DO NOT MATCH.*NOT used/.test(l)), "the mismatch is logged: " + logs(w).slice(-4).join("\n"));
  console.log("  OK  campaign ids that do not match the cards': earnedDropRewards is not used, and the mismatch is logged");
}

async function testCardGoneEarnedConfirmsWhileTheGqlStillSaysActive() {
  const watchList = [RUST];
  const mk = async (earned) => {
    const w = await world({ watchList });
    Object.assign(w.bg.local, { watchTabs: { rust: 11 }, watchMeta: { rust: { channel: "someone", tabId: 11, watchStartedAt: 1 } } });
    await sendGql(w, [sig(GENERAL)], null);
    await w.scan(parseCards({ cards: [realCard({ campaign: GENERAL, percent: 60 })], claimed: [], watchList }), []);
    assert.ok(w.progress("rust").total > 0 && !w.progress("rust").allComplete, "sanity: read at 60%");
    const need = vm.runInContext("REQUIRED_MISSING_SCANS", w.bg.ctx);
    for (let i = 0; i < need; i++) await w.scan([], []); // the card is gone; the Claimed section lists nothing (the guard holds)
    await sendGql(w, [sig(GENERAL)], earned); // a later Inventory GQL: still ACTIVE, but earnedDropRewards lists the reward
    return w;
  };
  const w = await mk(earnedOf({ [GENERAL.id]: ["Reward"] }));
  assert.strictEqual(w.progress("rust").allComplete, true, "done: " + JSON.stringify(w.progress("rust")));
  assert.ok(!w.bg.local.watchTabs.rust, "its tab is closed");
  assert.ok(logs(w).some((l) => /earnedDropRewards lists .*confirmed fully claimed.*\[layer: earnedDropRewards\]/.test(l)), "the deciding layer is logged: " + logs(w).slice(-3).join("\n"));
  const w2 = await mk(null);
  assert.ok(!w2.progress("rust").allComplete, "without earnedDropRewards nothing decides yet (guard)");
  console.log("  OK  card gone: earnedDropRewards confirms done (layer logged) while the GQL still lists the campaign as ACTIVE");
}

(async () => {
  await testNullWithoutErrorsIsAnEmptySnapshot();
  await testNullWithErrorsOrNoInventoryKeepsTheOldSnapshot();
  await testExtractorSummarisesEarnedRewards();
  await testCardNamesDoNotMatchButEarnedHasTheRightCount();
  await testSeveralCampaignsOfOneGameAreCountedPerCampaignId();
  await testWithoutEarnedTheNamesAreTheFallback();
  await testIdsThatDoNotMatchAreNotUsed();
  await testCardGoneEarnedConfirmsWhileTheGqlStillSaysActive();
  console.log("ALL PASSED");
})().catch((e) => { console.error(e); process.exit(1); });
