#!/usr/bin/env node

import { chromium } from 'playwright';
import { execSync } from 'child_process';
import { createDecipheriv, pbkdf2Sync } from 'crypto';
import {
  existsSync, readFileSync, writeFileSync, mkdirSync,
  copyFileSync, readdirSync, unlinkSync,
} from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import { homedir } from 'os';

const __dirname = dirname(fileURLToPath(import.meta.url));
const STATE_FILE = join(__dirname, 'browser-state.json');
const SNAPSHOTS_DIR = join(__dirname, 'snapshots');
const REPORTS_DIR = join(__dirname, 'reports');

const WEEKLY_URL =
  process.env.WEEKLY_SAVINGS_URL ||
  'https://sameday.costco.com/store/costco/collections/weekly-savings';

const CHROME_COOKIES_DB =
  process.env.CHROME_COOKIES_DB ||
  join(homedir(), 'Library/Application Support/Google/Chrome/Default/Cookies');

const HEADLESS = !process.env.DEBUG_BROWSER;

function todayStr() {
  return new Date().toISOString().split('T')[0];
}

// ---------------------------------------------------------------------------
// Chrome cookie extraction (macOS Keychain + SQLite + AES-128-CBC)
// ---------------------------------------------------------------------------

function getChromeKey() {
  try {
    return execSync(
      'security find-generic-password -w -s "Chrome Safe Storage" 2>/dev/null',
      { encoding: 'utf8', timeout: 5000 },
    ).trim();
  } catch {
    return null;
  }
}

function decryptChromeValue(encryptedHex, rawKey) {
  if (!encryptedHex || encryptedHex.length < 6) return null;
  const encrypted = Buffer.from(encryptedHex, 'hex');
  const prefix = encrypted.slice(0, 3).toString('ascii');

  if (prefix === 'v10') {
    const ciphertext = encrypted.slice(3);
    const salt = Buffer.from('saltysalt');
    const iv = Buffer.from('                ');
    const key = pbkdf2Sync(rawKey, salt, 1003, 16, 'sha1');
    try {
      const decipher = createDecipheriv('aes-128-cbc', key, iv);
      decipher.setAutoPadding(true);
      return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
    } catch {
      return null;
    }
  }

  return null;
}

function extractChromeCookies() {
  if (!existsSync(CHROME_COOKIES_DB)) {
    console.log(`  Chrome cookies DB not found at: ${CHROME_COOKIES_DB}`);
    return [];
  }

  const key = getChromeKey();
  if (!key) {
    console.log('  Could not read Chrome encryption key from Keychain.');
    console.log('  (When run from a terminal, macOS will prompt for Keychain access.)');
    return [];
  }

  const tmpDb = '/tmp/_costco_watcher_cookies.db';
  try {
    copyFileSync(CHROME_COOKIES_DB, tmpDb);
  } catch (e) {
    console.log(`  Could not copy Chrome cookies DB: ${e.message}`);
    return [];
  }

  try {
    const sql =
      `SELECT host_key, name, encrypted_value, path, expires_utc, is_secure, is_httponly
       FROM cookies
       WHERE host_key LIKE '%costco%'
          OR host_key LIKE '%instacart%'
          OR host_key LIKE '%sameday%'`;

    const raw = execSync(`sqlite3 "${tmpDb}" "${sql}"`, {
      encoding: 'utf8',
      timeout: 5000,
    });

    const cookies = [];
    for (const line of raw.trim().split('\n')) {
      if (!line) continue;
      const parts = line.split('|');
      if (parts.length < 7) continue;

      const [domain, name, encVal, path, expires, secure, httpOnly] = parts;
      const value = decryptChromeValue(encVal, key);
      if (!value) continue;

      const expiresNum = parseInt(expires, 10);
      const unixExpires = expiresNum
        ? Math.floor(expiresNum / 1000000 - 11644473600)
        : -1;

      if (unixExpires > 0 && unixExpires < Date.now() / 1000) continue;

      cookies.push({
        name,
        value,
        domain,
        path: path || '/',
        expires: unixExpires,
        httpOnly: httpOnly === '1',
        secure: secure === '1',
        sameSite: 'Lax',
      });
    }

    return cookies;
  } catch (e) {
    console.log(`  SQLite query failed: ${e.message}`);
    return [];
  } finally {
    try { unlinkSync(tmpDb); } catch {}
  }
}

