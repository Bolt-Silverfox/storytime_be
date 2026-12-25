import { EventEmitter } from 'events';
import { Logger } from '@nestjs/common';
import {
  JobEvent,
  JobEventType,
  JobEventsService,
  SseMessageEvent,
} from './job-events.service';

const CHANNEL = 'job-events:0';

class FakeBroker {
  readonly connections = new Set<FakeConnection>();
  published = 0;
  failPublish = false;
  failSubscribe = false;

  connection(): FakeConnection {
    return new FakeConnection(this);
  }

  deliver(channel: string, message: string): void {
    for (const connection of this.connections) {
      if (connection.channels.has(channel)) {
        connection.emit('message', channel, message);
      }
    }
  }
}

class FakeConnection extends EventEmitter {
  readonly channels = new Set<string>();
  status = 'ready';
  subscribeCalls = 0;
  quitCalls = 0;

  constructor(private readonly broker: FakeBroker) {
    super();
  }

  connect(): Promise<void> {
    return Promise.resolve();
  }

  subscribe(channel: string): Promise<number> {
    this.subscribeCalls++;
    if (this.broker.failSubscribe) {
      return Promise.reject(new Error('redis down'));
    }
    this.channels.add(channel);
    this.broker.connections.add(this);
    return Promise.resolve(1);
  }

  publish(channel: string, message: string): Promise<number> {
    if (this.broker.failPublish) {
      return Promise.reject(new Error('redis down'));
    }
    this.broker.published++;
    setImmediate(() => this.broker.deliver(channel, message));
    return Promise.resolve(1);
  }

  quit(): Promise<string> {
    this.quitCalls++;
    this.broker.connections.delete(this);
    this.status = 'end';
    return Promise.resolve('OK');
  }

  disconnect(): void {
    this.broker.connections.delete(this);
    this.status = 'end';
  }
}

const flush = async () => {
  for (let i = 0; i < 3; i++) {
    await new Promise((resolve) => setImmediate(resolve));
  }
};

const paragraph = (index: number): JobEvent => ({
  type: JobEventType.PROGRESS,
  jobId: 'batch-1',
  userId: 'user-1',
  jobType: 'voice',
  progress: 50,
  result: { paragraphIndex: index, audioUrl: `https://audio/${index}` },
  timestamp: new Date('2026-12-24T10:00:00.000Z'),
});

const parsed = (events: SseMessageEvent[]) =>
  events.map(
    (event) =>
      JSON.parse(event.data) as {
        type: JobEventType;
        jobId: string;
        progress?: number;
        timestamp: string;
        result?: { paragraphIndex?: number };
      },
  );

