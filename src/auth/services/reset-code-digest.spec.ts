import { createHash } from 'crypto';
import { resetCodeDigest } from './reset-code-digest';

describe('resetCodeDigest', () => {
  it('is a 64-character hex digest that is stable for one secret and code', () => {
    const digest = resetCodeDigest('secret-a', '00000042', 'v2');

    expect(digest).toMatch(/^[0-9a-f]{64}$/);
    expect(resetCodeDigest('secret-a', '00000042', 'v2')).toBe(digest);
  });

  it('changes with the secret, so a copied token table cannot be checked without it', () => {
    expect(resetCodeDigest('secret-a', '12345678', 'v2')).not.toBe(
      resetCodeDigest('secret-b', '12345678', 'v2'),
    );
  });

  it('changes with the code, keeping leading zeros significant', () => {
    expect(resetCodeDigest('secret-a', '00000042', 'v2')).not.toBe(
      resetCodeDigest('secret-a', '42', 'v2'),
    );
  });

  it('differs between API versions, so a code issued on one is not found on the other', () => {
    expect(resetCodeDigest('secret-a', '12345678', 'v1')).not.toBe(
      resetCodeDigest('secret-a', '12345678', 'v2'),
    );
  });

  it('is not the unkeyed SHA-256 of the code', () => {
    const unkeyed = createHash('sha256').update('12345678').digest('hex');

    expect(resetCodeDigest('secret-a', '12345678', 'v2')).not.toBe(unkeyed);
  });

  it.each(['', undefined as unknown as string])(
    'refuses to digest without a secret (%s)',
    (secret) => {
      expect(() => resetCodeDigest(secret, '12345678', 'v2')).toThrow(
        'A secret is required',
      );
    },
  );
});
