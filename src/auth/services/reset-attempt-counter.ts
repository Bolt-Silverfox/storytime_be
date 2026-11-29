import type { ResetRedisConnection } from './reset-redis-connection';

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

export const RELEASE_MISS = `
local misses = tonumber(redis.call('GET', KEYS[1]) or '0')
if misses > 0 then
  return redis.call('DECR', KEYS[1])
end
return 0
`;

export class ResetAttemptCounter {
  constructor(
    private readonly redis: ResetRedisConnection,
    private readonly windowMs: number,
  ) {}

  async misses(key: string): Promise<number> {
    const stored = await this.redis.run((client) =>
      client.eval(READ_MISSES, 1, key, String(this.windowMs)),
    );
    return stored === null ? 0 : this.toCount(stored);
  }

  async chargeMiss(key: string): Promise<number> {
    const misses = await this.redis.run((client) =>
      client.eval(COUNT_MISS, 1, key, String(this.windowMs)),
    );
    return this.toCount(misses);
  }

  async release(key: string): Promise<void> {
    await this.redis.run((client) =>
      client.eval(RELEASE_MISS, 1, key, String(this.windowMs)),
    );
  }

  async clear(key: string): Promise<void> {
    await this.redis.run((client) => client.del(key));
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