describe('JobEventsService across instances', () => {
  let broker: FakeBroker;
  let a: JobEventsService;
  let b: JobEventsService;
  let busA: { publisher: FakeConnection; subscriber: FakeConnection };
  let busB: { publisher: FakeConnection; subscriber: FakeConnection };

  const instance = () => {
    const bus = {
      channel: CHANNEL,
      publisher: broker.connection(),
      subscriber: broker.connection(),
    };
    return { bus, service: new JobEventsService(bus as never) };
  };

  beforeEach(async () => {
    broker = new FakeBroker();
    const first = instance();
    const second = instance();
    a = first.service;
    b = second.service;
    busA = first.bus;
    busB = second.bus;
    a.onModuleInit();
    b.onModuleInit();
    await flush();
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await a.onModuleDestroy();
    await b.onModuleDestroy();
  });

  it('delivers an event emitted on one instance to a subscriber on another exactly once', async () => {
    const received: SseMessageEvent[] = [];
    b.subscribeToUserEvents('user-1').subscribe((e) => received.push(e));

    a.emitProgress('story-job', 'user-1', 'story', 40, 'Writing');
    await flush();

    expect(parsed(received)).toEqual([
      expect.objectContaining({
        type: JobEventType.PROGRESS,
        jobId: 'story-job',
        progress: 40,
      }),
    ]);
    expect(broker.published).toBe(1);
  });

  it('keeps the original event timestamp when relaying it', async () => {
    const received: SseMessageEvent[] = [];
    b.subscribeToJobEvents('batch-1', 'user-1').subscribe((e) =>
      received.push(e),
    );
    await flush();

    a.emit(paragraph(0));
    await flush();

    expect(parsed(received)[0].timestamp).toBe('2026-12-24T10:00:00.000Z');
  });

  it('does not deliver an event twice on the instance that emitted it', async () => {
    const received: SseMessageEvent[] = [];
    a.subscribeToUserEvents('user-1').subscribe((e) => received.push(e));

    a.emitProgress('story-job', 'user-1', 'story', 40);
    await flush();

    expect(received).toHaveLength(1);
  });

  it("does not relay another user's events to a subscriber", async () => {
    const received: SseMessageEvent[] = [];
    b.subscribeToUserEvents('user-2').subscribe((e) => received.push(e));

    a.emitProgress('story-job', 'user-1', 'story', 40);
    await flush();

    expect(received).toEqual([]);
  });

  it('merges replay with relayed live events without duplicates or gaps', async () => {
    let resolveSnapshot!: (events: JobEvent[]) => void;
    b.registerReplaySource({
      snapshot: () =>
        new Promise<JobEvent[]>((resolve) => (resolveSnapshot = resolve)),
    });
    const received: SseMessageEvent[] = [];
    b.subscribeToJobEvents('batch-1', 'user-1').subscribe((e) =>
      received.push(e),
    );

    a.emit(paragraph(1));
    a.emit(paragraph(2));
    await flush();
    resolveSnapshot([paragraph(0), paragraph(1)]);
    await flush();
    a.emit(paragraph(3));
    await flush();

    expect(parsed(received).map((e) => e.result?.paragraphIndex)).toEqual([
      0, 1, 2, 3,
    ]);
  });

  it('opens one channel subscription per instance however many streams are open', async () => {
    b.subscribeToUserEvents('user-1').subscribe();
    b.subscribeToJobEvents('batch-1', 'user-1').subscribe();
    b.subscribeToJobEvents('batch-2', 'user-1').subscribe();
    await flush();

    expect(busB.subscriber.subscribeCalls).toBe(1);
  });

  it('ignores a malformed message on the channel', async () => {
    const received: SseMessageEvent[] = [];
    b.subscribeToUserEvents('user-1').subscribe((e) => received.push(e));

    broker.deliver(CHANNEL, 'not json');
    broker.deliver(CHANNEL, JSON.stringify({ origin: 'x', event: {} }));
    broker.deliver(
      CHANNEL,
      JSON.stringify({
        origin: 'x',
        event: {
          type: 'bogus',
          jobId: 'j',
          userId: 'user-1',
          jobType: 'story',
        },
      }),
    );
    await flush();

    expect(received).toEqual([]);
  });

  it('still delivers locally and warns once when publishing fails', async () => {
    const warn = jest
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation(() => undefined);
    broker.failPublish = true;
    const received: SseMessageEvent[] = [];
    a.subscribeToUserEvents('user-1').subscribe((e) => received.push(e));

    a.emitProgress('story-job', 'user-1', 'story', 10);
    a.emitProgress('story-job', 'user-1', 'story', 20);
    await flush();

    expect(received).toHaveLength(2);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('warns again after publishing recovers and then fails a second time', async () => {
    const warn = jest
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation(() => undefined);

    broker.failPublish = true;
    a.emitProgress('story-job', 'user-1', 'story', 10);
    await flush();
    broker.failPublish = false;
    a.emitProgress('story-job', 'user-1', 'story', 20);
    await flush();
    broker.failPublish = true;
    a.emitProgress('story-job', 'user-1', 'story', 30);
    await flush();

    expect(warn).toHaveBeenCalledTimes(2);
  });

  it('falls back to local events when the channel subscription fails', async () => {
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    broker = new FakeBroker();
    broker.failSubscribe = true;
    const lonely = instance().service;
    lonely.onModuleInit();
    await flush();
    const received: SseMessageEvent[] = [];
    lonely.subscribeToUserEvents('user-1').subscribe((e) => received.push(e));

    lonely.emitProgress('story-job', 'user-1', 'story', 10);
    await flush();

    expect(received).toHaveLength(1);
    await lonely.onModuleDestroy();
  });

  it('stops relaying to a stream once it unsubscribes', async () => {
    const received: SseMessageEvent[] = [];
    const subscription = b
      .subscribeToJobEvents('batch-1', 'user-1')
      .subscribe((e) => received.push(e));
    await flush();
    subscription.unsubscribe();

    a.emit(paragraph(0));
    await flush();

    expect(received).toEqual([]);
  });

  it('closes both connections and stops relaying on module destroy', async () => {
    const received: SseMessageEvent[] = [];
    b.subscribeToUserEvents('user-1').subscribe((e) => received.push(e));

    await b.onModuleDestroy();
    a.emitProgress('story-job', 'user-1', 'story', 10);
    await flush();

    expect(received).toEqual([]);
    expect(busB.subscriber.quitCalls).toBe(1);
    expect(busB.publisher.quitCalls).toBe(1);
    expect(busA.subscriber.quitCalls).toBe(0);
  });

  it('works as a local-only stream when no bus is configured', async () => {
    const local = new JobEventsService();
    local.onModuleInit();
    const received: SseMessageEvent[] = [];
    local.subscribeToUserEvents('user-1').subscribe((e) => received.push(e));

    local.emitProgress('story-job', 'user-1', 'story', 10);
    await local.onModuleDestroy();

    expect(received).toHaveLength(1);
  });
});
