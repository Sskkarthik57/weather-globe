// Language-model backends for the "Ask the globe" chat. Both speak the same small interface:
//   chat(messages, tools, {signal, onText}) -> {content, toolCalls: [{name, arguments}]}
// where messages use a neutral format: {role: 'system'|'user'|'assistant'|'tool', content, toolCalls?, name?}.
//
//  1. Ollama on the viewer's own computer (http://localhost:11434). Uses Ollama's native tool calling.
//     Browsers only allow this from origins Ollama trusts: localhost works out of the box; the published
//     site needs OLLAMA_ORIGINS set (see OLLAMA_HELP).
//  2. WebLLM: a small Qwen runs inside the browser on the graphics chip (WebGPU). Downloaded once
//     (about 1.1 GB) and cached by the browser. Tool calls use Qwen's own <tool_call> text format.
import { store } from './util.js';

const OLLAMA_URLS = ['http://localhost:11434', 'http://127.0.0.1:11434'];
// non-thinking "instruct" builds first: they answer 2-3x sooner on a CPU and call tools just as well
const OLLAMA_PREFERRED = [/^qwen3:4b-instruct/, /^qwen3:.*instruct/, /^qwen3:4b/, /^qwen3:/, /^qwen3/, /^qwen2\.5/, /^qwen/];
export const OLLAMA_SUGGESTED = 'qwen3:4b-instruct';

// in-browser models (WebLLM prebuilt list), smallest that handles tool use well; f32 variant for GPUs without f16
export const WEB_MODEL = { f16: 'Qwen3-1.7B-q4f16_1-MLC', f32: 'Qwen3-1.7B-q4f32_1-MLC', label: 'Qwen3 1.7B', sizeGB: 1.1 };

/** Pretty model label: "qwen3:4b" -> "Qwen3 4B". */
export function prettyModel(name) {
  const m = String(name).match(/^([a-z]+)([\d.]*)[:-]?([\d.]+[bm])?/i);
  if (!m) return name;
  const fam = m[1].charAt(0).toUpperCase() + m[1].slice(1) + (m[2] || '');
  return m[3] ? `${fam} ${m[3].toUpperCase()}` : fam;
}

// ------------------------------------------------------------------ shared text helpers
/** Remove Qwen "thinking" blocks (closed or still open at the end of a stream). */
export function stripThink(s) {
  let t = String(s || '');
  const end = t.lastIndexOf('</think>'); // "thinking-only" models may omit the opening tag
  if (end >= 0) t = t.slice(end + 8);
  return t.replace(/<think>[\s\S]*?<\/think>/g, '').replace(/<think>[\s\S]*$/, '').trim();
}
/** What the user should see while a reply streams: no thinking, no raw tool-call markup. */
export function visibleText(s) {
  return stripThink(s).replace(/<tool_call>[\s\S]*$/, '').trim();
}

/** Parse Qwen/Hermes-style tool calls written as text: <tool_call>{"name":..,"arguments":{..}}</tool_call>. */
export function parseToolCallText(s) {
  const calls = [];
  const text = String(s || '');
  const re = /<tool_call>\s*([\s\S]*?)\s*(?:<\/tool_call>|$)/g;
  let m;
  while ((m = re.exec(text))) {
    const c = parseCallJson(m[1]);
    if (c) calls.push(c);
    if (!m[0].length) break;
  }
  if (!calls.length) { // a bare JSON object as the whole reply
    const t = stripThink(text);
    if (/^\{[\s\S]*"name"[\s\S]*\}$/.test(t)) { const c = parseCallJson(t); if (c) calls.push(c); }
  }
  return { calls, text: calls.length ? stripThink(text.replace(/<tool_call>[\s\S]*?(<\/tool_call>|$)/g, '')) : stripThink(text) };
}
function parseCallJson(raw) {
  try {
    const j = JSON.parse(raw.trim().replace(/^```(?:json)?|```$/g, ''));
    let args = j.arguments ?? j.parameters ?? {};
    if (typeof args === 'string') { try { args = JSON.parse(args); } catch { args = {}; } }
    return j.name ? { name: j.name, arguments: args || {} } : null;
  } catch { return null; }
}

// ------------------------------------------------------------------ Ollama (local)
/**
 * Look for Ollama on this computer. Returns null (not reachable),
 * {base, models: [], model: null} (running, nothing installed), or {base, models, model}.
 */
