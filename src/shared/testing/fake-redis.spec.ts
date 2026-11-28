import { FakeRedisClient } from './fake-redis';

describe('FakeRedisClient', () => {
  afterEach(() => jest.useRealTimers());

  it('leaves expired keys out of counts and keeps live zero counts', () => {
    jest.useFakeTimers();
    const redis = new FakeRedisClient();
    redis.seed('short', 3, 1000);
    redis.seed('zero', 0, 60_000);

    jest.advanceTimersByTime(1000);

    expect(redis.counts()).toEqual([0]);
  });

  it('lists only live keys and their windows', () => {
    jest.useFakeTimers();
    const redis = new FakeRedisClient();
    redis.seed('short', 3, 1000);
    redis.seed('long', 1, 60_000);

    jest.advanceTimersByTime(1000);

    expect(redis.liveKeys()).toEqual(['long']);
    expect(redis.liveTtls()).toEqual([60_000]);
  });
});
