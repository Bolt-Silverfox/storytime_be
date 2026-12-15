import { MessageEvent } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { PrismaClient } from '@prisma/client';
import { Observable } from 'rxjs';
import { PrismaService } from '@/prisma/prisma.service';
import { SessionRevokedError } from '@/prisma/live-session';
import {
  AuthSessionGuard,
  AuthenticatedRequest,
} from '@/shared/guards/auth.guard';
import { JobEventsService, JobEventType } from './services/job-events.service';
import { SseController } from './sse.controller';

const describeDb = process.env.DATABASE_URL ? describe : describe.skip;

describeDb('job event streams and the session (real Postgres)', () => {
  const raw = new PrismaClient();
  const tag = `sse_${Date.now()}`;
  let n = 0;
  let prisma: PrismaService;
  let jobEvents: JobEventsService;
  let controller: SseController;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [SseController],
      providers: [JobEventsService, PrismaService],
    })
      .overrideGuard(AuthSessionGuard)
      .useValue({ canActivate: () => true })
      .compile();
    prisma = moduleRef.get(PrismaService);
    jobEvents = moduleRef.get(JobEventsService);
    controller = moduleRef.get(SseController);
  });

  afterAll(async () => {
    await raw.user.deleteMany({ where: { email: { startsWith: tag } } });
    await prisma.$disconnect();
    await raw.$disconnect();
  });

  const signedIn = async () => {
    const email = `${tag}_${n++}@example.com`;
    const user = await raw.user.create({ data: { email, passwordHash: 'x' } });
    const session = await raw.session.create({
      data: {
        userId: user.id,
        token: `${email}_token`,
        expiresAt: new Date(Date.now() + 60_000),
      },
    });
    const req = {
      authUserData: { userId: user.id, authSessionId: session.id },
    } as unknown as AuthenticatedRequest;
    return { userId: user.id, sessionId: session.id, req };
  };

  const watch = (stream$: Observable<MessageEvent>) => {
    const received: MessageEvent[] = [];
    let error: unknown;
    let ended = false;
    const done = new Promise<void>((resolve) => {
      const subscription = stream$.subscribe({
        next: (event) => received.push(event),
        error: (e: unknown) => {
          error = e;
          ended = true;
          resolve();
        },
        complete: () => {
          ended = true;
          resolve();
        },
      });
      setTimeout(() => {
        subscription.unsubscribe();
        resolve();
      }, 2_000);
    });
    return {
      received,
      done,
      error: () => error,
      ended: () => ended,
    };
  };

  const untilReceived = async (received: MessageEvent[], count: number) => {
    const deadline = Date.now() + 2_000;
    while (received.length < count && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  };

  it.each([
    [
      'all job events',
      (c: SseController, req: AuthenticatedRequest) => c.subscribeToJobs(req),
    ],
    [
      'one job',
      (c: SseController, req: AuthenticatedRequest, job: string) =>
        c.subscribeToJob(req, job),
    ],
  ])(
    'ends the %s stream with session revoked once the session is gone',
    async (_label, open) => {
      const { userId, sessionId, req } = await signedIn();
      const job = `${tag}_job_${n}`;
      const stream = watch(open(controller, req, job));

      jobEvents.emitProgress(job, userId, 'story', 10, 'before');
      await untilReceived(stream.received, 1);
      await raw.session.delete({ where: { id: sessionId } });
      jobEvents.emitProgress(job, userId, 'story', 50, 'after');
      await stream.done;

      expect(stream.received.map((e) => e.data)).toEqual([
        expect.stringContaining('before'),
      ]);
      expect(stream.error()).toBeInstanceOf(SessionRevokedError);
    },
  );

  it.each([JobEventType.COMPLETED, JobEventType.FAILED])(
    'ends a live single-job stream right after its %s event',
    async (type) => {
      const { userId, req } = await signedIn();
      const job = `${tag}_done_${n}`;
      const stream = watch(controller.subscribeToJob(req, job));

      jobEvents.emit({
        type,
        jobId: job,
        userId,
        jobType: 'story',
        timestamp: new Date(),
      });
      await stream.done;

      expect(stream.ended()).toBe(true);
      expect(stream.error()).toBeUndefined();
      expect(stream.received.map((e) => e.type)).toEqual([type]);
    },
  );
});
