import { Prisma, PrismaClient } from '@prisma/client';

export class EmailAlreadyRegisteredError extends Error {
  constructor() {
    super('An account already uses this email in another casing');
    this.name = 'EmailAlreadyRegisteredError';
  }
}

export class TokenOwnerEmailChangedError extends Error {
  constructor() {
    super('The account no longer holds the email this code was issued for');
    this.name = 'TokenOwnerEmailChangedError';
  }
}

export const holdsEmail = (held: string, expected: string | undefined) =>
  expected === undefined || held.toLowerCase() === expected.toLowerCase();

const lockEmailIdentity = (tx: Prisma.TransactionClient, email: string) =>
  tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(lower(${email})))`;

export const accountIdsWithEmail = async (
  client: Prisma.TransactionClient,
  email: string,
): Promise<string[]> =>
  (
    await client.$queryRaw<{ id: string }[]>`
      SELECT id FROM users WHERE lower(email) = lower(${email})`
  ).map(({ id }) => id);

export const withEmailIdentity = <T>(
  prisma: PrismaClient,
  email: string,
  holderId: string | null,
  write: (tx: Prisma.TransactionClient) => Promise<T>,
): Promise<T> =>
  prisma.$transaction(
    async (tx) => {
      await lockEmailIdentity(tx, email);
      const holders = await accountIdsWithEmail(tx, email);
      if (holders.some((id) => id !== holderId)) {
        throw new EmailAlreadyRegisteredError();
      }
      return write(tx);
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted },
  );
