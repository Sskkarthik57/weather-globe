// Live air traffic: every airborne aircraft in the world (OpenSky Network, downloaded by a GitHub job and
// served by our Cloudflare relay; see relay/) drawn as tiny plane icons on the GPU, pointing where they fly
// and coloured by altitude. Between snapshots (every ~5-15 minutes) each plane keeps flying along its great
// circle at its last speed,
// computed in the vertex shader, so the sky stays alive without new downloads.
// A selected plane gets its flown trail and a dashed great circle to its destination.
import * as THREE from 'three';
import { latLonToVec3, el, DEG, fetchRetry } from './util.js';
import { decodeTrail } from '../relay/worker.js';

// The relay's address (README section 6). `npm run dev` uses a small stand-in built into vite.config.js
// instead, so testing on localhost never touches the live relay. Empty = the layer says it isn't set up.
export const RELAY_URL = 'https://atmos-flights.atmos-globe.workers.dev';
const RELAY = import.meta.env.DEV ? '/dev-relay' : RELAY_URL;

const EARTH_R = 6371000;
const R0 = 1.0015;                // plane height above the unit Earth (plus a little per metre of altitude)
const ALT_K = 3.0e-7;
const MAX_EXTRAP = 40 * 60;       // stop showing a plane whose last position is older than this (s)
const POLL_MIN = 60;              // s

// Altitude colours (metres): low and slow = warm, cruising = cool.
export const ALT_STOPS = [[0, '#ff9f40'], [3000, '#ffe066'], [6000, '#8ced73'], [9000, '#58d0ff'], [12000, '#c49bff']];
const hex3 = (h) => `vec3(${[1, 3, 5].map((i) => (parseInt(h.slice(i, i + 2), 16) / 255).toFixed(3)).join(', ')})`;

const VERT = /* glsl */`
attribute vec4 aState;   // lat, lon, track (radians), angular speed (radians / s)
attribute vec2 aMisc;    // position age at snapshot (s), altitude (m)
attribute float aId;
uniform float uElapsed, uSize, uPr, uSel;
uniform vec2 uRes;
varying vec3 vColor;
varying float vAngle, vFade, vSel, vPx;

vec3 ll(float lat, float lon) { float c = cos(lat); return vec3(c * cos(lon), sin(lat), -c * sin(lon)); }
vec3 altColor(float a) {
  ${ALT_STOPS.slice(1).map(([m, c], i) => `if (a < ${m.toFixed(1)}) return mix(${hex3(ALT_STOPS[i][1])}, ${hex3(c)}, (a - ${ALT_STOPS[i][0].toFixed(1)}) / ${(m - ALT_STOPS[i][0]).toFixed(1)});`).join('\n  ')}
  return ${hex3(ALT_STOPS[ALT_STOPS.length - 1][1])};
}
void main() {
  float t = uElapsed + aMisc.x;
  float d = aState.w * t;
  float lat = aState.x, lon = aState.y, trk = aState.z;
  float sl = sin(lat), cl = cos(lat), sd = sin(d), cd = cos(d);
  float lat2 = asin(clamp(sl * cd + cl * sd * cos(trk), -1.0, 1.0));
  float lon2 = lon + atan(sin(trk) * sd * cl, cd - sl * sin(lat2));
  // heading at the new point (great circles turn): bearing back to the start, reversed
  float trk2 = trk;
  if (d > 1e-6) {
    float dl = lon - lon2;
    trk2 = atan(sin(dl) * cl, cos(lat2) * sl - sin(lat2) * cl * cos(dl)) + 3.14159265;
  }
  vec3 n = ll(lat2, lon2);
  vec3 p = n * (${R0} + max(aMisc.y, 0.0) * ${ALT_K.toExponential()});
  vec3 east = vec3(-sin(lon2), 0.0, -cos(lon2));
  vec3 north = vec3(-sin(lat2) * cos(lon2), cos(lat2), sin(lat2) * sin(lon2));
  vec3 dir = north * cos(trk2) + east * sin(trk2);
  vec4 c0 = projectionMatrix * modelViewMatrix * vec4(p, 1.0);
  vec4 c1 = projectionMatrix * modelViewMatrix * vec4(p + dir * 0.002, 1.0);
  vec2 s = (c1.xy / c1.w - c0.xy / c0.w) * uRes;
  vAngle = atan(s.y, s.x);
  vFade = smoothstep(0.02, 0.18, dot(n, normalize(cameraPosition - p))) * (t < ${MAX_EXTRAP.toFixed(1)} ? 1.0 : 0.0);
  vSel = abs(aId - uSel) < 0.5 ? 1.0 : 0.0;
  vColor = altColor(aMisc.y);
  float size = uSize * uPr * (vSel > 0.5 ? 1.7 : 1.0);
  vPx = 2.0 / size;
  gl_PointSize = size;
  gl_Position = vFade > 0.0 ? c0 : vec4(2.0, 2.0, 2.0, 1.0);
}`;

