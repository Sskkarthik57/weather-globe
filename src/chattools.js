// Tools the chat model can call to read and drive the globe.
// Every tool returns {data, card?}: `data` is a compact JSON summary for the model (numbers already in the
// viewer's units, so it can quote them as-is), `card` an optional element shown in the chat. Numbers in
// cards come from the tools, never from the model, so they can't be made up.
import * as THREE from 'three';
import { el, fmtTemp, fmtSpeedKmh, compass, fmtLatLon, aqiCategory, WMO, latLonToVec3, vec3ToLatLon, clamp, DEG, units } from './util.js';
import { parseCoords } from './search.js';

const OM = 'https://api.open-meteo.com/v1/forecast';
const OM_AQ = 'https://air-quality-api.open-meteo.com/v1/air-quality';
const OM_GEO = 'https://geocoding-api.open-meteo.com/v1/search';
const PHOTON = 'https://photon.komoot.io';

// ------------------------------------------------------------------ tool definitions (JSON Schema)
const DAY = { type: 'string', description: 'Day: "today", "tomorrow", "day after tomorrow" or a weekday. Omit for now.' };
const HOUR = { type: 'integer', description: 'Local hour 0-23 (morning 9, afternoon 15, evening 19, night 22). Omit for now / whole day.' };
const fn = (name, description, properties = {}, required = []) => ({ type: 'function', function: { name, description, parameters: { type: 'object', properties, required } } });

export const TOOL_DEFS = [
  fn('show_weather', 'Weather forecast (temperature, rain, wind, humidity, air quality) for 1-4 named places, shown on the globe. Pass several places to compare them.',
    { places: { type: 'array', items: { type: 'string' }, description: 'Place names, e.g. ["Delhi", "Mumbai"]' }, day: DAY, hour: HOUR }, ['places']),
  fn('find_extreme', 'Find the hottest, coldest, windiest, calmest, most polluted or cleanest-air places on the map, worldwide or inside one country or state. Marks them on the globe.',
    { kind: { type: 'string', enum: ['hottest', 'coldest', 'windiest', 'calmest', 'most_polluted', 'cleanest_air'] },
      region: { type: 'string', description: 'Country or state name, e.g. "India" or "Texas". Omit for the whole world.' },
      count: { type: 'integer', description: 'How many places, 1-5 (default 3)' }, day: DAY, hour: HOUR }, ['kind']),
  fn('fly_to', 'Move the globe to a place, country, state or coordinates and open its details panel.',
    { place: { type: 'string', description: 'e.g. "Paris", "Kerala", "Japan", "17.38, 78.48"' } }, ['place']),
  fn('set_layers', 'Turn map layers on or off. Only include the layers to change.',
    { temperature: { type: 'boolean' }, air_quality: { type: 'boolean' }, wind: { type: 'boolean' }, cyclones: { type: 'boolean' }, rivers: { type: 'boolean' }, borders: { type: 'boolean' } }),
  fn('set_time', 'Move the map\'s forecast time (the time slider). The map covers about the next 3 days.',
    { day: DAY, hour: HOUR, hours_from_now: { type: 'number', description: 'Alternative to day/hour, e.g. 6' } }),
  fn('storms', 'List active tropical cyclones / hurricanes / typhoons and show them on the globe.'),
  fn('river_info', 'Facts about a river (source, mouth, length, countries, tributaries, dams); highlights it on the globe.',
    { name: { type: 'string', description: 'River name, e.g. "Ganga", "Nile"' } }, ['name']),
  fn('country_info', 'Facts about a country or a state/province (capital, population, GDP, region); outlines it on the globe.',
    { name: { type: 'string' } }, ['name']),
];

/** Short label for the chat's activity line. */
export function describeCall({ name, arguments: a = {} }) {
  const list = (x) => (Array.isArray(x) ? x : [x]).filter(Boolean).join(' vs ');
  switch (name) {
    case 'show_weather': return `Forecast for ${list(a.places) || '…'}`;
    case 'find_extreme': return `Scanning the map: ${String(a.kind || '').replace('_', ' ')}${a.region ? ` in ${a.region}` : ' worldwide'}`;
    case 'fly_to': return `Flying to ${a.place || '…'}`;
    case 'set_layers': return `Map layers: ${Object.entries(a).map(([k, v]) => `${k.replace('_', ' ')} ${v ? 'on' : 'off'}`).join(', ') || 'unchanged'}`;
    case 'set_time': return 'Moving the time slider';
    case 'storms': return 'Checking tropical cyclones';
    case 'river_info': return `Looking up the ${a.name || ''} river`;
    case 'country_info': return `Looking up ${a.name || '…'}`;
    default: return name;
  }
}

