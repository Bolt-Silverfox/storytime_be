import type { Redis } from 'ioredis';
import { FakeRedisClient } from '@/shared/testing/fake-redis';
import { ResetAttemptCounter, RedisBusyError } from './reset-attempt-counter';

describe('ResetAttemptCounter', () => {
  afterEach(() => jest.useRealTimers());

  it('refuses new commands once the in-flight cap is reached on a client, across counters, and frees a slot when a reply lands', async () => {
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] });
    const redis = new FakeRedisClient();
    const client = redis as unknown as Redis;
    const failures = new ResetAttemptCounter(client, 60_000, 2000, 2);
    const issuances = new ResetAttemptCounter(client, 60_000, 2000, 2);
    redis.chargeReply = 'late';

    const first = failures.chargeMiss('a').then(String, (e: Error) => e.name);
    const second = issuances.chargeMiss('b').then(String, (e: Error) => e.name);
    await expect(failures.chargeMiss('c')).rejects.toBeInstanceOf(
      RedisBusyError,
    );
    await expect(issuances.misses('d')).rejects.toBeInstanceOf(RedisBusyError);
    await jest.advanceTimersByTimeAsync(2000);
    await expect(failures.chargeMiss('e')).rejects.toBeInstanceOf(
      RedisBusyError,
    );

    await jest.advanceTimersByTimeAsync(1000);
    redis.chargeReply = 'ok';

    await expect(failures.chargeMiss('f')).resolves.toBe(1);
    expect(await first).toBe('HealthCheckTimeoutError');
    expect(await second).toBe('HealthCheckTimeoutError');
  });
});
