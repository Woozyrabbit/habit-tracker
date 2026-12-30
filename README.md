# Daily — a tiny habit tracker

**Live:** https://htmlpreview.github.io/?https://github.com/Woozyrabbit/habit-tracker/blob/main/index.html

(The live link renders this repo's `index.html` directly in the browser.)

A single-file habit tracker with daily ticks, streaks, and browser-local storage. No build step,
no account, no server, no network requests — `index.html` is the whole app.

## The one-paragraph prompt

> Build a tiny habit tracker that runs from a single self-contained HTML page with no build step:
> let me add habits, tap a big check to tick one off for today, and see my current streak (counted
> in consecutive days, staying alive until midnight if yesterday was ticked), my best streak and
> my total ticks, plus a 7-day dot strip where I can tap a past day to backfill a miss; save
> everything in this browser's localStorage so it survives a reload, with no account and no
> server; make it work offline and on a phone, follow the system light/dark theme, and render any
> habit name as plain text so nothing I type is ever injected as HTML.

## What it does

- **Daily ticks** — one tap on the big check marks today done; tap again to undo.
- **Streaks** — current streak counts back from today (or from yesterday while today is still
  unticked, so the streak survives until midnight), plus best-ever streak and total ticks.
- **7-day strip** — each habit shows the last seven days; tap any day to fix a missed tick.
- **Saved in the browser** — state lives in `localStorage` under `bigz-habit-tracker-v1`; two open
  tabs stay in sync; nothing leaves the device.
- **Add / delete / undo** — names are normalised, max 60 chars, duplicates blocked
  case-insensitively; delete shows an Undo toast.
- **Light & dark** — follows `prefers-color-scheme`; responsive down to small phones.

## Tests

`tests/cdp_test.mjs` drives the real page in a headless Chromium over the DevTools protocol
(14 checks): add, tick, untick, reload persistence, streak maths (alive, broken, multi-day),
week-strip backfill, HTML-injection safety, delete + undo, duplicate guard, and screenshots in
both themes.

```bash
node tests/cdp_test.mjs "$PWD"
```