// ------------------------------------------------------------------ time helpers
const WEEKDAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
function dayOffset(day) {
  if (day == null || day === '') return null;
  const s = String(day).toLowerCase().trim();
  if (/day after/.test(s) || s === 'overmorrow') return 2;
  if (/tomorrow/.test(s)) return 1;
  if (/today|now|tonight|this/.test(s)) return 0;
  const w = WEEKDAYS.findIndex((d) => s.startsWith(d));
  if (w >= 0) return (w - new Date().getDay() + 7) % 7;
  if (/^\+?\d+$/.test(s)) return clamp(parseInt(s, 10), 0, 6);
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) { // a date: days from today (viewer's calendar)
    const t = new Date(s.slice(0, 10) + 'T12:00'), n = new Date(); n.setHours(12, 0, 0, 0);
    return Number.isFinite(t.getTime()) ? clamp(Math.round((t - n) / 864e5), 0, 6) : null;
  }
  return null;
}
const HOUR_WORDS = { morning: 9, noon: 12, midday: 12, afternoon: 15, evening: 19, tonight: 22, night: 22, midnight: 0, dawn: 6, sunrise: 6 };
function parseHour(h, day) {
  if (h == null || h === '') return /tonight/i.test(day || '') ? 22 : null;
  if (typeof h === 'number') return Number.isFinite(h) ? clamp(Math.round(h), 0, 23) : null;
  const s = String(h).toLowerCase().trim();
  for (const [w, v] of Object.entries(HOUR_WORDS)) if (s.includes(w)) return v;
  const m = s.match(/^(\d{1,2})(?::(\d{2}))?\s*(am|pm)?/);
  if (!m) return null;
  let n = +m[1];
  if (m[3] === 'pm' && n < 12) n += 12;
  if (m[3] === 'am' && n === 12) n = 0;
  return clamp(n, 0, 23);
}
/** {day, hour} -> {d, h} (either may be null = not given). */
const when = (a) => ({ d: dayOffset(a.day), h: parseHour(a.hour, a.day) });

/** A target instant in the viewer's own time zone (for the map, which is global). */
function viewerInstant(a) {
  if (a.hours_from_now != null && Number.isFinite(+a.hours_from_now)) return new Date(Date.now() + +a.hours_from_now * 3600e3);
  const { d, h } = when(a);
  if (d == null && h == null) return null;
  const t = new Date();
  let off = d ?? 0;
  if (d == null && h != null && h < t.getHours()) off = 1; // "at 6 am" said in the evening means tomorrow
  t.setDate(t.getDate() + off);
  t.setHours(h ?? (off ? 14 : t.getHours()), 0, 0, 0);
  return t;
}

const fmtWhen = (date) => date.toLocaleString(undefined, { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });

/** Move the map's time slider to an instant if the forecast covers it. */
function setMapTime(api, date) {
  const base = api.runBase();
  if (!base || !api.maxHour()) return { ok: false, reason: 'no forecast data loaded' };
  const h = (date.getTime() - base.getTime()) / 3600e3;
  const max = api.maxHour();
  if (h < -1.5 || h > max + 1.5) {
    return { ok: false, reason: `the map covers ${fmtWhen(base)} to ${fmtWhen(new Date(base.getTime() + max * 3600e3))}` };
  }
  api.setHour(clamp(h, 0, max));
  return { ok: true, time: fmtWhen(api.validDate()) };
}

// ------------------------------------------------------------------ places
const norm = (s) => String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').trim();

/** National capitals of a country in the current border view (primary first). */
function capitalsOf(api, c) {
  const b = api.borders;
  return (c.caps || []).map((k) => b.capitals[k]).filter((k) => k && k.kinds[b.view] === 0);
}

/** A country or state whose name matches q exactly (offline data), or null. */
async function exactBorder(api, q, { states = false } = {}) {
  const b = api.borders;
  try { await b.load(); } catch { return null; }
  const n = norm(q).replace(/^the /, '');
  const find = () => b.search(q, 5).find((h) => (h.type === 'country' ? h.item.search.map(norm) : [norm(h.item.name)]).includes(n));
  let hit = find();
  if (!hit && states) { try { await b.loadStates(); hit = find(); } catch { /* states unavailable */ } }
  return hit || null;
}

async function geocode(q, signal) {
  const [head, ...rest] = q.split(',').map((s) => s.trim()).filter(Boolean);
  const qual = norm(rest.join(' '));
  try { // GeoNames ranks by population, so "Hyderabad" is the big one
    const r = await fetch(`${OM_GEO}?name=${encodeURIComponent(head)}&count=10&language=en&format=json`, { signal });
    if (r.ok) {
      const res = (await r.json()).results || [];
      const fits = qual ? res.filter((x) => [x.country, x.admin1, x.admin2, x.country_code].some((v) => v && (norm(v).includes(qual) || qual.includes(norm(v))))) : res;
      const x = fits[0];
      if (x) return { name: x.name, sub: [x.admin1, x.country].filter((v) => v && v !== x.name).join(', '), lat: x.latitude, lon: x.longitude };
    }
  } catch (e) { if (e.name === 'AbortError') throw e; }
  // Photon (OpenStreetMap): landmarks, regions, continents, full addresses
  const r = await fetch(`${PHOTON}/api/?q=${encodeURIComponent(q)}&limit=1&lang=en`, { signal });
  if (!r.ok) throw new Error(`place search failed (HTTP ${r.status})`);
  const f = (await r.json()).features?.[0];
  if (!f) return null;
  const p = f.properties || {};
  const [lon, lat] = f.geometry.coordinates;
  const ext = Array.isArray(p.extent) ? p.extent : null; // [w, n, e, s]
  return {
    name: p.name || q, sub: [p.state, p.country].filter((v) => v && v !== p.name).join(', '), lat, lon,
    radius: ext ? Math.max(Math.abs(ext[2] - ext[0]) * Math.cos(lat * DEG), Math.abs(ext[1] - ext[3])) / 2 * DEG : null,
  };
}