// (when Ollama isn't running the request fails at once; when it is busy, e.g. downloading a model,
// listing models can take a few seconds, so the timeout is generous)
export async function detectOllama(timeout = 6000) {
  const custom = store.get('ollamaUrl', null);
  for (const base of custom ? [custom] : OLLAMA_URLS) {
    try {
      const r = await fetch(`${base}/api/tags`, { signal: AbortSignal.timeout(timeout) });
      if (!r.ok) continue;
      const names = ((await r.json()).models || []).map((m) => m.name).filter(Boolean);
      const want = store.get('ollamaModel', null);
      let model = names.includes(want) ? want : null;
      for (const re of OLLAMA_PREFERRED) { if (model) break; model = names.find((n) => re.test(n)) || null; }
      // embedding-only models can't chat
      model ||= names.find((n) => !/embed|bge|minilm/i.test(n)) || null;
      let thinking = false;
      if (model) {
        try {
          const s = await fetch(`${base}/api/show`, { method: 'POST', body: JSON.stringify({ model }), signal: AbortSignal.timeout(8000) });
          if (s.ok) thinking = ((await s.json()).capabilities || []).includes('thinking');
        } catch { /* older Ollama: treat as non-thinking */ }
      }
      return { base, models: names, model, thinking };
    } catch { /* not running, or this site isn't in OLLAMA_ORIGINS */ }
  }
  return null;
}

export class OllamaBackend {
  constructor({ base, model, thinking = false }) {
    this.kind = 'ollama';
    this.base = base;
    this.model = model;
    this.label = `${prettyModel(model)}${/instruct/i.test(model) ? ' Instruct' : ''} · Ollama on this computer`;
    this.ctxChars = 20000;  // history budget (num_ctx 8192 tokens, minus the tool list)
    // Thinking models (e.g. Qwen3 "Thinking-2507") reason before every reply and can't be switched off;
    // with think: true Ollama returns that reasoning separately, so it never mixes into the answer.
    // Other models get think: false (hybrid Qwen3 then answers directly) or nothing at all.
    this.think = thinking;
  }

  _messages(messages) {
    return messages.map((m) => {
      if (m.role === 'assistant' && m.toolCalls?.length) {
        return { role: 'assistant', content: m.content || '', tool_calls: m.toolCalls.map((c) => ({ function: { name: c.name, arguments: c.arguments } })) };
      }
      if (m.role === 'tool') return { role: 'tool', tool_name: m.name, content: m.content };
      return { role: m.role, content: m.content };
    });
  }

  /**
   * Warm-up: have Ollama load the model and read the system prompt + tool list now (about 1,400 tokens:
   * a minute or more on a laptop CPU). Ollama keeps that prefix cached, so the first real question
   * only pays for its own few words. Fire and forget.
   */
  warm(systemMessages, tools) {
    const body = {
      model: this.model, messages: this._messages([...systemMessages, { role: 'user', content: 'Hi' }]), tools, stream: false,
      keep_alive: '30m', options: { temperature: 0.3, num_ctx: 8192, num_predict: 1 },
    };
    if (this.think !== null) body.think = this.think;
    fetch(`${this.base}/api/chat`, { method: 'POST', body: JSON.stringify(body) }).catch(() => {});
  }

  async chat(messages, tools, { signal, onText } = {}) {
    const body = {
      model: this.model, messages: this._messages(messages), tools, stream: true, keep_alive: '30m',
      options: { temperature: 0.3, num_ctx: 8192 },
    };
    if (this.think !== null) body.think = this.think;
    // a plain-text body keeps this a "simple" CORS request (no preflight); Ollama reads it as JSON anyway
    let r = await fetch(`${this.base}/api/chat`, { method: 'POST', body: JSON.stringify(body), signal });
    if (r.status === 400) {
      const t = await r.text();
      if (/think/i.test(t) && body.think !== undefined) { // older Ollama / model without a thinking switch
        this.think = null; delete body.think;
        r = await fetch(`${this.base}/api/chat`, { method: 'POST', body: JSON.stringify(body), signal });
      } else throw new Error(ollamaError(t));
    }
    if (!r.ok) throw new Error(ollamaError(await r.text().catch(() => ''), r.status));
    const reader = r.body.pipeThrough(new TextDecoderStream()).getReader();
    let buf = '', content = '', toolCalls = [];
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += value;
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        let j;
        try { j = JSON.parse(line); } catch { continue; }
        if (j.error) throw new Error(ollamaError(j.error));
        const m = j.message || {};
        if (m.content) { content += m.content; onText?.(content); }
        if (m.tool_calls) {
          for (const tc of m.tool_calls) {
            let args = tc.function?.arguments ?? {};
            if (typeof args === 'string') { try { args = JSON.parse(args); } catch { args = {}; } }
            toolCalls.push({ name: tc.function?.name, arguments: args });
          }
        }
      }
    }
    if (!toolCalls.length) { // some model/template combinations write the call as text
      const p = parseToolCallText(content);
      if (p.calls.length) return { content: p.text, toolCalls: p.calls };
    }
    return { content: stripThink(content), toolCalls: toolCalls.filter((c) => c.name) };
  }
}

