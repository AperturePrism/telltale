-- Adds system-health columns to an existing install.
-- Fresh installs get them from schema.sql; this file is only for databases
-- created before the columns existed.

ALTER TABLE telemetry ADD COLUMN load1 REAL;
ALTER TABLE telemetry ADD COLUMN load5 REAL;
ALTER TABLE telemetry ADD COLUMN load15 REAL;
ALTER TABLE telemetry ADD COLUMN mem_pressure TEXT;
ALTER TABLE telemetry ADD COLUMN swap_used_bytes INTEGER;
ALTER TABLE telemetry ADD COLUMN swap_total_bytes INTEGER;
ALTER TABLE telemetry ADD COLUMN thermal TEXT;
ALTER TABLE telemetry ADD COLUMN low_power INTEGER;
ALTER TABLE telemetry ADD COLUMN disk_read_bps INTEGER;
ALTER TABLE telemetry ADD COLUMN disk_write_bps INTEGER;
ALTER TABLE telemetry ADD COLUMN wifi_rssi INTEGER;
ALTER TABLE telemetry ADD COLUMN health_at INTEGER;
