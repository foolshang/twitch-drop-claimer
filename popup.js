/**
 * popup.js - main on/off switch + status, game watch-list, auto-watch,
 * tab quota / priority, auto-off settings, UI language.
 * toSlug/parseWatchList/channelFromUrl/directoryUrl come from shared.js;
 * I18N_LANGS/i18nResolveLang/i18nT/i18nLocale/applyI18n come from i18n.js.
 */

const DEFAULT_TAB_QUOTA = 3;

// current UI language - resolved from storage `uiLang` / the browser locale on
// load, updated by the language picker. Every user-facing string goes through
// t() with this.
let LANG = "en";
const t = (key, params) => i18nT(LANG, key, params);

function relativeTime(ts) {
  if (!ts) return null;
  const diffMin = Math.round((Date.now() - ts) / 60000);
  if (diffMin < 1) return t("time_just_now");
  if (diffMin < 60) return t("time_min_ago", { n: diffMin });
  const diffHr = Math.round(diffMin / 60);
  if (diffHr < 24) return t("time_hour_ago", { n: diffHr });
  return t("time_day_ago", { n: Math.round(diffHr / 24) });
}

function formatDate(ts) {
  if (!ts) return null;
  const d = new Date(ts);
  return d.toLocaleDateString(i18nLocale(LANG), { month: "short", day: "numeric" });
}

// like formatDate but also shows HH:MM when the timestamp isn't local midnight
// (the per-game "watch from" picker now carries a time of day, not just a date)
function formatDateTime(ts) {
  if (!ts) return null;
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return null;
  const opts = { month: "short", day: "numeric" };
  if (d.getHours() !== 0 || d.getMinutes() !== 0) {
    opts.hour = "2-digit";
    opts.minute = "2-digit";
  }
  return d.toLocaleString(i18nLocale(LANG), opts);
}

// The date and the user's EDIT of it are written in ONE storage write. background.js starts / schedules / moves / cancels a
// round only for an edit record (startDateEdit), never for a change of gameWaitUntil itself: that map is also rewritten by
// the extension (a renamed slug moves its date), and a late onChanged event for such a rewrite is not the user's doing.
// The nonce makes every edit a change; input lets the background find the entry if its slug was renamed meanwhile.
// An edit is written ONLY when the user really changed the value: blur always commits, and a commit of the value that is
// already there (focus + blur, the same time typed in another format, the day already selected) is not an edit.
//  - compared with the value stored NOW for the slug (0 = none);
//  - a popup drawn before the entry was renamed has no stored value for its slug any more: there it is compared with the
//    value the popup was DRAWN with (`drawn`), which is also sent along (`was`).
// Returns true if an edit was written.
async function setGameWaitUntil(game, ts, drawn = null) {
  const cfg = await browser.storage.local.get(["gameWaitUntil", "watchList"]);
  const gameWaitUntil = { ...(cfg.gameWaitUntil || {}) };
  const next = ts || 0;
  const stale = !(cfg.watchList || []).some((g) => g.slug === game.slug); // renamed (or removed) since the popup drew it
  if (next === (gameWaitUntil[game.slug] || 0)) return false;
  if (stale && next === (drawn || 0)) return false;
  if (next) gameWaitUntil[game.slug] = next;
  else delete gameWaitUntil[game.slug];
  await browser.storage.local.set({
    gameWaitUntil,
    startDateEdit: { slug: game.slug, input: game.input || null, ts: next, was: drawn || 0, nonce: `${Date.now()}-${Math.random()}` },
  });
  return true;
}

// auto-watch can hold several tabs open at once now - list every twitch.tv
// channel tab currently open, not just the first one found
async function findWatchingChannels() {
  const tabs = await browser.tabs.query({ url: "*://www.twitch.tv/*" });
  const channels = [];
  for (const tab of tabs) {
    const ch = channelFromUrl(tab.url || "");
    if (ch) channels.push(ch);
  }
  return channels;
}

const $power = document.getElementById("power");
const $powerStatus = document.getElementById("powerStatus");
const $powerStatusText = document.getElementById("powerStatusText");
const $infoPanel = document.getElementById("infoPanel");
const $offNote = document.getElementById("offNote");
const $allDoneBanner = document.getElementById("allDoneBanner");
const $claimWarning = document.getElementById("claimWarning");
const $integrityWarning = document.getElementById("integrityWarning");
const $notLinkedWarnings = document.getElementById("notLinkedWarnings");
const $linkReminders = document.getElementById("linkReminders");
const $sleepWarning = document.getElementById("sleepWarning");
const $watchingChannel = document.getElementById("watchingChannel");
const $watchingChannelHint = document.getElementById("watchingChannelHint");
const $lastClaim = document.getElementById("lastClaim");

const $gamesList = document.getElementById("gamesList");
const $gamesPreview = document.getElementById("gamesPreview");
const $autoWatch = document.getElementById("autowatch");
const $tabQuota = document.getElementById("tabQuota");
const $priorityMode = document.getElementById("priorityMode");
const $gameStatusList = document.getElementById("gameStatusList");
const $gameStatusEmpty = document.getElementById("gameStatusEmpty");

const $reportBug = document.getElementById("reportBug");
const $reportBugStatus = document.getElementById("reportBugStatus");
const $exportDiag = document.getElementById("exportDiag");
const $exportDiagStatus = document.getElementById("exportDiagStatus");
const $autoOff = document.getElementById("autooff");
const $campaignCheck = document.getElementById("campaignCheck");
// takes effect at once (a running automatic check is closed), no "save" needed
$campaignCheck.addEventListener("change", () => browser.storage.local.set({ campaignCheckEnabled: $campaignCheck.checked }));
const $status = document.getElementById("status");
const $uiLang = document.getElementById("uiLang");

