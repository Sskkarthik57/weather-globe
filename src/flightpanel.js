// The "Flight" card: callsign, airline, route (from -> to with progress), aircraft type and photo, and live
// altitude / speed / heading, plus Follow. Live numbers come from the air-traffic snapshot; the airline,
// route and aircraft come from adsbdb.com (community database: may be missing or out of date).
import { el, units, fmtSpeedKmh, compass, fmtLatLon } from './util.js';
import { lookupFacts, distKm } from './flights.js';

const fmtInt = (v) => Math.round(v).toLocaleString();
function fmtAlt(m) {
  if (m == null) return '—';
  const ft = m * 3.28084;
  return units.system === 'imperial' ? `${fmtInt(Math.round(ft / 100) * 100)} ft`
    : `${fmtInt(Math.round(m / 10) * 10)} m · FL${String(Math.round(ft / 100)).padStart(3, '0')}`;
}
function fmtVrate(ms) {
  if (Math.abs(ms) < 1) return 'level';
  const v = units.system === 'imperial' ? `${fmtInt(Math.abs(ms) * 196.85)} ft/min` : `${Math.abs(ms).toFixed(0)} m/s`;
  return ms > 0 ? `climbing ${v}` : `descending ${v}`;
}
function fmtDist(km) { return units.system === 'imperial' ? `${fmtInt(km / 1.609)} mi` : `${fmtInt(km)} km`; }
function fmtDur(h) {
  const m = Math.round(h * 60);
  return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, '0')} min`;
}
const apName = (a) => [a.city || a.name, a.country].filter(Boolean).join(', ');

/** Cross-track distance (km) of point p from the great circle a -> b. */
function crossTrackKm(a, b, p) {
  const R = 6371, d13 = distKm(a, p) / R;
  const brg = (x, y) => {
    const p1 = x.lat * Math.PI / 180, p2 = y.lat * Math.PI / 180, dl = (y.lon - x.lon) * Math.PI / 180;
    return Math.atan2(Math.sin(dl) * Math.cos(p2), Math.cos(p1) * Math.sin(p2) - Math.sin(p1) * Math.cos(p2) * Math.cos(dl));
  };
  return Math.abs(Math.asin(Math.sin(d13) * Math.sin(brg(a, p) - brg(a, b)))) * R;
}

export class FlightPanel {
  constructor(root, { follow, fly, onFacts }) {
    this.root = root;
    this.follow = follow;      // (on) => void
    this.fly = fly;            // (lat, lon) => void
    this.onFacts = onFacts;    // (facts) => void   (route known: draw it on the globe)
    this.info = null;
    this.facts = null;
    this.following = false;
    this.token = 0;
  }

  /** Show aircraft `info` (from Flights.info). */
  async show(info) {
    const tok = ++this.token;
    this.info = info;
    this.facts = null;
    this.render();
    const facts = await lookupFacts(info.hex, info.callsign);
    if (tok !== this.token) return;
    this.facts = facts;
    this.onFacts?.(facts);
    this.render();
  }

  /** New live numbers for the same plane (or null if it has landed / left the feed). */
  update(info, lost = false) {
    if (!this.info) return;
    if (info) this.info = info;
    this.lost = lost;
    this.renderLive();
  }

  setFollowing(on) {
    this.following = on;
    const b = this.root.querySelector('.fl-follow');
    if (b) { b.setAttribute('aria-pressed', String(on)); b.textContent = on ? 'Following ✓' : 'Follow'; }
  }

  rerender() { if (this.info) this.render(); }

  render() {
    const i = this.info, f = this.facts;
    const r = f?.route, a = f?.aircraft;
    const root = this.root;
    root.replaceChildren();
    const title = r?.flightNo && r.flightNo !== i.callsign ? `${r.flightNo}` : (i.callsign || i.hex.toUpperCase());
    root.append(el('div', { class: 'fl-head' },
      el('div', { class: 'fl-title' },
        el('h2', { class: 'fl-callsign', text: title }),
        el('div', { class: 'fl-sub', text: [r?.airline, title !== i.callsign && i.callsign ? `callsign ${i.callsign}` : null].filter(Boolean).join(' · ') || (f ? 'Airline not in the database' : 'Looking up airline and route…') })),
      el('button', { class: 'fl-follow btn-chip', 'aria-pressed': String(this.following), text: this.following ? 'Following ✓' : 'Follow', title: 'Keep the camera on this plane', onclick: () => this.follow(!this.following) })));

    // route
    if (r?.origin && r?.destination) {
      const o = r.origin, d = r.destination;
      const route = el('div', { class: 'fl-route' },
        el('button', { class: 'fl-ap', title: `${o.name} — fly there`, onclick: () => this.fly(o.lat, o.lon) },
          el('b', { text: o.iata || o.icao }), el('span', { text: apName(o) })),
        el('div', { class: 'fl-bar' }, el('i', { class: 'fl-bar-fill' }), el('span', { class: 'fl-bar-plane', text: '✈' })),
        el('button', { class: 'fl-ap end', title: `${d.name} — fly there`, onclick: () => this.fly(d.lat, d.lon) },
          el('b', { text: d.iata || d.icao }), el('span', { text: apName(d) })));
      root.append(route, el('div', { class: 'fl-progress note' }));
    } else if (f) {
      root.append(el('p', { class: 'note', text: 'Route unknown for this callsign (private, cargo, military or not in the database).' }));
    } else {
      root.append(el('div', { class: 'skeleton' }));
    }

    root.append(el('div', { class: 'fl-live' }));

    // aircraft
    if (a) {
      root.append(el('div', { class: 'fl-section', text: 'Aircraft' }));
      const box = el('div', { class: 'fl-aircraft' });
      if (a.photo) {
        box.append(el('a', { href: a.photoLarge || a.photo, target: '_blank', rel: 'noopener', class: 'fl-photo' },
          el('img', { src: a.photo, alt: `${a.manufacturer || ''} ${a.type || ''} ${a.registration || ''}`.trim(), loading: 'lazy', referrerpolicy: 'no-referrer', onerror: (e) => e.target.closest('.fl-photo').remove() })));
      }
      box.append(el('dl', { class: 'fl-dl' },
        ...this.rows([
          ['Type', [a.manufacturer, a.type].filter(Boolean).join(' ') + (a.icaoType ? ` (${a.icaoType})` : '')],
          ['Registration', a.registration],
          ['Operator', [a.owner, a.ownerCountry].filter(Boolean).join(', ')],
        ])));
      root.append(box);
    }
    root.append(el('p', { class: 'note', text: `Live position: OpenSky Network. Airline, route and aircraft: adsbdb.com${a?.photo ? ', photo: airport-data.com' : ''}. Routes come from flight-number schedules and can be wrong. Not for navigation.` }));
    this.renderLive();
  }

  rows(list) { return list.filter(([, v]) => v).flatMap(([k, v]) => [el('dt', { text: k }), el('dd', { text: v })]); }

  renderLive() {
    const i = this.info;
    const live = this.root.querySelector('.fl-live');
    if (!i || !live) return;
    const age = Math.round(i.posAge || 0);
    live.replaceChildren(
      el('div', { class: 'fl-section', text: this.lost ? 'Last seen' : 'Now' }),
      el('dl', { class: 'fl-dl fl-grid' }, ...this.rows([
        ['Altitude', fmtAlt(i.alt)],
        ['Speed', fmtSpeedKmh(i.speed * 3.6)],
        ['Heading', `${Math.round(i.track)}° ${compass(i.track)}`],
        ['Vertical', fmtVrate(i.vrate)],
        ['Position', fmtLatLon(i.lat, i.lon)],
        ['Registered in', i.country],
        ['Squawk', i.squawk],
        ['ICAO address', i.hex.toUpperCase()],
      ])),
      el('p', { class: 'note', text: this.lost ? 'This plane is no longer in the feed (it may have landed or flown out of receiver range).'
        : age > 90 ? `Estimated from its last report ${Math.round(age / 60)} min ago, moving along its heading at its speed.` : 'Live (updated every few minutes; the plane keeps moving between updates).' }),
    );
    // route progress
    const r = this.facts?.route;
    const prog = this.root.querySelector('.fl-progress');
    if (r?.origin && r?.destination && prog) {
      const flown = distKm(r.origin, i), left = distKm(i, r.destination);
      const frac = flown / Math.max(1, flown + left);
      this.root.querySelector('.fl-bar-fill').style.width = `${(frac * 100).toFixed(1)}%`;
      this.root.querySelector('.fl-bar-plane').style.left = `${(frac * 100).toFixed(1)}%`;
      // far off the line between the airports, or behind the origin: the schedule doesn't match this plane
      const off = crossTrackKm(r.origin, r.destination, i) > 600 || left > distKm(r.origin, r.destination) + 150;
      // (time to go only at cruise: right after take-off the speed says little about the rest of the trip)
      const eta = i.alt > 6000 && i.speed > 140 && left > 50 ? ` · about ${fmtDur(left / (i.speed * 3.6))} to go at this speed` : '';
      prog.textContent = off ? 'This plane is far from the usual route for this flight number, so the route shown may be out of date.'
        : `${fmtDist(flown)} flown · ${fmtDist(left)} to go${eta}`;
    }
  }
}
