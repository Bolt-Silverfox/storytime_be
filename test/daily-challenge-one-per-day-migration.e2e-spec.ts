import { readFileSync } from 'fs';
import { join } from 'path';
import { PrismaClient } from '@prisma/client';
import { createMigratedDatabase } from '@/shared/testing/throwaway-database';

const NAME = '20261224000001_daily_challenge_one_per_day';
const INDEX = 'daily_challenges_one_active_per_day_key';
const SQL = readFileSync(
  join(__dirname, '../prisma/migrations', NAME, 'migration.sql'),
  'utf8',
);

const describeDb = process.env.DATABASE_URL ? describe : describe.skip;

describeDb('one daily challenge per day migration (real Postgres)', () => {
  let database: Awaited<ReturnType<typeof createMigratedDatabase>>;
  let prisma: PrismaClient;
  let storyId: string;
  let migrationDay: Date;

  const readMigrationDay = async () => {
    const [{ day }] = await prisma.$queryRaw<{ day: Date }[]>`
      SELECT ("started_at" AT TIME ZONE 'UTC')::date AS day
      FROM "_prisma_migrations"
      WHERE "migration_name" = ${NAME} AND "finished_at" IS NOT NULL`;
    return day;
  };

  beforeAll(async () => {
    database = await createMigratedDatabase('dc_migration');
    prisma = new PrismaClient({ datasourceUrl: database.url });
    migrationDay = await readMigrationDay();
    storyId = (
      await prisma.story.create({
        data: {
          title: 't',
          description: 'd',
          language: 'english',
          coverImageUrl: 'c',
          audioUrl: '',
          isInteractive: false,
          ageMin: 1,
          ageMax: 3,
          textContent: 't',
        },
      })
    ).id;
  }, 300_000);

  afterEach(() => prisma.dailyChallenge.deleteMany());

  afterAll(async () => {
    await prisma?.$disconnect();
    await database?.drop();
  });

  const create = (daysAhead: number, hour = 0, isDeleted = false) => {
    return prisma.dailyChallenge.create({
      data: {
        storyId,
        challengeDate: new Date(
          migrationDay.getTime() + (daysAhead * 24 + hour) * 3_600_000,
        ),
        wordOfTheDay: 'w',
        meaning: 'm',
        isDeleted,
      },
    });
  };

  const indexExists = async () =>
    (
      await prisma.$queryRaw<
        unknown[]
      >`SELECT 1 FROM pg_indexes WHERE indexname = ${INDEX}`
    ).length === 1;

  const failureOf = (run: () => unknown) => {
    try {
      run();
    } catch (error) {
      const { stdout, stderr } = error as { stdout: string; stderr: string };
      return stdout + stderr;
    }
    throw new Error('expected the command to fail');
  };

  it.each([1, 2])(
    'allows one active challenge, at any time of day, %i day(s) after the UTC day it ran',
    async (daysAhead) => {
      await create(daysAhead);

      await expect(create(daysAhead, 15)).rejects.toMatchObject({
        code: 'P2002',
      });
      await expect(create(daysAhead, 15, true)).resolves.toBeDefined();
      await expect(create(daysAhead + 1)).resolves.toBeDefined();
    },
  );

  it.each([-1, 0])(
    'leaves the day at offset %i free to hold several challenges',
    async (daysAhead) => {
      await create(daysAhead);

      await expect(create(daysAhead)).resolves.toBeDefined();
    },
  );

  it('can be rolled back and re-applied as documented, including after the duplicate guard stops it', async () => {
    const rollback = SQL.split('\n')
      .filter((line) => line.startsWith('-- ROLLBACK SQL: '))
      .map((line) => line.slice('-- ROLLBACK SQL: '.length));
    for (const statement of rollback) {
      await prisma.$executeRawUnsafe(statement);
    }
    expect(await indexExists()).toBe(false);
    [{ day: migrationDay }] = await prisma.$queryRaw<{ day: Date }[]>`
      SELECT (now() AT TIME ZONE 'UTC')::date AS day`;
    await create(0);
    await create(0, 15);
    await create(1);
    const extra = await create(1, 15);

    expect(failureOf(() => database.migrate('deploy'))).toMatch(
      /more than one active challenge/,
    );
    expect(await indexExists()).toBe(false);

    await prisma.dailyChallenge.update({
      where: { id: extra.id },
      data: { isDeleted: true },
    });
    database.migrate('resolve', '--rolled-back', NAME);
    database.migrate('deploy');
    expect(await indexExists()).toBe(true);
    expect(await prisma.dailyChallenge.count()).toBe(4);
    migrationDay = await readMigrationDay();
  }, 300_000);
});
