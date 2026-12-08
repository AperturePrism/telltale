#!/usr/bin/env node
/**
 * End-to-end smoke test against a running wrangler dev server.
 *
 *   node scripts/e2e.mjs [baseUrl]
 *
 * Exercises: setup -> login -> pair code -> device pairing -> signed ingest
 * -> public status -> history. Also asserts a tampered signature is rejected.
 */

import { webcrypto as crypto } from 'node:crypto';

const BASE = process.argv[2] ?? 'http://localhost:8787';
// Credentials are configurable so the suite can run against a real deployment
// without a throwaway admin account.
const USER = process.env.E2E_USER ?? 'admin';
const PASS = process.env.E2E_PASS ?? 'test-password-123';

let cookie = '';
let failures = 0;

function ok(cond, label, extra = '') {
  if (cond) console.log(`  \x1b[32m✓\x1b[0m ${label}`);
  else {
    failures++;
    console.log(`  \x1b[31m✗\x1b[0m ${label} ${extra}`);
  }
}

async function req(path, opts = {}) {
  const headers = { ...(opts.headers ?? {}) };
  if (cookie) headers.cookie = cookie;
  if (opts.body && typeof opts.body !== 'string') {
    headers['content-type'] = 'application/json';
    opts.body = JSON.stringify(opts.body);
  }
  const r = await fetch(BASE + path, { ...opts, headers, redirect: 'manual' });
  const setCookie = r.headers.get('set-cookie');
  if (setCookie) cookie = setCookie.split(';')[0];
  const text = await r.text();
  let body = null;
  try { body = JSON.parse(text); } catch { body = text; }
  return { status: r.status, body, headers: r.headers };
}

const b64u = (buf) =>
  Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

async function signedPost(path, bodyObj, keyPair, deviceId, tamper = false) {
  const body = JSON.stringify(bodyObj);
  const ts = Date.now();
  const pathWithQuery = new URL(BASE + path).pathname;
  const bodyHash = Buffer.from(
    await crypto.subtle.digest('SHA-256', new TextEncoder().encode(body)),
  ).toString('hex');
  const message = ['POST', pathWithQuery, String(ts), bodyHash].join('\n');
  let sig = await crypto.subtle.sign('Ed25519', keyPair.privateKey, new TextEncoder().encode(message));
  if (tamper) {
    const bytes = new Uint8Array(sig);
    bytes[0] ^= 0xff;
    sig = bytes.buffer;
  }
  return req(path, {
    method: 'POST',
    body,
    headers: {
      'content-type': 'application/json',
      'x-device-id': deviceId,
      'x-timestamp': String(ts),
      'x-signature': b64u(sig),
    },
  });
}

