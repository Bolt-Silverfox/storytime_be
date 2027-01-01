import { execFileSync } from 'child_process';
import {
  copyFileSync,
  cpSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
} from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { PrismaClient } from '@prisma/client';

const ROOT = join(__dirname, '..');
const NAME = '20261224000001_daily_challenge_one_per_day';
const INDEX = 'daily_challenges_one_active_per_day_key';
const HEADER = readFileSync(
  join(ROOT, 'prisma/migrations', NAME, 'migration.sql'),
  'utf8',
);

const describeDb = process.env.DATABASE_URL ? describe : describe.skip;

describeDb('daily challenge one-per-day operator runbook (prisma CLI)', () => {
  const admin = new PrismaClient();
  let database: string;
  let url: string;
  let dir: string;
  let target: PrismaClient;

  const prisma = (...args: string[]) =>
    execFileSync(
      join(ROOT, 'node_modules/.bin/prisma'),
      [...args, '--schema', join(dir, 'schema.prisma')],
      {
        cwd: dir,
        env: { ...process.env, DATABASE_URL: url },
        encoding: 'utf8',
        stdio: 'pipe',
      },
    );

  const failureOf = (run: () => unknown) => {
    try {
      run();
    } catch (error) {
      const { stdout, stderr } = error as { stdout?: string; stderr?: string };
      return `${stdout ?? ''}${stderr ?? ''}`;
    }
    throw new Error('expected the command to fail');
  };

  const documented = (prefix: string) =>
    HEADER.split('\n')
      .filter((line) => line.startsWith(`-- ${prefix}: `))
      .map((line) => line.slice(`-- ${prefix}: `.length));

  const indexExists = async () =>
    (
      await target.$queryRawUnsafe<{ n: bigint }[]>(
        `SELECT count(*) AS n FROM pg_indexes WHERE indexname = '${INDEX}'`,
      )
    )[0].n === 1n;

  beforeEach(async () => {
    database = `dc_runbook_${Date.now()}`;
    await admin.$executeRawUnsafe(`CREATE DATABASE ${database}`);
    const parsed = new URL(process.env.DATABASE_URL as string);
    parsed.pathname = `/${database}`;
    url = parsed.toString();
    dir = mkdtempSync(join(tmpdir(), 'dc-runbook-'));
    copyFileSync(
      join(ROOT, 'prisma/schema.prisma'),
      join(dir, 'schema.prisma'),
    );
    cpSync(join(ROOT, 'prisma/migrations'), join(dir, 'migrations'), {
      recursive: true,
    });
    target = new PrismaClient({ datasourceUrl: url });
  });

  afterEach(async () => {
    await target.$disconnect();
    await admin.$executeRawUnsafe(
      `DROP DATABASE IF EXISTS ${database} WITH (FORCE)`,
    );
    rmSync(dir, { recursive: true, force: true });
  });

  afterAll(() => admin.$disconnect());

  it('documented rollback lets a later migrate deploy re-create the index', async () => {
    prisma('migrate', 'deploy');
    expect(await indexExists()).toBe(true);

    expect(
      failureOf(() => prisma('migrate', 'resolve', '--rolled-back', NAME)),
    ).toMatch(/P3012/);

    for (const statement of [
      ...documented('ROLLBACK SQL'),
      ...documented('ROLLBACK HISTORY SQL'),
    ]) {
      await target.$executeRawUnsafe(statement);
    }
    expect(await indexExists()).toBe(false);

    prisma('migrate', 'deploy');
    expect(await indexExists()).toBe(true);
  }, 300_000);

  it('after the duplicate guard fails, deploy is blocked until the documented resolve', async () => {
    const parked = join(dir, NAME);
    renameSync(join(dir, 'migrations', NAME), parked);
    prisma('migrate', 'deploy');
    await target.$executeRawUnsafe(
      `ALTER TABLE "daily_challenges" DROP CONSTRAINT "daily_challenges_storyId_fkey"`,
    );
    for (const id of ['dup-1', 'dup-2']) {
      await target.$executeRawUnsafe(
        `INSERT INTO "daily_challenges" ("id","storyId","challengeDate","wordOfTheDay","meaning")
         VALUES ('${id}','s','${new Date(Date.now() + 3 * 86_400_000).toISOString().slice(0, 10)} 00:00:00','w','m')`,
      );
    }
    renameSync(parked, join(dir, 'migrations', NAME));

    expect(failureOf(() => prisma('migrate', 'deploy'))).toMatch(
      /more than one active challenge/,
    );
    expect(failureOf(() => prisma('migrate', 'deploy'))).toMatch(/P3009/);

    await target.$executeRawUnsafe(
      `DELETE FROM "daily_challenges" WHERE "id" = 'dup-2'`,
    );
    const [resolve] = documented('IF THE GUARD FAILS');
    prisma(...resolve.replace(/^npx prisma /, '').split(' '));
    prisma('migrate', 'deploy');
    expect(await indexExists()).toBe(true);
  }, 300_000);
});
