import {
  createCipheriv,
  createDecipheriv,
  hkdfSync,
  randomBytes,
} from 'node:crypto';

const ALGORITHM = 'aes-256-gcm';
const IV_BYTES = 12;
const KEY_BYTES = 32;
const HKDF_SALT = 'bots-execution-secrets-v1';
const HKDF_INFO = 'aes-256-gcm';

/**
 * Derives a 32-byte AES-256-GCM key for Execution Secrets from
 * `CONNECTOR_ENCRYPTION_KEY ?? SESSION_SECRET` via HKDF-SHA256.
 */
export function deriveSecretEncryptionKey(secret: string): Buffer {
  if (!secret || secret.length < 16) {
    throw new Error(
      'Execution secret encryption root key must be at least 16 characters long',
    );
  }
  const derived = hkdfSync(
    'sha256',
    Buffer.from(secret, 'utf8'),
    Buffer.from(HKDF_SALT, 'utf8'),
    Buffer.from(HKDF_INFO, 'utf8'),
    KEY_BYTES,
  );
  return Buffer.from(derived);
}

/**
 * Encrypts a secret value as `<ivB64>.<tagB64>.<ciphertextB64>` using AES-256-GCM.
 */
export function encryptSecretValue(plaintext: string, key: Buffer): string {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv(ALGORITHM, key, iv);
  const encrypted = Buffer.concat([
    cipher.update(Buffer.from(plaintext, 'utf8')),
    cipher.final(),
  ]);
  const tag = cipher.getAuthTag();
  return `${iv.toString('base64')}.${tag.toString('base64')}.${encrypted.toString('base64')}`;
}

/**
 * Decrypts a stored `<ivB64>.<tagB64>.<ciphertextB64>` secret ciphertext.
 */
export function decryptSecretValue(ciphertext: string, key: Buffer): string {
  const parts = ciphertext.split('.');
  if (parts.length !== 3 || parts.some((part) => part.length === 0)) {
    throw new Error('Invalid encrypted execution secret format');
  }
  const [ivB64, tagB64, dataB64] = parts as [string, string, string];
  const iv = Buffer.from(ivB64, 'base64');
  const tag = Buffer.from(tagB64, 'base64');
  const data = Buffer.from(dataB64, 'base64');

  const decipher = createDecipheriv(ALGORITHM, key, iv);
  decipher.setAuthTag(tag);
  const decrypted = Buffer.concat([decipher.update(data), decipher.final()]);
  return decrypted.toString('utf8');
}