// re-render every string on the page for the current LANG: the static
// [data-i18n] markup plus everything popup.js builds itself.
function applyLanguage() {
  document.documentElement.lang = i18nLocale(LANG);
  applyI18n(document, LANG);
  renderPower($power.checked);
  renderInfo();
  renderGamesPreview();
  renderGameStatus();
}

function renderPower(enabled) {
  $power.checked = enabled;
  $powerStatus.classList.toggle("on", enabled);
  $powerStatus.classList.toggle("off", !enabled);
  $powerStatusText.textContent = enabled ? t("status_on") : t("status_off");
  $infoPanel.hidden = !enabled;
  $offNote.hidden = enabled;
  if (!enabled) {
    browser.storage.local.get(["completedAllAt", "autoOffEnabled", "watchList", "campaignProgress"]).then((cfg) => {
      const justCompleted = cfg.autoOffEnabled && cfg.completedAllAt
        && Date.now() - cfg.completedAllAt < 24 * 60 * 60 * 1000;
      const done = anyFinishedUnclaimed(cfg.watchList, cfg.campaignProgress) ? "off_note_completed_unclaimed" : "off_note_completed";
      $offNote.textContent = justCompleted ? t(done) : t("off_note");
    });
  }
}

async function renderInfo() {
  const cfg = await browser.storage.local.get(["lastClaimAt", "lastClaimText"]);
  const rel = relativeTime(cfg.lastClaimAt);
  $lastClaim.textContent = rel ? `${cfg.lastClaimText || "-"} (${rel})` : t("not_claimed_yet");

  const channels = await findWatchingChannels();
  $watchingChannel.textContent = channels.length ? channels.join(", ") : "-";
  $watchingChannelHint.hidden = channels.length <= 1;
}

function renderGamesPreview() {
  const list = parseWatchList($gamesList.value);
  const invalid = invalidWatchLines($gamesList.value);
  const text = list.length
    ? list.map((g, i) => `${i + 1}. ${g.pinnedChannel ? `@${g.channel}` : `${g.input} → ${g.slug}`}`).join("   ")
    : "";
  // a line nothing can be built from (e.g. only non-Latin letters) is not dropped silently
  $gamesPreview.textContent = invalid.length ? `${text}${text ? "   " : ""}⚠ ${t("preview_invalid", { lines: invalid.join(" | ") })}` : text;
}

function badgeEl(text, cls) {
  const span = document.createElement("span");
  span.className = cls ? `g-badge ${cls}` : "g-badge";
  span.textContent = text;
  return span;
}

function gameRowEl(game, index, isWatching, badge, detail, waitUntil, campaignNames, showCurrentGame = true) {
  const row = document.createElement("div");
  row.className = isWatching ? "game-status-row current" : "game-status-row";

  const nameLine = document.createElement("div");
  nameLine.className = "g-name";
  const nameSpan = document.createElement("span");
  // show Twitch's canonical name when we've resolved one and it differs
  const canonical = game.displayName && game.displayName !== game.input ? game.displayName : null;
  // a pinned channel has no canonical game name to swap in - show the
  // channel plus whatever game it's currently been observed playing, if known
  // The game in brackets is the one the channel plays NOW: only while its tab is open and reporting. Without
  // that (done, waiting without a tab, over the cap, offline) the last value seen would look current - it is
  // shown on its own line as "last seen" instead.
  const label = canonical || (game.pinnedChannel && game.pinnedGameName && showCurrentGame
    ? `${game.input} (${game.pinnedGameName})`
    : game.input);
  nameSpan.textContent = `${index + 1}. ${label}`;
  nameLine.appendChild(nameSpan);
  if (badge) nameLine.appendChild(badge);
  row.appendChild(nameLine);

  if (canonical) {
    const alias = document.createElement("div");
    alias.className = "g-detail";
    alias.textContent = t("row_typed_as", { input: game.input });
    row.appendChild(alias);
  }

  if (game.pinnedChannel && game.pinnedGameName && !showCurrentGame) {
    const last = document.createElement("div");
    last.className = "g-detail";
    last.textContent = t("row_last_game", { game: game.pinnedGameName });
    row.appendChild(last);
  }

  // a pinned channel is tracked through the campaign(s) that name it: say which
  if (campaignNames && campaignNames.length) {
    const camp = document.createElement("div");
    camp.className = "g-detail";
    camp.textContent = t("row_campaign", { name: campaignNames.join(", ") });
    row.appendChild(camp);
  }

  const detailLine = document.createElement("div");
  detailLine.className = "g-detail";
  detailLine.textContent = detail;
  row.appendChild(detailLine);

  // manual "don't start auto-watch before this date/time" - useful for a game
  // whose next drop campaign is announced but not open yet (Twitch's dashboard
  // only lists campaigns that have already started, but the drop's release
  // time is usually known), or just to delay a game you don't want farmed yet.
  row.appendChild(waitControlEl(game, waitUntil));

  return row;
}

