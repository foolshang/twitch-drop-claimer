/**
 * diagnostics.test.js  (0.6.30)
 *
 * The capture of 2026-12-19 with a copy of the user's profile was followed by an integrity flag, exactly like
 * 2026-09-30: no more captures from a copy of a real profile. Instead the extension keeps, passively, a safe
 * SUMMARY of the Inventory GQL it already reads (inject.js): the response's structure (names / types / lengths),
 * per owned campaign its id, status, start / end, tiers with isClaimed and reward ids, per campaign id the count of
 * CLAIMED earnedDropRewards with the newest / oldest time, plus what real use answered (isClaimed ever true after a
 * claim, earned ids MATCH / DO NOT MATCH the cards'). It rides along in every bug report's state dump and the
 * popup's "Export diagnostics" button writes the same object to a local file.
 *
 * Real inject.js / content.js / background.js / popup.js; no browser, no network.
 */

const vm = require("vm");
const assert = require("assert");
const { resolveObjectURL } = require("buffer");
const { JSDOM } = require("jsdom");
const { realCard, parseCards, world, gqlCampaign, inventoryResponse, RUST, GENERAL } = require("./campaign-matching.test.js");
const { flush, read } = require("./claim-harness");
const { readFile } = require("./world-helpers");

const SECRET_USER = "user-secret-777";
const SECRET_TOKEN = "tok_abc_SECRET";
const SECRET_REWARD = "Secret Reward Name";
const BENEFIT = "benefit-id-1";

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

// a real-shaped Inventory response with things that must never reach the summary
function secretResponse({ isClaimed = false, claimedReward = true } = {}) {
  const camp = gqlCampaign(GENERAL);
  camp.timeBasedDrops = [{ id: "d1", name: "Tier", self: { currentMinutesWatched: 4, isClaimed }, benefitEdges: [{ benefit: { id: BENEFIT, name: "Benefit name" } }] }];
  const body = inventoryResponse([camp]);
  body.data.currentUser.id = SECRET_USER;
  body.data.currentUser.inventory.sessionToken = SECRET_TOKEN;
  body.data.currentUser.inventory.earnedDropRewards = {
    edges: claimedReward ? [
      { node: { id: "e1", item: { id: "i1", name: SECRET_REWARD }, campaign: { id: GENERAL.id }, status: "CLAIMED", earnedAt: "2026-12-18T06:00:00Z" } },
      { node: { id: "e2", item: { id: "i2", name: SECRET_REWARD + " 2" }, campaign: { id: "other-campaign" }, status: "CLAIMED", earnedAt: "2026-12-10T06:00:00Z" } },
    ] : [],
  };
  return body;
}

async function feed(w, body) {
  const camp = (await injectInventory(body)).find((s) => s.kind === "inventoryCampaigns");
  assert.ok(camp, "a snapshot is sent");
  await w.bg.send({ type: "gqlDropSignal", operationName: "Inventory", at: 0, signal: camp }, 1);
  return camp;
}
const diagOf = (w) => vm.runInContext("diagnosticsObject", w.bg.ctx)().then((o) => JSON.parse(JSON.stringify(o)));
const stateLines = (w) => vm.runInContext("allLogLinesWithState", w.bg.ctx)();

