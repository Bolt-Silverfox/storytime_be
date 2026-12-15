import type { Redis, RedisOptions } from 'ioredis';
import {
  HealthCheckTimeoutError,
  withHealthTimeout,
} from '@/health/indicators/health-timeout';

export class RedisNotReadyError extends Error {
  constructor() {
    super('Redis client is not ready');
    this.name = 'RedisNotReadyError';
  }
}

export class RedisBusyError extends Error {
  constructor() {
    super('Too many reset commands awaiting Redis replies');
    this.name = 'RedisBusyError';
  }
}

export class RedisCircuitOpenError extends Error {
  constructor() {
    super('Reset Redis connection is cooling down after timeouts');
    this.name = 'RedisCircuitOpenError';
  }
}

export type ResetRedisLimits = {
  timeoutMs: number;
  maxInFlight: number;
  tripAfterTimeouts: number;
  cooldownMs: number;
};

const CONNECTING = new Set(['wait', 'connecting', 'connect']);

export const resetRedisOptions = (
  timeoutMs: number,
  connectionName: string | undefined,
): Partial<RedisOptions> => ({
  connectionName: `${connectionName ?? 'storytime'}:password-reset`,
  lazyConnect: false,
  enableOfflineQueue: false,
  autoResendUnfulfilledCommands: false,
  maxRetriesPerRequest: 0,
  commandTimeout: timeoutMs,
  connectTimeout: timeoutMs,
  retryStrategy: (times: number) => Math.min(100 * 2 ** times, 5000),
});

export class ResetRedisConnection {
  private client?: Redis;
  private generation = 0;
  private inFlight = 0;
  private consecutiveTimeouts = 0;
  private openUntil = 0;
  private probing = false;
  private closed = false;
  private readyWait?: {
    client: Redis;
    signal: Promise<void>;
    waiters: number;
    stop: () => void;
  };
  private selection?: { client: Redis; stream: unknown; done: Promise<void> };

  constructor(
    private readonly open: () => Redis,
    private readonly limits: ResetRedisLimits,
  ) {}

  async run<T>(command: (client: Redis) => Promise<T>): Promise<T> {
    const probe = this.admit();
    const client = await this.readyClient();
    if (!probe && this.inFlight >= this.limits.maxInFlight) {
      throw new RedisBusyError();
    }
    if (probe) {
      if (this.probing) throw new RedisCircuitOpenError();
      this.probing = true;
    }
    const generation = this.generation;
    this.inFlight++;
    const release = () => {
      if (generation !== this.generation) return;
      this.inFlight--;
      if (probe) this.probing = false;
    };
    const reply = this.selectDatabase(client).then(() => command(client));
    reply.then(release, release);
    try {
      const value = await withHealthTimeout(reply, this.limits.timeoutMs);
      if (generation === this.generation) {
        this.consecutiveTimeouts = 0;
        this.openUntil = 0;
      }
      return value;
    } catch (error) {
      if (generation === this.generation && this.isTimeout(error)) {
        this.consecutiveTimeouts++;
        if (
          probe ||
          this.consecutiveTimeouts >= this.limits.tripAfterTimeouts
        ) {
          this.retire();
        }
      }
      throw error;
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    const client = this.client;
    this.client = undefined;
    this.readyWait?.stop();
    if (!client) return;
    try {
      await withHealthTimeout(client.quit(), this.limits.timeoutMs);
    } catch {
      client.disconnect();
    }
  }

  private admit(): boolean {
    if (this.closed) throw new RedisNotReadyError();
    if (this.openUntil === 0) {
      if (this.inFlight >= this.limits.maxInFlight) throw new RedisBusyError();
      return false;
    }
    if (Date.now() < this.openUntil || this.probing) {
      throw new RedisCircuitOpenError();
    }
    return true;
  }

  private async readyClient(): Promise<Redis> {
    const client = (this.client ??= this.open());
    if (client.status === 'ready') return client;
    if (!CONNECTING.has(client.status)) throw new RedisNotReadyError();
    const wait = this.readyWaitFor(client);
    wait.waiters++;
    try {
      await withHealthTimeout(wait.signal, this.limits.timeoutMs);
    } catch {
      throw new RedisNotReadyError();
    } finally {
      wait.waiters--;
      if (wait.waiters === 0) wait.stop();
    }
    if (this.client !== client || this.closed) throw new RedisNotReadyError();
    return client;
  }

  private selectDatabase(client: Redis): Promise<void> {
    const { stream } = client;
    const current = this.selection;
    if (current?.client === client && current.stream === stream) {
      return current.done.then(() => this.assertSameSocket(client, stream));
    }
    const entry = {
      client,
      stream,
      done: client.select(client.options.db ?? 0).then(
        (reply) => {
          if (reply !== 'OK') throw new RedisNotReadyError();
        },
        (error: unknown) => {
          throw this.isTimeout(error) ? error : new RedisNotReadyError();
        },
      ),
    };
    this.selection = entry;
    entry.done.catch(() => {
      if (this.selection === entry) this.selection = undefined;
    });
    return entry.done.then(() => this.assertSameSocket(client, stream));
  }

  private assertSameSocket(client: Redis, stream: unknown) {
    if (client.stream !== stream || this.client !== client) {
      throw new RedisNotReadyError();
    }
  }

  private readyWaitFor(client: Redis) {
    if (this.readyWait?.client === client) return this.readyWait;
    this.readyWait?.stop();
    let onReady: () => void = () => undefined;
    const signal = new Promise<void>((resolve) => {
      onReady = () => {
        if (this.readyWait === wait) this.readyWait = undefined;
        resolve();
      };
    });
    const wait = {
      client,
      signal,
      waiters: 0,
      stop: () => {
        client.removeListener('ready', onReady);
        if (this.readyWait === wait) this.readyWait = undefined;
      },
    };
    client.once('ready', onReady);
    this.readyWait = wait;
    return wait;
  }

  private retire() {
    const client = this.client;
    this.client = undefined;
    this.readyWait?.stop();
    this.generation++;
    this.inFlight = 0;
    this.probing = false;
    this.consecutiveTimeouts = 0;
    this.openUntil = Date.now() + this.limits.cooldownMs;
    client?.disconnect();
  }

  private isTimeout(error: unknown): boolean {
    return (
      error instanceof HealthCheckTimeoutError ||
      (error instanceof Error && error.message === 'Command timed out')
    );
  }
}
