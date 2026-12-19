import { PrismaKidRepository } from '@/kid/repositories/prisma-kid.repository';
import { PrismaVoiceRepository } from './prisma-voice.repository';
import { PrismaVoiceUserRepository } from './prisma-user.repository';
import { PrismaUserUsageRepository } from './prisma-user-usage.repository';

describe('voice writes lock the owning user row before the voice row', () => {
  function build() {
    const locked: string[] = [];
    const tx = {
      $queryRaw: jest.fn((sql: TemplateStringsArray) => {
        const text = sql.join('?');
        locked.push(/FROM users/.test(text) ? 'user' : 'voice');
        return Promise.resolve([{ id: 'row' }]);
      }),
      user: { update: jest.fn().mockResolvedValue({ id: 'user-1' }) },
      kid: {
        findUnique: jest.fn().mockResolvedValue({ parentId: 'user-1' }),
        update: jest.fn().mockResolvedValue({ id: 'kid-1' }),
      },
      userUsage: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
      voice: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
    };
    const prisma = {
      $transaction: jest.fn((fn: (t: typeof tx) => unknown) => fn(tx)),
    } as never;
    return { prisma, tx, locked };
  }

  it("when setting the user's preferred voice", async () => {
    const { prisma, tx, locked } = build();

    await new PrismaVoiceUserRepository(prisma).updatePreferredVoiceWithInclude(
      'user-1',
      'voice-1',
    );

    expect(locked).toEqual(['user', 'voice']);
    expect(tx.$queryRaw.mock.calls[0].slice(1)).toEqual(['user-1']);
  });

  it("when setting a kid's preferred voice", async () => {
    const { prisma, tx, locked } = build();

    await new PrismaKidRepository(prisma).update('kid-1', {
      preferredVoiceId: 'voice-1',
    });

    expect(locked).toEqual(['user', 'voice']);
    expect(tx.$queryRaw.mock.calls[0].slice(1)).toEqual(['user-1']);
  });

  it("when locking a free user's second voice", async () => {
    const { prisma, tx, locked } = build();

    await new PrismaUserUsageRepository(prisma).lockSecondVoiceIfNull(
      'user-1',
      'voice-1',
    );

    expect(locked).toEqual(['user', 'voice']);
    expect(tx.$queryRaw.mock.calls[0].slice(1)).toEqual(['user-1']);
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
