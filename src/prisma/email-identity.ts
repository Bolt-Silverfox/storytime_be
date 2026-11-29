import { Prisma } from '@prisma/client';

export const lockEmailIdentity = (
  tx: Prisma.TransactionClient,
  email: string,
) => tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(lower(${email})))`;

export const accountIdsWithEmail = async (
  client: Prisma.TransactionClient,
  email: string,
): Promise<string[]> =>
  (
    await client.$queryRaw<{ id: string }[]>`
      SELECT id FROM users WHERE lower(email) = lower(${email})`
  ).map(({ id }) => id);