const FRAG = /* glsl */`
varying vec3 vColor;
varying float vAngle, vFade, vSel, vPx;
float seg(vec2 p, vec2 a, vec2 b) { vec2 pa = p - a, ba = b - a; return length(pa - ba * clamp(dot(pa, ba) / dot(ba, ba), 0.0, 1.0)); }
void main() {
  vec2 uv = gl_PointCoord * 2.0 - 1.0;
  uv.y = -uv.y;
  float ca = cos(vAngle), sa = sin(vAngle);
  vec2 q = vec2(ca * uv.x + sa * uv.y, -sa * uv.x + ca * uv.y) * 1.12;
  float body = seg(q, vec2(-0.72, 0.0), vec2(0.78, 0.0)) - 0.12;
  float wing = min(seg(q, vec2(0.16, 0.0), vec2(-0.24, 0.8)), seg(q, vec2(0.16, 0.0), vec2(-0.24, -0.8))) - 0.09;
  float tail = min(seg(q, vec2(-0.56, 0.0), vec2(-0.78, 0.34)), seg(q, vec2(-0.56, 0.0), vec2(-0.78, -0.34))) - 0.07;
  float px = vPx * 1.12;
  // too small to read as a plane (zoomed out): a round dot instead
  float dotMode = smoothstep(0.17, 0.26, vPx);
  float dd = mix(min(body, min(wing, tail)), length(uv) * 1.12 - 0.62, dotMode);
  float fill = 1.0 - smoothstep(-px, px, dd);
  float edge = 1.0 - smoothstep(-px, px, dd - px * 1.8);
  vec3 col = mix(vSel > 0.5 ? vec3(1.0) : vec3(0.02, 0.03, 0.05), mix(vColor, vec3(1.0), vSel * 0.3), fill);
  float a = max(fill, edge * (vSel > 0.5 ? 0.95 : mix(0.5, 0.3, dotMode))) * vFade;
  if (a < 0.02) discard;
  gl_FragColor = vec4(col, a);
}`;

// lines for the selected plane (same idea as the cyclone tracks)
// (the tube is built with a hair-thin radius; its width is set here so it stays ~2 px at every zoom)
const TUBE_VERT = /* glsl */`
uniform float width;
varying float vS;
void main() { vS = uv.x; gl_Position = projectionMatrix * modelViewMatrix * vec4(position + normal * width, 1.0); }`;
const TUBE_FRAG = /* glsl */`
uniform vec3 color;
uniform float dashed, len, opacity, dashLen;
varying float vS;
void main() {
  if (dashed > 0.5 && fract(vS * len / dashLen) > 0.5) discard;
  gl_FragColor = vec4(color, opacity);
}`;

