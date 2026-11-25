import { randomUUID } from 'node:crypto';
import {
  chmod,
  mkdir,
  readFile,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises';
import { join } from 'node:path';

const STATE_FILENAME = 'desktop-auth-state.json';
const MAX_TOKEN_LENGTH = 4096;
const UUID_V4_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export interface SafeStorageLike {
  isEncryptionAvailable(): boolean;
  encryptString(plainText: string): Buffer;
  decryptString(encrypted: Buffer): string;
}

interface StoredSessionSecret {
  readonly scheme: 'safeStorage' | 'plain-fallback';
  readonly payloadBase64: string;
}

interface DesktopAuthStateRecord {
  readonly version: 1;
  readonly machineId: string;
  readonly session: StoredSessionSecret | null;
  readonly updatedAt: string;
}

export interface DesktopCredentialStoreOptions {
  readonly storageDir: string;
  readonly safeStorage: SafeStorageLike;
}

function isErrnoNoEnt(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: unknown }).code === 'ENOENT'
  );
}

export class DesktopCredentialStore {
  private readonly storageDir: string;
  private readonly stateFilePath: string;
  private readonly safeStorage: SafeStorageLike;
  private readonly listeners = new Set<(token: string | null) => void>();
  private opQueue: Promise<void> = Promise.resolve();

  constructor(options: DesktopCredentialStoreOptions) {
    this.storageDir = options.storageDir;
    this.stateFilePath = join(options.storageDir, STATE_FILENAME);
    this.safeStorage = options.safeStorage;
  }

  isEncryptionAvailable(): boolean {
    return this.safeStorage.isEncryptionAvailable();
  }

  onTokenChange(listener: (token: string | null) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  async getOrCreateMachineId(): Promise<string> {
    return this.runExclusive(async () => {
      const existing = await this.readRecord();
      if (existing) {
        return existing.machineId;
      }

      const initial: DesktopAuthStateRecord = {
        version: 1,
        machineId: randomUUID(),
        session: null,
        updatedAt: new Date().toISOString(),
      };
      await this.writeRecord(initial);
      return initial.machineId;
    });
  }

  async getSessionToken(): Promise<string | null> {
    return this.runExclusive(async () => {
      const existing = await this.readRecord();
      if (!existing?.session) {
        return null;
      }
      return this.unsealToken(existing.session);
    });
  }

  async setSessionToken(token: string): Promise<void> {
    if (typeof token !== 'string' || token.trim().length === 0) {
      throw new Error('Session token must be a non-empty string');
    }
    if (token.length > MAX_TOKEN_LENGTH) {
      throw new Error('Session token exceeds maximum allowed length');
    }
    const normalized = token.trim();

    await this.runExclusive(async () => {
      const existing = await this.readRecord();
      const nextRecord: DesktopAuthStateRecord = {
        version: 1,
        machineId: existing?.machineId ?? randomUUID(),
        session: this.sealToken(normalized),
        updatedAt: new Date().toISOString(),
      };
      await this.writeRecord(nextRecord);
      this.notifyListeners(normalized);
    });
  }

  async clearSessionToken(): Promise<void> {
    await this.runExclusive(async () => {
      const existing = await this.readRecord();
      const nextRecord: DesktopAuthStateRecord = {
        version: 1,
        machineId: existing?.machineId ?? randomUUID(),
        session: null,
        updatedAt: new Date().toISOString(),
      };
      await this.writeRecord(nextRecord);
      this.notifyListeners(null);
    });
  }

  private sealToken(token: string): StoredSessionSecret {
    if (this.safeStorage.isEncryptionAvailable()) {
      const encrypted = this.safeStorage.encryptString(token);
      return {
        scheme: 'safeStorage',
        payloadBase64: encrypted.toString('base64'),
      };
    }

    return {
      scheme: 'plain-fallback',
      payloadBase64: Buffer.from(token, 'utf8').toString('base64'),
    };
  }

  private unsealToken(secret: StoredSessionSecret): string | null {
    try {
      const payload = Buffer.from(secret.payloadBase64, 'base64');
      if (secret.scheme === 'safeStorage') {
        if (!this.safeStorage.isEncryptionAvailable()) {
          return null;
        }
        const plain = this.safeStorage.decryptString(payload);
        return plain.trim().length > 0 ? plain : null;
      }
      if (secret.scheme === 'plain-fallback') {
        const plain = payload.toString('utf8');
        return plain.trim().length > 0 ? plain : null;
      }
      return null;
    } catch {
      return null;
    }
  }

  private async readRecord(): Promise<DesktopAuthStateRecord | null> {
    let raw: string;
    try {
      raw = await readFile(this.stateFilePath, 'utf8');
    } catch (error) {
      if (isErrnoNoEnt(error)) {
        return null;
      }
      throw error;
    }

    let parsed: Partial<DesktopAuthStateRecord>;
    try {
      parsed = JSON.parse(raw) as Partial<DesktopAuthStateRecord>;
    } catch {
      throw new Error('Corrupted desktop credential state file');
    }

    if (
      typeof parsed !== 'object' ||
      parsed === null ||
      typeof parsed.machineId !== 'string' ||
      !UUID_V4_RE.test(parsed.machineId)
    ) {
      throw new Error('Invalid machineId in desktop credential state file');
    }

    const rawSession = parsed.session;
    const validSession =
      rawSession &&
      (rawSession.scheme === 'safeStorage' ||
        rawSession.scheme === 'plain-fallback') &&
      typeof rawSession.payloadBase64 === 'string'
        ? {
            scheme: rawSession.scheme,
            payloadBase64: rawSession.payloadBase64,
          }
        : null;

    return {
      version: 1,
      machineId: parsed.machineId,
      session: validSession,
      updatedAt:
        typeof parsed.updatedAt === 'string'
          ? parsed.updatedAt
          : new Date().toISOString(),
    };
  }

  private async writeRecord(record: DesktopAuthStateRecord): Promise<void> {
    await mkdir(this.storageDir, { recursive: true, mode: 0o700 });
    const tempPath = `${this.stateFilePath}.${randomUUID()}.tmp`;
    const serialized = `${JSON.stringify(record, null, 2)}\n`;
    try {
      await writeFile(tempPath, serialized, { encoding: 'utf8', mode: 0o600 });
      if (process.platform !== 'win32') {
        await chmod(tempPath, 0o600);
      }
      await rename(tempPath, this.stateFilePath);
    } catch (error) {
      await rm(tempPath, { force: true }).catch(() => undefined);
      throw error;
    }
  }

  private notifyListeners(token: string | null): void {
    for (const listener of this.listeners) {
      listener(token);
    }
  }

  private runExclusive<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.opQueue.then(fn, fn);
    this.opQueue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }
}
