// "Ask the globe": a floating chat panel. A Qwen model (Ollama on this computer, or WebLLM in the browser)
// reads the question, calls the globe's tools (chattools.js) to find places, fetch forecasts, scan the map
// and move the camera, then answers from the tool results.
import './chat.css';
import { el, store, units } from './util.js';
import {
  detectOllama, diagnoseOllama, OllamaBackend, webgpuInfo, webModelCached, WebLLMBackend, WEB_MODEL, ollamaHelp, visibleText, OLLAMA_SUGGESTED,
} from './llm.js';
import { TOOL_DEFS, describeCall, makeTools, ChatMarkers } from './chattools.js';

const SYSTEM = `You are Atmos, the assistant inside an interactive 3D weather globe. You answer by calling tools that read live data and move the globe.
Rules:
- Weather, temperature, rain, wind or air quality at named places: call show_weather (put all places in one call to compare them).
- "Where is it hottest / coldest / windiest / most polluted / cleanest": call find_extreme.
- To show a place, country or state: fly_to. Facts about a river: river_info. Facts about a country or state: country_info. Cyclones, hurricanes, typhoons: storms.
- To switch map layers: set_layers. To move the map's forecast time: set_time.
- Days are "today", "tomorrow", "day after tomorrow" or a weekday; hours are local 0-23 (morning 9, afternoon 15, evening 19, night 22).
- Never invent numbers. Use only values from tool results, with their units. The forecast covers about 3 days.
- After the tools return, reply in 1-4 short sentences (or a short list for several places). When comparing, say which is hotter / rainier / cleaner and by how much.
- If a tool returns an error, explain it briefly and suggest what the user can try.
- You can chat briefly about other topics, but you are mainly a weather and geography guide.`;

const SUGGESTIONS = [
  'Compare Delhi, Mumbai and Chennai tomorrow afternoon',
  'Where is the air worst in India right now?',
  'Hottest places on Earth right now',
  'Tell me about the Ganga river',
  'Show wind over Europe tomorrow night',
  'Will it rain in Bengaluru this weekend?',
];

const ICONS = {
  chat: '<path d="M4.5 6.5A2.5 2.5 0 0 1 7 4h10a2.5 2.5 0 0 1 2.5 2.5v7A2.5 2.5 0 0 1 17 16h-6l-4.5 3.5V16H7a2.5 2.5 0 0 1-2.5-2.5z"/><path d="M8.5 9h7M8.5 12h4.5"/>',
  close: '<path d="M6 6l12 12M18 6L6 18"/>',
  reset: '<path d="M4.5 12a7.5 7.5 0 1 0 2.2-5.3"/><path d="M4.5 4.5v3.2h3.2"/>',
  send: '<path d="M5 12h13M13 6.5l5.5 5.5-5.5 5.5"/>',
  stop: '<rect x="7" y="7" width="10" height="10" rx="2"/>',
};
const icon = (name, cls = '') => {
  const s = el('span', { class: `ic ${cls}`, 'aria-hidden': 'true' });
  s.innerHTML = `<svg viewBox="0 0 24 24">${ICONS[name]}</svg>`;
  return s;
};

