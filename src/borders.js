// Borders & Capitals layer: Natural Earth country borders (two points of view: India's official view and
// the international de facto view) drawn as glowing screen-space ribbons, dashed state/province lines
// that fade in with zoom, a country-ID map (hover tint, spotlight on the selected country, picking),
// a traced and pulsing outline around the selected country, and collision-free labels for countries,
// states and their capitals.
import * as THREE from 'three';
import { latLonToVec3, el, DEG, clamp } from './util.js';

const BASE = import.meta.env.BASE_URL + 'borders/';
const R = 1.0012;                // lines float just above the surface (rivers sit at 1.0015)
const EARTH_KM = 6371;
const TEX_W = 1024;              // width of the per-line state textures
const ID_W = 2048, ID_H = 1024;  // country-ID map (0.18° per pixel)
const REVEAL_END = 2.4;          // seconds until the draw-on animation has reached the far side
export const VIEWS = [
  { key: 'iso', name: 'International (de facto)', short: 'International' },
  { key: 'ind', name: 'India’s official view', short: 'India official' },
];
export const BORDER_COLORS = {
  core: '#f4eeff', glow: '#b07cff', state: '#cfd9ea', sel: '#ffe08a', selGlow: '#ffae2e', hover: '#ffffff', hoverGlow: '#9fd4ff',
};

/** Camera distance (Earth radii from the centre) -> roughly the web-map zoom level Natural Earth's hints use. */
export const zoomOf = (dist) => Math.log2(30.3 / Math.max(0.04, dist - 1));

const VERT = /* glsl */`
attribute vec3 iPrev, iA, iB, iNext;
attribute vec4 iInfo;   // x,y: km from the start of the line at A and B; z: line id (or outline fraction at A); w: min zoom (or fraction at B)
uniform vec2 res;
uniform float pr, zoom, mode, glow, reveal, selT;
uniform vec3 sunDir, revealDir, cCore, cGlow;
uniform sampler2D stateTex;
varying float vAcross, vHalf, vD, vAlpha, vFlash;
varying vec3 vCol;

vec2 scr(vec4 c) { return c.xy / c.w * 0.5 * res; }
void main() {
  bool atB = position.x > 0.5;
  float st = 1.0;
  if (mode < 1.5) {
    float id = iInfo.z;
    st = floor(texelFetch(stateTex, ivec2(int(mod(id, ${TEX_W}.0)), int(id / ${TEX_W}.0)), 0).r * 255.0 + 0.5);
  }
  vec3 P = atB ? iB : iA;
  vec3 Pn = normalize(P);
  float fa = dot(normalize(iA), normalize(cameraPosition - iA));
  float fb = dot(normalize(iB), normalize(cameraPosition - iB));
  float facing = atB ? fb : fa;
  float lit = mix(0.74, 1.0, smoothstep(-0.12, 0.2, dot(Pn, sunDir)));

  // draw-on: a wave that spreads out from the centre of the view, states a moment after countries
  float p = 1.0, flash = 0.0;
  if (mode < 1.5 && reveal < ${REVEAL_END.toFixed(1)} + 0.6) {
    float ang = acos(clamp(dot(Pn, revealDir), -1.0, 1.0)) / 3.14159265;
    p = clamp((reveal - ang * 1.5 - mode * 0.45) / 0.35, 0.0, 1.0);
    flash = p * (1.0 - p) * 4.0;
  }
  float w, a;
  vec3 col = glow > 0.5 ? cGlow : cCore;
  if (mode < 0.5) {            // country borders
    w = glow > 0.5 ? 7.5 : 1.35; a = 0.92;
  } else if (mode < 1.5) {     // state / province lines: thin, dashed, fade in as you zoom closer
    float mz = min(iInfo.w, 7.6);
    float lod = st > 1.5 ? 1.0 : smoothstep(mz - 1.0, mz - 0.45, zoom);
    w = glow > 0.5 ? (st > 1.5 ? 4.5 : 0.0) : (st > 1.5 ? 1.25 : 0.95);
    a = (st > 1.5 ? 0.9 : 0.6) * lod;
  } else if (mode < 2.5) {     // selected country: the outline traces itself, then keeps pulsing
    float f = atB ? iInfo.w : iInfo.z;
    p = clamp((selT * 1.35 - f) / 0.05, 0.0, 1.0);
    flash = p * (1.0 - p) * 4.0;
    w = glow > 0.5 ? 13.0 : 2.3; a = 1.0;
  } else {                     // hovered country
    w = glow > 0.5 ? 8.0 : 1.7; a = 0.95;
  }
  w *= mix(1.0, 1.35, clamp((zoom - 3.5) / 4.0, 0.0, 1.0));
  w = w * mix(0.35, 1.0, p) + flash * (glow > 0.5 ? 6.0 : 1.6);
  vAlpha = a * p * smoothstep(0.0, 0.12, facing);
  vFlash = flash;
  vCol = col * lit;
  vD = atB ? iInfo.y : iInfo.x;
  if (st < 0.5 || vAlpha < 0.004 || w <= 0.0 || max(fa, fb) < -0.01) { gl_Position = vec4(2.0, 2.0, 2.0, 1.0); return; }

  mat4 vp = projectionMatrix * viewMatrix;
  vec4 cP = vp * vec4(iPrev, 1.0), cA = vp * vec4(iA, 1.0), cB = vp * vec4(iB, 1.0), cN = vp * vec4(iNext, 1.0);
  vec2 sP = scr(cP), sA = scr(cA), sB = scr(cB), sN = scr(cN);
  vec2 d = sB - sA; float dl = length(d);
  vec2 dir = dl > 1e-4 ? d / dl : vec2(1.0, 0.0);
  vec2 o = atB ? sN - sB : sA - sP; float ol = length(o);
  vec2 dir2 = ol > 1e-4 ? o / ol : dir;
  vec2 t = dir + dir2; float tl = length(t);
  t = tl > 1e-4 ? t / tl : dir;
  vec2 n = vec2(-dir.y, dir.x), m = vec2(-t.y, t.x);
  float ml = 1.0 / max(dot(m, n), 0.5);
  float hw = 0.5 * w * pr;
  vHalf = hw;
  float ext = hw + pr;
  vAcross = position.y * ext;
  vec4 c = atB ? cB : cA;
  c.xy += m * (position.y * ext * ml) / (0.5 * res) * c.w;
  gl_Position = c;
}`;

