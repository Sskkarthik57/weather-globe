import { defineConfig } from 'vite';
import { compact, mergeTrails } from './relay/worker.js';

// `npm run dev` only: a stand-in for the air-traffic relay (relay/worker.js + relay/snapshot.mjs), so the
// Flights layer can be tried on localhost without touching the live relay. It asks OpenSky at most once
// every 5 minutes and builds trails while it runs.
function devFlightsRelay() {
  let snap = null, at = 0, pending = null, trails = null;
  const send = (res, status, body) => { res.statusCode = status; res.setHeader('Content-Type', 'application/json'); res.end(body); };
  return {
    name: 'dev-flights-relay',
    configureServer(server) {
      server.middlewares.use('/dev-relay', async (req, res) => {
        const url = new URL(req.url, 'http://x');
        try {
          if (url.pathname === '/flights') {
            if (!snap || Date.now() - at > 300e3) {
              pending ??= fetch('https://opensky-network.org/api/states/all').then(async (r) => {
                if (!r.ok) throw new Error(`OpenSky answered HTTP ${r.status}`);
                const s = compact(await r.json());
                trails = mergeTrails(trails, s);
                snap = JSON.stringify(s); at = Date.now();
              }).finally(() => { pending = null; });
              await pending;
            }
            return send(res, 200, snap);
          }
          if (url.pathname === '/trails') return send(res, 200, JSON.stringify(trails || { times: [], tr: {} }));
          send(res, 404, '{}');
        } catch (e) {
          send(res, 502, JSON.stringify({ error: e.message }));
        }
      });
    },
  };
}

// base './' makes the built site work from any sub-path (e.g. GitHub Pages /repo-name/)
export default defineConfig({
  base: './',
  plugins: [devFlightsRelay()],
  build: {
    target: 'es2020',
    chunkSizeWarningLimit: 900,
  },
  server: { port: 5173 },
});
