import { randomUUID } from 'crypto';
import { PrismaService } from '@/prisma/prisma.service';
import { PrismaStoryRepository } from './prisma-story.repository';

const RUNS = 5;

describe('PrismaStoryRepository daily challenge find-or-create (integration)', () => {
  let prisma: PrismaService;
  let repo: PrismaStoryRepository;
  let userId: string;
  let kidId: string;
  let storyId: string;
  const today = new Date();
  today.setHours(0, 0, 0, 0);

  beforeAll(async () => {
    prisma = new PrismaService();
    await prisma.$connect();
    repo = new PrismaStoryRepository(prisma);
  });

  beforeEach(async () => {
    userId = '';
    kidId = '';
    storyId = '';
    const user = await prisma.user.create({
      data: { email: `dc-int-${randomUUID()}@example.com`, passwordHash: 'x' },
    });
    userId = user.id;
    kidId = (await prisma.kid.create({ data: { parentId: userId, name: 'K' } }))
      .id;
    storyId = (
      await prisma.story.create({
        data: {
          title: 'dc-int',
          description: 'd',
          language: 'english',
          coverImageUrl: 'c',
          audioUrl: '',
          isInteractive: false,
          ageMin: 3,
          ageMax: 8,
          textContent: 't',
        },
      })
    ).id;
  });

  afterEach(async () => {
    if (kidId) {
      await prisma.dailyChallengeAssignment.deleteMany({ where: { kidId } });
    }
    if (storyId) {
      await prisma.dailyChallenge.deleteMany({ where: { storyId } });
      await prisma.story.deleteMany({ where: { id: storyId } });
    }
    if (userId) await prisma.user.deleteMany({ where: { id: userId } });
  });

  afterAll(() => prisma.$disconnect());

  it('concurrent runs create one challenge per story and day', async () => {
    const results = await Promise.all(
      Array.from({ length: RUNS }, () =>
        repo.findOrCreateDailyChallenge(storyId, today, {
          wordOfTheDay: 'dc-int',
          meaning: 'd',
        }),
      ),
    );

    expect(new Set(results.map((c) => c.id)).size).toBe(1);
    expect(await prisma.dailyChallenge.count({ where: { storyId } })).toBe(1);
  });

  it('returns the existing challenge instead of creating another', async () => {
    const first = await repo.findOrCreateDailyChallenge(storyId, today, {
      wordOfTheDay: 'dc-int',
      meaning: 'd',
    });
    const again = await repo.findOrCreateDailyChallenge(storyId, today, {
      wordOfTheDay: 'other',
      meaning: 'other',
    });

    expect(again.id).toBe(first.id);
    expect(again.wordOfTheDay).toBe('dc-int');
  });

  it('concurrent runs create one assignment per kid and challenge', async () => {
    const challenge = await repo.findOrCreateDailyChallenge(storyId, today, {
      wordOfTheDay: 'dc-int',
      meaning: 'd',
    });

    const results = await Promise.all(
      Array.from({ length: RUNS }, () =>
        repo.findOrCreateDailyChallengeAssignment(kidId, challenge.id),
      ),
    );

    expect(results.filter((r) => r.created)).toHaveLength(1);
    expect(new Set(results.map((r) => r.assignment.id)).size).toBe(1);
    expect(
      await prisma.dailyChallengeAssignment.count({
        where: { kidId, challengeId: challenge.id },
      }),
    ).toBe(1);
  });
});