const FRAG = /* glsl */`
uniform float glow, mode, time, kmPerPx;
varying float vAcross, vHalf, vD, vAlpha, vFlash;
varying vec3 vCol;
void main() {
  float x = abs(vAcross);
  float px = vD / max(kmPerPx, 1e-4);           // distance along the line in screen pixels
  float pulse = 0.0;
  if (mode > 1.5 && mode < 2.5) {               // comets running around the selected country
    pulse = fract((px - time * 70.0) / 160.0);
    pulse = pow(pulse, 10.0);
  }
  if (glow > 0.5) {
    float g = exp(-pow(x / max(vHalf, 1.0) * 1.9, 2.0));
    float breathe = mode > 1.5 && mode < 2.5 ? 0.8 + 0.2 * sin(time * 2.4) : 1.0;
    gl_FragColor = vec4(vCol, g * vAlpha * (0.5 + 0.35 * vFlash + 0.5 * pulse) * breathe);
    #include <colorspace_fragment>
    return;
  }
  float cov = clamp(vHalf - x + 0.5, 0.0, 1.0);
  if (mode > 0.5 && mode < 1.5) {               // dashes, constant size on screen
    float f = fract(px / 9.0);
    cov *= smoothstep(0.62, 0.55, f) * smoothstep(0.0, 0.07, f);
  }
  vec3 col = vCol + vec3(0.7) * vFlash + vec3(1.0, 0.95, 0.8) * pulse * 0.9;
  gl_FragColor = vec4(col, vAlpha * cov);
  #include <colorspace_fragment>
}`;

const FILL_VERT = /* glsl */`
varying vec3 vN;
void main() { vN = position; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`;

const FILL_FRAG = /* glsl */`
uniform sampler2D idTex;
uniform float selId, hovId, time, selT, spot;
uniform vec3 sunDir, cSel, cHov;
varying vec3 vN;
float idAt(ivec2 p) { vec2 rg = texelFetch(idTex, p, 0).rg * 255.0; return floor(rg.x + 0.5) + floor(rg.y + 0.5) * 256.0; }
void main() {
  vec3 n = normalize(vN);
  float lat = asin(clamp(n.y, -1.0, 1.0)), lon = atan(-n.z, n.x);
  vec2 uv = vec2((lon / 6.2831853 + 0.5) * ${ID_W}.0 - 0.5, (0.5 - lat / 3.14159265) * ${ID_H}.0 - 0.5);
  ivec2 i0 = ivec2(floor(uv)); vec2 f = fract(uv);
  float s = 0.0, h = 0.0;
  for (int k = 0; k < 4; k++) {
    ivec2 q = i0 + ivec2(k & 1, k >> 1);
    q.x = q.x < 0 ? q.x + ${ID_W} : q.x >= ${ID_W} ? q.x - ${ID_W} : q.x;
    q.y = clamp(q.y, 0, ${ID_H - 1});
    float wgt = ((k & 1) == 1 ? f.x : 1.0 - f.x) * ((k >> 1) == 1 ? f.y : 1.0 - f.y);
    float id = idAt(q);
    s += wgt * step(abs(id - selId), 0.5);
    h += wgt * step(abs(id - hovId), 0.5);
  }
  if (hovId == selId) h = 0.0;
  float lit = mix(0.6, 1.0, smoothstep(-0.12, 0.2, dot(n, sunDir)));
  float fade = clamp(selT * 2.5, 0.0, 1.0);
  float aSel = selId > 0.5 ? s * (0.13 + 0.04 * sin(time * 2.4)) * fade : 0.0;
  float aHov = hovId > 0.5 ? h * 0.1 : 0.0;
  float aDim = selId > 0.5 ? (1.0 - s) * spot * fade : 0.0;   // spotlight: darken the rest of the world
  float a = aSel + aHov + aDim;
  if (a < 0.002) discard;
  vec3 col = (cSel * aSel * lit + cHov * aHov * lit) / a;
  gl_FragColor = vec4(col, a);
  #include <colorspace_fragment>
}`;

