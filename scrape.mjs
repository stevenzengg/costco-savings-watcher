#!/usr/bin/env node

import { existsSync, readFileSync, writeFileSync, mkdirSync, readdirSync } from 'fs';
import { execSync } from 'child_process';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const SNAPSHOTS_DIR = join(__dirname, 'snapshots');
const REPORTS_DIR = join(__dirname, 'reports');

const BASE_URL = 'https://sameday.costco.com';
const SAVINGS_URL = `${BASE_URL}/store/costco/collections/rc-weekly-savings`;

const HEADLESS = !process.env.DEBUG_BROWSER;

function todayStr() {
  return new Date().toISOString().split('T')[0];
}

async function launchPage(browser) {
  const context = await browser.newContext({
    userAgent:
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36',
  });
  const page = await context.newPage();
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'webdriver', { get: () => false });
  });
  return page;
}

async function browseAsGuest(page) {
  await page.goto(BASE_URL, { waitUntil: 'domcontentloaded', timeout: 20000 });
  await page.waitForTimeout(1500);

  const guestBtn = await page.$('button:has-text("Browse as a guest")');
  if (!guestBtn) {
    console.error('  Could not find "Browse as a guest" button.');
    return false;
  }

  await guestBtn.click();
  await page.waitForTimeout(3000);
  return true;
}

async function scrapePage() {
  const { chromium } = await import('playwright');
  const browser = await chromium.launch({
    headless: HEADLESS,
    channel: 'chrome',
    args: [
      '--disable-blink-features=AutomationControlled',
      '--no-sandbox',
      '--disable-setuid-sandbox',
    ],
  });

  const page = await launchPage(browser);

  // Browse as guest first to establish session
  console.log('Browsing as guest...');
  const ok = await browseAsGuest(page);
  if (!ok) {
    await browser.close();
    return [];
  }

  // Navigate to the actual weekly savings page
  console.log(`Navigating to ${SAVINGS_URL}...`);
  await page.goto(SAVINGS_URL, { waitUntil: 'domcontentloaded', timeout: 30000 });

  const problem = await page.$('text="There was a problem loading this page"');
  if (problem) {
    console.error('  Page content failed to load.');
    await browser.close();
    return [];
  }

  console.log('Page loaded. Scrolling to load all items...');
  await page.waitForTimeout(2000);

  // Scroll to trigger lazy loading. Count product images to know when done.
  let prevCount = 0;
  let stable = 0;
  const maxScrolls = 30;
  let scrolls = 0;

  while (stable < 3 && scrolls < maxScrolls) {
    scrolls++;
    await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
    await page.waitForTimeout(1200);

    const currentCount = await page.evaluate(
      () => document.querySelectorAll('img[src*="cloudfront"]').length,
    );

    if (currentCount === prevCount && currentCount > 0) {
      stable++;
    } else {
      stable = 0;
    }
    prevCount = currentCount;

    const showMore = await page.$(
      'button:has-text("Show more"), button:has-text("See more"), button:has-text("Load more")',
    );
    if (showMore) {
      try {
        await showMore.click();
        await page.waitForTimeout(2000);
        stable = 0;
      } catch {}
    }
  }

  console.log(`  Found ${prevCount} product images. Extracting...`);

  const products = await page.evaluate(() => {
    const items = [];
    const seen = new Set();

    // Product cards are <a> tags containing cloudfront images.
    // The href attribute is set dynamically by React — use .href property.
    const prodLinks = [
      ...document.querySelectorAll('a'),
    ].filter((a) => a.querySelector('img[src*="cloudfront"]'));

    for (const link of prodLinks) {
      const text = link.innerText || '';

      // Extract sale price
      const currentMatch = text.match(/Current price:\s*(\$\s*\d+(?:[.]\d{2})?)/i);
      const price = currentMatch ? currentMatch[1].replace(/\s/g, '') : null;
      if (!price) continue;

      // Extract original price
      const origMatch = text.match(/Original Price:\s*(\$\s*\d+(?:[.]\d{2})?)/i);
      const originalPrice = origMatch ? origMatch[1].replace(/\s/g, '') : null;

      // Extract discount
      const discountMatch = text.match(/\$\s*(\d+(?:[.]\d{2})?)\s*off/i);
      const discount = discountMatch ? `$${discountMatch[1]} off` : null;

      // Extract name — the longest meaningful line after stripping prices and "Add"
      const lines = text.split('\n').map((l) => l.trim()).filter(Boolean);
      let name = '';
      for (const line of lines) {
        if (
          !line.startsWith('Current price') &&
          !line.startsWith('Original Price') &&
          !line.match(/^\$\d+(?:[.]\d{2})?$/) &&
          !line.match(/^\$\s*\d+(?:[.]\d{2})?\s*off$/i) &&
          line !== 'Add' &&
          line.length > name.length
        ) {
          name = line;
        }
      }
      if (!name || name.length < 3 || seen.has(name)) continue;
      seen.add(name);

      // Find product image within the link
      const img = link.querySelector('img[src*="cloudfront"]');
      const image = img ? img.getAttribute('src') || '' : '';

      items.push({
        name,
        price,
        originalPrice: originalPrice && originalPrice !== price ? originalPrice : null,
        discount,
        image,
        link: link.href,
      });
    }

    return items;
  });

  await browser.close();
  return products;
}