async function testSummaryHasNoTokenUserIdOrRawList() {
  const w = await world({ watchList: [RUST] });
  const camp = await feed(w, secretResponse());
  // inject.js: the structure is names / types / lengths only
  const structureText = JSON.stringify(camp.diag.structure);
  for (const secret of [SECRET_USER, SECRET_TOKEN, SECRET_REWARD, "Benefit name"]) assert.ok(!structureText.includes(secret), `structure has no value: ${secret}`);
  assert.ok(structureText.includes("sessionToken") && /"string"/.test(structureText), "it shows the key and its type: " + structureText.slice(0, 200));

  const d = await diagOf(w);
  const text = JSON.stringify(d);
  for (const secret of [SECRET_USER, SECRET_TOKEN, SECRET_REWARD, "Benefit name"]) assert.ok(!text.includes(secret), `the summary has no ${secret}`);
  assert.ok(!/"names"/.test(text), "no names");
  assert.ok(Object.values(d.earnedDropRewards).every((v) => !Array.isArray(v)), "no raw list of earned items");
  // what it must hold
  assert.strictEqual(d.campaignsOwnedByWatchList.length, 1);
  const c = d.campaignsOwnedByWatchList[0];
  assert.strictEqual(c.id, GENERAL.id);
  assert.strictEqual(c.entry, "rust");
  assert.strictEqual(c.status, "ACTIVE");
  assert.ok(c.startAt && c.endAt, "start / end");
  assert.deepStrictEqual(c.tiers, [{ isClaimed: false, benefits: [BENEFIT], requiredMinutes: null, requiredSubs: null, currentMinutes: 4 }]);
  assert.strictEqual(d.earnedDropRewards.claimedPerCampaign[GENERAL.id], 1);
  assert.strictEqual(d.earnedDropRewards.claimedItems, 2);
  assert.strictEqual(d.earnedDropRewards.newestEarnedAt, "2026-12-18T06:00:00.000Z");
  assert.strictEqual(d.earnedDropRewards.oldestEarnedAt, "2026-12-10T06:00:00.000Z");
  assert.ok(d.inventory && d.inventory.structure, "the structure is there");
  console.log("  OK  the summary: structure + owned campaigns (tiers, isClaimed, benefit ids) + earned counts; no token / user id / names / raw list");
}

async function testAnswersFromRealUse() {
  const w = await world({ watchList: [RUST] });
  await feed(w, secretResponse());
  let a = (await diagOf(w)).answers;
  assert.strictEqual(a.isClaimedEverTrue, false);
  assert.strictEqual(a.isClaimedTrueAfterAClaim, false);
  assert.strictEqual(a.earnedCampaignIdsMatchCards, "MATCH", "the earned id is the campaign in progress's id");
  // a claim happens, the next Inventory reads still say false, then one says true
  await w.bg.send({ type: "dropClaimed" }, 1);
  await feed(w, secretResponse());
  a = (await diagOf(w)).answers;
  assert.strictEqual(a.claimsObserved, 1);
  assert.strictEqual(a.inventoryReadsAfterAClaim, 1);
  assert.strictEqual(a.inventoryReadsAfterAClaimWithoutATrue, 1);
  assert.strictEqual(a.isClaimedTrueAfterAClaim, false, "still false after the claim");
  await feed(w, secretResponse({ isClaimed: true }));
  a = (await diagOf(w)).answers;
  assert.strictEqual(a.isClaimedEverTrue, true);
  assert.strictEqual(a.isClaimedTrueAfterAClaim, true, JSON.stringify(a));
  assert.ok(a.isClaimedFirstTrueAt);

  // ids that do not match the card's
  const w2 = await world({ watchList: [RUST] });
  const body = secretResponse();
  body.data.currentUser.inventory.earnedDropRewards.edges = [{ node: { id: "e", item: { id: "i", name: "x" }, campaign: { id: "not-the-card" }, status: "CLAIMED", earnedAt: "2026-12-18T06:00:00Z" } }];
  await feed(w2, body);
  assert.strictEqual((await diagOf(w2)).answers.earnedCampaignIdsMatchCards, "not yet seen");
  await w2.scan(parseCards({ cards: [realCard({ campaign: GENERAL, percent: 100 })], claimed: [GENERAL.name], watchList: [RUST] }), [[GENERAL.name, 1]]);
  assert.strictEqual((await diagOf(w2)).answers.earnedCampaignIdsMatchCards, "DO NOT MATCH");
  console.log("  OK  the answers: isClaimed true (after a claim), earned ids MATCH / DO NOT MATCH the cards' - recorded from real use");
}