/** Delta-decode a line, adding points along long straight pieces (e.g. the 49th parallel between the US and
 *  Canada is one 18° segment) so the drawn line follows the map line instead of cutting under the globe. */
function decode(enc, q, step = 0.6) {
  const out = [];
  let x = 0, y = 0;
  for (let k = 0; k < enc.length; k += 2) {
    const px = x / q, py = y / q;
    x += enc[k]; y += enc[k + 1];
    const nx = x / q, ny = y / q;
    if (k > 0) {
      const n = Math.ceil(Math.max(Math.abs(nx - px), Math.abs(ny - py)) / step);
      for (let j = 1; j < n; j++) out.push(px + ((nx - px) * j) / n, py + ((ny - py) * j) / n);
    }
    out.push(nx, ny);
  }
  return new Float32Array(out);
}

/** Instanced ribbon geometry for polylines [{pts: Float32Array lon,lat..., id, z}] (z = min zoom),
 *  or, with frac=true, for outline pieces where z/w carry the fraction along the piece. */
function lineGeometry(lines, frac = false) {
  let nseg = 0;
  for (const l of lines) nseg += Math.max(0, l.pts.length / 2 - 1);
  const prev = new Float32Array(nseg * 3), A = new Float32Array(nseg * 3), B = new Float32Array(nseg * 3), next = new Float32Array(nseg * 3);
  const info = new Float32Array(nseg * 4);
  const v = new THREE.Vector3(), pa = new THREE.Vector3(), pb = new THREE.Vector3();
  let s = 0;
  for (const l of lines) {
    const n = l.pts.length / 2;
    if (n < 2) continue;
    const P = new Float32Array(n * 3);
    for (let k = 0; k < n; k++) {
      latLonToVec3(l.pts[2 * k + 1], l.pts[2 * k], R, v);
      P[3 * k] = v.x; P[3 * k + 1] = v.y; P[3 * k + 2] = v.z;
    }
    const closed = n > 3 && l.pts[0] === l.pts[2 * n - 2] && l.pts[1] === l.pts[2 * n - 1];
    const km = new Float32Array(n);
    for (let k = 1; k < n; k++) { pa.fromArray(P, 3 * k - 3); pb.fromArray(P, 3 * k); km[k] = km[k - 1] + pa.angleTo(pb) * EARTH_KM; }
    const total = km[n - 1] || 1;
    for (let k = 0; k < n - 1; k++, s++) {
      const a3 = 3 * k, b3 = 3 * (k + 1);
      for (let c = 0; c < 3; c++) {
        A[3 * s + c] = P[a3 + c];
        B[3 * s + c] = P[b3 + c];
        prev[3 * s + c] = k > 0 ? P[a3 - 3 + c] : closed ? P[3 * (n - 2) + c] : 2 * P[a3 + c] - P[b3 + c];
        next[3 * s + c] = k + 2 < n ? P[b3 + 3 + c] : closed ? P[3 + c] : 2 * P[b3 + c] - P[a3 + c];
      }
      if (frac) info.set([km[k], km[k + 1], km[k] / total, km[k + 1] / total], 4 * s);
      else info.set([km[k], km[k + 1], l.id, l.z ?? 0], 4 * s);
    }
  }
  const geo = new THREE.InstancedBufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute([0, -1, 0, 0, 1, 0, 1, -1, 0, 1, 1, 0], 3));
  geo.setIndex([0, 2, 1, 2, 3, 1]);
  geo.setAttribute('iPrev', new THREE.InstancedBufferAttribute(prev, 3));
  geo.setAttribute('iA', new THREE.InstancedBufferAttribute(A, 3));
  geo.setAttribute('iB', new THREE.InstancedBufferAttribute(B, 3));
  geo.setAttribute('iNext', new THREE.InstancedBufferAttribute(next, 3));
  geo.setAttribute('iInfo', new THREE.InstancedBufferAttribute(info, 4));
  geo.instanceCount = s;
  return geo;
}

