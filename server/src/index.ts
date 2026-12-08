import type { DeviceRow, DeviceState, Env } from './types';
import { Hub } from './hub';
import * as db from './db';
import * as auth from './auth';
import { canonicalString, CLOCK_SKEW_MS, readSignatureHeaders, verifySignature } from './crypto';
import {
  badRequest,
  forbidden,
  fromBase64url,
  json,
  notFound,
  randomId,
  readJson,
  timingSafeEqual,
  unauthorized,
} from './http';
import { dayLabel, localDateKey, localDayStart, localDayStartPlus, minuteOfDay, weekdayZh } from './time';
import * as dbv2 from './db-v2';
import { archiveDay, archivePending, pruneArchivedMetrics } from './archive';
import { withDatabase } from './d1-shim';
import { notify, notifyLowBatteryOnce, sendTest, validateTarget } from './notify';

export { Hub };
export { Store } from './store';

const STALE_AFTER_MS = 1000 * 60 * 3;
const PAIR_CODE_TTL_MS = 1000 * 60 * 15;
const HUB_NAME = 'global';

// ---------------------------------------------------------------- status

function effectiveState(d: DeviceRow, now: number): DeviceState {
  const raw = (d.last_state ?? 'offline') as DeviceState;
  if (raw === 'offline') return 'offline';
  if (!d.last_seen_at || now - d.last_seen_at > STALE_AFTER_MS) return 'offline';
  return raw;
}

/**
 * Cache for the device snapshot.
 *
 * `publicStatus` runs on every heartbeat and on every broadcast. Device rows
 * change rarely (rename, pair, delete), so a few seconds of reuse removes most
 * of the reads without making the page feel stale. `invalidateStatus()` is
 * called by anything that mutates a device.
 */
let statusCache: { at: number; value: Awaited<ReturnType<typeof computeStatus>> } | null = null;
const STATUS_TTL_MS = 5_000;

export function invalidateStatus() {
  statusCache = null;
}

async function publicStatus(env: Env) {
  const now = Date.now();
  if (statusCache && now - statusCache.at < STATUS_TTL_MS) return statusCache.value;
  const value = await computeStatus(env, now);
  statusCache = { at: now, value };
  return value;
}

async function computeStatus(env: Env, now: number) {
  const devices = await db.listDevices(env, { includeHidden: false });

  // Bulk-load everything the per-device loop needs. Previously this did three
  // queries per device (telemetry, manual status, latest metrics), which grows
  // linearly with device count for every single status read.
  const [telemetry, manuals, metrics] = await Promise.all([
    dbv2.allTelemetry(env),
    dbv2.allManualStatuses(env),
    dbv2.latestMetricsAll(env),
  ]);

  const out = [];
  for (const d of devices) {
    const t = telemetry.get(d.id) ?? null;
    const manual = manuals.get(d.id) ?? null;
    const m = metrics.get(d.id) ?? null;

    let state = effectiveState(d, now);
    let manualText: string | null = null;

    // A manual override wins while it is unexpired, but never resurrects a
    // device that has stopped reporting — that would let a stale "专注中"
    // pin itself online forever.
    if (manual && (manual.expires_at === null || manual.expires_at > now)) {
      if (state !== 'offline') {
        state = manual.state as DeviceState;
        manualText = manual.text;
      }
    }

    out.push({
      id: d.id,
      name: d.name,
      icon: d.icon,
      platform: d.platform,
      state,
      using: state === 'online' ? Boolean(t?.in_use) : false,
      statusText: manualText ?? (state === 'online' ? (t?.status_text ?? null) : null),
      manual: manualText,
      appName: t?.app_name ?? null,
      doing: (() => {
        const media = t?.ctx_media ?? null;
        const site = t?.ctx_site ?? null;
        const term = t?.ctx_terminal ?? null;
        if (!media && !site && !term) return null;
        return { media, site, terminal: term, at: t?.ctx_at ?? null };
      })(),
      battery: t?.battery != null ? { level: t.battery, charging: Boolean(t.charging) } : null,
      metrics: m
        ? {
            cpu: m.cpu_pct,
            mem: m.mem_pct,
            disk: m.disk_pct,
            netRx: m.net_rx_bps,
            netTx: m.net_tx_bps,
            uptimeSec: m.uptime_sec,
            cpuCores: m.cpu_cores,
            memUsed: m.mem_used_bytes,
            memTotal: m.mem_total_bytes,
            diskUsed: m.disk_used_bytes,
            diskTotal: m.disk_total_bytes,
            netRxTotal: m.net_rx_total_bytes,
            netTxTotal: m.net_tx_total_bytes,
            at: m.ts,
          }
        : null,
      health: t?.health_at
        ? {
            load1: t.load1,
            load5: t.load5,
            load15: t.load15,
            memPressure: t.mem_pressure,
            swapUsed: t.swap_used_bytes,
            swapTotal: t.swap_total_bytes,
            thermal: t.thermal,
            lowPower: t.low_power === null ? null : Boolean(t.low_power),
            diskRead: t.disk_read_bps,
            diskWrite: t.disk_write_bps,
            wifiRssi: t.wifi_rssi,
            at: t.health_at,
          }
        : null,
      lastSeenAt: d.last_seen_at,
      lastOnlineAt: d.last_online_at,
    });
  }
  const onlineCount = out.filter((d) => d.state === 'online').length;
  const awayCount = out.filter((d) => d.state === 'away').length;
  const overall: DeviceState = onlineCount > 0 ? 'online' : awayCount > 0 ? 'away' : 'offline';
  return { overall, onlineCount, totalCount: out.length, devices: out, updatedAt: now };
}

/**
 * Aggregate stats for the overview tiles: today's uptime, this week's total,
 * and a 14-day daily series for the sparkline. Derived from the same segment
 * table the chart uses, so the numbers can never disagree with the picture.
 */
