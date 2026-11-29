// Borders & Capitals layer: Natural Earth country borders (two points of view: India's official view and
// the international de facto view) drawn as glowing screen-space ribbons, dashed state/province lines
// that fade in with zoom, country and state ID maps (hover tint, spotlight, picking), traced and pulsing
// outlines around the selected country (gold) and state (cyan), and collision-free labels for countries,
// states and capitals drawn on one canvas.
//
// Smoothness: the files are downloaded, decoded, turned into line geometry and rasterised into ID maps in
// a worker (src/borders.worker.js); labels are painted on a single 2D canvas (not hundreds of HTML
// elements, which the browser would have to repaint and composite on every frame).
import * as THREE from 'three';
import { latLonToVec3, DEG, clamp, el } from './util.js';

const BASE = new URL(import.meta.env.BASE_URL + 'borders/', location.href).href;
const R = 1.0012;                // lines float just above the surface (rivers sit at 1.0015)
const EARTH_KM = 6371;
const TEX_W = 1024;              // width of the per-line state textures
const ID_W = 2048, ID_H = 1024;  // country-ID map (0.18° per pixel)
const REVEAL_END = 2.4;          // seconds until the draw-on animation has reached the far side
const FONT = "'Inter Variable', Inter, system-ui, -apple-system, 'Segoe UI', sans-serif";
export const VIEWS = [
  { key: 'iso', name: 'International (de facto)', short: 'International' },
  { key: 'ind', name: 'India’s official view', short: 'India official' },
];
export const BORDER_COLORS = {
  core: '#f4eeff', glow: '#b07cff', state: '#cfd9ea', sel: '#ffe08a', selGlow: '#ffae2e', hover: '#ffffff', hoverGlow: '#9fd4ff',
  stSel: '#8ff7ff', stSelGlow: '#14d4ea', stHover: '#e6fdff', stHoverGlow: '#5fe0ff',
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
    w = glow > 0.5 ? 6.0 : 1.35; a = 0.92;
  } else if (mode < 1.5) {     // state / province lines: thin, dashed, fade in as you zoom closer
    float mz = min(iInfo.w, 7.6);
    float lod = st > 1.5 ? 1.0 : smoothstep(mz - 1.0, mz - 0.45, zoom);
    w = glow > 0.5 ? (st > 1.5 ? 4.5 : 0.0) : (st > 1.5 ? 1.25 : 0.95);
    a = (st > 1.5 ? 0.9 : 0.6) * lod;
  } else if (mode < 2.5) {     // selected country / state: the outline traces itself, then keeps pulsing
    float f = atB ? iInfo.w : iInfo.z;
    p = clamp((selT * 1.35 - f) / 0.05, 0.0, 1.0);
    flash = p * (1.0 - p) * 4.0;
    w = glow > 0.5 ? 13.0 : 2.3; a = 1.0;
  } else {                     // hovered country / state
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
  if (mode > 1.5 && mode < 2.5) {               // comets running around the selected outline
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

// The tints (selected country gold with the rest of the world dimmed, hovered country, selected state cyan,
// hovered state) are applied inside the Earth shader (src/earth.js, "bd*" uniforms), from two small mask
// textures painted here (R: selected, G: hovered) only where the selection / hover changes: no extra pass.

// ---- worker (download, decode, geometry, ID maps)
let worker = null, seq = 0;
const calls = new Map();
function call(msg) {
  if (!worker) {
    worker = new Worker(new URL('./borders.worker.js', import.meta.url), { type: 'module' });
    worker.onmessage = (e) => {
      const p = calls.get(e.data.id);
      if (!p) return;
      calls.delete(e.data.id);
      if (e.data.error) p.reject(new Error(e.data.error)); else p.resolve(e.data.result);
    };
    worker.onerror = (e) => {
      for (const p of calls.values()) p.reject(new Error(e.message || 'the border worker failed'));
      calls.clear();
      worker = null;
    };
  }
  const id = ++seq;
  return new Promise((resolve, reject) => { calls.set(id, { resolve, reject }); worker.postMessage({ id, ...msg }); });
}

/** InstancedBufferGeometry from ribbon attribute arrays (made by the worker, or by outlineGeometry). */
function geometryFrom(g) {
  const geo = new THREE.InstancedBufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute([0, -1, 0, 0, 1, 0, 1, -1, 0, 1, 1, 0], 3));
  geo.setIndex([0, 2, 1, 2, 3, 1]);
  geo.setAttribute('iPrev', new THREE.InstancedBufferAttribute(g.prev, 3));
  geo.setAttribute('iA', new THREE.InstancedBufferAttribute(g.A, 3));
  geo.setAttribute('iB', new THREE.InstancedBufferAttribute(g.B, 3));
  geo.setAttribute('iNext', new THREE.InstancedBufferAttribute(g.next, 3));
  geo.setAttribute('iInfo', new THREE.InstancedBufferAttribute(g.info, 4));
  geo.instanceCount = g.count;
  return geo;
}

/** Ribbon geometry for an outline (pieces of lon/lat), with the fraction along each piece in z/w (for tracing). */
function outlineGeometry(pieces) {
  let nseg = 0;
  for (const p of pieces) nseg += Math.max(0, p.length / 2 - 1);
  const g = { prev: new Float32Array(nseg * 3), A: new Float32Array(nseg * 3), B: new Float32Array(nseg * 3), next: new Float32Array(nseg * 3), info: new Float32Array(nseg * 4), count: 0 };
  const v = new THREE.Vector3(), pa = new THREE.Vector3(), pb = new THREE.Vector3();
  let s = 0;
  for (const pts of pieces) {
    const n = pts.length / 2;
    if (n < 2) continue;
    const P = new Float32Array(n * 3);
    for (let k = 0; k < n; k++) { latLonToVec3(pts[2 * k + 1], pts[2 * k], R, v); P[3 * k] = v.x; P[3 * k + 1] = v.y; P[3 * k + 2] = v.z; }
    const closed = n > 3 && pts[0] === pts[2 * n - 2] && pts[1] === pts[2 * n - 1];
    const km = new Float32Array(n);
    for (let k = 1; k < n; k++) { pa.fromArray(P, 3 * k - 3); pb.fromArray(P, 3 * k); km[k] = km[k - 1] + pa.angleTo(pb) * EARTH_KM; }
    const total = km[n - 1] || 1;
    for (let k = 0; k < n - 1; k++, s++) {
      const a3 = 3 * k, b3 = 3 * (k + 1);
      for (let c = 0; c < 3; c++) {
        g.A[3 * s + c] = P[a3 + c];
        g.B[3 * s + c] = P[b3 + c];
        g.prev[3 * s + c] = k > 0 ? P[a3 - 3 + c] : closed ? P[3 * (n - 2) + c] : 2 * P[a3 + c] - P[b3 + c];
        g.next[3 * s + c] = k + 2 < n ? P[b3 + 3 + c] : closed ? P[3 + c] : 2 * P[b3 + c] - P[a3 + c];
      }
      g.info.set([km[k], km[k + 1], km[k] / total, km[k + 1] / total], 4 * s);
    }
  }
  g.count = s;
  return geometryFrom(g);
}

function stateTexture(n) {
  const rows = Math.max(1, Math.ceil(n / TEX_W));
  const data = new Uint8Array(TEX_W * rows);
  const tex = new THREE.DataTexture(data, TEX_W, rows, THREE.RedFormat, THREE.UnsignedByteType);
  tex.needsUpdate = true;
  return { data, tex };
}

const STAR = new Path2D('M12 2.8l2.7 5.6 6.1.9-4.4 4.3 1 6.1L12 16.8l-5.4 2.9 1-6.1-4.4-4.3 6.1-.9z');
const arcsOf = (flat, off) => Array.from({ length: off.length - 1 }, (_, a) => flat.subarray(off[a], off[a + 1]));

export class Borders {
  /** markerRoot: element above the globe for the label canvas; earth: the Earth shader's uniforms (tints) */
  constructor(markerRoot, { sunDir, earth, onCapital, mobile = false }) {
    this.group = new THREE.Group();
    this.group.visible = false;
    this.onCapital = onCapital;
    this.status = 'idle';
    this.statesStatus = 'idle';
    this.view = 0;
    this.countries = []; this.capitals = []; this.states = [];
    this.selected = -1; this.hovered = -1; this.stSelected = -1; this.stHovered = -1;
    this.reveal = 99; this.selT = 99; this.stSelT = 99;
    this.labelsDirty = true;
    this.stW = mobile ? 2048 : 4096; this.stH = this.stW / 2; // state-ID map: ~10 km per pixel on computers
    this._v = new THREE.Vector3(); this._c = new THREE.Vector3();
    // labels: one canvas over the globe
    this.canvas = el('canvas', { class: 'bd-canvas', 'aria-hidden': 'true' });
    markerRoot.prepend(this.canvas);
    this.ctx = this.canvas.getContext('2d');
    this.hits = [];            // capital label boxes, for clicks
    this.seen = new Map();     // label key -> time first shown (fade-in)
    this.widths = new Map();   // text width cache
    this.sprites = new Map();  // pre-drawn labels
    this.spriteDpr = 1;
    this.lastDraw = 0;
    this.labelsAnimating = false;
    document.fonts?.ready.then(() => { this.widths.clear(); this.sprites.clear(); this.labelsDirty = true; });
    const C = (h) => new THREE.Color(h);
    this.u = {
      res: { value: new THREE.Vector2(1, 1) }, pr: { value: 1 }, zoom: { value: 3 }, kmPerPx: { value: 10 },
      reveal: { value: 99 }, revealDir: { value: new THREE.Vector3(1, 0, 0) }, selT: { value: 99 }, time: { value: 0 }, sunDir,
    };
    this.stSelTU = { value: 99 };
    // selection / hover masks (R: selected, G: hovered), country and state, at the country-map resolution
    const mask = () => {
      const data = new Uint8Array(ID_W * ID_H * 2);
      const tex = new THREE.DataTexture(data, ID_W, ID_H, THREE.RGFormat, THREE.UnsignedByteType);
      tex.magFilter = tex.minFilter = THREE.LinearFilter;
      tex.wrapS = THREE.RepeatWrapping;
      tex.needsUpdate = true;
      return { data, tex, box: [null, null] };
    };
    this.cMask = mask(); this.sMask = mask();
    this.bboxes = new Map();
    this.shown = { hov: -1, stHov: -1 };   // hovered items actually highlighted (not the selected one again)
    this.eu = earth;
    earth.bdMaskC.value = this.cMask.tex; earth.bdMaskS.value = this.sMask.tex;
    earth.bdCSel.value = C(BORDER_COLORS.sel); earth.bdCHov.value = C(BORDER_COLORS.hover);
    earth.bdCSt.value = C(BORDER_COLORS.stSelGlow); earth.bdCStH.value = C(BORDER_COLORS.stHover);
  }

  /** Earth-shader tint switches and fade-ins for the current selection / hover. */
  _syncEarth() {
    const e = this.eu, on = this.group.visible;
    e.bdSel.value = on && this.selected >= 0 ? clamp(this.selT * 2.5, 0, 1) : 0;
    e.bdHov.value = on && this.shown.hov >= 0 ? 1 : 0;
    e.bdStSel.value = on && this.stSelected >= 0 ? clamp(this.stSelT * 2.5, 0, 1) : 0;
    e.bdStHov.value = on && this.shown.stHov >= 0 ? 1 : 0;
    e.bdStOn.value = e.bdStSel.value > 0 || e.bdStHov.value > 0 ? 1 : 0;
    e.bdOn.value = e.bdSel.value > 0 || e.bdHov.value > 0 || e.bdStOn.value > 0 ? 1 : 0;
    e.bdTime.value = this.u.time.value;
  }

  // ------------------------------------------------------------------ loading (all heavy work in the worker)
  load() {
    if (!this._loading) {
      this.status = 'loading';
      this._loading = call({ op: 'load', kind: 'countries', url: BASE + 'countries.json' })
        .then((res) => { this._build(res); return this._raster('countries'); })
        .then(() => { this.status = 'ok'; })
        .catch((e) => { this.status = 'error'; this.error = e.message; this._loading = null; throw e; });
    }
    return this._loading;
  }

  loadStates() {
    if (!this._statesLoading) {
      this.statesStatus = 'loading';
      this._statesLoading = this.load()
        .then(() => call({ op: 'load', kind: 'states', url: BASE + 'states.json' }))
        .then((res) => { this._buildStates(res); return this._raster('states'); })
        .then(() => { this.statesStatus = 'ok'; this.labelsDirty = true; this.onStates?.(); }) // whoever started the download
        .catch((e) => { this.statesStatus = 'error'; this._statesLoading = null; throw e; });
    }
    return this._statesLoading;
  }

  /** ID map for the current view, rasterised in the worker; swapped in when it arrives. */
  _raster(kind) {
    const view = this.view;
    const [w, h] = kind === 'countries' ? [ID_W, ID_H] : [this.stW, this.stH];
    return call({ op: 'raster', kind, view, w, h }).then((buf) => {
      if (view !== this.view) return; // a newer view was requested meanwhile
      if (kind === 'countries') this.idBuf = buf; else this.stBuf = buf;
      this.bboxes.clear();
      // repaint the masks of whatever is selected / hovered from the new map
      const isC = kind === 'countries';
      this._paintMask(isC, 0, isC ? this.selected : this.stSelected, true);
      this._paintMask(isC, 1, isC ? this.hovered : this.stHovered, true);
    });
  }

  /** Mask-pixel box [x0, x1, y0, y1] around a country / state (the whole width if it crosses the antimeridian). */
  _bbox(isC, idx) {
    const key = (isC ? 'c' : 's') + idx;
    let b = this.bboxes.get(key);
    if (b) return b;
    const arcs = isC ? this.arcs : this.stArcs;
    const rings = isC ? this.countries[idx]?.rings[this.view] : this.states[idx]?.rings;
    let lo0 = 180, lo1 = -180, la0 = 90, la1 = -90;
    for (const refs of rings || []) for (const ref of refs) {
      const pts = arcs[ref >= 0 ? ref : ~ref];
      for (let k = 0; k < pts.length; k += 2) {
        if (pts[k] < lo0) lo0 = pts[k]; if (pts[k] > lo1) lo1 = pts[k];
        if (pts[k + 1] < la0) la0 = pts[k + 1]; if (pts[k + 1] > la1) la1 = pts[k + 1];
      }
    }
    if (lo1 < lo0) return null;
    const x = (lo) => Math.floor(((lo + 180) / 360) * ID_W), y = (la) => Math.floor(((90 - la) / 180) * ID_H);
    b = lo1 - lo0 > 300 ? [0, ID_W - 1, 0, 0] : [Math.max(0, x(lo0) - 2), Math.min(ID_W - 1, x(lo1) + 2), 0, 0];
    b[2] = Math.max(0, y(la1) - 2); b[3] = Math.min(ID_H - 1, y(la0) + 2);
    this.bboxes.set(key, b);
    return b;
  }

  /** Paint mask channel ch (0 selected, 1 hovered) for country / state idx: clear where the previous one
   *  was, then mark this one's pixels (states: share of the 2x2 state-map pixels under each mask pixel). */
  _paintMask(isC, ch, idx, force = false) {
    const m = isC ? this.cMask : this.sMask;
    const buf = isC ? this.idBuf : this.stBuf;
    const prev = m.box[ch];
    if (prev) for (let y = prev[2]; y <= prev[3]; y++) for (let x = prev[0], o = 2 * (y * ID_W + x) + ch; x <= prev[1]; x++, o += 2) m.data[o] = 0;
    m.box[ch] = null;
    if (idx >= 0 && buf) {
      const b = this._bbox(isC, idx);
      if (b) {
        const id = idx + 1, lo = id & 255, hi = id >> 8;
        if (isC) {
          for (let y = b[2]; y <= b[3]; y++) {
            for (let x = b[0], o = 2 * (y * ID_W + x); x <= b[1]; x++, o += 2) m.data[o + ch] = buf[o] === lo && buf[o + 1] === hi ? 255 : 0;
          }
        } else {
          const SW = this.stW, sx = SW / ID_W;
          for (let y = b[2]; y <= b[3]; y++) {
            for (let x = b[0], o = 2 * (y * ID_W + x); x <= b[1]; x++, o += 2) {
              let n = 0;
              for (let dy = 0; dy < sx; dy++) for (let dx = 0, q = 2 * ((y * sx + dy) * SW + x * sx); dx < sx; dx++, q += 2) if (buf[q] === lo && buf[q + 1] === hi) n++;
              m.data[o + ch] = Math.round((255 * n) / (sx * sx));
            }
          }
        }
        m.box[ch] = b;
      }
    }
    if (prev || m.box[ch] || force) m.tex.needsUpdate = true;
  }

  _mat(mode, glow, core, glowCol, stateTex, over = {}) {
    const C = (h) => new THREE.Color(h);
    const uniforms = {
      ...this.u, mode: { value: mode }, glow: { value: glow ? 1 : 0 }, stateTex: { value: stateTex || null },
      cCore: { value: C(core) }, cGlow: { value: C(glowCol) }, ...over,
    };
    return new THREE.ShaderMaterial({ vertexShader: VERT, fragmentShader: FRAG, uniforms, transparent: true, depthTest: false, depthWrite: false });
  }

  _mesh(geo, mat, order) {
    const m = new THREE.Mesh(geo, mat);
    m.frustumCulled = false;
    m.renderOrder = order;
    return m;
  }

  _build({ json: j, flat, off, geo, lineArcs }) {
    this.arcs = arcsOf(flat, off);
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
    this.borderArcs = lineArcs;
    this.borderState = stateTexture(lineArcs.length);
    const g = geometryFrom(geo);
    this.borderGlow = this._mesh(g, this._mat(0, true, BORDER_COLORS.core, BORDER_COLORS.glow, this.borderState.tex), 4);
    this.borderLine = this._mesh(g, this._mat(0, false, BORDER_COLORS.core, BORDER_COLORS.glow, this.borderState.tex), 6);

    const st = { selT: this.stSelTU };
    this.mats = {
      sel: [this._mat(2, true, BORDER_COLORS.sel, BORDER_COLORS.selGlow), this._mat(2, false, BORDER_COLORS.sel, BORDER_COLORS.selGlow)],
      hov: [this._mat(3, true, BORDER_COLORS.hover, BORDER_COLORS.hoverGlow), this._mat(3, false, BORDER_COLORS.hover, BORDER_COLORS.hoverGlow)],
      stSel: [this._mat(2, true, BORDER_COLORS.stSel, BORDER_COLORS.stSelGlow, null, st), this._mat(2, false, BORDER_COLORS.stSel, BORDER_COLORS.stSelGlow, null, st)],
      stHov: [this._mat(3, true, BORDER_COLORS.stHover, BORDER_COLORS.stHoverGlow), this._mat(3, false, BORDER_COLORS.stHover, BORDER_COLORS.stHoverGlow)],
    };
    this.group.add(this.borderGlow, this.borderLine);
    this._applyBorderTex();
  }

  _buildStates({ json: j, flat, off, geo, lineArcs }) {
    this.stArcs = arcsOf(flat, off);
    this.stArcMeta = j.arcMeta;
    const [name, type, country, lon, lat, rad, ml, views, cap, area, pop, popYear, wiki, iso, rings] = j.cols;
    this.states = name.map((n, i) => ({
      i, name: n, type: j.types[type[i]], country: country[i], lon: lon[i], lat: lat[i], radius: rad[i] * DEG, minLabel: ml[i],
      views: views[i], cap: cap[i], capName: this.capitals[cap[i]]?.name || null, area: area[i], pop: pop[i], popYear: popYear[i],
      wiki: wiki[i] === 1 ? n : wiki[i], iso: iso[i], rings: rings[i], neighbours: [],
      pos: latLonToVec3(lat[i], lon[i], 1, new THREE.Vector3()), search: n.toLowerCase(),
    }));
    // neighbours: states that share an arc
    const M = this.stArcMeta;
    for (let a = 0; a < M.length; a += 4) {
      const sa = M[a], sb = M[a + 1];
      if (sa < 0 || sb < 0) continue;
      if (!this.states[sa].neighbours.includes(sb)) this.states[sa].neighbours.push(sb);
      if (!this.states[sb].neighbours.includes(sa)) this.states[sb].neighbours.push(sa);
    }
    this.statesByCountry = new Map();
    for (const s of this.states) {
      if (!this.statesByCountry.has(s.country)) this.statesByCountry.set(s.country, []);
      this.statesByCountry.get(s.country).push(s);
    }
    this.stLineArcs = lineArcs;
    this.stateState = stateTexture(lineArcs.length);
    const g = geometryFrom(geo);
    this.stateGlow = this._mesh(g, this._mat(1, true, BORDER_COLORS.state, BORDER_COLORS.selGlow, this.stateState.tex), 3);
    this.stateLine = this._mesh(g, this._mat(1, false, BORDER_COLORS.state, BORDER_COLORS.glow, this.stateState.tex), 5);
    this.group.add(this.stateGlow, this.stateLine);
    this._updateStateTex();
  }

  // ------------------------------------------------------------------ view (point of view on disputed borders)
  setView(vi) {
    if (vi === this.view) return;
    this.view = vi;
    if (this.status !== 'ok') return;
    this._applyBorderTex();
    this._updateStateTex();
    this._raster('countries');
    if (this.statesStatus === 'ok') this._raster('states');
    if (this.selected >= 0 && !this.inView(this.countries[this.selected])) this.select(-1);
    else this._outline('sel', this.selected);
    if (this.stSelected >= 0 && !(this.states[this.stSelected].views >> vi & 1)) this.selectState(-1);
    this.setHover(-1); this.setStateHover(-1);
    this.labelsDirty = true;
  }

  inView(c) { return !!(c && (c.views >> this.view & 1)); }
  stateInView(s) { return !!(s && (s.views >> this.view & 1)); }

  _applyBorderTex() {
    const M = this.arcMeta, v = this.view, d = this.borderState.data;
    this.borderArcs.forEach((a, k) => { d[k] = M[5 * a + 2 * v] >= 0 && M[5 * a + 2 * v + 1] >= 0 ? 1 : 0; });
    this.borderState.tex.needsUpdate = true;
  }

  _updateStateTex() {
    if (!this.stateState) return;
    const d = this.stateState.data, bit = 1 << this.view, M = this.stArcMeta, st = this.states;
    this.stLineArcs.forEach((a, k) => {
      const sa = st[M[4 * a]], sb = st[M[4 * a + 1]];
      d[k] = !(sa.views & sb.views & bit) ? 0 : sa.country === this.selected && this.selected >= 0 ? 2 : 1;
    });
    this.stateState.tex.needsUpdate = true;
  }

  /** Pieces of an outline between antimeridian / pole cuts (for drawing). */
  _pieces(arcs, seam, rings) {
    const out = [];
    for (const refs of rings) {
      let cur = [];
      for (const ref of refs) {
        const a = ref >= 0 ? ref : ~ref, rev = ref < 0, pts = arcs[a], n = pts.length / 2;
        if (seam(a)) { if (cur.length >= 4) out.push(cur); cur = []; continue; }
        for (let k = 0; k < n; k++) {
          if (k === 0 && cur.length) continue; // shared junction point
          const kk = rev ? n - 1 - k : k;
          cur.push(pts[2 * kk], pts[2 * kk + 1]);
        }
      }
      if (cur.length >= 4) out.push(cur);
    }
    return out;
  }

  /** Country (or state) index under a point, or -1, from the ID maps. */
  countryAt(lat, lon) { return this.idBuf ? this._idAt(this.idBuf, ID_W, ID_H, lat, lon) : -1; }
  stateAt(lat, lon) { return this.stBuf && this.statesStatus === 'ok' ? this._idAt(this.stBuf, this.stW, this.stH, lat, lon) : -1; }
  _idAt(buf, W, H, lat, lon) {
    const x = ((Math.floor(((lon + 180) / 360) * W) % W) + W) % W;
    const y = clamp(Math.floor(((90 - lat) / 180) * H), 0, H - 1);
    const o = 2 * (y * W + x);
    return buf[o] + buf[o + 1] * 256 - 1;
  }

  // ------------------------------------------------------------------ hover / selection
  _outline(which, idx) {
    if (this[which + 'Mesh']) {
      for (const m of this[which + 'Mesh']) this.group.remove(m);
      this[which + 'Mesh'][0].geometry.dispose();
      this[which + 'Mesh'] = null;
    }
    let pieces = null;
    if (which === 'sel' || which === 'hov') {
      const c = this.countries[idx];
      if (c && this.inView(c)) pieces = this._pieces(this.arcs, (a) => this.arcMeta[5 * a + 4], c.rings[this.view]);
    } else {
      const s = this.states[idx];
      if (s && this.stateInView(s)) pieces = this._pieces(this.stArcs, (a) => this.stArcMeta[4 * a + 3], s.rings);
    }
    if (!pieces?.length) { this._syncEarth(); return; }
    const geo = outlineGeometry(pieces);
    const order = { sel: 7, hov: 8, stSel: 9, stHov: 10 }[which];
    const [g, l] = this.mats[which];
    this[which + 'Mesh'] = [this._mesh(geo, g, order), this._mesh(geo, l, order + 4)];
    this.group.add(...this[which + 'Mesh']);
    this._syncEarth();
  }

  setHover(ci) {
    if (ci === this.hovered || this.status !== 'ok') return false;
    this.hovered = ci;
    const shown = ci === this.selected ? -1 : ci; // the selected one is already highlighted
    this.shown.hov = shown;
    this._paintMask(true, 1, shown);
    this._outline('hov', shown);
    return true;
  }

  setStateHover(si) {
    if (si === this.stHovered || this.status !== 'ok') return false;
    this.stHovered = si;
    const shown = si === this.stSelected ? -1 : si;
    this.shown.stHov = shown;
    this._paintMask(false, 1, shown);
    this._outline('stHov', shown);
    return true;
  }

  select(ci) {
    if (this.status !== 'ok') return;
    this.selected = ci;
    this.selT = 0; this.u.selT.value = 0;
    this._paintMask(true, 0, ci);
    this._outline('sel', ci);
    if (ci === this.hovered) { this.shown.hov = -1; this._paintMask(true, 1, -1); this._outline('hov', -1); }
    if (this.stSelected >= 0 && this.states[this.stSelected]?.country !== ci) this.selectState(-1);
    this._updateStateTex();
    this.labelsDirty = true;
  }

  selectState(si) {
    if (this.status !== 'ok') return;
    this.stSelected = si;
    this.stSelT = 0; this.stSelTU.value = 0;
    this._paintMask(false, 0, si);
    this._outline('stSel', si);
    if (si === this.stHovered) { this.shown.stHov = -1; this._paintMask(false, 1, -1); this._outline('stHov', -1); }
    this.labelsDirty = true;
  }

  /** Start the draw-on animation, spreading out from the given direction (the centre of the view). */
  playReveal(dir) {
    this.reveal = 0;
    this.u.reveal.value = 0;
    this.u.revealDir.value.copy(dir).normalize();
  }

  /** The WebGL scene needs redrawing every frame (draw-on, tracing, pulsing outlines). */
  get animating() {
    return this.group.visible && (this.reveal < REVEAL_END + 0.8 || this.selected >= 0 || this.stSelected >= 0 || this.selT < 1.2);
  }

  /** Only the gentle pulsing of a selected outline is animating (no draw-on or tracing in progress):
   *  30 frames a second are plenty for that, so the GPU can rest in between. */
  get pulseOnly() {
    return this.reveal >= REVEAL_END + 0.8 && this.selT >= 1.2 && this.stSelT >= 1.2;
  }

  setVisible(v) {
    this.group.visible = v && this.status === 'ok';
    this._syncEarth();
    this.labelsDirty = true;
    if (!this.group.visible) this._clearLabels();
  }

  setResolution(wPx, hPx, pr) { this.u.res.value.set(wPx, hPx); this.u.pr.value = pr; }

  step(dtSec, camDist, camera, heightCss, animate) {
    const u = this.u;
    u.zoom.value = zoomOf(camDist);
    u.kmPerPx.value = ((camDist - 1) * 2 * Math.tan((camera.fov * DEG) / 2) / Math.max(1, heightCss)) * EARTH_KM;
    if (!animate) { this.reveal = 99; this.selT = 99; this.stSelT = 99; }
    if (this.reveal < 50) this.reveal += dtSec;
    if (this.selT < 50) this.selT += dtSec;
    if (this.stSelT < 50) this.stSelT += dtSec;
    u.reveal.value = this.reveal;
    u.selT.value = this.selT;
    this.stSelTU.value = this.stSelT;
    if (animate) u.time.value = (u.time.value + dtSec) % 3600;
    this._syncEarth();
  }

  // ------------------------------------------------------------------ labels (one canvas)
  _candidates() {
    const v = this.view;
    const out = [];
    for (const c of this.countries) {
      if (!this.inView(c) || !c.name) continue;
      // tiny territories (reefs, small islands) only once zoomed in
      const z = Math.max(c.minLabel - 1.3, c.radius < 1.5 * DEG && !/sovereign|country/i.test(c.type || '') ? 4.6 : 0);
      out.push({ key: 'c' + c.i, type: 'country', item: c, pos: c.pos, z, order: c.minLabel * 0.1 + c.labelRank * 0.01, text: c.name.toUpperCase() });
    }
    for (const k of this.capitals) {
      const kind = k.kinds[v];
      if (kind < 0) continue;
      if (kind === 0) out.push({ key: 'k' + k.i, type: 'cap0', item: k, pos: k.pos, z: Math.min(k.minZoom, 6.5) - 1.6, order: 1 + k.minZoom * 0.05, text: k.name });
      else out.push({ key: 'k' + k.i, type: 'cap1', item: k, pos: k.pos, z: Math.min(k.minZoom, 7.6) - 0.5, order: 3 + k.minZoom * 0.05 - Math.min(k.pop, 2e7) * 1e-9, text: k.name });
    }
    for (const s of this.states) {
      if (!this.stateInView(s)) continue;
      out.push({ key: 's' + s.i, type: 'state', item: s, pos: s.pos, z: Math.min(s.minLabel, 7.4) - 0.6, order: 2 + s.minLabel * 0.05, text: s.name });
    }
    out.sort((a, b) => a.order - b.order);
    return out;
  }

  _font(type, hot) {
    if (type === 'country') return { font: `600 ${hot ? 14 : 11}px ${FONT}`, ls: hot ? 2.2 : 1.8 };
    if (type === 'state') return hot ? { font: `600 12.5px ${FONT}`, ls: 0 } : { font: `italic 400 10.5px ${FONT}`, ls: 0.3 };
    return { font: `${type === 'cap0' ? 500 : 400} ${type === 'cap0' ? 11.5 : 10.5}px ${FONT}`, ls: 0 };
  }

  _width(text, f) {
    const key = f.font + f.ls + text;
    let w = this.widths.get(key);
    if (w === undefined) {
      const ctx = this.ctx;
      ctx.font = f.font;
      if ('letterSpacing' in ctx) ctx.letterSpacing = `${f.ls}px`;
      w = ctx.measureText(text).width + ('letterSpacing' in ctx ? 0 : text.length * f.ls);
      this.widths.set(key, w);
    }
    return w;
  }

  /** A label drawn once into its own small canvas (halo, glow, star / dot, pill): {img, ox, oy, w, h} where
   *  (ox, oy) is the anchor point inside it, in CSS pixels. Stamping these is much cheaper than drawing text. */
  _sprite(c, f, hot, dpr) {
    const key = `${c.type}|${hot ? 1 : 0}|${c.text}`;
    let s = this.sprites.get(key);
    if (s) return s;
    const tw = this._width(c.text, f);
    const pad = hot ? 14 : 4;
    let w, h, ox, oy;
    if (c.type === 'country' || c.type === 'state') {
      const pill = hot && c.type === 'state';
      w = tw + (pill ? 20 : 6) + 2 * pad; h = (pill ? 22 : 16) + 2 * pad; ox = w / 2; oy = h / 2;
    } else {
      const r = c.type === 'cap0' ? 9 : 5;
      w = r * 2 + 6 + tw + 2 * pad; h = Math.max(2 * r, 16) + 2 * pad; ox = r + pad; oy = h / 2;
    }
    const img = document.createElement('canvas');
    img.width = Math.ceil(w * dpr); img.height = Math.ceil(h * dpr);
    const g = img.getContext('2d');
    g.scale(dpr, dpr);
    g.font = f.font;
    if ('letterSpacing' in g) g.letterSpacing = `${f.ls}px`;
    g.textBaseline = 'middle';
    g.lineJoin = 'round';
    const x = ox, y = oy;
    if (c.type === 'country') {
      g.textAlign = 'center';
      g.lineWidth = 3; g.strokeStyle = 'rgba(0,0,0,.62)'; g.strokeText(c.text, x, y);
      if (hot) { g.shadowColor = 'rgba(255,174,46,.8)'; g.shadowBlur = 12; }
      g.fillStyle = hot ? BORDER_COLORS.sel : 'rgba(244,238,255,.92)';
      g.fillText(c.text, x, y);
    } else if (c.type === 'state') {
      g.textAlign = 'center';
      if (hot) {
        const bw = tw + 20, bh = 22;
        g.beginPath();
        if (g.roundRect) g.roundRect(x - bw / 2, y - bh / 2, bw, bh, 11); else g.rect(x - bw / 2, y - bh / 2, bw, bh);
        g.fillStyle = 'rgba(8,10,14,.82)'; g.fill();
        g.shadowColor = BORDER_COLORS.stSelGlow; g.shadowBlur = 12;
        g.strokeStyle = 'rgba(143,247,255,.75)'; g.lineWidth = 1.2; g.stroke();
        g.shadowBlur = 0;
        g.fillStyle = BORDER_COLORS.stSel;
      } else {
        g.lineWidth = 3; g.strokeStyle = 'rgba(0,0,0,.7)'; g.strokeText(c.text, x, y);
        g.fillStyle = 'rgba(222,230,243,.92)';
      }
      g.fillText(c.text, x, y);
    } else {
      const big = c.type === 'cap0';
      if (big) {
        g.save();
        g.translate(x - 7.5, y - 7.5); g.scale(15 / 24, 15 / 24);
        g.shadowColor = hot ? BORDER_COLORS.stSelGlow : 'rgba(255,174,46,.9)'; g.shadowBlur = 6;
        g.fillStyle = hot ? BORDER_COLORS.stSel : BORDER_COLORS.sel; g.fill(STAR);
        g.shadowBlur = 0; g.lineWidth = 1.6; g.strokeStyle = '#7a4b00'; g.stroke(STAR);
        g.restore();
      } else {
        g.beginPath(); g.arc(x, y, 3.5, 0, Math.PI * 2);
        if (hot) { g.shadowColor = BORDER_COLORS.stSelGlow; g.shadowBlur = 10; }
        g.fillStyle = hot ? BORDER_COLORS.stSel : '#fff'; g.fill();
        g.shadowBlur = 0; g.lineWidth = 1.5; g.strokeStyle = 'rgba(8,10,14,.85)'; g.stroke();
      }
      const tx = x + (big ? 13 : 8);
      g.textAlign = 'left';
      g.lineWidth = 3; g.strokeStyle = 'rgba(0,0,0,.7)'; g.strokeText(c.text, tx, y);
      g.fillStyle = hot ? BORDER_COLORS.stSel : big ? '#f3f5f8' : 'rgba(233,237,242,.92)';
      g.fillText(c.text, tx, y);
    }
    s = { img, ox, oy, w, h };
    this.sprites.set(key, s);
    return s;
  }

  _clearLabels() {
    const c = this.canvas;
    this.ctx.setTransform(1, 0, 0, 1, 0, 0);
    this.ctx.clearRect(0, 0, c.width, c.height);
    c.placed = [];
    this.hits = [];
    this.seen.clear();
    this.labelsAnimating = false;
  }

  /** Clickable capital under a screen point (CSS px), or null. */
  capitalAt(x, y) {
    if (!this.group.visible) return null;
    for (const h of this.hits) if (x >= h[0] && x <= h[2] && y >= h[1] && y <= h[3]) return h[4];
    return null;
  }

  /** Place and paint labels for everything in view, most important first, skipping any that would overlap. */
  updateLabels(camera, w, h, camDist, max = 140, now = performance.now(), animate = true) {
    this.labelsDirty = false;
    this.lastDraw = now;
    const cv = this.canvas, ctx = this.ctx;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    if (cv.width !== Math.round(w * dpr) || cv.height !== Math.round(h * dpr)) { cv.width = Math.round(w * dpr); cv.height = Math.round(h * dpr); }
    if (!this.group.visible) { this._clearLabels(); return; }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    if (!this._cands || this._candsView !== this.view || this._candsStates !== this.states.length) {
      this._cands = this._candidates();
      this._candsView = this.view; this._candsStates = this.states.length;
    }
    const z = zoomOf(camDist);
    const cam = this._c.copy(camera.position);
    const camLen = cam.length();
    const horizon = Math.acos(clamp(1 / camLen, -1, 1)); // angle from the view centre to the visible rim
    const cosLimit = Math.cos(0.86 * horizon);           // quick reject before any trigonometry
    const v = this._v;
    const boxes = [], placed = [];
    const sel = this.selected, act = this.stSelected;
    const actCap = act >= 0 ? this.states[act]?.cap : -1;
    const isHot = (c) => (c.type === 'country' && c.item.i === sel) || (c.type === 'state' && c.item.i === act) || ((c.type === 'cap0' || c.type === 'cap1') && c.item.i === actCap);
    const place = (c, force) => {
      const p = c.pos;
      const cosA = (p.x * cam.x + p.y * cam.y + p.z * cam.z) / camLen;
      if (cosA < cosLimit) return;                              // behind, or near the rim (kept uncluttered)
      const rim = Math.acos(clamp(cosA, -1, 1)) / horizon;      // 0 centre .. 1 rim
      v.copy(p).project(camera);
      const x = (v.x * 0.5 + 0.5) * w, y = (-v.y * 0.5 + 0.5) * h;
      if (x < -40 || x > w + 40 || y < -20 || y > h + 20) return;
      const hot = isHot(c);
      const f = this._font(c.type, hot);
      const tw = this._width(c.text, f);
      let bx, by, bw, bh, ly = y;
      if (c.type === 'country') { bw = tw + 8; bh = hot ? 20 : 17; bx = x - bw / 2; by = y - bh / 2; }
      else if (c.type === 'state') { if (hot) ly = y + 20; bw = tw + (hot ? 20 : 6); bh = hot ? 22 : 15; bx = x - bw / 2; by = ly - bh / 2; }
      else { const r = c.type === 'cap0' ? 9 : 5; bw = r * 2 + 5 + tw; bh = Math.max(2 * r, 15); bx = x - r; by = y - bh / 2; }
      if (!force) for (const b of boxes) if (bx < b[2] && bx + bw > b[0] && by < b[3] && by + bh > b[1]) return;
      boxes.push([bx - 3, by - 2, bx + bw + 3, by + bh + 2]);
      placed.push({ c, x, y: ly, f, tw, hot, box: [bx, by, bx + bw, by + bh], alpha: clamp((0.86 - rim) / 0.1, 0, 1) });
    };
    // the selected country, the selected state and its capital always win their spot
    for (const c of this._cands) if (isHot(c)) place(c, true);
    for (const c of this._cands) {
      if (placed.length >= max) break;
      if (z < c.z || isHot(c)) continue;
      place(c, false);
    }

    // paint: each label is a cached sprite (text + halo + glow drawn once), stamped every frame; star rings
    // pulse; new labels fade in
    if (dpr !== this.spriteDpr || this.sprites.size > 1500) { this.sprites.clear(); this.spriteDpr = dpr; }
    const seen = new Map();
    let fading = false, pulsing = false;
    this.hits = [];
    for (const p of placed) {
      const { c, x, y, hot } = p;
      const t0 = this.seen.get(c.key) ?? now;
      seen.set(c.key, t0);
      const fadeIn = animate ? clamp((now - t0) / 350, 0, 1) : 1;
      if (fadeIn < 1) fading = true;
      ctx.globalAlpha = p.alpha * fadeIn;
      if (c.type === 'cap0' && animate) {                       // two expanding rings, half a cycle apart
        pulsing = true;
        ctx.lineWidth = 1.5;
        for (const off of [0, 0.5]) {
          const ph = ((now / 2600) + off) % 1;
          ctx.beginPath(); ctx.arc(x, y, 4 + 13 * ph, 0, Math.PI * 2);
          ctx.strokeStyle = `rgba(255,207,90,${(0.85 * (1 - ph)).toFixed(3)})`; ctx.stroke();
        }
      }
      const s = this._sprite(c, p.f, hot, dpr);
      ctx.drawImage(s.img, x - s.ox, y - s.oy, s.w, s.h);
      if (c.type === 'cap0' || c.type === 'cap1') this.hits.push([...p.box, c.item]);
    }
    ctx.globalAlpha = 1;
    this.seen = seen;
    cv.placed = placed.map((p) => ({ type: p.c.type, text: p.c.text, x: p.x, y: p.y, hot: p.hot })); // for the browser tests
    this.labelsAnimating = fading || pulsing;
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
      if (!this.stateInView(st)) continue;
      const sc = score([st.search]);
      if (sc < 9) out.push([sc, 1, st.minLabel, { type: 'state', item: st }]);
    }
    out.sort((a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2]);
    return out.slice(0, max).map((r) => r[3]);
  }
}