function stateTexture(n) {
  const rows = Math.max(1, Math.ceil(n / TEX_W));
  const data = new Uint8Array(TEX_W * rows);
  const tex = new THREE.DataTexture(data, TEX_W, rows, THREE.RedFormat, THREE.UnsignedByteType);
  tex.needsUpdate = true;
  return { data, tex };
}

/** Even-odd scanline fill of all rings of one country into the ID map (no anti-aliasing: exact IDs). */
function rasterize(rings, id, buf, rowsX) {
  const sx = ID_W / 360, sy = ID_H / 180;
  let r0 = ID_H, r1 = -1;
  for (const ring of rings) {
    const n = ring.length / 2;
    for (let k = 0; k < n - 1; k++) {
      const x1 = (ring[2 * k] + 180) * sx, y1 = (90 - ring[2 * k + 1]) * sy;
      const x2 = (ring[2 * k + 2] + 180) * sx, y2 = (90 - ring[2 * k + 3]) * sy;
      if (y1 === y2) continue;
      const lo = Math.max(0, Math.ceil(Math.min(y1, y2) - 0.5)), hi = Math.min(ID_H - 1, Math.ceil(Math.max(y1, y2) - 0.5) - 1);
      for (let r = lo; r <= hi; r++) {
        const yc = r + 0.5;
        rowsX[r].push(x1 + ((yc - y1) / (y2 - y1)) * (x2 - x1));
      }
      if (lo < r0) r0 = lo;
      if (hi > r1) r1 = hi;
    }
  }
  const lo8 = id & 255, hi8 = id >> 8;
  for (let r = r0; r <= r1; r++) {
    const xs = rowsX[r];
    if (xs.length < 2) { xs.length = 0; continue; }
    xs.sort((a, b) => a - b);
    for (let k = 0; k + 1 < xs.length; k += 2) {
      const a = Math.max(0, Math.ceil(xs[k] - 0.5)), b = Math.min(ID_W - 1, Math.ceil(xs[k + 1] - 0.5) - 1);
      for (let x = a; x <= b; x++) { const o = 2 * (r * ID_W + x); buf[o] = lo8; buf[o + 1] = hi8; }
    }
    xs.length = 0;
  }
}

const STAR = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 2.8l2.7 5.6 6.1.9-4.4 4.3 1 6.1L12 16.8l-5.4 2.9 1-6.1-4.4-4.3 6.1-.9z"/></svg>';

export class Borders {
  constructor(markerRoot, { sunDir, onCapital }) {
    this.group = new THREE.Group();
    this.group.visible = false;
    this.onCapital = onCapital;
    this.status = 'idle';
    this.statesStatus = 'idle';
    this.view = 0;
    this.countries = []; this.capitals = []; this.states = []; this.stateLines = [];
    this.selected = -1; this.hovered = -1; this.activeState = -1;
    this.reveal = 99; this.selT = 99;
    this.labelsDirty = true;
    this._v = new THREE.Vector3(); this._c = new THREE.Vector3();
    this.labelRoot = el('div', { class: 'bd-labels' });
    markerRoot.append(this.labelRoot);
    this.labelRoot.addEventListener('click', (e) => {
      const b = e.target.closest('[data-cap]');
      if (b) { e.stopPropagation(); this.onCapital?.(this.capitals[+b.dataset.cap]); }
    });
    this.pool = []; this.active = new Map();
    const C = (h) => new THREE.Color(h);
    this.u = {
      res: { value: new THREE.Vector2(1, 1) }, pr: { value: 1 }, zoom: { value: 3 }, kmPerPx: { value: 10 },
      reveal: { value: 99 }, revealDir: { value: new THREE.Vector3(1, 0, 0) }, selT: { value: 99 }, time: { value: 0 }, sunDir,
    };
    this.fillU = {
      idTex: { value: null }, selId: { value: 0 }, hovId: { value: 0 }, time: this.u.time, selT: this.u.selT, spot: { value: 0.3 }, sunDir,
      cSel: { value: C(BORDER_COLORS.sel) }, cHov: { value: C(BORDER_COLORS.hover) },
    };
    this.idBuf = new Uint8Array(ID_W * ID_H * 2);
    this.idTex = new THREE.DataTexture(this.idBuf, ID_W, ID_H, THREE.RGFormat, THREE.UnsignedByteType);
    this.idTex.magFilter = this.idTex.minFilter = THREE.NearestFilter;
    this.fillU.idTex.value = this.idTex;
  }

  // ------------------------------------------------------------------ loading
  load() {
    if (!this._loading) {
      this.status = 'loading';
      this._loading = fetch(BASE + 'countries.json')
        .then((r) => { if (!r.ok) throw new Error(`HTTP ${r.status}`); return r.json(); })
        .then((j) => { this._build(j); this.status = 'ok'; })
        .catch((e) => { this.status = 'error'; this.error = e.message; this._loading = null; throw e; });
    }
    return this._loading;
  }