async function main() {
  console.log(`\nE2E against ${BASE}\n`);

  console.log('setup + login');
  let r = await req('/api/auth/session');
  ok(r.status === 200, 'session endpoint responds', `got ${r.status}`);
  const needsSetup = r.body?.setupRequired;

  if (needsSetup) {
    r = await req('/api/auth/setup', {
      method: 'POST',
      body: { username: USER, password: PASS },
    });
    ok(r.status === 200, 'setup creates admin', `got ${r.status} ${JSON.stringify(r.body)}`);
    cookie = '';
  }

  r = await req('/api/auth/login', { method: 'POST', body: { username: USER, password: PASS } });
  ok(r.status === 200, 'login succeeds', `got ${r.status} ${JSON.stringify(r.body)}`);

  r = await req('/api/auth/session');
  ok(r.body?.authenticated === true, 'session reports authenticated');

  r = await req('/api/auth/login', { method: 'POST', body: { username: USER, password: 'wrong-password-xyz' } });
  ok(r.status === 401, 'wrong password rejected');

  console.log('\npairing');
  r = await req('/api/admin/pair-code', { method: 'POST' });
  ok(r.status === 200 && typeof r.body?.code === 'string', 'pair code issued', `got ${r.status}`);
  const code = r.body?.code;

  const keyPair = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']);
  const rawPub = new Uint8Array(await crypto.subtle.exportKey('raw', keyPair.publicKey));
  const publicKey = b64u(rawPub);

  r = await req('/api/pair', {
    method: 'POST',
    body: { code: 'WRONGCOD', name: 'test-mac', publicKey },
  });
  ok(r.status === 403, 'bad pair code rejected', `got ${r.status}`);

  r = await req('/api/pair', { method: 'POST', body: { code, name: '测试 Mac', publicKey, icon: 'laptop_mac' } });
  ok(r.status === 200 && r.body?.deviceId, 'pairing succeeds', `got ${r.status} ${JSON.stringify(r.body)}`);
  const deviceId = r.body?.deviceId;

  r = await req('/api/pair', { method: 'POST', body: { code, name: 'replay', publicKey } });
  ok(r.status === 403, 'pair code is single-use');

  console.log('\ningest');
  // Distinctive values so a column/bind misalignment cannot pass silently.
  const metrics = {
    cpuPct: 42.5,
    memPct: 63.25,
    diskPct: 51.5,
    netRxBps: 12345,
    netTxBps: 6789,
    uptimeSec: 86400,
    cpuCores: 10,
    memUsedBytes: 21474836480,
    memTotalBytes: 34359738368,
    diskUsedBytes: 274877906944,
    diskTotalBytes: 494384795648,
    netRxTotalBytes: 111111,
    netTxTotalBytes: 222222,
  };
  const health = {
    load1: 1.25,
    load5: 2.5,
    load15: 3.75,
    memPressure: 'warning',
    swapUsed: 1048576,
    swapTotal: 2097152,
    thermal: 'fair',
    lowPower: true,
    diskReadBps: 4096,
    diskWriteBps: 8192,
    wifiRssi: -61,
  };
  r = await signedPost(
    '/api/ingest',
    { state: 'online', battery: { level: 87, charging: true }, using: true, appName: 'Xcode', metrics, health },
    keyPair,
    deviceId,
  );
  ok(r.status === 200 && r.body?.changed === true, 'first ingest records transition', `got ${r.status} ${JSON.stringify(r.body)}`);

  r = await signedPost('/api/ingest', { state: 'online', battery: { level: 86, charging: true }, using: true, appName: 'Xcode' }, keyPair, deviceId);
  ok(r.body?.changed === false, 'repeat heartbeat does not write a segment');

  r = await signedPost('/api/ingest', { state: 'online' }, keyPair, deviceId, true);
  ok(r.status === 401, 'tampered signature rejected', `got ${r.status}`);

  r = await req('/api/ingest', {
    method: 'POST',
    body: { state: 'online' },
    headers: { 'x-device-id': deviceId, 'x-timestamp': String(Date.now()), 'x-signature': 'AAAA' },
  });
  ok(r.status === 401, 'missing/invalid signature rejected');

  console.log('\npublic data');
  r = await req('/api/status');
  // Assertions are per-device: a dev environment legitimately has other
  // devices (the real Mac, seeded demo data) alongside the test one.
  const find = (id) => r.body?.devices?.find((d) => d.id === id);
  let mine = find(deviceId);
  ok(Boolean(mine), 'test device appears in status', JSON.stringify(r.body).slice(0, 150));
  ok(mine?.state === 'online', 'test device is online', JSON.stringify(mine?.state));
  ok(r.body?.onlineCount >= 1, 'online count includes test device', String(r.body?.onlineCount));
  ok(mine?.battery?.level === 86, 'battery reported', JSON.stringify(mine?.battery));
  ok(mine?.using === true && mine?.appName === 'Xcode', 'foreground app reported', JSON.stringify([mine?.using, mine?.appName]));

  // The mirrored metrics are written by one upsert with a long bind list; a
  // shifted parameter shows up here as plausible-looking wrong numbers rather
  // than an error, so assert every field.
  const m = mine?.metrics ?? {};
  const expect = {
    cpu: 42.5, mem: 63.25, disk: 51.5,
    netRx: 12345, netTx: 6789, uptimeSec: 86400,
    cpuCores: 10, memUsed: 21474836480, memTotal: 34359738368,
    diskUsed: 274877906944, diskTotal: 494384795648,
  };
  const wrong = Object.entries(expect).filter(([k, v]) => m[k] !== v);
  ok(wrong.length === 0, 'mirrored metrics match what was sent',
    wrong.map(([k, v]) => `${k}: want ${v}, got ${m[k]}`).join('; '));

  const h = mine?.health ?? {};
  const expectHealth = {
    load1: 1.25, load5: 2.5, load15: 3.75,
    memPressure: 'warning', swapUsed: 1048576, swapTotal: 2097152,
    thermal: 'fair', lowPower: true,
    diskRead: 4096, diskWrite: 8192, wifiRssi: -61,
  };
  const wrongHealth = Object.entries(expectHealth).filter(([k, v]) => h[k] !== v);
  ok(wrongHealth.length === 0, 'health signals match what was sent',
    wrongHealth.map(([k, v]) => `${k}: want ${v}, got ${h[k]}`).join('; '));

  r = await req('/api/status/history?range=7d');
  ok(r.status === 200 && r.body?.days?.length === 7, 'history has 7 days');
  const today = r.body?.days?.at(-1);
  ok(today?.isToday === true, 'last column is today');
  ok(Array.isArray(today?.segments) && today.segments.length > 0, 'today has segments', JSON.stringify(today?.segments));
  const anyOnline = today?.segments?.some((s) => s.status === 'online');
  ok(anyOnline, 'today lane shows online');

  console.log('\nadmin');
  r = await req('/api/admin/devices');
  ok(r.status === 200 && r.body?.devices?.some((d) => d.id === deviceId), 'admin lists the test device');

  r = await req(`/api/admin/devices/${deviceId}`, { method: 'PATCH', body: { name: '改名后' } });
  ok(r.status === 200, 'rename accepted');
  r = await req('/api/status');
  ok(r.body?.devices?.find((d) => d.id === deviceId)?.name === '改名后', 'rename visible publicly');

  console.log('\nstatic');
  r = await fetch(BASE + '/');
  ok(r.status === 200 && (await r.text()).includes('<title>'), 'index.html served');
  r = await fetch(BASE + '/admin.html');
  ok(r.status === 200, 'admin.html served');

  r = await req('/api/auth/logout', { method: 'POST' });
  ok(r.status === 200, 'logout works');
  r = await req('/api/admin/devices');
  ok(r.status === 401, 'admin requires session after logout');

  // cleanup
  console.log('\ncleanup');
  cookie = '';
  await req('/api/auth/login', { method: 'POST', body: { username: USER, password: PASS } });
  r = await req(`/api/admin/devices/${deviceId}`, { method: 'DELETE' });
  ok(r.status === 200, 'device deleted');

  console.log(failures === 0 ? '\n\x1b[32mAll checks passed.\x1b[0m\n' : `\n\x1b[31m${failures} check(s) failed.\x1b[0m\n`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error('\n\x1b[31mfatal:\x1b[0m', e);
  process.exit(1);
});
