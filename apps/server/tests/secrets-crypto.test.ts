import { hkdfSync } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { deriveConnectorEncryptionKey } from '../src/connectors/crypto.js';
import {
  decryptSecretValue,
  deriveSecretEncryptionKey,
  encryptSecretValue,
} from '../src/secrets/crypto.js';

describe('Execution Secrets HKDF & AES-256-GCM crypto', () => {
  const rootSecret = 'root-session-secret-at-least-16-chars';

  it('derives a 32-byte key via HKDF-SHA256 with salt bots-execution-secrets-v1 distinct from connector key', () => {
    const key = deriveSecretEncryptionKey(rootSecret);
    const expected = Buffer.from(
      hkdfSync(
        'sha256',
        Buffer.from(rootSecret, 'utf8'),
        Buffer.from('bots-execution-secrets-v1', 'utf8'),
        Buffer.from('aes-256-gcm', 'utf8'),
        32,
      ),
    );
    expect(key).toHaveLength(32);
    expect(key.equals(expected)).toBe(true);
    expect(key.equals(deriveConnectorEncryptionKey(rootSecret))).toBe(false);
  });

  it('rejects root secrets shorter than 16 characters', () => {
    expect(() => deriveSecretEncryptionKey('')).toThrow(/16/);
    expect(() => deriveSecretEncryptionKey('too-short-15chr')).toThrow(/16/);
  });

  it('round-trips ASCII, UTF-8, and multiline PEM values with randomized IVs', () => {
    const key = deriveSecretEncryptionKey(rootSecret);
    const samples = [
      'sec_test_token_value_12345',
      '-----BEGIN TEST KEY-----\nsec_test_line_1\nsec_test_line_2\n-----END TEST KEY-----',
      'sec_test_utf8_密码_🔐',
    ];

    for (const plaintext of samples) {
      const ct1 = encryptSecretValue(plaintext, key);
      const ct2 = encryptSecretValue(plaintext, key);
      expect(ct1.split('.')).toHaveLength(3);
      expect(ct1).not.toBe(ct2);
      expect(ct1).not.toContain(plaintext);
      expect(decryptSecretValue(ct1, key)).toBe(plaintext);
      expect(decryptSecretValue(ct2, key)).toBe(plaintext);
    }
  });

  it('rejects wrong keys, tampered ciphertexts, and malformed payloads', () => {
    const keyA = deriveSecretEncryptionKey(rootSecret);
    const keyB = deriveSecretEncryptionKey('different-root-secret-at-least-16');
    const ciphertext = encryptSecretValue('sec_test_sensitive_999', keyA);

    expect(() => decryptSecretValue(ciphertext, keyB)).toThrow();

    const [iv, tag, data] = ciphertext.split('.') as [string, string, string];
    const tamperedData = Buffer.from(data, 'base64');
    tamperedData[0] = (tamperedData[0] ?? 0) ^ 0xff;
    expect(() =>
      decryptSecretValue(`${iv}.${tag}.${tamperedData.toString('base64')}`, keyA),
    ).toThrow();

    expect(() => decryptSecretValue('', keyA)).toThrow(/Invalid/);
    expect(() => decryptSecretValue('only.two', keyA)).toThrow(/Invalid/);
  });
});
