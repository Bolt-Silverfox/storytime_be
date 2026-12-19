import { PrismaAuthRepository } from './prisma-auth.repository';
import { PrismaService } from '../../prisma/prisma.service';
import { TokenType } from '../dto/auth.dto';

describe('PrismaAuthRepository.findUserByEmailIgnoringCase', () => {
  const repoFor = (matchingIds: string[], loaded: unknown[]) =>
    new PrismaAuthRepository({
      $queryRaw: jest.fn().mockResolvedValue(matchingIds.map((id) => ({ id }))),
      user: { findMany: jest.fn().mockResolvedValue(loaded) },
    } as unknown as PrismaService);

  it('returns no account when the only match was renamed between the id lookup and the load', async () => {
    const repo = repoFor(
      ['user-1'],
      [{ id: 'user-1', email: 'renamed@example.com' }],
    );

    await expect(
      repo.findUserByEmailIgnoringCase('Old@Example.com'),
    ).resolves.toBeNull();
  });

  it('skips a match that was renamed and returns the one that still holds the email', async () => {
    const repo = repoFor(
      ['user-1', 'user-2'],
      [
        { id: 'user-1', email: 'renamed@example.com' },
        { id: 'user-2', email: 'OLD@example.com' },
      ],
    );

    const found = await repo.findUserByEmailIgnoringCase('old@example.com');

    expect(found?.id).toBe('user-2');
  });

  describe('findUserByEmailWithRelations', () => {
    const withReload = (reloaded: unknown) =>
      new PrismaAuthRepository({
        $queryRaw: jest.fn().mockResolvedValue([{ id: 'user-1' }]),
        user: {
          findMany: jest
            .fn()
            .mockResolvedValue([{ id: 'user-1', email: 'Old@Example.com' }]),
          findUnique: jest.fn().mockResolvedValue(reloaded),
        },
      } as unknown as PrismaService);

    it('returns no account when it was renamed between selection and the reload with relations', async () => {
      const repo = withReload({ id: 'user-1', email: 'renamed@example.com' });

      await expect(
        repo.findUserByEmailWithRelations('old@example.com'),
      ).resolves.toBeNull();
    });

    it('returns the reloaded account when it still holds the email in another casing', async () => {
      const repo = withReload({ id: 'user-1', email: 'Old@Example.com' });

      const found = await repo.findUserByEmailWithRelations('old@example.com');

      expect(found?.id).toBe('user-1');
    });
  });

  describe('findTokensByUserEmail', () => {
    const withTokens = (holdersAfterRead: string[]) =>
      new PrismaAuthRepository({
        $queryRaw: jest
          .fn()
          .mockResolvedValueOnce([{ id: 'user-1' }])
          .mockResolvedValueOnce(holdersAfterRead.map((id) => ({ id }))),
        user: {
          findMany: jest
            .fn()
            .mockResolvedValue([{ id: 'user-1', email: 'Old@Example.com' }]),
        },
        token: { findMany: jest.fn().mockResolvedValue([{ id: 'code-1' }]) },
      } as unknown as PrismaService);

    it('returns no codes when the owner moved to another email after the account was selected', async () => {
      const repo = withTokens([]);

      await expect(
        repo.findTokensByUserEmail('old@example.com', TokenType.PASSWORD_RESET),
      ).resolves.toEqual([]);
    });

    it('returns the codes of an owner who still holds the email after they are read', async () => {
      const repo = withTokens(['user-1']);

      await expect(
        repo.findTokensByUserEmail('old@example.com', TokenType.PASSWORD_RESET),
      ).resolves.toEqual([{ id: 'code-1' }]);
    });
  });

  it('returns the account when it still holds the email in another casing', async () => {
    const repo = repoFor(
      ['user-1'],
      [{ id: 'user-1', email: 'Old@Example.com' }],
    );

    const found = await repo.findUserByEmailIgnoringCase('old@example.com');

    expect(found?.id).toBe('user-1');
  });
});