async function publicStats(env: Env) {
  const now = Date.now();
  const tz = env.TZ_NAME || 'Asia/Shanghai';
  const devices = await db.listDevices(env, { includeHidden: false });
  const ids = devices.map((d) => d.id);

  const todayStart = localDayStart(now, tz);
  const weekStart = localDayStartPlus(todayStart, tz, -6);
  const seriesStart = localDayStartPlus(todayStart, tz, -13);

  const segs = await db.segmentsInRange(env, ids, seriesStart, now);

  const overlapMs = (from: number, to: number): { online: number; away: number } => {
    let online = 0;
    let away = 0;
    for (const s of segs) {
      const a = Math.max(from, s.started_at);
      const b = Math.min(to, s.ended_at ?? now);
      if (b <= a) continue;
      if (s.status === 'online') online += b - a;
      else if (s.status === 'away') away += b - a;
    }
    return { online, away };
  };

  const today = overlapMs(todayStart, now);
  const week = overlapMs(weekStart, now);
  const elapsedToday = now - todayStart;

  const daily: { date: string; onlineMinutes: number; awayMinutes: number }[] = [];
  for (let i = 13; i >= 0; i--) {
    const start = localDayStartPlus(todayStart, tz, -i);
    const end = localDayStartPlus(start, tz, 1);
    const capped = Math.min(end, now);
    const o = overlapMs(start, capped);
    daily.push({
      date: localDateKey(start, tz),
      onlineMinutes: Math.round(o.online / 60_000),
      awayMinutes: Math.round(o.away / 60_000),
    });
  }

  // Longest uninterrupted online run in the window.
  let longest = 0;
  const byDevice = new Map<string, { started_at: number; ended_at: number | null }[]>();
  for (const s of segs) {
    if (s.status !== 'online') continue;
    const arr = byDevice.get(s.device_id) ?? [];
    arr.push({ started_at: s.started_at, ended_at: s.ended_at });
    byDevice.set(s.device_id, arr);
  }
  for (const arr of byDevice.values()) {
    for (const s of arr) {
      const len = (s.ended_at ?? now) - s.started_at;
      if (len > longest) longest = len;
    }
  }

  // Busiest hour of the day, across the window.
  const hourBuckets = new Array<number>(24).fill(0);
  for (const s of segs) {
    if (s.status !== 'online') continue;
    let t = s.started_at;
    const end = s.ended_at ?? now;
    while (t < end) {
      const h = Math.floor(minuteOfDay(t, tz) / 60) % 24;
      const nextHour = (Math.floor(minuteOfDay(t, tz) / 60) + 1) * 3_600_000;
      const chunk = Math.min(end, t + 3_600_000, s.started_at + nextHour - (t - s.started_at));
      const step = Math.max(60_000, Math.min(chunk - t, 3_600_000));
      hourBuckets[h] = (hourBuckets[h] ?? 0) + step;
      t += step;
    }
  }
  const peakHour = hourBuckets.indexOf(Math.max(...hourBuckets));

  return {
    todayOnlineMinutes: Math.round(today.online / 60_000),
    todayAwayMinutes: Math.round(today.away / 60_000),
    todayElapsedMinutes: Math.round(elapsedToday / 60_000),
    weekOnlineMinutes: Math.round(week.online / 60_000),
    longestSessionMinutes: Math.round(longest / 60_000),
    peakHour,
    daily,
    now,
    timezone: tz,
  };
}

async function hubBroadcast(env: Env, type: string, data: unknown) {
  const stub = env.HUB.get(env.HUB.idFromName(HUB_NAME));
  await stub.fetch(`https://hub.internal/broadcast`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ type, data }),
  });
}

/**
 * Fire the "page visit" rule at most once per cooldown window.
 *
 * Visitors refresh, and every refresh opens a new WebSocket, so an
 * unthrottled rule would push constantly. The cooldown lives in the rule row's
 * updated_at, which D1 already persists between isolates.
 */
async function maybeNotifyVisit(env: Env, req: Request) {
  const rule = await dbv2.getRule(env, 'page_visit');
  if (!rule?.enabled) return;

  const now = Date.now();
  const COOLDOWN = 10 * 60_000;
  if (rule.updated_at && now - rule.updated_at < COOLDOWN) return;

  const ua = (req.headers.get('user-agent') ?? '').slice(0, 120);
  const country = req.headers.get('cf-ipcountry') ?? '??';
  const sent = await notify(
    env,
    'page_visit',
    '有人打开了你的状态页',
    `${country} · ${ua}`,
    env.PUBLIC_URL,
  );
  if (sent > 0) await dbv2.setRule(env, 'page_visit', true, rule.threshold ?? null, now);
}

// ---------------------------------------------------------------- device auth

/**
 * Push current state plus the aggregates every viewer would otherwise fetch
 * for itself.
 *
 * Without this, one state change makes each open tab issue /api/stats and
 * /api/status/history — three requests per viewer per transition. Computing
 * them here costs the same once and keeps the fan-out to a single frame.
 */
/**
 * Push current state.
 *
 * Without the combined payload, one state change makes each open tab issue
 * /api/stats and /api/status/history — three requests per viewer per
 * transition. Computing them here costs the same once and keeps the fan-out
 * to a single frame.
 *
 * `light` skips the derived aggregates. A metrics-only tick fires every ~10s
 * and only moves the numbers in the device cards; recomputing history for it
 * would quadruple D1 reads for no visible change.
 */
async function broadcastAll(env: Env, opts: { light?: boolean } = {}) {
  const status = await publicStatus(env);

  if (opts.light) {
    // A metrics-only tick. Do NOT query events here: at a 10s cadence that is
    // an extra indexed scan every 10 seconds per device, and it dominated D1
    // row reads. The event feed refreshes on real transitions instead.
    await hubBroadcast(env, 'status', { status, light: true });
    return;
  }

  const [stats, week, month, events] = await Promise.all([
    publicStats(env),
    handleHistory(env, new Request('https://internal/api/status/history?range=7d')),
    handleHistory(env, new Request('https://internal/api/status/history?range=1mo')),
    dbv2.recentEvents(env, 30),
  ]);
  const nameOf = new Map(status.devices.map((d) => [d.id, d.name]));
  await hubBroadcast(env, 'status', {
    status,
    stats,
    history: {
      '7d': await week.json(),
      '1mo': await month.json(),
    },
    events: events.map((e) => ({
      id: e.id,
      deviceId: e.device_id,
      device: nameOf.get(e.device_id) ?? e.device_id,
      ts: e.ts,
      kind: e.kind,
      detail: e.detail,
    })),
  });
}

async function authenticateDevice(env: Env, req: Request, rawBody: string): Promise<DeviceRow | null> {
  const headers = readSignatureHeaders(req);
  if (!headers) return null;
  if (Math.abs(Date.now() - headers.timestamp) > CLOCK_SKEW_MS) return null;

  const device = await db.getDevice(env, headers.deviceId);
  if (!device) return null;

  const message = await canonicalString(req, rawBody, headers.timestamp);
  return (await verifySignature(device.public_key, message, headers.signature)) ? device : null;
}

interface IngestBody {
  state?: string;
  battery?: { level?: number; charging?: boolean } | null;
  statusText?: string | null;
  using?: boolean;
  appName?: string | null;
  /** Foreground-app time accumulated since the last flush. */
  usage?: { appName?: string; bundleId?: string | null; seconds?: number }[];
  /** System load sample, sent at most once a minute. */
  metrics?: {
    cpuPct?: number;
    memPct?: number;
    diskPct?: number;
    netRxBps?: number;
    netTxBps?: number;
    uptimeSec?: number;
    cpuCores?: number;
    memUsedBytes?: number;
    memTotalBytes?: number;
    diskUsedBytes?: number;
    diskTotalBytes?: number;
    netRxTotalBytes?: number;
    netTxTotalBytes?: number;
  } | null;
  /** Client clock, so usage lands on the right local day. */
  clientDay?: string;
  /** System health signals, sampled on the client. */
  health?: {
    load1?: number;
    load5?: number;
    load15?: number;
    memPressure?: string;
    swapUsed?: number;
    swapTotal?: number;
    thermal?: string;
    lowPower?: boolean;
    diskReadBps?: number;
    diskWriteBps?: number;
    wifiRssi?: number;
  } | null;
  /** What the user is doing inside the frontmost app. */
  context?: {
    media?: { title?: string; artist?: string };
    site?: string;
    terminal?: string;
  } | null;
}

