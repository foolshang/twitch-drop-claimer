Release notes for 0.6.32 - paste into the AMO "Release notes" field (plain text, no markup needed).
Covers everything since the last listed release, 0.6.31.

----------------------------------------------------------------------

0.6.32

No new permissions: the update installs without any permission prompt.

NEW
- Games you had already claimed are recognised as finished: if a game shows no progress for 45 minutes, the extension opens All Campaigns once in a background tab, checks that game, and closes the tab.
- New campaigns of a finished game are found by a daily look at the same page and watched automatically. Nothing is checked while the extension is off. There are at most 3 automatic visits a day, and they can be switched off in the popup.
- A game with no progress after 3 hours is paused and retried later.
- A warning appears when Twitch keeps refusing Drops requests.

FIXED
- Fully watched drops that cannot be claimed because the game account is not linked stop being watched. The popup says to link the account.
- Rewards that need a paid subscription no longer keep a game being watched.
- Drops limited to certain channels are counted for a game on the list.
- Overwatch is found under its current Twitch category.