/** Name -> {name, sub, lat, lon}. Countries resolve to their capital (for weather), with `country` set. */
async function resolvePlace(api, q, signal) {
  q = String(q || '').trim();
  if (!q) throw new Error('no place name given');
  const c = parseCoords(q);
  if (c) return { ...c, name: fmtLatLon(c.lat, c.lon), sub: '' };
  const b = await exactBorder(api, q);
  if (b?.type === 'country') {
    const cap = capitalsOf(api, b.item)[0];
    if (cap) return { name: cap.name, sub: `capital of ${b.item.name}`, lat: cap.lat, lon: cap.lon, country: b.item };
  }
  const g = await geocode(q, signal);
  if (!g) throw new Error(`couldn't find a place called "${q}"`);
  return g;
}

const label = (p) => [p.name, p.sub].filter(Boolean).join(', ');

// ------------------------------------------------------------------ markers on the globe
export class ChatMarkers {
  constructor(root, camera, onPick, onShow) {
    this.root = root; this.camera = camera; this.onPick = onPick; this.onShow = onShow;
    this.items = [];
    this.v = new THREE.Vector3();
  }
  set(list) {
    this.clear();
    if (list.length) this.onShow?.();
    for (const p of list) {
      const btn = el('button', { class: 'marker chat-marker', title: p.title || p.name, 'aria-label': p.title || p.name, tabindex: '-1',
        onclick: (e) => { e.stopPropagation(); this.onPick?.(p); } },
      el('span', { class: 'cm-dot', style: p.color ? `--c:${p.color}` : null }),
      el('span', { class: 'cm-tag' }, p.value ? el('b', { text: p.value }) : null, el('span', { text: p.name })));
      btn.hidden = true;
      this.root.append(btn);
      this.items.push({ el: btn, pos: latLonToVec3(p.lat, p.lon, 1, new THREE.Vector3()), shown: false });
    }
    this.update();
  }
  clear() { for (const m of this.items) m.el.remove(); this.items = []; }
  update() {
    const cam = this.camera, w = innerWidth, h = innerHeight;
    for (const m of this.items) {
      const vis = m.pos.dot(cam.position) > 1.0;
      if (vis) {
        this.v.copy(m.pos).project(cam);
        m.el.style.transform = `translate(${((this.v.x * 0.5 + 0.5) * w).toFixed(1)}px, ${((-this.v.y * 0.5 + 0.5) * h).toFixed(1)}px)`;
      }
      if (vis !== m.shown) { m.el.hidden = !vis; m.shown = vis; }
    }
  }
}

/** Fly so every point is in view beside the panels. */
function framePoints(api, pts, minRadiusDeg = 2) {
  if (!pts.length) return;
  if (pts.length === 1) { api.flyTo(pts[0].lat, pts[0].lon, Math.min(api.dist(), 2.2)); return; }
  const c = new THREE.Vector3(), v = new THREE.Vector3();
  for (const p of pts) c.add(latLonToVec3(p.lat, p.lon, 1, v));
  if (c.lengthSq() < 1e-6) c.set(1, 0, 0);
  c.normalize();
  let r = 0;
  for (const p of pts) r = Math.max(r, c.angleTo(latLonToVec3(p.lat, p.lon, 1, v)));
  api.frameArea(vec3ToLatLon(c, {}), Math.max(r, minRadiusDeg * DEG));
}

// ------------------------------------------------------------------ weather (Open-Meteo, live)
async function getJson(url, signal, what) {
  const r = await fetch(url, { signal });
  if (!r.ok) throw new Error(`${what} unavailable (HTTP ${r.status}${r.status === 429 ? ', rate limit' : ''})`);
  const j = await r.json();
  return Array.isArray(j) ? j : [j];
}

function localDayStr(fc, d) {
  const now = new Date(Date.now() + (fc.utc_offset_seconds || 0) * 1000); // local wall clock in UTC fields
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + d)).toISOString().slice(0, 10);
}
const localHourNow = (fc) => new Date(Date.now() + (fc.utc_offset_seconds || 0) * 1000).getUTCHours();
const dayName = (iso) => new Date(iso + 'T12:00Z').toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' });
const pct = (v) => (v == null ? '—' : `${Math.round(v)}%`);
const aqiText = (v) => (v == null ? null : `${Math.round(v)} (${aqiCategory(v).name})`);

