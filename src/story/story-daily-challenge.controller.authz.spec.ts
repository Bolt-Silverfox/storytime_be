import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { StoryDailyChallengeController } from './story-daily-challenge.controller';
import { StoryService } from './story.service';
import { KidOwnershipService } from './services/kid-ownership.service';
import {
  ALICE_KID,
  bearer,
  createAuthzApp,
  Who,
} from '@/shared/testing/authz-harness';

const STORY_ID = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
const CHALLENGE_ID = 'ffffffff-ffff-4fff-8fff-ffffffffffff';

describe('StoryDailyChallengeController authorization', () => {
  let app: INestApplication;
  const story = {
    setDailyChallenge: jest.fn(),
    assignDailyChallenge: jest.fn(),
    assignDailyChallengeToAllKids: jest.fn(),
    getAssignmentsForKid: jest.fn(),
    getTodaysDailyChallengeAssignment: jest.fn(),
    getWeeklyDailyChallengeAssignments: jest.fn(),
    getAssignmentById: jest.fn(),
    completeDailyChallenge: jest.fn(),
  };
  const kidOwnership = { getOwnedKidOrThrow: jest.fn() };

  beforeEach(async () => {
    jest.clearAllMocks();
    for (const fn of Object.values(story)) fn.mockResolvedValue({ id: 'x' });
    kidOwnership.getOwnedKidOrThrow.mockResolvedValue({ id: ALICE_KID });
    app = await createAuthzApp(
      [StoryDailyChallengeController],
      [
        { provide: StoryService, useValue: story },
        { provide: KidOwnershipService, useValue: kidOwnership },
      ],
    );
  });

  afterEach(() => app.close());

  const server = () => app.getHttpServer() as Parameters<typeof request>[0];

  const adminRoutes: [string, object, keyof typeof story, number][] = [
    [
      '/stories/daily-challenge',
      {
        storyId: STORY_ID,
        challengeDate: '2026-12-23',
        wordOfTheDay: 'brave',
        meaning: 'ready to face danger',
      },
      'setDailyChallenge',
      201,
    ],
    [
      '/stories/daily-challenge/assign',
      { kidId: ALICE_KID, challengeId: CHALLENGE_ID },
      'assignDailyChallenge',
      201,
    ],
    [
      '/stories/daily-challenge/assign-all',
      {},
      'assignDailyChallengeToAllKids',
      201,
    ],
  ];

  const post = (url: string, body: object, who: Who) =>
    request(server()).post(url).set('Authorization', bearer(who)).send(body);

  it.each(adminRoutes)(
    'POST %s: signed-in parent gets 403 and nothing runs',
    async (url, body, method) => {
      await post(url, body, 'alice').expect(403);
      expect(story[method]).not.toHaveBeenCalled();
    },
  );

  it.each(adminRoutes)(
    'POST %s: anonymous gets 401',
    async (url, body, method) => {
      await request(server()).post(url).send(body).expect(401);
      expect(story[method]).not.toHaveBeenCalled();
    },
  );

  it.each(adminRoutes)(
    'POST %s: admin is allowed',
    async (url, body, method, status) => {
      await post(url, body, 'admin').expect(status);
      expect(story[method]).toHaveBeenCalledTimes(1);
    },
  );

  it.each([
    ['/stories/daily-challenge/today?kidId=' + ALICE_KID],
    ['/stories/daily-challenge/kid/' + ALICE_KID],
    [
      '/stories/daily-challenge/kid/' +
        ALICE_KID +
        '/week?weekStart=2026-12-20',
    ],
  ])('GET %s stays open to the owning parent', async (url) => {
    await request(server())
      .get(url)
      .set('Authorization', bearer('alice'))
      .expect(200);
  });

  it('POST /stories/daily-challenge/complete stays open to the owning parent', async () => {
    story.getAssignmentById.mockResolvedValue({ id: 'a1', kidId: ALICE_KID });
    await post(
      '/stories/daily-challenge/complete',
      { assignmentId: 'a1' },
      'alice',
    ).expect(201);
    expect(story.completeDailyChallenge).toHaveBeenCalledTimes(1);
  });

  it('passes the week start to the service as UTC midnight', async () => {
    await request(server())
      .get(
        `/stories/daily-challenge/kid/${ALICE_KID}/week?weekStart=2026-12-20`,
      )
      .set('Authorization', bearer('alice'))
      .expect(200);
    expect(story.getWeeklyDailyChallengeAssignments).toHaveBeenCalledWith(
      ALICE_KID,
      new Date('2026-12-20T00:00:00.000Z'),
    );
  });

  describe('assign-all outcome', () => {
    it('answers with the unchanged success body when every kid was assigned', async () => {
      story.assignDailyChallengeToAllKids.mockResolvedValue({
        assigned: 2,
        failed: 0,
      });
      const res = await post(
        '/stories/daily-challenge/assign-all',
        {},
        'admin',
      );
      expect(res.status).toBe(201);
      expect(res.body).toEqual({
        message: 'Daily challenges assigned to all kids.',
      });
    });

    it('answers 500 with the counts when any kid failed', async () => {
      story.assignDailyChallengeToAllKids.mockResolvedValue({
        assigned: 1,
        failed: 2,
      });
      const res = await post(
        '/stories/daily-challenge/assign-all',
        {},
        'admin',
      );
      expect(res.status).toBe(500);
      expect(JSON.stringify(res.body)).toContain('failed for 2 kids');
    });
  });
});