// ---------------------------------------------------------------------------
// Diff
// ---------------------------------------------------------------------------

function loadPreviousSnapshot(excludeFile) {
  if (!existsSync(SNAPSHOTS_DIR)) return null;

  const files = readdirSync(SNAPSHOTS_DIR)
    .filter((f) => f.endsWith('.json') && f !== excludeFile)
    .sort()
    .reverse();

  if (files.length === 0) return null;

  const file = files[0];
  return {
    data: JSON.parse(readFileSync(join(SNAPSHOTS_DIR, file), 'utf8')),
    file,
  };
}

function diffSnapshots(prevItems, currentItems) {
  const prevMap = new Map(prevItems.map((p) => [p.name, p]));
  const currMap = new Map(currentItems.map((p) => [p.name, p]));

  const added = currentItems.filter((p) => !prevMap.has(p.name));
  const removed = prevItems.filter((p) => !currMap.has(p.name));

  const priceChanged = [];
  for (const [name, curr] of currMap) {
    const prev = prevMap.get(name);
    if (prev && prev.price !== curr.price) {
      priceChanged.push({
        name,
        oldPrice: prev.price,
        newPrice: curr.price,
        image: curr.image,
        link: curr.link,
      });
    }
  }

  return { added, removed, priceChanged };
}

// ---------------------------------------------------------------------------
// HTML Report
// ---------------------------------------------------------------------------