/** One place's numbers at the requested time: {mode, when, temp, ...raw values for the card}. */
function pickWeather(fc, aq, { d, h }) {
  if (d == null && h == null) {
    const c = fc.current || {};
    return {
      mode: 'now', when: 'now', t: c.temperature_2m, feels: c.apparent_temperature, code: c.weather_code, rain: c.precipitation,
      pop: fc.hourly?.precipitation_probability?.[fc.hourly.time.indexOf(c.time?.slice(0, 13) + ':00')] ?? null,
      wind: c.wind_speed_10m, dir: c.wind_direction_10m, rh: c.relative_humidity_2m, aqi: aq?.current?.us_aqi ?? null,
    };
  }
  let dd = d ?? 0;
  if (d == null && h != null && h < localHourNow(fc)) dd = 1;
  const day = localDayStr(fc, dd);
  if (h == null) {
    const i = fc.daily?.time?.indexOf(day) ?? -1;
    if (i < 0) return { mode: 'none', when: dayName(day) };
    const dl = fc.daily;
    const aqDay = (aq?.hourly?.time || []).map((t, k) => (t.startsWith(day) ? aq.hourly.us_aqi[k] : null)).filter((v) => v != null);
    return {
      mode: 'day', when: dayName(day), hi: dl.temperature_2m_max[i], lo: dl.temperature_2m_min[i], code: dl.weather_code[i],
      pop: dl.precipitation_probability_max[i], rain: dl.precipitation_sum[i], wind: dl.wind_speed_10m_max?.[i],
      aqi: aqDay.length ? Math.max(...aqDay) : null, sunrise: dl.sunrise?.[i]?.slice(11), sunset: dl.sunset?.[i]?.slice(11),
    };
  }
  const key = `${day}T${String(h).padStart(2, '0')}:00`;
  const i = fc.hourly?.time?.indexOf(key) ?? -1;
  if (i < 0) return { mode: 'none', when: `${dayName(day)} ${String(h).padStart(2, '0')}:00` };
  const H = fc.hourly;
  const ai = aq?.hourly?.time?.indexOf(key) ?? -1;
  return {
    mode: 'hour', when: `${dayName(day)}, ${key.slice(11)} local`, t: H.temperature_2m[i], feels: H.apparent_temperature[i], code: H.weather_code[i],
    pop: H.precipitation_probability[i], rain: H.precipitation[i], wind: H.wind_speed_10m[i], dir: H.wind_direction_10m[i],
    rh: H.relative_humidity_2m[i], aqi: ai >= 0 ? aq.hourly.us_aqi[ai] : null,
  };
}

/** Compact, unit-formatted summary for the model. */
function weatherForModel(p, w) {
  const o = { place: label(p), time: w.when };
  if (w.mode === 'none') return { ...o, error: 'beyond the available forecast' };
  if (w.mode === 'day') {
    Object.assign(o, { high: fmtTemp(w.hi), low: fmtTemp(w.lo), conditions: WMO[w.code] || '', chance_of_rain: pct(w.pop),
      rain_total: `${w.rain ?? 0} mm`, max_wind: fmtSpeedKmh(w.wind), sunrise: w.sunrise, sunset: w.sunset });
  } else {
    Object.assign(o, { temperature: fmtTemp(w.t), feels_like: fmtTemp(w.feels), conditions: WMO[w.code] || '', chance_of_rain: pct(w.pop),
      rain: `${w.rain ?? 0} mm`, wind: `${fmtSpeedKmh(w.wind)} from ${compass(w.dir ?? 0)}`, humidity: pct(w.rh) });
  }
  if (w.aqi != null) o[w.mode === 'day' ? 'air_quality_peak_us_aqi' : 'air_quality_us_aqi'] = aqiText(w.aqi);
  return o;
}

function weatherCard(api, rows) {
  const multi = rows.length > 1;
  const temps = rows.map(({ w }) => (w.mode === 'day' ? w.hi : w.t));
  const hot = multi ? temps.indexOf(Math.max(...temps.filter((v) => v != null))) : -1;
  const lines = [
    ['Temp', ({ w }) => (w.mode === 'day' ? `${fmtTemp(w.hi)} / ${fmtTemp(w.lo)}` : fmtTemp(w.t))],
    ['Feels', ({ w }) => (w.mode === 'day' ? null : fmtTemp(w.feels))],
    ['Sky', ({ w }) => WMO[w.code] || '—'],
    ['Rain', ({ w }) => `${pct(w.pop)}${w.rain ? ` · ${w.rain} mm` : ''}`],
    ['Wind', ({ w }) => (w.mode === 'day' ? (w.wind != null ? `max ${fmtSpeedKmh(w.wind)}` : '—') : `${fmtSpeedKmh(w.wind)} ${compass(w.dir ?? 0)}`)],
    ['Humidity', ({ w }) => (w.mode === 'day' ? null : pct(w.rh))],
    ['AQI', ({ w }) => (w.aqi == null ? '—' : el('span', { class: 'cc-aqi' }, el('i', { style: `--c:${aqiCategory(w.aqi).color}` }), `${Math.round(w.aqi)} ${aqiCategory(w.aqi).short || aqiCategory(w.aqi).name}`))],
  ].filter(([, f]) => rows.some((r) => r.w.mode !== 'none' && f(r) != null));
  const head = el('tr', {}, el('th', { text: rows[0].w.when, class: 'cc-when' }), ...rows.map(({ p }, k) => el('th', { class: k === hot ? 'cc-hot' : '' },
    el('button', { class: 'cc-place', text: p.name, title: `Open ${label(p)}`, onclick: () => api.openPlace({ lat: p.lat, lon: p.lon, name: p.name, sub: p.sub }) }))));
  const body = lines.map(([k, f]) => el('tr', {}, el('th', { text: k }), ...rows.map((r) => {
    const v = r.w.mode === 'none' ? '—' : f(r) ?? '—';
    return el('td', {}, v);
  })));
  return el('div', { class: 'chat-card' }, el('div', { class: 'cc-scroll' }, el('table', { class: 'cc-table' }, el('thead', {}, head), el('tbody', {}, ...body))),
    el('div', { class: 'cc-src', text: 'Live forecast: Open-Meteo · air quality: CAMS' }));
}

