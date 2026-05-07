import { buildBarsKey, buildPersistedPayload, fetchBinanceBars } from "./binance";
import { RedisClient } from "./redis-client";
import {
  flushDbForDemo,
  getBarsPayload,
  listBars,
  listRedisContents,
  persistBarsPayload,
  readPersistenceInfo,
  readRedisKey,
  triggerBackgroundSave,
} from "./storage";
import { clampInteger, parseBoolean, parseTimestamp } from "./time";
import type { FetchBarsInput } from "./types";

const redis = new RedisClient({
  host: process.env.REDIS_HOST ?? "127.0.0.1",
  port: Number(process.env.REDIS_PORT ?? 6379),
  username: process.env.REDIS_USERNAME || undefined,
  password: process.env.REDIS_PASSWORD || undefined,
  db: process.env.REDIS_DB ? Number(process.env.REDIS_DB) : undefined,
});

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function connectRedisWithRetry(): Promise<void> {
  const attempts = Number(process.env.REDIS_CONNECT_ATTEMPTS ?? 30);
  const delayMs = Number(process.env.REDIS_CONNECT_DELAY_MS ?? 1_000);
  let lastError: Error | undefined;

  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      await redis.connect();
      return;
    } catch (error) {
      lastError = error as Error;
      if (attempt < attempts) await sleep(delayMs);
    }
  }

  throw lastError ?? new Error("Could not connect to Redis.");
}

function corsHeaders(extra?: HeadersInit): HeadersInit {
  return {
    "access-control-allow-origin": "*",
    "access-control-allow-methods": "GET,POST,OPTIONS",
    "access-control-allow-headers": "content-type",
    ...extra,
  };
}

function jsonResponse(body: unknown, status = 200, extraHeaders?: HeadersInit): Response {
  return new Response(JSON.stringify(body, null, 2), {
    status,
    headers: corsHeaders({ "content-type": "application/json; charset=utf-8", ...extraHeaders }),
  });
}

function textResponse(body: string, status = 200): Response {
  return new Response(body, {
    status,
    headers: corsHeaders({ "content-type": "text/plain; charset=utf-8" }),
  });
}

async function readBodyObject(request: Request): Promise<Record<string, unknown>> {
  if (!["POST", "PUT", "PATCH"].includes(request.method)) return {};

  const text = await request.text();
  if (!text.trim()) return {};

  const contentType = request.headers.get("content-type") ?? "";
  if (contentType.includes("application/json")) {
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("JSON body must be an object.");
    return parsed as Record<string, unknown>;
  }

  if (contentType.includes("application/x-www-form-urlencoded")) {
    return Object.fromEntries(new URLSearchParams(text).entries());
  }

  try {
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("JSON body must be an object.");
    return parsed as Record<string, unknown>;
  } catch {
    throw new Error("Unsupported request body. Use application/json or application/x-www-form-urlencoded.");
  }
}

function queryObject(url: URL): Record<string, string> {
  return Object.fromEntries(url.searchParams.entries());
}

function pickValue(body: Record<string, unknown>, query: Record<string, unknown>, names: string[]): unknown {
  for (const name of names) {
    if (body[name] !== undefined) return body[name];
    if (query[name] !== undefined) return query[name];
  }
  return undefined;
}

async function parseUpsertInput(request: Request, url: URL): Promise<{ input: FetchBarsInput; saveNow: boolean }> {
  const body = await readBodyObject(request);
  const query = queryObject(url);

  const symbol = String(pickValue(body, query, ["symbol", "binanceSymbol"]) ?? "BTCUSDT").trim().toUpperCase();
  if (!/^[A-Z0-9]{3,30}$/.test(symbol)) throw new Error("symbol must look like a Binance spot symbol, for example BTCUSDT.");

  const startValue = pickValue(body, query, ["start", "from", "startMs"]);
  const endValue = pickValue(body, query, ["end", "to", "endMs"]);
  const includeRaw = parseBoolean(pickValue(body, query, ["includeRaw", "raw"]), false);
  const saveNow = parseBoolean(pickValue(body, query, ["saveNow", "bgsave"]), false);
  const persistKeyValue = pickValue(body, query, ["persistKey", "key"]);

  const input: FetchBarsInput = {
    symbol,
    includeRaw,
    persistKey: persistKeyValue ? String(persistKeyValue) : undefined,
  };

  if (startValue !== undefined || endValue !== undefined) {
    if (startValue === undefined || endValue === undefined) throw new Error("Provide both start and end, or omit both and use limit for latest bars.");
    const startMs = parseTimestamp(startValue, "start");
    const endMs = parseTimestamp(endValue, "end");
    if (endMs <= startMs) throw new Error("end must be after start.");
    input.startMs = startMs;
    input.endMs = endMs;
  } else {
    input.limit = clampInteger(pickValue(body, query, ["limit"]), 12, 1, 1000, "limit");
  }

  return { input, saveNow };
}

async function upsertBars(request: Request, url: URL): Promise<Response> {
  const { input, saveNow } = await parseUpsertInput(request, url);
  const exchangePayload = await fetchBinanceBars(input);
  const key = input.persistKey ?? buildBarsKey(input.symbol, exchangePayload);
  const payload = buildPersistedPayload(exchangePayload, key);
  await persistBarsPayload(redis, key, payload);

  return jsonResponse({
    ok: true,
    persisted: true,
    key,
    barCount: payload.exchanges.binance.barCount,
    rdb: {
      autoBackup: "enabled by Redis save rules in redis/redis.conf",
      manualBgsave: saveNow ? await triggerBackgroundSave(redis) : undefined,
    },
    payload,
  });
}

