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
});