/** Points along the great circle a -> b ({lat, lon, alt?}), at plane height. */
function greatCircle(a, b, out = []) {
  const va = latLonToVec3(a.lat, a.lon, 1, new THREE.Vector3());
  const vb = latLonToVec3(b.lat, b.lon, 1, new THREE.Vector3());
  const ang = va.angleTo(vb);
  const n = Math.max(1, Math.ceil(ang / (0.4 * DEG)));
  const ra = R0 + (a.alt || 0) * ALT_K, rb = R0 + (b.alt || 0) * ALT_K;
  const s = Math.sin(ang);
  for (let k = 0; k <= n; k++) {
    const t = k / n;
    const wa = s > 1e-6 ? Math.sin((1 - t) * ang) / s : 1 - t, wb = s > 1e-6 ? Math.sin(t * ang) / s : t;
    out.push(new THREE.Vector3().copy(va).multiplyScalar(wa).addScaledVector(vb, wb).normalize().multiplyScalar(ra + (rb - ra) * t));
  }
  return out;
}

/** Great-circle distance in km. */
export function distKm(a, b) {
  const p1 = a.lat * DEG, p2 = b.lat * DEG, dl = (b.lon - a.lon) * DEG;
  const h = Math.sin((p2 - p1) / 2) ** 2 + Math.cos(p1) * Math.cos(p2) * Math.sin(dl / 2) ** 2;
  return 2 * 6371 * Math.asin(Math.min(1, Math.sqrt(h)));
}

// IATA airline code (what's printed on tickets: "AI 101") -> ICAO code (what planes broadcast: "AIC101")
const IATA_ICAO = {
  AI: 'AIC', '6E': 'IGO', IX: 'AXB', SG: 'SEJ', QP: 'AKJ', UK: 'VTI', '9I': 'LLR',
  EK: 'UAE', EY: 'ETD', QR: 'QTR', FZ: 'FDB', G9: 'ABY', SV: 'SVA', XY: 'KNE', WY: 'OMA', GF: 'GFA', KU: 'KAC', MS: 'MSR', RJ: 'RJA', ME: 'MEA', TK: 'THY', PC: 'PGT', J9: 'JZR',
  BA: 'BAW', VS: 'VIR', LH: 'DLH', LX: 'SWR', OS: 'AUA', SN: 'BEL', AF: 'AFR', KL: 'KLM', IB: 'IBE', VY: 'VLG', UX: 'AEA', AZ: 'ITY', TP: 'TAP', SK: 'SAS', AY: 'FIN', DY: 'NOZ', D8: 'IBK',
  FR: 'RYR', U2: 'EZY', W6: 'WZZ', LO: 'LOT', EI: 'EIN', A3: 'AEE', SU: 'AFL', EW: 'EWG', DE: 'CFG', BT: 'BTI', OU: 'CTN', JU: 'ASL', LS: 'EXS', BY: 'TOM',
  AA: 'AAL', DL: 'DAL', UA: 'UAL', WN: 'SWA', B6: 'JBU', AS: 'ASA', NK: 'NKS', F9: 'FFT', HA: 'HAL', G4: 'AAY', AC: 'ACA', WS: 'WJA', PD: 'POE', TS: 'TSC',
  AM: 'AMX', Y4: 'VOI', VB: 'VIV', LA: 'LAN', JJ: 'TAM', G3: 'GLO', AD: 'AZU', AV: 'AVA', CM: 'CMP', AR: 'ARG', H2: 'SKU',
  SQ: 'SIA', TR: 'TGW', MH: 'MAS', AK: 'AXM', D7: 'XAX', FD: 'AIQ', TG: 'THA', WE: 'THD', VN: 'HVN', VJ: 'VJC', PR: 'PAL', '5J': 'CEB', GA: 'GIA', QZ: 'AWQ', JT: 'LNI', ID: 'BTK',
  CX: 'CPA', UO: 'HKE', HX: 'CRK', CI: 'CAL', BR: 'EVA', JX: 'SJX', JL: 'JAL', NH: 'ANA', MM: 'APJ', GK: 'JJP', KE: 'KAL', OZ: 'AAR', '7C': 'JJA', LJ: 'JNA', TW: 'TWB',
  CA: 'CCA', MU: 'CES', CZ: 'CSN', HU: 'CHH', '3U': 'CSC', ZH: 'CSZ', MF: 'CXA', FM: 'CSH', SC: 'CDG', HO: 'DKH', '9C': 'CQH',
  QF: 'QFA', VA: 'VOZ', JQ: 'JST', NZ: 'ANZ', FJ: 'FJI',
  SA: 'SAA', ET: 'ETH', KQ: 'KQA', AT: 'RAM', WB: 'RWD', MK: 'MAU', HM: 'SEY',
  UL: 'ALK', BG: 'BBC', BS: 'UBG', PK: 'PIA', KB: 'DRK', RA: 'RNA', KC: 'KZR', HY: 'UZB', J2: 'AHY', '2S': 'STU',
  FX: 'FDX', '5X': 'UPS', CV: 'CLX', '5Y': 'GTI', QY: 'BCS', K4: 'CKS',
};

