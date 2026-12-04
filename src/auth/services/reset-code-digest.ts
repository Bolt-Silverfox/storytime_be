import { createHmac } from 'crypto';

const KEY_LABEL = 'storytime:password-reset-code:v1';

export function resetCodeDigest(secret: string, code: string): string {
  if (!secret) {
    throw new Error('A secret is required to digest reset codes');
  }
  const key = createHmac('sha256', secret).update(KEY_LABEL).digest();
  return createHmac('sha256', key).update(code).digest('hex');
}