async function handleIngest(env: Env, req: Request): Promise<Response> {
  const raw = await req.text();
  const device = await authenticateDevice(env, req, raw);
  if (!device) return unauthorized('bad signature');

  const body = safeParse<IngestBody>(raw);
  if (!body) return badRequest('invalid_body', 'body must be JSON');

  const now = Date.now();
  const tz = env.TZ_NAME || 'Asia/Shanghai';
  const prevState = effectiveState(device, now);

  // Compare against what we last stored, so an app switch is a real event.
  const prevTelemetry = await db.getTelemetry(env, device.id);
  let lastApp = prevTelemetry?.app_name ?? null;
  const next: DeviceState =
    body.state === 'online' || body.state === 'away' || body.state === 'offline' ? body.state : 'online';

  const level =
    body.battery && Number.isFinite(body.battery.level)
      ? Math.max(0, Math.min(100, Math.round(body.battery.level as number)))
      : null;

  const ctx = body.context ?? null;
  if (ctx) {
    await env.DB.prepare(
      "INSERT INTO debug_log (ts, tag, body) VALUES (?, 'ctx', ?)",
    ).bind(now, JSON.stringify({ ctx, mediaLabel: mediaLabelPreview(ctx), appName: body.appName })).run()
      .catch(() => {});
  }
  const mediaLabel = ctx?.media?.title
    ? [ctx.media.artist, ctx.media.title].filter(Boolean).join(' - ').slice(0, 120)
    : null;

  // ---- v2 payloads, all optional so older clients keep working

  if (Array.isArray(body.usage) && body.usage.length) {
    const day = /^\d{4}-\d{2}-\d{2}$/.test(body.clientDay ?? '')
      ? (body.clientDay as string)
      : localDateKey(now, tz);
    const entries = body.usage
      .filter((u) => typeof u.appName === 'string' && Number.isFinite(u.seconds))
      .slice(0, 50)
      .map((u) => ({
        appName: u.appName as string,
        bundleId: u.bundleId ?? null,
        seconds: u.seconds as number,
      }));
    await dbv2.addAppUsage(env, device.id, day, entries, now);
  }

  let metricsWritten = false;
  let mirroredMetrics: Parameters<typeof db.upsertTelemetry>[2]['metrics'] = null;
  if (body.metrics) {
    const m = body.metrics;
    // Bucket to 10 seconds, not to the minute. At a 10s reporting cadence a
    // per-minute key would collapse every sample but the first into the
    // ON CONFLICT no-op, and the dashboard would show one frozen reading.
    const ts = Math.floor(now / 10_000) * 10_000;
    await dbv2.insertMetric(env, device.id, {
      ts,
      cpuPct: finiteOrNull(m.cpuPct),
      memPct: finiteOrNull(m.memPct),
      diskPct: finiteOrNull(m.diskPct),
      netRxBps: finiteOrNull(m.netRxBps),
      netTxBps: finiteOrNull(m.netTxBps),
      uptimeSec: finiteOrNull(m.uptimeSec),
      cpuCores: intOrNull(m.cpuCores),
      memUsedBytes: intOrNull(m.memUsedBytes),
      memTotalBytes: intOrNull(m.memTotalBytes),
      diskUsedBytes: intOrNull(m.diskUsedBytes),
      diskTotalBytes: intOrNull(m.diskTotalBytes),
      netRxTotalBytes: intOrNull(m.netRxTotalBytes),
      netTxTotalBytes: intOrNull(m.netTxTotalBytes),
    });

    // Mirror the same sample onto the single telemetry row. Readers use this
    // instead of scanning `metrics`, which grows without bound.
    mirroredMetrics = {
      cpuPct: finiteOrNull(m.cpuPct),
      memPct: finiteOrNull(m.memPct),
      diskPct: finiteOrNull(m.diskPct),
      netRxBps: finiteOrNull(m.netRxBps),
      netTxBps: finiteOrNull(m.netTxBps),
      uptimeSec: finiteOrNull(m.uptimeSec),
      cpuCores: intOrNull(m.cpuCores),
      memUsedBytes: intOrNull(m.memUsedBytes),
      memTotalBytes: intOrNull(m.memTotalBytes),
      diskUsedBytes: intOrNull(m.diskUsedBytes),
      diskTotalBytes: intOrNull(m.diskTotalBytes),
      netRxTotalBytes: intOrNull(m.netRxTotalBytes),
      netTxTotalBytes: intOrNull(m.netTxTotalBytes),
      at: ts,
    };
    metricsWritten = true;
  }

  await db.upsertTelemetry(env, device.id, {
    battery: level,
    charging: body.battery ? Boolean(body.battery.charging) : null,
    statusText: body.statusText?.slice(0, 80) ?? null,
    using: Boolean(body.using),
    appName: body.appName?.slice(0, 80) ?? null,
    ctxMedia: mediaLabel,
    ctxSite: ctx?.site?.slice(0, 80) ?? null,
    ctxTerminal: ctx?.terminal?.slice(0, 60) ?? null,
    // The client only sends `context` once it speaks the newer protocol, and
    // from then on it always includes the object (possibly with nulls), so its
    // absence of a value genuinely means "nothing".
    contextAuthoritative: ctx !== null,
    metrics: mirroredMetrics,
    now,
  });

  // Only after the telemetry row exists: upsertHealth is an UPDATE, and an
  // UPDATE that matches no row succeeds without writing anything.
  if (body.health) {
    const h = body.health;
    await db.upsertHealth(env, device.id, {
      load1: finiteOrNull(h.load1),
      load5: finiteOrNull(h.load5),
      load15: finiteOrNull(h.load15),
      memPressure: h.memPressure?.slice(0, 16) ?? null,
      swapUsedBytes: intOrNull(h.swapUsed),
      swapTotalBytes: intOrNull(h.swapTotal),
      thermal: h.thermal?.slice(0, 16) ?? null,
      lowPower: typeof h.lowPower === 'boolean' ? (h.lowPower ? 1 : 0) : null,
      diskReadBps: intOrNull(h.diskReadBps),
      diskWriteBps: intOrNull(h.diskWriteBps),
      wifiRssi: intOrNull(h.wifiRssi),
      at: now,
    });
  }

  const changed = await db.recordState(env, device, next, now);
  // The snapshot cache must not outlive a state change, or a heartbeat that
  // just brought the device online would still read back as offline.
  invalidateStatus();
  const expired = await db.expireStaleDevices(env, now, STALE_AFTER_MS);

  // Timeline entries. Only real transitions, so the feed stays readable.
  if (changed) {
    await dbv2.addEvent(env, device.id, now, 'state', next);
  } else if (body.appName && body.appName !== lastApp) {
    await dbv2.addEvent(env, device.id, now, 'app', body.appName);
    lastApp = body.appName;
  }

  // ---- notifications

  if (changed && prevState !== next) {
    if (next === 'online') {
      await notify(env, 'device_online', `${device.name} 上线了`, '设备刚刚开始活动', env.PUBLIC_URL);
    } else if (next === 'offline') {
      await notify(env, 'device_offline', `${device.name} 离线了`, '设备停止上报或已锁屏休眠', env.PUBLIC_URL);
    }
  }
  if (level !== null && !body.battery?.charging) {
    await notifyLowBatteryOnce(env, device.name, level);
  }

  // A fresh metrics sample is itself a reason to broadcast: the dashboard
  // shows CPU/memory live, and without this it would only update when the
  // device changed state (sometimes hours apart). Metrics arrive every ~10s,
  // so this is the steady-state frame rate.
  if (changed || expired.length || metricsWritten) await broadcastAll(env, { light: !changed });

  return json({ ok: true, state: next, changed, serverTime: now });
}

