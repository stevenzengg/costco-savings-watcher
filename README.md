# costco-savings-watcher

Scrapes [Costco Same-Day Weekly Savings](https://sameday.costco.com/store/costco/collections/rc-weekly-savings), diffs snapshots against the previous run, and generates visual HTML reports showing new items, removed items, and price changes.

## Prerequisites

- **Node.js** (ES modules, `"type": "module"`)
- **Google Chrome** installed (Playwright uses the `chrome` channel)
- Playwright is installed as a dependency — no separate `npx playwright install` needed if Chrome is already present

## Setup

```bash
npm install
```

Copy `.env.example` to `.env` if you want to customize settings (all are optional, sensible defaults are used):

```bash
cp .env.example .env
```

Environment variables:
- `DEBUG_BROWSER=1` — show the browser during scraping (non-headless)
- `WEEKLY_SAVINGS_URL` — override the savings page URL

## Usage

### `npm run scrape`

Scrapes the weekly savings page, saves a JSON snapshot, diffs against the most recent previous snapshot in `snapshots/`, and generates an HTML diff report.

```bash
npm run scrape
```

### `npm run report`

Regenerates the HTML report from the latest snapshot without re-scraping. Useful for re-reading the most recent data without hitting the page again.

```bash
npm run report
```

### Debugging

Run with the browser visible to inspect what the scraper sees:

```bash
DEBUG_BROWSER=1 npm run scrape
```

## How the diff works

Each run saves a timestamped JSON snapshot to `snapshots/`. The diff compares the current scrape against the most recent previous snapshot file (sorted alphabetically, most recent last). Items are matched by product name.

The report highlights three kinds of changes:
- **New items** — appeared this week that weren't in the last snapshot
- **Removed items** — were in the last snapshot but are gone now
- **Price changes** — same product, different price

On the first run there is no previous snapshot to compare against, so the report shows the full listing with no diffs.

## Output

| Directory    | Contents                        |
| ------------ | ------------------------------- |
| `snapshots/` | JSON snapshots (`YYYY-MM-DD.json`) |
| `reports/`   | HTML diff reports (`YYYY-MM-DD.html`) |

## Viewing a report

Open the HTML file directly in any browser:

```bash
open reports/2026-01-15.html
```

Reports are self-contained — no server needed. They display a summary bar (new/removed/price changes/total), product cards with images and prices, and color-coded badges for each change type.

## Example

```bash
# First run — no diff, just a baseline
npm run scrape

# Next day — diffs against yesterday's snapshot
npm run scrape

# View the latest report
open reports/$(date +%Y-%m-%d).html
```
