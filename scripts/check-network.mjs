// Weak-Wi-Fi test: drops downloads on purpose and checks that the app recovers by itself (retries) or,
// when a file never arrives, says so in the legend with a working "Try again".
// Run while `npm.cmd run preview` is running:  node scripts/check-network.mjs [url]
import { chromium } from 'playwright-core';
import { existsSync } from 'node:fs';

const url = process.argv[2] || 'http://localhost:4173/';
const exe = ['C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'].find(existsSync);
const browser = await chromium.launch({ executablePath: exe, headless: true, args: ['--enable-gpu', '--ignore-gpu-blocklist', '--use-angle=d3d11', '--enable-unsafe-swiftshader'] });
const errors = [];
const legend = (page) => page.evaluate(() => document.getElementById('legend').innerText.replace(/\s+/g, ' '));
const banner = (page) => page.evaluate(() => (document.getElementById('banner').hidden ? '' : document.getElementById('banner').innerText.replace(/\s+/g, ' ')));

// 1) every data file fails twice, then works: everything must still appear, with no error banner
{
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await ctx.newPage();
  const fails = new Map();
  await ctx.route(/\/(textures|borders|rivers|data)\//, (route) => {
    const u = route.request().url();
    const n = fails.get(u) || 0;
    if (n < 2) { fails.set(u, n + 1); return route.abort('connectionreset'); }
    return route.continue();
  });
  await page.goto(url, { waitUntil: 'load' });
  await page.waitForSelector('#loader', { state: 'detached', timeout: 120000 }).catch(async () => {
    const at = await page.evaluate(() => `${document.getElementById('loader-text')?.textContent} ${document.getElementById('loader-fill')?.style.width}`);
    errors.push(`flaky: globe never appeared (loader stuck at: ${at})`);
  });
  await page.click('[data-layer="borders"]');
  await page.click('[data-layer="rivers"]');
  const ok = await page.waitForFunction(() => (document.querySelector('.bd-canvas')?.placed || []).length > 0, null, { timeout: 90000 }).then(() => true, () => false);
  await page.waitForTimeout(4000);
  console.log('flaky network: borders shown:', ok, '| dropped downloads:', [...fails.values()].reduce((a, b) => a + b, 0), '| legend:', await legend(page));
  console.log('  banner:', (await banner(page)) || '(none)');
  if (!ok) errors.push('flaky: borders did not recover');
  if (await banner(page)) errors.push('flaky: error banner shown although every file arrived in the end');
  if (!/Rivers pulses/.test(await legend(page))) errors.push('flaky: rivers did not recover');
  await ctx.close();
}

// 2) the borders file never arrives: legend says so; "Try again" works once the connection is back
{
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await ctx.newPage();
  let blocked = true;
  await ctx.route(/\/borders\//, (route) => (blocked ? route.abort('internetdisconnected') : route.continue()));
  await page.goto(url, { waitUntil: 'load' });
  await page.waitForSelector('#loader', { state: 'detached', timeout: 120000 });
  await page.click('[data-layer="borders"]');
  console.log('offline: while loading:', await legend(page));
  await page.waitForSelector('.lg-load.failed', { timeout: 60000 }).catch(() => errors.push('offline: no failure message'));
  console.log('offline: after failing:', await legend(page));
  blocked = false;
  await page.click('.lg-load.failed .link-btn');
  const ok = await page.waitForFunction(() => (document.querySelector('.bd-canvas')?.placed || []).length > 0, null, { timeout: 60000 }).then(() => true, () => false);
  console.log('offline: after "Try again":', ok ? 'borders shown' : 'NOT shown', '|', await legend(page));
  if (!ok) errors.push('offline: Try again did not load borders');
  await ctx.close();
}
await browser.close();
console.log(errors.length ? 'ERRORS:\n  ' + errors.join('\n  ') : '\nNo errors.');