// The "watch from" picker: a month-grid calendar the user clicks a day in
// (date shown as DD/MM/YYYY), plus a free-text HH:MM field they type into.
// Both are ordinary popup DOM. The old build used <input type="date"> and a
// row of <select>s; Firefox opens the native date panel *behind* the
// browserAction popup, and the 24x12 time selects were too long to scroll -
// so the calendar here is drawn inline in the row (it can never render
// "behind" anything) and the time is typed, not picked.
function waitControlEl(game, waitUntil) {
  const box = document.createElement("div");
  box.className = "g-wait-box";

  const wrap = document.createElement("div");
  wrap.className = "g-wait";
  wrap.setAttribute("role", "group");
  wrap.setAttribute("aria-label", t("row_wait_aria"));

  const label = document.createElement("span");
  label.textContent = t("row_start_from");
  wrap.appendChild(label);

  const pad = (n) => String(n).padStart(2, "0");
  const locale = i18nLocale(LANG);
  const initial = waitUntil ? new Date(waitUntil) : null;
  const hasInitial = !!initial && !Number.isNaN(initial.getTime());

  // the day the user has selected (null until they pick one), and the month
  // the grid is currently showing
  let sel = hasInitial
    ? { y: initial.getFullYear(), m: initial.getMonth(), d: initial.getDate() }
    : null;
  const viewFrom = hasInitial ? initial : new Date();
  let viewY = viewFrom.getFullYear();
  let viewM = viewFrom.getMonth();

  // --- date field: click to toggle the calendar ---
  const dateField = document.createElement("button");
  dateField.type = "button";
  dateField.className = "g-date-field";
  dateField.setAttribute("aria-label", t("wait_date_aria"));
  const paintDateField = () => {
    dateField.textContent = sel
      ? `${pad(sel.d)}/${pad(sel.m + 1)}/${sel.y}`
      : t("wait_pick_date");
    dateField.classList.toggle("set", !!sel);
  };
  paintDateField();

  const atSep = document.createElement("span");
  atSep.className = "g-wait-sep";
  atSep.textContent = t("wait_at");

  // --- time field: free text, typed not picked ---
  const timeField = document.createElement("input");
  timeField.type = "text";
  timeField.className = "g-time";
  timeField.maxLength = 8;
  timeField.placeholder = t("wait_time_ph");
  timeField.setAttribute("aria-label", t("wait_time_aria"));
  if (hasInitial && (initial.getHours() || initial.getMinutes())) {
    timeField.value = `${pad(initial.getHours())}:${pad(initial.getMinutes())}`;
  }
  // (a gate at 00:00 of the next day, typed as "24:00", is shown as the next day at an empty time - the same moment)

  // Forgiving about how the time is typed, so neither a 24-hour nor a
  // 12-hour habit is wrong. Case-insensitive, optional space before am/pm:
  //   "14:30" "1430" "14" "24:00"     -> 24-hour (24:00 == 00:00)
  //   "2:30pm" "2.30 pm" "2pm" "12am" -> 12-hour (12am -> 00:00, 12pm -> 12:00)
  // -> {h, mi} | "empty" | null (unparseable)
  const parseTime = () => {
    let raw = timeField.value.trim().toLowerCase();
    if (!raw) return "empty";
    let mer = null;
    const ap = raw.match(/([ap])\.?\s?m\.?$/);
    if (ap) { mer = ap[1]; raw = raw.slice(0, ap.index).trim(); }
    const m = raw.match(/^(\d{1,2})(?:[:.h\s]?(\d{2}))?$/);
    if (!m) return null;
    let h = Number(m[1]);
    const mi = m[2] != null ? Number(m[2]) : 0;
    if (mi > 59) return null;
    if (mer) {
      if (h < 1 || h > 12) return null;
      h = mer === "a" ? (h === 12 ? 0 : h) : (h === 12 ? 12 : h + 12);
    } else if (h === 24 && mi === 0) {
      return { h: 0, mi: 0, nextDay: true }; // 24:00 = the end of the chosen day = 00:00 of the next
    } else if (h > 23) {
      return null;
    }
    return { h, mi };
  };

  // what the popup shows as stored (updated by each commit); commits run one after the other, so change + blur is ONE edit
  let shown = waitUntil || 0;
  const write = async (ts) => { await setGameWaitUntil(game, ts, shown); shown = ts || 0; };
  const commit = async () => {
    if (!sel) {
      // no date chosen -> no gate; drop any stored one
      if (shown) await write(null);
      return;
    }
    const time = parseTime();
    timeField.classList.toggle("invalid", time === null);
    if (time === null) return; // keep the stored gate until they fix the time
    const { h, mi, nextDay } = time === "empty" ? { h: 0, mi: 0 } : time;
    // echo back the parsed time in one canonical 24-hour form, so whatever
    // shorthand was typed ("2pm", "1430") the user sees exactly what stuck
    if (time !== "empty") timeField.value = nextDay ? "24:00" : `${pad(h)}:${pad(mi)}`;
    // clamp the day to the chosen month (e.g. 31 -> 30 / 28) instead of the
    // Date constructor silently rolling over into the next month
    const maxDay = new Date(sel.y, sel.m + 1, 0).getDate();
    const day = Math.min(sel.d, maxDay);
    const ts = new Date(sel.y, sel.m, day + (nextDay ? 1 : 0), h, mi, 0, 0).getTime();
    if (!Number.isNaN(ts)) await write(ts);
  };
  let commitChain = Promise.resolve();
  const commitInOrder = () => (commitChain = commitChain.then(commit, commit));
  timeField.addEventListener("change", commitInOrder);
  timeField.addEventListener("blur", async () => { await commitInOrder(); setTimeout(renderDeferredStatus, 0); });

  // --- calendar, drawn inline below the row ---
  const cal = document.createElement("div");
  cal.className = "g-cal";
  cal.hidden = true;

  const wdFmt = new Intl.DateTimeFormat(locale, { weekday: "narrow" });
  const monthFmt = new Intl.DateTimeFormat(locale, { month: "long" });

  const renderCal = () => {
    cal.replaceChildren();

    const head = document.createElement("div");
    head.className = "g-cal-head";
    const prev = document.createElement("button");
    prev.type = "button";
    prev.className = "g-cal-nav";
    prev.textContent = "‹";
    prev.setAttribute("aria-label", t("wait_cal_prev"));
    prev.addEventListener("click", () => {
      if (--viewM < 0) { viewM = 11; viewY--; }
      renderCal();
    });
    const title = document.createElement("span");
    // year shown as a plain Gregorian number so it matches the DD/MM/YYYY field
    title.textContent = `${monthFmt.format(new Date(viewY, viewM, 1))} ${viewY}`;
    const next = document.createElement("button");
    next.type = "button";
    next.className = "g-cal-nav";
    next.textContent = "›";
    next.setAttribute("aria-label", t("wait_cal_next"));
    next.addEventListener("click", () => {
      if (++viewM > 11) { viewM = 0; viewY++; }
      renderCal();
    });
    head.append(prev, title, next);
    cal.appendChild(head);

    const grid = document.createElement("div");
    grid.className = "g-cal-grid";

    // weekday header, week starting Sunday (2023-01-01 was a Sunday)
    for (let i = 0; i < 7; i++) {
      const wd = document.createElement("div");
      wd.className = "g-cal-wd";
      wd.textContent = wdFmt.format(new Date(2023, 0, 1 + i));
      grid.appendChild(wd);
    }

    const firstDow = new Date(viewY, viewM, 1).getDay(); // 0 = Sunday
    const daysInMonth = new Date(viewY, viewM + 1, 0).getDate();
    const now = new Date();

    for (let i = 0; i < firstDow; i++) {
      const blank = document.createElement("span");
      blank.className = "g-cal-day blank";
      grid.appendChild(blank);
    }
    for (let dn = 1; dn <= daysInMonth; dn++) {
      const day = document.createElement("button");
      day.type = "button";
      day.className = "g-cal-day";
      day.textContent = String(dn);
      if (now.getFullYear() === viewY && now.getMonth() === viewM && now.getDate() === dn) {
        day.classList.add("today");
      }
      if (sel && sel.y === viewY && sel.m === viewM && sel.d === dn) {
        day.classList.add("selected");
      }
      day.addEventListener("click", async () => {
        sel = { y: viewY, m: viewM, d: dn };
        paintDateField();
        renderCal();
        cal.hidden = true;
        await commitInOrder();
      });
      grid.appendChild(day);
    }
    cal.appendChild(grid);
  };

  dateField.addEventListener("click", () => {
    if (cal.hidden) renderCal();
    cal.hidden = !cal.hidden;
    if (cal.hidden) renderDeferredStatus();
  });

  wrap.append(dateField, atSep, timeField);

  if (waitUntil) {
    const clearBtn = document.createElement("button");
    clearBtn.type = "button";
    clearBtn.className = "g-wait-clear";
    clearBtn.textContent = t("row_clear");
    clearBtn.addEventListener("click", async () => {
      await write(null);
    });
    wrap.appendChild(clearBtn);
  }

  box.append(wrap, cal);
  return box;
}