async function handlePair(env: Env, req: Request): Promise<Response> {
  const body = await readJson<{
    code?: string;
    name?: string;
    publicKey?: string;
    icon?: string;
    suggestedId?: string;
  }>(req);
  if (!body?.code || !body.publicKey || !body.name) {
    return badRequest('invalid_body', 'code, name and publicKey are required');
  }

  const now = Date.now();
  if (!(await db.consumePairCode(env, body.code.trim().toUpperCase(), now))) {
    return forbidden('配对码无效或已过期');
  }

  const existing = await db.getDeviceByPublicKey(env, body.publicKey);
  if (existing) {
    return json({ deviceId: existing.id, name: existing.name, alreadyPaired: true });
  }

  let id =
    body.suggestedId && /^[a-z0-9][a-z0-9-]{1,39}$/.test(body.suggestedId)
      ? body.suggestedId
      : randomId(8);

  if (await db.getDevice(env, id)) {
    id = `${id.slice(0, 30)}-${randomId(4)}`;
    if (await db.getDevice(env, id)) id = randomId(10);
  }

  invalidateStatus();
    await db.createDevice(env, {
    id,
    name: body.name.slice(0, 60),
    publicKey: body.publicKey,
    icon: body.icon ?? 'laptop_mac',
    platform: 'macos',
    now,
  });
  await broadcastAll(env);
  return json({ deviceId: id, name: body.name });
}

// ---------------------------------------------------------------- auth routes

async function handleLogin(env: Env, req: Request): Promise<Response> {
  const body = await readJson<{ username?: string; password?: string }>(req);
  if (!body?.username || !body.password) return badRequest('invalid_body', 'username and password required');

  const admin = await db.getAdmin(env);
  if (!admin) return json({ error: { code: 'setup_required', message: '尚未初始化' } }, { status: 409 });

  const userOk = timingSafeEqual(admin.username, body.username);
  const passOk = await auth.verifyPassword(body.password, admin.password_hash);
  if (!userOk || !passOk) return unauthorized('用户名或密码错误');

  const { cookie } = await auth.startSession(env, req);
  return json({ ok: true, username: admin.username }, { headers: { 'set-cookie': cookie } });
}

async function handleSetup(env: Env, req: Request): Promise<Response> {
  if (await db.getAdmin(env)) return forbidden('已经初始化过了');

  const body = await readJson<{ username?: string; password?: string; setupToken?: string }>(req);
  if (!body?.username || !body.password) return badRequest('invalid_body', 'username and password required');
  if (body.password.length < 8) return badRequest('weak_password', '密码至少 8 位');
  if (env.SETUP_TOKEN && !timingSafeEqual(env.SETUP_TOKEN, body.setupToken ?? '')) {
    return forbidden('setup token 不正确');
  }

  await db.createAdmin(env, body.username.slice(0, 40), await auth.hashPassword(body.password), Date.now());
  const { cookie } = await auth.startSession(env, req);
  return json({ ok: true }, { headers: { 'set-cookie': cookie } });
}

async function handleChangePassword(env: Env, req: Request): Promise<Response> {
  const session = await requireAdmin(env, req);
  if (session instanceof Response) return session;

  const body = await readJson<{ currentPassword?: string; newPassword?: string }>(req);
  if (!body?.currentPassword || !body.newPassword) {
    return badRequest('invalid_body', 'currentPassword and newPassword required');
  }
  if (body.newPassword.length < 8) return badRequest('weak_password', '新密码至少 8 位');

  const admin = await db.getAdmin(env);
  if (!admin) return unauthorized();
  if (!(await auth.verifyPassword(body.currentPassword, admin.password_hash))) {
    return unauthorized('当前密码不正确');
  }

  await db.updateAdminPassword(env, await auth.hashPassword(body.newPassword));
  // Drop every other session; this one stays valid.
  await db.deleteOtherSessions(env, session.tokenHash);
  return json({ ok: true });
}

// ---------------------------------------------------------------- history

const RANGE_DAYS = { '7d': 7, '1mo': 30 } as const;
const STATE_PRIORITY: Record<DeviceState, number> = { online: 2, away: 1, offline: 0 };

interface Lanes {
  segments: { status: DeviceState; start: number; end: number }[];
  ghost: { status: DeviceState; start: number; end: number }[];
}

/**
 * Merge per-device segments into one lane per day.
 *
 * A day is sliced at every segment boundary; each slice takes the highest
 * state any device held during it (online > away > offline). That means a
 * laptop that is online all evening makes the lane green even if a phone
 * went to sleep at noon — which is the intent of a single overview chart.
 *
 * `clipTo` bounds the lane when drawing today, so the column stops at the
 * current minute instead of painting the empty remainder of the day.
 */
function mergeDay(
  dayStart: number,
  tz: string,
  segs: { status: string; started_at: number; ended_at: number | null }[],
  clipTo?: number,
): { status: DeviceState; start: number; end: number }[] {
  const dayEnd = Math.min(clipTo ?? Infinity, localDayStartPlus(dayStart, tz, 1));
  const events: { t: number; state: DeviceState }[] = [];
  const clipped: { from: number; to: number; state: DeviceState }[] = [];

  for (const s of segs) {
    const from = Math.max(dayStart, s.started_at);
    const to = Math.min(dayEnd, s.ended_at ?? dayEnd);
    if (to <= from) continue;
    clipped.push({ from, to, state: (s.status as DeviceState) ?? 'offline' });
  }
  if (!clipped.length) return [];

  const bounds = new Set<number>();
  for (const c of clipped) {
    bounds.add(c.from);
    bounds.add(c.to);
  }
  const sorted = [...bounds].sort((a, b) => a - b);

  for (let i = 0; i < sorted.length - 1; i++) {
    const a = sorted[i]!;
    const b = sorted[i + 1]!;
    let best: DeviceState = 'offline';
    for (const c of clipped) {
      if (c.from <= a && c.to >= b) {
        if (STATE_PRIORITY[c.state] > STATE_PRIORITY[best]) best = c.state;
      }
    }
    events.push({ t: a, state: best });
  }

  // Collapse runs of the same state, then convert to minute offsets.
  // Offsets are measured from `dayStart` rather than by reading the clock
  // field, so a run that ends at 23:59:59 or straddles a DST change still
  // lands inside 0..1440 instead of wrapping to 0.
  const dayMinutes = (dayEnd - dayStart) / 60_000;
  const off = (ts: number) => ((ts - dayStart) / 60_000);
  const out: { status: DeviceState; start: number; end: number }[] = [];
  let runStart = events[0]!.t;
  let runState = events[0]!.state;
  for (let i = 1; i < events.length; i++) {
    const e = events[i]!;
    if (e.state !== runState) {
      out.push({
        status: runState,
        start: Math.max(0, Math.min(dayMinutes, off(runStart))),
        end: Math.max(0, Math.min(dayMinutes, off(e.t))),
      });
      runStart = e.t;
      runState = e.state;
    }
  }
  const endBound = Math.min(dayEnd, Math.max(...clipped.map((c) => c.to)));
  out.push({
    status: runState,
    start: Math.max(0, Math.min(dayMinutes, off(runStart))),
    end: Math.max(0, Math.min(dayMinutes, off(endBound))),
  });

  return out.filter((s) => s.end > s.start);
}

