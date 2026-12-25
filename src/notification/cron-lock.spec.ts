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

type Reply = string;

class FakeRedis {
  readonly store = new Map<string, string>();
  readonly seen: string[][] = [];
  paused = false;
  infoDelayMs = 0;
  private readonly held: { socket: Socket; args: string[] }[] = [];
  private readonly sockets = new Set<Socket>();
  private readonly server = createServer((socket) => {
    this.sockets.add(socket);
    socket.on('close', () => this.sockets.delete(socket));
    let buffer = '';
    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      let parsed: { args: string[]; rest: string } | null;
      while ((parsed = FakeRedis.parse(buffer))) {
        buffer = parsed.rest;
        this.receive(socket, parsed.args);
      }
    });
  });

  static parse(buffer: string): { args: string[]; rest: string } | null {
    if (!buffer.startsWith('*')) return null;
    let at = buffer.indexOf('\r\n');
    if (at < 0) return null;
    const count = Number(buffer.slice(1, at));
    let pos = at + 2;
    const args: string[] = [];
    for (let i = 0; i < count; i++) {
      at = buffer.indexOf('\r\n', pos);
      if (at < 0) return null;
      const length = Number(buffer.slice(pos + 1, at));
      const start = at + 2;
      if (buffer.length < start + length + 2) return null;
      args.push(buffer.slice(start, start + length));
      pos = start + length + 2;
    }
    return { args, rest: buffer.slice(pos) };
  }

  listen(): Promise<number> {
    return new Promise((resolve) =>
      this.server.listen(0, '127.0.0.1', () =>
        resolve((this.server.address() as { port: number }).port),
      ),
    );
  }

  resume() {
    this.paused = false;
    for (const { socket, args } of this.held.splice(0)) {
      socket.write(this.execute(args));
    }
  }

  async close() {
    for (const socket of this.sockets) socket.destroy();
    await new Promise((resolve) => this.server.close(resolve));
  }

  private receive(socket: Socket, args: string[]) {
    this.seen.push(args);
    const command = args[0].toUpperCase();
    if (command === 'INFO') {
      setTimeout(() => socket.write(this.execute(args)), this.infoDelayMs);
    } else if (this.paused && ['SET', 'EVAL', 'PING'].includes(command)) {
      this.held.push({ socket, args });
    } else {
      socket.write(this.execute(args));
    }
  }

  private execute(args: string[]): Reply {
    const [command, key, value] = args;
    switch (command.toUpperCase()) {
      case 'INFO': {
        const info = '# Server\r\nloading:0\r\n';
        return `$${info.length}\r\n${info}\r\n`;
      }
      case 'SET':
        if (this.store.has(key)) return '$-1\r\n';
        this.store.set(key, value);
        return '+OK\r\n';
      case 'EVAL': {
        const [, script, , lockKey, token] = args;
        const guarded = script.includes(
          "redis.call('GET', KEYS[1]) == ARGV[1]",
        );
        if (guarded && this.store.get(lockKey) !== token) return ':0\r\n';
        this.store.delete(lockKey);
        return ':1\r\n';
      }
      default:
        return '+OK\r\n';
    }
  }
}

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

  it('runs a job that tolerates an unavailable Redis when Redis never answers', async () => {
    client = factory({
      get: () => `redis://127.0.0.1:${port}`,
    } as unknown as ConfigService);
    const run = jest.fn().mockResolvedValue(undefined);

    await runExclusive(client, logger, 'job', run, 500, 'run');

    expect(run).toHaveBeenCalledTimes(1);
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
      eval: jest.fn().mockResolvedValue(0),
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

  it('releases a stalled lock request once the client reconnects when the first release is refused', async () => {
    const fake = Object.assign(new EventEmitter(), {
      status: 'ready',
      connect: jest.fn(),
      set: jest.fn(() => new Promise<never>(() => undefined)),
      eval: jest
        .fn()
        .mockRejectedValueOnce(new Error("Stream isn't writeable"))
        .mockResolvedValue(1),
    });
    const run = jest.fn().mockResolvedValue(undefined);

    await runExclusive(fake as never, logger, 'job', run, 50);
    await new Promise((resolve) => setImmediate(resolve));
    fake.emit('ready');

    expect(run).not.toHaveBeenCalled();
    expect(fake.eval).toHaveBeenCalledTimes(2);
    expect(fake.eval.mock.calls[1]).toEqual(fake.eval.mock.calls[0]);
  });

  describe('against a Redis that stalls after the connection is ready', () => {
    let fake: FakeRedis;

    beforeEach(async () => {
      fake = new FakeRedis();
      const fakePort = await fake.listen();
      client = factory({
        get: () => `redis://127.0.0.1:${fakePort}`,
      } as unknown as ConfigService);
    });

    afterEach(async () => {
      client.disconnect();
      await fake.close();
    });

    it('takes the lock with a unique token and runs the job when Redis answers', async () => {
      const run = jest.fn().mockResolvedValue(undefined);

      await runExclusive(client, logger, 'job', run, 2_000);

      expect(run).toHaveBeenCalledTimes(1);
      expect(fake.store.get('cron-lock:job')).toMatch(/^\d+:[0-9a-f-]{36}$/);
    });

    it('leaves no lock behind when a stalled lock request is answered after the deadline', async () => {
      fake.paused = true;
      const run = jest.fn().mockResolvedValue(undefined);

      await runExclusive(client, logger, 'job', run, 500);
      fake.resume();
      await client.ping();

      expect(run).not.toHaveBeenCalled();
      expect(fake.store.has('cron-lock:job')).toBe(false);
    });

    it('does not release a lock another worker holds', async () => {
      fake.store.set('cron-lock:job', 'other-worker');
      fake.paused = true;

      await runExclusive(client, logger, 'job', jest.fn(), 500);
      fake.resume();
      await client.ping();

      expect(fake.store.get('cron-lock:job')).toBe('other-worker');
    });

    it('runs a job that tolerates an unavailable Redis after a stalled lock request, and leaves no lock behind', async () => {
      fake.paused = true;
      const run = jest.fn().mockResolvedValue(undefined);

      await runExclusive(client, logger, 'job', run, 500, 'run');
      fake.resume();
      await client.ping();

      expect(run).toHaveBeenCalledTimes(1);
      expect(fake.store.has('cron-lock:job')).toBe(false);
    });

    it('still skips a job that tolerates an unavailable Redis when another worker holds the lock', async () => {
      fake.store.set('cron-lock:job', 'other-worker');
      const run = jest.fn().mockResolvedValue(undefined);

      await runExclusive(client, logger, 'job', run, 2_000, 'run');

      expect(run).not.toHaveBeenCalled();
      expect(fake.store.get('cron-lock:job')).toBe('other-worker');
    });

    it('spends one deadline across connecting and acquiring', async () => {
      fake.infoDelayMs = 1_500;
      fake.paused = true;
      const started = Date.now();

      await runExclusive(client, logger, 'job', jest.fn(), 2_000);

      expect(Date.now() - started).toBeLessThan(2_800);
    }, 10_000);
  });
});
