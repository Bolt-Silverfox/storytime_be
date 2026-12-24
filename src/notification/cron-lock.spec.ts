import { EventEmitter } from 'events';
import { createServer, Server, Socket } from 'net';
import { ConfigService } from '@nestjs/config';
import { Logger } from '@nestjs/common';
import Redis from 'ioredis';
import { runExclusive } from './cron-lock';
import { NotificationRedisProvider } from './notification-redis.provider';

type Factory = (config: ConfigService) => Redis;
const factory = (NotificationRedisProvider as { useFactory: Factory })
  .useFactory;

const settledWithin = async (promise: Promise<unknown>, ms: number) => {
  let timer: NodeJS.Timeout | undefined;
  const outcome = await Promise.race([
    promise.then(
      () => 'settled',
      () => 'settled',
    ),
    new Promise((resolve) => {
      timer = setTimeout(() => resolve('pending'), ms);
    }),
  ]);
  clearTimeout(timer);
  return outcome;
};

describe('runExclusive on the notification Redis client', () => {
  const logger = new Logger('test');
  let silentServer: Server;
  let port: number;
  let client: Redis;
  const sockets = new Set<Socket>();

  beforeAll(async () => {
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    silentServer = createServer((socket) => {
      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket));
    });
    await new Promise<void>((resolve) =>
      silentServer.listen(0, '127.0.0.1', resolve),
    );
    port = (silentServer.address() as { port: number }).port;
  });

  afterEach(() => {
    client?.disconnect();
    for (const socket of sockets) socket.destroy();
  });

  afterAll(async () => {
    await new Promise((resolve) => silentServer.close(resolve));
    jest.restoreAllMocks();
  });

  it('skips within a bounded time and leaves no lock command queued when Redis never answers', async () => {
    client = factory({
      get: () => `redis://127.0.0.1:${port}`,
    } as unknown as ConfigService);
    const run = jest.fn().mockResolvedValue(undefined);

    const attempt = runExclusive(client, logger, 'job', run);

    expect(await settledWithin(attempt, 8_000)).toBe('settled');
    expect(run).not.toHaveBeenCalled();
    expect(
      (client as unknown as { offlineQueue: { length: number } }).offlineQueue
        .length,
    ).toBe(0);
  }, 10_000);

  it('rejects a command sent before the connection is ready instead of queueing it', async () => {
    client = factory({
      get: () => `redis://127.0.0.1:${port}`,
    } as unknown as ConfigService);
    client.connect().catch(() => undefined);

    const lock = client.set('cron-lock:probe', '1', 'EX', 60, 'NX');
    lock.catch(() => undefined);

    expect(await settledWithin(lock, 1_000)).toBe('settled');
    await expect(lock).rejects.toThrow();
    expect(
      (client as unknown as { offlineQueue: { length: number } }).offlineQueue
        .length,
    ).toBe(0);
  });

  it('connects a lazy client once when two jobs fire together', async () => {
    const fake = Object.assign(new EventEmitter(), {
      status: 'wait',
      connect: jest.fn(),
      set: jest.fn().mockResolvedValue('OK'),
    });
    fake.connect.mockImplementation(() => {
      fake.status = 'connecting';
      setImmediate(() => {
        fake.status = 'ready';
        fake.emit('ready');
      });
      return Promise.resolve();
    });
    const runs = [jest.fn(), jest.fn()].map((fn) =>
      fn.mockResolvedValue(undefined),
    );

    await Promise.all(
      runs.map((run, i) =>
        runExclusive(fake as never, logger, `job-${i}`, run),
      ),
    );

    expect(fake.connect).toHaveBeenCalledTimes(1);
    expect(runs[0]).toHaveBeenCalled();
    expect(runs[1]).toHaveBeenCalled();
  });
});
