import { describe, expect, it } from 'vitest';
import { generateTotpCode, generateTotpSecret, verifyTotpCode } from '../src/shared/utils/totp';

describe('totp', () => {
  it('aceita o código atual e rejeita um código errado', () => {
    const secret = generateTotpSecret();
    const now = Date.now();
    const code = generateTotpCode(secret, now);
    expect(verifyTotpCode(secret, code, now)).toBe(true);
    expect(verifyTotpCode(secret, '000000', now)).toBe(false);
  });
});