  loadStates() {
    if (!this._statesLoading) {
      this.statesStatus = 'loading';
      this._statesLoading = Promise.all([this.load(), fetch(BASE + 'states.json').then((r) => { if (!r.ok) throw new Error(`HTTP ${r.status}`); return r.json(); })])
        .then(([, j]) => { this._buildStates(j); this.statesStatus = 'ok'; this.labelsDirty = true; })
        .catch((e) => { this.statesStatus = 'error'; this._statesLoading = null; throw e; });
    }
    return this._statesLoading;
  }

  _mat(mode, glow, core, glowCol, stateTex) {
    const C = (h) => new THREE.Color(h);
    const uniforms = {
      ...this.u, mode: { value: mode }, glow: { value: glow ? 1 : 0 }, stateTex: { value: stateTex || null },
      cCore: { value: C(core) }, cGlow: { value: C(glowCol) },
    };
    return new THREE.ShaderMaterial({ vertexShader: VERT, fragmentShader: FRAG, uniforms, transparent: true, depthTest: false, depthWrite: false });
  }

  _mesh(geo, mat, order) {
    const m = new THREE.Mesh(geo, mat);
    m.frustumCulled = false;
    m.renderOrder = order;
    return m;
  }

  _build(j) {
    const Q = j.meta.quant;
    this.arcs = j.arcs.map((e) => decode(e, Q));
    this.arcMeta = j.arcMeta;
    this.countries = j.countries.map((c, i) => ({
      i, a3: c.a3, name: c.n || c.adm, longName: c.ln, admin: c.adm, formal: c.f, iso2: c.i2, type: c.t, sovereign: c.sov,
      continent: c.ct, subregion: c.sr, pop: c.pop, popYear: c.py, gdp: c.gdp, gdpYear: c.gy, income: c.inc, wikidata: c.q,
      lon: c.x, lat: c.y, minLabel: c.ml, labelRank: c.lr, radius: c.rad * DEG, area: c.ar, views: c.v, caps: c.cap || [],
      nStates: c.ns || 0, rings: c.g, pos: latLonToVec3(c.y, c.x, 1, new THREE.Vector3()),
      search: [c.n, c.ln, c.adm, c.f].filter(Boolean).map((s) => s.toLowerCase()),
    }));
    this.capitals = j.capitals.map(([name, lon, lat, k0, k1, c, s, pop, z], i) => ({
      i, name, lon, lat, kinds: [k0, k1], country: c, state: s, pop, minZoom: z, pos: latLonToVec3(lat, lon, 1, new THREE.Vector3()),
    }));

    // border arcs = arcs that separate two countries in at least one view (coasts are drawn only around the
    // hovered / selected country, from their own outline geometry)
    const M = this.arcMeta, lines = [];
    this.borderArcs = [];
    for (let a = 0; a < this.arcs.length; a++) {
      const m = 5 * a;
      if (M[m + 4]) continue;
      if ((M[m] >= 0 && M[m + 1] >= 0) || (M[m + 2] >= 0 && M[m + 3] >= 0)) {
        lines.push({ pts: this.arcs[a], id: this.borderArcs.length, z: 0 });
        this.borderArcs.push(a);
      }
    }
    this.borderState = stateTexture(this.borderArcs.length);
    const geo = lineGeometry(lines);
    this.borderGlow = this._mesh(geo, this._mat(0, true, BORDER_COLORS.core, BORDER_COLORS.glow, this.borderState.tex), 4);
    this.borderLine = this._mesh(geo, this._mat(0, false, BORDER_COLORS.core, BORDER_COLORS.glow, this.borderState.tex), 6);

    const fillMat = new THREE.ShaderMaterial({ vertexShader: FILL_VERT, fragmentShader: FILL_FRAG, uniforms: this.fillU, transparent: true, depthWrite: false });
    this.fill = new THREE.Mesh(new THREE.SphereGeometry(1.0008, 160, 80), fillMat);
    this.fill.renderOrder = 1;

    this.selGlowMat = this._mat(2, true, BORDER_COLORS.sel, BORDER_COLORS.selGlow);
    this.selLineMat = this._mat(2, false, BORDER_COLORS.sel, BORDER_COLORS.selGlow);
    this.hovGlowMat = this._mat(3, true, BORDER_COLORS.hover, BORDER_COLORS.hoverGlow);
    this.hovLineMat = this._mat(3, false, BORDER_COLORS.hover, BORDER_COLORS.hoverGlow);
    this.group.add(this.fill, this.borderGlow, this.borderLine);
    this._applyView();
  }

