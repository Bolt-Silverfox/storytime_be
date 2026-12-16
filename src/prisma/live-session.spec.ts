import { Prisma, PrismaClient } from '@prisma/client';
import { revokeSessions } from './live-session';

const prismaError = (code: string, meta?: Record<string, unknown>) =>
  new Prisma.PrismaClientKnownRequestError('failed', {
    code,
    clientVersion: 'test',
    meta,
  });

describe('revokeSessions', () => {
  const lock = jest.fn().mockResolvedValue(undefined);
  const revoke = jest.fn();
  const prismaFailingWith = (error: Error) =>
    ({
      $transaction: jest.fn().mockRejectedValue(error),
    }) as unknown as PrismaClient;

  beforeEach(() => {
    jest.clearAllMocks();
    revoke.mockResolvedValue('revoked without the lock');
  });

  it.each([
    ['the lock wait ran out', prismaError('P2010', { code: '55P03' })],
    ['the transaction expired', prismaError('P2028')],
  ])('revokes without the user lock when %s', async (_label, error) => {
    const prisma = prismaFailingWith(error);

    await expect(revokeSessions(prisma, lock, revoke)).resolves.toBe(
      'revoked without the lock',
    );
    expect(revoke).toHaveBeenCalledWith(prisma);
  });

  it('reports the failure when revoking without the lock also fails', async () => {
    const fallbackFailure = new Error('database unavailable');
    revoke.mockRejectedValue(fallbackFailure);

    await expect(
      revokeSessions(prismaFailingWith(prismaError('P2028')), lock, revoke),
    ).rejects.toBe(fallbackFailure);
  });

  it('does not retry without the lock for any other failure', async () => {
    const other = prismaError('P2002');

    await expect(
      revokeSessions(prismaFailingWith(other), lock, revoke),
    ).rejects.toBe(other);
    expect(revoke).not.toHaveBeenCalled();
  });
});
