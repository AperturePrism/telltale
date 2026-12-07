/**
 * v2 data access: app usage, system metrics, manual status, notifications.
 */

import type { Env, TelemetryRow } from './types';

// ---------------------------------------------------------------- app usage

export interface AppUsageRow {
  app_name: string;
  bundle_id: string | null;
  seconds: number;
}

/**
 * Usage arrives as deltas from the client's local aggregation window, not as
 * absolute totals, so a client restart cannot roll the numbers backwards.
 */
export async function addAppUsage(
  env: Env,
  deviceId: string,
  day: string,
  entries: { appName: string; bundleId?: string | null; seconds: number }[],
  now: number,
): Promise<void> {
  if (!entries.length) return;
  const stmt = env.DB.prepare(
    `INSERT INTO app_usage (device_id, day, app_name, bundle_id, seconds, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(device_id, day, app_name) DO UPDATE SET
       seconds = seconds + excluded.seconds,
       bundle_id = COALESCE(excluded.bundle_id, bundle_id),
       updated_at = excluded.updated_at`,
  );
  await env.DB.batch(
    entries.map((e) =>
      stmt.bind(deviceId, day, e.appName.slice(0, 80), e.bundleId?.slice(0, 120) ?? null, Math.max(0, Math.round(e.seconds)), now),
    ),
  );
}

export async function appUsageForDay(
  env: Env,
  deviceIds: string[],
  day: string,
  limit = 40,
): Promise<{ device_id: string; app_name: string; bundle_id: string | null; seconds: number }[]> {
  if (!deviceIds.length) return [];
  const ph = deviceIds.map(() => '?').join(',');
  const { results } = await env.DB.prepare(
    `SELECT device_id, app_name, bundle_id, SUM(seconds) AS seconds
       FROM app_usage
      WHERE device_id IN (${ph}) AND day = ?
      GROUP BY device_id, app_name, bundle_id
      ORDER BY seconds DESC
      LIMIT ?`,
  )
    .bind(...deviceIds, day, limit)
    .all<{ device_id: string; app_name: string; bundle_id: string | null; seconds: number }>();
  return results ?? [];
}

/**
 * Per-app totals across a date range in one round trip.
 *
 * The naive approach loops one query per day; at 30 days that is 30 D1
 * round trips for a single page view. This groups in SQL instead.
 */
export async function appUsageInRange(
  env: Env,
  deviceIds: string[],
  fromDay: string,
  toDay: string,
  limit = 40,
): Promise<{ app_name: string; seconds: number }[]> {
  if (!deviceIds.length) return [];
  const ph = deviceIds.map(() => '?').join(',');
  const { results } = await env.DB.prepare(
    `SELECT app_name, SUM(seconds) AS seconds
       FROM app_usage
      WHERE device_id IN (${ph}) AND day BETWEEN ? AND ?
      GROUP BY app_name
      ORDER BY seconds DESC
      LIMIT ?`,
  )
    .bind(...deviceIds, fromDay, toDay, limit)
    .all<{ app_name: string; seconds: number }>();
  return results ?? [];
}

/** Daily totals for a trend line. */
export async function appUsageSeries(
  env: Env,
  deviceIds: string[],
  fromDay: string,
  toDay: string,
): Promise<{ day: string; seconds: number }[]> {
  if (!deviceIds.length) return [];
  const ph = deviceIds.map(() => '?').join(',');
  const { results } = await env.DB.prepare(
    `SELECT day, SUM(seconds) AS seconds
       FROM app_usage
      WHERE device_id IN (${ph}) AND day BETWEEN ? AND ?
      GROUP BY day ORDER BY day ASC`,
  )
    .bind(...deviceIds, fromDay, toDay)
    .all<{ day: string; seconds: number }>();
  return results ?? [];
}

// ---------------------------------------------------------------- metrics

export interface MetricRow {
  ts: number;
  cpu_pct: number | null;
  mem_pct: number | null;
  disk_pct: number | null;
  net_rx_bps: number | null;
  net_tx_bps: number | null;
  uptime_sec: number | null;
  cpu_cores: number | null;
  mem_used_bytes: number | null;
  mem_total_bytes: number | null;
  disk_used_bytes: number | null;
  disk_total_bytes: number | null;
  net_rx_total_bytes: number | null;
  net_tx_total_bytes: number | null;
}

