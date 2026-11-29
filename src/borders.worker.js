// Background worker for the Borders layer: downloads and unpacks the border files and does all the heavy
// lifting off the main thread, so the globe never stutters:
//   - decodes the shared arcs (adding points along long straight pieces, e.g. the 49th parallel),
//   - builds the instanced ribbon geometry for the lines that are always drawn,
//   - rasterises the country / state ID maps (used for hover, clicks and the tint) for a point of view.
// Messages in:  {id, op: 'load', kind: 'countries'|'states', url}  |  {id, op: 'raster', kind, view, w, h, visible?}
// Messages out: {id, result} | {id, error}
import { fetchRetry } from './util.js';

const R = 1.0012;          // lines float just above the surface
const EARTH_KM = 6371;
const DEG = Math.PI / 180;
const store = {};          // kind -> {arcs: Float32Array[], json}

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

/** Instanced ribbon attributes for polylines [{pts, id, z}] (same layout as lineGeometry in borders.js). */
function ribbons(lines) {
  let nseg = 0;
  for (const l of lines) nseg += Math.max(0, l.pts.length / 2 - 1);
  const prev = new Float32Array(nseg * 3), A = new Float32Array(nseg * 3), B = new Float32Array(nseg * 3), next = new Float32Array(nseg * 3);
  const info = new Float32Array(nseg * 4);
  let s = 0;
  for (const l of lines) {
    const n = l.pts.length / 2;
    if (n < 2) continue;
    const P = new Float32Array(n * 3);
    for (let k = 0; k < n; k++) {
      const la = l.pts[2 * k + 1] * DEG, lo = l.pts[2 * k] * DEG, c = Math.cos(la);
      P[3 * k] = R * c * Math.cos(lo); P[3 * k + 1] = R * Math.sin(la); P[3 * k + 2] = -R * c * Math.sin(lo);
    }
    const closed = n > 3 && l.pts[0] === l.pts[2 * n - 2] && l.pts[1] === l.pts[2 * n - 1];
    let km = 0;
    for (let k = 0; k < n - 1; k++, s++) {
      const a3 = 3 * k, b3 = 3 * (k + 1);
      for (let c = 0; c < 3; c++) {
        A[3 * s + c] = P[a3 + c];
        B[3 * s + c] = P[b3 + c];
        prev[3 * s + c] = k > 0 ? P[a3 - 3 + c] : closed ? P[3 * (n - 2) + c] : 2 * P[a3 + c] - P[b3 + c];
        next[3 * s + c] = k + 2 < n ? P[b3 + 3 + c] : closed ? P[3 + c] : 2 * P[b3 + c] - P[a3 + c];
      }
      const dot = (P[a3] * P[b3] + P[a3 + 1] * P[b3 + 1] + P[a3 + 2] * P[b3 + 2]) / (R * R);
      const d = Math.acos(Math.min(1, Math.max(-1, dot))) * EARTH_KM;
      info[4 * s] = km; info[4 * s + 1] = km + d; info[4 * s + 2] = l.id; info[4 * s + 3] = l.z ?? 0;
      km += d;
    }
  }
  return { prev, A, B, next, info, count: s };
}

/** One closed ring (lon/lat) from arc references (~id = reversed). */
function ring(arcs, refs) {
  const out = [];
  for (const ref of refs) {
    const a = ref >= 0 ? ref : ~ref, rev = ref < 0, pts = arcs[a], n = pts.length / 2;
    for (let k = 0; k < n; k++) {
      if (k === 0 && out.length) continue;
      const kk = rev ? n - 1 - k : k;
      out.push(pts[2 * kk], pts[2 * kk + 1]);
    }
  }
  return out;
}

