// Shared helpers: colour ramps, units, geo maths, sun position, small storage wrapper.

export const DEG = Math.PI / 180;

// ---- colour ramps (sRGB hex). Temperature: cool -> neutral at 0 °C -> warm.
export const TEMP_RAMP = {
  min: -45, max: 46,
  stops: [
    [-45, '#1b0b3b'], [-35, '#3a1d8a'], [-25, '#2c4fc2'], [-15, '#2f8fd9'], [-5, '#8fd0ec'],
    [0, '#e6ecef'], [6, '#f7e3a0'], [14, '#f9c45c'], [22, '#f2913d'], [30, '#dc4c2c'], [38, '#a8172e'], [46, '#5c0a2a'],
  ],
};
// Wind speed (m/s): one hue, dark -> light (faster = brighter on the dark globe)
export const WIND_RAMP = {
  min: 0, max: 30,
  stops: [[0, '#31506e'], [5, '#4f7fb0'], [10, '#7fb6e6'], [16, '#b7e0ff'], [22, '#e4f4ff'], [30, '#ffffff']],
};
// US AQI categories (EPA colours, slightly softened for the dark globe). Each category gets an
// equal share of the colour bar, so the AQI value is mapped piecewise onto 0..1 (see aqiToX).
export const AQI_CATS = [
  { max: 50, name: 'Good', color: '#4cc35a', advice: 'Air quality is satisfactory.' },
  { max: 100, name: 'Moderate', color: '#f2d33f', advice: 'Acceptable; unusually sensitive people should limit long outdoor exertion.' },
  { max: 150, name: 'Unhealthy for sensitive groups', short: 'Sensitive', color: '#f28c28', advice: 'Children, older adults and people with heart or lung conditions should reduce outdoor exertion.' },
  { max: 200, name: 'Unhealthy', color: '#e5423f', advice: 'Everyone may feel effects; sensitive groups should avoid long outdoor exertion.' },
  { max: 300, name: 'Very unhealthy', short: 'V. unhealthy', color: '#9b4fb0', advice: 'Health alert: everyone should reduce outdoor exertion.' },
  { max: 500, name: 'Hazardous', color: '#8a1c3a', advice: 'Emergency conditions: everyone should avoid outdoor activity.' },
];
const AQI_BOUNDS = [0, 50, 100, 150, 200, 300, 500];
export function aqiToX(a) {
  const v = clamp(a, 0, 500);
  let k = 0;
  while (k < 5 && v > AQI_BOUNDS[k + 1]) k++;
  return (k + (v - AQI_BOUNDS[k]) / (AQI_BOUNDS[k + 1] - AQI_BOUNDS[k])) / 6;
}
export const aqiCategory = (a) => AQI_CATS.find((c) => a <= c.max) || AQI_CATS[5];
// ramp in "x" space (0..1): colour held through each category with short blends at the boundaries
export const AQI_RAMP = {
  min: 0, max: 1,
  stops: AQI_CATS.flatMap((c, i) => [[i / 6 + 0.02, c.color], [(i + 1) / 6 - 0.02, c.color]]),
};

// Saffir–Simpson colours (conventional tropical-cyclone palette)
export const CYCLONE_COLORS = {
  TD: '#5ebaff', TS: '#00faf4', 'Cat 1': '#ffffcc', 'Cat 2': '#ffe775', 'Cat 3': '#ffc140', 'Cat 4': '#ff8f20', 'Cat 5': '#ff6060',
};
export const CYCLONE_NAMES = {
  TD: 'Tropical depression', TS: 'Tropical storm', 'Cat 1': 'Category 1', 'Cat 2': 'Category 2',
  'Cat 3': 'Category 3', 'Cat 4': 'Category 4', 'Cat 5': 'Category 5',
};