let linkRemindersOpen = false; // the summary of link reminders is expanded (kept across re-renders)
async function renderGameStatus() {
  const cfg = await browser.storage.local.get([
    "watchList", "autoWatchEnabled", "watchPhase", "watchTabs",
    "invalidSlugs", "campaignProgress", "priorityMode", "emptyUntil",
    "openCampaigns", "gameWaitUntil", "claimHealth", "claimNotLinked", "claimLinkReminders", "pinnedLive", "idlePinned", "pinnedNoDrops", "roundState", "noReading", "newCampaigns", "campaignCheckEnabled",
  ]);
  const watchList = cfg.watchList || [];
  const openCampaigns = cfg.openCampaigns || null;
  const gameWaitUntil = cfg.gameWaitUntil || {};
  // slug -> retry-after timestamp (see background.js's INVALID_SLUG_RETRY_MS) -
  // tolerate old array-shaped data from before that change
  const invalidSlugs = cfg.invalidSlugs && !Array.isArray(cfg.invalidSlugs) ? cfg.invalidSlugs : {};
  const campaignProgress = cfg.campaignProgress || {};
  const watchTabs = cfg.watchTabs || {};
  const emptyUntil = cfg.emptyUntil || {};
  const priorityMode = cfg.priorityMode || "list-order";

  $allDoneBanner.hidden = cfg.watchPhase !== "all-done";
  // finished is not the same as claimed: a game account to link / a subscription may still be needed
  $allDoneBanner.textContent = t(anyFinishedUnclaimed(watchList, campaignProgress) ? "all_done_banner_unclaimed" : "all_done_banner");
  // every recent claim was rejected by Twitch (content.js's verifyClaim): tell
  // the user to claim by hand / check the session instead of leaving them to
  // wonder why nothing is ever claimed
  // Twitch refusing Drops for the whole session (background.js's integrityFlag,
  // kept in storage.session): says so plainly and hides the vaguer streak warning
  let integrityFlag = null;
  try { integrityFlag = (await browser.storage.session.get("integrityFlag")).integrityFlag || null; } catch { /* no session storage */ }
  $integrityWarning.hidden = !integrityFlag;
  if (integrityFlag) $integrityWarning.textContent = t("integrity_warning");
  // refused again and again without the session being flagged: warn, claims go on
  let repeat = null;
  try { repeat = (await browser.storage.session.get("integrityRepeat")).integrityRepeat || null; } catch { /* no session storage */ }
  if (!integrityFlag && repeat) {
    $integrityWarning.hidden = false;
    $integrityWarning.textContent = t("integrity_repeat_warning", { n: repeat });
  }
  const claimStreak = (cfg.claimHealth && cfg.claimHealth.streak) || 0;
  $claimWarning.hidden = !!integrityFlag || claimStreak < CLAIM_WARN_STREAK;
  if (!$claimWarning.hidden) $claimWarning.textContent = t("claim_fail_warning", { n: claimStreak });
  // A notice (not-linked warning / link reminder) is shown only for a game POSITIVELY matched to an entry on the
  // watch list (its game slug, or a campaign an entry owns) and only while its campaign has not ended: a game that
  // is not on the list, one that cannot be named and the campaign owner's name ("Twitch") are log-only (0.6.28)
  const noticeShown = (e) => claimGameMatch(e, watchList, campaignProgress) === "on" && !claimNoticeEnded(e);
  // a claim refused because the game account is not connected: you must link it to claim - one line per reward
  $notLinkedWarnings.replaceChildren();
  for (const e of (Array.isArray(cfg.claimNotLinked) ? cfg.claimNotLinked : []).filter(noticeShown)) {
    const box = document.createElement("div");
    box.className = "claim-warning must-act";
    box.append(t("claim_not_linked_warning", { game: claimEntryLabel(e) || e.game || "?" })); // "<game> - <reward>", never the key
    const link = document.createElement("button");
    link.type = "button";
    link.className = "link";
    link.textContent = t("claim_open_campaigns");
    link.addEventListener("click", () => browser.tabs.create({ url: "https://www.twitch.tv/drops/campaigns" }));
    box.append(link);
    $notLinkedWarnings.append(box);
  }
  // Claims Twitch ACCEPTED whose game account is not linked (claimed, but it will not arrive in-game): nothing to
  // do right now, so ONE summary line, expandable to the list, with "clear all"
  $linkReminders.replaceChildren();
  const reminders = (Array.isArray(cfg.claimLinkReminders) ? cfg.claimLinkReminders : []).filter(noticeShown);
  if (reminders.length > 0) {
    const box = document.createElement("div");
    box.className = "claim-warning link-summary";
    const details = document.createElement("details");
    details.open = linkRemindersOpen;
    details.addEventListener("toggle", () => { linkRemindersOpen = details.open; });
    const summary = document.createElement("summary");
    summary.textContent = t("claim_link_summary", { n: reminders.length });
    details.append(summary);
    const ul = document.createElement("ul");
    ul.className = "link-list";
    for (const e of reminders) {
      const li = document.createElement("li");
      li.textContent = claimEntryLabel(e) || e.game || "?";
      ul.append(li);
    }
    details.append(ul);
    const open = document.createElement("button");
    open.type = "button";
    open.className = "link";
    open.textContent = t("claim_open_campaigns");
    open.addEventListener("click", () => browser.tabs.create({ url: "https://www.twitch.tv/drops/campaigns" }));
    const clear = document.createElement("button");
    clear.type = "button";
    clear.className = "link";
    clear.id = "clearLinkReminders";
    clear.textContent = t("claim_link_clear_all");
    // every stored reminder goes (also the hidden ones); a new accepted claim adds a new one
    clear.addEventListener("click", () => { browser.storage.local.set({ claimLinkReminders: [] }); });
    details.append(open, clear);
    box.append(details);
    $linkReminders.append(box);
  }
  // Firefox has no way for an extension to keep the machine awake (no
  // browser.power API, and Screen Wake Lock API rejects on a background tab
  // - verified live, not assumed) - the only real mitigation is the OS
  // sleep setting, so surface that whenever there's actually a watch tab
  // open to lose.
  $sleepWarning.hidden = !(cfg.autoWatchEnabled && Object.keys(watchTabs).length > 0);

  const rows = [];
  if (watchList.length === 0) {
    $gameStatusList.replaceChildren();
    lastStatusSig = null;
    $gameStatusEmpty.hidden = false;
    return;
  }
  $gameStatusEmpty.hidden = true;

  const ocFresh = openCampaigns && openCampaigns.fetchedAt
    && Date.now() - openCampaigns.fetchedAt < 6 * 60 * 60 * 1000;

  watchList.forEach((game, i) => {
    const invalid = (invalidSlugs[game.slug] || 0) > Date.now();
    const progress = campaignProgress[game.slug];
    const isWatching = !!(cfg.autoWatchEnabled && watchTabs[game.slug]);
    const isCooling = (emptyUntil[game.slug] || 0) > Date.now();
    const waitUntil = gameWaitUntil[game.slug] || null;
    const rs = (cfg.roundState || {})[game.slug] || null; // a new round of a finished entry (0.6.31)
    const isWaiting = waitUntil && waitUntil > Date.now();
    // campaign annotation written by background.js's annotateWatchListFromCampaigns
    const campaign = game.campaign || null;
    const ocEntry = openCampaigns && openCampaigns.bySlug && openCampaigns.bySlug[game.slug];
    const hasOpenCampaign = !!(campaign && campaign.open) || !!(ocEntry && ocEntry.active);
    // a pinned channel is trusted by virtue of being pinned - never flagged
    // "no open drop" just because the /drops/campaigns snapshot doesn't (yet)
    // know what game it's playing, see lacksOpenCampaign in background.js
    const noOpenCampaign = !game.pinnedChannel && ocFresh && !hasOpenCampaign;

    let badge = null;
    let detail = t("detail_no_progress");
    let linkUrl = null;
    const nr = (cfg.noReading || {})[game.slug] || null;
    const watchState = progress && !progress.allComplete && !progress.expired && progress.watchState;
    // a new start date has come for this record: the round's own text says so
    const roundDue = !!(rs && rs.scheduledFor && rs.scheduledFor <= Date.now());

    if (isWaiting) {
      badge = badgeEl(t("badge_waiting_until", { date: formatDateTime(waitUntil) }), "warn");
      detail = t("detail_waiting_until", { date: formatDateTime(waitUntil) });
    } else if (watchState && !roundDue) {
      // every watch tier earned (0.6.32): nothing more to watch, and never "all claimed"
      const n = { done: progress.watchedTiers, total: progress.watchTiers };
      if (watchState === "need-link") {
        badge = badgeEl(t("badge_need_link"), "warn");
        detail = progress.linkEnd ? t("detail_watched_link", { ...n, date: formatDateTime(progress.linkEnd) }) : t("detail_watched_link_nodate", n);
        linkUrl = progress.linkUrl;
      } else if (watchState === "subs-only") {
        badge = badgeEl(t("badge_sub_only"), "warn");
        detail = t("detail_watched_sub", n);
      } else {
        badge = badgeEl(t("badge_claim_wait"), "warn");
        detail = t("detail_watched_wait", n);
      }
    } else if (noReadingPaused(nr) && !(progress && (progress.allComplete || progress.expired))) {
      badge = badgeEl(t("badge_no_reading"), "warn");
      detail = t("detail_no_reading", { date: formatDateTime(nr.retryAt), h: 1 });
    } else if (noOpenCampaign) {
      badge = badgeEl(t("badge_no_open_drop"), "warn");
      const endTxt = (campaign && campaign.endAt) || (ocEntry && ocEntry.endAt);
      detail = endTxt
        ? t("detail_no_open_drop_end", { date: formatDate(endTxt) })
        : t("detail_no_open_drop");
    } else if (rs && rs.phase === "no-new" && (rs.retryAt || 0) > Date.now() && !(progress && progress.total > 0)) {
      // a new round that waited 3 hours (actually watched) and found nothing: waiting, not done
      badge = badgeEl(t("badge_no_new_campaign"), "warn");
      detail = t("detail_no_new_campaign", { date: formatDateTime(rs.retryAt), h: 1 }); // a retry watches 1 hour
    } else if (rs && ((rs.phase === "searching" && !progress) || (rs.scheduledFor && rs.scheduledFor <= Date.now() && progress && (progress.allComplete || progress.expired || progress.watchState)))) {
      // the start date came: the finished campaign is no longer the verdict - never "all claimed" nor its old count
      badge = badgeEl(t("badge_new_round"), "warn");
      detail = t("detail_new_round", { h: Math.max(1, Math.round((rs.budgetMs || 3 * 3600000) / 3600000)) }); // 3 h the first time, 1 h on a retry
    } else if (invalid) {
      badge = badgeEl(t("badge_not_found"), "invalid");
      const retryMin = Math.max(0, Math.round(((invalidSlugs[game.slug] || 0) - Date.now()) / 60000));
      detail = t("detail_not_found", { slug: game.slug, min: retryMin });
    } else if (progress && progress.accountNotConnected) {
      badge = badgeEl(t("badge_need_link"), "warn");
      detail = t("detail_need_link");
    } else if (progress && progress.allComplete) {
      badge = badgeEl(t("badge_all_claimed"), "done");
      // finished means every piece: never "4/5" next to "done" (older readings may still say so)
      detail = t("detail_pieces", { claimed: progress.total, total: progress.total });
    } else if (progress && progress.probablyDone) {
      // the card left "In Progress" but the Claimed section does not (yet) list its rewards
      badge = badgeEl(t("badge_probably_done"), "warn");
      detail = t("detail_pieces", { claimed: progress.claimed, total: progress.total });
    } else if (progress && progress.expired) {
      badge = badgeEl(t("badge_expired"), "done");
    } else {
      const parts = [];
      if (progress && progress.total > 0) {
        parts.push(t("detail_pieces", { claimed: progress.claimed, total: progress.total }));
      }
      if (progress && progress.timeRemainingMin != null) {
        parts.push(t("detail_time_remaining", { n: progress.timeRemainingMin }));
      }
      const campEnd = (campaign && campaign.endAt) || (ocEntry && ocEntry.endAt) ||
        (progress && typeof progress.expiresAt === "number" ? progress.expiresAt : null);
      if (hasOpenCampaign && campEnd) parts.push(t("detail_drop_open_until", { date: formatDate(campEnd) }));
      if (priorityMode === "expiry" && !campEnd) {
        parts.push(t("detail_no_expiry_known"));
      }
      // a pinned channel without a matching inventory card yet (a card only
      // appears once minutes start accruing): unknown - not "nothing to do",
      // and still being watched
      detail = parts.length ? parts.join(" · ")
        : (game.pinnedChannel ? t("detail_pinned_unknown") : t("detail_tracking"));

      // ViewerDropsDashboard's self.isAccountConnected can be stale - if the
      // /drops/inventory page is actually showing an in-progress drop card
      // for this game (progress.total > 0), the account IS linked, so don't
      // contradict that with a "connect your account" warning
      const inventoryConfirmsLinked = progress && progress.total > 0;
      if (campaign && campaign.open && campaign.accountConnected === false && !inventoryConfirmsLinked) {
        badge = badgeEl(t("badge_account_not_linked"), "warn");
        detail += t("detail_account_not_linked_suffix");
      } else if (hasOpenCampaign && !isWatching) {
        badge = badgeEl(t("badge_drop_open"), "open");
      }
    }

    // what a pinned channel's page last reported, for the tab it is on now: "live",
    // "offline", "loading" - or nothing yet (just opened / the background restarted)
    const pinnedRec = game.pinnedChannel && cfg.pinnedLive ? cfg.pinnedLive[game.slug] : null;
    const pinnedState = isWatching && pinnedRec && pinnedRec.tabId === watchTabs[game.slug] ? pinnedRec.state : null;

    // a pinned channel matched to a campaign but streaming another game earns
    // nothing - not "watching" (and its tab holds no quota slot, see autoWatchTick).
    // An offline channel says "offline" instead: what it played last is stale.
    if (cfg.autoWatchEnabled && !isWaiting && !invalid && pinnedState !== "offline" && entryPlaysWrongGame(game, progress)) {
      badge = badgeEl(t("badge_other_game"), "warn");
    } else if (cfg.autoWatchEnabled && !isWaiting && !invalid && isWatching && pinnedState !== "offline" && cfg.pinnedNoDrops && cfg.pinnedNoDrops[game.slug]) {
      // unmatched pinned channel playing a game with no open drops campaign: earns nothing, holds no slot
      badge = badgeEl(t("badge_no_drops_game"), "warn");
    }

    if (!badge) {
      if (isWatching && game.pinnedChannel && pinnedState === "offline") {
        // waiting for the channel to go live: nothing is being earned, whatever the list says about expiry
        badge = badgeEl(t("badge_pinned_offline"), "warn");
        detail = t("detail_pinned_offline") + (progress && progress.total > 0 ? " · " + t("detail_pieces", { claimed: progress.claimed, total: progress.total }) : "");
      } else if (isWatching && game.pinnedChannel && (pinnedState === "live" || pinnedState === "unknown") && cfg.idlePinned && cfg.idlePinned[game.slug]) {
        // live, but every quota slot is taken by entries that rank higher: its tab waits, not watching yet
        badge = badgeEl(t("badge_pinned_waiting_slot"), "warn");
      } else if (isWatching && game.pinnedChannel && pinnedState !== "live" && pinnedState !== "unknown") {
        // no report from its page yet / still loading or gated: not "watching" until it says it is live
        badge = badgeEl(t("badge_pinned_checking"), "warn");
      } else if (isWatching) badge = badgeEl(t("badge_watching"));
      else if (isCooling) badge = badgeEl(t("badge_queued_no_live"), "warn");
      else if (cfg.autoWatchEnabled) badge = badgeEl(t("badge_queued"));
    }

    const row = gameRowEl(game, i, isWatching, badge, detail, waitUntil,
      game.pinnedChannel && progress ? progress.campaignNames : null,
      !game.pinnedChannel || (isWatching && (pinnedState === "live" || pinnedState === "unknown")));
    // a new campaign of a finished game whose details could not be (or may not be) fetched: offer the check by hand
    const found = (cfg.newCampaigns || {})[game.slug];
    if (found && (found.failed || cfg.campaignCheckEnabled === false)) {
      const badgeNew = badgeEl(t("badge_new_campaign"), "warn");
      const old = row.querySelector(".badge");
      if (old) old.replaceWith(badgeNew); else row.appendChild(badgeNew);
      const note = document.createElement("div");
      note.className = "hint";
      note.textContent = t("detail_new_campaign");
      const check = document.createElement("button");
      check.type = "button";
      check.className = "link check-campaign";
      check.textContent = t("btn_check_campaign");
      check.addEventListener("click", () => { browser.runtime.sendMessage({ type: "checkCampaigns", slug: game.slug }); });
      row.append(note, check);
    }
    if (linkUrl && /^https:\/\//i.test(linkUrl)) {
      const link = document.createElement("button");
      link.type = "button";
      link.className = "link";
      link.textContent = t("link_account");
      link.addEventListener("click", () => browser.tabs.create({ url: linkUrl }));
      row.appendChild(link);
    }
    rows.push(row);
  });

  // Rebuilding the rows closes an open "watch from" calendar and loses a half-typed time - and
  // background writes watchTabs every minute. So: nothing visible changed = leave the DOM alone; a
  // change while a picker is open or a time is being typed waits until it is closed.
  const sig = rows.map((r) => r.textContent).join("\u241e");
  if (sig === lastStatusSig && $gameStatusList.childElementCount === rows.length) return;
  if (statusEditingNow()) { statusRenderDeferred = true; return; }
  lastStatusSig = sig;
  statusRenderDeferred = false;
  $gameStatusList.replaceChildren(...rows);
}

