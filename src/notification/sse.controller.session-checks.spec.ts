import { MessageEvent } from '@nestjs/common';
import { Subject } from 'rxjs';
import { SessionRevokedError } from '@/prisma/live-session';
import { AuthenticatedRequest } from '@/shared/guards/auth.guard';
import { JobEventType, SseMessageEvent } from './services/job-events.service';
import { SseController } from './sse.controller';

const req = {
  authUserData: { userId: 'user-1', authSessionId: 'session-1' },
} as unknown as AuthenticatedRequest;

const progress = (index: number): SseMessageEvent => ({
  data: JSON.stringify({ paragraphIndex: index }),
  id: `p${index}`,
  type: JobEventType.PROGRESS,
});

const flush = () => new Promise((resolve) => setImmediate(resolve));

describe('SseController session checks on a single-job stream', () => {
  let events$: Subject<SseMessageEvent>;
  let sessionLive: boolean;
  let count: jest.Mock;
  let controller: SseController;
  const open$: Array<{ unsubscribe: () => void }> = [];

  beforeEach(() => {
    events$ = new Subject<SseMessageEvent>();
    sessionLive = true;
    count = jest.fn(() => Promise.resolve(sessionLive ? 1 : 0));
    controller = new SseController(
      { subscribeToJobEvents: () => events$ } as never,
      { session: { count } } as never,
    );
  });

  afterEach(() => open$.splice(0).forEach((s) => s.unsubscribe()));

  const open = () => {
    const received: MessageEvent[] = [];
    let error: unknown;
    const subscription = controller.subscribeToJob(req, 'job-1').subscribe({
      next: (event) => received.push(event),
      error: (e: unknown) => (error = e),
    });
    open$.push(subscription);
    return { received, error: () => error, subscription };
  };

  it('checks the session a bounded number of times for a burst of replayed events, delivering all of them in order', async () => {
    const stream = open();

    for (let i = 0; i < 30; i++) events$.next(progress(i));
    events$.next({ data: '{}', id: 'done', type: JobEventType.COMPLETED });
    await flush();

    expect(stream.received.map((e) => e.id)).toEqual([
      ...Array.from({ length: 30 }, (_, i) => `p${i}`),
      'done',
    ]);
    expect(count).toHaveBeenCalledTimes(1);
  });

  it('withholds an event raised after the session ended and ends the stream as revoked', async () => {
    const stream = open();
    events$.next(progress(0));
    await flush();

    sessionLive = false;
    events$.next(progress(1));
    await flush();

    expect(stream.received.map((e) => e.id)).toEqual(['p0']);
    expect(stream.error()).toBeInstanceOf(SessionRevokedError);
  });

  it('withholds an event that arrived during an earlier check when the session ends in the meantime', async () => {
    let answerFirstCheck!: (live: number) => void;
    count.mockImplementationOnce(
      () => new Promise<number>((resolve) => (answerFirstCheck = resolve)),
    );
    const stream = open();
    events$.next(progress(0));
    await flush();

    sessionLive = false;
    events$.next(progress(1));
    answerFirstCheck(1);
    await flush();

    expect(stream.received.map((e) => e.id)).toEqual(['p0']);
    expect(stream.error()).toBeInstanceOf(SessionRevokedError);
    expect(count).toHaveBeenCalledTimes(2);
  });

  it('withholds a whole burst when the session ended before it arrived', async () => {
    sessionLive = false;
    const stream = open();

    for (let i = 0; i < 5; i++) events$.next(progress(i));
    await flush();

    expect(stream.received).toEqual([]);
    expect(stream.error()).toBeInstanceOf(SessionRevokedError);
  });
});
