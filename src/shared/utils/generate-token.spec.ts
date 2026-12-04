import { execFileSync } from 'child_process';
import * as crypto from 'crypto';
import { generateResetCode, generateToken } from './generate-token';

jest.mock('crypto', () => {
  const actual = jest.requireActual<typeof import('crypto')>('crypto');
  return { ...actual, randomInt: jest.fn(actual.randomInt) };
});

describe('generateResetCode', () => {
  const randomInt = crypto.randomInt as unknown as jest.Mock;

  afterEach(() => {
    randomInt.mockClear();
  });

  it('draws uniformly from all 8-digit values via the CSPRNG', () => {
    generateResetCode();

    expect(randomInt).toHaveBeenCalledWith(0, 100_000_000);
  });

  it.each([
    [0, '00000000'],
    [42, '00000042'],
    [99_999_999, '99999999'],
  ])('renders %i as the zero-padded string %s', (value, expected) => {
    randomInt.mockReturnValueOnce(value);

    expect(generateResetCode().token).toBe(expected);
  });

  it('always yields exactly 8 digits', () => {
    for (let i = 0; i < 200; i++) {
      expect(generateResetCode().token).toMatch(/^\d{8}$/);
    }
  });

  it('expires after the requested number of hours', () => {
    const before = Date.now();

    const { expiresAt } = generateResetCode(24);

    const hours = (expiresAt.getTime() - before) / 3_600_000;
    expect(hours).toBeGreaterThan(23.99);
    expect(hours).toBeLessThan(24.01);
  });

  it('leaves the 6-digit verification token unchanged', () => {
    expect(generateToken(24).token).toMatch(/^\d{6}$/);
  });
});

describe('token expiry across a daylight-saving change', () => {
  const issuedAt = Date.parse('2026-03-07T17:00:00Z');
  const issueInNewYork = () => {
    const script = `
      const { generateResetCode, generateToken } = require(${JSON.stringify(
        require.resolve('./generate-token'),
      )});
      Date.now = () => ${issuedAt};
      const dayLater = new Date(${issuedAt} + 24 * 3600000);
      console.log(JSON.stringify({
        springsForward:
          new Date(${issuedAt}).getTimezoneOffset() -
          dayLater.getTimezoneOffset(),
        generateResetCode: generateResetCode(24).expiresAt.getTime(),
        generateToken: generateToken(24).expiresAt.getTime(),
      }));
    `;
    return JSON.parse(
      execFileSync(
        process.execPath,
        ['-r', 'ts-node/register/transpile-only', '-e', script],
        {
          env: { ...process.env, TZ: 'America/New_York' },
          encoding: 'utf8',
          timeout: 20_000,
          killSignal: 'SIGKILL',
        },
      ),
    ) as Record<string, number>;
  };

  it('expires every token exactly 24 elapsed hours after issue in a zone whose clocks spring forward that day', () => {
    const issued = issueInNewYork();

    expect(issued.springsForward).toBe(60);
    expect(issued.generateResetCode - issuedAt).toBe(24 * 3_600_000);
    expect(issued.generateToken - issuedAt).toBe(24 * 3_600_000);
  }, 30_000);
});
