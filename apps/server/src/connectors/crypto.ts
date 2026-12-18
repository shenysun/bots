import {
  createCipheriv,
  createDecipheriv,
  hkdfSync,
  randomBytes,
} from 'node:crypto';

const ALGORITHM = 'aes-256-gcm';
const IV_BYTES = 12;
const KEY_BYTES = 32;
const HKDF_SALT = 'bots-mcp-connector-headers-v1';
const HKDF_INFO = 'aes-256-gcm';

export interface EncryptedPayload {
  readonly ciphertext: string;
  readonly headerKeys: string[];
}

/**
 * Derives a 32-byte AES-256-GCM key from `CONNECTOR_ENCRYPTION_KEY` or
 * falls back to `SESSION_SECRET` via HKDF-SHA256.
 */
export function deriveConnectorEncryptionKey(secret: string): Buffer {
  if (!secret || secret.length < 16) {
    throw new Error(
      'Connector encryption secret must be at least 16 characters long',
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
 * Encrypts a header map as `<ivB64>.<tagB64>.<ciphertextB64>` and returns
 * sorted non-secret header key names for display.
 */
export function encryptConnectorHeaders(
  headers: Readonly<Record<string, string>>,
  key: Buffer,
): EncryptedPayload {
  const entries = Object.entries(headers).filter(
    ([k, v]) => k.trim().length > 0 && v.length > 0,
  );
  const normalized: Record<string, string> = {};
  for (const [k, v] of entries) {
    normalized[k.trim()] = v;
  }
  const headerKeys = Object.keys(normalized).sort();
  if (headerKeys.length === 0) {
    return { ciphertext: '', headerKeys: [] };
  }

  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv(ALGORITHM, key, iv);
  const plaintext = Buffer.from(JSON.stringify(normalized), 'utf8');
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();

  return {
    ciphertext: `${iv.toString('base64')}.${tag.toString('base64')}.${encrypted.toString('base64')}`,
    headerKeys,
  };
}

/**
 * Decrypts a stored header ciphertext back into a `Record<string, string>`.
 */
export function decryptConnectorHeaders(
  ciphertext: string,
  key: Buffer,
): Record<string, string> {
  if (!ciphertext) {
    return {};
  }
  const parts = ciphertext.split('.');
  if (parts.length !== 3) {
    throw new Error('Invalid encrypted connector headers format');
  }
  const [ivB64, tagB64, dataB64] = parts as [string, string, string];
  const iv = Buffer.from(ivB64, 'base64');
  const tag = Buffer.from(tagB64, 'base64');
  const data = Buffer.from(dataB64, 'base64');

  const decipher = createDecipheriv(ALGORITHM, key, iv);
  decipher.setAuthTag(tag);
  const decrypted = Buffer.concat([decipher.update(data), decipher.final()]);
  const parsed: unknown = JSON.parse(decrypted.toString('utf8'));
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Decrypted connector headers must be an object');
  }
  const result: Record<string, string> = {};
  for (const [k, v] of Object.entries(parsed)) {
    if (typeof v === 'string') {
      result[k] = v;
    }
  }
  return result;
}

/**
 * Encrypts an arbitrary JSON-serializable object using AES-256-GCM.
 */
export function encryptConnectorSecretJson(value: unknown, key: Buffer): string {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv(ALGORITHM, key, iv);
  const plaintext = Buffer.from(JSON.stringify(value), 'utf8');
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${iv.toString('base64')}.${tag.toString('base64')}.${encrypted.toString('base64')}`;
}

/**
 * Decrypts a JSON ciphertext created by `encryptConnectorSecretJson`.
 */
export function decryptConnectorSecretJson<T>(
  ciphertext: string,
  key: Buffer,
): T | null {
  if (!ciphertext) {
    return null;
  }
  const parts = ciphertext.split('.');
  if (parts.length !== 3) {
    throw new Error('Invalid encrypted connector secret format');
  }
  const [ivB64, tagB64, dataB64] = parts as [string, string, string];
  const iv = Buffer.from(ivB64, 'base64');
  const tag = Buffer.from(tagB64, 'base64');
  const data = Buffer.from(dataB64, 'base64');

  const decipher = createDecipheriv(ALGORITHM, key, iv);
  decipher.setAuthTag(tag);
  const decrypted = Buffer.concat([decipher.update(data), decipher.final()]);
  return JSON.parse(decrypted.toString('utf8')) as T;
}
