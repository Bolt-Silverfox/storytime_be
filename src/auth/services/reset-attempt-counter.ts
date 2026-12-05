import { randomUUID } from 'crypto';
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

export const CHARGE_ATTEMPT = `
local clock = redis.call('TIME')
local now = tonumber(clock[1]) * 1000 + math.floor(tonumber(clock[2]) / 1000)
local live = 0
local fields = redis.call('HGETALL', KEYS[1])
for i = 1, #fields, 2 do
  if string.sub(fields[i], 1, 8) == 'pending:' then
    if tonumber(fields[i + 1]) > now then
      live = live + 1
    else
      redis.call('HDEL', KEYS[1], fields[i])
    end
  end
end
local misses = tonumber(redis.call('HGET', KEYS[1], 'misses') or '0')
local fresh = misses + live == 0
local attempts = misses + live + 1
if attempts > tonumber(ARGV[3]) then
  redis.call('HINCRBY', KEYS[1], 'misses', 1)
else
  redis.call('HSET', KEYS[1], 'pending:' .. ARGV[4], now + tonumber(ARGV[2]))
end
if fresh or redis.call('PTTL', KEYS[1]) < 0 then
  redis.call('PEXPIRE', KEYS[1], ARGV[1])
end
return attempts
`;

export const CONFIRM_MISS = `
redis.call('HDEL', KEYS[1], 'pending:' .. ARGV[2])
local misses = redis.call('HINCRBY', KEYS[1], 'misses', 1)
if redis.call('PTTL', KEYS[1]) < 0 then
  redis.call('PEXPIRE', KEYS[1], ARGV[1])
end
return misses
`;

export const RELEASE_ATTEMPT = `
return redis.call('HDEL', KEYS[1], 'pending:' .. ARGV[1])
`;

export const ADMIT_ISSUANCE = `
local window = redis.call('HGET', KEYS[1], 'window')
if not window then
  window = ARGV[3]
  redis.call('HSET', KEYS[1], 'window', window)
end
if redis.call('PTTL', KEYS[1]) < 0 then
  redis.call('PEXPIRE', KEYS[1], ARGV[1])
end
local issued = tonumber(redis.call('HGET', KEYS[1], 'count') or '0')
if issued >= tonumber(ARGV[2]) then
  return {0, window}
end
redis.call('HINCRBY', KEYS[1], 'count', 1)
return {1, window}
`;

export const RELEASE_ISSUANCE = `
if redis.call('HGET', KEYS[1], 'window') ~= ARGV[1] then
  return 0
end
local issued = tonumber(redis.call('HGET', KEYS[1], 'count') or '0')
if issued <= 0 then
  return 0
end
return redis.call('HINCRBY', KEYS[1], 'count', -1)
`;

export type IssuanceAdmission = { admitted: boolean; window: string };

export class IssuanceBudget {
  constructor(
    private readonly redis: ResetRedisConnection,
    private readonly windowMs: number,
    private readonly capacity: number,
  ) {}

  async admit(key: string): Promise<IssuanceAdmission> {
    const reply = await this.redis.run((client) =>
      client.eval(
        ADMIT_ISSUANCE,
        1,
        key,
        String(this.windowMs),
        String(this.capacity),
        randomUUID(),
      ),
    );
    if (
      !Array.isArray(reply) ||
      reply.length !== 2 ||
      (reply[0] !== 0 && reply[0] !== 1) ||
      typeof reply[1] !== 'string' ||
      reply[1] === ''
    ) {
      throw new Error('Reset issuance budget unreadable');
    }
    return { admitted: reply[0] === 1, window: reply[1] };
  }

  async release(key: string, window: string): Promise<void> {
    await this.redis.run((client) =>
      client.eval(RELEASE_ISSUANCE, 1, key, window),
    );
  }
}

export class ResetAttemptCounter {
  constructor(
    private readonly redis: ResetRedisConnection,
    private readonly windowMs: number,
  ) {}

  async misses(key: string): Promise<number> {
    const stored = await this.redis.run((client) =>
      client.eval(READ_MISSES, 1, key, String(this.windowMs)),
    );
    return stored === null ? 0 : toCount(stored);
  }

  async chargeMiss(key: string): Promise<number> {
    const misses = await this.redis.run((client) =>
      client.eval(COUNT_MISS, 1, key, String(this.windowMs)),
    );
    return toCount(misses);
  }

  async clear(key: string): Promise<void> {
    await this.redis.run((client) => client.del(key));
  }
}

export type AttemptCharge = { admitted: boolean; attempt: string };

export class AccountAttemptBudget {
  constructor(
    private readonly redis: ResetRedisConnection,
    private readonly windowMs: number,
    private readonly leaseMs: number,
    private readonly capacity: number,
  ) {}

  async charge(key: string): Promise<AttemptCharge> {
    const attempt = randomUUID();
    const attempts = await this.redis.run((client) =>
      client.eval(
        CHARGE_ATTEMPT,
        1,
        key,
        String(this.windowMs),
        String(this.leaseMs),
        String(this.capacity),
        attempt,
      ),
    );
    return { admitted: toCount(attempts) <= this.capacity, attempt };
  }

  async confirmMiss(key: string, attempt: string): Promise<void> {
    await this.redis.run((client) =>
      client.eval(CONFIRM_MISS, 1, key, String(this.windowMs), attempt),
    );
  }

  async release(key: string, attempt: string): Promise<void> {
    await this.redis.run((client) =>
      client.eval(RELEASE_ATTEMPT, 1, key, attempt),
    );
  }

  async clear(key: string): Promise<void> {
    await this.redis.run((client) => client.del(key));
  }
}

function toCount(value: unknown): number {
  const count =
    typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value;
  if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0) {
    throw new Error('Reset attempt counter unreadable');
  }
  return count;
}
