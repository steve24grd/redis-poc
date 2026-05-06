import { Buffer } from "node:buffer";
import type { PersistedBarsPayload, RedisKeyValueView } from "./types";
import { RedisClient, asArray, asNumber, asString, arrayOfStrings, parseRedisInfo, type RedisValue } from "./redis-client";

export const BARS_INDEX_KEY = "bars:index";
export const BARS_LAST_KEY = "bars:last";
export const META_LAST_FETCH_KEY = "meta:last-fetch";

function safeJsonParse(value: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

function byteLength(value: string): number {
  return Buffer.byteLength(value, "utf8");
}

export async function scanKeys(redis: RedisClient, match = "*", count = 100): Promise<string[]> {
  let cursor = "0";
  const keys: string[] = [];

  do {
    const reply = asArray(await redis.command("SCAN", cursor, "MATCH", match, "COUNT", count), "SCAN");
    cursor = String(reply[0] ?? "0");
    const batch = asArray(reply[1] ?? [], "SCAN keys");
    for (const key of batch) {
      if (typeof key === "string") keys.push(key);
    }
  } while (cursor !== "0");

  return [...new Set(keys)].sort();
}

export async function readRedisKey(redis: RedisClient, key: string, maxValueBytes = 1_000_000): Promise<RedisKeyValueView> {
  const type = asString(await redis.command("TYPE", key), `TYPE ${key}`);
  const view: RedisKeyValueView = { key, type };

  if (type === "none") return view;

  if (type === "string") {
    const raw = await redis.command("GET", key);
    if (raw === null) return view;
    const value = asString(raw, `GET ${key}`);
    const bytes = byteLength(value);
    view.valueBytes = bytes;
    if (bytes > maxValueBytes) {
      view.truncated = true;
      view.valuePreview = value.slice(0, maxValueBytes);
    } else {
      view.value = safeJsonParse(value);
    }
    return view;
  }

  if (type === "set") {
    view.value = arrayOfStrings(await redis.command("SMEMBERS", key), `SMEMBERS ${key}`).sort();
    return view;
  }

  if (type === "list") {
    view.value = arrayOfStrings(await redis.command("LRANGE", key, 0, -1), `LRANGE ${key}`);
    return view;
  }

  if (type === "hash") {
    const flat = asArray(await redis.command("HGETALL", key), `HGETALL ${key}`);
    const object: Record<string, unknown> = {};
    for (let index = 0; index < flat.length; index += 2) {
      const field = String(flat[index]);
      const value = flat[index + 1];
      object[field] = typeof value === "string" ? safeJsonParse(value) : value;
    }
    view.value = object;
    return view;
  }

  if (type === "zset") {
    const flat = asArray(await redis.command("ZRANGE", key, 0, -1, "WITHSCORES"), `ZRANGE ${key}`);
    const members: Array<{ member: RedisValue; score: RedisValue }> = [];
    for (let index = 0; index < flat.length; index += 2) {
      members.push({ member: flat[index], score: flat[index + 1] });
    }
    view.value = members;
    return view;
  }

  view.value = "Unsupported type in demo reader. Use redis-cli for this key type.";
  return view;
}

export async function listRedisContents(redis: RedisClient, options?: {
  match?: string;
  keyLimit?: number;
  maxValueBytes?: number;
}): Promise<{ dbSize: number; keys: RedisKeyValueView[]; truncated: boolean }> {
  const dbSize = asNumber(await redis.command("DBSIZE"), "DBSIZE");
  const keyLimit = options?.keyLimit ?? 100;
  const maxValueBytes = options?.maxValueBytes ?? 1_000_000;
  const keys = await scanKeys(redis, options?.match ?? "*", Math.min(Math.max(keyLimit, 10), 1000));
  const selected = keys.slice(0, keyLimit);
  const values = await Promise.all(selected.map((key) => readRedisKey(redis, key, maxValueBytes)));

  return {
    dbSize,
    keys: values,
    truncated: keys.length > selected.length,
  };
}

export async function persistBarsPayload(redis: RedisClient, key: string, payload: PersistedBarsPayload): Promise<void> {
  const json = JSON.stringify(payload);
  const symbol = payload.exchanges.binance.symbol.toUpperCase();
  await redis.command("SET", key, json);
  await redis.command("SADD", BARS_INDEX_KEY, key);
  await redis.command("SET", BARS_LAST_KEY, key);
  await redis.command("SET", `bars:last:binance:${symbol}:5m`, key);
  await redis.command("SET", META_LAST_FETCH_KEY, JSON.stringify({
    key,
    symbol,
    interval: "5m",
    barCount: payload.exchanges.binance.barCount,
    range: payload.range,
    storedAt: payload.redis.storedAt,
  }));
}

export async function getBarsPayload(redis: RedisClient, key: string): Promise<PersistedBarsPayload | null> {
  const raw = await redis.command("GET", key);
  if (raw === null) return null;
  const parsed = safeJsonParse(asString(raw, `GET ${key}`));
  if (!parsed || typeof parsed !== "object") throw new Error(`Redis key ${key} does not contain a JSON object.`);
  return parsed as PersistedBarsPayload;
}

export async function listBars(redis: RedisClient): Promise<Array<{
  key: string;
  symbol: string;
  interval: string;
  barCount: number;
  range: PersistedBarsPayload["range"];
  storedAt: string;
}>> {
  const indexExists = await redis.command("TYPE", BARS_INDEX_KEY);
  if (indexExists !== "set") return [];

  const keys = arrayOfStrings(await redis.command("SMEMBERS", BARS_INDEX_KEY), `SMEMBERS ${BARS_INDEX_KEY}`).sort();
  const rows = [];

  for (const key of keys) {
    const payload = await getBarsPayload(redis, key);
    if (!payload) continue;
    rows.push({
      key,
      symbol: payload.exchanges.binance.symbol,
      interval: payload.interval,
      barCount: payload.exchanges.binance.barCount,
      range: payload.range,
      storedAt: payload.redis.storedAt,
    });
  }

  return rows.sort((a, b) => a.key.localeCompare(b.key));
}

export async function readPersistenceInfo(redis: RedisClient): Promise<Record<string, unknown>> {
  const infoText = asString(await redis.command("INFO", "persistence"), "INFO persistence");
  const info = parseRedisInfo(infoText);
  const configSave = asArray(await redis.command("CONFIG", "GET", "save"), "CONFIG GET save");
  const configDir = asArray(await redis.command("CONFIG", "GET", "dir"), "CONFIG GET dir");
  const configDbFile = asArray(await redis.command("CONFIG", "GET", "dbfilename"), "CONFIG GET dbfilename");
  const lastSaveUnix = asNumber(await redis.command("LASTSAVE"), "LASTSAVE");

  return {
    save: configSave[1] ?? "",
    dir: configDir[1] ?? "",
    dbfilename: configDbFile[1] ?? "",
    lastSaveUnix,
    lastSaveIso: new Date(lastSaveUnix * 1000).toISOString(),
    rdb: {
      loading: info.loading,
      asyncLoading: info.async_loading,
      rdbChangesSinceLastSave: info.rdb_changes_since_last_save,
      rdbBgsaveInProgress: info.rdb_bgsave_in_progress,
      rdbLastSaveTime: info.rdb_last_save_time,
      rdbLastBgsaveStatus: info.rdb_last_bgsave_status,
      rdbLastBgsaveTimeSec: info.rdb_last_bgsave_time_sec,
    },
  };
}

export async function triggerBackgroundSave(redis: RedisClient): Promise<Record<string, unknown>> {
  let reply: RedisValue;
  try {
    reply = await redis.command("BGSAVE");
  } catch (error) {
    const message = (error as Error).message;
    if (!message.toLowerCase().includes("background save already in progress")) throw error;
    reply = message;
  }

  return {
    reply,
    persistence: await readPersistenceInfo(redis),
  };
}

export async function flushDbForDemo(redis: RedisClient): Promise<string> {
  return asString(await redis.command("FLUSHDB"), "FLUSHDB");
}
