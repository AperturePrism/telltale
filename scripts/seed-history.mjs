#!/usr/bin/env node
/**
 * Seed a week of realistic history so the chart can be eyeballed locally.
 *
 *   node scripts/seed-history.mjs [baseUrl]
 *
 * Requires the server to run with ENABLE_BACKFILL=1 (a dev-only flag).
 * Creates a device called "演示 Mac" and fills its last 8 days with
 * plausible work-hour patterns: commute-in, lunch break, evening session.
 */

const BASE = process.argv[2] ?? 'http://localhost:8787';
const USER = process.env.SEED_USER ?? 'admin';
const PASS = process.env.SEED_PASS ?? 'test-password-123';

let cookie = '';

async function req(path, opts = {}) {
  const headers = { ...(opts.headers ?? {}) };
  if (cookie) headers.cookie = cookie;
  if (opts.body && typeof opts.body !== 'string') {
    headers['content-type'] = 'application/json';
    opts.body = JSON.stringify(opts.body);
  }
  const r = await fetch(BASE + path, { ...opts, headers });
  const sc = r.headers.get('set-cookie');
  if (sc) cookie = sc.split(';')[0];
  const text = await r.text();
  let body;
  try { body = JSON.parse(text); } catch { body = text; }
  return { status: r.status, body };
}

/** Segments (minutes from local midnight) for one day. */
function plan(start, end, lunch, evening) {
  const segs = [];
  const push = (status, s, e) => { if (e > s) segs.push({ status, start: s, end: e }); };

  push('offline', 0, start);
  if (lunch) {
    push('online', start, start + 100);
    push('away', start + 100, start + 135);
    push('online', start + 135, end - 45);
  } else {
    push('online', start, end - 45);
  }
  push('away', end - 45, end);
  push('offline', end, evening);
  if (evening < 1440) {
    push('online', evening, Math.min(1440, evening + 145));
    push('offline', Math.min(1440, evening + 145), 1440);
  }
  return segs;
}

async function main() {
  let r = await req('/api/auth/session');
  if (r.body?.setupRequired) {
    await req('/api/auth/setup', { method: 'POST', body: { username: USER, password: PASS } });
    cookie = '';
  }
  r = await req('/api/auth/login', { method: 'POST', body: { username: USER, password: PASS } });
  if (r.status !== 200) throw new Error(`login failed ${r.status} ${JSON.stringify(r.body)}`);

  let { body: devs } = await req('/api/admin/devices');
  let device = devs.devices.find((d) => d.id === 'seed-mac');

  if (!device) {
    const { webcrypto: crypto } = await import('node:crypto');
    const kp = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']);
    const raw = new Uint8Array(await crypto.subtle.exportKey('raw', kp.publicKey));
    const pub = Buffer.from(raw).toString('base64')
      .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    const pc = await req('/api/admin/pair-code', { method: 'POST' });
    const pr = await req('/api/pair', {
      method: 'POST',
      body: { code: pc.body.code, name: '演示 Mac', publicKey: pub, icon: 'laptop_mac', suggestedId: 'seed-mac' },
    });
    if (pr.status !== 200) throw new Error(`pair failed ${pr.status} ${JSON.stringify(pr.body)}`);
    device = { id: pr.body.deviceId };
  } else {
    // Rebuild from scratch so the seed is idempotent.
    await req(`/api/admin/devices/${device.id}`, { method: 'DELETE' });
    const { webcrypto: crypto } = await import('node:crypto');
    const kp = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']);
    const raw = new Uint8Array(await crypto.subtle.exportKey('raw', kp.publicKey));
    const pub = Buffer.from(raw).toString('base64')
      .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    const pc = await req('/api/admin/pair-code', { method: 'POST' });
    const pr = await req('/api/pair', {
      method: 'POST',
      body: { code: pc.body.code, name: '演示 Mac', publicKey: pub, icon: 'laptop_mac', suggestedId: 'seed-mac' },
    });
    if (pr.status !== 200) throw new Error(`re-pair failed ${pr.status} ${JSON.stringify(pr.body)}`);
    device = { id: pr.body.deviceId };
  }

  // Fifteen days of patterns, ending today. The last 7 show in the 7d view;
  // the earlier days supply each column's "same weekday last week" ghost.
  const days = 15;
  const patterns = [];
  for (let i = 0; i < days; i++) {
    const variant = i % 4;
    patterns.push([
      [9 * 60 + 5, 18 * 60 + 20, true, 20 * 60],
      [9 * 60 + 25, 19 * 60, true, 21 * 60],
      [10 * 60, 17 * 60, false, 20 * 60 + 30],
      [8 * 60 + 40, 18 * 60, true, 21 * 60 + 20],
    ][variant]);
  }
  // Today can only be drawn up to now.
  patterns[patterns.length - 1] = [
    9 * 60 + 10,
    Math.min(18 * 60 + 40, new Date().getHours() * 60 + new Date().getMinutes()),
    true,
    1440,
  ];

  let total = 0;
  for (let d = 0; d < patterns.length; d++) {
    const daysAgo = patterns.length - 1 - d;
    const [start, end, lunch, evening] = patterns[d];
    const segs = plan(start, Math.max(start + 60, end), lunch, evening);
    if (daysAgo === 0) {
      // Today: don't draw into the future.
      const nowMin = new Date().getHours() * 60 + new Date().getMinutes();
      const clipped = segs
        .map((s) => ({ ...s, end: Math.min(s.end, nowMin) }))
        .filter((s) => s.end > s.start);
      const res = await req('/api/admin/backfill', {
        method: 'POST',
        body: { deviceId: device.id, daysAgo, segments: clipped },
      });
      if (res.status !== 200) throw new Error(`backfill failed ${res.status} ${JSON.stringify(res.body)}`);
      total += res.body.inserted;
    } else {
      const res = await req('/api/admin/backfill', {
        method: 'POST',
        body: { deviceId: device.id, daysAgo, segments: segs },
      });
      if (res.status !== 200) throw new Error(`backfill failed ${res.status} ${JSON.stringify(res.body)}`);
      total += res.body.inserted;
    }
  }

  console.log(`seeded ${total} segments for device ${device.id}`);
  const h = await req('/api/status/history?range=7d');
  for (const day of h.body.days) {
    console.log(`  ${day.date} ${day.weekday}  segments=${day.segments.length}  ghost=${day.ghost.length}`);
  }
}

main().catch((e) => { console.error(e); process.exit(1); });
