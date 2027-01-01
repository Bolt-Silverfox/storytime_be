import { execFileSync } from 'child_process';
import { join } from 'path';
import { PrismaClient } from '@prisma/client';

const ROOT = join(__dirname, '../../..');

export const createMigratedDatabase = async (prefix: string) => {
  const name = `${prefix}_${process.pid}_${Date.now()}`;
  const parsed = new URL(process.env.DATABASE_URL as string);
  parsed.pathname = `/${name}`;
  const url = parsed.toString();
  const asAdmin = async (sql: string) => {
    const admin = new PrismaClient();
    try {
      await admin.$executeRawUnsafe(sql);
    } finally {
      await admin.$disconnect();
    }
  };
  await asAdmin(`CREATE DATABASE ${name}`);

  const migrate = (...args: string[]) =>
    execFileSync(
      join(ROOT, 'node_modules/.bin/prisma'),
      ['migrate', ...args, '--schema', join(ROOT, 'prisma/schema.prisma')],
      {
        env: { ...process.env, DATABASE_URL: url },
        encoding: 'utf8',
        stdio: 'pipe',
      },
    );
  const drop = () => asAdmin(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);

  try {
    migrate('deploy');
  } catch (error) {
    await drop();
    throw error;
  }
  return { name, url, migrate, drop };
};
