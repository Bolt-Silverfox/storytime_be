import {
  ADMIT_ISSUANCE,
  CHARGE_ATTEMPT,
  CONFIRM_MISS,
  COUNT_MISS,
  CHECK_ATTEMPT,
  READ_MISSES,
  RELEASE_ATTEMPT,
  RELEASE_ISSUANCE,
} from '@/auth/services/reset-attempt-counter';

export type FakeReply = 'ok' | 'down' | 'garbage' | 'slow' | 'late';

export type FakeSelectReply = 'ok' | 'refused';

export const FAKE_LATE_DELIVERY_MS = 3000;

type Queued = { run: () => void; fail: (error: Error) => void };

const closed = () => new Error('Connection is closed.');

export class FakeRedisClient {
  readonly values = new Map<string, string>();
  readonly ttls = new Map<string, number>();
  readonly applied: string[] = [];
  online = true;
  readReply: FakeReply = 'ok';
  chargeReply: FakeReply = 'ok';
  chargeReplyFor: ((key: string) => FakeReply | undefined) | null = null;
  writeReply: FakeReply = 'ok';
  selectReply: FakeSelectReply = 'ok';
  options: { db?: number } = {};
  retired = false;
  stream: object = {};
  selectedDb = 0;
  private readonly deadlines = new Map<string, number>();
  private readonly windows = new Map<string, string>();
  private readonly pending = new Map<string, Map<string, number>>();
  private readonly connections: FakeRedisClient[] = [this];
  private offlineQueue: Queued[] = [];

  get status() {
    if (this.retired) return 'end';
    return this.online ? 'ready' : 'reconnecting';
  }

  seed(key: string, misses: number, ttlMs: number | null = 3_600_000) {
    this.forget(key);
    this.values.set(key, String(misses));
    if (ttlMs !== null) this.expire(key, ttlMs);
  }

  reset() {
    this.values.clear();
    this.ttls.clear();
    this.deadlines.clear();
    this.windows.clear();
    this.pending.clear();
    this.applied.length = 0;
  }

  failures(key: string): number | undefined {
    this.evictIfExpired(key);
    const stored = this.values.get(key);
    return stored === undefined ? undefined : Number(stored);
  }

  liveKeys(): string[] {
    [...this.pending.keys(), ...this.values.keys()].forEach((key) =>
      this.evictIfExpired(key),
    );
    const leased = [...this.pending.entries()]
      .filter(([key, leases]) => leases.size > 0 || this.values.has(key))
      .map(([key]) => key);
    return [...new Set([...leased, ...this.values.keys()])];
  }

  liveTtls(): number[] {
    return this.liveKeys().flatMap((key) => {
      const ttl = this.ttls.get(key);
      return ttl === undefined ? [] : [ttl];
    });
  }

  counts(): number[] {
    return [...this.values.keys()]
      .map((key) => this.failures(key))
      .filter((count): count is number => count !== undefined);
  }

  disconnect() {
    if (this.isRoot()) this.online = false;
    else this.retire();
  }

  duplicate(options: { db?: number } = {}): FakeRedisClient {
    const connection = Object.create(this) as FakeRedisClient;
    connection.attach(options);
    return connection;
  }

  quit(): Promise<string> {
    this.disconnect();
    return Promise.resolve('OK');
  }

  reconnect() {
    this.online = true;
    for (const connection of [...this.connections]) {
      connection.handshake();
      const queued = connection.offlineQueue;
      connection.offlineQueue = [];
      queued.forEach((command) => command.run());
    }
  }

  select(db: number): Promise<string> {
    return this.send(null, 'ok', () => {
      if (this.selectReply === 'refused') {
        throw new Error(
          "NOPERM this user has no permissions to run the 'select' command",
        );
      }
      this.selectedDb = db;
      return 'OK';
    });
  }

