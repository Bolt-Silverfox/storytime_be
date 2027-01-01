import { Prisma } from '@prisma/client';
import { PrismaStoryRepository } from './prisma-story.repository';

const knownError = (code: string, meta?: Record<string, unknown>) =>
  new Prisma.PrismaClientKnownRequestError('conflict', {
    code,
    clientVersion: 'test',
    meta,
  });

const repoWith = ($transaction: jest.Mock) =>
  new PrismaStoryRepository({ $transaction } as never);

describe('PrismaStoryRepository daily challenge day section', () => {
  it.each([
    ['a deadlock', knownError('P2010', { code: '40P01' })],
    ['a serialization failure', knownError('P2010', { code: '40001' })],
    ['a write conflict', knownError('P2034')],
    ['a unique violation', knownError('P2002')],
  ])('runs the section again once after %s', async (_label, error) => {
    const $transaction = jest
      .fn()
      .mockRejectedValueOnce(error)
      .mockResolvedValue('done');

    await expect(
      repoWith($transaction).inDailyChallengeDay(new Date(), jest.fn()),
    ).resolves.toBe('done');
    expect($transaction).toHaveBeenCalledTimes(2);
  });

  it('gives up after the second conflict', async () => {
    const deadlock = knownError('P2010', { code: '40P01' });
    const $transaction = jest.fn().mockRejectedValue(deadlock);

    await expect(
      repoWith($transaction).inDailyChallengeDay(new Date(), jest.fn()),
    ).rejects.toBe(deadlock);
    expect($transaction).toHaveBeenCalledTimes(2);
  });

  it('does not retry any other failure', async () => {
    const $transaction = jest.fn().mockRejectedValue(new Error('boom'));

    await expect(
      repoWith($transaction).inDailyChallengeDay(new Date(), jest.fn()),
    ).rejects.toThrow('boom');
    expect($transaction).toHaveBeenCalledTimes(1);
  });

  it('waits longer than the default 2 s for a pooled connection and bounds the section', async () => {
    const $transaction = jest.fn().mockResolvedValue('done');

    await repoWith($transaction).inDailyChallengeDay(new Date(), jest.fn());

    const options = $transaction.mock.calls[0][1] as {
      maxWait: number;
      timeout: number;
    };
    expect(options.maxWait).toBeGreaterThan(2_000);
    expect(options.timeout).toBeGreaterThan(5_000);
  });
});