function useUpsertEndpointResponse(): Response {
  return jsonResponse({
    ok: false,
    error: "Binance bars are only upserted manually with POST /bars/upsert.",
  }, 405, { allow: "POST" });
}

function helpText(): string {
  return `Redis Binance 5m bars demo

Endpoints:
  GET  /health
  GET  /redis
  GET  /redis?match=bars:*&limit=20
  GET  /redis/key?key=<redis-key>
  GET  /redis/persistence
  POST /redis/bgsave
  GET  /bars
  GET  /bars/latest
  POST /bars/upsert

POST /bars/upsert JSON example:
{
  "symbol": "BTCUSDT",
  "start": "2026-01-01T00:00:00Z",
  "end": "2026-01-01T01:00:00Z",
  "saveNow": true
}

Redis RDB backup is configured by redis/redis.conf in Docker Compose.
The aggressive demo rule is: save 5 1, meaning Redis snapshots after at least 1 change within 5 seconds.
`;
}

async function route(request: Request): Promise<Response> {
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/$/, "") || "/";

  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders() });

  if (request.method === "GET" && path === "/") {
    return textResponse(helpText());
  }

  if (request.method === "GET" && path === "/health") {
    const ping = await redis.command("PING");
    return jsonResponse({
      ok: true,
      redis: {
        ping,
        dbSize: await redis.command("DBSIZE"),
        persistence: await readPersistenceInfo(redis),
      },
    });
  }

  if (request.method === "GET" && path === "/redis") {
    const limit = clampInteger(url.searchParams.get("limit"), 100, 1, 1000, "limit");
    const maxValueBytes = clampInteger(url.searchParams.get("maxValueBytes"), 1_000_000, 100, 10_000_000, "maxValueBytes");
    const match = url.searchParams.get("match") ?? "*";
    return jsonResponse({
      ok: true,
      ...(await listRedisContents(redis, { match, keyLimit: limit, maxValueBytes })),
    });
  }

  if (request.method === "GET" && path === "/redis/key") {
    const key = url.searchParams.get("key");
    if (!key) return jsonResponse({ ok: false, error: "Missing ?key=<redis-key>." }, 400);
    const maxValueBytes = clampInteger(url.searchParams.get("maxValueBytes"), 1_000_000, 100, 10_000_000, "maxValueBytes");
    const value = await readRedisKey(redis, key, maxValueBytes);
    if (value.type === "none") return jsonResponse({ ok: false, error: `Key not found: ${key}` }, 404);
    return jsonResponse({ ok: true, ...value });
  }

  if (request.method === "GET" && path === "/redis/persistence") {
    return jsonResponse({ ok: true, persistence: await readPersistenceInfo(redis) });
  }

  if (request.method === "POST" && path === "/redis/bgsave") {
    return jsonResponse({ ok: true, ...(await triggerBackgroundSave(redis)) });
  }

  if (request.method === "POST" && path === "/redis/flushdb") {
    const body = await readBodyObject(request);
    const query = queryObject(url);
    const confirm = pickValue(body, query, ["confirm"]);
    if (process.env.ALLOW_FLUSHDB !== "true" || confirm !== "YES") {
      return jsonResponse({
        ok: false,
        error: "FLUSHDB is disabled. Set ALLOW_FLUSHDB=true and send confirm=YES to use this demo endpoint.",
      }, 403);
    }
    return jsonResponse({ ok: true, reply: await flushDbForDemo(redis) });
  }

  if (request.method === "GET" && path === "/bars") {
    return jsonResponse({ ok: true, bars: await listBars(redis) });
  }

  if (request.method === "GET" && path === "/bars/latest") {
    const key = await redis.command("GET", "bars:last");
    if (typeof key !== "string") return jsonResponse({ ok: false, error: "No bars have been fetched yet." }, 404);
    const payload = await getBarsPayload(redis, key);
    return jsonResponse({ ok: true, key, payload });
  }

  if (request.method === "POST" && path === "/bars/upsert") {
    return upsertBars(request, url);
  }

  if (request.method === "GET" && ["/bars/upsert", "/bars/fetch", "/fetch"].includes(path)) {
    return useUpsertEndpointResponse();
  }

  return jsonResponse({ ok: false, error: `Route not found: ${request.method} ${path}` }, 404);
}

async function handleRequest(request: Request): Promise<Response> {
  try {
    await redis.connect();
    return await route(request);
  } catch (error) {
    const status = error instanceof SyntaxError ? 400 : 500;
    return jsonResponse({ ok: false, error: (error as Error).message }, status);
  }
}

await connectRedisWithRetry();

const server = Bun.serve({
  hostname: process.env.HTTP_HOST ?? "0.0.0.0",
  port: Number(process.env.HTTP_PORT ?? 3000),
  fetch: handleRequest,
});

console.log(`HTTP server listening on http://${server.hostname}:${server.port}`);
console.log(`Redis target ${process.env.REDIS_HOST ?? "127.0.0.1"}:${process.env.REDIS_PORT ?? 6379}`);

process.on("SIGINT", async () => {
  await redis.quit();
  process.exit(0);
});

process.on("SIGTERM", async () => {
  await redis.quit();
  process.exit(0);
});
