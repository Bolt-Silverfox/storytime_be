import { Logger } from '@nestjs/common';
import { renderLogCalls } from '@/shared/testing/render-log-calls';
import { ConfigService } from '@nestjs/config';
import { OAuth2Client } from 'google-auth-library';
import { Request } from 'express';
import { GoogleStrategy } from './google.strategy';

describe('GoogleStrategy (browser callback and id-token guard)', () => {
  const strategy = new GoogleStrategy({
    get: () => 'client-id',
  } as unknown as ConfigService);
  afterEach(() => jest.restoreAllMocks());

  it.each<[unknown, boolean]>([
    [true, true],
    [false, false],
    [undefined, false],
    ['true', false],
  ])(
    'maps an email_verified claim of %p to emailVerified %p',
    async (claim, expected) => {
      jest.spyOn(OAuth2Client.prototype, 'verifyIdToken').mockResolvedValue({
        getPayload: () => ({
          sub: 'google-sub',
          email: 'person@example.com',
          email_verified: claim,
        }),
      } as never);

      const profile = await strategy.validate({
        body: { idToken: 'token' },
      } as Request);

      expect(profile.emailVerified).toBe(expected);
    },
  );

  it('logs neither the id_token nor its payload when verification fails', async () => {
    const idToken = 'eyJsentinel.header.signature';
    const email = 'kid.parent@example.com';
    const verifyIdToken = jest
      .spyOn(OAuth2Client.prototype, 'verifyIdToken')
      .mockRejectedValue(
        new Error(
          `Token used too late: {"email":"${email}"} ${idToken}`,
        ) as never,
      );
    const logged: unknown[][] = [];
    for (const level of ['log', 'error', 'warn', 'debug'] as const) {
      jest
        .spyOn(Logger.prototype, level)
        .mockImplementation((...args: unknown[]) => {
          logged.push(args);
        });
    }

    await expect(
      strategy.validate({ body: { idToken } } as Request),
    ).rejects.toThrow('Invalid Google token');

    expect(verifyIdToken).toHaveBeenCalled();
    expect(logged.length).toBeGreaterThan(0);
    expect(renderLogCalls(logged)).not.toContain(idToken);
    expect(renderLogCalls(logged)).not.toContain(email);
  });
});
