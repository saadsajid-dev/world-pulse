// node test/alerts.test.mjs — alert detection and delivery with an in-memory KV and a fake push service
import { runAlerts, saveSubscription } from '../lib/alerts.js';
import { b64u } from '../lib/push.js';
import crypto from 'node:crypto';
const mem = new Map();
const NEWS = { async get(k, t) { const v = mem.get(k); return v == null ? null : t === 'json' ? JSON.parse(v) : v; }, async put(k, v) { mem.set(k, v); }, async delete(k) { mem.delete(k); },
  async list({ prefix }) { return { keys: [...mem.keys()].filter(k => k.startsWith(prefix)).map(name => ({ name })), list_complete: true }; } };
const env = { NEWS };
const pushes = [];
globalThis.fetch = async (url, opt) => {
  // check the VAPID signature like a push service would
  const m = opt.headers.Authorization.match(/^vapid t=([^.]+)\.([^.]+)\.([^,]+), k=(.+)$/);
  const pub = crypto.createPublicKey({ key: { kty: 'EC', crv: 'P-256', x: b64u(Buffer.from(m[4].replace(/-/g, '+').replace(/_/g, '/'), 'base64').subarray(1, 33)), y: b64u(Buffer.from(m[4].replace(/-/g, '+').replace(/_/g, '/'), 'base64').subarray(33)) }, format: 'jwk' });
  const ok = crypto.verify('sha256', Buffer.from(`${m[1]}.${m[2]}`), { key: pub, dsaEncoding: 'ieee-p1363' }, Buffer.from(m[3].replace(/-/g, '+').replace(/_/g, '/'), 'base64'));
  pushes.push({ url, sigOK: ok, aud: JSON.parse(Buffer.from(m[2], 'base64')).aud });
  return new Response('', { status: url.includes('gone') ? 410 : 201 });
};
const ua = crypto.createECDH('prime256v1'); ua.generateKeys();
const keys = { p256dh: b64u(ua.getPublicKey()), auth: b64u(crypto.randomBytes(16)) };
await saveSubscription(env, { subscription: { endpoint: 'https://web.push.apple.com/abc', keys }, prefs: { quiet: false }, watch: ['Australia'], tz: 'Australia/Sydney' }, 'https://wp.example');
await saveSubscription(env, { subscription: { endpoint: 'https://fcm.googleapis.com/gone', keys }, prefs: { quiet: false }, tz: 'UTC' }, 'https://wp.example');
const now = Date.now(), iso = h => new Date(now - h * 3600e3).toISOString();
const ed = (updated, countries, events = []) => ({ updated, countries, events });
console.log('1st', await runAlerts(env, { payload: ed('a', { Iran: { level: 'orange', headline: 'x' }, Australia: { level: 'green', headline: 'y' } }) }));
console.log('2nd', await runAlerts(env, { payload: ed('b', { Iran: { level: 'red', headline: 'Iran strikes Gulf bases' }, Australia: { level: 'orange', headline: 'Bushfires force evacuations' } },
  [{ country: 'Sudan', sev: 5, t: iso(1), headline: 'Dozens killed in El Fasher shelling' }]) }));
console.log('pushes', pushes);
console.log('3rd (same story again)', await runAlerts(env, { payload: ed('c', { Iran: { level: 'red', headline: 'Iran strikes Gulf bases' }, Australia: { level: 'orange', headline: 'x' } }, [{ country: 'Sudan', sev: 5, t: iso(1), headline: 'Dozens killed in El Fasher shelling, say medics' }]) }));
console.log('subs left', [...mem.keys()].filter(k => k.startsWith('sub:')).length);
