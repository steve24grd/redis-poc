import net, { type Socket } from "node:net";
import { Buffer } from "node:buffer";

export type RedisCommandArg = string | number | Buffer;
export type RedisValue = string | number | null | RedisValue[];

type PendingCommand = {
  resolve: (value: RedisValue) => void;
  reject: (error: Error) => void;
};

export interface RedisClientOptions {
  host: string;
  port: number;
  username?: string;
  password?: string;
  db?: number;
  connectTimeoutMs?: number;
}

class RedisReplyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RedisReplyError";
  }
}

function encodeCommand(args: RedisCommandArg[]): Buffer {
  const chunks: Buffer[] = [Buffer.from(`*${args.length}\r\n`)];

  for (const arg of args) {
    const value = Buffer.isBuffer(arg) ? arg : Buffer.from(String(arg));
    chunks.push(Buffer.from(`$${value.length}\r\n`));
    chunks.push(value);
    chunks.push(Buffer.from("\r\n"));
  }

  return Buffer.concat(chunks);
}

function parseResp(buffer: Buffer, offset = 0): { value: RedisValue | RedisReplyError; offset: number } | null {
  if (offset >= buffer.length) return null;

  const prefix = buffer[offset];
  const crlf = buffer.indexOf("\r\n", offset + 1, "utf8");
  if (crlf === -1) return null;

  const line = buffer.toString("utf8", offset + 1, crlf);
  const next = crlf + 2;

  switch (prefix) {
    case 43: // + simple string
      return { value: line, offset: next };

    case 45: // - error
      return { value: new RedisReplyError(line), offset: next };

    case 58: { // : integer
      const value = Number(line);
      if (!Number.isSafeInteger(value)) return { value: line, offset: next };
      return { value, offset: next };
    }

    case 36: { // $ bulk string
      const length = Number(line);
      if (length === -1) return { value: null, offset: next };
      if (!Number.isInteger(length) || length < 0) throw new Error(`Invalid Redis bulk string length: ${line}`);
      const start = next;
      const end = start + length;
      if (buffer.length < end + 2) return null;
      return { value: buffer.toString("utf8", start, end), offset: end + 2 };
    }

    case 42: { // * array
      const count = Number(line);
      if (count === -1) return { value: null, offset: next };
      if (!Number.isInteger(count) || count < 0) throw new Error(`Invalid Redis array length: ${line}`);

      const items: RedisValue[] = [];
      let cursor = next;
      for (let index = 0; index < count; index += 1) {
        const parsed = parseResp(buffer, cursor);
        if (parsed === null) return null;
        if (parsed.value instanceof RedisReplyError) throw parsed.value;
        items.push(parsed.value);
        cursor = parsed.offset;
      }
      return { value: items, offset: cursor };
    }

    default:
      throw new Error(`Unsupported Redis RESP prefix byte: ${prefix}`);
  }
}

export class RedisClient {
  private readonly options: RedisClientOptions;
  private socket: Socket | null = null;
  private buffer = Buffer.alloc(0);
  private pending: PendingCommand[] = [];
  private connectPromise: Promise<void> | null = null;
  private authenticated = false;
  private selectedDb: number | undefined;

  constructor(options: RedisClientOptions) {
    this.options = options;
  }

  async connect(): Promise<void> {
    if (this.socket && !this.socket.destroyed && this.authenticated && this.selectedDb === this.options.db) return;
    if (this.connectPromise) return this.connectPromise;

    this.connectPromise = this.openSocket()
      .then(async () => {
        if (this.options.password) {
          if (this.options.username) {
            await this.commandWithoutConnect("AUTH", this.options.username, this.options.password);
          } else {
            await this.commandWithoutConnect("AUTH", this.options.password);
          }
        }
        this.authenticated = true;

        if (this.options.db !== undefined) {
          await this.commandWithoutConnect("SELECT", this.options.db);
          this.selectedDb = this.options.db;
        }
      })
      .finally(() => {
        this.connectPromise = null;
      });

    return this.connectPromise;
  }

  async command(...args: RedisCommandArg[]): Promise<RedisValue> {
    await this.connect();
    return this.commandWithoutConnect(...args);
  }

  async quit(): Promise<void> {
    try {
      if (this.socket && !this.socket.destroyed) await this.commandWithoutConnect("QUIT");
    } finally {
      this.socket?.destroy();
      this.socket = null;
    }
  }

  private async openSocket(): Promise<void> {
    this.socket?.destroy();
    this.socket = null;
    this.buffer = Buffer.alloc(0);
    this.pending = [];
    this.authenticated = !this.options.password;
    this.selectedDb = undefined;

    const { host, port, connectTimeoutMs = 10_000 } = this.options;

    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const socket = net.createConnection({ host, port });
      this.socket = socket;

      const timeout = setTimeout(() => {
        socket.destroy(new Error(`Timed out connecting to Redis at ${host}:${port}`));
      }, connectTimeoutMs);

      const settleResolve = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        socket.setNoDelay(true);
        resolve();
      };

      const settleReject = (error: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        reject(error);
      };

      socket.once("connect", settleResolve);
      socket.once("error", settleReject);
      socket.on("data", (chunk) => this.handleData(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
      socket.on("close", () => {
        this.socket = null;
        this.authenticated = !this.options.password;
        this.selectedDb = undefined;
        this.rejectPending(new Error("Redis connection closed."));
      });
    });
  }

  private commandWithoutConnect(...args: RedisCommandArg[]): Promise<RedisValue> {
    const socket = this.socket;
    if (!socket || socket.destroyed) throw new Error("Redis socket is not connected.");

    return new Promise<RedisValue>((resolve, reject) => {
      this.pending.push({ resolve, reject });
      socket.write(encodeCommand(args), (error?: Error | null) => {
        if (error) reject(error);
      });
    });
  }

  private handleData(chunk: Buffer): void {
    this.buffer = Buffer.concat([this.buffer, chunk]);

    while (this.pending.length > 0) {
      let parsed: { value: RedisValue | RedisReplyError; offset: number } | null;
      try {
        parsed = parseResp(this.buffer, 0);
      } catch (error) {
        const command = this.pending.shift();
        command?.reject(error as Error);
        this.socket?.destroy();
        return;
      }

      if (parsed === null) return;

      this.buffer = this.buffer.subarray(parsed.offset);
      const command = this.pending.shift();
      if (!command) continue;

      if (parsed.value instanceof RedisReplyError) {
        command.reject(parsed.value);
      } else {
        command.resolve(parsed.value);
      }
    }
  }

  private rejectPending(error: Error): void {
    const pending = this.pending.splice(0);
    for (const command of pending) command.reject(error);
  }
}

export function asString(value: RedisValue, label: string): string {
  if (typeof value !== "string") throw new Error(`${label} expected Redis string reply.`);
  return value;
}

export function asNumber(value: RedisValue, label: string): number {
  if (typeof value !== "number") throw new Error(`${label} expected Redis integer reply.`);
  return value;
}

export function asArray(value: RedisValue, label: string): RedisValue[] {
  if (!Array.isArray(value)) throw new Error(`${label} expected Redis array reply.`);
  return value;
}

export function arrayOfStrings(value: RedisValue, label: string): string[] {
  return asArray(value, label).map((item) => {
    if (typeof item !== "string") throw new Error(`${label} expected an array of strings.`);
    return item;
  });
}

export function parseRedisInfo(info: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const line of info.split("\r\n")) {
    if (!line || line.startsWith("#")) continue;
    const index = line.indexOf(":");
    if (index === -1) continue;
    result[line.slice(0, index)] = line.slice(index + 1);
  }
  return result;
}