  eval(
    script: string,
    numKeys: number,
    key: string,
    ...args: string[]
  ): Promise<unknown> {
    if (numKeys !== 1) {
      return Promise.reject(new Error('ERR wrong number of keys'));
    }
    const [windowMs] = args;
    const heal = () => {
      if (!this.deadlines.has(key)) this.expire(key, Number(windowMs));
    };
    if (script === READ_MISSES) {
      return this.send(
        'read',
        this.readReply,
        () => {
          this.evictIfExpired(key);
          const stored = this.values.get(key) ?? null;
          if (stored !== null) heal();
          return stored;
        },
        () => 'not-a-count',
      );
    }
    if (script === COUNT_MISS) {
      return this.send(
        'charge',
        this.chargeReplyFor?.(key) ?? this.chargeReply,
        () => {
          this.evictIfExpired(key);
          const misses = Number(this.values.get(key) ?? 0) + 1;
          this.values.set(key, String(misses));
          heal();
          return misses;
        },
        () => null,
      );
    }
    if (script === CHARGE_ATTEMPT) {
      const [, leaseMs, capacity, attempt, now] = args;
      return this.send(
        'charge',
        this.chargeReplyFor?.(key) ?? this.chargeReply,
        () => {
          this.evictIfExpired(key);
          const leases = this.leasesOf(key);
          for (const [id, deadline] of leases) {
            if (deadline <= Number(now)) leases.delete(id);
          }
          if (leases.size === 0 && !this.values.has(key)) this.forget(key);
          const misses = Number(this.values.get(key) ?? 0);
          const attempts = misses + leases.size + 1;
          if (attempts > Number(capacity)) {
            this.values.set(key, String(misses + 1));
          } else {
            this.leasesOf(key).set(attempt, Number(now) + Number(leaseMs));
          }
          heal();
          return attempts;
        },
        () => null,
      );
    }
    if (script === CONFIRM_MISS) {
      const [, attempt, now] = args;
      return this.send(
        'confirm',
        this.chargeReplyFor?.(key) ?? this.chargeReply,
        () => {
          this.evictIfExpired(key);
          const leases = this.leasesOf(key);
          const deadline = leases.get(attempt) ?? 0;
          leases.delete(attempt);
          if (leases.size === 0 && !this.values.has(key)) {
            this.ttls.delete(key);
            this.deadlines.delete(key);
          }
          this.values.set(key, String(Number(this.values.get(key) ?? 0) + 1));
          heal();
          return deadline > Number(now) ? 1 : 0;
        },
      );
    }
    if (script === RELEASE_ATTEMPT) {
      const [attempt, now] = args;
      return this.send('refund', this.writeReply, () => {
        this.evictIfExpired(key);
        const leases = this.leasesOf(key);
        const deadline = leases.get(attempt) ?? 0;
        leases.delete(attempt);
        if (leases.size === 0 && !this.values.has(key)) this.forget(key);
        return deadline > Number(now) ? 1 : 0;
      });
    }
    if (script === CHECK_ATTEMPT) {
      const [attempt, now] = args;
      return this.send(
        'check',
        this.chargeReplyFor?.(key) ?? this.chargeReply,
        () => {
          this.evictIfExpired(key);
          const leases = this.leasesOf(key);
          if ((leases.get(attempt) ?? 0) > Number(now)) return 1;
          leases.delete(attempt);
          if (leases.size === 0 && !this.values.has(key)) this.forget(key);
          return 0;
        },
      );
    }
    if (script === ADMIT_ISSUANCE) {
      const [, capacity, proposed] = args;
      return this.send<unknown>(
        'admit',
        this.chargeReply,
        () => {
          this.evictIfExpired(key);
          const window = this.windows.get(key) ?? proposed;
          this.windows.set(key, window);
          heal();
          const issued = Number(this.values.get(key) ?? 0);
          if (issued >= Number(capacity)) return [0, window];
          this.values.set(key, String(issued + 1));
          return [1, window];
        },
        () => 'not-a-reply',
      );
    }
    if (script === RELEASE_ISSUANCE) {
      const [window] = args;
      return this.send('release', this.writeReply, () => {
        this.evictIfExpired(key);
        if (this.windows.get(key) !== window) return 0;
        const issued = Number(this.values.get(key) ?? 0);
        if (issued <= 0) return 0;
        this.values.set(key, String(issued - 1));
        return issued - 1;
      });
    }
    return Promise.reject(new Error('NOSCRIPT unexpected script'));
  }

  del(...keys: string[]): Promise<number> {
    return this.send(
      'del',
      this.writeReply,
      () => {
        let removed = 0;
        for (const key of keys) {
          this.evictIfExpired(key);
          if (this.values.has(key)) removed++;
          this.forget(key);
        }
        return removed;
      },
      () => 0,
    );
  }

  private isRoot() {
    return this.connections[0] === this;
  }

  private attach(options: { db?: number }) {
    this.options = options;
    this.retired = false;
    this.offlineQueue = [];
    this.connections.push(this);
    this.handshake();
  }

  private handshake() {
    this.stream = {};
    this.selectedDb = this.selectReply === 'ok' ? (this.options.db ?? 0) : 0;
  }

  private retire() {
    if (this.retired) return;
    this.retired = true;
    this.connections.splice(this.connections.indexOf(this), 1);
    const queued = this.offlineQueue;
    this.offlineQueue = [];
    queued.forEach((command) => command.fail(closed()));
  }

  private leasesOf(key: string): Map<string, number> {
    let leases = this.pending.get(key);
    if (!leases) {
      leases = new Map();
      this.pending.set(key, leases);
    }
    return leases;
  }

  private forget(key: string) {
    this.values.delete(key);
    this.pending.delete(key);
    this.windows.delete(key);
    this.ttls.delete(key);
    this.deadlines.delete(key);
  }

  private expire(key: string, ttlMs: number) {
    this.ttls.set(key, ttlMs);
    this.deadlines.set(key, Date.now() + ttlMs);
  }

  private evictIfExpired(key: string) {
    const deadline = this.deadlines.get(key);
    if (deadline !== undefined && Date.now() >= deadline) this.forget(key);
  }

  private send<T>(
    name: string | null,
    reply: FakeReply,
    apply: () => T,
    garbage: () => T = apply,
  ): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const applied = () => {
        if (name !== null) this.applied.push(name);
        try {
          resolve(apply());
        } catch (error) {
          reject(error as Error);
        }
      };
      const run = () => {
        if (this.retired) return reject(closed());
        switch (reply) {
          case 'down':
            return reject(closed());
          case 'slow':
            return undefined;
          case 'garbage':
            return resolve(garbage());
          case 'late':
            setTimeout(applied, FAKE_LATE_DELIVERY_MS);
            return undefined;
          default:
            return applied();
        }
      };
      if (this.retired) reject(closed());
      else if (this.online) setImmediate(run);
      else this.offlineQueue.push({ run, fail: reject });
    });
  }
}
