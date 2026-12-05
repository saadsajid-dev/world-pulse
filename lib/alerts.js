// Alerts: after each refresh, compare the new edition with what was already alerted and push what's new.
import { kv, getLatest } from './store.js';
import { sendPush } from './push.js';

const SUB_PREFIX = 'sub:';
const DAILY_CAP = 8;                       // per device
const STORY_TTL = 48 * 3600e3;             // don't alert the same story twice within 2 days
const DEFAULT_PREFS = { critical: true, major: true, starred: true, quiet: true };

function hash(s) { let h = 2166136261; for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); } return (h >>> 0).toString(36); }
const words = s => new Set(String(s).toLowerCase().match(/[a-z0-9']{4,}/g) || []);
const same = (a, b) => { const A = words(a), B = words(b); if (!A.size || !B.size) return false; let k = 0; A.forEach(x => B.has(x) && k++); return k / Math.min(A.size, B.size) >= .5; };
const RANK = { none: 0, green: 1, orange: 2, red: 3 };
const short = n => ({ 'United States of America': 'United States', 'Dem. Rep. Congo': 'DR Congo', 'Central African Rep.': 'Central African Republic', 'S. Sudan': 'South Sudan', 'Bosnia and Herz.': 'Bosnia', 'Dominican Rep.': 'Dominican Republic' }[n] || n);
const trim = (s, n) => s.length > n ? s.slice(0, n - 1).replace(/\s+\S*$/, '') + '…' : s;

/* ---------- subscriptions ---------- */
export async function saveSubscription(env, { subscription, prefs, watch, tz }, origin) {
  if (!subscription?.endpoint || !subscription?.keys?.p256dh || !subscription?.keys?.auth) throw new Error('invalid subscription');
  if (!/^https:\/\//.test(subscription.endpoint)) throw new Error('invalid endpoint');
  const id = hash(subscription.endpoint), key = SUB_PREFIX + id;
  const old = (await kv(env).get(key, 'json')) || {};
  const rec = { ...old, endpoint: subscription.endpoint, keys: subscription.keys, prefs: { ...DEFAULT_PREFS, ...(old.prefs || {}), ...(prefs || {}) },
    watch: Array.isArray(watch) ? watch.slice(0, 40).map(String) : (old.watch || []), tz: String(tz || old.tz || 'UTC').slice(0, 60), since: old.since || Date.now() };
  await kv(env).put(key, JSON.stringify(rec));
  if (origin) await kv(env).put('push:origin', origin);
  return { id, prefs: rec.prefs };
}
export async function removeSubscription(env, endpoint) { await kv(env).delete(SUB_PREFIX + hash(endpoint)); }

async function allSubs(env) {
  const out = []; let cursor;
  do { const l = await kv(env).list({ prefix: SUB_PREFIX, cursor }); for (const k of l.keys) { const v = await kv(env).get(k.name, 'json'); if (v) out.push([k.name, v]); } cursor = l.list_complete ? null : l.cursor; } while (cursor);
  return out;
}

/* ---------- what's new since the last check ---------- */
export function detect(payload, state) {
  const now = Date.now(), news = [];
  const prevLv = state.levels || {};
  // 1) a country turning Critical
  for (const [c, v] of Object.entries(payload.countries || {})) {
    if (v.level === 'red' && prevLv[c] !== 'red' && !(state.redAt?.[c] > now - 24 * 3600e3))
      news.push({ kind: 'critical', country: c, title: `🔴 ${short(c)} is now Critical`, body: trim(v.headline || '', 150) });
  }
  // 2) a new top-severity story anywhere
  const sent = (state.stories || []).filter(s => s.at > now - STORY_TTL);
  for (const e of payload.events || []) {
    if (e.sev < 5 || now - Date.parse(e.t) > 6 * 3600e3) continue;
    if (sent.some(s => same(s.h, e.headline)) || news.some(n => n.kind === 'major' && same(n.body, e.headline))) continue;
    news.push({ kind: 'major', country: e.country, title: `⚠️ Major news · ${short(e.country)}`, body: trim(e.headline, 150), h: e.headline });
  }
  // 3) starred countries: any rise in level (sent only to devices that starred them)
  for (const [c, v] of Object.entries(payload.countries || {})) {
    if (RANK[v.level] > RANK[prevLv[c] || 'none'] && v.level !== 'green')
      news.push({ kind: 'starred', country: c, title: `★ ${short(c)} is now ${v.level === 'red' ? 'Critical' : 'Emerging'}`, body: trim(v.headline || '', 150) });
  }
  const levels = Object.fromEntries(Object.entries(payload.countries || {}).map(([c, v]) => [c, v.level]));
  const redAt = { ...(state.redAt || {}) }; news.filter(n => n.kind === 'critical').forEach(n => redAt[n.country] = now);
  const stories = [...sent, ...news.filter(n => n.kind === 'major').map(n => ({ h: n.h, at: now }))].slice(-300);
  return { news, next: { levels, redAt, stories, edition: payload.updated, init: true } };
}

function inQuietHours(tz) {
  try { const h = +new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour: 'numeric', hour12: false }).format(new Date()); return h >= 23 || h < 7; } catch { return false; }
}
const localDay = tz => { try { return new Intl.DateTimeFormat('en-CA', { timeZone: tz }).format(new Date()); } catch { return new Date().toISOString().slice(0, 10); } };

/** Check the current edition and notify subscribers. Safe to call after every refresh. */
export async function runAlerts(env, { payload } = {}) {
  payload ||= await getLatest(env);
  if (!payload?.countries) return { sent: 0, reason: 'no edition' };
  const state = (await kv(env).get('alerts:state', 'json')) || {};
  if (state.edition === payload.updated) return { sent: 0, reason: 'already checked' };
  const { news, next } = detect(payload, state);
  await kv(env).put('alerts:state', JSON.stringify(next));
  if (!state.init) return { sent: 0, reason: 'first run: baseline saved' };   // never flood on the first check
  if (!news.length) return { sent: 0, reason: 'nothing new' };

  const origin = (await kv(env).get('push:origin')) || 'https://world-pulse.saadsajid47.workers.dev';
  let sent = 0, removed = 0;
  for (const [key, sub] of await allSubs(env)) {
    const p = { ...DEFAULT_PREFS, ...(sub.prefs || {}) }, watch = new Set(sub.watch || []);
    let mine = news.filter(n => n.kind === 'starred' ? p.starred && watch.has(n.country) : n.kind === 'critical' ? p.critical : p.major);
    // one alert per country per check: starred beats critical beats major
    const byC = new Map(); for (const n of mine) { const o = byC.get(n.country); if (!o || (n.kind === 'starred') || (n.kind === 'critical' && o.kind === 'major')) byC.set(n.country, n); }
    mine = [...byC.values()];
    if (!mine.length) continue;
    if (p.quiet && inQuietHours(sub.tz)) continue;
    const day = localDay(sub.tz); if (sub.day !== day) { sub.day = day; sub.count = 0; }
    const room = DAILY_CAP - (sub.count || 0); if (room <= 0) continue;
    // several at once -> one summary notification instead of a burst
    const msg = mine.length === 1 || room === 1
      ? { title: mine[0].title, body: mine[0].body, url: `/?c=${encodeURIComponent(mine[0].country)}`, tag: 'wp-' + mine[0].country }
      : { title: `🌍 ${mine.length} new alerts`, body: mine.slice(0, 4).map(n => n.title.replace(/^\S+\s/, '')).join(' · '), url: '/', tag: 'wp-batch' };
    try {
      const st = await sendPush(env, sub, msg, origin);
      if (st === 404 || st === 410) { await kv(env).delete(key); removed++; continue; }
      if (st >= 200 && st < 300) { sent++; sub.count = (sub.count || 0) + 1; sub.last = Date.now(); sub.lastStatus = st; await kv(env).put(key, JSON.stringify(sub)); }
      else { sub.lastStatus = st; await kv(env).put(key, JSON.stringify(sub)); }
    } catch (e) { /* one bad subscription shouldn't stop the rest */ }
  }
  return { sent, removed, news: news.length };
}

/** A test notification to one device. */
export async function sendTest(env, endpoint) {
  const sub = await kv(env).get(SUB_PREFIX + hash(endpoint), 'json');
  if (!sub) return { ok: false, error: 'not subscribed' };
  const origin = (await kv(env).get('push:origin')) || 'https://world-pulse.saadsajid47.workers.dev';
  const st = await sendPush(env, sub, { title: '🌍 World Pulse alerts are on', body: 'You’ll be told when a country turns Critical, when major news breaks, and when your starred countries escalate.', url: '/', tag: 'wp-test' }, origin);
  return { ok: st >= 200 && st < 300, status: st };
}
