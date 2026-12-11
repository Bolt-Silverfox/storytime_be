import { INestApplication, Logger } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { map, timer } from 'rxjs';
import request from 'supertest';
import { App } from 'supertest/types';
import { PrismaService } from '@/prisma/prisma.service';
import { AuthSessionGuard } from '@/shared/guards/auth.guard';
import { JobEventsService } from './services/job-events.service';
import { SseController } from './sse.controller';

describe('SseController when the session lookup fails', () => {
  let app: INestApplication<App>;
  const event = { id: 'evt-1', type: 'progress', data: '{"jobId":"job-1"}' };

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [SseController],
      providers: [
        {
          provide: JobEventsService,
          useValue: {
            subscribeToUserEvents: () => timer(50).pipe(map(() => event)),
            subscribeToJobEvents: () => timer(50).pipe(map(() => event)),
          },
        },
        {
          provide: PrismaService,
          useValue: {
            session: {
              count: () => Promise.reject(new Error('db down')),
            },
          },
        },
      ],
    })
      .overrideGuard(AuthSessionGuard)
      .useValue({
        canActivate: (ctx: {
          switchToHttp: () => { getRequest: () => Record<string, unknown> };
        }) => {
          ctx.switchToHttp().getRequest().authUserData = {
            userId: 'user-1',
            authSessionId: 'session-1',
          };
          return true;
        },
      })
      .compile();
    app = moduleRef.createNestApplication({ logger: false });
    await app.init();
  });

  afterAll(() => app.close());

  it.each(['/events/jobs', '/events/jobs/job-1'])(
    'sends %s an error event, withholds the job event and ends the stream',
    async (path) => {
      const logged = jest
        .spyOn(Logger.prototype, 'error')
        .mockImplementation(() => undefined);

      const res = await request(app.getHttpServer())
        .get(path)
        .timeout(2_000)
        .buffer(true)
        .parse((response, done) => {
          let body = '';
          response.setEncoding('utf8');
          response.on('data', (chunk: string) => (body += chunk));
          response.on('end', () => done(null, body));
        });

      expect(res.status).toBe(200);
      expect(res.body).toMatch(
        /^\nevent: error\nid: \d+\ndata: Internal server error\n\n$/,
      );
      logged.mockRestore();
    },
  );
});