// ------------------------------------------------------------------ tiny, safe markdown (bold, code, lists)
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
function md(text) {
  const inline = (s) => esc(s).replace(/\*\*(.+?)\*\*/g, '<b>$1</b>').replace(/`([^`]+)`/g, '<code>$1</code>').replace(/(^|\W)\*([^*\n]+)\*(?=\W|$)/g, '$1<i>$2</i>');
  const out = [];
  let list = null;
  for (const raw of String(text).split('\n')) {
    const line = raw.trim();
    const m = line.match(/^(?:[-*•]|(\d+)[.)])\s+(.*)$/);
    if (m) {
      const tag = m[1] ? 'ol' : 'ul';
      if (!list || list.tag !== tag) { if (list) out.push(`</${list.tag}>`); list = { tag }; out.push(`<${tag}>`); }
      out.push(`<li>${inline(m[2])}</li>`);
      continue;
    }
    if (list) { out.push(`</${list.tag}>`); list = null; }
    if (line) out.push(`<p>${inline(line.replace(/^#{1,4}\s+/, ''))}</p>`);
  }
  if (list) out.push(`</${list.tag}>`);
  return out.join('');
}

// ------------------------------------------------------------------ chat panel
export function initChat(api) {
  const fab = el('button', { class: 'chat-fab', id: 'chat-fab', 'aria-label': 'Ask the globe (AI chat)', title: 'Ask the globe', 'aria-expanded': 'false', 'aria-controls': 'chat' },
    icon('chat'), el('span', { class: 'chat-fab-text', text: 'Ask' }));
  const log = el('div', { class: 'chat-log', role: 'log', 'aria-live': 'polite', 'aria-relevant': 'additions' });
  const input = el('textarea', { rows: '1', placeholder: 'Ask about weather, places, rivers…', 'aria-label': 'Your question', maxlength: '600', disabled: true });
  const sendBtn = el('button', { class: 'chat-send', type: 'submit', 'aria-label': 'Send', disabled: true }, icon('send', 'i-send'), icon('stop', 'i-stop'));
  const form = el('form', { class: 'chat-form' }, input, sendBtn);
  const modelLine = el('div', { class: 'chat-model', text: 'not connected' });
  const panel = el('section', { class: 'chat', id: 'chat', hidden: true, role: 'dialog', 'aria-label': 'Ask the globe' },
    el('header', { class: 'chat-head' },
      el('div', { class: 'chat-head-text' }, el('div', { class: 'chat-title' }, el('span', { class: 'chat-dot' }), 'Ask the globe'), modelLine),
      el('button', { class: 'icon-btn small', 'aria-label': 'New chat', title: 'New chat', onclick: () => reset() }, icon('reset')),
      el('button', { class: 'icon-btn small', 'aria-label': 'Close chat', title: 'Close', onclick: () => setOpen(false) }, icon('close'))),
    log, form);
  document.body.append(fab, panel);

  const markers = new ChatMarkers(api.markersRoot, api.camera, (p) => api.openPlace({ lat: p.lat, lon: p.lon, name: p.name, sub: p.sub }, 1.8),
    () => api.holdSpin?.()); // pins on the globe: stop the idle spin so they stay in view
  api.onCamera(() => markers.update());
  addEventListener('resize', () => markers.update()); // after main.js has updated the camera's aspect
  const run = makeTools(api, markers);
  if (location.hash === '#chatdebug') window.__chat = { run, markers, api }; // for scripts/check-chat.mjs tool tests

  let backend = null, connecting = false, history = [], busy = null;

  // ---- placement: keep the button and panel clear of the time bar
  const bottomEl = document.querySelector('.bottom');
  function place() {
    const r = bottomEl?.getBoundingClientRect();
    const root = document.documentElement.style;
    const W = innerWidth;
    const above = r ? `${Math.round(innerHeight - r.top + 10)}px` : '';
    root.setProperty('--chat-lift', r && r.right > W - 84 ? above : '');
    root.setProperty('--chat-panel-lift', r && W > 720 && r.right > W - 412 ? above : '');
  }
  if (bottomEl) new ResizeObserver(place).observe(bottomEl);
  addEventListener('resize', place);
  place();

  // ---- open / close
  function setOpen(open) {
    panel.hidden = !open;
    fab.hidden = open;
    fab.setAttribute('aria-expanded', String(open));
    api.setChatOpen(open);
    if (open) {
      if (!backend && !connecting) connect();
      if (!input.disabled) input.focus();
    } else fab.focus({ preventScroll: true });
  }
  fab.addEventListener('click', () => setOpen(true));
  panel.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { e.stopPropagation(); if (busy) busy.abort(); else setOpen(false); }
  });

  // ---- log helpers
  // follow new content unless the reader has scrolled up (decided by their scrolling, not by how much was added)
  let stick = true;
  log.addEventListener('scroll', () => { stick = log.scrollHeight - log.scrollTop - log.clientHeight < 40; });
  const scroll = (force) => {
    if (force) stick = true;
    if (stick) requestAnimationFrame(() => { log.scrollTop = log.scrollHeight; });
  };
  const say = (node) => { log.append(node); scroll(true); return node; };

  function addUser(text) { say(el('div', { class: 'cm cm-user' }, el('p', { text }))); }

  function addBot() {
    const steps = el('div', { class: 'cm-steps' });
    const body = el('div', { class: 'cm-text' });
    const cards = el('div', { class: 'cm-cards' });
    const typingLabel = el('span', { text: 'Thinking…' });
    const typing = el('div', { class: 'cm-typing' }, el('i'), el('i'), el('i'), typingLabel);
    say(el('div', { class: 'cm cm-bot' }, steps, body, cards, typing));
    let timer = 0;
    const hideTyping = () => { typing.hidden = true; clearInterval(timer); timer = 0; };
    const t = {
      text: '',
      thinking(label) { // live seconds counter: a CPU model can take a while, this shows it's working
        clearInterval(timer);
        const t0 = Date.now();
        const tickLabel = () => { const s = Math.round((Date.now() - t0) / 1000); typingLabel.textContent = s >= 3 ? `${label} ${s} s` : label; };
        tickLabel();
        timer = setInterval(tickLabel, 1000);
        typing.hidden = false;
        scroll();
      },
      stream(s) { t.text = s; body.innerHTML = md(s); if (s) hideTyping(); scroll(); },
      step(label) {
        const row = el('div', { class: 'cm-step run' }, el('i'), el('span', { text: label }));
        steps.append(row);
        hideTyping();
        scroll();
        return { ok: () => { row.className = 'cm-step ok'; }, fail: (m) => { row.className = 'cm-step fail'; row.append(el('small', { text: m })); } };
      },
      card(c) { cards.append(c); scroll(); },
      done(s) { hideTyping(); if (s != null) t.stream(s); },
      error(m, retry) {
        hideTyping();
        body.append(el('p', { class: 'cm-err', text: m }), retry ? el('button', { class: 'chip-btn', text: 'Try again', onclick: retry }) : null);
        scroll();
      },
    };
    return t;
  }

  function suggestions() {
    return el('div', { class: 'chat-sugg' }, ...SUGGESTIONS.map((q) => el('button', { class: 'chip-btn', type: 'button', text: q, onclick: () => ask(q) })));
  }

  function welcome() {
    say(el('div', { class: 'cm cm-bot cm-welcome' },
      el('p', { text: 'Hi! Ask me about the weather anywhere. I can compare places, find the hottest or most polluted spots, explain rivers and countries, switch map layers and move through the 3-day forecast, and the globe follows along.' }),
      suggestions()));
  }

  // ---- connecting to a model
  async function connect() {
    connecting = true;
    log.replaceChildren();
    modelLine.textContent = 'connecting…';
    const status = say(el('div', { class: 'cm cm-sys' }, el('div', { class: 'cm-typing' }, el('i'), el('i'), el('i'), el('span', { text: 'Looking for an AI model on this computer…' }))));
    try {
      const o = await detectOllama();
      if (o?.model) { status.remove(); useBackend(new OllamaBackend(o)); return; }
      const gpu = await webgpuInfo();
      const cached = gpu ? await webModelCached(gpu.f16) : false;
      if (gpu && cached && store.get('chatBackend', null) === 'webllm') { status.remove(); startWeb(gpu); return; } // chosen before and already downloaded
      const reason = o ? null : await diagnoseOllama(); // which of the usual blockers it is
      status.remove();
      setup(o, gpu, cached, reason);
    } finally { connecting = false; }
  }

  function useBackend(b) {
    backend = b;
    b.warm?.([{ role: 'system', content: SYSTEM }], TOOL_DEFS); // read the instructions + tool list while the user types
    modelLine.textContent = b.label;
    input.disabled = false;
    sendBtn.disabled = false;
    if (!log.querySelector('.cm-user')) { log.replaceChildren(); welcome(); }
    if (!panel.hidden) input.focus();
  }

  function setup(ollama, gpu, cached, reason) {
    modelLine.textContent = 'not connected';
    const help = ollamaHelp(reason || 'off');
    const retry = el('button', { class: 'chip-btn accent', type: 'button', text: 'Try again', onclick: () => connect() });
    const ollamaBox = el('div', { class: 'cs-opt', 'data-reason': ollama ? 'no-model' : help.reason },
      el('div', { class: 'cs-head' }, el('b', { text: ollama ? 'Ollama is running, but no models are installed' : help.title }),
        el('span', { class: 'cs-tag', text: 'faster · smarter' })),
      ollama
        ? el('p', {}, 'In a terminal run ', el('code', { text: `ollama pull ${OLLAMA_SUGGESTED}` }), ', then try again.')
        : el('ol', { class: 'cs-steps' }, ...help.steps.map((s) => el('li', {}, ...codeify(s)))),
      retry);
    const parts = [el('p', { class: 'cs-intro', text: 'The assistant needs a Qwen language model. It runs on your own device: free, and your questions stay private.' })];
    if (gpu) {
      parts.push(el('div', { class: 'cs-opt' },
        el('div', { class: 'cs-head' }, el('b', { text: 'Run it in this browser' }), el('span', { class: 'cs-tag', text: cached ? 'downloaded' : `≈${WEB_MODEL.sizeGB} GB once` })),
        el('p', { text: `${WEB_MODEL.label} runs on your graphics chip. ${cached ? 'It is already saved in this browser.' : 'It downloads once and your browser keeps it for next time. Best on Wi-Fi.'}` }),
        el('button', { class: 'chip-btn accent', type: 'button', text: cached ? 'Start' : 'Download and start', onclick: () => startWeb(gpu) })));
    } else if (!ollama) {
      parts.push(el('p', { class: 'note', text: 'This browser can’t run AI models by itself (no WebGPU). Recent Chrome or Edge on a computer can.' }));
    }
    parts.push(ollamaBox);
    say(el('div', { class: 'cm cm-sys chat-setup' }, ...parts));
  }

  /** Put `commands` in code style: anything after "run: " or "PowerShell: ". */
  function codeify(s) {
    const m = s.match(/^(.*?(?:run|PowerShell):\s)(.+?)(\sthen .*)?$/);
    return m ? [m[1], el('code', { text: m[2] }), m[3] || ''] : [s];
  }

  async function startWeb(gpu) {
    log.replaceChildren();
    modelLine.textContent = 'loading…';
    const bar = el('span');
    const txt = el('div', { class: 'note', text: 'Preparing…' });
    say(el('div', { class: 'cm cm-sys' }, el('b', { text: `Starting ${WEB_MODEL.label} in your browser` }), el('div', { class: 'cs-bar' }, bar), txt));
    try {
      const b = await WebLLMBackend.create(gpu.f16, (p) => {
        bar.style.width = `${Math.round((p.progress || 0) * 100)}%`;
        txt.textContent = String(p.text || '').replace(/\[.*?\]\s*/, '').slice(0, 140);
      });
      store.set('chatBackend', 'webllm');
      log.replaceChildren();
      useBackend(b);
    } catch (e) {
      modelLine.textContent = 'not connected';
      say(el('div', { class: 'cm cm-sys' }, el('p', { class: 'cm-err', text: `The in-browser model couldn’t start: ${e.message || e}` }),
        el('p', { class: 'note', text: 'This usually means the graphics chip doesn’t have enough memory. Ollama on this computer is the alternative.' }),
        el('button', { class: 'chip-btn', type: 'button', text: 'Back', onclick: () => connect() })));
    }
  }

  // ---- the conversation
  function context() {
    const now = new Date();
    const off = -now.getTimezoneOffset();
    const tz = `UTC${off >= 0 ? '+' : '-'}${String(Math.floor(Math.abs(off) / 60)).padStart(2, '0')}:${String(Math.abs(off) % 60).padStart(2, '0')}`;
    const on = Object.entries({ temperature: 'temp', air_quality: 'aq', wind: 'wind', cyclones: 'cyclones', rivers: 'rivers', borders: 'borders' })
      .filter(([, n]) => api.layers[n]).map(([k]) => k).join(', ') || 'none';
    const fmt = (d) => d.toLocaleString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
    return `[context: now ${fmt(now)} ${tz} · globe map time ${api.timeLabel()} · map layers on: ${on} · units ${units.system === 'imperial' ? '°F, mph' : '°C, km/h'}]`;
  }

  /** System prompt + as much recent history as fits the model's window, never starting mid-turn. */
  function messagesFor() {
    let lastUser = history.length - 1;
    while (lastUser > 0 && history[lastUser].role !== 'user') lastUser--;
    let total = 0, start = history.length;
    for (let i = history.length - 1; i >= 0; i--) {
      total += (history[i].content?.length || 0) + JSON.stringify(history[i].toolCalls || '').length + 40;
      if (total > backend.ctxChars && i < lastUser) break;
      start = i;
    }
    start = Math.min(start, lastUser);
    while (start < lastUser && history[start].role !== 'user') start++;
    return [{ role: 'system', content: SYSTEM }, ...history.slice(start)];
  }

  async function ask(text) {
    text = String(text || '').trim();
    if (!text || !backend || busy) return;
    log.querySelector('.cm-welcome .chat-sugg')?.remove();
    addUser(text);
    const mark = history.length;
    history.push({ role: 'user', content: `${context()}\n${text}` });
    const turn = addBot();
    busy = new AbortController();
    const { signal } = busy;
    setBusy(true);
    try {
      for (let round = 0; ; round++) {
        turn.thinking(round ? 'Reading the results…' : 'Thinking…');
        const res = await backend.chat(messagesFor(), TOOL_DEFS, { signal, onText: (s) => turn.stream(visibleText(s)) });
        if (!res.toolCalls.length || round >= 4) {
          const answer = res.content || (round ? 'Done. The globe shows the results.' : 'Sorry, I couldn’t work that out. Try rephrasing?');
          history.push({ role: 'assistant', content: answer });
          turn.done(answer);
          break;
        }
        history.push({ role: 'assistant', content: res.content || '', toolCalls: res.toolCalls });
        turn.stream('');
        for (const call of res.toolCalls.slice(0, 4)) {
          const step = turn.step(describeCall(call));
          try {
            const out = await run(call, signal);
            step.ok();
            if (out.card) turn.card(out.card);
            history.push({ role: 'tool', name: call.name, content: JSON.stringify(out.data) });
          } catch (e) {
            if (e.name === 'AbortError') throw e;
            step.fail(e.message);
            history.push({ role: 'tool', name: call.name, content: JSON.stringify({ error: e.message }) });
          }
        }
      }
    } catch (e) {
      if (e.name === 'AbortError') {
        turn.done(turn.text ? null : '(stopped)');
        history.length = mark; // forget the unfinished turn
      } else {
        history.length = mark;
        const lost = e instanceof TypeError && backend.kind === 'ollama';
        turn.error(lost ? 'Lost the connection to Ollama. Is it still running?' : String(e.message || e),
          () => { if (lost) { backend = null; connect(); } else ask(text); });
      }
    } finally {
      busy = null;
      setBusy(false);
    }
  }

  function setBusy(b) {
    form.classList.toggle('busy', b);
    sendBtn.setAttribute('aria-label', b ? 'Stop' : 'Send');
    input.placeholder = b ? 'Working… (Esc to stop)' : 'Ask about weather, places, rivers…';
    if (!b && !panel.hidden) input.focus();
  }

  function reset() {
    busy?.abort();
    history = [];
    markers.clear();
    log.replaceChildren();
    if (backend) welcome(); else if (!connecting) connect();
  }

  // ---- input
  const autosize = () => { input.style.height = 'auto'; input.style.height = `${Math.min(120, input.scrollHeight)}px`; };
  input.addEventListener('input', autosize);
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); form.requestSubmit(); }
  });
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    if (busy) { busy.abort(); return; }
    const q = input.value;
    input.value = '';
    autosize();
    ask(q);
  });

  return { open: () => setOpen(true) };
}
