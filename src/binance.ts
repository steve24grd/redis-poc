import { INTERVAL, INTERVAL_MS, type BinanceExchangePayload, type BinanceKlineRow, type FetchBarsInput, type NormalizedBar, type PersistedBarsPayload } from "./types";
import { iso } from "./time";

const DEFAULT_BINANCE_BASE_URLS = [
  "https://data-api.binance.vision",
  "https://api.binance.com",
];

const DEFAULT_TIMEOUT_MS = Number(process.env.BINANCE_TIMEOUT_MS ?? 30_000);
const DEFAULT_MAX_REQUESTS = Number(process.env.BINANCE_MAX_REQUESTS ?? 10_000);

function decimalString(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : "";
  return String(value);
}

function buildUrl(baseUrl: string, path: string, params: Record<string, string | number | boolean | undefined>): string {
  const normalizedBase = baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`;
  const normalizedPath = path.startsWith("/") ? path.slice(1) : path;
  const url = new URL(normalizedPath, normalizedBase);
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null && value !== "") url.searchParams.set(key, String(value));
  }
  return url.toString();
}

async function fetchJson(url: string, timeoutMs = DEFAULT_TIMEOUT_MS): Promise<unknown> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetch(url, {
      method: "GET",
      headers: {
        accept: "application/json",
        "user-agent": "redis-binance-bars-demo/1.0",
      },
      signal: controller.signal,
    });

    const body = await response.text();
    if (!response.ok) {
      const compactBody = body.replace(/\s+/g, " ").slice(0, 500);
      throw new Error(`HTTP ${response.status} from ${url}${compactBody ? `: ${compactBody}` : ""}`);
    }

    try {
      return JSON.parse(body);
    } catch (error) {
      throw new Error(`Invalid JSON from ${url}: ${(error as Error).message}`);
    }
  } finally {
    clearTimeout(timeout);
  }
}

async function fetchFromFirstWorkingBase(
  baseUrls: string[],
  path: string,
  params: Record<string, string | number | boolean | undefined>,
): Promise<{ json: unknown; baseUrl: string }> {
  const errors: string[] = [];

  for (const baseUrl of baseUrls) {
    const url = buildUrl(baseUrl, path, params);
    try {
      return { json: await fetchJson(url), baseUrl };
    } catch (error) {
      errors.push(`${baseUrl}: ${(error as Error).message}`);
    }
  }

  throw new Error(errors.join(" | "));
}

function getBinanceBaseUrls(): string[] {
  const configured = process.env.BINANCE_BASE_URL;
  return [...new Set([configured, ...DEFAULT_BINANCE_BASE_URLS].filter(Boolean) as string[])];
}

function mapBinanceKline(row: BinanceKlineRow, symbol: string, includeRaw: boolean): NormalizedBar {
  const openTime = Number(row[0]);
  const closeTime = Number(row[6]);
  const bar: NormalizedBar = {
    exchange: "binance",
    symbol,
    interval: INTERVAL,
    openTime,
    openTimeIso: iso(openTime),
    closeTime,
    closeTimeIso: iso(closeTime),
    open: decimalString(row[1]),
    high: decimalString(row[2]),
    low: decimalString(row[3]),
    close: decimalString(row[4]),
    volume: decimalString(row[5]),
    quoteVolume: decimalString(row[7]),
    tradeCount: Number(row[8]),
    source: "/api/v3/klines",
  };
  if (includeRaw) bar.raw = row;
  return bar;
}

function isKlineArray(value: unknown): value is BinanceKlineRow[] {
  return Array.isArray(value) && value.every((row) => Array.isArray(row) && row.length >= 9);
}

function dedupeBars(bars: NormalizedBar[]): NormalizedBar[] {
  const byOpenTime = new Map<number, NormalizedBar>();
  for (const bar of bars) byOpenTime.set(bar.openTime, bar);
  return [...byOpenTime.values()].sort((a, b) => a.openTime - b.openTime);
}

export async function fetchBinanceBars(input: FetchBarsInput): Promise<BinanceExchangePayload> {
  const symbol = input.symbol.toUpperCase();
  const includeRaw = input.includeRaw;
  const baseUrls = getBinanceBaseUrls();
  let activeBaseUrls = baseUrls;
  let requestCount = 0;
  let lastBaseUrl = baseUrls[0];
  const bars: NormalizedBar[] = [];

  if (input.startMs === undefined || input.endMs === undefined) {
    const limit = input.limit ?? 12;
    requestCount += 1;
    const { json, baseUrl } = await fetchFromFirstWorkingBase(activeBaseUrls, "/api/v3/klines", {
      symbol,
      interval: INTERVAL,
      limit,
    });
    lastBaseUrl = baseUrl;
    if (!isKlineArray(json)) throw new Error(`Unexpected Binance response shape: expected kline array.`);
    for (const row of json) bars.push(mapBinanceKline(row, symbol, includeRaw));
  } else {
    let cursor = input.startMs;
    const endMs = input.endMs;

    while (cursor < endMs) {
      requestCount += 1;
      if (requestCount > DEFAULT_MAX_REQUESTS) {
        throw new Error(`Binance max request cap reached (${DEFAULT_MAX_REQUESTS}). Narrow the range or set BINANCE_MAX_REQUESTS.`);
      }

      const { json, baseUrl } = await fetchFromFirstWorkingBase(activeBaseUrls, "/api/v3/klines", {
        symbol,
        interval: INTERVAL,
        startTime: cursor,
        endTime: endMs - 1,
        limit: 1000,
      });
      lastBaseUrl = baseUrl;
      activeBaseUrls = [...new Set([baseUrl, ...baseUrls])];

      if (!isKlineArray(json)) throw new Error(`Unexpected Binance response shape: expected kline array.`);
      if (json.length === 0) break;

      for (const row of json) {
        const openTime = Number(row[0]);
        if (openTime >= input.startMs && openTime < endMs) bars.push(mapBinanceKline(row, symbol, includeRaw));
      }

      const lastOpenTime = Number(json[json.length - 1]?.[0]);
      const nextCursor = lastOpenTime + INTERVAL_MS;
      cursor = Number.isFinite(nextCursor) && nextCursor > cursor ? nextCursor : cursor + 1000 * INTERVAL_MS;
    }
  }

  const deduped = dedupeBars(bars);
  return {
    status: "ok",
    exchange: "binance",
    symbol,
    interval: INTERVAL,
    nativeInterval: true,
    baseUrl: lastBaseUrl,
    requestCount,
    barCount: deduped.length,
    bars: deduped,
  };
}

export function buildPersistedPayload(exchangePayload: BinanceExchangePayload, redisKey: string): PersistedBarsPayload {
  const first = exchangePayload.bars[0];
  const last = exchangePayload.bars[exchangePayload.bars.length - 1];
  const startMs = first?.openTime ?? Date.now();
  const endMs = last ? last.openTime + INTERVAL_MS : startMs;
  const storedAt = iso(Date.now());

  return {
    generatedAt: storedAt,
    interval: INTERVAL,
    range: {
      startMs,
      startIso: iso(startMs),
      endMs,
      endIso: iso(endMs),
      semantics: "start inclusive, end exclusive, filtered by bar openTime",
    },
    warnings: [],
    requestedExchanges: ["binance"],
    exchanges: {
      binance: exchangePayload,
    },
    redis: {
      key: redisKey,
      storedAt,
      indexKey: "bars:index",
    },
  };
}

export function buildBarsKey(symbol: string, payload: BinanceExchangePayload): string {
  const first = payload.bars[0];
  const last = payload.bars[payload.bars.length - 1];
  const start = first?.openTime ?? Date.now();
  const end = last ? last.openTime + INTERVAL_MS : start;
  return `bars:binance:${symbol.toUpperCase()}:5m:${start}:${end}`;
}
