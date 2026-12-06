// Browser test for the chat's setup screen: does it name the right problem when it can't reach Ollama?
// Run while `npm.cmd run preview` is running and Ollama is running (with its default settings or with
// OLLAMA_ORIGINS set to other sites). The site is served under a made-up public address (https://atmos.test),
// so the browser applies its rules for published sites reaching apps on this computer.
//   node scripts/check-chat-setup.mjs [preview url]
import { chromium } from 'playwright-core';
import { existsSync, mkdirSync } from 'node:fs';

const local = (process.argv[2] || 'http://localhost:4173/').replace(/\/$/, '');
const PUBLIC = 'https://atmos.test';
mkdirSync('screenshots', { recursive: true });
const exe = ['C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'].find(existsSync);
const browser = await chromium.launch({ executablePath: exe, headless: true, args: ['--enable-gpu', '--ignore-gpu-blocklist', '--use-angle=d3d11'] });
const errors = [];

async function scenario(name, { grant = false, publicSite = true, deadPort = false, expect }) {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  if (grant) await ctx.grantPermissions(['local-network-access'], { origin: PUBLIC }).catch(() => ctx.grantPermissions(['local-network-access']));
  if (publicSite) {
    await ctx.route(`${PUBLIC}/**`, async (route) => {
      const resp = await route.fetch({ url: route.request().url().replace(PUBLIC, local) });
      await route.fulfill({ response: resp });
    });
  }
  if (deadPort) await ctx.addInitScript(() => localStorage.setItem('atmos.ollamaUrl', '"http://localhost:11999"'));
  const page = await ctx.newPage();
  page.on('pageerror', (e) => errors.push(`${name}: ${e.message}`));
  await page.goto((publicSite ? PUBLIC : local) + '/', { waitUntil: 'load' });
  await page.waitForSelector('#loader', { state: 'detached', timeout: 90000 });
  await page.waitForSelector('#chat-fab', { timeout: 30000 });
  await page.click('#chat-fab');
  await page.waitForSelector('.cm-welcome, .chat-setup', { timeout: 90000 });
  const got = await page.evaluate(() => document.querySelector('.chat-setup [data-reason]')?.dataset.reason || (document.querySelector('.cm-welcome') ? 'connected' : 'unknown'));
  const title = await page.evaluate(() => document.querySelector('.chat-setup .cs-opt[data-reason] .cs-head b')?.textContent || document.querySelector('.chat-model')?.textContent || '');
  const steps = await page.evaluate(() => [...document.querySelectorAll('.chat-setup .cs-opt[data-reason] li')].map((li) => li.textContent).join(' / '));
  console.log(`${name.padEnd(34)} -> ${got.padEnd(9)} ${title}${steps ? `\n${' '.repeat(38)}${steps.slice(0, 260)}` : ''}`);
  if (got !== expect) errors.push(`${name}: expected "${expect}", got "${got}"`);
  await page.screenshot({ path: `screenshots/chat-setup-${expect}.png` });
  await ctx.close();
}

await scenario('published site, browser blocks', { grant: false, expect: 'browser' });
await scenario('published site, Ollama refuses it', { grant: true, expect: 'origin' });
await scenario('published site, Ollama not running', { grant: true, deadPort: true, expect: 'off' });
await scenario('local site, Ollama running', { publicSite: false, expect: 'connected' });
await browser.close();
console.log(errors.length ? 'ERRORS:\n  ' + errors.join('\n  ') : '\nNo errors.');