function hexToRgb(h) {
  const n = parseInt(h.slice(1), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

/** Build a 256-entry RGBA Uint8Array sampling the ramp linearly between stops. */
export function rampPixels(ramp, n = 256) {
  const out = new Uint8Array(n * 4);
  const st = ramp.stops.map(([v, c]) => [v, hexToRgb(c)]);
  for (let i = 0; i < n; i++) {
    const v = clamp(ramp.min + (i / (n - 1)) * (ramp.max - ramp.min), st[0][0], st[st.length - 1][0]);
    let k = 0;
    while (k < st.length - 2 && v > st[k + 1][0]) k++;
    const [v0, c0] = st[k];
    const [v1, c1] = st[k + 1];
    const t = Math.min(1, Math.max(0, (v - v0) / (v1 - v0)));
    for (let j = 0; j < 3; j++) out[i * 4 + j] = Math.round(c0[j] + (c1[j] - c0[j]) * t);
    out[i * 4 + 3] = 255;
  }
  return out;
}

export function rampCss(ramp) {
  const span = ramp.max - ramp.min;
  return `linear-gradient(90deg, ${ramp.stops.map(([v, c]) => `${c} ${(((v - ramp.min) / span) * 100).toFixed(1)}%`).join(', ')})`;
}

// ---- units
const store = {
  get(k, d) { try { const v = localStorage.getItem('atmos.' + k); return v === null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem('atmos.' + k, JSON.stringify(v)); } catch { /* storage unavailable */ } },
};
export { store };

export const units = { system: store.get('units', 'metric') };
export const fmtTemp = (c, digits = 0) => (c == null || Number.isNaN(c)) ? '—'
  : units.system === 'imperial' ? `${(c * 9 / 5 + 32).toFixed(digits)}°F` : `${c.toFixed(digits)}°C`;
export const tempValue = (c) => units.system === 'imperial' ? c * 9 / 5 + 32 : c;
export const tempUnit = () => units.system === 'imperial' ? '°F' : '°C';
export const fmtSpeedKmh = (kmh) => (kmh == null || Number.isNaN(kmh)) ? '—'
  : units.system === 'imperial' ? `${Math.round(kmh / 1.609)} mph` : `${Math.round(kmh)} km/h`;
export const speedValueMs = (ms) => units.system === 'imperial' ? ms * 2.23694 : ms * 3.6;
export const speedUnit = () => units.system === 'imperial' ? 'mph' : 'km/h';
const DIRS = ['N', 'NNE', 'NE', 'ENE', 'E', 'ESE', 'SE', 'SSE', 'S', 'SSW', 'SW', 'WSW', 'W', 'WNW', 'NW', 'NNW'];
export const compass = (deg) => DIRS[Math.round((((deg % 360) + 360) % 360) / 22.5) % 16];

export function fmtLatLon(lat, lon) {
  const ns = lat >= 0 ? 'N' : 'S';
  const ew = lon >= 0 ? 'E' : 'W';
  return `${Math.abs(lat).toFixed(2)}° ${ns}, ${Math.abs(lon).toFixed(2)}° ${ew}`;
}
export const wrapLon = (lon) => ((((lon + 180) % 360) + 360) % 360) - 180;

// ---- geo <-> 3D (y up; lon 0 on +x; east toward -z)
export function latLonToVec3(lat, lon, r, out) {
  const la = lat * DEG, lo = lon * DEG, c = Math.cos(la);
  out.x = r * c * Math.cos(lo);
  out.y = r * Math.sin(la);
  out.z = -r * c * Math.sin(lo);
  return out;
}
export function vec3ToLatLon(v, out) {
  const len = Math.hypot(v.x, v.y, v.z);
  out.lat = Math.asin(v.y / len) / DEG;
  out.lon = Math.atan2(-v.z, v.x) / DEG;
  return out;
}

// ---- sun (low-precision almanac, good to ~0.1°)
export function subsolarPoint(date, out) {
  const d = (date.getTime() - Date.UTC(2000, 0, 1, 12)) / 864e5;
  const g = (357.529 + 0.98560028 * d) * DEG;
  const q = 280.459 + 0.98564736 * d;
  const L = (q + 1.915 * Math.sin(g) + 0.02 * Math.sin(2 * g)) * DEG;
  const e = (23.439 - 0.00000036 * d) * DEG;
  const ra = Math.atan2(Math.cos(e) * Math.sin(L), Math.cos(L)) / DEG;
  const dec = Math.asin(Math.sin(e) * Math.sin(L)) / DEG;
  const gmst = (((18.697374558 + 24.06570982441908 * d) % 24) + 24) % 24;
  out.lat = dec;
  out.lon = wrapLon(ra - gmst * 15);
  return out;
}

export const easeInOutCubic = (t) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);
export const clamp = (v, a, b) => Math.min(b, Math.max(a, v));

// ---- time formatting
export function fmtValid(date) {
  return date.toLocaleString(undefined, { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
}
export function fmtRelHours(h) {
  if (Math.abs(h) < 0.5) return 'now';
  const a = Math.round(Math.abs(h));
  return h > 0 ? `in ${a} h` : `${a} h ago`;
}
export function fmtAgo(date) {
  const m = Math.round((Date.now() - date.getTime()) / 60000);
  if (m < 2) return 'just now';
  if (m < 90) return `${m} min ago`;
  const h = Math.round(m / 60);
  return h < 36 ? `${h} h ago` : `${Math.round(h / 24)} days ago`;
}

// ---- network
/** Rough connection speed from the browser (Chrome/Edge/Android; others report nothing -> 'unknown'). */
export function netSpeed() {
  const c = typeof navigator !== 'undefined' ? navigator.connection : null;
  if (!c) return 'unknown';
  if (c.saveData || /2g|3g/.test(c.effectiveType || '') || (c.downlink && c.downlink < 5)) return 'slow';
  return c.downlink >= 10 ? 'fast' : 'ok';
}

/**
 * fetch() that copes with weak Wi-Fi: gives up on a download that stops receiving data for `stall` ms
 * (instead of hanging forever) and retries dropped / stalled / server-error downloads with a growing pause.
 * Returns the body as 'json', 'blob' or 'bytes' (Uint8Array).
 */
export async function fetchRetry(url, { as = 'json', tries = 4, stall = 25000, ...init } = {}) {
  let last;
  for (let attempt = 0; attempt < tries; attempt++) {
    if (attempt) await new Promise((r) => setTimeout(r, 1200 * attempt * attempt));
    const ctrl = new AbortController();
    let timer = 0;
    const arm = () => { clearTimeout(timer); timer = setTimeout(() => ctrl.abort(), stall); };
    try {
      arm();
      const r = await fetch(url, { ...init, signal: ctrl.signal });
      if (!r.ok) {
        const e = new Error(`HTTP ${r.status}`);
        if (r.status >= 500 || r.status === 429) { last = e; continue; } // temporary: try again
        e.permanent = true;
        throw e;
      }
      const reader = r.body.getReader();
      const chunks = [];
      let n = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value); n += value.length;
        arm();
      }
      const buf = new Uint8Array(n);
      for (let i = 0, o = 0; i < chunks.length; o += chunks[i].length, i++) buf.set(chunks[i], o);
      if (as === 'bytes') return buf;
      if (as === 'blob') return new Blob([buf], { type: r.headers.get('content-type') || '' });
      return JSON.parse(new TextDecoder().decode(buf));
    } catch (e) {
      if (e.permanent || e instanceof SyntaxError) throw e;
      last = ctrl.signal.aborted ? new Error('the connection stalled') : e.message === 'Failed to fetch' ? new Error('the connection dropped') : e;
    } finally { clearTimeout(timer); }
  }
  throw last;
}

export function el(tag, attrs = {}, ...children) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class') e.className = v;
    else if (k === 'text') e.textContent = v;
    else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else if (v !== false && v != null) e.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children) if (c != null) e.append(c);
  return e;
}

// WMO weather interpretation codes (Open-Meteo)
export const WMO = {
  0: 'Clear sky', 1: 'Mainly clear', 2: 'Partly cloudy', 3: 'Overcast', 45: 'Fog', 48: 'Rime fog',
  51: 'Light drizzle', 53: 'Drizzle', 55: 'Dense drizzle', 56: 'Freezing drizzle', 57: 'Freezing drizzle',
  61: 'Light rain', 63: 'Rain', 65: 'Heavy rain', 66: 'Freezing rain', 67: 'Heavy freezing rain',
  71: 'Light snow', 73: 'Snow', 75: 'Heavy snow', 77: 'Snow grains', 80: 'Light showers', 81: 'Showers',
  82: 'Violent showers', 85: 'Snow showers', 86: 'Heavy snow showers', 95: 'Thunderstorm',
  96: 'Thunderstorm with hail', 99: 'Thunderstorm with heavy hail',
};