export async function insertMetric(
  env: Env,
  deviceId: string,
  m: {
    ts: number;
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
  },
): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO metrics (device_id, ts, cpu_pct, mem_pct, disk_pct, net_rx_bps, net_tx_bps, uptime_sec,
                          cpu_cores, mem_used_bytes, mem_total_bytes, disk_used_bytes, disk_total_bytes,
                          net_rx_total_bytes, net_tx_total_bytes)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(device_id, ts) DO NOTHING`,
  )
    .bind(
      deviceId,
      m.ts,
      m.cpuPct,
      m.memPct,
      m.diskPct,
      m.netRxBps,
      m.netTxBps,
      m.uptimeSec,
      m.cpuCores,
      m.memUsedBytes,
      m.memTotalBytes,
      m.diskUsedBytes,
      m.diskTotalBytes,
      m.netRxTotalBytes,
      m.netTxTotalBytes,
    )
    .run();
}

export async function metricsInRange(
  env: Env,
  deviceId: string,
  from: number,
  to: number,
  limit = 720,
): Promise<MetricRow[]> {
  const { results } = await env.DB.prepare(
    `SELECT ts, cpu_pct, mem_pct, disk_pct, net_rx_bps, net_tx_bps, uptime_sec,
            cpu_cores, mem_used_bytes, mem_total_bytes, disk_used_bytes, disk_total_bytes,
            net_rx_total_bytes, net_tx_total_bytes
       FROM metrics
      WHERE device_id = ? AND ts >= ? AND ts <= ?
      ORDER BY ts ASC
      LIMIT ?`,
  )
    .bind(deviceId, from, to, limit)
    .all<MetricRow>();
  return results ?? [];
}

/** All manual overrides in one query. */
export async function allManualStatuses(env: Env): Promise<Map<string, ManualStatusRow>> {
  const { results } = await env.DB.prepare('SELECT * FROM manual_status').all<ManualStatusRow>();
  const out = new Map<string, ManualStatusRow>();
  for (const r of results ?? []) out.set(r.device_id, r);
  return out;
}

/** Telemetry for every device in one query. */
export async function allTelemetry(env: Env): Promise<Map<string, TelemetryRow>> {
  const { results } = await env.DB.prepare('SELECT * FROM telemetry').all<TelemetryRow>();
  const out = new Map<string, TelemetryRow>();
  for (const r of results ?? []) out.set(r.device_id, r);
  return out;
}

/**
 * Latest sample for every device, in one row per device.
 *
 * This used to `JOIN (SELECT MAX(ts) ... GROUP BY device_id)`, which scans the
 * whole `metrics` table. At a 30s cadence that table reaches ~86k rows per
 * device per month, and the query runs on every heartbeat — it alone was
 * enough to exhaust D1's daily row-read allowance.
 *
 * The newest sample is mirrored onto `telemetry` (one row per device) on every
 * ingest, so this is now a plain table scan of `devices` rows.
 */
export async function latestMetricsAll(env: Env): Promise<Map<string, MetricRow>> {
  const { results } = await env.DB.prepare(
    `SELECT device_id, metrics_at AS ts, cpu_pct, mem_pct, disk_pct,
            net_rx_bps, net_tx_bps, uptime_sec,
            cpu_cores, mem_used_bytes, mem_total_bytes,
            disk_used_bytes, disk_total_bytes,
            net_rx_total_bytes, net_tx_total_bytes
       FROM telemetry
      WHERE metrics_at IS NOT NULL`,
  ).all<MetricRow & { device_id: string }>();
  const out = new Map<string, MetricRow>();
  for (const r of results ?? []) out.set(r.device_id, r);
  return out;
}

/** Latest sample per device, for the device cards. */
export async function latestMetrics(env: Env, deviceId: string): Promise<MetricRow | null> {
  return await env.DB.prepare(
    `SELECT ts, cpu_pct, mem_pct, disk_pct, net_rx_bps, net_tx_bps, uptime_sec,
            cpu_cores, mem_used_bytes, mem_total_bytes, disk_used_bytes, disk_total_bytes,
            net_rx_total_bytes, net_tx_total_bytes
       FROM metrics WHERE device_id = ? ORDER BY ts DESC LIMIT 1`,
  )
    .bind(deviceId)
    .first<MetricRow>();
}

/** Trim old samples so the table does not grow without bound. */
export async function pruneMetrics(env: Env, olderThan: number): Promise<number> {
  const res = await env.DB.prepare('DELETE FROM metrics WHERE ts < ?').bind(olderThan).run();
  return res.meta.changes ?? 0;
}

/**
 * Drop closed segments older than the cutoff. Only *closed* rows are pruned:
 * an open row is a device that is currently in that state, and deleting it
 * would erase the ongoing session.
 *
 * History charts read at most 37 days back (30 + a week of ghost), so a
 * one-year floor leaves plenty of headroom for a future longer range.
 */
export async function pruneSegments(env: Env, olderThan: number): Promise<number> {
  const res = await env.DB.prepare(
    'DELETE FROM segments WHERE ended_at IS NOT NULL AND ended_at < ?',
  )
    .bind(olderThan)
    .run();
  return res.meta.changes ?? 0;
}

/** App usage is keyed by day, so pruning is a single string comparison. */
export async function pruneAppUsage(env: Env, beforeDay: string): Promise<number> {
  const res = await env.DB.prepare('DELETE FROM app_usage WHERE day < ?').bind(beforeDay).run();
  return res.meta.changes ?? 0;
}

/** Old pair codes and expired manual overrides are harmless but accumulate. */
export async function prunePairCodes(env: Env, olderThan: number): Promise<number> {
  const res = await env.DB.prepare('DELETE FROM pair_codes WHERE expires_at < ?').bind(olderThan).run();
  return res.meta.changes ?? 0;
}

// ---------------------------------------------------------------- manual status

export interface ManualStatusRow {
  device_id: string;
  state: string;
  text: string | null;
  expires_at: number | null;
  updated_at: number;
}

export async function getManualStatus(env: Env, deviceId: string): Promise<ManualStatusRow | null> {
  return await env.DB.prepare('SELECT * FROM manual_status WHERE device_id = ?')
    .bind(deviceId)
    .first<ManualStatusRow>();
}

export async function setManualStatus(
  env: Env,
  deviceId: string,
  state: string,
  text: string | null,
  expiresAt: number | null,
  now: number,
): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO manual_status (device_id, state, text, expires_at, updated_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(device_id) DO UPDATE SET
       state = excluded.state, text = excluded.text,
       expires_at = excluded.expires_at, updated_at = excluded.updated_at`,
  )
    .bind(deviceId, state, text, expiresAt, now)
    .run();
}

