export interface Env {
  DB: D1Database;
  HUB: DurableObjectNamespace;
  ASSETS: Fetcher;
  ARCHIVE: R2Bucket;
  TZ_NAME: string;
  SETUP_TOKEN?: string;
  ENABLE_BACKFILL?: string;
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
  updated_at: number;
}

export interface SegmentRow {
  id: number;
  device_id: string;
  status: string;
  started_at: number;
  ended_at: number | null;
}
