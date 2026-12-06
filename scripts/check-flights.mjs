// Checks the live air-traffic layer: planes load and draw, a click opens the Flight card (route, aircraft),
// follow mode keeps the camera on the plane, and flight-number search finds it.
// Usage: node scripts/check-flights.mjs [url]   (expects `npm run dev` running; the dev server stands in for the relay)
import { chromium } from 'playwright-core';
import { existsSync, mkdirSync } from 'node:fs';

const exe = ['C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'].find(existsSync);
const browser = await chromium.launch({ executablePath: exe, headless: true, args: ['--use-angle=d3d11', '--ignore-gpu-blocklist'] });
const page = await browser.newPage({ viewport: { width: 1400, height: 860 } });
const errors = [];
page.on('pageerror', (e) => errors.push(e.message));
page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
mkdirSync('screenshots', { recursive: true });
await page.goto(process.argv[2] || 'http://localhost:5180/');
await page.waitForSelector('#loader', { state: 'detached', timeout: 90000 });
await page.waitForTimeout(1500);

await page.click('[data-layer="flights"]');
await page.waitForFunction(() => !document.querySelector('[data-layer="flights"]').classList.contains('busy'), null, { timeout: 60000 });
await page.waitForTimeout(1500);
const legend = await page.locator('#legend').innerText();
console.log('legend:', legend.replace(/\n/g, ' | '));
await page.screenshot({ path: 'screenshots/flights-world.png' });

// zoom over Europe and click the plane nearest the middle of the screen
await page.locator('#search-input').fill('Frankfurt');
await page.waitForSelector('#search-results li[data-i]', { timeout: 20000 });
await page.keyboard.press('Enter');
await page.waitForTimeout(3500);
await page.screenshot({ path: 'screenshots/flights-europe.png' });
const target = await page.evaluate(() => window.__flightsDebug?.nearestToCentre());
console.log('nearest plane:', JSON.stringify(target));
if (target) {
  await page.mouse.move(target.x, target.y);
  await page.waitForTimeout(400);
  console.log('hover:', (await page.locator('#readout').innerText()).replace(/\n/g, ' | '));
  await page.mouse.click(target.x, target.y);
  await page.waitForTimeout(5000);
  console.log('card:', (await page.locator('#pane-flight').innerText()).replace(/\n/g, ' | ').slice(0, 700));
  await page.screenshot({ path: 'screenshots/flights-card.png' });
  await page.click('.fl-follow');
  await page.waitForTimeout(3500);
  const st = await page.evaluate(() => window.__flightsDebug?.followState());
  console.log('follow:', JSON.stringify(st));
  await page.screenshot({ path: 'screenshots/flights-follow.png' });

  // search for the same plane by callsign
  if (target.callsign) {
    await page.click('#sheet-close');
    await page.locator('#search-input').fill(target.callsign);
    await page.waitForSelector('#search-results li.sr-flight', { timeout: 20000 }).catch(() => {});
    console.log('search:', (await page.locator('#search-results').innerText()).replace(/\n/g, ' | ').slice(0, 300));
    await page.keyboard.press('Enter');
    await page.waitForTimeout(3500);
    console.log('after search pick, flight tab visible:', await page.isVisible('#pane-flight'));
    await page.screenshot({ path: 'screenshots/flights-search.png' });
  }
}
console.log('errors:', JSON.stringify(errors, null, 1));
await browser.close();
