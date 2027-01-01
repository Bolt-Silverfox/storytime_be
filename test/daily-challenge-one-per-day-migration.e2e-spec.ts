import { readFileSync } from 'fs';
import { join } from 'path';
import { PrismaClient } from '@prisma/client';

const MIGRATION = join(
  __dirname,
  '../prisma/migrations/20261224000001_daily_challenge_one_per_day/migration.sql',
);
const INDEX = 'daily_challenges_one_active_per_day_key';

const describeDb = process.env.DATABASE_URL ? describe : describe.skip;

describeDb('daily challenge one-per-day migration (real Postgres)', () => {
  const prisma = new PrismaClient();
  const schema = `mig_dc_${Date.now()}`;
  const q = (table: string) => `"${schema}"."${table}"`;
  const source = readFileSync(MIGRATION, 'utf8');

  const qualify = (sql: string) =>
    ['daily_challenge_assignments', 'daily_challenges', 'stories'].reduce(
      (out, table) => out.replace(new RegExp(`"${table}"`, 'g'), q(table)),
      sql,
    );

  const migrate = () =>
    prisma.$executeRawUnsafe(
      qualify(
        source
          .split('\n')
          .filter((l) => !l.trim().startsWith('--'))
          .join('\n'),
      ),
    );

  const rollback = async () => {
    const statements = source
      .split('\n')
      .filter((l) => l.startsWith('-- ROLLBACK SQL: '))
      .map((l) =>
        qualify(l.slice('-- ROLLBACK SQL: '.length)).replace(
          `"${INDEX}"`,
          `"${schema}"."${INDEX}"`,
        ),
      );
    for (const stmt of statements) await prisma.$executeRawUnsafe(stmt);
  };

  let today: string;
  let yesterday: string;
  let tomorrow: string;

  const challenge = (id: string, storyId: string, at: string) =>
    prisma.$executeRawUnsafe(
      `INSERT INTO ${q('daily_challenges')} ("id","storyId","challengeDate","wordOfTheDay","meaning")
       VALUES ('${id}','${storyId}','${at}','w-${storyId}','m')`,
    );

  type Row = Record<string, unknown>;
  const snapshot = async () => [
    await prisma.$queryRawUnsafe<Row[]>(
      `SELECT "id","storyId","challengeDate","isDeleted" FROM ${q('daily_challenges')} ORDER BY "id"`,
    ),
    await prisma.$queryRawUnsafe<Row[]>(
      `SELECT "id","kidId","challengeId","completed","isDeleted" FROM ${q('daily_challenge_assignments')} ORDER BY "id"`,
    ),
  ];

  const indexExists = async () =>
    (
      await prisma.$queryRawUnsafe<{ n: bigint }[]>(
        `SELECT count(*) AS n FROM pg_indexes WHERE schemaname = '${schema}' AND indexname = '${INDEX}'`,
      )
    )[0].n === 1n;

  beforeAll(async () => {
    const [row] = await prisma.$queryRawUnsafe<
      { today: string; yesterday: string; tomorrow: string }[]
    >(
      `SELECT to_char(d, 'YYYY-MM-DD') AS today,
              to_char(d - 1, 'YYYY-MM-DD') AS yesterday,
              to_char(d + 1, 'YYYY-MM-DD') AS tomorrow
       FROM (SELECT (now() AT TIME ZONE 'UTC')::date AS d) AS t`,
    );
    ({ today, yesterday, tomorrow } = row);
  });

  beforeEach(async () => {
    await prisma.$executeRawUnsafe(`CREATE SCHEMA "${schema}"`);
    await prisma.$executeRawUnsafe(
      `CREATE TABLE ${q('daily_challenges')} (
         "id" TEXT PRIMARY KEY, "storyId" TEXT NOT NULL,
         "challengeDate" TIMESTAMP(3) NOT NULL,
         "wordOfTheDay" TEXT NOT NULL, "meaning" TEXT NOT NULL,
         "isDeleted" BOOLEAN NOT NULL DEFAULT false, "deletedAt" TIMESTAMP(3))`,
    );
    await prisma.$executeRawUnsafe(
      `CREATE TABLE ${q('daily_challenge_assignments')} (
         "id" TEXT PRIMARY KEY, "kidId" TEXT NOT NULL, "challengeId" TEXT NOT NULL,
         "completed" BOOLEAN NOT NULL DEFAULT false, "completedAt" TIMESTAMP(3),
         "assignedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
         "isDeleted" BOOLEAN NOT NULL DEFAULT false, "deletedAt" TIMESTAMP(3))`,
    );
    await challenge('past-1', 's-owl', `${yesterday} 00:00:00`);
    await challenge('past-2', 's-fox', `${yesterday} 00:00:00`);
    await challenge('today-1', 's-owl', `${today} 00:00:00`);
    await challenge('today-2', 's-fox', `${today} 00:00:00`);
    await prisma.$executeRawUnsafe(
      `INSERT INTO ${q('daily_challenge_assignments')}
         ("id","kidId","challengeId","completed","completedAt") VALUES
         ('a-past-1','kidA','past-1',false,NULL),
         ('a-past-2','kidB','past-2',true,'${yesterday} 09:00:00'),
         ('a-today-1','kidA','today-1',false,NULL),
         ('a-today-2','kidB','today-2',true,'${today} 08:00:00')`,
    );
  });

  afterEach(async () => {
    await prisma.$executeRawUnsafe(`DROP SCHEMA "${schema}" CASCADE`);
  });

  afterAll(() => prisma.$disconnect());

  it('leaves past and current days exactly as they were', async () => {
    const before = await snapshot();
    await migrate();
    expect(await snapshot()).toEqual(before);
  });

  it('keeps a past completed assignment on the story it was completed on', async () => {
    await migrate();
    const [row] = await prisma.$queryRawUnsafe<
      { storyId: string; completed: boolean; isDeleted: boolean }[]
    >(
      `SELECT c."storyId", a."completed", a."isDeleted"
       FROM ${q('daily_challenge_assignments')} a
       JOIN ${q('daily_challenges')} c ON c."id" = a."challengeId"
       WHERE a."id" = 'a-past-2'`,
    );
    expect(row).toEqual({
      storyId: 's-fox',
      completed: true,
      isDeleted: false,
    });
  });

  it('allows one active challenge per UTC day from tomorrow on, at any time of day', async () => {
    await migrate();

    await expect(
      challenge('tomorrow-1', 's-owl', `${tomorrow} 00:00:00`),
    ).resolves.toBe(1);
    await expect(
      challenge('tomorrow-2', 's-fox', `${tomorrow} 15:30:00`),
    ).rejects.toThrow(/23505/);
    await expect(
      prisma.$executeRawUnsafe(
        `INSERT INTO ${q('daily_challenges')} ("id","storyId","challengeDate","wordOfTheDay","meaning","isDeleted")
         VALUES ('tomorrow-3','s-fox','${tomorrow} 15:30:00','w','m',true)`,
      ),
    ).resolves.toBe(1);
  });

  it('stops without an index when a future day already has two active challenges', async () => {
    await challenge('tomorrow-1', 's-owl', `${tomorrow} 00:00:00`);
    await challenge('tomorrow-2', 's-fox', `${tomorrow} 15:30:00`);
    const before = await snapshot();

    await expect(migrate()).rejects.toThrow(/more than one active challenge/);

    expect(await indexExists()).toBe(false);
    expect(await snapshot()).toEqual(before);
  });

  it('is safe to run twice', async () => {
    await migrate();
    await migrate();
    expect(await indexExists()).toBe(true);
  });

  it('documented rollback removes the index and nothing else', async () => {
    const before = await snapshot();
    await migrate();
    await rollback();

    expect(await indexExists()).toBe(false);
    expect(await snapshot()).toEqual(before);
    await expect(
      challenge('tomorrow-1', 's-owl', `${tomorrow} 00:00:00`),
    ).resolves.toBe(1);
    await expect(
      challenge('tomorrow-2', 's-fox', `${tomorrow} 00:00:00`),
    ).resolves.toBe(1);
  });

  it('documented rollback removes the open assignments a retire revoked, so the old app cannot show or complete them', async () => {
    await migrate();
    await prisma.$executeRawUnsafe(
      `INSERT INTO ${q('daily_challenge_assignments')}
         ("id","kidId","challengeId","completed","completedAt","isDeleted","deletedAt") VALUES
         ('a-today-1-done','kidB','today-1',true,'${today} 07:00:00',false,NULL),
         ('a-today-1-earlier','kidC','today-1',false,NULL,true,'${yesterday} 10:00:00')`,
    );
    await prisma.$executeRawUnsafe(
      `UPDATE ${q('daily_challenges')} SET "isDeleted" = true, "deletedAt" = '${today} 01:00:00' WHERE "id" = 'today-1'`,
    );
    await prisma.$executeRawUnsafe(
      `UPDATE ${q('daily_challenge_assignments')} SET "isDeleted" = true, "deletedAt" = '${today} 01:00:00' WHERE "id" = 'a-today-1'`,
    );

    await rollback();

    const ids = await prisma.$queryRawUnsafe<{ id: string }[]>(
      `SELECT "id" FROM ${q('daily_challenge_assignments')} ORDER BY "id"`,
    );
    expect(ids.map((row) => row.id)).toEqual([
      'a-past-1',
      'a-past-2',
      'a-today-1-done',
      'a-today-1-earlier',
      'a-today-2',
    ]);
  });
});
