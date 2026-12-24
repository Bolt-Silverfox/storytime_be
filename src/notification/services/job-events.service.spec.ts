import {
  JobEvent,
  JobEventType,
  JobEventsService,
  REPLAY_SNAPSHOT_TIMEOUT_MS,
  SseMessageEvent,
} from './job-events.service';

const JOB = 'batch-1';
const USER = 'user-1';

const paragraph = (index: number, userId = USER): JobEvent => ({
  type: JobEventType.PROGRESS,
  jobId: JOB,
  userId,
  jobType: 'voice',
  progress: 50,
  result: { paragraphIndex: index, audioUrl: `https://audio/${index}` },
  timestamp: new Date(),
});

const completed = (): JobEvent => ({
  type: JobEventType.COMPLETED,
  jobId: JOB,
  userId: USER,
  jobType: 'voice',
  progress: 100,
  result: { totalParagraphs: 3, completedParagraphs: 3, failedParagraphs: 0 },
  timestamp: new Date(),
});

const failed = (): JobEvent => ({
  type: JobEventType.FAILED,
  jobId: JOB,
  userId: USER,
  jobType: 'voice',
  error: 'All 2 paragraphs failed to synthesize',
  timestamp: new Date(),
});

const deferred = <T>() => {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

const flush = () => new Promise((resolve) => setImmediate(resolve));

const collect = (service: JobEventsService, userId = USER) => {
  const received: SseMessageEvent[] = [];
  const subscription = service
    .subscribeToJobEvents(JOB, userId)
    .subscribe((event) => received.push(event));
  const summary = () =>
    received.map((event) => {
      const data = JSON.parse(event.data) as {
        type: JobEventType;
        result?: { paragraphIndex?: number };
      };
      return data.type === JobEventType.PROGRESS
        ? `p${data.result?.paragraphIndex}`
        : data.type;
    });
  return { received, summary, subscription };
};

describe('JobEventsService.subscribeToJobEvents replay', () => {
  let service: JobEventsService;

  beforeEach(() => {
    service = new JobEventsService();
  });

  it('streams live events only when no replay source is registered', async () => {
    const { summary } = collect(service);
    await flush();

    service.emit(paragraph(0));

    expect(summary()).toEqual(['p0']);
  });

  it('replays paragraphs completed before the subscription, then streams live ones', async () => {
    service.registerReplaySource({
      snapshot: jest.fn().mockResolvedValue([paragraph(0), paragraph(1)]),
    });

    const { summary } = collect(service);
    await flush();
    service.emit(paragraph(2));

    expect(summary()).toEqual(['p0', 'p1', 'p2']);
  });

  it('never lets a subscriber see progress fall below a value it already received', async () => {
    service.registerReplaySource({
      snapshot: jest
        .fn()
        .mockResolvedValue([{ ...paragraph(0), progress: 99 }]),
    });

    const { received } = collect(service);
    await flush();
    service.emit({ ...paragraph(4), progress: 83 });
    service.emit({ ...paragraph(5), progress: 100 });

    const progress = received.map(
      (event) => (JSON.parse(event.data) as { progress?: number }).progress,
    );
    expect(progress).toEqual([99, 99, 100]);
  });

  it('keeps replayed events in the same SSE shape as live ones', async () => {
    service.registerReplaySource({
      snapshot: jest.fn().mockResolvedValue([paragraph(0)]),
    });

    const { received } = collect(service);
    await flush();

    expect(received).toHaveLength(1);
    expect(received[0].type).toBe(JobEventType.PROGRESS);
    expect(JSON.parse(received[0].data)).toEqual({
      type: JobEventType.PROGRESS,
      jobId: JOB,
      jobType: 'voice',
      progress: 50,
      result: { paragraphIndex: 0, audioUrl: 'https://audio/0' },
      timestamp: expect.any(String),
    });
  });

  it('asks the replay source for the subscribing user so it can enforce ownership', async () => {
    const snapshot = jest.fn().mockResolvedValue(null);
    service.registerReplaySource({ snapshot });

    collect(service, 'someone-else');
    await flush();

    expect(snapshot).toHaveBeenCalledWith(JOB, 'someone-else');
  });

  it('delivers nothing from another user even while replaying', async () => {
    service.registerReplaySource({
      snapshot: jest.fn().mockResolvedValue(null),
    });

    const { summary } = collect(service, 'intruder');
    await flush();
    service.emit(paragraph(0));

    expect(summary()).toEqual([]);
  });

  it('buffers live events raised while the snapshot loads and drops ones the snapshot already holds', async () => {
    const pending = deferred<JobEvent[]>();
    service.registerReplaySource({ snapshot: () => pending.promise });

    const { summary } = collect(service);
    service.emit(paragraph(1));
    service.emit(paragraph(2));
    pending.resolve([paragraph(0), paragraph(1)]);
    await flush();
    service.emit(paragraph(3));
    service.emit(paragraph(2));

    expect(summary()).toEqual(['p0', 'p1', 'p2', 'p3']);
  });

  it('replays a finished batch as its paragraphs followed by one terminal event', async () => {
    service.registerReplaySource({
      snapshot: jest
        .fn()
        .mockResolvedValue([paragraph(0), paragraph(1), completed()]),
    });

    const { summary } = collect(service);
    await flush();
    service.emit(completed());

    expect(summary()).toEqual(['p0', 'p1', 'completed']);
  });

  it('puts buffered paragraphs the snapshot missed before the replayed terminal event', async () => {
    const pending = deferred<JobEvent[]>();
    service.registerReplaySource({ snapshot: () => pending.promise });

    const { summary } = collect(service);
    service.emit(paragraph(2));
    service.emit(completed());
    pending.resolve([paragraph(0), completed()]);
    await flush();

    expect(summary()).toEqual(['p0', 'p2', 'completed']);
  });

  it('forwards a live terminal event that arrived while the snapshot loaded', async () => {
    const pending = deferred<JobEvent[]>();
    service.registerReplaySource({ snapshot: () => pending.promise });

    const { summary } = collect(service);
    service.emit(paragraph(1));
    service.emit(failed());
    pending.resolve([paragraph(0)]);
    await flush();

    expect(summary()).toEqual(['p0', 'p1', 'failed']);
  });

  it('falls back to live events when the snapshot cannot be read', async () => {
    const pending = deferred<JobEvent[]>();
    service.registerReplaySource({ snapshot: () => pending.promise });

    const { summary } = collect(service);
    service.emit(paragraph(0));
    pending.reject(new Error('redis down'));
    await flush();
    service.emit(paragraph(1));

    expect(summary()).toEqual(['p0', 'p1']);
  });

  it('gives up on a snapshot that never answers and streams the buffered live events', async () => {
    jest.useFakeTimers({ doNotFake: ['setImmediate'] });
    try {
      service.registerReplaySource({ snapshot: () => new Promise(() => {}) });

      const { summary } = collect(service);
      service.emit(paragraph(0));
      jest.advanceTimersByTime(REPLAY_SNAPSHOT_TIMEOUT_MS);
      await flush();
      service.emit(paragraph(1));

      expect(summary()).toEqual(['p0', 'p1']);
    } finally {
      jest.useRealTimers();
    }
  });

  it('stops listening once the subscriber unsubscribes during replay', async () => {
    const pending = deferred<JobEvent[]>();
    service.registerReplaySource({ snapshot: () => pending.promise });

    const { summary, subscription } = collect(service);
    subscription.unsubscribe();
    pending.resolve([paragraph(0)]);
    await flush();
    service.emit(paragraph(1));

    expect(summary()).toEqual([]);
  });
});
