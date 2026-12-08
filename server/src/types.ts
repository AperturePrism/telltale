export interface Env {
  DB: D1Database;
  HUB: DurableObjectNamespace;
  ASSETS: Fetcher;
  ARCHIVE: R2Bucket;
  STORE: DurableObjectNamespace<import('./store').Store>;
  TZ_NAME: string;
  SETUP_TOKEN?: string;
  ENABLE_BACKFILL?: string;
  MIGRATION_TOKEN?: string;
  PUBLIC_URL?: string;
}

export type DeviceState = 'online' | 'away' | 'offline';

export interface DeviceRow {
  id: string;
  name: string;
  public_key: string;
  icon: string;
  platform: string;
  hidden: number;
  created_at: number;
  last_seen_at: number | null;
  last_state: string | null;
  last_online_at: number | null;
}

export interface TelemetryRow {
  device_id: string;
  battery: number | null;
  charging: number | null;
  status_text: string | null;
  in_use: number;
  app_name: string | null;
  ctx_media: string | null;
  ctx_site: string | null;
  ctx_terminal: string | null;
  ctx_at: number | null;

  // Mirrored metrics, so readers never scan the append-only `metrics` table.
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
  metrics_at: number | null;

  // Health signals.
  load1: number | null;
  load5: number | null;
  load15: number | null;
  mem_pressure: string | null;
  swap_used_bytes: number | null;
  swap_total_bytes: number | null;
  thermal: string | null;
  low_power: number | null;
  disk_read_bps: number | null;
  disk_write_bps: number | null;
  wifi_rssi: number | null;
  health_at: number | null;

  updated_at: number;
}

export interface SegmentRow {
  id: number;
  device_id: string;
  status: string;
  started_at: number;
  ended_at: number | null;
}