export class Flights {
  /** @param markerRoot element for the origin / destination labels */
  constructor(markerRoot, { onUpdate } = {}) {
    this.markerRoot = markerRoot;
    this.onUpdate = onUpdate || (() => {});
    this.configured = !!RELAY;
    this.status = 'idle';        // idle | loading | ok | error
    this.error = '';
    this.visible = false;
    this.time = 0;               // snapshot time (unix s)
    this.n = 0;
    this.sel = -1;               // selected aircraft index
    this.selHex = null;
    this.route = null;           // {origin, destination} of the selected plane, from adsbdb
    this.trail = null;           // [[t, lat, lon, alt]] flown path of the selected plane
    this.group = new THREE.Group();
    this.group.visible = false;
    this._pollTimer = 0;
    this._v = new THREE.Vector3();
    this._ll = { lat: 0, lon: 0 };

    this.material = new THREE.ShaderMaterial({
      vertexShader: VERT, fragmentShader: FRAG, transparent: true, depthWrite: false,
      uniforms: { uElapsed: { value: 0 }, uSize: { value: 8 }, uPr: { value: 1 }, uSel: { value: -1 }, uRes: { value: new THREE.Vector2(1, 1) } },
    });
    this.points = new THREE.Points(new THREE.BufferGeometry(), this.material);
    this.points.frustumCulled = false;
    this.points.renderOrder = 5;
    this.group.add(this.points);
    this.lines = new THREE.Group();
    this.group.add(this.lines);
    this.lineWidth = { value: 0.001 };   // shared by the trail / route tubes, set from the zoom in step()
    this.dashLen = { value: 0.014 };

    this.apMarkers = ['origin', 'destination'].map((kind) => {
      const m = el('div', { class: `marker flight-ap ${kind}`, hidden: true }, el('i'), el('span'));
      markerRoot.append(m);
      return { el: m, pos: new THREE.Vector3(), on: false };
    });
  }

  setResolution(w, h, pr) { this.material.uniforms.uRes.value.set(w / 2, h / 2); this.material.uniforms.uPr.value = pr; }

  // ------------------------------------------------------------------ data
  /** Start downloading (and keep refreshing while visible). Resolves when the first snapshot is in. */
  load() {
    if (!this.configured) { this.status = 'error'; this.error = 'not-configured'; return Promise.reject(new Error('The air-traffic relay isn’t set up yet.')); }
    if (this._loading) return this._loading;
    if (this.status === 'ok' && Date.now() / 1000 - this.time < 240) return Promise.resolve();
    if (this.status !== 'ok') this.status = 'loading';
    this._loading = (async () => {
      try {
        const j = await fetchRetry(`${RELAY}/flights`, { tries: 3, stall: 20000, cache: 'no-cache' });
        if (j.error) throw new Error(j.error);
        if (j.time !== this.time) this._ingest(j); // (the browser revalidates; often nothing new yet)
        this.status = 'ok';
        this.error = '';
      } catch (e) {
        if (this.status !== 'ok') this.status = 'error';
        this.error = e.message || String(e);
        this._lastError = Date.now();
      } finally {
        this._loading = null;
        this._schedule();
        this.onUpdate();
      }
      if (this.status !== 'ok') throw new Error(this.error);
    })();
    return this._loading;
  }