  _buildStates(j) {
    const Q = j.meta.quant;
    this.states = j.states.map(([name, type, c, lon, lat, rad, ml, v, cap], i) => ({
      i, name, type, country: c, lon, lat, radius: rad * DEG, minLabel: ml, views: v, cap, capName: this.capitals[cap]?.name || null,
      pos: latLonToVec3(lat, lon, 1, new THREE.Vector3()), search: name.toLowerCase(),
    }));
    this.statesByCountry = new Map();
    for (const s of this.states) {
      if (!this.statesByCountry.has(s.country)) this.statesByCountry.set(s.country, []);
      this.statesByCountry.get(s.country).push(s);
    }
    this.stateLines = j.lines.map(([enc, c, mz10, mask], i) => ({ pts: decode(enc, Q), id: i, z: mz10 / 10, country: c, mask }));
    this.stateState = stateTexture(this.stateLines.length);
    const geo = lineGeometry(this.stateLines);
    this.stateGlow = this._mesh(geo, this._mat(1, true, BORDER_COLORS.state, BORDER_COLORS.selGlow, this.stateState.tex), 3);
    this.stateLine = this._mesh(geo, this._mat(1, false, BORDER_COLORS.state, BORDER_COLORS.glow, this.stateState.tex), 5);
    this.group.add(this.stateGlow, this.stateLine);
    this._updateStateTex();
  }

  // ------------------------------------------------------------------ view (point of view on disputed borders)
  setView(vi) {
    if (vi === this.view) return;
    this.view = vi;
    if (this.status === 'ok') {
      this._applyView();
      if (this.selected >= 0 && !(this.countries[this.selected].views >> vi & 1)) this.select(-1);
      else this._outline('sel', this.selected);
      this._outline('hov', -1); this.hovered = -1; this.fillU.hovId.value = 0;
    }
  }

  inView(c) { return !!(c && (c.views >> this.view & 1)); }

  _applyView() {
    const M = this.arcMeta, v = this.view, d = this.borderState.data;
    this.borderArcs.forEach((a, k) => { d[k] = M[5 * a + 2 * v] >= 0 && M[5 * a + 2 * v + 1] >= 0 ? 1 : 0; });
    this.borderState.tex.needsUpdate = true;
    this._rasterize();
    this._updateStateTex();
    this.labelsDirty = true;
  }

  _updateStateTex() {
    if (!this.stateState) return;
    const d = this.stateState.data, bit = 1 << this.view;
    for (const l of this.stateLines) d[l.id] = !(l.mask & bit) ? 0 : l.country === this.selected && this.selected >= 0 ? 2 : 1;
    this.stateState.tex.needsUpdate = true;
  }

  /** Coordinates of one ring (list of arc references; ~id = reversed). With splitSeams, returns the pieces
   *  between antimeridian / pole cuts (for drawing); otherwise one closed ring (for filling). */
  _ring(refs, splitSeams) {
    const pieces = [];
    let cur = [];
    for (const ref of refs) {
      const a = ref >= 0 ? ref : ~ref, rev = ref < 0;
      const pts = this.arcs[a];
      if (splitSeams && this.arcMeta[5 * a + 4]) { if (cur.length >= 4) pieces.push(cur); cur = []; continue; }
      const n = pts.length / 2;
      for (let k = 0; k < n; k++) {
        const kk = rev ? n - 1 - k : k;
        if (k === 0 && cur.length) continue; // shared junction point
        cur.push(pts[2 * kk], pts[2 * kk + 1]);
      }
    }
    if (cur.length >= 4) pieces.push(cur);
    return pieces.map((p) => new Float32Array(p));
  }

  _rasterize() {
    const buf = this.idBuf;
    buf.fill(0);
    const rowsX = Array.from({ length: ID_H }, () => []);
    for (const c of this.countries) {
      if (!this.inView(c)) continue;
      const rings = [];
      for (const refs of c.rings[this.view]) rings.push(...this._ring(refs, false));
      rasterize(rings, c.i + 1, buf, rowsX);
    }
    this.idTex.needsUpdate = true;
  }

  /** Country index under a point, or -1 (from the ID map: ~20 km resolution). */
  countryAt(lat, lon) {
    if (this.status !== 'ok') return -1;
    const x = ((Math.floor(((lon + 180) / 360) * ID_W) % ID_W) + ID_W) % ID_W;
    const y = clamp(Math.floor(((90 - lat) / 180) * ID_H), 0, ID_H - 1);
    const o = 2 * (y * ID_W + x);
    return this.idBuf[o] + this.idBuf[o + 1] * 256 - 1;
  }

  // ------------------------------------------------------------------ hover / selection
  _outline(which, ci) {
    const key = which === 'sel' ? 'selMesh' : 'hovMesh';
    if (this[key]) {
      for (const m of this[key]) this.group.remove(m);
      this[key][0].geometry.dispose();
      this[key] = null;
    }
    const c = this.countries[ci];
    if (!c || !this.inView(c)) return;
    const pieces = [];
    for (const refs of c.rings[this.view]) for (const p of this._ring(refs, true)) pieces.push({ pts: p });
    const geo = lineGeometry(pieces, true);
    const [g, l] = which === 'sel' ? [this.selGlowMat, this.selLineMat] : [this.hovGlowMat, this.hovLineMat];
    this[key] = [this._mesh(geo, g, which === 'sel' ? 7 : 8), this._mesh(geo, l, which === 'sel' ? 9 : 10)];
    this.group.add(...this[key]);
  }

