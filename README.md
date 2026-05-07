# Redis Binance 5m Bars Demo

A small **Bun + TypeScript** HTTP server that demonstrates Redis RDB backup and reload behavior.

It does four things:

1. Fetches Binance Spot `5m` klines.
2. Normalizes them into the same style of JSON payload as the attached `getbars-v2` example.
3. Stores the payload in Redis as a JSON string.
4. Lets you inspect Redis over HTTP and with `redis-cli`, then restart Redis to prove the data reloads from `dump.rdb`.

> This demo intentionally uses plain Redis Open Source string keys containing JSON. It does not require Redis Stack or the RedisJSON module, because the goal is to show RDB snapshot backup/reload behavior.

## Project layout

```text
.
├── docker-compose.yml        # Redis + Bun API demo stack
├── redis/redis.conf          # RDB persistence settings
├── src/
│   ├── server.ts             # Bun HTTP server and routes
│   ├── binance.ts            # Binance 5m kline fetcher + normalizer
│   ├── redis-client.ts       # Tiny RESP Redis client over TCP, no runtime deps
│   ├── storage.ts            # Redis key/index/persistence helpers
│   ├── time.ts               # parsing helpers
│   └── types.ts              # TypeScript payload types
└── scripts/demo.sh           # One-command HTTP + Redis CLI demo flow
```

## Start everything with Docker Compose

```bash
docker compose up --build
```

The API listens on `http://localhost:3000` and Redis listens on `localhost:6379`.

The Redis config is mounted from `redis/redis.conf` and stores RDB snapshots in Docker volume `redis-rdb-data` at `/data/dump.rdb`.

## RDB settings used for the demo

`redis/redis.conf` contains:

```conf
dir /data
dbfilename dump.rdb
save 5 1
save 60 100
save 300 1000
appendonly no
```

The important demo rule is `save 5 1`: after at least one write in five seconds, Redis creates a background RDB snapshot. That is intentionally aggressive so you do not need to wait long to observe `dump.rdb` being created.

## HTTP endpoints

### Health and persistence

```bash
curl http://localhost:3000/health
curl http://localhost:3000/redis/persistence
```

`/redis/persistence` shows the active Redis `save` rules, `dir`, `dbfilename`, `LASTSAVE`, and selected `INFO persistence` fields.

### Manually upsert latest Binance 5m bars into Redis

```bash
curl -X POST http://localhost:3000/bars/upsert \
  -H "content-type: application/json" \
  -d '{"symbol":"BTCUSDT","limit":12}'
```

This stores a key like:

```text
bars:binance:BTCUSDT:5m:<startMs>:<endMs>
```

It also maintains these helper keys:

```text
bars:index
bars:last
bars:last:binance:BTCUSDT:5m
meta:last-fetch
```

### Manually upsert a specific UTC range

```bash
curl -X POST http://localhost:3000/bars/upsert \
  -H "content-type: application/json" \
  -d '{
    "symbol": "BTCUSDT",
    "start": "2026-01-01T00:00:00Z",
    "end": "2026-01-01T01:00:00Z",
    "saveNow": true
  }'
```

`saveNow: true` additionally calls `BGSAVE`, which is useful for a manual proof. Auto backup is already enabled by `redis.conf`.

Binance bars are only written to Redis by `POST /bars/upsert`. `GET /bars/fetch` and `GET /fetch` return `405 Method Not Allowed` and do not write data.

### Read what is currently inside Redis via HTTP

```bash
curl http://localhost:3000/redis
curl "http://localhost:3000/redis?match=bars:*&limit=20"
```

For a single key:

```bash
curl "http://localhost:3000/redis/key?key=bars:last"
```

For the last persisted bars payload:

```bash
curl http://localhost:3000/bars/latest
```

For a compact list of persisted bars datasets:

```bash
curl http://localhost:3000/bars
```

## Redis CLI verification

Show the RDB save rules:

```bash
docker compose exec redis redis-cli CONFIG GET save
```

Show Redis key count and keys:

```bash
docker compose exec redis redis-cli DBSIZE
docker compose exec redis redis-cli KEYS '*'
```

Show the latest snapshot timestamp:

```bash
docker compose exec redis redis-cli LASTSAVE
```

Inspect the RDB file in the Redis data directory:

```bash
docker compose exec redis sh -lc 'ls -lh /data/dump.rdb'
```

Trigger a manual background save:

```bash
docker compose exec redis redis-cli BGSAVE
```

## Demonstrate RDB backup and auto-load

1. Start the stack:

   ```bash
   docker compose up --build
   ```

2. In another terminal, manually upsert bars:

   ```bash
   curl -X POST http://localhost:3000/bars/upsert \
     -H "content-type: application/json" \
     -d '{"symbol":"BTCUSDT","limit":12,"saveNow":true}'
   ```

3. Confirm Redis has keys:

   ```bash
   curl http://localhost:3000/redis
   docker compose exec redis redis-cli DBSIZE
   docker compose exec redis sh -lc 'ls -lh /data/dump.rdb'
   ```

4. Restart Redis:

   ```bash
   docker compose restart redis
   ```

5. Read the same data after restart:

   ```bash
   curl http://localhost:3000/redis
   curl http://localhost:3000/bars/latest
   ```

If the keys are still present after `docker compose restart redis`, Redis loaded them from `/data/dump.rdb` on startup.

## Run without Docker for the Bun app

Start Redis yourself using the included config:

```bash
redis-server redis/redis.conf
```

Then run the Bun server:

```bash
cp .env.example .env
bun install
bun run start
```

## Optional destructive demo endpoint

`POST /redis/flushdb` is disabled unless `ALLOW_FLUSHDB=true` and the request includes `confirm=YES`.

```bash
ALLOW_FLUSHDB=true bun run start
curl -X POST "http://localhost:3000/redis/flushdb?confirm=YES"
```

This is only for local demonstrations.