let lastStatusSig = null;
let statusRenderDeferred = false;
const statusEditingNow = () =>
  !!document.querySelector(".g-cal:not([hidden])") || !!(document.activeElement && document.activeElement.classList && document.activeElement.classList.contains("g-time"));
const renderDeferredStatus = () => { if (statusRenderDeferred && !statusEditingNow()) renderGameStatus(); };

// populate the language picker once (each option labelled in its own script)
for (const { code, label } of I18N_LANGS) {
  const opt = document.createElement("option");
  opt.value = code;
  opt.textContent = label;
  $uiLang.appendChild(opt);
}

// ---- load saved values ----
(async () => {
  const cfg = await browser.storage.local.get([
    "enabled", "watchListRaw", "autoWatchEnabled", "tabQuota", "priorityMode",
    "autoOffEnabled", "uiLang", "campaignCheckEnabled",
  ]);

  LANG = i18nResolveLang(cfg.uiLang, navigator.language);
  $uiLang.value = LANG;
  document.documentElement.lang = i18nLocale(LANG);
  applyI18n(document, LANG);

  renderPower(cfg.enabled ?? true);
  await renderInfo();

  $gamesList.value = cfg.watchListRaw || "";
  $autoWatch.checked = cfg.autoWatchEnabled ?? false;
  $tabQuota.value = cfg.tabQuota || DEFAULT_TAB_QUOTA;
  $priorityMode.value = cfg.priorityMode === "expiry" ? "expiry" : "list-order";
  $autoOff.checked = cfg.autoOffEnabled ?? false;
  $campaignCheck.checked = cfg.campaignCheckEnabled !== false;
  renderGamesPreview();
  await renderGameStatus();
  // if the background has since resolved canonical Twitch names for the
  // typed games, show those in the textarea (no storage.onChanged fires on a
  // fresh popup open, so do it once here too)
  await reconcileGamesTextarea();
})();

