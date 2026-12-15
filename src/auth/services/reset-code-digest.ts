import { createHmac } from 'crypto';

export type ResetCodeVersion = 'v1' | 'v2';

export const RESET_CODE_DIGITS: Record<ResetCodeVersion, number> = {
  v1: 6,
  v2: 8,
};

const KEY_LABELS: Record<ResetCodeVersion, string> = {
  v1: 'storytime:password-reset-code:api-v1',
  v2: 'storytime:password-reset-code:api-v2',
};

export function resetCodeDigest(
  secret: string,
  code: string,
  version: ResetCodeVersion,
): string {
  if (!secret) {
    throw new Error('A secret is required to digest reset codes');
  }
  const key = createHmac('sha256', secret).update(KEY_LABELS[version]).digest();
  return createHmac('sha256', key).update(code).digest('hex');
}