  _schedule() {
    clearTimeout(this._pollTimer);
    if (!this.visible) return;
    // a new snapshot arrives every ~5-15 minutes (GitHub runs the download job, often a little late): ask again
    // about 5 1/2 minutes after the one we have, then every 1 1/2 minutes (unchanged answers are tiny)
    const age = Date.now() / 1000 - this.time;
    const wait = this.status === 'ok' ? Math.max(POLL_MIN, age < 330 ? 330 - age : 90) : 45;
    this._pollTimer = setTimeout(() => { if (this.visible && !document.hidden) this.load().catch(() => {}); else this._schedule(); }, wait * 1000);
  }

  _ingest(j) {
    const ac = j.ac || [];
    const n = ac.length;
    const st = new Float32Array(n * 4), misc = new Float32Array(n * 2), ids = new Float32Array(n);
    this.hex = new Array(n); this.callsign = new Array(n); this.country = new Array(n); this.squawk = new Array(n);
    this.lat = new Float32Array(n); this.lon = new Float32Array(n); this.trk = new Float32Array(n); this.w = new Float32Array(n);
    this.age = new Float32Array(n); this.alt = new Float32Array(n); this.speed = new Float32Array(n); this.vrate = new Float32Array(n);
    this.byHex = new Map(); this.byCallsign = new Map();
    for (let i = 0; i < n; i++) {
      const [hx, cs, ci, age, lon, lat, alt, spd, trk, vr, sq] = ac[i];
      this.hex[i] = hx; this.callsign[i] = cs; this.country[i] = j.countries[ci]; this.squawk[i] = sq;
      this.lat[i] = lat; this.lon[i] = lon; this.trk[i] = trk ?? 0; this.age[i] = age;
      this.alt[i] = alt ?? 0; this.speed[i] = spd ?? 0; this.vrate[i] = vr ?? 0;
      this.w[i] = (spd ?? 0) / EARTH_R;
      st.set([lat * DEG, lon * DEG, (trk ?? 0) * DEG, this.w[i]], i * 4);
      misc[i * 2] = age; misc[i * 2 + 1] = alt ?? 0;
      ids[i] = i;
      this.byHex.set(hx, i);
      if (cs) this.byCallsign.set(cs, i);
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(new Float32Array(n * 3), 3)); // (positions are computed in the shader)
    g.setAttribute('aState', new THREE.BufferAttribute(st, 4));
    g.setAttribute('aMisc', new THREE.BufferAttribute(misc, 2));
    g.setAttribute('aId', new THREE.BufferAttribute(ids, 1));
    this.points.geometry.dispose();
    this.points.geometry = g;
    this.n = n;
    this.time = j.time;
    // keep the selected plane selected across refreshes (it has a new index now)
    if (this.selHex) {
      const i = this.byHex.get(this.selHex);
      this.sel = i ?? -1;
      this.material.uniforms.uSel.value = this.sel;
      if (i == null) this.lost = true;
      else { this.lost = false; this._buildLines(); }
    }
  }

  setVisible(v) {
    this.visible = v;
    this.group.visible = v;
    if (v) this._schedule();
    else { clearTimeout(this._pollTimer); this.select(-1); }
  }

  /** Called every frame before rendering. */
  step(dist) {
    this.material.uniforms.uElapsed.value = this.elapsed();
    this.material.uniforms.uSize.value = Math.min(22, Math.max(5, 9 / (dist - 0.95)));
    this.lineWidth.value = 0.0009 * (dist - 1);
    this.dashLen.value = 0.012 * (dist - 1);
  }

  elapsed() { return Math.min(3600, Math.max(0, Date.now() / 1000 - this.time)); }

