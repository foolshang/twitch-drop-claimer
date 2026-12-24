Release notes for 0.6.31 - paste into the AMO "Release notes" field (plain text, no markup needed).
Covers everything since the last listed release, 0.6.26.

----------------------------------------------------------------------

0.6.31

No new permissions: the update installs without any permission prompt.

NEW
- Weekly drops: setting a new start date on a game you have finished now starts a new round when that date comes. The finished campaign is set aside, so the game no longer shows "all claimed" from the previous week while the new campaign has no progress yet. This also works while the extension is switched off, and if you clear or move the date before it arrives the game simply stays finished.
- If no new campaign shows up after 3 hours of actually watching, the game pauses ("no new campaign found") and is tried again later: every 6 hours, each time for 1 hour of watching. A paused game counts as waiting, not as done, so the extension is not switched off for it.
- Export diagnostics button in the popup: saves a short summary of what the extension saw, for bug reports. It contains campaign ids and the structure of Twitch's answers, never your login, tokens or cookies.

FIXED
- Finished games no longer stay stuck at an incomplete count (for example 4/5), and rewards are counted per campaign, so a reward with the same name in an older campaign no longer counts for a new one.
- Claiming only a subscription reward (such as a pet) no longer marks the whole game as finished while the watch rewards are still open.
- Claim notices appear only for games on your list, and several notices are collapsed into one line.
- Renaming or re-resolving a game keeps its progress, start date and tab together instead of losing track of them.
- Many smaller fixes in how finished, expired and waiting games are shown.

KNOWN LIMIT
- A reward that needs a paid subscription cannot be earned by watching. A game that has such a reward may keep being watched until its campaign ends.