/** Even-odd scanline fill of one feature's rings into an RG8 ID map (no anti-aliasing: exact IDs). */
function rasterize(rings, id, buf, W, H, rowsX) {
  const sx = W / 360, sy = H / 180;
  let r0 = H, r1 = -1;
  for (const rg of rings) {
    const n = rg.length / 2;
    for (let k = 0; k < n - 1; k++) {
      const x1 = (rg[2 * k] + 180) * sx, y1 = (90 - rg[2 * k + 1]) * sy;
      const x2 = (rg[2 * k + 2] + 180) * sx, y2 = (90 - rg[2 * k + 3]) * sy;
      if (y1 === y2) continue;
      const lo = Math.max(0, Math.ceil(Math.min(y1, y2) - 0.5)), hi = Math.min(H - 1, Math.ceil(Math.max(y1, y2) - 0.5) - 1);
      for (let r = lo; r <= hi; r++) rowsX[r].push(x1 + ((r + 0.5 - y1) / (y2 - y1)) * (x2 - x1));
      if (lo < r0) r0 = lo;
      if (hi > r1) r1 = hi;
    }
  }
  const lo8 = id & 255, hi8 = id >> 8;
  for (let r = r0; r <= r1; r++) {
    const xs = rowsX[r];
    if (xs.length >= 2) {
      xs.sort((a, b) => a - b);
      for (let k = 0; k + 1 < xs.length; k += 2) {
        const a = Math.max(0, Math.ceil(xs[k] - 0.5)), b = Math.min(W - 1, Math.ceil(xs[k + 1] - 0.5) - 1);
        for (let x = a, o = 2 * (r * W + a); x <= b; x++, o += 2) { buf[o] = lo8; buf[o + 1] = hi8; }
      }
    }
    xs.length = 0;
  }
}

async function load(kind, url) {
  const j = await fetchRetry(url);
  const Q = j.meta.quant;
  const arcs = j.arcs.map((e) => decode(e, Q));
  store[kind] = { arcs, j };
  const M = j.arcMeta;
  const lines = [], lineArcs = [];
  if (kind === 'countries') {
    // always-drawn lines: arcs that separate two countries in at least one point of view
    for (let a = 0; a < arcs.length; a++) {
      const m = 5 * a;
      if (!M[m + 4] && ((M[m] >= 0 && M[m + 1] >= 0) || (M[m + 2] >= 0 && M[m + 3] >= 0))) { lines.push({ pts: arcs[a], id: lineArcs.length, z: 0 }); lineArcs.push(a); }
    }
  } else {
    // dashed state lines: arcs between two states of the same country
    const country = j.cols[2];
    for (let a = 0; a < arcs.length; a++) {
      const m = 4 * a, sa = M[m], sb = M[m + 1];
      if (sa >= 0 && sb >= 0 && country[sa] === country[sb] && !M[m + 3]) { lines.push({ pts: arcs[a], id: lineArcs.length, z: M[m + 2] / 10 }); lineArcs.push(a); }
    }
  }
  const geo = ribbons(lines);
  // arcs as one flat buffer (+ offsets) for the main thread, which draws the outline of a selected feature
  let total = 0;
  for (const a of arcs) total += a.length;
  const flat = new Float32Array(total), off = new Uint32Array(arcs.length + 1);
  for (let a = 0, o = 0; a < arcs.length; a++) { flat.set(arcs[a], o); off[a] = o; o += arcs[a].length; off[a + 1] = o; }
  const { arcs: _drop, ...json } = j; // the encoded arcs aren't needed any more
  return {
    result: { json, flat, off, geo, lineArcs: Int32Array.from(lineArcs) },
    transfer: [flat.buffer, off.buffer, geo.prev.buffer, geo.A.buffer, geo.B.buffer, geo.next.buffer, geo.info.buffer],
  };
}

function raster(kind, view, W, H, visible) {
  const { arcs, j } = store[kind];
  const buf = new Uint8Array(W * H * 2);
  const rowsX = Array.from({ length: H }, () => []);
  if (kind === 'countries') {
    j.countries.forEach((c, i) => {
      if (!(c.v >> view & 1)) return;
      rasterize(c.g[view].map((refs) => ring(arcs, refs)), i + 1, buf, W, H, rowsX);
    });
  } else {
    const [, , , , , , , views, , , , , , , rings] = j.cols;
    for (let i = 0; i < rings.length; i++) {
      if (!(views[i] >> view & 1) || (visible && !visible[i])) continue;
      rasterize(rings[i].map((refs) => ring(arcs, refs)), i + 1, buf, W, H, rowsX);
    }
  }
  return { result: buf, transfer: [buf.buffer] };
}

self.onmessage = async (e) => {
  const { id, op, kind } = e.data;
  try {
    const out = op === 'load' ? await load(kind, e.data.url) : raster(kind, e.data.view, e.data.w, e.data.h, e.data.visible);
    self.postMessage({ id, result: out.result }, out.transfer);
  } catch (err) {
    self.postMessage({ id, error: String(err?.message || err) });
  }
};