async function handleHistory(env: Env, req: Request): Promise<Response> {
  const url = new URL(req.url);
  const range = url.searchParams.get('range') === '1mo' ? '1mo' : '7d';
  const days = RANGE_DAYS[range];
  const tz = env.TZ_NAME || 'Asia/Shanghai';
  const now = Date.now();

  let devices = await db.listDevices(env, { includeHidden: false });
  // ?device=<id> narrows the lane to one device instead of merging them all.
  const only = url.searchParams.get('device');
  if (only && only !== 'all') {
    devices = devices.filter((d) => d.id === only);
  }
  const ids = devices.map((d) => d.id);

  const firstDay = localDayStart(now, tz);
  const days_ = [];
  for (let i = days - 1; i >= 0; i--) {
    days_.push(localDayStartPlus(firstDay, tz, -i));
  }
  const from = days_[0]!;
  const to = localDayStartPlus(firstDay, tz, 1);

  // Fetch this range plus the previous week, so each column can show a ghost.
  const ghostFrom = localDayStartPlus(from, tz, -7);
  const segs = await db.segmentsInRange(env, ids, ghostFrom, to);

  const result = days_.map((dayStart) => {
    const date = localDateKey(dayStart, tz);
    const nextStart = localDayStartPlus(dayStart, tz, 1);
    const ghostStart = localDayStartPlus(dayStart, tz, -7);
    const ghostEnd = localDayStartPlus(dayStart, tz, -6);
    const isToday = date === localDateKey(now, tz);
    const todaySegs = segs.filter((s) => s.started_at < nextStart && (s.ended_at ?? Infinity) > dayStart);
    const ghostSegs = segs.filter(
      (s) => s.started_at < ghostEnd && (s.ended_at ?? Infinity) > ghostStart,
    );
    const lane = mergeDay(dayStart, tz, todaySegs, isToday ? now : undefined);
    const onlineMinutes = lane
      .filter((s) => s.status === 'online')
      .reduce((acc, s) => acc + (s.end - s.start), 0);
    return {
      date,
      weekday: weekdayZh(dayStart, tz),
      label: dayLabel(date),
      isToday,
      onlineMinutes: Math.round(onlineMinutes),
      segments: lane,
      ghost: range === '7d' ? mergeDay(ghostStart, tz, ghostSegs) : [],
    };
  });

  return json({ range, timezone: tz, now, days: result });
}

/**
 * One day, in detail: per-device lanes, the transition list, app usage, and
 * the load samples. This is what the "click a column" view loads.
 */
async function handleDayDetail(env: Env, req: Request): Promise<Response> {
  const url = new URL(req.url);
  const tz = env.TZ_NAME || 'Asia/Shanghai';
  const now = Date.now();

  // Accept ?date=YYYY-MM-DD; default to today.
  const dateParam = url.searchParams.get('date');
  let dayStart: number;
  if (dateParam && /^\d{4}-\d{2}-\d{2}$/.test(dateParam)) {
    const [y, m, d] = dateParam.split('-').map(Number) as [number, number, number];
    // Anchor at local noon then snap to the real local midnight.
    const guess = Date.UTC(y, m - 1, d, 4); // 12:00 in UTC+8
    dayStart = localDayStart(guess, tz);
  } else {
    dayStart = localDayStart(now, tz);
  }
  const dayEnd = localDayStartPlus(dayStart, tz, 1);
  const isToday = dayStart === localDayStart(now, tz);
  const clip = isToday ? now : undefined;

  const devices = await db.listDevices(env, { includeHidden: false });
  const segs = await db.segmentsInRange(
    env,
    devices.map((d) => d.id),
    dayStart,
    dayEnd,
  );

  const perDevice = devices.map((d) => {
    const mine = segs.filter((s) => s.device_id === d.id);
    const lane = mergeDay(dayStart, tz, mine, clip);
    const transitions = mine
      .map((s) => ({
        status: s.status,
        at: s.started_at,
        durationMin: Math.round(((s.ended_at ?? (isToday ? now : dayEnd)) - s.started_at) / 60_000),
      }))
      .sort((a, b) => a.at - b.at);
    return {
      id: d.id,
      name: d.name,
      icon: d.icon,
      segments: lane,
      transitions,
      onlineMinutes: Math.round(
        lane.filter((s) => s.status === 'online').reduce((a, s) => a + (s.end - s.start), 0),
      ),
    };
  });

  const day = localDateKey(dayStart, tz);
  const usage = await dbv2.appUsageForDay(env, devices.map((d) => d.id), day);
  const usageByApp = new Map<string, { appName: string; bundleId: string | null; seconds: number }>();
  for (const u of usage) {
    const prev = usageByApp.get(u.app_name);
    if (prev) prev.seconds += u.seconds;
    else usageByApp.set(u.app_name, { appName: u.app_name, bundleId: u.bundle_id, seconds: u.seconds });
  }

  // Metrics for the first visible device (the chart is per-device).
  const primary = devices[0];
  const metrics = primary
    ? await dbv2.metricsInRange(env, primary.id, dayStart, Math.min(dayEnd, now), 720)
    : [];

  return json({
    date: day,
    weekday: weekdayZh(dayStart, tz),
    isToday,
    now,
    timezone: tz,
    devices: perDevice,
    apps: [...usageByApp.values()].sort((a, b) => b.seconds - a.seconds).slice(0, 30),
    metricsDeviceId: primary?.id ?? null,
    metrics,
  });
}

/** App usage distribution over a date range, for the ring/bar chart. */
async function handleAppUsage(env: Env, req: Request): Promise<Response> {
  const url = new URL(req.url);
  const tz = env.TZ_NAME || 'Asia/Shanghai';
  const now = Date.now();
  const days = Math.min(30, Math.max(1, Number(url.searchParams.get('days') ?? 1) || 1));

  const devices = await db.listDevices(env, { includeHidden: false });
  const ids = devices.map((d) => d.id);

  const toDay = localDateKey(now, tz);
  const fromStart = localDayStartPlus(localDayStart(now, tz), tz, -(days - 1));
  const fromDay = localDateKey(fromStart, tz);

  // One grouped query for the whole range, not one per day.
  const usageRows = await dbv2.appUsageInRange(env, ids, fromDay, toDay, 40);

  // The daily-totals chart always wants a two-week window regardless of the
  // selected range, so fetch it separately.
  const trendDays = 14;
  const trendStart = localDayStartPlus(localDayStart(now, tz), tz, -(trendDays - 1));
  const trendSeries = await dbv2.appUsageSeries(
    env,
    ids,
    localDateKey(trendStart, tz),
    toDay,
  );

  return json({
    days,
    from: fromDay,
    to: toDay,
    series: trendSeries,
    apps: usageRows.map((r) => ({ appName: r.app_name, seconds: r.seconds })),
  });
}

