import { COUNT_MISS } from '@/auth/services/reset-attempt-counter';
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

  it('does not count an expired key as deleted', async () => {
    jest.useFakeTimers({ doNotFake: ['setImmediate'] });
    const redis = new FakeRedisClient();
    redis.seed('short', 3, 1000);
    redis.seed('long', 1, 60_000);

    jest.advanceTimersByTime(1000);

    await expect(redis.del('short', 'long')).resolves.toBe(1);
  });

  describe('connections opened with duplicate', () => {
    const charge = (connection: FakeRedisClient, key: string) =>
      connection.eval(COUNT_MISS, 1, key, '60000');

    it('rejects the queued commands of a connection that retires and never applies them after the server returns', async () => {
      const redis = new FakeRedisClient();
      const connection = redis.duplicate();
      redis.disconnect();
      const queued = charge(connection, 'k');

      connection.disconnect();
      redis.reconnect();

      await expect(queued).rejects.toThrow('Connection is closed.');
      await new Promise((resolve) => setImmediate(resolve));
      expect(redis.failures('k')).toBeUndefined();
    });

    it('keeps the queued commands of other connections when one retires', async () => {
      const redis = new FakeRedisClient();
      const retiring = redis.duplicate();
      const staying = redis.duplicate();
      redis.disconnect();
      const dropped = charge(retiring, 'dropped');
      const kept = charge(staying, 'kept');

      retiring.disconnect();
      redis.reconnect();

      await expect(kept).resolves.toBe(1);
      await expect(dropped).rejects.toThrow('Connection is closed.');
      expect(redis.failures('kept')).toBe(1);
      expect(redis.failures('dropped')).toBeUndefined();
    });

    it('keeps another connection registered when one is disconnected twice', async () => {
      const redis = new FakeRedisClient();
      const retiring = redis.duplicate();
      const staying = redis.duplicate();

      retiring.disconnect();
      retiring.disconnect();
      redis.disconnect();
      const kept = charge(staying, 'kept');
      redis.reconnect();

      await expect(kept).resolves.toBe(1);
      expect(redis.failures('kept')).toBe(1);
    });

    it('reports a retired connection as ended', () => {
      const redis = new FakeRedisClient();
      const connection = redis.duplicate();

      connection.disconnect();

      expect(connection.status).toBe('end');
      expect(redis.status).toBe('ready');
    });

    it('rejects commands sent on a retired connection', async () => {
      const redis = new FakeRedisClient();
      const connection = redis.duplicate();
      connection.disconnect();

      await expect(charge(connection, 'k')).rejects.toThrow(
        'Connection is closed.',
      );
      expect(redis.failures('k')).toBeUndefined();
    });

    it('gives each live connection a new socket when the server returns', () => {
      const redis = new FakeRedisClient();
      const connection = redis.duplicate();
      const before = connection.stream;

      redis.disconnect();
      redis.reconnect();

      expect(connection.stream).not.toBe(before);
    });

    it('lands a connection on database 0 after a reconnect whose select is refused', async () => {
      const redis = new FakeRedisClient();
      const connection = redis.duplicate({ db: 4 });
      await connection.select(4);
      expect(connection.selectedDb).toBe(4);

      redis.selectReply = 'refused';
      redis.disconnect();
      redis.reconnect();

      expect(connection.status).toBe('ready');
      expect(connection.selectedDb).toBe(0);
      await expect(connection.select(4)).rejects.toThrow('NOPERM');
      expect(connection.selectedDb).toBe(0);
    });
  });
});
