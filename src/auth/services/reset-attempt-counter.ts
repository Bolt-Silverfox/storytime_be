import type { Redis } from 'ioredis';
import { withHealthTimeout } from '@/health/indicators/health-timeout';

export const READ_MISSES = `
local misses = redis.call('GET', KEYS[1])
if misses and redis.call('PTTL', KEYS[1]) < 0 then
  redis.call('PEXPIRE', KEYS[1], ARGV[1])
end
return misses
`;

export const COUNT_MISS = `
local misses = redis.call('INCR', KEYS[1])
if redis.call('PTTL', KEYS[1]) < 0 then
  redis.call('PEXPIRE', KEYS[1], ARGV[1])
end
return misses
`;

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

const inFlightByClient = new WeakMap<Redis, number>();

export class ResetAttemptCounter {
  constructor(
    private readonly client: Redis,
    private readonly windowMs: number,
    private readonly timeoutMs: number,
    private readonly maxInFlight: number,
  ) {}

  async misses(key: string): Promise<number> {
    const stored = await this.send(() =>
      this.client.eval(READ_MISSES, 1, key, String(this.windowMs)),
    );
    return stored === null ? 0 : this.toCount(stored);
  }

  async chargeMiss(key: string): Promise<number> {
    const misses = await this.send(() =>
      this.client.eval(COUNT_MISS, 1, key, String(this.windowMs)),
    );
    return this.toCount(misses);
  }

  async clear(key: string): Promise<void> {
    await this.send(() => this.client.del(key));
  }

  private send<T>(command: () => Promise<T>): Promise<T> {
    if (this.client.status !== 'ready') throw new RedisNotReadyError();
    const inFlight = inFlightByClient.get(this.client) ?? 0;
    if (inFlight >= this.maxInFlight) throw new RedisBusyError();
    inFlightByClient.set(this.client, inFlight + 1);
    const release = () =>
      inFlightByClient.set(
        this.client,
        (inFlightByClient.get(this.client) ?? 1) - 1,
      );
    const reply = command();
    reply.then(release, release);
    return withHealthTimeout(reply, this.timeoutMs);
  }

  private toCount(value: unknown): number {
    const count =
      typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value;
    if (
      typeof count !== 'number' ||
      !Number.isSafeInteger(count) ||
      count < 0
    ) {
      throw new Error('Reset attempt counter unreadable');
    }
    return count;
  }
}
