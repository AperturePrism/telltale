#!/usr/bin/env bash
# One-shot deploy: create the D1 database if needed, apply the schema, deploy.
#
#   ./scripts/deploy.sh
#
# Requires Cloudflare auth. Either:
#   • `npx wrangler login` has been run, or
#   • CLOUDFLARE_API_TOKEN is exported (Workers Scripts:Edit + D1:Edit)
#
# Safe to re-run: it reuses an existing database and only applies
# `CREATE TABLE IF NOT EXISTS` statements.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SERVER="$ROOT/server"
cd "$SERVER"

# An OAuth login can see several accounts; wrangler defaults to the first one,
# which is often not the one you want. Pin it explicitly:
#   CLOUDFLARE_ACCOUNT_ID=... ./scripts/deploy.sh
# or put the id in ~/.devmon-cf-account.
if [[ -z "${CLOUDFLARE_ACCOUNT_ID:-}" && -f "$HOME/.devmon-cf-account" ]]; then
  CLOUDFLARE_ACCOUNT_ID="$(tr -d '[:space:]' < "$HOME/.devmon-cf-account")"
  export CLOUDFLARE_ACCOUNT_ID
fi
[[ -n "${CLOUDFLARE_ACCOUNT_ID:-}" ]] && echo "==> account $CLOUDFLARE_ACCOUNT_ID"

# Accept the token from the environment, or from a file so it never has to be
# pasted into an interactive session or committed.
TOKEN_FILE="${CLOUDFLARE_TOKEN_FILE:-$HOME/.devmon-cf-token}"
if [[ -z "${CLOUDFLARE_API_TOKEN:-}" && -f "$TOKEN_FILE" ]]; then
  CLOUDFLARE_API_TOKEN="$(tr -d '[:space:]' < "$TOKEN_FILE")"
  export CLOUDFLARE_API_TOKEN
  echo "==> using token from $TOKEN_FILE"
fi

# The real config is gitignored; start from the template on a fresh clone.
if [[ ! -f wrangler.jsonc ]]; then
  if [[ -f wrangler.example.jsonc ]]; then
    cp wrangler.example.jsonc wrangler.jsonc
    echo "==> created wrangler.jsonc from the example"
  else
    echo "wrangler.jsonc missing and no example to copy" >&2
    exit 1
  fi
fi

echo "==> checking auth"
AUTHED=0
if [[ -n "${CLOUDFLARE_API_TOKEN:-}" ]]; then
  AUTHED=1
else
  # Don't pipe: wrangler writes its verdict to stderr, and a pipeline would
  # let the grep's exit status mask it.
  WHOAMI="$(npx wrangler whoami 2>&1 || true)"
  if printf '%s' "$WHOAMI" | grep -qiE 'logged in|account id|Account Name'; then
    AUTHED=1
  fi
fi

if [[ "$AUTHED" == "0" ]]; then
  cat >&2 <<'MSG'
not authenticated. Pick one:

  1) API token (recommended, works non-interactively)
     - https://dash.cloudflare.com/profile/api-tokens
     - Create Token -> "Edit Cloudflare Workers" template
     - add permission: Account -> D1 -> Edit
     - save it, then:
         echo 'YOUR_TOKEN' > ~/.devmon-cf-token && chmod 600 ~/.devmon-cf-token
         ./scripts/deploy.sh

  2) Browser login (needs a normal terminal, not this agent session)
     npx wrangler login
MSG
  exit 1
fi

# ---------------------------------------------------------------- D1

DB_NAME="devmon"
EXISTING_ID="$(npx wrangler d1 list --json 2>/dev/null | node "$ROOT/scripts/d1-id.mjs" list)"

if [[ -n "$EXISTING_ID" ]]; then
  echo "==> reusing D1 database $DB_NAME ($EXISTING_ID)"
  DB_ID="$EXISTING_ID"
else
  echo "==> creating D1 database $DB_NAME"
  OUT="$(npx wrangler d1 create "$DB_NAME" 2>&1)"
  echo "$OUT" | sed 's/^/    /'
  # wrangler prints either 32 hex chars or a dashed UUID, depending on version.
  # The API wants the dashed form, so normalise to it.
  RAW="$(echo "$OUT" \
    | grep -oE '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{32}' \
    | head -1 || true)"
  if [[ -z "$RAW" ]]; then
    echo "could not parse database_id from output" >&2
    exit 1
  fi
  RAW="${RAW//-/}"
  DB_ID="${RAW:0:8}-${RAW:8:4}-${RAW:12:4}-${RAW:16:4}-${RAW:20:12}"
fi

# Keep wrangler.jsonc in sync with the real id.
node "$ROOT/scripts/d1-id.mjs" set "$DB_ID"

# ---------------------------------------------------------------- schema

echo "==> applying schema"
npx wrangler d1 execute "$DB_NAME" --remote --file=./schema.sql 2>&1 | tail -3

# ---------------------------------------------------------------- deploy

echo "==> deploying"
npx wrangler deploy 2>&1 | tee /tmp/devmon-deploy.log | tail -12

URL="$(grep -oE 'https://[a-zA-Z0-9.-]+\.workers\.dev' /tmp/devmon-deploy.log | head -1 || true)"

cat <<NOTE

────────────────────────────────────────────
部署完成

  状态页   ${URL:-（见上方输出）}
  后台     ${URL:+$URL/admin.html}

下一步：
  1. 打开后台，创建管理员账号
  2. 生成配对码
  3. 重新配对客户端：
       ./dist/DeviceMonitor.app/Contents/MacOS/DeviceMonitor \\
         --pair ${URL:-https://你的域名} <配对码> <设备名>
  4. open ~/Applications/DeviceMonitor.app
────────────────────────────────────────────
NOTE
