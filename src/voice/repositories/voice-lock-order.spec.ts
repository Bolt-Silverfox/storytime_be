import { PrismaKidRepository } from '@/kid/repositories/prisma-kid.repository';
import { SessionRevokedError } from '@/prisma/live-session';
import { PrismaVoiceRepository } from './prisma-voice.repository';
import { PrismaVoiceUserRepository } from './prisma-user.repository';
import { PrismaUserUsageRepository } from './prisma-user-usage.repository';

describe('voice writes lock the owning user row before the voice row', () => {
  function build(liveSessions = 1) {
    const locked: string[] = [];
    const tx = {
      $queryRaw: jest.fn((sql: TemplateStringsArray) => {
        const text = sql.join('?');
        locked.push(/FROM users/.test(text) ? 'user' : 'voice');
        return Promise.resolve([{ id: 'row' }]);
      }),
      session: {
        count: jest.fn(() => {
          locked.push('session');
          return Promise.resolve(liveSessions);
        }),
      },
      user: { update: jest.fn().mockResolvedValue({ id: 'user-1' }) },
      kid: {
        findUnique: jest.fn().mockResolvedValue({ parentId: 'user-1' }),
        update: jest.fn().mockResolvedValue({ id: 'kid-1' }),
      },
      userUsage: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
      voice: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
    };
    const prisma = {
      $transaction: jest.fn<unknown, [(t: typeof tx) => unknown, unknown?]>(
        (fn) => fn(tx),
      ),
    };
    return {
      prisma: prisma as never,
      transaction: prisma.$transaction,
      tx,
      locked,
    };
  }

  it("when setting the user's preferred voice, checking the session under the user lock", async () => {
    const { prisma, transaction, tx, locked } = build();

    await new PrismaVoiceUserRepository(prisma).updatePreferredVoiceWithInclude(
      'user-1',
      'voice-1',
      'session-1',
    );

    expect(locked).toEqual(['user', 'session', 'voice']);
    expect(tx.$queryRaw.mock.calls[0].slice(1)).toEqual(['user-1']);
    expect(tx.session.count).toHaveBeenCalledWith({
      where: expect.objectContaining({ id: 'session-1', userId: 'user-1' }),
    });
    expect(transaction.mock.calls[0][1]).toEqual({
      isolationLevel: 'ReadCommitted',
    });
  });

  it("refuses to set the user's preferred voice for a revoked session", async () => {
    const { prisma, tx, locked } = build(0);

    await expect(
      new PrismaVoiceUserRepository(prisma).updatePreferredVoiceWithInclude(
        'user-1',
        'voice-1',
        'session-1',
      ),
    ).rejects.toBeInstanceOf(SessionRevokedError);

    expect(locked).toEqual(['user', 'session']);
    expect(tx.user.update).not.toHaveBeenCalled();
  });

  it("when setting a kid's preferred voice", async () => {
    const { prisma, tx, locked } = build();

    await new PrismaKidRepository(prisma).update('kid-1', {
      preferredVoiceId: 'voice-1',
    });

    expect(locked).toEqual(['user', 'voice']);
    expect(tx.$queryRaw.mock.calls[0].slice(1)).toEqual(['user-1']);
  });

  it("when locking a free user's second voice from a story, with no session", async () => {
    const { prisma, tx, locked } = build();

    await new PrismaUserUsageRepository(prisma).lockSecondVoiceIfNull(
      'user-1',
      'voice-1',
    );

    expect(locked).toEqual(['user', 'voice']);
    expect(tx.$queryRaw.mock.calls[0].slice(1)).toEqual(['user-1']);
  });

  it("when locking a free user's second voice for a session, checking it under the user lock", async () => {
    const { prisma, transaction, tx, locked } = build();

    await new PrismaUserUsageRepository(prisma).lockSecondVoiceIfNull(
      'user-1',
      'voice-1',
      'session-1',
    );

    expect(locked).toEqual(['user', 'session', 'voice']);
    expect(tx.userUsage.updateMany).toHaveBeenCalled();
    expect(transaction.mock.calls[0][1]).toEqual({
      isolationLevel: 'ReadCommitted',
    });
  });

  it("refuses to lock a free user's second voice for a revoked session", async () => {
    const { prisma, tx, locked } = build(0);

    await expect(
      new PrismaUserUsageRepository(prisma).lockSecondVoiceIfNull(
        'user-1',
        'voice-1',
        'session-1',
      ),
    ).rejects.toBeInstanceOf(SessionRevokedError);

    expect(locked).toEqual(['user', 'session']);
    expect(tx.userUsage.updateMany).not.toHaveBeenCalled();
  });

  it('when the owner deletes a voice', async () => {
    const { prisma, tx, locked } = build();

    await new PrismaVoiceRepository(prisma).softDeleteOwnedIfUnreferenced(
      'voice-1',
      'user-1',
      { releaseOwnersFreeTierLock: true },
    );

    expect(locked).toEqual(['user', 'voice']);
    expect(tx.$queryRaw.mock.calls[0].slice(1)).toEqual(['user-1']);
  });

  it('takes no user lock when a kid update sets no voice', async () => {
    const { prisma, tx, locked } = build();

    await new PrismaKidRepository(prisma).update('kid-1', { name: 'Renamed' });

    expect(locked).toEqual([]);
    expect(tx.kid.findUnique).not.toHaveBeenCalled();
  });
});