  setHover(ci) {
    if (ci === this.hovered) return false;
    this.hovered = ci;
    this.fillU.hovId.value = ci + 1;
    this._outline('hov', ci === this.selected ? -1 : ci);
    return true;
  }

  select(ci) {
    this.selected = ci;
    this.activeState = -1;
    this.fillU.selId.value = ci + 1;
    this.selT = 0; this.u.selT.value = 0;
    this._outline('sel', ci);
    if (ci === this.hovered) this._outline('hov', -1);
    this._updateStateTex();
    this.labelsDirty = true;
  }

  /** Highlight state si's label (picked from the panel or search). */
  setActiveState(si) { this.activeState = si; this.labelsDirty = true; }

  /** Start the draw-on animation, spreading out from the given direction (the centre of the view). */
  playReveal(dir) {
    this.reveal = 0;
    this.u.reveal.value = 0;
    this.u.revealDir.value.copy(dir).normalize();
  }

  get animating() {
    return this.group.visible && (this.reveal < REVEAL_END + 0.8 || this.selected >= 0 || this.selT < 1.2);
  }

  setVisible(v) {
    this.group.visible = v && this.status === 'ok';
    if (!this.group.visible) this._hideLabels();
    else this.labelsDirty = true;
  }

  setResolution(wPx, hPx, pr) { this.u.res.value.set(wPx, hPx); this.u.pr.value = pr; }

  step(dtSec, camDist, camera, heightCss, animate) {
    const u = this.u;
    u.zoom.value = zoomOf(camDist);
    u.kmPerPx.value = ((camDist - 1) * 2 * Math.tan((camera.fov * DEG) / 2) / Math.max(1, heightCss)) * EARTH_KM;
    if (!animate) { this.reveal = 99; this.selT = 99; }
    if (this.reveal < 50) this.reveal += dtSec;
    if (this.selT < 50) this.selT += dtSec;
    u.reveal.value = this.reveal;
    u.selT.value = this.selT;
    if (animate) u.time.value = (u.time.value + dtSec) % 3600;
  }

  // ------------------------------------------------------------------ labels
  _candidates() {
    const v = this.view;
    const out = [];
    for (const c of this.countries) {
      if (!this.inView(c) || !c.name) continue;
      // tiny territories (reefs, small islands) only once zoomed in
      const z = Math.max(c.minLabel - 1.3, c.radius < 1.5 * DEG && !/sovereign|country/i.test(c.type || '') ? 4.6 : 0);
      out.push({ key: 'c' + c.i, type: 'country', item: c, pos: c.pos, z, order: 0 + c.minLabel * 0.1 + c.labelRank * 0.01 });
    }
    for (const k of this.capitals) {
      const kind = k.kinds[v];
      if (kind < 0) continue;
      if (kind === 0) out.push({ key: 'k' + k.i, type: 'cap0', item: k, pos: k.pos, z: Math.min(k.minZoom, 6.5) - 1.6, order: 1 + k.minZoom * 0.05 });
      else out.push({ key: 'k' + k.i, type: 'cap1', item: k, pos: k.pos, z: Math.min(k.minZoom, 7.6) - 0.5, order: 3 + k.minZoom * 0.05 - Math.min(k.pop, 2e7) * 1e-9 });
    }
    for (const s of this.states) {
      if (!(s.views >> v & 1)) continue;
      out.push({ key: 's' + s.i, type: 'state', item: s, pos: s.pos, z: Math.min(s.minLabel, 7.4) - 0.6, order: 2 + s.minLabel * 0.05 });
    }
    out.sort((a, b) => a.order - b.order);
    return out;
  }

  _hideLabels() {
    for (const e of this.active.values()) { e.hidden = true; this.pool.push(e); }
    this.active.clear();
  }

  _labelEl(c) {
    const e = this.pool.pop() || this.labelRoot.appendChild(el('div'));
    e.hidden = false;
    e.removeAttribute('data-cap');
    e.className = `bd-lbl bd-${c.type}`;
    const it = c.item;
    if (c.type === 'cap0' || c.type === 'cap1') {
      e.dataset.cap = String(it.i);
      e.title = `${it.name}: open the forecast`;
      e.innerHTML = c.type === 'cap0' ? `<i class="bd-star">${STAR}</i>` : '<i class="bd-dot"></i>';
      e.append(el('span', { text: it.name }));
    } else {
      e.removeAttribute('title');
      e.textContent = it.name;
    }
    return e;
  }

