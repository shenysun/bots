import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DesktopCredentialStore,
  type SafeStorageLike,
} from '../src/main/credential-store.js';

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function createFakeSafeStorage(options?: {
  available?: boolean;
  failDecrypt?: boolean;
}): SafeStorageLike {
  let available = options?.available ?? true;
  const failDecrypt = options?.failDecrypt ?? false;
  return {
    isEncryptionAvailable: () => available,
    encryptString: (plainText) =>
      Buffer.from(`enc:${Buffer.from(plainText, 'utf8').toString('hex')}`, 'utf8'),
    decryptString: (encrypted) => {
      if (failDecrypt || !available) {
        throw new Error('Keyring locked or unavailable');
      }
      const raw = encrypted.toString('utf8');
      if (!raw.startsWith('enc:')) {
        throw new Error('Corrupted ciphertext');
      }
      return Buffer.from(raw.slice(4), 'hex').toString('utf8');
    },
  };
}

describe('DesktopCredentialStore', () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    for (const dir of tempDirs) {
      await rm(dir, { recursive: true, force: true });
    }
    tempDirs.length = 0;
  });

  async function makeTempDir(): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), 'bots-desktop-cred-'));
    tempDirs.push(dir);
    return dir;
  }

  it('generates persistent UUID machineId, encrypts sessionToken via safeStorage, and wipes token on logout while preserving machineId', async () => {
    const dir = await makeTempDir();
    const safeStorage = createFakeSafeStorage({ available: true });
    const store1 = new DesktopCredentialStore({
      storageDir: dir,
      safeStorage,
    });

    const observedTokens: Array<string | null> = [];
    const unsubscribe = store1.onTokenChange((token) => {
      observedTokens.push(token);
    });

    const machineId1 = await store1.getOrCreateMachineId();
    expect(machineId1).toMatch(UUID_RE);
    expect(await store1.getSessionToken()).toBeNull();

    const secretToken = 'secret-session-token-xyz-987';
    await store1.setSessionToken(secretToken);
    expect(observedTokens).toEqual([secretToken]);

    // Verify raw file on disk never contains plaintext token and uses 0600 mode on POSIX
    const stateFile = join(dir, 'desktop-auth-state.json');
    const rawDiskJson = await readFile(stateFile, 'utf8');
    expect(rawDiskJson).not.toContain(secretToken);
    expect(rawDiskJson).toContain('"scheme": "safeStorage"');

    if (process.platform !== 'win32') {
      const fileStat = await stat(stateFile);
      expect(fileStat.mode & 0o777).toBe(0o600);
    }

    // Re-open store (simulating app restart): restores exact same machineId and decrypted token
    const store2 = new DesktopCredentialStore({
      storageDir: dir,
      safeStorage,
    });
    expect(await store2.getOrCreateMachineId()).toBe(machineId1);
    expect(await store2.getSessionToken()).toBe(secretToken);

    // Logout wipes token on disk while preserving machineId
    await store1.clearSessionToken();
    expect(observedTokens).toEqual([secretToken, null]);
    unsubscribe();

    const store3 = new DesktopCredentialStore({
      storageDir: dir,
      safeStorage,
    });
    expect(await store3.getSessionToken()).toBeNull();
    expect(await store3.getOrCreateMachineId()).toBe(machineId1);
  });

  it('gracefully falls back when OS keyring is unavailable and never crashes if decryption fails', async () => {
    const dir = await makeTempDir();
    const unavailableStorage = createFakeSafeStorage({ available: false });
    const fallbackStore = new DesktopCredentialStore({
      storageDir: dir,
      safeStorage: unavailableStorage,
    });

    const machineId = await fallbackStore.getOrCreateMachineId();
    await fallbackStore.setSessionToken('fallback-token-123');

    const reloadedFallback = new DesktopCredentialStore({
      storageDir: dir,
      safeStorage: unavailableStorage,
    });
    expect(await reloadedFallback.getOrCreateMachineId()).toBe(machineId);
    expect(await reloadedFallback.getSessionToken()).toBe('fallback-token-123');

    // Now write encrypted token, then reload with broken keyring -> returns null safely
    const dir2 = await makeTempDir();
    const workingKeyring = createFakeSafeStorage({ available: true });
    const encryptedStore = new DesktopCredentialStore({
      storageDir: dir2,
      safeStorage: workingKeyring,
    });
    await encryptedStore.setSessionToken('encrypted-tok');

    const brokenKeyring = createFakeSafeStorage({
      available: true,
      failDecrypt: true,
    });
    const brokenStore = new DesktopCredentialStore({
      storageDir: dir2,
      safeStorage: brokenKeyring,
    });
    expect(await brokenStore.getSessionToken()).toBeNull();
  });

  it('rejects empty session tokens', async () => {
    const dir = await makeTempDir();
    const store = new DesktopCredentialStore({
      storageDir: dir,
      safeStorage: createFakeSafeStorage({ available: true }),
    });

    await expect(store.setSessionToken('   ')).rejects.toThrow(/non-empty/i);
  });

  it('refuses to overwrite machineId when an existing state file is corrupted', async () => {
    const dir = await makeTempDir();
    await writeFile(join(dir, 'desktop-auth-state.json'), '{not-json', 'utf8');

    const store = new DesktopCredentialStore({
      storageDir: dir,
      safeStorage: createFakeSafeStorage({ available: true }),
    });

    await expect(store.getOrCreateMachineId()).rejects.toThrow(/Corrupted/);
  });
});
