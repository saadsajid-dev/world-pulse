// Cloudflare Worker entry: /api/* runs the news pipeline, everything else is the static site in ./site
import { onRequestGet as news } from '../functions/api/news.js';
import { onRequestPost as refresh, onRequestGet as refreshGet } from '../functions/api/refresh.js';
import { onRequestGet as status } from '../functions/api/status.js';
import { onRequestGet as brief } from '../functions/api/brief.js';
import { pushKey, pushSubscribe, pushUnsubscribe, pushTest } from '../functions/api/push.js';
import { refreshEdition } from '../lib/store.js';
import { runAlerts } from '../lib/alerts.js';

const ROUTES = {
  'GET /api/news': news, 'POST /api/refresh': refresh, 'GET /api/refresh': refreshGet, 'GET /api/status': status, 'GET /api/brief': brief,
  'GET /api/push/key': pushKey, 'POST /api/push/subscribe': pushSubscribe, 'POST /api/push/unsubscribe': pushUnsubscribe, 'POST /api/push/test': pushTest,
};

export default {
  async fetch(request, env, ctx) {
    const { pathname } = new URL(request.url);
    if (pathname.startsWith('/api/')) {
      const fn = ROUTES[`${request.method} ${pathname}`];
      if (!fn) return new Response(JSON.stringify({ ok: false, error: 'not found' }), { status: 404, headers: { 'content-type': 'application/json' } });
      return fn({ env, request, waitUntil: p => ctx.waitUntil(p) });
    }
    return env.ASSETS.fetch(request);
  },
  // every 2 hours: refresh the shared edition if it's stale, then send alerts for anything new
  async scheduled(event, env, ctx) {
    ctx.waitUntil((async () => {
      let payload;
      try { const r = await refreshEdition(env); payload = r.payload; } catch (e) { /* keep the last edition */ }
      try { const a = await runAlerts(env, { payload }); await env.NEWS.put('alerts:last', JSON.stringify({ at: new Date().toISOString(), cron: event.cron, ...a })); } catch (e) {
        await env.NEWS.put('alerts:last', JSON.stringify({ at: new Date().toISOString(), error: String(e.message || e) }));
      }
    })());
  },
};
