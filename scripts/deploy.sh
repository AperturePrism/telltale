#!/usr/bin/env bash
# One-shot deploy: create the R2 archive bucket if needed, then deploy.
#
#   ./scripts/deploy.sh
#
# Requires Cloudflare auth. Either:
#   • `npx wrangler login` has been run, or
#   • CLOUDFLARE_API_TOKEN is exported (Workers Scripts:Edit + Workers R2:Edit)
#
# Safe to re-run: it reuses an existing bucket.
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
     - add permission: Account -> Workers R2 Storage -> Edit
     - save it, then:
         echo 'YOUR_TOKEN' > ~/.devmon-cf-token && chmod 600 ~/.devmon-cf-token
         ./scripts/deploy.sh

  2) Browser login (needs a normal terminal, not this agent session)
     npx wrangler login
MSG
  exit 1
fi

# ---------------------------------------------------------------- R2

# The object store (Durable Object SQLite) needs no provisioning: its schema is
# applied on first use. Only the archive bucket has to exist.
BUCKET="${ARCHIVE_BUCKET:-devmon-archive}"
if npx wrangler r2 bucket list 2>/dev/null | grep -qE "name:\s*$BUCKET\b"; then
  echo "==> reusing R2 bucket $BUCKET"
else
  echo "==> creating R2 bucket $BUCKET"
  npx wrangler r2 bucket create "$BUCKET" 2>&1 | sed 's/^/    /'
fi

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
