import { PrismaAvatarRepository } from './repositories/prisma-avatar.repository';

describe('PrismaAvatarRepository.replaceAndAssignUserAvatar', () => {
  const build = (existing: string | null | undefined, sharing = 0) => {
    const calls: string[] = [];
    const tx = {
      $executeRaw: jest.fn((strings: TemplateStringsArray) => {
        calls.push(`advisory:${strings.join('?')}`);
        return Promise.resolve(1);
      }),
      $queryRaw: jest.fn((strings: TemplateStringsArray) => {
        const text = strings.join('?');
        calls.push(`lock:${text}`);
        return Promise.resolve(
          /FROM users/.test(text)
            ? [{ isEmailVerified: true }]
            : existing === undefined
              ? []
              : [{ publicId: existing, url: 'old-url' }],
        );
      }),
      user: {
        findUnique: jest.fn(() => {
          calls.push('read-current');
          return Promise.resolve({ avatar: null });
        }),
        update: jest.fn(() => {
          calls.push('assign');
          return Promise.resolve({ id: 'u1', avatar: { id: 'row' } });
        }),
      },
      session: {
        count: jest.fn(() => {
          calls.push('session');
          return Promise.resolve(1);
        }),
      },
      avatar: {
        count: jest.fn(() => Promise.resolve(sharing)),
        upsert: jest.fn(({ create }: { create: { publicId: string } }) => {
          calls.push('upsert');
          return Promise.resolve({ id: 'row', publicId: create.publicId });
        }),
      },
    };
    const prisma = {
      $transaction: (fn: (t: typeof tx) => Promise<unknown>) => fn(tx),
    };
    return { calls, repo: new PrismaAvatarRepository(prisma as never) };
  };
  const data = { url: 'u', publicId: 'new', isSystemAvatar: false };
  const caller = { userId: 'u1', sessionId: 's1' };

  it('locks the caller under a live session, then the owner and the named row, upserts it and assigns it in one transaction', async () => {
    const { repo, calls } = build('old');
    const r = await repo.replaceAndAssignUserAvatar('u1', 'n', data, caller);
    expect(calls[0]).toMatch(/FROM users.*FOR UPDATE/);
    expect(calls[1]).toBe('session');
    expect(calls[2]).toMatch(/FROM users.*FOR UPDATE/);
    expect(calls[3]).toBe('read-current');
    expect(calls[4]).toMatch(/pg_advisory_xact_lock/);
    expect(calls[5]).toMatch(/FOR UPDATE/);
    expect(calls.slice(6)).toEqual(['upsert', 'assign']);
    expect(r.displacedPublicId).toBe('old');
  });

  it('locks an admin caller and another target in id order before checking the session', async () => {
    const { repo, calls } = build('old');
    await repo.replaceAndAssignUserAvatar('u2', 'n', data, caller);
    expect(calls[0]).toMatch(
      /FROM users WHERE id IN \(\?, \?\) ORDER BY id FOR UPDATE/,
    );
    expect(calls[1]).toMatch(/FROM users.*FOR UPDATE/);
    expect(calls[2]).toBe('session');
  });

  it.each([
    ['no existing row', undefined],
    ['an existing row without an asset', null],
    ['the same asset', 'new'],
  ])('reports nothing displaced for %s', async (_n, existing) => {
    const { repo } = build(existing);
    expect(
      (await repo.replaceAndAssignUserAvatar('u1', 'n', data, caller))
        .displacedPublicId,
    ).toBeNull();
  });

  it('does not report the old asset displaced while another avatar still references it', async () => {
    const { repo } = build('old', 1);
    expect(
      (await repo.replaceAndAssignUserAvatar('u1', 'n', data, caller))
        .displacedPublicId,
    ).toBeNull();
  });
});
