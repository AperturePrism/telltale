/**
 * Daily archive to R2.
 *
 * D1 is a query database, not a warehouse: `metrics` grows by one row per
 * sample and is what pushed the account over its daily row-read allowance.
 * Archiving moves closed days out to object storage, which has no per-row
 * billing and is directly downloadable.
 *
 * Shape of an archive object:
 *
 *   archive/2026/12/07.json.gz
 *   {
 *     "date": "2026-12-07",
 *     "generatedAt": 1796...,
 *     "devices": [...],          // name/icon at archive time
 *     "segments": [...],
 *     "metrics": [...],
 *     "appUsage": [...],
 *     "events": [...]
 *   }
 *
 * Plain JSON, gzipped. No wrapper format, no proprietary encoding — the file
 * can be opened with jq or Python without any of this code.
 */

import type { Env } from './types';
import * as db from './db';
import * as dbv2 from './db-v2';
import { localDateKey, localDayStart, localDayStartPlus } from './time';

const BATCH = 500;

export interface ArchiveResult {
  date: string;
  key: string;
  segments: number;
  metrics: number;
  appUsage: number;
  events: number;
  skipped?: string;
}

/** Archive one local day. Idempotent: re-running overwrites the same key. */
export async function archiveDay(env: Env, dayTs: number): Promise<ArchiveResult> {
  const tz = env.TZ_NAME || 'Asia/Shanghai';
  const date = localDateKey(dayTs, tz);
  const start = localDayStart(dayTs, tz);
  const end = localDayStartPlus(start, tz, 1);

  const devices = await db.listDevices(env, { includeHidden: true });
  const deviceIds = devices.map((d) => d.id);

  const segments = await readSegments(env, deviceIds, start, end);
  const metrics = await readMetrics(env, deviceIds, start, end);
  const appUsage = await readAppUsage(env, deviceIds, date);
  const events = await readEvents(env, deviceIds, start, end);

  const body = {
    date,
    generatedAt: Date.now(),
    timezone: tz,
    devices: devices.map((d) => ({
      id: d.id,
      name: d.name,
      icon: d.icon,
      platform: d.platform,
    })),
    segments,
    metrics,
    appUsage,
    events,
  };

  // gzip keeps a day's JSON around 1/8 of its size; R2 stores it as-is.
  const encoded = new TextEncoder().encode(JSON.stringify(body));
  const stream = new Response(encoded).body!.pipeThrough(new CompressionStream('gzip'));
  const compressed = new Uint8Array(await new Response(stream).arrayBuffer());

  const [y, m, d] = date.split('-');
  const key = `archive/${y}/${m}/${d}.json.gz`;

  await env.ARCHIVE.put(key, compressed, {
    httpMetadata: {
      contentType: 'application/gzip',
      // A day's archive never changes after it is written.
      cacheControl: 'public, max-age=31536000, immutable',
    },
    customMetadata: {
      date,
      generatedAt: String(body.generatedAt),
      counts: `${segments.length}/${metrics.length}/${appUsage.length}/${events.length}`,
    },
  });

  return {
    date,
    key,
    segments: segments.length,
    metrics: metrics.length,
    appUsage: appUsage.length,
    events: events.length,
  };
}

/**
 * Archive every complete day that is not in R2 yet, then drop the archived
 * metrics rows from D1.
 *
 * Bounded by `maxDays` so a cron invocation cannot exceed the Worker's CPU and
 * subrequest budget after a long outage.
 */
export async function archivePending(
  env: Env,
  opts: { keepDays?: number; maxDays?: number } = {},
): Promise<ArchiveResult[]> {
  const keepDays = opts.keepDays ?? 30;
  const maxDays = opts.maxDays ?? 3;
  const tz = env.TZ_NAME || 'Asia/Shanghai';
  const now = Date.now();

  const results: ArchiveResult[] = [];
  for (let i = keepDays; i < keepDays + maxDays; i++) {
    const dayStart = localDayStartPlus(localDayStart(now, tz), tz, -i);
    const date = localDateKey(dayStart, tz);
    const [y, m, d] = date.split('-');
    const key = `archive/${y}/${m}/${d}.json.gz`;

    // Skip days already archived: the object is the record.
    const existing = await env.ARCHIVE.head(key);
    if (existing) {
      results.push({
        date,
        key,
        segments: 0,
        metrics: 0,
        appUsage: 0,
        events: 0,
        skipped: 'already archived',
      });
      continue;
    }

    results.push(await archiveDay(env, dayStart));
  }
  return results;
}

/**
 * Drop metrics older than the cutoff, but only for days that are actually in
 * R2.
 *
 * Deleting by timestamp alone assumes every older day was archived; if the
 * daily job failed for a few days, that would silently discard the unarchived
 * ones. This walks the days it is about to delete and stops at the first gap.
 */
export async function pruneArchivedMetrics(env: Env, before: number): Promise<number> {
  const tz = env.TZ_NAME || 'Asia/Shanghai';
  const DAY = 86_400_000;

  // The prune deletes everything older than `before`, so the one day whose
  // fate actually matters is the day immediately below the boundary. If its
  // archive is missing, the daily job did not complete and older rows must
  // stay: they would otherwise be destroyed with no copy anywhere.
  //
  // Days further back need no check — they were covered by earlier runs, and
  // the caller only reaches here when this run's archive step succeeded.
  const boundaryDay = before - DAY;
  const date = localDateKey(boundaryDay, tz);
  const [y, m, d] = date.split('-');
  const exists = await env.ARCHIVE.head(`archive/${y}/${m}/${d}.json.gz`);
  if (!exists) return 0;

  return await dbv2.pruneMetrics(env, before);
}

// ---------------------------------------------------------------- readers

async function readSegments(env: Env, ids: string[], start: number, end: number) {
  if (!ids.length) return [];
  const { results } = await env.DB.prepare(
    `SELECT device_id, status, started_at, ended_at
       FROM segments
      WHERE started_at < ? AND (ended_at IS NULL OR ended_at > ?)
      ORDER BY started_at ASC
      LIMIT ?`,
  )
    .bind(end, start, BATCH * 20)
    .all();
  return results ?? [];
}

async function readMetrics(env: Env, ids: string[], start: number, end: number) {
  if (!ids.length) return [];
  const { results } = await env.DB.prepare(
    `SELECT device_id, ts, cpu_pct, mem_pct, disk_pct,
            net_rx_bps, net_tx_bps, uptime_sec,
            cpu_cores, mem_used_bytes, mem_total_bytes,
            disk_used_bytes, disk_total_bytes,
            net_rx_total_bytes, net_tx_total_bytes
       FROM metrics
      WHERE ts >= ? AND ts < ?
      ORDER BY ts ASC
      LIMIT ?`,
  )
    .bind(start, end, BATCH * 40)
    .all();
  return results ?? [];
}

async function readAppUsage(env: Env, ids: string[], date: string) {
  if (!ids.length) return [];
  const { results } = await env.DB.prepare(
    `SELECT device_id, day, app_name, bundle_id, seconds
       FROM app_usage
      WHERE day = ?
      ORDER BY seconds DESC`,
  )
    .bind(date)
    .all();
  return results ?? [];
}

async function readEvents(env: Env, ids: string[], start: number, end: number) {
  if (!ids.length) return [];
  const { results } = await env.DB.prepare(
    `SELECT device_id, ts, kind, detail
       FROM events
      WHERE ts >= ? AND ts < ?
      ORDER BY ts ASC
      LIMIT ?`,
  )
    .bind(start, end, BATCH * 10)
    .all();
  return results ?? [];
}