  /** Where aircraft i is now (dead reckoning, same formula as the shader): {lat, lon, alt, track}. */
  where(i, out = {}) {
    const t = this.elapsed() + this.age[i];
    const d = this.w[i] * t;
    const lat = this.lat[i] * DEG, lon = this.lon[i] * DEG, trk = this.trk[i] * DEG;
    const lat2 = Math.asin(Math.min(1, Math.max(-1, Math.sin(lat) * Math.cos(d) + Math.cos(lat) * Math.sin(d) * Math.cos(trk))));
    const lon2 = lon + Math.atan2(Math.sin(trk) * Math.sin(d) * Math.cos(lat), Math.cos(d) - Math.sin(lat) * Math.sin(lat2));
    out.lat = lat2 / DEG;
    out.lon = ((lon2 / DEG + 540) % 360) - 180;
    out.alt = this.alt[i];
    out.stale = t > MAX_EXTRAP;
    out.posAge = t;
    return out;
  }

  /** Every plane's 3D position now (NaN = stale), recomputed at most once a second: planes cross well under
   *  a pixel a second, and hover picking runs on every mouse move. */
  _positions() {
    const el = this.elapsed();
    if (this._pos && this._posN === this.n && this._posTime === this.time && Math.abs(el - this._posEl) < 1) return this._pos;
    const pos = this._pos?.length === this.n * 3 ? this._pos : new Float32Array(this.n * 3);
    const ll = this._ll, v = this._v;
    for (let i = 0; i < this.n; i++) {
      this.where(i, ll);
      if (ll.stale) { pos[i * 3] = NaN; continue; }
      latLonToVec3(ll.lat, ll.lon, R0 + ll.alt * ALT_K, v);
      pos[i * 3] = v.x; pos[i * 3 + 1] = v.y; pos[i * 3 + 2] = v.z;
    }
    this._pos = pos; this._posN = this.n; this._posTime = this.time; this._posEl = el;
    return pos;
  }

