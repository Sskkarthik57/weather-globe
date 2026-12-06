// Atmos Globe air-traffic relay (Cloudflare Worker, free plan).
//
// Why it exists: the free flight feeds (OpenSky Network, adsb.lol, ...) don't let web pages on other sites
// read their data directly (no CORS), so the globe reads it from this relay instead.
//
// Where the data comes from: OpenSky refuses requests from Cloudflare's servers, so a GitHub Actions job
// (.github/workflows/flights.yml running relay/snapshot.mjs) downloads every airborne aircraft from OpenSky
// and uploads it here. This worker's 5-minute timer starts that job (GitHub's own timer is unreliable);
// otherwise the worker only stores and serves the data:
//  - POST /upload?key=snapshot|trails   (from the GitHub job; needs the UPLOAD_SECRET password)
//  - GET  /flights   -> the latest world snapshot (one shared copy for every visitor)
//  - GET  /trails    -> each plane's last ~10 positions (downloaded when someone clicks a plane)
//  - GET  /status    -> how old the snapshot is, how many planes, last problem
//
// Free-plan limits this stays inside: 100,000 requests/day, KV 1,000 writes/day (2 per upload, at most
// ~576/day), 100,000 KV reads/day (reads are cached at the edge for 30 s). Nothing here parses the big
// files, so each request stays well under the free plan's 10 ms of CPU.

// The compact formats below are shared with relay/snapshot.mjs and the `npm run dev` stand-in (vite.config.js).
const MAX_POS_AGE = 300;       // drop aircraft whose last position is older than this (s)
export const TRAIL_LEN = 10;   // positions kept per plane (one per snapshot)
const TRAIL_RESET = 2 * 3600;  // forget trails after a gap this long (s)

const round = (v, k) => (v == null ? null : Math.round(v * k) / k);

/** OpenSky /states/all -> compact snapshot (airborne aircraft with a recent position only). */
export function compact(j) {
  const t = j.time;
  const countries = [], cidx = new Map();
  const ac = [];
  for (const s of j.states || []) {
    // [0 icao24, 1 callsign, 2 country, 3 time_position, 4 last_contact, 5 lon, 6 lat, 7 baro_alt, 8 on_ground,
    //  9 velocity, 10 true_track, 11 vertical_rate, 12 sensors, 13 geo_alt, 14 squawk, 15 spi, 16 source]
    if (s[8] || s[5] == null || s[6] == null || s[3] == null) continue;
    const age = t - s[3];
    if (age > MAX_POS_AGE) continue;
    let ci = cidx.get(s[2]);
    if (ci == null) { ci = countries.length; countries.push(s[2]); cidx.set(s[2], ci); }
    ac.push([
      s[0], (s[1] || '').trim(), ci, Math.max(0, age),
      round(s[5], 1e3), round(s[6], 1e3),
      s[7] != null ? Math.round(s[7]) : s[13] != null ? Math.round(s[13]) : null,
      round(s[9], 10), s[10] != null ? Math.round(s[10]) : null, round(s[11], 10), s[14] || null,
    ]);
  }
  return { time: t, fields: ['icao24', 'callsign', 'country', 'posAge', 'lon', 'lat', 'altM', 'speedMs', 'trackDeg', 'vrateMs', 'squawk'], countries, ac };
}

/**
 * Trails: { times: [t...], tr: { icao24: [lat, lon, alt, dlat, dlon, dalt, ...] } }
 * One point per snapshot for the last times.length snapshots (a plane's list covers the most recent ones);
 * lat / lon in 1/100 degree and altitude in 100 m, each point stored as the change from the previous one.
 */
export function decodeTrail(times, flat) {
  if (!flat) return [];
  const n = flat.length / 3, t0 = times.length - n, out = [];
  let la = 0, lo = 0, al = 0;
  for (let k = 0; k < n; k++) {
    la += flat[k * 3]; lo += flat[k * 3 + 1]; al += flat[k * 3 + 2];
    out.push([times[t0 + k], la / 100, lo / 100, al * 100]);
  }
  return out;
}
function encodeTrail(pts) {
  const flat = [];
  let pa = 0, po = 0, pl = 0;
  for (const [, lat, lon, alt] of pts) {
    const a = Math.round(lat * 100), o = Math.round(lon * 100), l = Math.round((alt || 0) / 100);
    flat.push(a - pa, o - po, l - pl);
    pa = a; po = o; pl = l;
  }
  return flat;
}
/** Add a new snapshot's positions to the previous trails (planes that have gone are dropped). */
export function mergeTrails(prev, snap) {
  const fresh = !prev?.times?.length || snap.time - prev.times[prev.times.length - 1] > TRAIL_RESET;
  if (!fresh && snap.time <= prev.times[prev.times.length - 1]) return prev; // same snapshot again
  const times = [...(fresh ? [] : prev.times), snap.time].slice(-TRAIL_LEN);
  const tr = {};
  for (const a of snap.ac) {
    const [hex, , , age, lon, lat, alt] = a;
    const old = fresh ? [] : decodeTrail(prev.times, prev.tr[hex]);
    const pts = [...old, [snap.time - age, lat, lon, alt ?? 0]].slice(-Math.min(TRAIL_LEN, times.length));
    tr[hex] = encodeTrail(pts);
  }
  return { times, tr };
}

