/**
 * D1 data access. Everything goes through here so the routes stay thin.
 */

import type { DeviceRow, DeviceState, Env, SegmentRow, TelemetryRow } from './types';

// ---------------------------------------------------------------- devices

export async function listDevices(env: Env, opts: { includeHidden: boolean }): Promise<DeviceRow[]> {
  const sql = opts.includeHidden
    ? 'SELECT * FROM devices ORDER BY created_at ASC'
    : 'SELECT * FROM devices WHERE hidden = 0 ORDER BY created_at ASC';
  const { results } = await env.DB.prepare(sql).all<DeviceRow>();
  return results ?? [];
}

export async function getDevice(env: Env, id: string): Promise<DeviceRow | null> {
  return await env.DB.prepare('SELECT * FROM devices WHERE id = ?').bind(id).first<DeviceRow>();
}

export async function getDeviceByPublicKey(env: Env, publicKey: string): Promise<DeviceRow | null> {
  return await env.DB.prepare('SELECT * FROM devices WHERE public_key = ?')
    .bind(publicKey)
    .first<DeviceRow>();
}

export async function createDevice(
  env: Env,
  input: { id: string; name: string; publicKey: string; icon: string; platform: string; now: number },
): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO devices (id, name, public_key, icon, platform, hidden, created_at, last_seen_at, last_state, last_online_at)
     VALUES (?, ?, ?, ?, ?, 0, ?, NULL, NULL, NULL)`,
  )
    .bind(input.id, input.name, input.publicKey, input.icon, input.platform, input.now)
    .run();
}

export async function updateDevice(
  env: Env,
  id: string,
  patch: { name?: string; icon?: string; hidden?: boolean },
): Promise<void> {
  const sets: string[] = [];
  const binds: unknown[] = [];
  if (patch.name !== undefined) {
    sets.push('name = ?');
    binds.push(patch.name);
  }
  if (patch.icon !== undefined) {
    sets.push('icon = ?');
    binds.push(patch.icon);
  }
  if (patch.hidden !== undefined) {
    sets.push('hidden = ?');
    binds.push(patch.hidden ? 1 : 0);
  }
  if (!sets.length) return;
  binds.push(id);
  await env.DB.prepare(`UPDATE devices SET ${sets.join(', ')} WHERE id = ?`)
    .bind(...binds)
    .run();
}

export async function deleteDevice(env: Env, id: string): Promise<void> {
  await env.DB.batch([
    env.DB.prepare('DELETE FROM segments WHERE device_id = ?').bind(id),
    env.DB.prepare('DELETE FROM telemetry WHERE device_id = ?').bind(id),
    env.DB.prepare('DELETE FROM devices WHERE id = ?').bind(id),
  ]);
}

// ---------------------------------------------------------------- telemetry

export async function getTelemetry(env: Env, deviceId: string): Promise<TelemetryRow | null> {
  return await env.DB.prepare('SELECT * FROM telemetry WHERE device_id = ?')
    .bind(deviceId)
    .first<TelemetryRow>();
}

export async function upsertTelemetry(
  env: Env,
  deviceId: string,
  t: {
    battery: number | null;
    charging: boolean | null;
    statusText: string | null;
    using: boolean;
    appName: string | null;
    /** `undefined` leaves the stored value alone; `null` clears it. */
    ctxMedia?: string | null;
    ctxSite?: string | null;
    ctxTerminal?: string | null;
    /** True once the client speaks the newer protocol and can express "none". */
    contextAuthoritative?: boolean;
    /**
     * Newest load sample, mirrored here so readers do not need to scan the
     * append-only `metrics` table. Null skips the write.
     */
    metrics?: {
      cpuPct: number | null;
      memPct: number | null;
      diskPct: number | null;
      netRxBps: number | null;
      netTxBps: number | null;
      uptimeSec: number | null;
      cpuCores: number | null;
      memUsedBytes: number | null;
      memTotalBytes: number | null;
      diskUsedBytes: number | null;
      diskTotalBytes: number | null;
      netRxTotalBytes: number | null;
      netTxTotalBytes: number | null;
      at: number;
    } | null;
    now: number;
  },
): Promise<void> {
  const hasContext = Boolean(t.ctxMedia || t.ctxSite || t.ctxTerminal);
  // The authority flag rides in as a 12th bound parameter rather than a literal,
  // because D1's support for numbered placeholders is unreliable.
  await env.DB.prepare(
    `INSERT INTO telemetry (device_id, battery, charging, status_text, in_use, app_name,
                            ctx_media, ctx_site, ctx_terminal, ctx_at, updated_at,
                            cpu_pct, mem_pct, disk_pct, net_rx_bps, net_tx_bps, uptime_sec,
                            cpu_cores, mem_used_bytes, mem_total_bytes,
                            disk_used_bytes, disk_total_bytes,
                            net_rx_total_bytes, net_tx_total_bytes, metrics_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
             ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(device_id) DO UPDATE SET
       battery = excluded.battery,
       charging = excluded.charging,
       status_text = excluded.status_text,
       in_use = excluded.in_use,
       app_name = excluded.app_name,
       -- Two cases:
       --   * An older client omits the context object entirely. COALESCE keeps
       --     whatever was there, so an upgrade does not blank the panel.
       --   * A current client always sends the object, with nulls meaning
       --     "nothing playing / no tab / no command". Those nulls must land,
       --     otherwise a stopped player keeps showing its last track.
       -- The contextAuthoritative flag picks the branch.
       ctx_media    = CASE WHEN ? THEN excluded.ctx_media    ELSE COALESCE(excluded.ctx_media, ctx_media)       END,
       ctx_site     = CASE WHEN ? THEN excluded.ctx_site     ELSE COALESCE(excluded.ctx_site, ctx_site)         END,
       ctx_terminal = CASE WHEN ? THEN excluded.ctx_terminal ELSE COALESCE(excluded.ctx_terminal, ctx_terminal) END,
       ctx_at       = CASE WHEN ? THEN excluded.ctx_at       ELSE COALESCE(excluded.ctx_at, ctx_at)             END,
       updated_at = excluded.updated_at,
       -- Mirror the newest sample so readers never touch the big table.
       cpu_pct             = COALESCE(excluded.cpu_pct, cpu_pct),
       mem_pct             = COALESCE(excluded.mem_pct, mem_pct),
       disk_pct            = COALESCE(excluded.disk_pct, disk_pct),
       net_rx_bps          = COALESCE(excluded.net_rx_bps, net_rx_bps),
       net_tx_bps          = COALESCE(excluded.net_tx_bps, net_tx_bps),
       uptime_sec          = COALESCE(excluded.uptime_sec, uptime_sec),
       cpu_cores           = COALESCE(excluded.cpu_cores, cpu_cores),
       mem_used_bytes      = COALESCE(excluded.mem_used_bytes, mem_used_bytes),
       mem_total_bytes     = COALESCE(excluded.mem_total_bytes, mem_total_bytes),
       disk_used_bytes     = COALESCE(excluded.disk_used_bytes, disk_used_bytes),
       disk_total_bytes    = COALESCE(excluded.disk_total_bytes, disk_total_bytes),
       net_rx_total_bytes  = COALESCE(excluded.net_rx_total_bytes, net_rx_total_bytes),
       net_tx_total_bytes  = COALESCE(excluded.net_tx_total_bytes, net_tx_total_bytes),
       metrics_at          = COALESCE(excluded.metrics_at, metrics_at)`,
  )
    .bind(
      deviceId,
      t.battery,
      t.charging === null ? null : t.charging ? 1 : 0,
      t.statusText,
      t.using ? 1 : 0,
      t.appName,
      t.ctxMedia ?? null,
      t.ctxSite ?? null,
      t.ctxTerminal ?? null,
      hasContext ? t.now : null,
      t.now,
      // Mirrored metrics. These fill VALUES slots 12-25, in the same order the
      // columns are declared above — they must come before the CASE flags.
      t.metrics?.cpuPct ?? null,
      t.metrics?.memPct ?? null,
      t.metrics?.diskPct ?? null,
      t.metrics?.netRxBps ?? null,
      t.metrics?.netTxBps ?? null,
      t.metrics?.uptimeSec ?? null,
      t.metrics?.cpuCores ?? null,
      t.metrics?.memUsedBytes ?? null,
      t.metrics?.memTotalBytes ?? null,
      t.metrics?.diskUsedBytes ?? null,
      t.metrics?.diskTotalBytes ?? null,
      t.metrics?.netRxTotalBytes ?? null,
      t.metrics?.netTxTotalBytes ?? null,
      t.metrics?.at ?? null,
      // Four copies, one per CASE in the SET clause. Positional `?` numbers
      // them in SQL-text order, and those CASEs come after VALUES — so these
      // belong at the very end, not in the middle of the metrics block.
      t.contextAuthoritative ? 1 : 0,
      t.contextAuthoritative ? 1 : 0,
      t.contextAuthoritative ? 1 : 0,
      t.contextAuthoritative ? 1 : 0,
    )
    .run();
}

/**
 * Store the latest health sample.
 *
 * Deliberately a separate statement from `upsertTelemetry`: that one already
 * has a long positional bind list and has shipped a column-shift bug once.
 * Eleven columns updated here map one-to-one onto eleven binds, in the same
 * order, which is easy to verify by eye.
 */
export async function upsertHealth(
  env: Env,
  deviceId: string,
  h: {
    load1: number | null;
    load5: number | null;
    load15: number | null;
    memPressure: string | null;
    swapUsedBytes: number | null;
    swapTotalBytes: number | null;
    thermal: string | null;
    lowPower: number | null;
    diskReadBps: number | null;
    diskWriteBps: number | null;
    wifiRssi: number | null;
    at: number;
  },
): Promise<void> {
  await env.DB.prepare(
    `UPDATE telemetry SET
       load1 = ?, load5 = ?, load15 = ?,
       mem_pressure = ?, swap_used_bytes = ?, swap_total_bytes = ?,
       thermal = ?, low_power = ?,
       disk_read_bps = ?, disk_write_bps = ?, wifi_rssi = ?,
       health_at = ?
     WHERE device_id = ?`,
  )
    .bind(
      h.load1,
      h.load5,
      h.load15,
      h.memPressure,
      h.swapUsedBytes,
      h.swapTotalBytes,
      h.thermal,
      h.lowPower,
      h.diskReadBps,
      h.diskWriteBps,
      h.wifiRssi,
      h.at,
      deviceId,
    )
    .run();
}

// ---------------------------------------------------------------- segments

/**
 * Record a state transition. Only writes when the state actually changes,
 * which keeps the table tiny: a laptop that sits online all day is one row.
 */
export async function recordState(
  env: Env,
  device: DeviceRow,
  next: DeviceState,
  now: number,
): Promise<boolean> {
  if (device.last_state === next) {
    // Same state: only refresh the heartbeat, plus the online timestamp so
    // "last online 3 minutes ago" keeps moving while the Mac is in use.
    if (next === 'online') {
      await env.DB.prepare('UPDATE devices SET last_seen_at = ?, last_online_at = ? WHERE id = ?')
        .bind(now, now, device.id)
        .run();
    } else {
      await env.DB.prepare('UPDATE devices SET last_seen_at = ? WHERE id = ?').bind(now, device.id).run();
    }
    return false;
  }

  const stmts = [
    // Close whatever is still open for this device.
    env.DB.prepare('UPDATE segments SET ended_at = ? WHERE device_id = ? AND ended_at IS NULL').bind(
      now,
      device.id,
    ),
    // Drop zero-length rows produced by rapid flapping.
    env.DB.prepare(
      'DELETE FROM segments WHERE device_id = ? AND ended_at IS NOT NULL AND ended_at <= started_at',
    ).bind(device.id),
    env.DB.prepare(
      'INSERT INTO segments (device_id, status, started_at, ended_at) VALUES (?, ?, ?, NULL)',
    ).bind(device.id, next, now),
    env.DB.prepare(
      `UPDATE devices SET last_seen_at = ?, last_state = ?,
         last_online_at = CASE WHEN ? = 'online' THEN ? ELSE last_online_at END
       WHERE id = ?`,
    ).bind(now, next, next, now, device.id),
  ];
  await env.DB.batch(stmts);
  return true;
}

/** All segments overlapping [from, to) for a set of devices. */
export async function segmentsInRange(
  env: Env,
  deviceIds: string[],
  from: number,
  to: number,
): Promise<SegmentRow[]> {
  if (!deviceIds.length) return [];
  const placeholders = deviceIds.map(() => '?').join(',');
  const { results } = await env.DB.prepare(
    `SELECT * FROM segments
      WHERE device_id IN (${placeholders})
        AND started_at < ?
        AND (ended_at IS NULL OR ended_at > ?)
      ORDER BY started_at ASC`,
  )
    .bind(...deviceIds, to, from)
    .all<SegmentRow>();
  return results ?? [];
}

/** Bulk insert for history backfill. */
export async function insertSegments(
  env: Env,
  deviceId: string,
  rows: { status: string; started_at: number; ended_at: number | null }[],
): Promise<void> {
  if (!rows.length) return;
  const stmt = env.DB.prepare(
    'INSERT INTO segments (device_id, status, started_at, ended_at) VALUES (?, ?, ?, ?)',
  );
  await env.DB.batch(rows.map((r) => stmt.bind(deviceId, r.status, r.started_at, r.ended_at)));
}

/**
 * Sweep devices whose last heartbeat is stale: they never sent an explicit
 * "offline", but the process died or the machine slept. Run on every ingest
 * and on a schedule.
 */
export async function expireStaleDevices(env: Env, now: number, staleAfterMs: number): Promise<string[]> {
  const cutoff = now - staleAfterMs;
  const { results } = await env.DB.prepare(
    `SELECT * FROM devices
      WHERE last_state IS NOT NULL AND last_state != 'offline'
        AND (last_seen_at IS NULL OR last_seen_at < ?)`,
  )
    .bind(cutoff)
    .all<DeviceRow>();
  const rows = results ?? [];
  const changed: string[] = [];
  for (const d of rows) {
    const ok = await recordState(env, d, 'offline', d.last_seen_at ?? now);
    if (ok) changed.push(d.id);
  }
  return changed;
}

// ---------------------------------------------------------------- admin

export interface AdminRow {
  id: number;
  username: string;
  password_hash: string;
  created_at: number;
}

export async function getAdmin(env: Env): Promise<AdminRow | null> {
  return await env.DB.prepare('SELECT * FROM admin WHERE id = 1').first<AdminRow>();
}

export async function createAdmin(env: Env, username: string, passwordHash: string, now: number) {
  await env.DB.prepare(
    'INSERT INTO admin (id, username, password_hash, created_at) VALUES (1, ?, ?, ?)',
  )
    .bind(username, passwordHash, now)
    .run();
}

export async function updateAdminPassword(env: Env, passwordHash: string): Promise<void> {
  await env.DB.prepare('UPDATE admin SET password_hash = ? WHERE id = 1').bind(passwordHash).run();
}

/** Invalidate every session except the one making the change. */
export async function deleteOtherSessions(env: Env, keepTokenHash: string): Promise<void> {
  await env.DB.prepare('DELETE FROM sessions WHERE token_hash != ?').bind(keepTokenHash).run();
}

// ---------------------------------------------------------------- sessions

export interface SessionRow {
  token_hash: string;
  created_at: number;
  expires_at: number;
  user_agent: string | null;
}

export async function createSession(
  env: Env,
  tokenHash: string,
  now: number,
  ttlMs: number,
  userAgent: string | null,
) {
  await env.DB.prepare(
    'INSERT INTO sessions (token_hash, created_at, expires_at, user_agent) VALUES (?, ?, ?, ?)',
  )
    .bind(tokenHash, now, now + ttlMs, userAgent)
    .run();
}

export async function getSession(env: Env, tokenHash: string, now: number): Promise<SessionRow | null> {
  return await env.DB.prepare('SELECT * FROM sessions WHERE token_hash = ? AND expires_at > ?')
    .bind(tokenHash, now)
    .first<SessionRow>();
}

export async function deleteSession(env: Env, tokenHash: string) {
  await env.DB.prepare('DELETE FROM sessions WHERE token_hash = ?').bind(tokenHash).run();
}

export async function purgeExpiredSessions(env: Env, now: number) {
  await env.DB.prepare('DELETE FROM sessions WHERE expires_at <= ?').bind(now).run();
}

// ---------------------------------------------------------------- pair codes

export async function createPairCode(env: Env, code: string, now: number, ttlMs: number) {
  await env.DB.prepare('INSERT INTO pair_codes (code, created_at, expires_at, used_at) VALUES (?, ?, ?, NULL)')
    .bind(code, now, now + ttlMs)
    .run();
}

export async function consumePairCode(env: Env, code: string, now: number): Promise<boolean> {
  const row = await env.DB.prepare(
    'SELECT * FROM pair_codes WHERE code = ? AND used_at IS NULL AND expires_at > ?',
  )
    .bind(code, now)
    .first<{ code: string }>();
  if (!row) return false;
  const res = await env.DB.prepare(
    'UPDATE pair_codes SET used_at = ? WHERE code = ? AND used_at IS NULL',
  )
    .bind(now, code)
    .run();
  return (res.meta.changes ?? 0) > 0;
}