  /** Aircraft nearest the screen point (x, y) within tol CSS pixels, or -1. */
  pick(x, y, tol, camera, w, h) {
    if (!this.visible || this.status !== 'ok' || !this.n) return -1;
    const pos = this._positions();
    this._vp ??= new THREE.Matrix4();
    const m = this._vp.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse).elements;
    const cx = camera.position.x, cy = camera.position.y, cz = camera.position.z;
    // the pointer in clip space, and the tolerance as a fraction of the screen
    const nx = (x / w) * 2 - 1, ny = 1 - (y / h) * 2, tx = (2 * tol) / w, ty = (2 * tol) / h;
    let best = -1, bestD = 1;
    for (let i = 0, j = 0; i < this.n; i++, j += 3) {
      const px = pos[j], py = pos[j + 1], pz = pos[j + 2];
      if (!(px * cx + py * cy + pz * cz >= 1.02)) continue; // far side of the globe (or stale: NaN)
      const cw = m[3] * px + m[7] * py + m[11] * pz + m[15];
      const dx = ((m[0] * px + m[4] * py + m[8] * pz + m[12]) / cw - nx) / tx;
      if (dx > 1 || dx < -1) continue;
      const dy = ((m[1] * px + m[5] * py + m[9] * pz + m[13]) / cw - ny) / ty;
      const d2 = dx * dx + dy * dy;
      if (d2 < bestD) { bestD = d2; best = i; }
    }
    return best;
  }

  /** Plain facts about aircraft i (for the card and the hover readout). */
  info(i) {
    if (i < 0 || i >= this.n) return null;
    return {
      i, hex: this.hex[i], callsign: this.callsign[i], country: this.country[i], squawk: this.squawk[i],
      alt: this.alt[i], speed: this.speed[i], track: this.trk[i], vrate: this.vrate[i], ...this.where(i),
    };
  }

  // ------------------------------------------------------------------ selection
  select(i) {
    this.sel = i;
    this.selHex = i >= 0 ? this.hex[i] : null;
    this.material.uniforms.uSel.value = i;
    this.route = null;
    this.trail = null;
    this.lost = false;
    this._buildLines();
    if (i < 0) for (const m of this.apMarkers) { m.el.hidden = true; m.on = false; }
  }

  setRoute(route) { this.route = route; this._buildLines(); }
  setTrail(path) { this.trail = path; this._buildLines(); }

  /** The selected plane's last ~10 reported positions (about the last hour) as [[t, lat, lon, alt]], or null.
   *  (All planes' trails come in one file, downloaded on the first click after each new snapshot.) */
  async fetchTrail(hex) {
    try {
      if (!this._trails || this._trailsTime !== this.time) {
        this._trailsTime = this.time;
        this._trails = fetchRetry(`${RELAY}/trails`, { tries: 2, stall: 20000, cache: 'no-cache' });
      }
      const t = await this._trails;
      const path = decodeTrail(t.times || [], t.tr?.[hex]);
      return path.length > 1 ? path : null;
    } catch { this._trails = null; return null; }
  }

  _tube(points, color, { dashed = false, opacity = 1 } = {}) {
    if (points.length < 2) return;
    const curve = new THREE.CatmullRomCurve3(points, false, 'centripetal');
    const len = curve.getLength();
    const geo = new THREE.TubeGeometry(curve, Math.min(800, Math.max(8, Math.ceil(len / 0.002))), 1e-6, 5, false);
    const mat = new THREE.ShaderMaterial({
      vertexShader: TUBE_VERT, fragmentShader: TUBE_FRAG, transparent: true, depthWrite: false,
      uniforms: {
        color: { value: new THREE.Color(color) }, opacity: { value: opacity }, dashed: { value: dashed ? 1 : 0 }, len: { value: len },
        width: this.lineWidth, dashLen: this.dashLen,
      },
    });
    this.lines.add(new THREE.Mesh(geo, mat));
  }

  /** (Re)build the trail and route lines of the selected plane from its current position. */
  _buildLines() {
    for (const m of this.lines.children) { m.geometry.dispose(); m.material.dispose(); }
    this.lines.clear();
    if (this.sel < 0) return;
    const now = this.where(this.sel, {});
    const o = this.route?.origin, d = this.route?.destination;
    if (this.trail) {
      // flown path from the relay, then on to where the plane is now
      const pts = this.trail.map(([, lat, lon, alt]) => ({ lat, lon, alt: alt ?? 0 }));
      pts.push(now);
      const vs = [];
      for (let k = 0; k < pts.length - 1; k++) {
        const seg = greatCircle(pts[k], pts[k + 1]);
        if (k) seg.shift();
        vs.push(...seg);
      }
      this._tube(vs, '#ffffff', { opacity: 0.85 });
    } else if (o) {
      this._tube(greatCircle({ lat: o.lat, lon: o.lon, alt: 0 }, now), '#ffffff', { opacity: 0.45 });
    }
    if (d) this._tube(greatCircle(now, { lat: d.lat, lon: d.lon, alt: 0 }), '#ffe08a', { dashed: true, opacity: 0.9 });
    const set = (m, ap, label) => {
      if (!ap) { m.el.hidden = true; m.on = false; return; }
      latLonToVec3(ap.lat, ap.lon, 1, m.pos);
      m.el.querySelector('span').textContent = label;
      m.on = true;
    };
    set(this.apMarkers[0], o, o?.iata || o?.icao || '');
    set(this.apMarkers[1], d, d?.iata || d?.icao || '');
  }

  /** Refresh the line from the plane to its destination as it moves (cheap; called every few seconds). */
  refreshLines() { if (this.sel >= 0) this._buildLines(); }

  updateMarkers(camera, w, h) {
    for (const m of this.apMarkers) {
      const vis = this.visible && m.on && m.pos.dot(camera.position) > 1.02;
      if (vis) {
        this._v.copy(m.pos).project(camera);
        m.el.style.transform = `translate(${((this._v.x * 0.5 + 0.5) * w).toFixed(1)}px, ${((-this._v.y * 0.5 + 0.5) * h).toFixed(1)}px)`;
      }
      m.el.hidden = !vis;
    }
  }

  // ------------------------------------------------------------------ search
  /** Does q look like a flight number, callsign or ICAO 24-bit address? */
  static looksLikeFlight(q) {
    const s = q.toUpperCase().replace(/[\s-]/g, '');
    return /^[A-Z0-9]{2}\d{1,4}[A-Z]?$/.test(s) || /^[A-Z]{3}\d[A-Z0-9]{0,4}$/.test(s) || /^[0-9A-F]{6}$/.test(s);
  }

  /** Planes in the air matching a flight number ("AI 101", "6E2341"), callsign ("AIC101") or hex code. */
  search(q, limit = 5) {
    if (this.status !== 'ok' || !Flights.looksLikeFlight(q)) return [];
    const s = q.toUpperCase().replace(/[\s-]/g, '');
    const found = new Set();
    const exact = (cs) => { const i = this.byCallsign.get(cs); if (i != null) found.add(i); };
    exact(s);
    const iata = s.match(/^([A-Z0-9]{2})(\d{1,4})([A-Z]?)$/);
    if (iata && IATA_ICAO[iata[1]]) exact(IATA_ICAO[iata[1]] + String(+iata[2]) + iata[3]);
    if (/^[0-9A-F]{6}$/.test(s)) { const i = this.byHex.get(s.toLowerCase()); if (i != null) found.add(i); }
    // otherwise: callsigns that start with what was typed (e.g. "AIC1" -> AIC101, AIC127...)
    if (found.size < limit && /\d/.test(s)) {
      const prefixes = [s];
      if (iata && IATA_ICAO[iata[1]]) prefixes.push(IATA_ICAO[iata[1]] + iata[2]);
      for (let i = 0; i < this.n && found.size < limit; i++) {
        const cs = this.callsign[i];
        if (cs && prefixes.some((p) => cs.startsWith(p))) found.add(i);
      }
    }
    return [...found].slice(0, limit).map((i) => this.info(i));
  }
}

