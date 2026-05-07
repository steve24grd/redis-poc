#!/usr/bin/env bash
set -euo pipefail

BASE_URL="${BASE_URL:-http://localhost:3000}"
SYMBOL="${SYMBOL:-BTCUSDT}"
LIMIT="${LIMIT:-12}"

printf '%s\n' '--- health ---'
curl -sS "$BASE_URL/health"
printf '\n%s\n' '--- manually upsert bars and force BGSAVE ---'
curl -sS -X POST "$BASE_URL/bars/upsert" \
  -H "content-type: application/json" \
  -d "{\"symbol\":\"$SYMBOL\",\"limit\":$LIMIT,\"saveNow\":true}"
printf '\n%s\n' '--- redis contents over HTTP ---'
curl -sS "$BASE_URL/redis?match=*&limit=20"
printf '\n%s\n' '--- redis-cli DBSIZE and LASTSAVE ---'
docker compose exec redis redis-cli DBSIZE
docker compose exec redis redis-cli LASTSAVE
docker compose exec redis sh -lc 'ls -lh /data/dump.rdb'
printf '%s\n' '--- restart redis, then read data again ---'
docker compose restart redis
sleep 2
curl -sS "$BASE_URL/bars/latest"
printf '\n'
