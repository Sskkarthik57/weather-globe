// Country info card: flag, key facts, live weather at the capital (from the map's model data at the
// slider time), a Wikipedia summary, and the country's states/provinces with their capitals.
import { el, units, fmtTemp, fmtSpeedKmh, compass, aqiCategory } from './util.js';
import { BORDER_COLORS } from './borders.js';

const WIKI = 'https://en.wikipedia.org/api/rest_v1/page/summary/';
const wikiCache = new Map();
function wikiSummary(title) {
  if (!wikiCache.has(title)) {
    wikiCache.set(title, fetch(WIKI + encodeURIComponent(title), { headers: { Accept: 'application/json' } })
      .then((r) => (r.ok ? r.json() : null)).catch(() => null));
  }
  return wikiCache.get(title);
}

const fmtPop = (n) => n == null ? null : n >= 1e9 ? `${(n / 1e9).toFixed(2)} billion` : n >= 1e6 ? `${(n / 1e6).toFixed(n >= 1e8 ? 0 : 1)} million` : Math.round(n).toLocaleString();
const fmtArea = (km2) => !km2 ? null : units.system === 'imperial'
  ? `${Math.round(km2 / 2.59).toLocaleString()} mi²` : `${Math.round(km2).toLocaleString()} km²`;
const fmtDensity = (pop, km2) => !pop || !km2 ? null : units.system === 'imperial'
  ? `${Math.round(pop / (km2 / 2.59)).toLocaleString()} / mi²` : `${Math.round(pop / km2).toLocaleString()} / km²`;
const fmtGdp = (md) => !md ? null : md >= 1e6 ? `$${(md / 1e6).toFixed(2)} trillion` : md >= 1e3 ? `$${Math.round(md / 1e3).toLocaleString()} billion` : `$${Math.round(md).toLocaleString()} million`;
const DISPUTED = new Set(['IND', 'PAK', 'CHN', 'KAS']); // countries whose outline differs between the two views

export class CountryPanel {
  /** h: { fly(lat, lon, dist), forecast(capital), state(state), weather(lat, lon) -> {t2m, u10, v10, aqi, when} | null } */
  constructor(root, h) { this.root = root; this.h = h; this.last = null; }

  rerender() { if (this.last) this.show(...this.last); }

  loading(name) {
    this.last = null;
    this.root.replaceChildren(el('h2', { class: 'place-title', text: name || 'Country' }),
      el('div', { class: 'skeleton', style: 'height:64px' }), el('div', { class: 'skeleton' }), el('div', { class: 'skeleton', style: 'width:60%' }));
  }