async function testBugReportCarriesTheSummary() {
  const w = await world({ watchList: [RUST] });
  await feed(w, secretResponse());
  const lines = await stateLines(w);
  const i = lines.indexOf("=== state dump ===");
  assert.ok(i >= 0, "the state dump is there");
  const line = lines.slice(i).find((l) => l.startsWith("diagnostics: "));
  assert.ok(line, "the dump has a diagnostics line: " + lines.slice(i).map((l) => l.slice(0, 40)).join(" | "));
  const fromReport = JSON.parse(line.slice("diagnostics: ".length));
  assert.deepStrictEqual(fromReport, await diagOf(w), "the same object");
  assert.ok(!line.includes(SECRET_USER) && !line.includes(SECRET_TOKEN) && !line.includes(SECRET_REWARD));
  console.log("  OK  a bug report's state dump carries the summary");
}

async function testExportWritesTheSameContentToAFile() {
  const w = await world({ watchList: [RUST] });
  await feed(w, secretResponse());
  const saved = [];
  w.bg.ctx.browser.downloads.download = async (opts) => { saved.push({ filename: opts.filename, text: await resolveObjectURL(opts.url).text(), saveAs: opts.saveAs }); return 7; };
  w.bg.ctx.browser.downloads.search = () => Promise.resolve([{ state: "complete", filename: "C:\\dl\\twitch-drop-claimer-diagnostics.json" }]);
  const res = await w.bg.send({ type: "exportDiagnostics" }, 1);
  assert.deepStrictEqual(JSON.parse(JSON.stringify(res)), { ok: true, path: "C:\\dl\\twitch-drop-claimer-diagnostics.json" });
  assert.strictEqual(saved.length, 1);
  assert.strictEqual(saved[0].filename, "twitch-drop-claimer-diagnostics.json");
  assert.strictEqual(saved[0].saveAs, false);
  const inFile = JSON.parse(saved[0].text);
  assert.deepStrictEqual(inFile, await diagOf(w), "the file holds the same summary as the report");
  assert.ok(!saved[0].text.includes(SECRET_USER) && !saved[0].text.includes(SECRET_TOKEN) && !saved[0].text.includes(SECRET_REWARD));
  console.log("  OK  Export diagnostics writes a local file with the same content as the bug report's summary");
}

async function testPopupButton() {
  const dom = new JSDOM(readFile("popup.html").replace(/<script[^>]*src="[^"]*"[^>]*><\/script>/g, ""), { runScripts: "outside-only", url: "moz-extension://test/popup.html" });
  const w = dom.window;
  const sent = [];
  const data = { enabled: true, autoWatchEnabled: true };
  w.browser = {
    storage: { local: { get: () => Promise.resolve({ ...data }), set: () => Promise.resolve() }, session: { get: () => Promise.resolve({}) }, onChanged: { addListener() {} } },
    runtime: { sendMessage: (m) => { sent.push(m); return Promise.resolve(m.type === "exportDiagnostics" ? { ok: true, path: "C:\\dl\\d.json" } : {}); }, getManifest: () => ({ version: "0.0.0-test" }) },
    tabs: { query: () => Promise.resolve([]), create() {} },
  };
  Object.defineProperty(w.navigator, "language", { value: "en-US" });
  w.eval([readFile("i18n.js"), readFile("shared.js"), readFile("popup.js")].join("\n"));
  await new Promise((r) => setTimeout(r, 80));
  const btn = w.document.getElementById("exportDiag");
  assert.ok(btn && btn.textContent.trim(), "the button is there and translated");
  btn.click();
  await new Promise((r) => setTimeout(r, 60));
  assert.ok(sent.some((m) => m.type === "exportDiagnostics"), "it asks the background to export");
  assert.ok(/C:\\dl\\d\.json/.test(w.document.getElementById("exportDiagStatus").textContent), "it shows where the file went");
  console.log("  OK  popup: the Export diagnostics button asks the background and shows the saved path");
}

(async () => {
  await testSummaryHasNoTokenUserIdOrRawList();
  await testAnswersFromRealUse();
  await testBugReportCarriesTheSummary();
  await testExportWritesTheSameContentToAFile();
  await testPopupButton();
  console.log("ALL PASSED");
})().catch((e) => { console.error(e); process.exit(1); });