function cookiesToStorageState(cookies) {
  const relevant = cookies.filter(
    (c) =>
      c.domain &&
      (c.domain.includes('costco') ||
        c.domain.includes('instacart') ||
        c.domain.includes('sameday')),
  );
  return { cookies: relevant, origins: [] };
}

// ---------------------------------------------------------------------------
// Session bootstrap — three-tier: saved state > Chrome cookies > interactive
// ---------------------------------------------------------------------------

async function getOrCreateSession() {
  // Tier 1: saved state from previous run
  if (existsSync(STATE_FILE)) {
    console.log('Using saved browser session from browser-state.json');
    return JSON.parse(readFileSync(STATE_FILE, 'utf8'));
  }

  // Tier 2: extract Chrome cookies
  console.log('No saved session. Extracting Costco cookies from Chrome...');
  const chromeCookies = extractChromeCookies();

  if (chromeCookies.length > 0) {
    console.log(`  Extracted ${chromeCookies.length} relevant cookies.`);
    const state = cookiesToStorageState(chromeCookies);
    writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
    console.log('  Session saved to browser-state.json\n');
    return state;
  }

  // Tier 3: interactive login
  console.log('\n  Could not extract cookies from Chrome automatically.');
  console.log('  Opening visible browser for one-time login...\n');
  console.log('  ┌─────────────────────────────────────────────────┐');
  console.log('  │ 1. Sign in with your Costco account             │');
  console.log('  │ 2. Wait for the weekly savings page to load     │');
  console.log('  │ 3. Return to this terminal and press Enter      │');
  console.log('  └─────────────────────────────────────────────────┘\n');

  const browser = await chromium.launch({
    headless: false,
    channel: 'chrome',
    args: ['--disable-blink-features=AutomationControlled'],
  });

  const context = await browser.newContext();
  const page = await context.newPage();
  await page.goto(WEEKLY_URL, { waitUntil: 'domcontentloaded', timeout: 60000 });

  // Auto-click "Sign in via Costco.com" to skip the auth wall
  const signInBtn = await page.$('button:has-text("Sign in via Costco.com")');
  if (signInBtn) {
    await signInBtn.click();
    await page.waitForTimeout(3000);
  }

  await new Promise((resolve) => {
    process.stdin.once('data', () => resolve());
  });

  const state = await context.storageState();
  writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
  await browser.close();
  console.log('  Session saved to browser-state.json\n');
  return state;
}

// ---------------------------------------------------------------------------
// Scraper
// ---------------------------------------------------------------------------