// ------------------------------------------------------------------ map scans (the globe's own grids)
const EXTREMES = {
  hottest: { grid: 'temp', sign: -1, layer: 'temp', unit: (v) => fmtTemp(v, 1), what: 'temperature' },
  coldest: { grid: 'temp', sign: 1, layer: 'temp', unit: (v) => fmtTemp(v, 1), what: 'temperature' },
  windiest: { grid: 'wind', sign: -1, layer: 'wind', unit: (v) => fmtSpeedKmh(v * 3.6), what: 'wind speed' },
  calmest: { grid: 'wind', sign: 1, layer: 'wind', unit: (v) => fmtSpeedKmh(v * 3.6), what: 'wind speed' },
  most_polluted: { grid: 'aq', sign: -1, layer: 'aq', unit: (v) => `AQI ${Math.round(v)}`, what: 'US AQI' },
  cleanest_air: { grid: 'aq', sign: 1, layer: 'aq', unit: (v) => `AQI ${Math.round(v)}`, what: 'US AQI' },
};
function extremeKind(k) {
  const s = norm(k);
  if (EXTREMES[s]) return s;
  if (/pollut|worst|smog|dirt|unhealthy|aqi|pm/.test(s)) return 'most_polluted';
  if (/clean|best|fresh|pure/.test(s)) return 'cleanest_air';
  if (/calm|still|least wind/.test(s)) return 'calmest';
  if (/wind|gust|breez/.test(s)) return 'windiest';
  if (/cold|cool|freez|lowest/.test(s)) return 'coldest';
  if (/hot|warm|heat|highest/.test(s)) return 'hottest';
  return null;
}

/** Region name -> membership test over (lat, lon) and a short label. Always land only. */
async function regionTest(api, region) {
  const b = api.borders;
  await b.load();
  if (!region || /^(world|earth|globe|everywhere|planet|all)$/i.test(String(region).trim())) {
    return { label: 'worldwide (land)', test: (lat, lon) => b.countryAt(lat, lon) >= 0, sepKm: 900 };
  }
  const hit = await exactBorder(api, region, { states: true }) || (await b.loadStates().catch(() => {}), b.search(region, 1)[0]);
  if (!hit) throw new Error(`"${region}" isn't a country or state I know; try a country or state name`);
  if (hit.type === 'country') {
    const c = hit.item;
    const km = Math.sqrt(c.area?.[b.view] || c.area?.find(Boolean) || 1e5);
    return { label: c.name, test: (lat, lon) => b.countryAt(lat, lon) === c.i, sepKm: clamp(km / 5, 60, 900), country: c };
  }
  // state: inside its country, and nearer (relative to size) to this state's centre than to any sibling's
  const s = hit.item;
  const sibs = (b.statesByCountry.get(s.country) || []).filter((x) => x.views >> b.view & 1);
  const v = new THREE.Vector3();
  const owner = (lat, lon) => {
    latLonToVec3(lat, lon, 1, v);
    let best = null, bd = Infinity;
    for (const x of sibs) { const dd = v.angleTo(x.pos) / Math.max(x.radius, 0.3 * DEG); if (dd < bd) { bd = dd; best = x; } }
    return best;
  };
  return { label: `${s.name}, ${b.countries[s.country]?.name || ''}`, test: (lat, lon) => b.countryAt(lat, lon) === s.country && owner(lat, lon) === s, sepKm: clamp(s.radius / DEG * 111 / 3, 30, 400), state: s };
}

async function scanExtreme(api, kindKey, region, count) {
  const K = EXTREMES[kindKey];
  const g = api.grids[K.grid];
  if (!g?.ok) throw new Error(`${K.what} map data isn't available right now`);
  const hr = api.getHour();
  await g.request(g.bracket(hr));
  const fr = {};
  g.frame(hr, fr);
  const A = fr.ready && g.steps[fr.a].q, B = fr.ready && g.steps[fr.b].q;
  if (!A || !B) throw new Error('the map data is still loading; try again in a moment');
  const reg = await regionTest(api, region);
  const { nx, ny, lat0, lon0, dlat, dlon } = g.grid;
  const ch = g.channels, f = fr.f;
  const val = K.grid === 'wind'
    ? (i) => Math.hypot(ch[0].offset + (A[0][i] * (1 - f) + B[0][i] * f) * ch[0].scale, ch[1].offset + (A[1][i] * (1 - f) + B[1][i] * f) * ch[1].scale)
    : (i) => ch[0].offset + (A[0][i] * (1 - f) + B[0][i] * f) * ch[0].scale;
  const idx = [], vals = [];
  for (let y = 0; y < ny; y++) {
    const lat = lat0 + y * dlat;
    if (Math.abs(lat) > 89.5) continue;
    for (let x = 0; x < nx; x++) {
      const lon = ((lon0 + x * dlon + 180) % 360 + 360) % 360 - 180;
      if (!reg.test(lat, lon)) continue;
      const i = y * nx + x;
      idx.push(i); vals.push(val(i));
    }
  }
  if (!idx.length) throw new Error(`no map data inside ${reg.label}`);
  const order = idx.map((_, k) => k).sort((a, b) => K.sign * (vals[a] - vals[b]));
  const picked = [];
  const v1 = new THREE.Vector3(), v2 = new THREE.Vector3();
  for (const k of order) {
    const i = idx[k], lat = lat0 + Math.floor(i / nx) * dlat, lon = ((lon0 + (i % nx) * dlon + 180) % 360 + 360) % 360 - 180;
    latLonToVec3(lat, lon, 1, v1);
    if (picked.some((p) => v1.angleTo(latLonToVec3(p.lat, p.lon, 1, v2)) * 6371 < reg.sepKm)) continue;
    picked.push({ lat, lon, value: vals[k] });
    if (picked.length >= count) break;
  }
  // typical value across the region, for context ("the map average in India is 24 °C")
  const sorted = [...vals].sort((a, b) => a - b);
  return { K, reg, picked, median: sorted[Math.floor(sorted.length / 2)] };
}

