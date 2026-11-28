// Browser test for the Borders & Capitals layer. Run while `npm.cmd run preview` is running:
//   node scripts/check-borders.mjs [url]
// Screenshots go to /screenshots (borders-*.png).
import { chromium } from 'playwright-core';
import { mkdirSync, existsSync } from 'node:fs';

const url = process.argv[2] || 'http://localhost:4173/';
mkdirSync('screenshots', { recursive: true });
const exe = ['C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'].find(existsSync);
const browser = await chromium.launch({ executablePath: exe, headless: true, args: ['--enable-gpu', '--ignore-gpu-blocklist', '--use-angle=d3d11', '--enable-unsafe-swiftshader'] });
const errors = [];
const shot = (page, name) => page.screenshot({ path: `screenshots/borders-${name}.png` });
const text = (page, sel) => page.evaluate((s) => document.querySelector(s)?.innerText.replace(/\s+/g, ' ').trim() || '', sel);
const labels = (page) => page.evaluate(() => {
  const vis = [...document.querySelectorAll('.bd-lbl:not([hidden])')];
  const by = (c) => vis.filter((e) => e.classList.contains(c)).map((e) => e.textContent.trim());
  return { total: vis.length, countries: by('bd-country').slice(0, 8), caps: by('bd-cap0').slice(0, 8), states: by('bd-state').slice(0, 8), stateCaps: by('bd-cap1').slice(0, 8) };
});

// ---------------------------------------------------------------- desktop
{
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await ctx.newPage();
  page.on('console', (m) => { if (m.type() === 'error' || m.type() === 'warning') errors.push(`${m.type()}: ${m.text()}`); });
  page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
  await page.goto(url + '#fps', { waitUntil: 'load' });
  await page.waitForSelector('#loader', { state: 'detached', timeout: 60000 });
  await page.waitForTimeout(1500);
  await page.click('[data-layer="borders"]');
  await page.waitForTimeout(700);
  await shot(page, '1-reveal');                       // mid draw-on animation
  await page.waitForTimeout(3500);
  console.log('layer on:', await page.getAttribute('[data-layer="borders"]', 'aria-pressed'), '| legend:', await text(page, '#legend'));
  console.log('labels (default zoom):', JSON.stringify(await labels(page)));
  await shot(page, '2-layer');

  // hover sweep until the readout names a country
  let found = null;
  outer: for (let y = 300; y <= 650; y += 25) {
    for (let x = 500; x <= 1000; x += 25) {
      await page.mouse.move(x, y);
      const r = await page.evaluate(() => document.querySelector('#readout .ro-country')?.textContent || '');
      if (r) { found = { x, y, r }; break outer; }
    }
  }
  if (found) { console.log('hover:', found.r); await page.waitForTimeout(300); await shot(page, '3-hover'); } else errors.push('no country under the mouse');

  // search India -> country card
  await page.fill('#search-input', 'India');
  await page.waitForSelector('#search-results li.sr-border', { timeout: 10000 }).catch(() => errors.push('no country in search results'));
  console.log('search:', await text(page, '#search-results li.sr-border'));
  await page.click('#search-results li.sr-border');
  await page.waitForSelector('#pane-country:not([hidden]) .ct-states', { timeout: 15000 }).catch(() => errors.push('country card / states did not load'));
  await page.waitForTimeout(4000);
  console.log('card:', (await text(page, '#pane-country')).slice(0, 900));
  console.log('labels (India):', JSON.stringify(await labels(page)));
  await shot(page, '4-india');

  // switch the view on disputed borders
  await page.click('.bd-view-btn');
  await page.waitForTimeout(3500);
  console.log('after switch:', await text(page, '.bd-view-row'), '| area:', await text(page, '.ct-stats'));
  await shot(page, '5-international');
  await page.click('.bd-view-btn');
  await page.waitForTimeout(800);

  // a state from the card list
  const tel = await page.$('.ct-states li button:has-text("Telangana")');
  if (tel) { await tel.click(); await page.waitForTimeout(3500); console.log('labels (Telangana):', JSON.stringify(await labels(page))); await shot(page, '6-telangana'); }
  else errors.push('Telangana not in the states list');

  // capital star -> forecast
  const star = await page.evaluate(() => {
    for (const e of document.querySelectorAll('.bd-cap0:not([hidden]), .bd-cap1:not([hidden])')) {
      const r = e.querySelector('i').getBoundingClientRect();
      if (r.left > 20 && r.right < innerWidth - 420 && r.top > 80 && r.bottom < innerHeight - 220) return { name: e.textContent.trim(), x: r.left + r.width / 2, y: r.top + r.height / 2 };
    }
    return null;
  });
  if (star) {
    const name = star.name;
    await page.mouse.click(star.x, star.y);
    await page.waitForTimeout(2500);
    console.log('clicked capital', name, '-> place panel:', (await text(page, '#pane-place')).slice(0, 120), '| country tab visible:', await page.isVisible('#tab-country'));
  }
  // long straight borders (US-Canada along the 49th parallel) must follow the globe
  await page.fill('#search-input', 'Canada');
  await page.waitForSelector('#search-results li.sr-border:has-text("Canada")', { timeout: 10000 }).catch(() => errors.push('no Canada in search'));
  await page.click('#search-results li.sr-border:has-text("Canada")');
  await page.waitForTimeout(4000);
  console.log('canada card:', (await text(page, '#pane-country .ct-head')), '| input:', await page.inputValue('#search-input'));
  await shot(page, '8-canada');
  console.log('fps:', await text(page, '#fps'));
  await ctx.close();
}

// ---------------------------------------------------------------- phone
{
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  const page = await ctx.newPage();
  page.on('pageerror', (e) => errors.push('phone pageerror: ' + e.message));
  await page.goto(url, { waitUntil: 'load' });
  await page.waitForSelector('#loader', { state: 'detached', timeout: 60000 });
  await page.tap('[data-layer="borders"]');
  await page.fill('#search-input', 'Brazil');
  await page.waitForSelector('#search-results li.sr-border', { timeout: 10000 }).catch(() => errors.push('phone: no country in search'));
  await page.tap('#search-results li.sr-border');
  await page.waitForSelector('#pane-country:not([hidden]) .ct-head', { timeout: 15000 }).catch(() => errors.push('phone: card did not open'));
  await page.waitForTimeout(4000);
  console.log('phone hScroll:', await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), '| layer bar scrollable:', await page.evaluate(() => { const n = document.querySelector('.layers'); return n.scrollWidth > n.clientWidth; }));
  await shot(page, '7-phone');
  await ctx.close();
}

await browser.close();
console.log(errors.length ? 'ERRORS:\n  ' + errors.join('\n  ') : '\nNo errors.');
