export const INTERVAL_MS = 5 * 60 * 1000;
export const INTERVAL = "5m" as const;

export type BinanceKlineRow = [
  number,
  string,
  string,
  string,
  string,
  string,
  number,
  string,
  number,
  string,
  string,
  string,
];

export interface NormalizedBar {
  exchange: "binance";
  symbol: string;
  interval: "5m";
  openTime: number;
  openTimeIso: string;
  closeTime: number;
  closeTimeIso: string;
  open: string;
  high: string;
  low: string;
  close: string;
  volume: string;
  quoteVolume: string;
  tradeCount: number;
  source: string;
  raw?: unknown;
}

export interface BinanceExchangePayload {
  status: "ok";
  exchange: "binance";
  symbol: string;
  interval: "5m";
  nativeInterval: true;
  baseUrl: string;
  requestCount: number;
  barCount: number;
  bars: NormalizedBar[];
}

export interface PersistedBarsPayload {
  generatedAt: string;
  interval: "5m";
  range: {
    startMs: number;
    startIso: string;
    endMs: number;
    endIso: string;
    semantics: string;
  };
  warnings: string[];
  requestedExchanges: ["binance"];
  exchanges: {
    binance: BinanceExchangePayload;
  };
  redis: {
    key: string;
    storedAt: string;
    indexKey: string;
  };
}

export interface FetchBarsInput {
  symbol: string;
  startMs?: number;
  endMs?: number;
  limit?: number;
  includeRaw: boolean;
  persistKey?: string;
}

export interface RedisKeyValueView {
  key: string;
  type: string;
  value?: unknown;
  valuePreview?: string;
  valueBytes?: number;
  truncated?: boolean;
}
