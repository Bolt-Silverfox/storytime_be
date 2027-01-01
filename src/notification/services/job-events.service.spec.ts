import {
  JobEvent,
  JobEventsService,
  JobEventType,
  REPLAY_SNAPSHOT_TIMEOUT_MS,
  SseMessageEvent,
} from './job-events.service';

const JOB = 'batch-1';
const USER = 'user-1';

const paragraph = (index: number, audioUrl = `https://audio/${index}`) =>
  ({
    type: JobEventType.PROGRESS,
    jobId: JOB,
    userId: USER,
    jobType: 'voice',
    result: { paragraphIndex: index, audioUrl },
    timestamp: new Date(),
  }) satisfies JobEvent;

const terminal = (
  type: JobEventType.COMPLETED | JobEventType.FAILED,
  error?: string,
) =>
  ({
    type,
    jobId: JOB,
    userId: USER,
    jobType: 'voice',
    error,
    timestamp: new Date(),
  }) satisfies JobEvent;

describe('JobEventsService.subscribeToJobEvents', () => {
  let service: JobEventsService;
  let received: string[];

  beforeEach(() => {
    service = new JobEventsService();
    received = [];
  });

  const label = (message: SseMessageEvent) => {
    const data = JSON.parse(message.data) as {
      type: string;
      error?: string;
      result?: { paragraphIndex?: number; storyId?: string };
    };
    return [
      data.type,
      data.result?.paragraphIndex ?? data.result?.storyId ?? data.error,
    ]
      .filter((part) => part !== undefined)
      .join(':');
  };

  const subscribe = () =>
    service
      .subscribeToJobEvents(JOB, USER)
      .subscribe((message) => received.push(label(message)));

  const settle = () => new Promise((resolve) => setImmediate(resolve));

  const pendingSnapshot = () => {
    let resolve!: (events: JobEvent[]) => void;
    const snapshot = new Promise<JobEvent[]>((r) => (resolve = r));
    service.registerReplaySource({ snapshot: () => snapshot });
    return resolve;
  };

  it('replays what finished before the client connected, then streams live', async () => {
    service.registerReplaySource({
      snapshot: () => Promise.resolve([paragraph(0), paragraph(1)]),
    });

    subscribe();
    await settle();
    service.emit(paragraph(2));
    service.emit(terminal(JobEventType.COMPLETED));

    expect(received).toEqual([
      'progress:0',
      'progress:1',
      'progress:2',
      'completed',
    ]);
  });

  it('asks for the snapshot on behalf of the subscriber', async () => {
    const snapshot = jest.fn().mockResolvedValue([]);
    service.registerReplaySource({ snapshot });

    subscribe();
    await settle();

    expect(snapshot).toHaveBeenCalledWith(JOB, USER);
  });

  it('sends a paragraph once when it is both live and in the snapshot', async () => {
    const resolve = pendingSnapshot();

    subscribe();
    service.emit(paragraph(1));
    resolve([paragraph(0), paragraph(1)]);
    await settle();
    service.emit(paragraph(0));

    expect(received).toEqual(['progress:1', 'progress:0']);
  });

  it('streams live paragraphs without waiting for the snapshot', () => {
    pendingSnapshot();

    subscribe();
    service.emit(paragraph(3));

    expect(received).toEqual(['progress:3']);
  });

  it('holds a live terminal event until the replayed paragraphs are out', async () => {
    const resolve = pendingSnapshot();

    subscribe();
    service.emit(terminal(JobEventType.COMPLETED));
    expect(received).toEqual([]);
    resolve([paragraph(0), terminal(JobEventType.COMPLETED)]);
    await settle();

    expect(received).toEqual(['progress:0', 'completed']);
  });

  it('delivers every story event immediately while the snapshot is stalled', () => {
    pendingSnapshot();

    subscribe();
    service.emitProgress(JOB, USER, 'story', 50);
    service.emitStoryCompleted(JOB, USER, 'story-1', 'Title');

    expect(received).toEqual(['progress', 'completed:story-1']);
  });

  it('falls back to live events when the snapshot fails', async () => {
    service.registerReplaySource({
      snapshot: () => Promise.reject(new Error('redis down')),
    });

    subscribe();
    service.emit(terminal(JobEventType.FAILED, 'boom'));
    await settle();
    service.emit(paragraph(0));

    expect(received).toEqual(['failed:boom', 'progress:0']);
  });

  it('releases a held terminal event once the snapshot times out', async () => {
    jest.useFakeTimers();
    try {
      pendingSnapshot();
      subscribe();
      service.emit(terminal(JobEventType.COMPLETED));

      await jest.advanceTimersByTimeAsync(REPLAY_SNAPSHOT_TIMEOUT_MS - 1);
      expect(received).toEqual([]);
      await jest.advanceTimersByTimeAsync(1);

      expect(received).toEqual(['completed']);
    } finally {
      jest.useRealTimers();
    }
  });

  it('streams live events when no replay source is registered', () => {
    subscribe();
    service.emit(terminal(JobEventType.COMPLETED));

    expect(received).toEqual(['completed']);
  });

  it('never lets progress fall below a value the client already received', async () => {
    const progress: unknown[] = [];
    service.registerReplaySource({
      snapshot: () => Promise.resolve([{ ...paragraph(0), progress: 80 }]),
    });
    service.subscribeToJobEvents(JOB, USER).subscribe(({ data }) => {
      progress.push((JSON.parse(data) as { progress?: number }).progress);
    });
    await settle();

    service.emit({ ...paragraph(1), progress: 40 });
    service.emit({ ...paragraph(2), progress: 90 });

    expect(progress).toEqual([80, 80, 90]);
  });

  it("never delivers another user's or another job's events", async () => {
    service.registerReplaySource({ snapshot: () => Promise.resolve([]) });

    subscribe();
    await settle();
    service.emit({ ...paragraph(0), userId: 'user-2' });
    service.emit({ ...paragraph(1), jobId: 'batch-2' });

    expect(received).toEqual([]);
  });

  it('stops listening and delivers nothing after the client disconnects', async () => {
    const resolve = pendingSnapshot();

    subscribe().unsubscribe();
    expect(service['eventSubject'].observed).toBe(false);
    service.emit(paragraph(1));
    resolve([paragraph(0)]);
    await settle();

    expect(received).toEqual([]);
  });
});