export async function clearManualStatus(env: Env, deviceId: string): Promise<void> {
  await env.DB.prepare('DELETE FROM manual_status WHERE device_id = ?').bind(deviceId).run();
}

// ---------------------------------------------------------------- notifications

export interface NotifyTargetRow {
  id: string;
  kind: string;
  config: string;
  enabled: number;
  created_at: number;
}

export interface NotifyRuleRow {
  key: string;
  enabled: number;
  threshold: number | null;
  updated_at: number;
}

export async function listTargets(env: Env, onlyEnabled = true): Promise<NotifyTargetRow[]> {
  const sql = onlyEnabled
    ? 'SELECT * FROM notify_targets WHERE enabled = 1 ORDER BY created_at ASC'
    : 'SELECT * FROM notify_targets ORDER BY created_at ASC';
  const { results } = await env.DB.prepare(sql).all<NotifyTargetRow>();
  return results ?? [];
}

export async function addTarget(
  env: Env,
  id: string,
  kind: string,
  config: string,
  now: number,
): Promise<void> {
  await env.DB.prepare(
    'INSERT INTO notify_targets (id, kind, config, enabled, created_at) VALUES (?, ?, ?, 1, ?)',
  )
    .bind(id, kind, config, now)
    .run();
}

export async function deleteTarget(env: Env, id: string): Promise<void> {
  await env.DB.prepare('DELETE FROM notify_targets WHERE id = ?').bind(id).run();
}

export async function listRules(env: Env): Promise<NotifyRuleRow[]> {
  const { results } = await env.DB.prepare('SELECT * FROM notify_rules ORDER BY key ASC').all<NotifyRuleRow>();
  return results ?? [];
}

export async function getRule(env: Env, key: string): Promise<NotifyRuleRow | null> {
  return await env.DB.prepare('SELECT * FROM notify_rules WHERE key = ?').bind(key).first<NotifyRuleRow>();
}

export async function setRule(
  env: Env,
  key: string,
  enabled: boolean,
  threshold: number | null,
  now: number,
): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO notify_rules (key, enabled, threshold, updated_at) VALUES (?, ?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET
       enabled = excluded.enabled, threshold = excluded.threshold, updated_at = excluded.updated_at`,
  )
    .bind(key, enabled ? 1 : 0, threshold, now)
    .run();
}

/** Ensure the four built-in rules exist so the admin UI can always list them. */
export async function ensureDefaultRules(env: Env, now: number): Promise<void> {
  const defaults: { key: string; threshold: number | null }[] = [
    { key: 'device_online', threshold: null },
    { key: 'device_offline', threshold: null },
    { key: 'low_battery', threshold: 20 },
    { key: 'page_visit', threshold: null },
  ];
  const stmt = env.DB.prepare(
    'INSERT OR IGNORE INTO notify_rules (key, enabled, threshold, updated_at) VALUES (?, 0, ?, ?)',
  );
  await env.DB.batch(defaults.map((d) => stmt.bind(d.key, d.threshold, now)));
}

// ---------------------------------------------------------------- events

export interface EventRow {
  id: number;
  device_id: string;
  ts: number;
  kind: string;
  detail: string | null;
}

/** Append one timeline entry. Best-effort: never blocks an ingest. */
export async function addEvent(
  env: Env,
  deviceId: string,
  ts: number,
  kind: string,
  detail: string | null,
): Promise<void> {
  await env.DB.prepare(
    'INSERT INTO events (device_id, ts, kind, detail) VALUES (?, ?, ?, ?)',
  )
    .bind(deviceId, ts, kind, detail?.slice(0, 200) ?? null)
    .run();
}

export async function recentEvents(
  env: Env,
  limit = 40,
  sinceTs = 0,
): Promise<EventRow[]> {
  const { results } = await env.DB.prepare(
    'SELECT * FROM events WHERE ts >= ? ORDER BY ts DESC, id DESC LIMIT ?',
  )
    .bind(sinceTs, limit)
    .all<EventRow>();
  return results ?? [];
}

export async function pruneEvents(env: Env, olderThan: number): Promise<number> {
  const res = await env.DB.prepare('DELETE FROM events WHERE ts < ?').bind(olderThan).run();
  return res.meta.changes ?? 0;
}