async function scrapePage(storageState) {
  const browser = await chromium.launch({
    headless: HEADLESS,
    channel: 'chrome',
    args: [
      '--disable-blink-features=AutomationControlled',
      '--no-sandbox',
      '--disable-setuid-sandbox',
    ],
  });

  const context = await browser.newContext({
    storageState,
    userAgent:
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36',
  });

  const page = await context.newPage();

  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'webdriver', { get: () => false });
  });

  console.log(`Navigating to ${WEEKLY_URL}...`);
  await page.goto(WEEKLY_URL, { waitUntil: 'domcontentloaded', timeout: 30000 });

  if (page.url().includes('?next=') || page.url().includes('/logon')) {
    console.error('  Auth wall detected — session may be expired or invalid.');
    console.error('  Delete browser-state.json and re-run to create a fresh session.');
    await browser.close();
    return [];
  }

  // Verify content loaded
  const problem = await page.$('text="There was a problem loading this page"');
  if (problem) {
    console.error('  Page content failed to load — authentication may be required.');
    console.error('  Delete browser-state.json and re-run to log in.');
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
    await page.waitForTimeout(1500);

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
    const priceRe = /\$\s*\d+(?:[.]\d{2})?/;
    const items = [];
    const seen = new Set();

    // Strategy: find product images, climb up to find the card container
    const prodImgs = [...document.querySelectorAll('img[src*="cloudfront"]')].filter(
      (img) => img.width > 80 && img.height > 80,
    );

    for (const img of prodImgs) {
      // Climb up to find a card-size container (at least this img's height tall)
      let card = img;
      for (let i = 0; i < 6; i++) {
        const parent = card.parentElement;
        if (!parent || parent === document.body) break;
        // Stop when we hit a grid/list container that holds multiple cards
        if (parent.children.length > 1 && parent.children.length < 100) {
          card = parent;
        } else {
          break;
        }
      }
      // Walk back to the nearest containing "card" div
      card = img.closest('div') || img;
      for (let i = 0; i < 4; i++) {
        if (!card.parentElement || card.parentElement === document.body) break;
        card = card.parentElement;
      }

      // Get the high-res image URL (strip size params if present)
      let image = img.getAttribute('src') || '';
      // Instacart image URLs often have size params; try to get original quality
      const srcSet = img.getAttribute('srcset');
      if (srcSet) {
        const candidates = srcSet.split(',').map((s) => s.trim().split(' ')[0]);
        const largest = candidates[candidates.length - 1];
        if (largest) image = largest;
      }

      // Extract all text content within the card
      const allText = card.textContent || '';

      // Find prices
      const prices = allText.match(priceRe) || [];

      // The sale price is usually the last price mentioned
      const price = prices.length > 0 ? prices[prices.length - 1] : null;
      const originalPrice = prices.length > 1 ? prices[0] : null;

      if (!price) continue;

      // Find name: text that isn't a price
      // Walk the card's text nodes to find the longest non-price text
      const walker = document.createTreeWalker(card, NodeFilter.SHOW_TEXT, null, false);
      let longestText = '';
      while (walker.nextNode()) {
        const t = walker.currentNode.textContent.trim();
        if (t && !priceRe.test(t) && t.length > longestText.length && t.length > 3 && t.length < 200) {
          longestText = t;
        }
      }
      const name = longestText || 'Unknown Item';

      if (seen.has(name)) continue;
      seen.add(name);

      // Find discount: text with "%", "save", "off" near prices
      const discountRe = /(\d+%\s*(?:off)?|save\s*\$\s*\d+(?:[.]\d{2})?|\$\s*\d+(?:[.]\d{2})?\s*off)/i;
      const discountMatch = allText.match(discountRe);
      const discount = discountMatch ? discountMatch[0] : null;

      // Don't duplicate the sale price as original
      const finalOriginal = originalPrice && originalPrice !== price ? originalPrice : null;

      // Find product link
      const linkEl = card.querySelector('a[href*="/product/"]');
      const link = linkEl ? linkEl.href : '';

      items.push({
        name,
        price,
        originalPrice: finalOriginal,
        discount,
        image,
        link,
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
    ? `<img class="card-img" src="${esc(item.image)}" alt="${esc(item.name)}" loading="lazy" onerror="this.style.display='none'">`
    : '<div class="card-img card-img-placeholder">No image</div>';

  return `
    <div class="card">
      ${imageHtml}
      <div class="card-body">
        <span class="card-badge ${badgeClass}">${badgeLabel}</span>
        <div class="card-name" title="${esc(item.name)}">${esc(item.name)}</div>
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
  mkdirSync(SNAPSHOTS_DIR, { recursive: true });
  mkdirSync(REPORTS_DIR, { recursive: true });

  const date = todayStr();

  console.log('╔══════════════════════════════════════════╗');
  console.log('║  Costco Same-Day Weekly Savings Watcher ║');
  console.log('╚══════════════════════════════════════════╝\n');

  const storageState = await getOrCreateSession();

  console.log('Scraping weekly savings...');
  const products = await scrapePage(storageState);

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