// unsaved edits: while there are any, background's own rewrites of the list never touch the textarea
let gamesDirty = false;
$gamesList.addEventListener("input", () => { gamesDirty = true; renderGamesPreview(); });

// language picker - persist and re-render immediately (no "save" needed)
$uiLang.addEventListener("change", async () => {
  LANG = i18nResolveLang($uiLang.value, navigator.language);
  await browser.storage.local.set({ uiLang: LANG });
  applyLanguage();
});

// main switch - takes effect immediately, no need to press "save"
$power.addEventListener("change", async () => {
  await browser.storage.local.set({ enabled: $power.checked });
  renderPower($power.checked);
});

// rebuild the games textarea from the background-resolved canonical names,
// so a typo like "msf" becomes "MARVEL Strike Force" once matched. Only when
// the user isn't mid-edit, and only if it actually differs.
async function reconcileGamesTextarea() {
  if (gamesDirty || document.activeElement === $gamesList) return;
  const cfg = await browser.storage.local.get(["watchList", "watchListRaw"]);
  const list = cfg.watchList || [];
  if (list.length === 0) return;
  const rebuilt = list.map((g) => g.displayName || g.input).join("\n");
  if (rebuilt !== (cfg.watchListRaw || "") || rebuilt !== $gamesList.value) {
    $gamesList.value = rebuilt;
    renderGamesPreview();
    await browser.storage.local.set({ watchListRaw: rebuilt });
  }
}

