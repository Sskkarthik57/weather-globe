// Browser test for the "Ask the globe" chat. Run while `npm.cmd run preview` is running (and Ollama, for real answers):
//   node scripts/check-chat.mjs [url] ["question 1" "question 2" ...]
// Screenshots go to /screenshots (chat-*.png). A local model on a CPU can take a few minutes per answer.
import { chromium } from 'playwright-core';
import { mkdirSync, existsSync } from 'node:fs';

const url = process.argv[2] || 'http://localhost:4173/';
const questions = process.argv.slice(3).length ? process.argv.slice(3)
  : ['Compare Delhi and Mumbai tomorrow afternoon', 'Where is the air worst in India right now?'];
mkdirSync('screenshots', { recursive: true });
const exe = ['C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'].find(existsSync);
const browser = await chromium.launch({ executablePath: exe, headless: true, args: ['--enable-gpu', '--ignore-gpu-blocklist', '--use-angle=d3d11', '--enable-unsafe-swiftshader'] });
const errors = [];
const shot = (page, name) => page.screenshot({ path: `screenshots/chat-${name}.png` });
const text = (page, sel) => page.evaluate((s) => [...document.querySelectorAll(s)].map((e) => e.innerText.replace(/\s+/g, ' ').trim()).join(' | '), sel);

async function open(viewport, name) {
  const ctx = await browser.newContext({ viewport });
  // a published site may reach Ollama on this computer only with Chrome's "local network access" permission
  // (a person answers Chrome's prompt; the test grants it)
  await ctx.grantPermissions(['local-network-access']).catch((e) => console.log('(could not grant local network access:', e.message.split('\n')[0], ')'));
  const page = await ctx.newPage();
  page.on('console', (m) => { if (m.type() === 'error') errors.push(`${name} console: ${m.text()}`); });
  page.on('pageerror', (e) => errors.push(`${name} pageerror: ${e.message}`));
  await page.goto(url + '#chatdebug', { waitUntil: 'load' });
  await page.waitForSelector('#loader', { state: 'detached', timeout: 60000 });
  await page.waitForSelector('#chat-fab', { timeout: 20000 });
  await page.waitForTimeout(1200);
  return page;
}

// ---------------------------------------------------------------- desktop
{
  const page = await open({ width: 1440, height: 900 }, 'desktop');
  await shot(page, '1-fab');
  await page.click('#chat-fab');
  await page.waitForSelector('.cm-welcome, .chat-setup', { timeout: 60000 });
  console.log('model line:', await text(page, '.chat-model'));
  await shot(page, '2-open');
  if (await page.$('.chat-setup')) {
    console.log('setup shown (no model reachable):', (await text(page, '.chat-setup')).slice(0, 300));
  } else {
    const wait = Number(process.env.CHAT_WAIT || 0); // seconds "reading and typing" before the first question (warm-up time)
    if (wait) { console.log(`waiting ${wait} s before asking…`); await page.waitForTimeout(wait * 1000); }
    let n = 3;
    for (const q of questions) {
      const t0 = Date.now();
      await page.fill('.chat-form textarea', q);
      await page.keyboard.press('Enter');
      await page.waitForSelector('.chat-form.busy', { timeout: 5000 });
      await page.waitForSelector('.chat-form:not(.busy)', { timeout: 15 * 60e3 });
      await page.waitForTimeout(2500); // camera flight
      const last = '.cm-bot:last-child';
      console.log(`\nQ: ${q}  (${((Date.now() - t0) / 1000).toFixed(0)} s)`);
      console.log('  steps :', await text(page, `${last} .cm-step`));
      console.log('  answer:', await text(page, `${last} .cm-text`));
      console.log('  card  :', (await text(page, `${last} .chat-card`)).slice(0, 400));
      console.log('  error :', await text(page, `${last} .cm-err`));
      console.log('  markers on globe:', await page.evaluate(() => {
        const all = document.querySelectorAll('.chat-marker').length, vis = document.querySelectorAll('.chat-marker:not([hidden])').length;
        const c = window.__chat?.api.camera.position;
        return `${vis} visible of ${all}${c ? ` · camera distance ${Math.hypot(c.x, c.y, c.z).toFixed(2)}` : ''}`;
      }));
      await shot(page, `${n++}-answer`);
    }
  }
}

// ---------------------------------------------------------------- phone
{
  const page = await open({ width: 390, height: 844 }, 'phone');
  await shot(page, 'phone-1-fab');
  await page.click('#chat-fab');
  await page.waitForSelector('.cm-welcome, .chat-setup', { timeout: 60000 });
  await shot(page, 'phone-2-open');
}

console.log('\nerrors:', errors.length ? errors : 'none');
await browser.close();