/** Load samples for one device over a window. */
async function handleMetrics(env: Env, req: Request): Promise<Response> {
  const url = new URL(req.url);
  const deviceId = url.searchParams.get('deviceId');
  const minutes = Math.min(1440, Math.max(10, Number(url.searchParams.get('minutes') ?? 180) || 180));
  const now = Date.now();

  if (!deviceId) return badRequest('missing_device', 'deviceId required');
  const device = await db.getDevice(env, deviceId);
  if (!device) return notFound('设备不存在');

  const rows = await dbv2.metricsInRange(env, deviceId, now - minutes * 60_000, now, 720);
  return json({ deviceId, minutes, now, samples: rows });
}

/** The device itself may pin a manual status; admins can do it too. */
async function handleManualStatus(env: Env, req: Request): Promise<Response> {
  const raw = await req.text();
  const device = await authenticateDevice(env, req, raw);
  if (!device) return unauthorized('bad signature');

  const body = safeParse<{ state?: string; text?: string; minutes?: number }>(raw);
  if (!body) return badRequest('invalid_body', 'body must be JSON');

  if (body.state === 'clear') {
    invalidateStatus();
    await dbv2.clearManualStatus(env, device.id);
  } else {
    if (body.state !== 'online' && body.state !== 'away' && body.state !== 'offline') {
      return badRequest('invalid_state', 'state must be online, away, offline or clear');
    }
    const now = Date.now();
    const expiresAt =
      typeof body.minutes === 'number' && body.minutes > 0
        ? now + Math.min(24 * 60, body.minutes) * 60_000
        : null;
    invalidateStatus();
    await dbv2.setManualStatus(env, device.id, body.state, body.text?.slice(0, 80) ?? null, expiresAt, now);
  }

  await broadcastAll(env);
  return json({ ok: true });
}

// ---------------------------------------------------------------- admin

async function requireAdmin(env: Env, req: Request): Promise<{ tokenHash: string } | Response> {
  const session = await auth.currentSession(env, req);
  if (!session) return unauthorized();
  return session;
}

async function handleAdminDevices(env: Env, req: Request): Promise<Response> {
  const session = await requireAdmin(env, req);
  if (session instanceof Response) return session;

  if (req.method !== 'GET') {
    return json({ error: { code: 'method_not_allowed', message: 'method not allowed' } }, { status: 405 });
  }

  const devices = await db.listDevices(env, { includeHidden: true });
  const now = Date.now();
  const telemetry = await dbv2.allTelemetry(env);
  const out = [];
  for (const d of devices) {
    const t = telemetry.get(d.id) ?? null;
    out.push({
      id: d.id,
      name: d.name,
      icon: d.icon,
      platform: d.platform,
      hidden: Boolean(d.hidden),
      state: effectiveState(d, now),
      battery: t?.battery ?? null,
      charging: t ? Boolean(t.charging) : null,
      appName: t?.app_name ?? null,
      doing: (() => {
        const media = t?.ctx_media ?? null;
        const site = t?.ctx_site ?? null;
        const term = t?.ctx_terminal ?? null;
        if (!media && !site && !term) return null;
        return { media, site, terminal: term, at: t?.ctx_at ?? null };
      })(),
      using: t ? Boolean(t.in_use) : false,
      lastSeenAt: d.last_seen_at,
      createdAt: d.created_at,
      // First 8 bytes of the raw key, hex — unambiguous and easy to compare.
      fingerprint: await keyFingerprint(d.public_key),
    });
  }
  return json({ devices: out });
}

async function handleAdminDevice(env: Env, req: Request, id: string): Promise<Response> {
  const session = await requireAdmin(env, req);
  if (session instanceof Response) return session;

  // A missing device must be a 404, not a silent 200. Without this a bad id
  // makes the admin UI report "saved" while nothing changed.
  if (!(await db.getDevice(env, id))) return notFound('设备不存在');

  if (req.method === 'PATCH') {
    const body = await readJson<{ name?: string; icon?: string; hidden?: boolean }>(req);
    if (!body) return badRequest('invalid_body', 'invalid JSON');
    const patch: { name?: string; icon?: string; hidden?: boolean } = {};
    if (typeof body.name === 'string') patch.name = body.name.slice(0, 60);
    if (typeof body.icon === 'string') patch.icon = body.icon.slice(0, 40);
    if (typeof body.hidden === 'boolean') patch.hidden = body.hidden;
    if (!Object.keys(patch).length) return badRequest('empty_patch', '没有要修改的字段');
    invalidateStatus();
    await db.updateDevice(env, id, patch);
    await broadcastAll(env);
    return json({ ok: true, name: patch.name });
  }
  if (req.method === 'DELETE') {
    invalidateStatus();
    await db.deleteDevice(env, id);
    await broadcastAll(env);
    return json({ ok: true });
  }
  return json({ error: { code: 'method_not_allowed', message: 'method not allowed' } }, { status: 405 });
}

async function handlePairCode(env: Env, req: Request): Promise<Response> {
  const session = await requireAdmin(env, req);
  if (session instanceof Response) return session;

  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  let code = '';
  for (const b of bytes) code += alphabet[b % alphabet.length]!;

  const now = Date.now();
  await db.createPairCode(env, code, now, PAIR_CODE_TTL_MS);
  return json({ code, expiresAt: now + PAIR_CODE_TTL_MS, ttlSeconds: PAIR_CODE_TTL_MS / 1000 });
}

/**
 * Admin notification settings: list targets + rules, add/remove a target,
 * toggle a rule, and send a test push.
 */
async function handleNotifyAdmin(env: Env, req: Request): Promise<Response> {
  const session = await requireAdmin(env, req);
  if (session instanceof Response) return session;

  const url = new URL(req.url);
  const now = Date.now();
  await dbv2.ensureDefaultRules(env, now);

  if (req.method === 'GET') {
    const targets = await dbv2.listTargets(env, false);
    const rules = await dbv2.listRules(env);
    return json({
      targets: targets.map((t) => ({
        id: t.id,
        kind: t.kind,
        enabled: Boolean(t.enabled),
        // Never echo secrets back; show enough to identify the target.
        hint: (() => {
          try {
            const c = JSON.parse(t.config) as Record<string, unknown>;
            if (t.kind === 'bark') return String(c.deviceKey ?? '').slice(0, 6) + '…';
            if (t.kind === 'telegram') return `chat ${String(c.chatId ?? '')}`;
            return String(c.url ?? '').replace(/\/\/[^/]+/, '//…');
          } catch {
            return '—';
          }
        })(),
        createdAt: t.created_at,
      })),
      rules: rules.map((r) => ({
        key: r.key,
        enabled: Boolean(r.enabled),
        threshold: r.threshold,
      })),
    });
  }

  if (req.method === 'POST') {
    const body = await readJson<{
      action?: string;
      kind?: string;
      config?: Record<string, unknown>;
      rule?: string;
      enabled?: boolean;
      threshold?: number;
      targetId?: string;
    }>(req);
    if (!body?.action) return badRequest('invalid_body', 'action required');

    if (body.action === 'add-target') {
      const kind = body.kind ?? '';
      const err = validateTarget(kind, body.config ?? {});
      if (err) return badRequest('invalid_target', err);
      const id = randomId(8);
      await dbv2.addTarget(env, id, kind, JSON.stringify(body.config), now);
      return json({ ok: true, id });
    }

    if (body.action === 'delete-target') {
      if (!body.targetId) return badRequest('invalid_body', 'targetId required');
      await dbv2.deleteTarget(env, body.targetId);
      return json({ ok: true });
    }

    if (body.action === 'set-rule') {
      if (!body.rule) return badRequest('invalid_body', 'rule required');
      // A threshold-only update must not silently flip the rule off, so read
      // the existing row and only override what the request actually carries.
      const existing = await dbv2.getRule(env, body.rule);
      const enabled =
        typeof body.enabled === 'boolean' ? body.enabled : Boolean(existing?.enabled);
      const threshold =
        typeof body.threshold === 'number'
          ? Math.max(1, Math.min(100, Math.round(body.threshold)))
          : (existing?.threshold ?? null);
      await dbv2.setRule(env, body.rule, enabled, threshold, now);
      return json({ ok: true, enabled, threshold });
    }

    if (body.action === 'test') {
      const sent = await sendTest(
        env,
        'devmon 测试推送',
        '如果你看到这条消息，通知配置是对的',
        env.PUBLIC_URL,
      );
      return json({ ok: true, delivered: sent, targets: (await dbv2.listTargets(env, true)).length });
    }

    return badRequest('unknown_action', '未知操作');
  }

  return json({ error: { code: 'method_not_allowed', message: 'method not allowed' } }, { status: 405 });
}