function ollamaError(t, status) {
  let msg = t;
  try { msg = JSON.parse(t).error || t; } catch { /* plain text */ }
  if (/not found/i.test(msg) && /model/i.test(msg)) return `${msg}. Install it with: ollama pull ${OLLAMA_SUGGESTED}`;
  if (/does not support tools/i.test(msg)) return `${msg}. Use a Qwen model (for example ${OLLAMA_SUGGESTED}).`;
  return `Ollama: ${msg || `HTTP ${status}`}`;
}

const isLocalPage = () => /^https?:\/\/(localhost|127\.0\.0\.1)(:|$)/.test(location.origin);

/**
 * Why Ollama can't be reached from this page (after detectOllama() found nothing):
 *   'browser' — the browser blocks this site from apps on this computer (Chrome's "Local network access"
 *               permission is set to Block),
 *   'ask'     — the browser is still waiting for the person to answer its permission prompt,
 *   'origin'  — Ollama is running but doesn't allow this site (OLLAMA_ORIGINS),
 *   'off'     — nothing answers: Ollama isn't installed or isn't running.
 */
export async function diagnoseOllama() {
  const local = isLocalPage();
  // 1) the browser's permission for a published site to reach this computer (Chrome 142+; the name changed
  //    over versions, and other browsers don't know it at all)
  let perm = null;
  if (!local && navigator.permissions?.query) {
    for (const name of ['loopback-network', 'local-network-access', 'local-network']) {
      try { perm = (await navigator.permissions.query({ name })).state; break; } catch { /* not a known name here */ }
    }
  }
  if (perm === 'denied') return 'browser';
  // 2) does anything answer on Ollama's port? A "no-cors" request gets an (unreadable) reply even when Ollama
  //    refuses this site, so a reply here means: running, but this site isn't allowed
  const custom = store.get('ollamaUrl', null);
  for (const base of custom ? [custom] : OLLAMA_URLS) {
    try {
      await fetch(`${base}/api/version`, { mode: 'no-cors', signal: AbortSignal.timeout(3000) });
      return 'origin';
    } catch { /* nothing there, or the browser stopped the request */ }
  }
  return perm === 'prompt' ? 'ask' : 'off';
}

/** What to show for each reason from diagnoseOllama(): a heading and numbered steps. */
export function ollamaHelp(reason = 'off') {
  const origin = location.origin;
  const local = isLocalPage();
  const allowSite = `Allow this site to use it. In PowerShell: setx OLLAMA_ORIGINS "${origin}" then quit Ollama from the tray (right-click its icon, Quit) and start it again from the Start menu.`;
  const help = {
    browser: {
      title: 'Your browser is blocking this site from Ollama',
      steps: [
        'Click the icon just left of the web address (a lock or sliders icon), then Site settings.',
        'Find “Local network access” (it may be called “Apps on device” or “Local network”) and set it to Allow.',
        'Come back to this tab and click "Try again".',
      ],
    },
    ask: {
      title: 'Your browser is asking for permission',
      steps: [
        'Look for a box under the address bar asking to let this site access apps or devices on your computer or local network.',
        'Choose Allow, then click "Try again".',
      ],
    },
    origin: {
      title: 'Ollama is running, but doesn’t allow this site yet',
      steps: [allowSite, 'Click "Try again".'],
    },
    off: {
      title: 'Ollama isn’t running on this computer',
      steps: [
        'Install Ollama from ollama.com, or start it from the Start menu if it’s installed (its icon appears in the tray).',
        `If you haven’t yet, in a terminal run: ollama pull ${OLLAMA_SUGGESTED}`,
        ...(local ? [] : [allowSite]),
        `Click "Try again".${local ? '' : ' If the browser asks to let this site access apps or devices on your computer, choose Allow.'}`,
      ],
    },
  }[reason] || null;
  return { local, origin, reason, ...help };
}

