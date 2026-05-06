import { INTERVAL_MS } from "./types";

export function iso(ms: number): string {
  return new Date(ms).toISOString();
}

export function parseTimestamp(value: unknown, label: string): number {
  if (value === undefined || value === null || value === "") {
    throw new Error(`Missing ${label}. Provide an ISO timestamp, Unix seconds, or Unix milliseconds.`);
  }

  const raw = String(value).trim();
  if (/^\d+$/.test(raw)) {
    const numeric = Number(raw);
    if (!Number.isSafeInteger(numeric)) throw new Error(`${label} is outside the safe integer range.`);
    return raw.length >= 13 ? numeric : numeric * 1000;
  }

  const parsed = Date.parse(raw);
  if (!Number.isFinite(parsed)) throw new Error(`Invalid ${label}: ${raw}`);
  return parsed;
}

export function alignDownTo5m(ms: number): number {
  return Math.floor(ms / INTERVAL_MS) * INTERVAL_MS;
}

export function parseBoolean(value: unknown, defaultValue = false): boolean {
  if (value === undefined || value === null || value === "") return defaultValue;
  if (typeof value === "boolean") return value;
  const normalized = String(value).trim().toLowerCase();
  if (["1", "true", "yes", "y", "on"].includes(normalized)) return true;
  if (["0", "false", "no", "n", "off"].includes(normalized)) return false;
  throw new Error(`Expected a boolean value, received: ${value}`);
}

export function clampInteger(value: unknown, defaultValue: number, min: number, max: number, label: string): number {
  if (value === undefined || value === null || value === "") return defaultValue;
  const parsed = Number(value);
  if (!Number.isInteger(parsed)) throw new Error(`${label} must be an integer.`);
  if (parsed < min || parsed > max) throw new Error(`${label} must be between ${min} and ${max}.`);
  return parsed;
}