/**
 * One-time migration: replace the object store's contents with an export.
 *
 * Guarded by the admin session and off unless MIGRATION_TOKEN matches, because
 * it deletes every table before inserting. Used once when moving off D1.
 */
async function handleStoreImport(env: Env, req: Request): Promise<Response> {
  // Token-guarded, not session-guarded: this runs against an empty store that
  // has no admin yet, so an authenticated import would be impossible.
  if (!env.MIGRATION_TOKEN) return forbidden('migration disabled');

  const body = await readJson<{ token?: string; tables?: Record<string, Record<string, unknown>[]> }>(req);
  if (!body?.token || !timingSafeEqual(body.token, env.MIGRATION_TOKEN)) {
    return forbidden('bad migration token');
  }
  if (!body.tables) return badRequest('invalid_body', 'tables required');

  const stub = env.STORE.get(env.STORE.idFromName('main'));
  const written = await stub.importAll(body.tables);
  invalidateStatus();
  return json({ ok: true, written });
}

/** Row counts, for verifying a migration. */
async function handleStoreStats(env: Env, req: Request): Promise<Response> {
  // Session OR migration token: before the migration there is no session.
  const withToken = env.MIGRATION_TOKEN && timingSafeEqual(
    new URL(req.url).searchParams.get('token') ?? '',
    env.MIGRATION_TOKEN,
  );
  if (!withToken) {
    const session = await requireAdmin(env, req);
    if (session instanceof Response) return session;
  }
  const stub = env.STORE.get(env.STORE.idFromName('main'));
  return json({ tables: await stub.stats() });
}

/**
 * Admin archive controls.
 *
 *   POST /api/admin/archive?daysAgo=1   archive one day now
 *   POST /api/admin/archive?pending=1   archive anything not yet in R2
 *   GET  /api/admin/archive?list=1      list archived objects
 *   GET  /api/admin/archive?date=...    download one day's JSON (decompressed)
 */
async function handleArchiveAdmin(env: Env, req: Request): Promise<Response> {
  const session = await requireAdmin(env, req);
  if (session instanceof Response) return session;

  const url = new URL(req.url);
  const tz = env.TZ_NAME || 'Asia/Shanghai';
  const now = Date.now();

  if (req.method === 'GET' && url.searchParams.get('list') === '1') {
    const listed = await env.ARCHIVE.list({ prefix: 'archive/', limit: 200 });
    return json({
      objects: (listed.objects ?? []).map((o) => ({
        key: o.key,
        size: o.size,
        uploaded: o.uploaded?.toISOString?.() ?? null,
        // Derive the date from the key rather than custom metadata: the key is
        // the durable contract, and some R2 implementations drop customMetadata
        // on list.
        date: o.key.match(/(\d{4})\/(\d{2})\/(\d{2})/)?.slice(1).join('-') ?? null,
        counts: o.customMetadata?.counts ?? null,
      })),
    });
  }

  if (req.method === 'GET') {
    const date = url.searchParams.get('date');
    if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      return badRequest('invalid_date', 'date=YYYY-MM-DD required');
    }
    const [y, m, d] = date.split('-');
    const obj = await env.ARCHIVE.get(`archive/${y}/${m}/${d}.json.gz`);
    if (!obj) return notFound('该日期没有归档');

    // Decompress so the browser gets readable JSON, not a .gz download.
    const decompressed = obj.body.pipeThrough(new DecompressionStream('gzip'));
    return new Response(decompressed, {
      headers: {
        'content-type': 'application/json; charset=utf-8',
        'content-disposition': `attachment; filename="devmon-${date}.json"`,
      },
    });
  }

  if (req.method === 'POST') {
    if (url.searchParams.get('pending') === '1') {
      const results = await archivePending(env, { keepDays: 30, maxDays: 5 });
      return json({ archived: results });
    }
    const daysAgo = Number(url.searchParams.get('daysAgo') ?? 1) || 1;
    const dayStart = localDayStartPlus(localDayStart(now, tz), tz, -daysAgo);
    const result = await archiveDay(env, dayStart);
    return json({ archived: result });
  }

  return json({ error: { code: 'method_not_allowed', message: 'method not allowed' } }, { status: 405 });
}

/**
 * Admin-only history backfill, for populating a fresh install with plausible
 * demo data (or rebuilding after an import). Deliberately gated behind the
 * admin session and ENABLE_BACKFILL so it is not an unauthenticated way to
 * forge your own uptime.
 */
async function handleBackfill(env: Env, req: Request): Promise<Response> {
  const session = await requireAdmin(env, req);
  if (session instanceof Response) return session;
  if (env.ENABLE_BACKFILL !== '1') return forbidden('backfill disabled');

  const body = await readJson<{
    deviceId?: string;
    segments?: { status?: string; start?: number; end?: number; day?: number }[];
    daysAgo?: number;
  }>(req);
  if (!body?.deviceId || !Array.isArray(body.segments)) {
    return badRequest('invalid_body', 'deviceId and segments required');
  }
  const device = await db.getDevice(env, body.deviceId);
  if (!device) return notFound('device not found');

  const tz = env.TZ_NAME || 'Asia/Shanghai';
  const dayStart = localDayStartPlus(Date.now(), tz, -(body.daysAgo ?? 0));
  const rows: { status: DeviceState; started_at: number; ended_at: number | null }[] = [];
  for (const s of body.segments) {
    const status = (s.status === 'online' || s.status === 'away' || s.status === 'offline'
      ? s.status
      : 'offline') as DeviceState;
    if (!Number.isFinite(s.start) || !Number.isFinite(s.end)) continue;
    rows.push({
      status,
      started_at: dayStart + (s.start as number) * 60_000,
      ended_at: dayStart + (s.end as number) * 60_000,
    });
  }
  await db.insertSegments(env, device.id, rows);
  return json({ ok: true, inserted: rows.length });
}