// ------------------------------------------------------------------ the worker
function allowedOrigin(origin, env) {
  if (!origin) return null;
  const list = (env.ALLOWED_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean);
  if (list.includes(origin)) return origin;
  if (/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)) return origin; // local development
  return null;
}
function cors(req, env, headers = {}) {
  const o = allowedOrigin(req.headers.get('Origin'), env);
  return { ...headers, ...(o ? { 'Access-Control-Allow-Origin': o, Vary: 'Origin' } : {}) };
}
const json = (req, env, status, obj, extra = {}) =>
  new Response(JSON.stringify(obj, null, 1), { status, headers: cors(req, env, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...extra }) });

/** Constant-time comparison of the upload password. */
async function sameSecret(a, b) {
  if (!a || !b) return false;
  const enc = new TextEncoder();
  const [x, y] = await Promise.all([crypto.subtle.digest('SHA-256', enc.encode(a)), crypto.subtle.digest('SHA-256', enc.encode(b))]);
  return crypto.subtle.timingSafeEqual(x, y);
}

/** Serve a stored file; answers "not modified" when the browser already has this version. */
async function serve(req, env, key, maxAge) {
  const { value, metadata } = await env.FLIGHTS.getWithMetadata(key, { type: 'stream', cacheTtl: 30 });
  if (!value) return json(req, env, 503, { error: 'No air-traffic data has arrived yet. Try again in a few minutes.' }, { 'Retry-After': '120' });
  const etag = `"${metadata?.time ?? 0}"`;
  const h = cors(req, env, { 'Content-Type': 'application/json', 'Cache-Control': `public, max-age=${maxAge}`, ETag: etag });
  if (req.headers.get('If-None-Match') === etag) { value.cancel(); return new Response(null, { status: 304, headers: h }); }
  return new Response(value, { headers: h });
}

/**
 * GitHub's own scheduler often runs the 5-minute job late or skips it, so this worker's timer (punctual)
 * asks GitHub to run it whenever the snapshot is getting old. Needs GITHUB_TOKEN, a token that can start
 * this repository's workflows (ideally fine-grained: this repository only, "Actions: read and write").
 */
async function kickGitHub(env) {
  if (!env.GITHUB_TOKEN || !env.GITHUB_REPO) return;
  const { value, metadata } = await env.FLIGHTS.getWithMetadata('snapshot', { type: 'stream' });
  value?.cancel();
  if (metadata?.time && Date.now() / 1000 - metadata.time < 200) return; // fresh enough (GitHub's timer did it)
  const r = await fetch(`https://api.github.com/repos/${env.GITHUB_REPO}/actions/workflows/flights.yml/dispatches`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${env.GITHUB_TOKEN.replace(/[﻿\s]/g, '')}`, Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'atmos-flights-relay', 'Content-Type': 'application/json',
    },
    body: JSON.stringify({ ref: 'main' }),
  });
  if (!r.ok) {
    const msg = `couldn’t start the GitHub job: HTTP ${r.status}${r.status === 401 ? ' (token expired or wrong: make a new one, README section 6)' : ''}`;
    console.log(msg);
    await env.FLIGHTS.put('error', JSON.stringify({ at: Math.round(Date.now() / 1000), error: msg }), { expirationTtl: 6 * 3600 });
  }
}

export default {
  async scheduled(_event, env, ctx) {
    ctx.waitUntil(kickGitHub(env));
  },

  async fetch(req, env) {
    const url = new URL(req.url);
    if (req.method === 'OPTIONS') return new Response(null, { headers: cors(req, env, { 'Access-Control-Allow-Methods': 'GET', 'Access-Control-Max-Age': '86400' }) });

    if (url.pathname === '/upload' && req.method === 'POST') {
      const secret = (env.UPLOAD_SECRET || '').replace(/[﻿\s]/g, ''); // (Windows can add an invisible mark)
      if (!(await sameSecret(req.headers.get('Authorization')?.replace(/^Bearer /, ''), secret))) return json(req, env, 401, { error: 'wrong password' });
      const key = url.searchParams.get('key');
      if (key === 'error') { // the GitHub job reporting a problem (small JSON)
        await env.FLIGHTS.put('error', (await req.text()).slice(0, 2000), { expirationTtl: 6 * 3600 });
        return json(req, env, 200, { ok: true });
      }
      if (key !== 'snapshot' && key !== 'trails') return json(req, env, 400, { error: 'unknown key' });
      let metadata = {};
      try { metadata = JSON.parse(req.headers.get('X-Meta') || '{}'); } catch { /* keep empty */ }
      await env.FLIGHTS.put(key, req.body, { metadata });
      if (key === 'snapshot' && (await env.FLIGHTS.get('error'))) await env.FLIGHTS.delete('error'); // fixed now
      return json(req, env, 200, { ok: true, key });
    }
    if (req.method !== 'GET') return new Response('Method not allowed', { status: 405 });

    if (url.pathname === '/flights') return serve(req, env, 'snapshot', 30);
    if (url.pathname === '/trails') return serve(req, env, 'trails', 60);

    if (url.pathname === '/status') {
      const { value, metadata } = await env.FLIGHTS.getWithMetadata('snapshot', { type: 'stream' });
      value?.cancel();
      const err = await env.FLIGHTS.get('error', 'json');
      const out = metadata ? { ...metadata, ageSeconds: Math.round(Date.now() / 1000 - metadata.time) } : { note: 'no snapshot yet' };
      if (err) out.lastProblem = err;
      return json(req, env, 200, out);
    }

    return new Response('Atmos Globe air-traffic relay. Endpoints: /flights, /trails, /status', { headers: { 'Content-Type': 'text/plain' } });
  },
};