// the popup can stay open while things change in the background -> keep it live
browser.storage.onChanged.addListener((changes, area) => {
  if (area === "session") {
    if (changes.integrityFlag || changes.integrityRepeat) renderGameStatus();
    return;
  }
  if (area !== "local") return;
  if (changes.uiLang && changes.uiLang.newValue && changes.uiLang.newValue !== LANG) {
    LANG = i18nResolveLang(changes.uiLang.newValue, navigator.language);
    $uiLang.value = LANG;
    applyLanguage();
    return;
  }
  if (changes.enabled) renderPower(changes.enabled.newValue ?? true);
  if (changes.lastClaimAt || changes.lastClaimText || changes.watchTabs) renderInfo();
  if (
    changes.watchList || changes.watchTabs || changes.autoWatchEnabled ||
    changes.watchPhase || changes.invalidSlugs || changes.campaignProgress ||
    changes.priorityMode || changes.emptyUntil ||
    changes.openCampaigns || changes.gameWaitUntil || changes.claimHealth || changes.claimNotLinked || changes.claimLinkReminders || changes.pinnedLive || changes.idlePinned || changes.pinnedNoDrops || changes.roundState || changes.noReading || changes.newCampaigns || changes.campaignCheckEnabled
  ) {
    renderGameStatus();
  }
  if (changes.watchList) reconcileGamesTextarea();
});

