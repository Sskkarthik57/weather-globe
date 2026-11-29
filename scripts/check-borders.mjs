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
// labels are painted on one canvas; the layer lists what it painted (type, text, screen position) for tests
const placed = (page) => page.evaluate(() => document.querySelector('.bd-canvas')?.placed || []);
const labels = async (page) => {
  const p = await placed(page);
  const by = (t) => p.filter((l) => l.type === t).map((l) => l.text);
  return { total: p.length, countries: by('country').slice(0, 8), caps: by('cap0').slice(0, 8), states: by('state').slice(0, 8), stateCaps: by('cap1').slice(0, 8) };
};
const waitLabels = (page, t = 60000) => page.waitForFunction(() => (document.querySelector('.bd-canvas')?.placed || []).length > 0, null, { timeout: t });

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
  await waitLabels(page).catch(() => errors.push('no labels after turning borders on'));
  await page.waitForTimeout(300);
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
  await page.waitForSelector('#pane-country:not([hidden]) .ct-states', { timeout: 30000 }).catch(() => errors.push('country card / states did not load'));
  await page.waitForTimeout(4000);
  console.log('card:', (await text(page, '#pane-country')).slice(0, 400));
  console.log('labels (India):', JSON.stringify(await labels(page)));
  await shot(page, '4-india');

  // switch the view on disputed borders
  await page.click('.bd-view-btn');
  await page.waitForTimeout(3000);
  console.log('after switch:', await text(page, '.bd-view-row'), '| area:', await text(page, '.ct-stats'));
  await shot(page, '5-international');
  await page.click('.bd-view-btn');
  await page.waitForTimeout(800);

  // click inside India on Telangana's label position -> state card
  const tel = (await placed(page)).find((l) => l.type === 'state' && l.text === 'Telangana');
  if (tel) {
    await page.mouse.move(tel.x, tel.y + 12);
    await page.waitForTimeout(300);
    console.log('hover in India:', await text(page, '#readout .ro-country'));
    await page.mouse.click(tel.x, tel.y + 12);
  } else {
    console.log('(Telangana label not on screen; picking it from the list)');
    await page.click('.ct-states li button:has-text("Telangana")');
  }
  await page.waitForSelector('#pane-state:not([hidden]) .ct-stats', { timeout: 15000 }).catch(() => errors.push('state card did not open'));
  await page.waitForTimeout(4000);
  console.log('state card:', (await text(page, '#pane-state')).slice(0, 600));
  console.log('labels (Telangana):', JSON.stringify(await labels(page)));
  await shot(page, '6-telangana');

  // a neighbour from the state card
  const nb = await page.$('.st-nb button');
  if (nb) {
    await nb.click();
    await page.waitForTimeout(3500);
    console.log('neighbour:', await text(page, '#pane-state .place-title'));
    await shot(page, '6b-neighbour');
  } else errors.push('no neighbours in the state card');

  // back to the country card
  await page.click('.st-back');
  await page.waitForTimeout(800);
  console.log('back to:', await text(page, '#pane-country .place-title'), '| state tab hidden:', await page.isHidden('#tab-state'));

  // capital star / dot (painted on the canvas) -> forecast
  const cap = (await placed(page)).find((l) => (l.type === 'cap0' || l.type === 'cap1') && l.x > 40 && l.x < 1000 && l.y > 90 && l.y < 680);
  if (cap) {
    await page.mouse.click(cap.x, cap.y);
    await page.waitForTimeout(2500);
    console.log('clicked capital', cap.text, '-> place panel:', (await text(page, '#pane-place')).slice(0, 80), '| country tab visible:', await page.isVisible('#tab-country'));
  } else errors.push('no capital on screen to click');

  // long straight borders (US-Canada along the 49th parallel) must follow the globe
  await page.fill('#search-input', 'Canada');
  await page.waitForSelector('#search-results li.sr-border:has-text("Canada")', { timeout: 10000 }).catch(() => errors.push('no Canada in search'));
  await page.click('#search-results li.sr-border:has-text("Canada")');
  await page.waitForTimeout(4000);
  console.log('canada card:', await text(page, '#pane-country .ct-head'));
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
  await page.fill('#search-input', 'Maharashtra');
  await page.waitForSelector('#search-results li.sr-border', { timeout: 20000 }).catch(() => errors.push('phone: no state in search'));
  await page.tap('#search-results li.sr-border');
  await page.waitForSelector('#pane-state:not([hidden]) .ct-stats', { timeout: 20000 }).catch(() => errors.push('phone: state card did not open'));
  await page.waitForTimeout(4000);
  console.log('phone state card:', (await text(page, '#pane-state')).slice(0, 160));
  console.log('phone hScroll:', await page.evaluate(() => document.documentElement.scrollWidth > innerWidth));
  await shot(page, '7-phone');
  await ctx.close();
}

await browser.close();
console.log(errors.length ? 'ERRORS:\n  ' + errors.join('\n  ') : '\nNo errors.');
