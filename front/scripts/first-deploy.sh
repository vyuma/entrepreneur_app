#!/usr/bin/env bash
# 画面 (entrepreneur-web) の初回デプロイ。シークレットの登録も同時に行う。
#   bash front/scripts/first-deploy.sh <旧バックエンドの .env>
# 2 回目以降は npm run deploy だけでよい（シークレットは残る）。
set -euo pipefail
ENV_FILE=$(realpath "${1:?旧バックエンドの .env のパスを指定してください}")
cd "$(dirname "$0")/.."

STATUS=$(npx wrangler whoami 2>&1 || true)
if grep -qi 'not authenticated' <<<"$STATUS"; then npx wrangler login; fi

read -rp  "AUTH_DISCORD_ID (Client ID): " AUTH_DISCORD_ID
read -rsp "AUTH_DISCORD_SECRET (入力は表示されません): " AUTH_DISCORD_SECRET; echo
[[ -n $AUTH_DISCORD_ID && -n $AUTH_DISCORD_SECRET ]] || { echo "未入力の項目があります" >&2; exit 1; }

umask 077
SECRETS=$(mktemp)
trap 'rm -f "$SECRETS"' EXIT
AUTH_DISCORD_ID=$AUTH_DISCORD_ID AUTH_DISCORD_SECRET=$AUTH_DISCORD_SECRET python3 - "$ENV_FILE" > "$SECRETS" <<'PY'
import json, os, secrets, sys

old = {}
for line in open(sys.argv[1]):
    if "=" in line and not line.lstrip().startswith("#"):
        k, v = line.strip().split("=", 1)
        old[k.strip()] = v.strip().strip("\"'")
print(json.dumps({
    "AUTH_SECRET": secrets.token_urlsafe(48),
    "AUTH_DISCORD_ID": os.environ["AUTH_DISCORD_ID"].strip(),
    "AUTH_DISCORD_SECRET": os.environ["AUTH_DISCORD_SECRET"].strip(),
    "DISCORD_GUILD_ID": old["DISCORD_GUILD_ID"],
    "INTERNAL_API_SECRET": old["INTERNAL_API_SECRET"],
}))
PY

npx opennextjs-cloudflare build
npx wrangler deploy --secrets-file "$SECRETS"
