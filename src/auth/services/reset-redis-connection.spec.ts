import { EventEmitter } from 'events';
import type { Redis } from 'ioredis';
import { FakeRedisClient } from '@/shared/testing/fake-redis';
import {
  RedisBusyError,
  RedisCircuitOpenError,
  RedisNotReadyError,
  ResetRedisConnection,
} from './reset-redis-connection';

describe('ResetRedisConnection', () => {
  let redis: FakeRedisClient;
  let opened: FakeRedisClient[];
  let connection: ResetRedisConnection;
  const charge = (key: string) =>
    connection
      .run((client) => client.eval('return 1', 1, key, '60000'))
      .then(String, (e: Error) => e.name);

  beforeEach(() => {
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] });
    redis = new FakeRedisClient();
    opened = [];
    connection = new ResetRedisConnection(
      () => {
        const client = redis.duplicate();
        opened.push(client);
        return client as unknown as Redis;
      },
      {
        timeoutMs: 2000,
        maxInFlight: 2,
        tripAfterTimeouts: 2,
        cooldownMs: 1000,
      },
    );
    jest
      .spyOn(redis, 'eval')
      .mockImplementation(() => new Promise(() => undefined));
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('opens its own connection lazily, on the first command', async () => {
    expect(opened).toHaveLength(0);

    const first = charge('a');
    await jest.advanceTimersByTimeAsync(2000);
    await first;

    expect(opened).toHaveLength(1);
  });

  it('refuses commands past the in-flight cap while replies are outstanding', async () => {
    const pending = [charge('a'), charge('b')];

    await expect(charge('c')).resolves.toBe(RedisBusyError.name);
    await jest.advanceTimersByTimeAsync(2000);
    await Promise.all(pending);
  });

  it('retires a connection that stops replying, frees its slots, and serves again from a new connection after the cooldown', async () => {
    const stalled = [charge('a'), charge('b')];
    await jest.advanceTimersByTimeAsync(2000);
    expect(await Promise.all(stalled)).toEqual([
      'HealthCheckTimeoutError',
      'HealthCheckTimeoutError',
    ]);
    expect(opened[0].retired).toBe(true);

    await expect(charge('c')).resolves.toBe(RedisCircuitOpenError.name);

    await jest.advanceTimersByTimeAsync(1000);
    jest.mocked(redis.eval).mockResolvedValue(7);
    const probe = charge('d');
    await expect(charge('e')).resolves.toBe(RedisCircuitOpenError.name);
    await expect(probe).resolves.toBe('7');
    expect(opened).toHaveLength(2);
    await expect(Promise.all([charge('f'), charge('g')])).resolves.toEqual([
      '7',
      '7',
    ]);
  });

  it('reopens the circuit when the half-open probe times out', async () => {
    const stalled = [charge('a'), charge('b')];
    await jest.advanceTimersByTimeAsync(2000);
    await Promise.all(stalled);
    await jest.advanceTimersByTimeAsync(1000);

    const probe = charge('c');
    await jest.advanceTimersByTimeAsync(2000);

    await expect(probe).resolves.toBe('HealthCheckTimeoutError');
    expect(opened[1].retired).toBe(true);
    await expect(charge('d')).resolves.toBe(RedisCircuitOpenError.name);
  });

  it('fails fast without queueing while its connection is not ready', async () => {
    redis.disconnect();

    await expect(charge('a')).resolves.toBe(RedisNotReadyError.name);
    expect(redis.eval).not.toHaveBeenCalled();
  });

  describe('while its connection is still connecting', () => {
    let connecting: EventEmitter & { status: string };
    let warnings: Error[];
    const onWarning = (warning: Error) => warnings.push(warning);

    beforeEach(() => {
      connecting = Object.assign(new EventEmitter(), {
        status: 'connecting',
        eval: () => Promise.resolve(3),
        disconnect: () => undefined,
        quit: () => Promise.resolve('OK'),
      });
      warnings = [];
      process.on('warning', onWarning);
      connection = new ResetRedisConnection(
        () => connecting as unknown as Redis,
        {
          timeoutMs: 2000,
          maxInFlight: 64,
          tripAfterTimeouts: 2,
          cooldownMs: 1000,
        },
      );
    });

    afterEach(() => {
      process.off('warning', onWarning);
    });

    it('leaves no ready listener behind after waits that time out, one after another', async () => {
      for (let i = 0; i < 20; i++) {
        const waiting = charge(`k${i}`);
        await jest.advanceTimersByTimeAsync(2000);
        await expect(waiting).resolves.toBe(RedisNotReadyError.name);
      }

      expect(connecting.listenerCount('ready')).toBe(0);
    });

    it('shares one ready listener across concurrent waits, removes it when they time out, and raises no listener warning', async () => {
      const waiting = Array.from({ length: 50 }, (_, i) => charge(`k${i}`));
      await jest.advanceTimersByTimeAsync(0);
      expect(connecting.listenerCount('ready')).toBe(1);

      await jest.advanceTimersByTimeAsync(2000);
      expect(new Set(await Promise.all(waiting))).toEqual(
        new Set([RedisNotReadyError.name]),
      );
      expect(connecting.listenerCount('ready')).toBe(0);
      await new Promise((resolve) => setImmediate(resolve));
      expect(warnings).toEqual([]);
    });

    it('serves every concurrent wait once the connection becomes ready', async () => {
      const waiting = Array.from({ length: 12 }, (_, i) => charge(`k${i}`));
      await jest.advanceTimersByTimeAsync(0);

      connecting.status = 'ready';
      connecting.emit('ready');

      expect(new Set(await Promise.all(waiting))).toEqual(new Set(['3']));
      expect(connecting.listenerCount('ready')).toBe(0);
    });
  });

  it('closes its connection on shutdown and accepts no more commands', async () => {
    jest.mocked(redis.eval).mockResolvedValue(1);
    await charge('a');

    await connection.close();

    expect(opened[0].retired).toBe(true);
    await expect(charge('b')).resolves.toBe(RedisNotReadyError.name);
    expect(opened).toHaveLength(1);
  });
});