// sends background.js's in-memory log ring buffer to a small relay (see
// REPORT_BUG_URL in background.js) that creates a GitHub issue from it -
// one click, no file to attach, no GitHub token anywhere in this
// extension's own source. The buffer is still also written to a local file
// automatically after a channel is dropped (see maybeAutoExportDebugLog in
// background.js) - this button is just the on-demand path, not the only
// place the log data goes.
$reportBug.addEventListener("click", async () => {
  $reportBug.disabled = true;
  $reportBugStatus.textContent = t("report_bug_working");
  try {
    const res = await browser.runtime.sendMessage({ type: "reportBug" });
    $reportBugStatus.textContent = res && res.ok
      // a big log goes out as several issues (one per part) - show the first
      // one's URL plus how many more there are
      ? t("report_bug_done", { url: (res.url || "?") + (res.parts > 1 ? ` (+${res.parts - 1})` : "") })
      : t("report_bug_failed", { err: (res && res.error) || "?" });
  } catch (e) {
    $reportBugStatus.textContent = t("report_bug_failed", { err: e });
  } finally {
    $reportBug.disabled = false;
  }
});

// "Export diagnostics" (0.6.30): the background writes the same summary a bug report carries to a local file -
// nothing is sent anywhere, so it can be handed over without filing an issue
$exportDiag.addEventListener("click", async () => {
  $exportDiag.disabled = true;
  $exportDiagStatus.textContent = t("export_diag_working");
  try {
    const res = await browser.runtime.sendMessage({ type: "exportDiagnostics" });
    $exportDiagStatus.textContent = res && res.ok
      ? t("export_diag_done", { path: res.path || "(Downloads)" })
      : t("export_diag_failed", { err: (res && res.error) || "?" });
  } catch (e) {
    $exportDiagStatus.textContent = t("export_diag_failed", { err: e });
  } finally {
    $exportDiag.disabled = false;
  }
});

document.getElementById("save").addEventListener("click", async () => {
  const watchListRaw = $gamesList.value;
  const watchList = parseWatchList(watchListRaw);
  // parseWatchList starts every pinned channel from scratch; the game it was
  // seen playing is learned from its page (and only re-reported when it
  // changes), so carry it over for channels that stay on the list
  const prevList = (await browser.storage.local.get("watchList")).watchList || [];
  const norm = (x) => String(x || "").trim().toLowerCase();
  for (let i = 0; i < watchList.length; i++) {
    const g = watchList[i];
    // An entry whose text did not change keeps EVERYTHING background.js resolved for it (slug,
    // displayName, gameId, campaign...). The textarea shows the resolved display name, so a line
    // equal to a previous entry's input OR display name is that same entry. Starting it from scratch
    // dropped the resolved slug, and background then pruned its "watch from" date / retry state.
    const prev = prevList.find((p) =>
      p.pinnedChannel ? g.pinnedChannel && p.slug === g.slug
        : !g.pinnedChannel && (norm(p.input) === norm(g.input) || (p.displayName && norm(p.displayName) === norm(g.input)) || p.slug === g.slug));
    if (prev) watchList[i] = { ...g, ...prev, input: g.pinnedChannel ? g.input : prev.input && norm(prev.input) === norm(g.input) ? g.input : prev.input || g.input };
  }
  const quota = Math.max(1, Math.min(10, parseInt($tabQuota.value, 10) || DEFAULT_TAB_QUOTA));
  $tabQuota.value = quota;

  await browser.storage.local.set({
    watchListRaw,
    watchList,
    autoWatchEnabled: $autoWatch.checked,
    tabQuota: quota,
    priorityMode: $priorityMode.value === "expiry" ? "expiry" : "list-order",
    autoOffEnabled: $autoOff.checked,
    campaignCheckEnabled: $campaignCheck.checked,
  });
  gamesDirty = false;
  await renderGameStatus();
  $status.textContent = t("saved");
  setTimeout(() => ($status.textContent = ""), 2000);
});
