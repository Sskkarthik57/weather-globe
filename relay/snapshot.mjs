// Runs on GitHub Actions every ~5 minutes (.github/workflows/flights.yml): downloads every airborne aircraft
// from the OpenSky Network, adds the positions to each plane's short trail, and uploads both to the
// Cloudflare relay (relay/worker.js), which serves them to the globe.
// (OpenSky refuses requests from Cloudflare's own servers, which is why this step runs here.)
//
// Environment: RELAY_URL, UPLOAD_SECRET, and optionally OPENSKY_CLIENT_ID + OPENSKY_CLIENT_SECRET
// (a free OpenSky API client: 4,000 credits a day instead of 400; one world download costs 4).
import { compact, mergeTrails } from './worker.js';

// (secrets pasted on Windows can carry an invisible byte-order mark or line break: strip them)
const clean = (s) => (s || '').replace(/[﻿\s]/g, '');
const RELAY_URL = clean(process.env.RELAY_URL), UPLOAD_SECRET = clean(process.env.UPLOAD_SECRET);
const OPENSKY_CLIENT_ID = clean(process.env.OPENSKY_CLIENT_ID), OPENSKY_CLIENT_SECRET = clean(process.env.OPENSKY_CLIENT_SECRET);
const TOKEN_URL = 'https://auth.opensky-network.org/auth/realms/opensky-network/protocol/openid-connect/token';
if (!RELAY_URL || !UPLOAD_SECRET) throw new Error('RELAY_URL and UPLOAD_SECRET must be set');

async function upload(key, body, meta = {}) {
  const r = await fetch(`${RELAY_URL}/upload?key=${key}`, {
    method: 'POST', body,
    headers: { Authorization: `Bearer ${UPLOAD_SECRET}`, 'Content-Type': 'application/json', 'X-Meta': JSON.stringify(meta) },
  });
  if (!r.ok) throw new Error(`relay refused the ${key} upload: HTTP ${r.status} ${await r.text()}`);
}

async function headers() {
  const h = { 'User-Agent': 'atmos-globe (github.com/Sskkarthik57/weather-globe)' };
  if (!OPENSKY_CLIENT_ID || !OPENSKY_CLIENT_SECRET) return { h, note: 'no OpenSky account set: anonymous' };
  try {
    const r = await fetch(TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'client_credentials', client_id: OPENSKY_CLIENT_ID, client_secret: OPENSKY_CLIENT_SECRET }),
      signal: AbortSignal.timeout(20000),
    });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    h.Authorization = `Bearer ${(await r.json()).access_token}`;
    return { h, note: null };
  } catch (e) {
    return { h, note: `OpenSky login failed (${e.message}): anonymous` };
  }
}

async function main() {
  const t0 = Date.now();
  // two timers can start this job (GitHub's and the relay's): skip when the snapshot is already fresh
  try {
    const s = await (await fetch(`${RELAY_URL}/status`, { signal: AbortSignal.timeout(15000) })).json();
    if (Number.isFinite(s.ageSeconds) && s.ageSeconds < 150) { console.log(`snapshot is only ${s.ageSeconds} s old: nothing to do`); return; }
  } catch { /* relay status unknown: go ahead */ }
  const { h, note } = await headers();
  let r;
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt) await new Promise((res) => setTimeout(res, 5000 * attempt));
    try {
      r = await fetch('https://opensky-network.org/api/states/all', { headers: h, signal: AbortSignal.timeout(60000) });
      if (r.ok || r.status === 429 || r.status === 401) break;
    } catch (e) { r = { ok: false, status: e.message }; }
  }
  if (!r.ok) throw new Error(`OpenSky answered ${r.status}${r.status === 429 ? ' (daily limit reached)' : ''}`);
  const snap = compact(await r.json());
  const body = JSON.stringify(snap);

  // trails: previous ones from the relay, plus this snapshot's positions
  let prev = null;
  try {
    const p = await fetch(`${RELAY_URL}/trails`, { signal: AbortSignal.timeout(30000) });
    if (p.ok) prev = await p.json();
  } catch { /* start fresh */ }
  const trails = mergeTrails(prev, snap);
  const trailBody = JSON.stringify(trails);

  // trails first: the globe fetches them only after the snapshot says something new exists
  await upload('trails', trailBody, { time: snap.time, planes: Object.keys(trails.tr).length, points: trails.times.length });
  await upload('snapshot', body, { time: snap.time, count: snap.ac.length, bytes: body.length, ms: Date.now() - t0, auth: !!h.Authorization, note });
  console.log(`uploaded ${snap.ac.length} aircraft (${(body.length / 1e6).toFixed(2)} MB) and trails (${(trailBody.length / 1e6).toFixed(2)} MB, ${trails.times.length} points) in ${Date.now() - t0} ms${note ? ` — ${note}` : ''}`);
}

main().catch(async (e) => {
  console.error(e.message);
  try { await upload('error', JSON.stringify({ at: Math.round(Date.now() / 1000), error: e.message })); } catch { /* relay unreachable */ }
  process.exit(1);
});