function mediaLabelPreview(ctx: { media?: { title?: string; artist?: string } } | null): string | null {
  if (!ctx?.media?.title) return null;
  return [ctx.media.artist, ctx.media.title].filter(Boolean).join(' - ');
}

function finiteOrNull(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

function intOrNull(v: unknown): number | null {
  const n = finiteOrNull(v);
  return n === null ? null : Math.round(n);
}

function safeParse<T>(s: string): T | null {
  try {
    return JSON.parse(s) as T;
  } catch {
    return null;
  }
}

/**
 * Stable human-comparable identifier for a device's key: a hex digest of the
 * decoded public key. Showing a raw base64url prefix is misleading — it can
 * legitimately start with '-' or '_', which reads like a rendering bug.
 */
async function keyFingerprint(publicKey: string): Promise<string> {
  try {
    const digest = await crypto.subtle.digest('SHA-256', fromBase64url(publicKey));
    const hex = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
    return hex.slice(0, 16).replace(/(.{4})(?=.)/g, '$1-');
  } catch {
    return 'unknown';
  }
}

// ---------------------------------------------------------------- entry

export default {
  async fetch(request: Request, rawEnv: Env): Promise<Response> {
    // Present the object-backed database under the same `DB` name the query
    // layer already uses, so no call site had to change.
    const env = withDatabase(rawEnv);
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, '') || '/';

    try {
      if (path === '/api/status' && request.method === 'GET') {
        return json(await publicStatus(env));
      }
      if (path === '/api/stats' && request.method === 'GET') {
        return json(await publicStats(env));
      }
      if (path === '/api/status/history' && request.method === 'GET') {
        return await handleHistory(env, request);
      }
      if (path === '/api/status/day' && request.method === 'GET') {
        return await handleDayDetail(env, request);
      }
      if (path === '/api/apps' && request.method === 'GET') {
        return await handleAppUsage(env, request);
      }
      if (path === '/api/metrics' && request.method === 'GET') {
        return await handleMetrics(env, request);
      }
      if (path === '/api/events/recent' && request.method === 'GET') {
        const limit = Math.min(100, Math.max(1, Number(url.searchParams.get('limit') ?? 40) || 40));
        const since = Number(url.searchParams.get('since') ?? 0) || 0;
        const rows = await dbv2.recentEvents(env, limit, since);
        const devices = await db.listDevices(env, { includeHidden: false });
        const nameOf = new Map(devices.map((d) => [d.id, d.name]));
        return json({
          events: rows.map((e) => ({
            id: e.id,
            deviceId: e.device_id,
            device: nameOf.get(e.device_id) ?? e.device_id,
            ts: e.ts,
            kind: e.kind,
            detail: e.detail,
          })),
        });
      }
      if (path === '/api/manual' && request.method === 'POST') {
        return await handleManualStatus(env, request);
      }
      if (path === '/api/events' || path === '/api/ws') {
        if (request.headers.get('Upgrade') !== 'websocket') {
          return new Response('expected websocket', { status: 426 });
        }
        // "Somebody opened the page" is the only meaningful visit signal; the
        // status endpoint is polled and would fire constantly.
        await maybeNotifyVisit(env, request);
        return await env.HUB.get(env.HUB.idFromName(HUB_NAME)).fetch(request);
      }
      if (path === '/api/ingest' && request.method === 'POST') {
        return await handleIngest(env, request);
      }
      if (path === '/api/pair' && request.method === 'POST') {
        return await handlePair(env, request);
      }
      if (path === '/api/auth/session' && request.method === 'GET') {
        const admin = await db.getAdmin(env);
        const session = await auth.currentSession(env, request);
        return json({
          authenticated: Boolean(session),
          setupRequired: !admin,
          username: admin?.username ?? null,
        });
      }
      if (path === '/api/auth/login' && request.method === 'POST') return await handleLogin(env, request);
      if (path === '/api/auth/logout' && request.method === 'POST') {
        await auth.endSession(env, request);
        return json({ ok: true }, { headers: { 'set-cookie': auth.clearCookie() } });
      }
      if (path === '/api/auth/setup' && request.method === 'POST') return await handleSetup(env, request);
      if (path === '/api/auth/password' && request.method === 'POST') {
        return await handleChangePassword(env, request);
      }

      if (path === '/api/admin/devices') return await handleAdminDevices(env, request);
      if (path.startsWith('/api/admin/devices/')) {
        return await handleAdminDevice(env, request, path.slice('/api/admin/devices/'.length));
      }
      if (path === '/api/admin/pair-code' && request.method === 'POST') {
        return await handlePairCode(env, request);
      }
      if (path === '/api/admin/backfill' && request.method === 'POST') {
        return await handleBackfill(env, request);
      }
      if (path === '/api/admin/store/import' && request.method === 'POST') {
        return await handleStoreImport(env, request);
      }
      if (path === '/api/admin/store/stats' && request.method === 'GET') {
        return await handleStoreStats(env, request);
      }
      if (path === '/api/admin/archive') {
        return await handleArchiveAdmin(env, request);
      }
      if (path === '/api/admin/notify') {
        return await handleNotifyAdmin(env, request);
      }

      if (path === '/api/health') return json({ ok: true, t: Date.now() });
      if (path.startsWith('/api/')) return notFound();

      return await env.ASSETS.fetch(request);
    } catch (err) {
      console.error('unhandled', err);
      return json({ error: { code: 'internal', message: 'internal error' } }, { status: 500 });
    }
  },

  async scheduled(_controller: ScheduledController, rawEnv: Env): Promise<void> {
    const env = withDatabase(rawEnv);
    const now = Date.now();
    const tz = env.TZ_NAME || 'Asia/Shanghai';

    const changed = await db.expireStaleDevices(env, now, STALE_AFTER_MS);
    await db.purgeExpiredSessions(env, now);

    // Retention. Metrics are the fastest-growing table (1440 rows/device/day),
    // so they get the shortest window; segments and usage can stay long enough
    // to power a year of history.
    const DAY = 86_400_000;
    // Move finished days to R2 before trimming D1. Order matters: the archive
    // is the copy of record, so nothing is deleted until it is written.
    let archiveOk = true;
    try {
      await archivePending(env, { keepDays: 30, maxDays: 2 });
    } catch (err) {
      // If the archive did not run, do NOT prune: the archive is the copy of
      // record, and deleting D1 rows first would lose them permanently.
      archiveOk = false;
      console.error('archive failed, skipping metrics prune', err);
    }

    const prunedMetrics = archiveOk ? await pruneArchivedMetrics(env, now - 30 * DAY) : 0;
    const prunedSegments = await dbv2.pruneSegments(env, now - 365 * DAY);
    const prunedUsage = await dbv2.pruneAppUsage(
      env,
      localDateKey(now - 400 * DAY, tz),
    );
    await dbv2.prunePairCodes(env, now);
    const prunedEvents = await dbv2.pruneEvents(env, now - 30 * DAY);

    if (prunedMetrics || prunedSegments || prunedUsage || prunedEvents) {
      console.log(
        `pruned metrics=${prunedMetrics} segments=${prunedSegments} usage=${prunedUsage} events=${prunedEvents}`,
      );
    }

    if (changed.length) await broadcastAll(env);
  },
} satisfies ExportedHandler<Env>;
