# Contributing to Telltale

Thanks for looking. This document covers the things that are not obvious from
reading the code — where the sharp edges are, what will get a pull request
rejected, and how to test what you changed.

## Setting up

You need two toolchains, because the two halves of the project are unrelated:

| Part | Requirement |
|---|---|
| `server/` | Node 22+, and a Cloudflare account for deploying |
| `client-mac/` | macOS 14+, **full Xcode** (not just Command Line Tools) |

Xcode matters: the client uses SwiftUI's `@State` / `@ObservedObject` macros,
and those live in the full toolchain. A CLT-only install fails with
`SwiftUIMacros not found`, which looks like a broken project but is a missing
toolchain.

```bash
# Server
cd server
npm install
cp wrangler.example.jsonc wrangler.jsonc

# Client — a stable signing identity is required for TCC permissions to stick
./scripts/make-signing-cert.sh
cd client-mac && swift build
```

## Running the tests

```bash
# End-to-end suite. Needs a running dev server; the object store creates its
# own schema, so there is nothing to provision.
cd server
npx wrangler dev --local --port 8787 &
node ../scripts/e2e.mjs http://localhost:8787
```

The suite covers pairing, signature verification, replay rejection, history
aggregation and admin auth. It is the only automated test — there are no unit
tests, deliberately. Everything in this project is integration behaviour
(does the signed request land, does the day bucket split correctly, does the
cache go stale), and mocking a database to test it would prove nothing about
the thing that breaks.

**If you change something the suite covers, add an assertion for it.** The
suite has already caught two real bugs that a type check could not: a status
cache that outlived the ingest that invalidated it, and a schema that had
drifted from the code. Both would have shipped.

## What CI runs

`.github/workflows/ci.yml` has two jobs:

- **server** — typecheck, boot `wrangler dev`, apply the schema, run the suite
- **client** — `swift build -c release` on `macos-latest`

Linux-only Swift is not enough for the client; the job must stay on a macOS
runner.

## Where the sharp edges are

### MediaRemote

`client-mac/Sources/DeviceMonitor/MediaRemoteSampler.swift` is the only file
that talks to the private `MediaRemote.framework`, and it does so by loading a
small adapter through `/usr/bin/perl`.

That is not a stylistic choice. Since macOS 15, `mediaremoted` refuses to
answer ordinary third-party processes — every direct call returns nil, whatever
the signing, entitlements or audio capture permission. Apple's own signed
binaries still get an answer, so perl acts as the trusted host.

**Do not spread this pattern.** If you need something else out of MediaRemote,
add it to that file or don't add it. When Apple closes this hole, one file
should need replacing.

The adapter itself is compiled from
[ejbills/mediaremote-adapter](https://github.com/ejbills/mediaremote-adapter)
(BSD-3-Clause, license in `client-mac/Resources/MediaRemoteAdapter/`). Do not
replace it with a binary extracted from another app.

### Privacy boundaries

The status page is public by default. Several things are deliberately lossy
before they ever leave the machine:

| Source | Reported | Not reported |
|---|---|---|
| Browser | host (`github.com`) | path, query, title |
| Terminal | process name (`ssh`) | full command line, arguments |
| Media | title and artist | file paths |

These limits are the reason the project is safe to run. A pull request that
adds full URLs or command lines to the public payload will be rejected, even
behind a flag — the detailed data belongs in the archive, which is
authenticated.

### The query budget

Data lives in one Durable Object (`Store`) with SQLite inside. Its free
allowance is 5M rows read and 100k rows written per day — generous, but it is a
quota, not a guarantee.

Before adding a query to a hot path (`/api/ingest`, `publicStatus`,
`broadcastAll`), check what it scans:

- Reading one row by primary key is fine.
- Reading a table that grows with time is not, unless it is bounded.
- `MAX(...)` over a growing table is never fine on a hot path.

That last one is not hypothetical. An earlier version of this project did
`JOIN (SELECT MAX(ts) ... GROUP BY device_id)` on the append-only `metrics`
table once per heartbeat and exhausted a day's allowance in hours.

Prefer the mirrored columns on `telemetry` (one row per device) over aggregating
`metrics` or `events`. Historical aggregates belong in the archive path, which
runs once a day.

Each query is also one RPC into the object, so a loop of queries over devices
costs N round trips. Batch by loading all rows once — `allTelemetry()` and
friends exist for that reason.

### The status cache

`publicStatus()` is cached for five seconds because it runs on every heartbeat.
Anything that mutates a device **must** call `invalidateStatus()` — pairing,
rename, delete, manual status, and ingest. Missing that call produces a bug
that only shows up as "the device I just brought online reads as offline",
which is confusing enough that it has already happened once.

## Debugging the client

The menu bar app exposes the same code paths from the command line, so most
things can be checked without clicking anything:

```bash
./client-mac/.build/debug/DeviceMonitor --probe              # what it would report now
./client-mac/.build/debug/DeviceMonitor --context            # what's playing/browsing/running
./client-mac/.build/debug/DeviceMonitor --extract <bundle>   # extractors for one app
./client-mac/.build/debug/DeviceMonitor --status             # stored config
./client-mac/.build/debug/DeviceMonitor --once [state]       # send one heartbeat
./client-mac/.build/debug/DeviceMonitor --manual away "开会中" 60
```

Note that the debug binary resolves its bundled adapter through the app
bundle, so `--context` from `.build/debug` will not find the MediaRemote
helper. Use the packaged app for that:

```bash
./scripts/build-app.sh
./dist/DeviceMonitor.app/Contents/MacOS/DeviceMonitor --extract com.apple.Music
```

## Style

Match the surrounding code. A few conventions worth stating because they are
not universal:

- **Comments explain why, not what.** `// increment i` is noise. `// the
  callback lands on the main queue, so a background read never sees it`
  is the kind of thing that saves the next reader an hour.
- **Name the failure mode.** A guard clause or a fallback should say what it is
  protecting against, especially where the reason is an OS quirk.
- **TypeScript is strict.** `noUncheckedIndexedAccess` is on; use `!` only when
  you have just bounds-checked.
- **Swift:** prefer `guard` over nested `if`, and keep the extractors
  (`Activity`, `Context`, `Metrics`) free of UI concerns.

## Pull requests

Small and focused. A PR that fixes a bug and reorganizes a module is two PRs.

Include:

- What was broken, or what is now possible.
- How you verified it. "Ran the e2e suite" is enough if you did.
- If it changes the public payload or the schema, say so explicitly.

### Schema changes

`schema.sql` is the single source of truth. `src/schema-sql.ts` is generated from
it and applied by the object store on first use, so after editing the schema run:

```bash
cd server && node scripts/gen-schema-sql.mjs
```

The statement list uses `CREATE ... IF NOT EXISTS`, which only helps a fresh
install. SQLite has no `ADD COLUMN IF NOT EXISTS`, so adding a column needs:

1. The column in `schema.sql` and the regenerated `schema-sql.ts`.
2. A versioned `ALTER TABLE` under `server/migrations/` for existing objects.
3. A note in the PR that a deployed instance needs that ALTER applied.

## Reporting bugs

Include your macOS version. Several behaviours here are version-specific — the
MediaRemote restrictions in particular changed between 14 and 15, and will
change again.

For anything involving Now Playing, run this first and paste the result:

```bash
./client-mac/.build/debug/DeviceMonitor --extract com.apple.Music
```

It prints which source produced the track (`via=...`), which distinguishes "the
player isn't supported" from "the bridge is broken".

## License

By contributing you agree your work is licensed under the MIT license in
[LICENSE](LICENSE).