  /** Place labels for everything in view, most important first, skipping any that would overlap. */
  updateLabels(camera, w, h, camDist, max = 140) {
    if (!this.group.visible) return;
    this.labelsDirty = false;
    if (!this._cands || this._candsView !== this.view || this._candsStates !== this.states.length) {
      this._cands = this._candidates();
      this._candsView = this.view; this._candsStates = this.states.length;
    }
    const z = zoomOf(camDist);
    const cam = this._c.copy(camera.position);
    const camLen = cam.length();
    const v = this._v;
    const boxes = [];
    const next = new Map();
    const sel = this.selected, act = this.activeState;
    const horizon = Math.acos(clamp(1 / camLen, -1, 1)); // angle from the view centre to the visible rim
    const place = (c, force = false) => {
      const p = c.pos;
      const rim = Math.acos(clamp((p.x * cam.x + p.y * cam.y + p.z * cam.z) / camLen, -1, 1)) / horizon; // 0 centre .. 1 rim
      if (rim > 0.86) return;                           // keep the rim of the globe uncluttered
      v.copy(p).project(camera);
      const x = (v.x * 0.5 + 0.5) * w, y = (-v.y * 0.5 + 0.5) * h;
      if (x < -40 || x > w + 40 || y < -20 || y > h + 20) return;
      const it = c.item;
      const hotState = c.type === 'state' && it.i === act;
      const ly = hotState ? y + 20 : y; // the picked state's name sits under its capital, not on top of it
      let bw, bh, bx, by;
      if (c.type === 'country') { const fs = it.i === sel ? 14 : it.labelRank <= 2 ? 12.5 : it.labelRank <= 4 ? 11 : 10; bw = it.name.length * fs * 0.78 + 8; bh = fs + 6; bx = x - bw / 2; by = y - bh / 2; }
      else if (c.type === 'state') { bw = it.name.length * (hotState ? 7.4 : 6.1) + (hotState ? 20 : 6); bh = hotState ? 22 : 15; bx = x - bw / 2; by = ly - bh / 2; }
      else { const r = c.type === 'cap0' ? 9 : 5; bw = r * 2 + 5 + it.name.length * 6.5; bh = Math.max(2 * r, 15); bx = x - r; by = y - bh / 2; }
      if (!force) for (const b of boxes) if (bx < b[2] && bx + bw > b[0] && by < b[3] && by + bh > b[1]) return;
      boxes.push([bx - 3, by - 2, bx + bw + 3, by + bh + 2]);
      let e = this.active.get(c.key);
      if (e) this.active.delete(c.key); else e = this._labelEl(c);
      const hot = (c.type === 'country' && it.i === sel) || (c.type === 'state' && it.i === act) || (c.type !== 'country' && c.type !== 'state' && act >= 0 && this.states[act]?.cap === it.i);
      e.classList.toggle('hot', hot);
      e.style.transform = `translate(${x.toFixed(1)}px, ${ly.toFixed(1)}px)`;
      e.style.opacity = String(clamp((0.86 - rim) / 0.1, 0, 1));
      next.set(c.key, e);
    };
    // the selected country, the picked state and its capital always win their spot
    for (const c of this._cands) {
      const it = c.item;
      if ((c.type === 'country' && it.i === sel) || (c.type === 'state' && it.i === act) || ((c.type === 'cap0' || c.type === 'cap1') && act >= 0 && this.states[act]?.cap === it.i)) place(c, true);
    }
    for (const c of this._cands) {
      if (next.size >= max) break;
      if (z < c.z || next.has(c.key)) continue;
      place(c);
    }
    for (const e of this.active.values()) { e.hidden = true; this.pool.push(e); }
    this.active = next;
  }

  // ------------------------------------------------------------------ search
  /** Countries and states/provinces matching q (instant, no network). */
  search(q, max = 4) {
    if (this.status !== 'ok') return [];
    const s = q.trim().toLowerCase();
    if (s.length < 2) return [];
    const score = (names) => {
      let best = 9;
      for (const n of names) {
        if (n === s) return 0;
        if (n.startsWith(s)) best = Math.min(best, 1);
        else if (n.includes(' ' + s)) best = Math.min(best, 2);
      }
      return best;
    };
    const out = [];
    for (const c of this.countries) {
      if (!this.inView(c) || !c.name) continue;
      const sc = score(c.search);
      if (sc < 9) out.push([sc, 0, c.minLabel, { type: 'country', item: c }]);
    }
    for (const st of this.states) {
      if (!(st.views >> this.view & 1)) continue;
      const sc = score([st.search]);
      if (sc < 9) out.push([sc, 1, st.minLabel, { type: 'state', item: st }]);
    }
    out.sort((a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2]);
    return out.slice(0, max).map((r) => r[3]);
  }
}
