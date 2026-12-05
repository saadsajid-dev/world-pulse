// /api/push/* : alert subscriptions for this device
import { json } from '../../lib/store.js';
import { vapidKeys } from '../../lib/push.js';
import { saveSubscription, removeSubscription, sendTest } from '../../lib/alerts.js';

export async function pushKey({ env }) {
  try { return json({ ok: true, key: (await vapidKeys(env)).pub }); } catch (e) { return json({ ok: false, error: String(e.message || e) }, 500); }
}
export async function pushSubscribe({ env, request }) {
  try { const b = await request.json(); return json({ ok: true, ...(await saveSubscription(env, b, new URL(request.url).origin)) }); }
  catch (e) { return json({ ok: false, error: String(e.message || e) }, 400); }
}
export async function pushUnsubscribe({ env, request }) {
  try { const b = await request.json(); await removeSubscription(env, String(b.endpoint || '')); return json({ ok: true }); }
  catch (e) { return json({ ok: false, error: String(e.message || e) }, 400); }
}
export async function pushTest({ env, request }) {
  try { const b = await request.json(); return json(await sendTest(env, String(b.endpoint || ''))); }
  catch (e) { return json({ ok: false, error: String(e.message || e) }, 400); }
}