/** Name for a map point (nearest city / town via Photon reverse geocoding). */
async function nearName(lat, lon, signal) {
  try {
    const r = await fetch(`${PHOTON}/reverse?lat=${lat.toFixed(3)}&lon=${lon.toFixed(3)}&limit=6&radius=60&osm_tag=place&lang=en`, { signal });
    const fs = r.ok ? (await r.json()).features || [] : [];
    const rank = { city: 0, town: 1, village: 2, county: 3, municipality: 3, district: 4, hamlet: 5, locality: 6 };
    const best = fs.map((f) => f.properties).filter((p) => p.name && p.osm_value in rank).sort((a, b) => rank[a.osm_value] - rank[b.osm_value])[0];
    if (best) return { name: best.name, sub: [best.state, best.country].filter((v) => v && v !== best.name).join(', ') };
    const r2 = await fetch(`${PHOTON}/reverse?lat=${lat.toFixed(3)}&lon=${lon.toFixed(3)}&limit=1&lang=en`, { signal });
    const p = r2.ok ? (await r2.json()).features?.[0]?.properties : null;
    if (p) {
      const name = p.city || p.county || p.state || p.name;
      return { name: `near ${name}`, sub: [p.state, p.country].filter((v) => v && v !== name).join(', ') };
    }
  } catch (e) { if (e.name === 'AbortError') throw e; }
  return { name: fmtLatLon(lat, lon), sub: '' };
}

// ------------------------------------------------------------------ the executor
const fmtPop = (n) => (n == null ? null : n >= 1e9 ? `${(n / 1e9).toFixed(2)} billion` : n >= 1e6 ? `${(n / 1e6).toFixed(1)} million` : Math.round(n).toLocaleString());
const fmtGdp = (md) => (!md ? null : md >= 1e6 ? `$${(md / 1e6).toFixed(2)} trillion` : md >= 1e3 ? `$${Math.round(md / 1e3)} billion` : `$${Math.round(md)} million`);