// ------------------------------------------------------------------ aircraft + route facts (adsbdb.com)
const ADSBDB = 'https://api.adsbdb.com/v0';
const factsCache = new Map();

const airport = (a) => a && Number.isFinite(a.latitude) ? {
  iata: a.iata_code, icao: a.icao_code, name: a.name, city: a.municipality, country: a.country_name, lat: a.latitude, lon: a.longitude,
} : null;

/** {aircraft: {type, manufacturer, registration, owner, photo, photoLarge}|null, route: {airline, flightNo, origin, destination}|null} */
export async function lookupFacts(hex, callsign) {
  const key = `${hex}|${callsign}`;
  if (factsCache.has(key)) return factsCache.get(key);
  const get = async (url) => {
    try {
      const r = await fetch(url);
      if (!r.ok) return null; // 404 = not in the database
      return (await r.json()).response;
    } catch { return null; }
  };
  const p = (async () => {
    let res = await get(`${ADSBDB}/aircraft/${hex}${callsign ? `?callsign=${encodeURIComponent(callsign)}` : ''}`);
    if (typeof res !== 'object' || !res) res = {};
    if (!res.flightroute && callsign) { // aircraft unknown: the route may still be known
      const r2 = await get(`${ADSBDB}/callsign/${encodeURIComponent(callsign)}`);
      if (r2 && typeof r2 === 'object') res.flightroute = r2.flightroute;
    }
    const a = res.aircraft, f = res.flightroute;
    return {
      aircraft: a ? {
        type: a.type, icaoType: a.icao_type, manufacturer: a.manufacturer, registration: a.registration,
        owner: a.registered_owner, ownerCountry: a.registered_owner_country_name,
        photo: a.url_photo_thumbnail, photoLarge: a.url_photo,
      } : null,
      route: f ? {
        airline: f.airline?.name, airlineCountry: f.airline?.country, flightNo: f.callsign_iata,
        origin: airport(f.origin), destination: airport(f.destination),
      } : null,
    };
  })();
  factsCache.set(key, p);
  return p;
}

export function altitudeLegend(imperial) {
  const css = `linear-gradient(90deg, ${ALT_STOPS.map(([m, c]) => `${c} ${(m / 12000) * 100}%`).join(', ')})`;
  const ticks = imperial ? ['0', '10k', '20k', '30k', '40k ft'] : ['0', '3', '6', '9', '12 km'];
  return { css, ticks };
}