function esc(s) {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function itemCard(item, badgeLabel, badgeClass) {
  const imageHtml = item.image
    ? `<a href="${esc(item.link)}" target="_blank" rel="noopener"><img class="card-img" src="${esc(item.image)}" alt="${esc(item.name)}" loading="lazy" onerror="this.style.display='none'"></a>`
    : '<div class="card-img card-img-placeholder">No image</div>';

  return `
    <div class="card">
      ${imageHtml}
      <div class="card-body">
        <span class="card-badge ${badgeClass}">${badgeLabel}</span>
        <a href="${esc(item.link)}" target="_blank" rel="noopener" class="card-link"><div class="card-name" title="${esc(item.name)}">${esc(item.name)}</div></a>
        <span class="card-price">${esc(item.price)}</span>
        ${item.originalPrice ? `<span class="card-original">${esc(item.originalPrice)}</span>` : ''}
        ${item.discount ? `<div class="card-discount">${esc(item.discount)}</div>` : ''}
      </div>
    </div>`;
}

function generateReport(prevSnapshot, currentProducts, diff, date) {
  mkdirSync(REPORTS_DIR, { recursive: true });

  const { added, removed, priceChanged } = diff;
  const hasChanges = added.length + removed.length + priceChanged.length > 0;

  const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Costco Weekly Savings — ${date}</title>
<style>
  *, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }
  body {
    font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
    background: #f5f5f7; color: #1d1d1f; padding: 24px 32px;
    max-width: 1400px; margin: 0 auto;
  }
  h1 { font-size: 28px; font-weight: 700; margin-bottom: 4px; }
  .subtitle { color: #86868b; margin-bottom: 28px; font-size: 14px; }
  .summary { display: flex; gap: 14px; margin-bottom: 36px; flex-wrap: wrap; }
  .stat {
    background: #fff; border-radius: 12px; padding: 18px 24px;
    box-shadow: 0 1px 4px rgba(0,0,0,.08); min-width: 120px;
  }
  .stat-value { font-size: 30px; font-weight: 700; line-height: 1.1; }
  .stat-label { font-size: 13px; color: #86868b; margin-top: 4px; }
  .stat.added .stat-value { color: #30b158; }
  .stat.removed .stat-value { color: #ff3b30; }
  .stat.changed .stat-value { color: #ff9500; }
  .stat.total .stat-value { color: #007aff; }
  h2 { font-size: 20px; font-weight: 600; margin: 36px 0 16px; padding-bottom: 10px; border-bottom: 2px solid #e5e5ea; }
  .grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(260px, 1fr)); gap: 14px; }
  .card {
    background: #fff; border-radius: 14px; overflow: hidden;
    box-shadow: 0 1px 3px rgba(0,0,0,.1); transition: box-shadow .15s, transform .15s;
  }
  .card:hover { transform: translateY(-2px); box-shadow: 0 6px 20px rgba(0,0,0,.12); }
  .card-img { width: 100%; height: 200px; object-fit: contain; background: #fafafa; padding: 14px; }
  .card-img-placeholder { display: flex; align-items: center; justify-content: center; color: #c7c7cc; font-size: 14px; }
  .card-body { padding: 12px 16px 18px; }
  .card-name {
    font-size: 13px; font-weight: 500; line-height: 1.4; margin-bottom: 8px;
    display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden;
  }
  .card-link { text-decoration: none; color: inherit; }
  .card-price { font-size: 17px; font-weight: 700; }
  .card-original { font-size: 13px; color: #86868b; text-decoration: line-through; margin-left: 6px; }
  .card-discount { font-size: 12px; color: #30b158; font-weight: 600; margin-top: 4px; }
  .card-badge {
    display: inline-block; padding: 2px 8px; border-radius: 5px;
    font-size: 11px; font-weight: 600; text-transform: uppercase; letter-spacing: .3px; margin-bottom: 8px;
  }
  .badge-new { background: #e8f8ed; color: #1b873b; }
  .badge-gone { background: #ffe5e5; color: #cc2936; }
  .badge-price { background: #fff3e0; color: #c26900; }
  .empty { color: #86868b; font-style: italic; padding: 12px 0; }
  .no-changes { text-align: center; padding: 60px 20px; color: #86868b; }
  .no-changes h3 { font-size: 22px; margin-bottom: 8px; color: #1d1d1f; }
  .footer { margin-top: 48px; padding-top: 20px; border-top: 1px solid #e5e5ea; font-size: 12px; color: #aeaeb2; }
</style>
</head>
<body>

<h1>Costco Same-Day &mdash; Weekly Savings</h1>
<p class="subtitle">${date} &mdash; compared against ${
    prevSnapshot ? esc(prevSnapshot.file.replace('.json', '')) : 'first snapshot'
  }</p>

<div class="summary">
  <div class="stat added"><div class="stat-value">+${added.length}</div><div class="stat-label">New items</div></div>
  <div class="stat removed"><div class="stat-value">&minus;${removed.length}</div><div class="stat-label">Removed</div></div>
  <div class="stat changed"><div class="stat-value">${priceChanged.length}</div><div class="stat-label">Price changes</div></div>
  <div class="stat total"><div class="stat-value">${currentProducts.length}</div><div class="stat-label">Total on sale</div></div>
</div>

${
  hasChanges
    ? `
<h2>New This Week &mdash; <span style="font-weight:400;font-size:14px;color:#30b158;">${added.length} added</span></h2>
${added.length === 0 ? '<p class="empty">No new items this week.</p>' : `<div class="grid">${added.map((i) => itemCard(i, 'NEW', 'badge-new')).join('')}</div>`}

<h2>Gone This Week &mdash; <span style="font-weight:400;font-size:14px;color:#ff3b30;">${removed.length} removed</span></h2>
${removed.length === 0 ? '<p class="empty">No items removed this week.</p>' : `<div class="grid" style="opacity:0.75">${removed.map((i) => itemCard(i, 'REMOVED', 'badge-gone')).join('')}</div>`}

<h2>Price Changes &mdash; <span style="font-weight:400;font-size:14px;color:#ff9500;">${priceChanged.length} changed</span></h2>
${priceChanged.length === 0 ? '<p class="empty">No price changes this week.</p>' : `<div class="grid">${priceChanged.map((i) => `
    <div class="card">
      ${i.image ? `<img class="card-img" src="${esc(i.image)}" alt="${esc(i.name)}" loading="lazy" onerror="this.style.display='none'">` : '<div class="card-img card-img-placeholder">No image</div>'}
      <div class="card-body">
        <span class="card-badge badge-price">PRICE CHANGE</span>
        <div class="card-name" title="${esc(i.name)}">${esc(i.name)}</div>
        <span class="card-price">${esc(i.newPrice)}</span>
        <span class="card-original">was ${esc(i.oldPrice)}</span>
      </div>
    </div>`).join('')}</div>`
}
`
    : `
<div class="no-changes">
  <h3>No Changes Detected</h3>
  <p>The weekly savings lineup is identical to the previous snapshot.</p>
  <p style="margin-top:6px">${currentProducts.length} items currently listed on sale.</p>
</div>
`
}

<div class="footer">
  Generated by costco-savings-watcher &bull; ${new Date().toLocaleString()}
</div>

</body>
</html>`;

  const reportPath = join(REPORTS_DIR, `${date}.html`);
  writeFileSync(reportPath, html);
  return reportPath;
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main() {
  if (process.argv.includes('--report-only')) {
    if (!existsSync(REPORTS_DIR)) {
      console.error('No reports directory found. Run a scrape first: npm run scrape');
      process.exit(1);
    }

    const reports = readdirSync(REPORTS_DIR)
      .filter((f) => f.endsWith('.html'))
      .sort()
      .reverse();

    if (reports.length === 0) {
      console.error('No report files found in reports/. Run a scrape first: npm run scrape');
      process.exit(1);
    }

    const latest = join(REPORTS_DIR, reports[0]);
    console.log(`Opening latest report: ${latest}`);
    execSync(`open "${latest}"`);
    process.exit(0);
  }

  mkdirSync(SNAPSHOTS_DIR, { recursive: true });
  mkdirSync(REPORTS_DIR, { recursive: true });

  const date = todayStr();

  console.log('╔══════════════════════════════════════════╗');
  console.log('║  Costco Same-Day Weekly Savings Watcher ║');
  console.log('╚══════════════════════════════════════════╝\n');

  console.log('Scraping weekly savings (guest browsing — no login needed)...');
  const products = await scrapePage();

  if (products.length === 0) {
    console.error('\nNo products found.');
    console.error('Tip: run with DEBUG_BROWSER=1 node scrape.mjs to inspect.');
    process.exit(1);
  }

  const snapshotFile = `${date}.json`;
  const snapshotPath = join(SNAPSHOTS_DIR, snapshotFile);
  writeFileSync(snapshotPath, JSON.stringify(products, null, 2));
  console.log(`Snapshot saved: snapshots/${snapshotFile}  (${products.length} items)`);

  const prev = loadPreviousSnapshot(snapshotFile);

  if (prev) {
    console.log(`Comparing against: ${prev.file}`);
    const diff = diffSnapshots(prev.data, products);

    const lines = [];
    if (diff.added.length) lines.push(`+${diff.added.length} new`);
    if (diff.removed.length) lines.push(`-${diff.removed.length} removed`);
    if (diff.priceChanged.length) lines.push(`${diff.priceChanged.length} price changes`);
    console.log(`  ${lines.join(', ') || 'no changes'}`);

    const reportPath = generateReport(prev, products, diff, date);
    console.log(`\nReport: reports/${date}.html`);
    console.log(`  open "${reportPath}"\n`);
  } else {
    console.log('First snapshot saved. Run again later to detect changes.\n');

    const reportPath = generateReport(
      null,
      products,
      { added: [], removed: [], priceChanged: [] },
      date,
    );
    console.log(`Browse report: reports/${date}.html`);
    console.log(`  open "${reportPath}"\n`);
  }
}

main().catch((err) => {
  console.error('\nFatal error:', err.message);
  if (process.env.DEBUG_BROWSER) console.error(err.stack);
  process.exit(1);
});