export function makeTools(api, markers) {
  const placeMarker = (p, value, color) => ({ ...p, value, color, title: [label(p), value].filter(Boolean).join(' · ') });

  const tools = {
    async show_weather(a, signal) {
      let names = Array.isArray(a.places) ? a.places : [a.places ?? a.place].filter(Boolean);
      if (typeof names[0] === 'string' && names.length === 1 && / (and|vs\.?|versus) /i.test(names[0])) names = names[0].split(/ (?:and|vs\.?|versus) /i);
      names = names.map(String).map((s) => s.trim()).filter(Boolean).slice(0, 4);
      if (!names.length) throw new Error('no places given');
      const places = await Promise.all(names.map((n) => resolvePlace(api, n, signal)));
      const lat = places.map((p) => p.lat.toFixed(3)).join(','), lon = places.map((p) => p.lon.toFixed(3)).join(',');
      const [fcs, aqs] = await Promise.all([
        getJson(`${OM}?latitude=${lat}&longitude=${lon}&timezone=auto&forecast_days=4` +
          '&current=temperature_2m,apparent_temperature,relative_humidity_2m,weather_code,wind_speed_10m,wind_direction_10m,precipitation' +
          '&hourly=temperature_2m,apparent_temperature,relative_humidity_2m,precipitation_probability,precipitation,weather_code,wind_speed_10m,wind_direction_10m' +
          '&daily=temperature_2m_max,temperature_2m_min,precipitation_probability_max,precipitation_sum,weather_code,wind_speed_10m_max,sunrise,sunset', signal, 'the forecast'),
        getJson(`${OM_AQ}?latitude=${lat}&longitude=${lon}&timezone=auto&forecast_days=4&current=us_aqi&hourly=us_aqi`, signal, 'air quality').catch(() => []),
      ]);
      const t = when(a);
      const rows = places.map((p, k) => ({ p, w: pickWeather(fcs[k] || {}, aqs[k], t) }));
      // move the map to the same time (in the first place's local time) so the globe agrees with the answer
      let map = null;
      if (t.d != null || t.h != null) {
        const fc = fcs[0];
        const day = localDayStr(fc, t.d ?? (t.h != null && t.h < localHourNow(fc) ? 1 : 0));
        const utc = new Date(`${day}T${String(t.h ?? 14).padStart(2, '0')}:00:00Z`).getTime() - (fc.utc_offset_seconds || 0) * 1000;
        map = setMapTime(api, new Date(utc));
      }
      markers.set(rows.map(({ p, w }) => placeMarker(p, w.mode === 'none' ? null : fmtTemp(w.mode === 'day' ? w.hi : w.t),
        w.aqi != null ? aqiCategory(w.aqi).color : null)));
      if (rows.length === 1) api.openPlace({ lat: places[0].lat, lon: places[0].lon, name: places[0].name, sub: places[0].sub }, 2.0);
      else framePoints(api, places);
      // ready-made conclusions: small models copy these far more reliably than they compare numbers
      const ok = rows.filter(({ w }) => w.mode !== 'none');
      const best = (val, dir) => {
        const c = ok.filter((r) => val(r.w) != null);
        if (c.length < 2) return null;
        const r = c.reduce((a, b) => (dir * (val(b.w) - val(a.w)) > 0 ? b : a));
        return r.p.name;
      };
      const tempOf = (w) => (w.mode === 'day' ? w.hi : w.t);
      const comparison = ok.length >= 2 ? Object.fromEntries(Object.entries({
        warmest: best(tempOf, 1), coolest: best(tempOf, -1),
        cleanest_air: best((w) => w.aqi, -1), most_polluted_air: best((w) => w.aqi, 1),
        most_likely_rain: best((w) => w.pop, 1), windiest: best((w) => w.wind, 1),
        temperature_difference: (() => {
          const t = ok.map((r) => tempOf(r.w)).filter((v) => v != null);
          if (t.length < 2) return null;
          const d = Math.max(...t) - Math.min(...t); // a difference: °F = °C × 9/5, no +32
          return units.system === 'imperial' ? `${Math.round(d * 9 / 5)} °F` : `${Math.round(d)} °C`;
        })(),
      }).filter(([, v]) => v != null)) : null;
      return {
        data: {
          results: rows.map(({ p, w }) => weatherForModel(p, w)),
          ...(comparison ? { comparison } : {}),
          ...(rows.some(({ w }) => w.aqi != null) ? { aqi_note: 'US AQI: a LOWER number means CLEANER air' } : {}),
          ...(map && !map.ok ? { map_note: `globe map not moved: ${map.reason}` } : {}),
        },
        card: weatherCard(api, rows),
      };
    },

    async find_extreme(a, signal) {
      const kind = extremeKind(a.kind);
      if (!kind) throw new Error(`unknown kind "${a.kind}"`);
      const at = viewerInstant(a);
      let map = null;
      if (at) { map = setMapTime(api, at); if (!map.ok) throw new Error(`that time isn't on the map: ${map.reason}`); }
      const K = EXTREMES[kind];
      if (!api.layers[K.layer]) api.setLayer(K.layer, true);
      const count = clamp(Math.round(+a.count || 3), 1, 5);
      const { reg, picked, median } = await scanExtreme(api, kind, a.region, count);
      const names = await Promise.all(picked.map((p) => nearName(p.lat, p.lon, signal)));
      const spots = picked.map((p, k) => ({ ...p, ...names[k] }));
      markers.set(spots.map((s) => placeMarker(s, K.unit(s.value), K.grid === 'aq' ? aqiCategory(s.value).color : null)));
      if (reg.country) api.frameArea({ lat: reg.country.lat, lon: reg.country.lon }, Math.max(reg.country.radius, 2 * DEG));
      else if (reg.state) api.frameArea({ lat: reg.state.lat, lon: reg.state.lon }, Math.max(reg.state.radius, 1 * DEG));
      else framePoints(api, spots, 10);
      const timeLabel = map?.time || api.timeLabel();
      const card = el('div', { class: 'chat-card' },
        el('div', { class: 'cc-title', text: `${kind.replace('_', ' ')} · ${reg.label} · ${timeLabel}` }),
        el('ol', { class: 'cc-list' }, ...spots.map((s) => el('li', {}, el('button', {
          class: 'cc-row', onclick: () => api.openPlace({ lat: s.lat, lon: s.lon, name: s.name, sub: s.sub }, 1.8),
        }, el('span', { class: 'cc-name' }, el('b', { text: s.name }), el('small', { text: s.sub })), el('span', { class: 'cc-val', text: K.unit(s.value) }))))),
        el('div', { class: 'cc-src', text: `Globe map: ${K.grid === 'aq' ? 'NOAA GEFS-Aerosols (PM2.5/PM10)' : 'NOAA GFS'}, ~28 km grid · typical ${K.what} here: ${K.unit(median)}` }));
      return {
        data: { kind: kind.replace('_', ' '), region: reg.label, map_time: timeLabel, places: spots.map((s) => ({ place: label(s), value: K.unit(s.value) })),
          typical_value_in_region: K.unit(median), note: `from the globe map (model grid, ~28 km), land only${K.grid === 'aq' ? '; US AQI: lower = cleaner air' : ''}` },
        card,
      };
    },

    async fly_to(a, signal) {
      const q = String(a.place || a.name || '').trim();
      const b = await exactBorder(api, q, { states: true });
      if (b?.type === 'country') { markers.clear(); api.selectCountry(b.item.i); return { data: { shown: b.item.name, type: 'country' } }; }
      if (b?.type === 'state') { markers.clear(); api.selectState(b.item); return { data: { shown: `${b.item.name}, ${api.borders.countries[b.item.country]?.name}`, type: b.item.type || 'state' } }; }
      const p = await resolvePlace(api, q, signal);
      markers.clear();
      if (p.radius && p.radius > 3 * DEG) api.frameArea({ lat: p.lat, lon: p.lon }, p.radius); // continents, seas, big regions
      else api.openPlace({ lat: p.lat, lon: p.lon, name: p.name, sub: p.sub }, 1.8);
      return { data: { shown: label(p), lat: +p.lat.toFixed(2), lon: +p.lon.toFixed(2) } };
    },

    async set_layers(a) {
      const map = { temperature: 'temp', temp: 'temp', air_quality: 'aq', aq: 'aq', aqi: 'aq', wind: 'wind', cyclones: 'cyclones', storms: 'cyclones', rivers: 'rivers', borders: 'borders' };
      const changed = [];
      for (const [k, v] of Object.entries(a || {})) {
        const name = map[k];
        if (!name || typeof v !== 'boolean' && v !== 'true' && v !== 'false') continue;
        const on = v === true || v === 'true';
        if (api.layerDisabled(name)) { changed.push(`${k}: unavailable`); continue; }
        if (api.layers[name] !== on) api.setLayer(name, on);
        changed.push(`${k}: ${on ? 'on' : 'off'}`);
      }
      const now = Object.entries({ temperature: 'temp', air_quality: 'aq', wind: 'wind', cyclones: 'cyclones', rivers: 'rivers', borders: 'borders' })
        .filter(([, n]) => api.layers[n]).map(([k]) => k);
      return { data: { changed, layers_on: now, note: 'temperature and air quality cannot both be on' } };
    },

    async set_time(a) {
      const at = viewerInstant(a) || new Date();
      const r = setMapTime(api, at);
      if (!r.ok) throw new Error(r.reason);
      return { data: { map_time: r.time } };
    },

    async storms() {
      if (!api.layers.cyclones) api.setLayer('cyclones', true);
      const c = api.cyclones;
      if (c.status !== 'ok') throw new Error(c.error || 'cyclone data is unavailable');
      const active = c.storms.filter((s) => s.active);
      if (active.length) framePoints(api, active, 15);
      return {
        data: active.length
          ? { active: active.map((s) => ({ name: s.name, category: s.category, peak_wind: s.peakWindKmh ? fmtSpeedKmh(s.peakWindKmh) : null, near: s.countries || null, position: fmtLatLon(s.lat, s.lon) })) }
          : { active: [], note: 'No active tropical cyclones worldwide right now (GDACS).' },
      };
    },

    async river_info(a) {
      const R = api.rivers;
      await R.load();
      const q = String(a.name || '').replace(/\b(river|rio|nadi)\b/gi, '').trim() || a.name;
      const rv = R.search(q, 1)[0] || R.search(String(a.name), 1)[0];
      if (!rv) throw new Error(`no river called "${a.name}" among the ~1,400 major rivers on the globe`);
      api.selectRiver(rv.i);
      const d = (await R.loadDetails().catch(() => null))?.[rv.q] || {};
      const km = (v) => (v == null ? null : units.system === 'imperial' ? `${Math.round(v / 1.609).toLocaleString()} mi` : `${Math.round(v).toLocaleString()} km`);
      const tribs = [...(d.tribs || [])].sort((x, y) => (y.len || 0) - (x.len || 0)).slice(0, 6).map((t) => (t.len ? `${t.name} (${km(t.len)})` : t.name));
      return {
        data: {
          river: d.name || rv.name, description: d.desc || null, countries: d.countries || [], length: km(d.len),
          basin_area: d.area ? `${Math.round(d.area).toLocaleString()} km²` : null, average_discharge: d.dis ? `${Math.round(d.dis).toLocaleString()} m³/s` : null,
          source: (d.origin || []).map((o) => o.name).slice(0, 3), mouth: (d.mouth || []).map((m) => m.name).slice(0, 2),
          longest_tributaries: tribs, dams_on_map: (d.dams || []).length, some_dams: (d.dams || []).slice(0, 4).map((x) => x.name),
        },
      };
    },

    async country_info(a) {
      const hit = await exactBorder(api, a.name, { states: true }) || (await api.borders.load(), api.borders.search(String(a.name), 1)[0]);
      if (!hit) throw new Error(`"${a.name}" isn't a country or state/province I know`);
      markers.clear();
      if (hit.type === 'state') {
        const s = hit.item;
        api.selectState(s);
        const wx = api.modelAt(s.lat, s.lon);
        return { data: { name: s.name, type: s.type || 'state', country: api.borders.countries[s.country]?.name, capital: s.capName,
          map_weather_near_centre: wx ? `${fmtTemp(wx.t2m)}${wx.aqi != null ? `, AQI ${Math.round(wx.aqi)}` : ''} (${wx.when})` : null } };
      }
      const c = hit.item;
      api.selectCountry(c.i);
      const caps = capitalsOf(api, c);
      const wx = caps[0] ? api.modelAt(caps[0].lat, caps[0].lon) : null;
      return {
        data: {
          country: c.name, official_name: c.formal || c.longName, continent: c.continent, region: c.subregion,
          capital: caps.map((k) => k.name).join(', ') || null, population: fmtPop(c.pop), population_year: c.popYear,
          gdp: fmtGdp(c.gdp), gdp_year: c.gdpYear, income_group: c.income, states_or_provinces: c.nStates || null,
          map_weather_at_capital: wx ? `${fmtTemp(wx.t2m)}${wx.aqi != null ? `, AQI ${Math.round(wx.aqi)}` : ''} (${wx.when})` : null,
        },
      };
    },
  };

  /** Run one tool call; unknown tools and bad arguments become errors the model can read. */
  return async function run(call, signal) {
    const f = tools[call.name];
    if (!f) throw new Error(`unknown tool "${call.name}"`);
    return f(call.arguments || {}, signal);
  };
}
