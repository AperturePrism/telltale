# Telltale

**A self-hosted presence page for your Mac.** · [中文](README.zh-CN.md)

Telltale shows what you're actually doing — the track playing, the site open in
front of you, the command running in your terminal — on a page you host
yourself, with a native menu bar client and an edge-hosted backend that costs
nothing to run.

```
┌──────────────┐   Ed25519-signed HTTPS   ┌─────────────────────────┐
│ Mac client   │ ───────────────────────► │ Cloudflare Worker       │
│ SwiftUI      │      POST /api/ingest    │  ├ Store (SQLite, state)│
│ menu bar     │                          │  ├ R2    (daily archive)│
└──────────────┘                          │  └ Hub   (WebSocket)    │
                                          └─────────────────────────┘
                                                      │ WebSocket
                                                      ▼
                                             browser status page
```

## What it shows

- **Online / away / offline** — derived from screen lock, idle time, and a
  heartbeat timeout, so a crashed machine never looks online.
- **Battery, CPU, memory, disk, network** — sampled every 30s.
- **System health** — load average, memory pressure, swap, thermal state, low
  power mode, disk throughput and Wi-Fi signal. All public API; no SMC, no
  extra permissions.
- **Now playing** — track and artist from any player that reports to the OS,
  including NetEase Cloud Music, QQ Music, Apple Music and Spotify.
- **Current page** — the *host* of the active browser tab, never the full URL.
- **Terminal** — the name of the process running in the front tab, never its
  arguments.
- **History** — per-day timelines, a 14-day trend, an hour-of-day heatmap, and a
  filterable device view.
- **Daily archives** — every finished day is written to R2 as plain gzipped
  JSON you can download and read with `jq`.

## Design notes

**The client is native, not a daemon script.** It needs to read battery state,
screen lock, idle time and the frontmost app — none of which a shell script can
do reliably.

**Devices authenticate with Ed25519, not a shared token.** The server stores
only public keys. A leaked client config cannot forge another device's status,
and there is no secret to rotate.

**History is an event log, not a snapshot table.** A row is written only when
the state actually changes. A laptop that is online all day is one row.

**Exposure is minimized at the source.** Browser context reports a host, not a
URL. Terminal context reports a process name, not a command line. The detailed
data lives in the archive; the public page only ever sees the summary.

**One object holds the database.** All tables live in a single Durable Object
backed by SQLite. That gives real transactions (a pair code is consumed exactly
once, a state change writes three rows atomically) and no network hop per query
— neither of which object storage could provide. Finished days are archived to
R2 and pruned, so the object stays small.

## Layout

```
server/            Cloudflare Worker
  src/index.ts       routes, signature verification, history aggregation
  src/hub.ts         Durable Object: WebSocket fan-out
  src/store.ts       Durable Object holding the SQLite database
  src/d1-shim.ts     D1-shaped facade over the object store
  src/db.ts          query layer (unchanged SQL, object-backed)
  src/db-v2.ts       app usage, metrics, manual status, events
  src/archive.ts     daily R2 archive
  src/auth.ts        password hashing and sessions
  src/notify.ts      Bark / Telegram / webhook push
  src/time.ts        timezone-safe day bucketing
  src/crypto.ts      Ed25519 verification
  web/               static pages, no build step
  schema.sql

client-mac/        SwiftUI menu bar app
  Sources/DeviceMonitor/
    AppState.swift          lifecycle, reporting, manual status
    Activity.swift          lock / idle / battery state
    Context.swift           what's playing, browsing, running
    MediaRemoteSampler.swift  now-playing bridge
    Metrics.swift           CPU, memory, disk, network
    UsageTracker.swift      foreground app time
    APIClient.swift         signed HTTP

scripts/           deploy, build, install, tests
```

## Quick start

### 1. Backend

```bash
cd server
npm install
npx wrangler deploy
```

Nothing to provision: the Durable Object creates its own schema on first use,
and the R2 bucket is created by `./scripts/deploy.sh` if you prefer one command.

First visit to your worker's URL opens the setup screen for the admin account.

### 2. Mac client

```bash
./scripts/make-signing-cert.sh   # one-time; creates a local signing identity
./scripts/build-app.sh
./scripts/install-mac.sh
```

The client asks for your server URL and a pair code. Generate one in the
dashboard under **后台 → 生成配对码**.

### 3. Optional: push notifications

The dashboard supports Bark (iOS), Telegram and generic webhooks, with rules
for device online, device offline, low battery and page visits.

## Security

- **Signing keys never leave the machine.** Stored at
  `~/Library/Application Support/dev.telltale.mac/device-key` with mode 0600.
- **The request signature** covers method, path, timestamp and a SHA-256 of the
  body. Timestamps older than two minutes are rejected, so a captured request
  cannot be replayed.
- **Passwords** are PBKDF2-SHA256 with a per-hash iteration count, so the cost
  can be raised later without invalidating existing hashes.
- **Sessions** are opaque random tokens; the database stores only their SHA-256
  and a single row can be revoked.
- **The status page is public by default.** Use the manual state to say
  "meeting" without exposing what you are running, or mark a device hidden.

## About the MediaRemote bridge

macOS 15 stopped answering ordinary third-party processes for Now Playing
information: every direct call to `MediaRemote.framework` returns nil,
regardless of signing, entitlements or the audio capture permission.

Telltale works around this the same way the open-source
[mediaremote-adapter](https://github.com/ejbills/mediaremote-adapter) does — by
loading a small adapter through `/usr/bin/perl`, a signed system binary that
`mediaremoted` still trusts. The adapter is compiled from that project's source
(BSD-3-Clause, license included at
`client-mac/Resources/MediaRemoteAdapter/LICENSE`) rather than taken from
another app's bundle.

This is deliberately confined to `MediaRemoteSampler.swift`. If Apple closes the
hole, only that file needs replacing, and every other source of track
information keeps working.

## Other platform support

Only macOS is implemented. The server is platform-agnostic — any client that can
produce an Ed25519 signature and POST JSON can report. See `server/src/crypto.ts`
for the canonical string.

## License

MIT. See [LICENSE](LICENSE). The bundled MediaRemote adapter is BSD-3-Clause.
