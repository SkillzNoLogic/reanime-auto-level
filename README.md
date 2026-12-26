# Re:ANIME Auto Level

A Chrome MV3 extension that levels up a Re:ANIME account by working through unwatched episodes from series already on your watched list, and farms Selenite alongside it. It plays the real video, lets Re:ANIME award XP through its normal progress system, and moves on as soon as the XP lands.

Built for [reanime.cz](https://reanime.cz).

> **DISCLAIMER:** Using this extension will get your account banned. This is for testing purposes only.

![Popup](docs/popup.png)

## What it does

- **Watched list only.** Uses `Watching`, `Completed`, `Rewatching`, `Paused`, `Dropped`, and `Continue Watching` for XP. Selenite watchlist adds are saved to `Planning`; the XP pool never touches it.
- **Finds the next episode.** Reads your XP history so episodes that already earned XP or were skipped are not retried.
- **Plays the real video.** Opens one Re:ANIME watch page, seeks to the start, plays muted, and relays the real player clock to the site's own progress handler.
- **Efficient order.** While daily completion slots remain, finishes the series closest to completion for the 50 XP completion bonus. After that, takes the shortest episodes first. Once the completion slots are used, it holds a series' final episode until after reset so the bonus is not forfeited.
- **Confirms XP.** Watches Re:ANIME's XP history for the new `episode_watch` entry, refreshes level and daily totals, then advances.
- **Handles the rules.** Respects the live caps from `/xp` (full-value episodes, diminished episodes, daily episode cap, completions per day, minimum episode length) and waits for the 00:00 UTC reset when capped.
- **Survives interruptions.** Watchdog alarm, session recovery, sign-in watcher, and retry handling keep a run moving. If the runner tab is closed, the run stops cleanly and can be resumed with Start.
- **Sub / Dub preference.** Each watch URL is opened with your chosen audio preference; the site falls back if a server is unavailable.
- **Selenite farm on Start.** A second hidden Re:ANIME tab runs the Selenite actions through the site's own API and cookies:
  - **Watchlist adds.** Up to `watchlistSelenitePerDay` (10) first-time adds a day. Candidates come from the catalog and are not already in your watchlist; each is saved to `Planning`, which the XP pool never touches. Stops on `aura_skip_watchlist_limit`.
  - **Ratings.** Up to `ratingSelenitePerDay` (10) unrated series a day, taken from your watched list with a score near the site average. Checks each anime's current rating first. Stops on `aura_skip_rating_limit`.
  - **Comments.** One permanent, varied, 20+ character comment per episode of every watched-list series, paced 9–15 seconds apart. Each post is confirmed against the Selenite history event (`aura_anime_comment_post`); the lane stops on `aura_skip_flagged` or any other Selenite skip event. Already-commented episodes are skipped by local memory and the site's comment list.
  - **Concurrent with XP.** When the daily XP cap is reached, or the watched list runs out of unwatched episodes, the Selenite farm keeps running in the hidden tab and resumes XP at reset. Stop ends both.
  - **Verified rewards.** Balance, aura, today's cap counts and skip flags are read live from `/xp` and the account history; rewards increment only after the site records them.

## Install

1. Open `chrome://extensions`.
2. Turn on **Developer mode**.
3. Click **Load unpacked** and pick this folder (`re:anime auto level`).
4. Pin **Re:ANIME Auto Level** to the toolbar.

No build step is required.

## Use

1. Be signed in on `reanime.cz` in the browser profile where the extension is installed.
2. Open the popup and choose **Sub** or **Dub**.
3. Press **Start**. If you are signed out, Re:ANIME opens and the extension starts on its own once you sign in.
4. Leave Chrome running. You can close the popup; the runner tab stays and keeps working. Press **Stop** to close it and end the run.

The popup shows:

- account name, level, XP into the current level, and total XP
- today's episode count, full-value count, series completions, streak bonus, estimated XP haul, and UTC reset countdown
- Selenite balance, adds/ratings/comments today and their caps, farmed-today total, and last action or error
- how many series are in the watched pool and how many `Planning` entries were excluded
- current series, episode, audio choice, live time, and time to the XP window
- run totals since Start

## Notes

- XP earns the same way a viewer does: real playback, real progress saves, server-side rules. It does not forge XP, skip ahead, or rewatch for credit.
- Selenite earns only through the site's own endpoints: first-time watchlist adds saved to `Planning`, ratings on unrated watched-list anime, and permanent comments on watched-list episodes. It never posts and deletes to farm.
- Comments post publicly under your account. The lane pauses itself if the site returns a skip or flagged event; press Stop to end the run.
- It uses the site's own cookies and same-origin API calls from open Re:ANIME tabs; no token is copied out of the browser.
- The runner tab is muted and plays at normal speed. Keep it on the Re:ANIME watch page; closing it stops the XP run. The Selenite farm uses its own hidden Re:ANIME tab and closes when the run ends.
- Episodes shorter than the site's minimum (`minEpisodeSecs`, 4 minutes by default) do not earn XP and are skipped.
- Daily limits, streak values, and Selenite caps are read live from Re:ANIME's `/xp` page, with the known defaults as fallback.
- Chrome must stay open for playback, the watchdog, and the reset alarm.

## Files

| File | Purpose |
| --- | --- |
| `manifest.json` | MV3 manifest, permissions, content scripts |
| `background.js` | Run state machine, watched-list pool, target picker, player control, XP confirmation, Selenite farm, daily reset |
| `content/reanime.js` | Same-origin API bridge, sign-in watcher, relay of the real video clock to the site's progress handler |
| `content/flix.js` | Arming, observing, and controlling the FlixCloud embed's `<video>` element |
| `popup.html`, `popup.css`, `popup.js` | Toolbar popup UI |
| `icons/` | Generated extension icons |
| `tools/make-icons.py` | Rebuilds the icons with no dependencies (`python3 tools/make-icons.py`) |
| `docs/popup.png` | Popup screenshot |

## Permissions

- `tabs` — open, navigate, and close the Re:ANIME runner tab and the hidden Selenite farm tab.
- `storage` — persist preferences, run state, local credit/blocked memory, Selenite counts, and commented-episode memory across service-worker restarts.
- `alarms` — watchdog during a run and wake-up at the daily reset.
- `host_permissions` for `reanime.cz` and `flixcloud.cc` — content scripts for the site and its embedded player.