// ------------------------------------------------------------------ WebLLM (in the browser)
/** WebGPU support: null (none) or {f16: boolean}. */
/** Resolve to `fallback` if p takes longer than ms (some browsers never answer GPU queries). */
const within = (p, ms, fallback) => Promise.race([p, new Promise((res) => setTimeout(() => res(fallback), ms))]);

export async function webgpuInfo() {
  if (!navigator.gpu) return null;
  try {
    const a = await within(navigator.gpu.requestAdapter(), 5000, null);
    return a ? { f16: a.features.has('shader-f16') } : null;
  } catch { return null; }
}

export async function webModelCached(f16) {
  try {
    return await within(import('@mlc-ai/web-llm').then((webllm) => webllm.hasModelInCache(f16 ? WEB_MODEL.f16 : WEB_MODEL.f32)), 10000, false);
  } catch { return false; }
}

export class WebLLMBackend {
  /** Download (first time) and start the in-browser model. onProgress({progress: 0..1, text}). */
  static async create(f16, onProgress) {
    const webllm = await import('@mlc-ai/web-llm');
    const model = f16 ? WEB_MODEL.f16 : WEB_MODEL.f32;
    const worker = new Worker(new URL('./llm.worker.js', import.meta.url), { type: 'module' });
    try {
      const engine = await webllm.CreateWebWorkerMLCEngine(worker, model, { initProgressCallback: onProgress });
      return new WebLLMBackend(engine, model);
    } catch (e) {
      worker.terminate();
      throw e;
    }
  }

  constructor(engine, model) {
    this.kind = 'webllm';
    this.engine = engine;
    this.model = model;
    this.label = `${WEB_MODEL.label} · running in this browser`;
    this.ctxChars = 5000; // 4096-token window; the tool list takes a big share
  }

  /** Neutral messages -> Qwen chat with the tools described in the system prompt, results as <tool_response>. */
  _messages(messages, tools) {
    const out = [];
    for (const m of messages) {
      if (m.role === 'system') {
        out.push({ role: 'system', content: `${m.content}\n\n${qwenToolBlock(tools)}` });
      } else if (m.role === 'assistant') {
        const calls = (m.toolCalls || []).map((c) => `<tool_call>\n${JSON.stringify({ name: c.name, arguments: c.arguments })}\n</tool_call>`);
        out.push({ role: 'assistant', content: [m.content, ...calls].filter(Boolean).join('\n') || '…' });
      } else if (m.role === 'tool') {
        const block = `<tool_response>\n${m.content}\n</tool_response>`;
        const last = out[out.length - 1];
        if (last?.role === 'user' && last.toolResponse) last.content += `\n${block}`;
        else out.push({ role: 'user', content: block, toolResponse: true });
      } else {
        out.push({ role: 'user', content: m.content });
      }
    }
    return out.map(({ role, content }) => ({ role, content }));
  }

  async chat(messages, tools, { signal, onText } = {}) {
    const stream = await this.engine.chat.completions.create({
      messages: this._messages(messages, tools), stream: true, temperature: 0.3, max_tokens: 700,
      extra_body: { enable_thinking: false },
    });
    let content = '';
    const stop = () => { try { this.engine.interruptGenerate(); } catch { /* finished */ } };
    signal?.addEventListener('abort', stop, { once: true });
    try {
      for await (const ch of stream) {
        const d = ch.choices?.[0]?.delta?.content;
        if (d) { content += d; onText?.(content); }
      }
    } finally { signal?.removeEventListener('abort', stop); }
    if (signal?.aborted) throw new DOMException('stopped', 'AbortError');
    const p = parseToolCallText(content);
    return { content: p.text, toolCalls: p.calls };
  }
}

/** Qwen's own tool-use instructions (same wording as its chat template, so small models follow it). */
function qwenToolBlock(tools) {
  return '# Tools\n\nYou may call one or more functions to assist with the user query.\n\n' +
    'You are provided with function signatures within <tools></tools> XML tags:\n<tools>\n' +
    tools.map((t) => JSON.stringify(t)).join('\n') +
    '\n</tools>\n\nFor each function call, return a json object with function name and arguments within <tool_call></tool_call> XML tags:\n' +
    '<tool_call>\n{"name": <function-name>, "arguments": <args-json-object>}\n</tool_call>';
}