  /** c: country; ctx: { capitals: [capital], states: [state] | null (still loading), view: {name}, viewIndex } */
  show(c, ctx) {
    const keepScroll = this.last?.[0] === c ? this.root.scrollTop : 0;
    this.last = [c, ctx];
    const r = this.root;
    r.replaceChildren();

    // ---- head: flag + names
    const flag = c.iso2 ? el('img', {
      class: 'ct-flag', alt: `Flag of ${c.name}`, src: `https://flagcdn.com/w160/${c.iso2}.png`,
      srcset: `https://flagcdn.com/w320/${c.iso2}.png 2x`, loading: 'eager', decoding: 'async',
    }) : null;
    if (flag) flag.onerror = () => flag.remove();
    const sub = [c.formal && c.formal !== c.name ? c.formal : null,
      c.type && /dependency|lease/i.test(c.type) && c.sovereign && c.sovereign !== c.name ? `Territory of ${c.sovereign}` : null].filter(Boolean).join(' · ');
    r.append(el('div', { class: 'ct-head' }, flag,
      el('div', { class: 'ct-names' },
        el('div', { class: 'rv-title-row' }, el('span', { class: 'rv-swatch', style: `background:${BORDER_COLORS.sel};box-shadow:0 0 10px ${BORDER_COLORS.selGlow}` }),
          el('h2', { class: 'place-title', text: c.name })),
        sub ? el('div', { class: 'place-sub', text: sub }) : null,
        el('div', { class: 'place-sub', text: [...new Set([c.continent, c.subregion].filter(Boolean))].join(' · ') })),
    ));

    // ---- live weather at the capital
    this.wxBox = el('div', { class: 'ct-wx' });
    r.append(this.wxBox);
    this.refreshWeather();

    // ---- facts
    const area = c.area[ctx.viewIndex] || c.area.find(Boolean);
    const stats = [
      ['Capital', ctx.capitals.length ? ctx.capitals.map((k) => k.name).join(', ') : null],
      ['Population', fmtPop(c.pop) ? `${fmtPop(c.pop)}${c.popYear ? ` (${c.popYear})` : ''}` : null],
      ['Area', fmtArea(area)],
      ['Density', fmtDensity(c.pop, area)],
      ['GDP', fmtGdp(c.gdp) ? `${fmtGdp(c.gdp)}${c.gdpYear ? ` (${c.gdpYear})` : ''}` : null],
      ['States & provinces', c.nStates || null],
    ].filter(([, v]) => v != null);
    if (stats.length) r.append(el('dl', { class: 'stats ct-stats' }, ...stats.map(([k, v]) => el('div', {}, el('dt', { text: k }), el('dd', { text: String(v) })))));
    if (DISPUTED.has(c.a3)) {
      r.append(el('p', { class: 'note ct-pov' }, el('span', { class: 'ct-pov-dot' }), `Outline and area shown in this view: ${ctx.view.name}. You can switch views in Settings or the legend.`));
    }

    // ---- Wikipedia summary
    const extract = el('p', { class: 'rv-extract' });
    r.append(extract);
    const title = c.admin || c.name;
    wikiSummary(title).then((w) => {
      if (this.last?.[0] !== c) return;
      if (!w?.extract) { extract.remove(); return; }
      extract.textContent = w.extract;
      extract.append(' ', el('a', { href: w.content_urls?.desktop?.page || `https://en.wikipedia.org/wiki/${encodeURIComponent(title)}`, target: '_blank', rel: 'noopener', text: 'Wikipedia ↗' }));
      if (w.extract.length > 240) {
        extract.classList.add('clamp');
        const more = el('button', { class: 'link-btn rv-more', text: 'More', 'aria-expanded': 'false' });
        more.onclick = () => { const open = extract.classList.toggle('clamp') === false; more.textContent = open ? 'Less' : 'More'; more.setAttribute('aria-expanded', String(open)); };
        extract.after(more);
      }
    });

    // ---- states / provinces
    if (c.nStates) {
      r.append(el('div', { class: 'rv-section' }, el('span', { text: `States & provinces · ${ctx.states ? ctx.states.length : c.nStates}` }),
        el('span', { class: 'rv-key' }, el('i', { class: 'ct-dash' }), 'dashed on the map')));
      if (!ctx.states) {
        r.append(el('div', { class: 'skeleton' }), el('div', { class: 'skeleton', style: 'width:70%' }));
      } else {
        const ul = el('ul', { class: 'rv-tribs ct-states' });
        const sorted = [...ctx.states].sort((a, b) => a.name.localeCompare(b.name));
        const LIMIT = 40;
        const add = (list) => {
          for (const s of list) {
            const capName = s.capName;
            ul.append(el('li', { 'data-s': String(s.i) }, el('button', {
              class: 'drawn', title: `Show ${s.name} on the globe`, onclick: () => { this.h.state(s); this.focusState(s.i); },
            }, el('span', { class: 'rv-trib-name', text: s.name }),
            el('span', { class: 'rv-trib-meta', text: [capName ? `★ ${capName}` : null, s.type].filter(Boolean).join(' · ') || '—' }))));
          }
        };
        add(sorted.slice(0, LIMIT));
        r.append(ul);
        if (sorted.length > LIMIT) {
          const btn = el('button', { class: 'chip-btn', text: `Show all ${sorted.length}` });
          btn.onclick = () => { add(sorted.slice(LIMIT)); btn.remove(); };
          r.append(btn);
        }
      }
    }

    r.append(el('p', { class: 'note', text: 'Borders, capitals and facts: Natural Earth 1:10m (public domain). Population and GDP are Natural Earth estimates. Summary: Wikipedia (CC BY-SA). Flag: flagcdn.com.' }));
    r.scrollTop = keepScroll;
  }

  /** Re-read the model values at the capital (slider moved, or a forecast step finished loading). */
  refreshWeather() {
    const box = this.wxBox;
    const [c, ctx] = this.last || [];
    if (!box || !c || !box.isConnected) return;
    const cap = ctx.capitals[0];
    const at = cap ? { lat: cap.lat, lon: cap.lon, name: cap.name } : { lat: c.lat, lon: c.lon, name: c.name };
    const w = this.h.weather(at.lat, at.lon);
    if (!w || w.t2m == null) { box.hidden = true; return; }
    box.hidden = false;
    const kids = [el('div', { class: 'ct-wx-label', text: `${cap ? `Weather in ${cap.name}` : `Weather in ${c.name}`} · ${w.when}` })];
    const row = el('div', { class: 'ct-wx-row' }, el('span', { class: 'ct-wx-temp', text: fmtTemp(w.t2m) }));
    const chips = el('div', { class: 'ct-wx-chips' });
    if (w.u10 != null) {
      const spd = Math.hypot(w.u10, w.v10);
      const from = (Math.atan2(-w.u10, -w.v10) * 180 / Math.PI + 360) % 360;
      chips.append(el('span', { class: 'ct-chip', text: `Wind ${fmtSpeedKmh(spd * 3.6)} ${compass(from)}` }));
    }
    if (w.aqi != null) {
      const cat = aqiCategory(w.aqi);
      chips.append(el('span', { class: 'ct-chip aq', style: `--c:${cat.color}`, title: cat.advice }, el('i'), `AQI ${Math.round(w.aqi)} · ${cat.short || cat.name}`));
    }
    row.append(chips);
    kids.push(row);
    if (cap) kids.push(el('button', { class: 'chip-btn accent', text: `Full forecast for ${cap.name} →`, onclick: () => this.h.forecast(cap) }));
    box.replaceChildren(...kids);
  }

  /** Mark state si in the list and scroll it into view. */
  focusState(si) {
    const ul = this.root.querySelector('.ct-states');
    if (!ul) return;
    for (const li of ul.children) li.classList.toggle('active', li.dataset.s === String(si));
    ul.querySelector(`[data-s="${si}"]`)?.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'smooth' });
  }
}
