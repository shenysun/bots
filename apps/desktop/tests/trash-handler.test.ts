import {
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MachineBridgeClient,
  type MachineCredentialSource,
  type MachineWebSocketLike,
} from '../src/main/machine-bridge-client.js';
import { createDesktopTrashItemHandler } from '../src/main/trash-handler.js';

describe('createDesktopTrashItemHandler', () => {
  let rootDir: string;
  let testTrashDir: string;

  beforeEach(async () => {
    rootDir = await mkdtemp(path.join(tmpdir(), 'bots-trash-handler-'));
    testTrashDir = path.join(rootDir, 'test-trash');
    await mkdir(testTrashDir);
  });

  afterEach(async () => {
    await rm(rootDir, { recursive: true, force: true });
  });

  it('ignores BOTS_TEST_TRASH_DIR in packaged builds and unconditionally calls shellTrashItem', async () => {
    const targetFile = path.join(rootDir, 'doc.txt');
    await writeFile(targetFile, 'important', 'utf8');
    const shellTrashItem = vi.fn(async () => undefined);

    const handler = createDesktopTrashItemHandler({
      isPackaged: true,
      env: { BOTS_TEST_TRASH_DIR: testTrashDir },
      shellTrashItem,
    });

    await handler(targetFile);

    expect(shellTrashItem).toHaveBeenCalledTimes(1);
    expect(shellTrashItem).toHaveBeenCalledWith(targetFile);
    expect(await readdir(testTrashDir)).toEqual([]);
  });

  it('calls shellTrashItem in unpackaged builds when BOTS_TEST_TRASH_DIR is not set', async () => {
    const targetFile = path.join(rootDir, 'notes.md');
    await writeFile(targetFile, '# hello', 'utf8');
    const shellTrashItem = vi.fn(async () => undefined);

    const handler = createDesktopTrashItemHandler({
      isPackaged: false,
      env: {},
      shellTrashItem,
    });

    await handler(targetFile);

    expect(shellTrashItem).toHaveBeenCalledTimes(1);
    expect(shellTrashItem).toHaveBeenCalledWith(targetFile);
  });

  it('maps shellTrashItem rejections cleanly to TRASH_UNAVAILABLE without deleting the file', async () => {
    const targetFile = path.join(rootDir, 'keep.txt');
    await writeFile(targetFile, 'do not lose', 'utf8');
    const shellTrashItem = vi.fn(async () => {
      throw new Error('Trash unavailable on network volume');
    });

    const handler = createDesktopTrashItemHandler({
      isPackaged: true,
      env: {},
      shellTrashItem,
    });

    await expect(handler(targetFile)).rejects.toMatchObject({
      code: 'TRASH_UNAVAILABLE',
    });
    expect(await readFile(targetFile, 'utf8')).toBe('do not lose');
  });

  it('redirects cleanly into valid writable BOTS_TEST_TRASH_DIR with unique prefix + basename when unpackaged', async () => {
    const dirA = path.join(rootDir, 'a');
    const dirB = path.join(rootDir, 'b');
    await mkdir(dirA);
    await mkdir(dirB);
    const fileA = path.join(dirA, 'same.txt');
    const fileB = path.join(dirB, 'same.txt');
    await writeFile(fileA, 'first', 'utf8');
    await writeFile(fileB, 'second', 'utf8');
    const shellTrashItem = vi.fn(async () => undefined);

    const handler = createDesktopTrashItemHandler({
      isPackaged: false,
      env: { BOTS_TEST_TRASH_DIR: testTrashDir },
      shellTrashItem,
    });

    await handler(fileA);
    await handler(fileB);

    expect(shellTrashItem).not.toHaveBeenCalled();
    await expect(lstat(fileA)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(lstat(fileB)).rejects.toMatchObject({ code: 'ENOENT' });

    const trashedEntries = await readdir(testTrashDir);
    expect(trashedEntries).toHaveLength(2);
    expect(trashedEntries.every((name) => name.endsWith('-same.txt'))).toBe(
      true,
    );
    const contents = (
      await Promise.all(
        trashedEntries.map((name) =>
          readFile(path.join(testTrashDir, name), 'utf8'),
        ),
      )
    ).sort();
    expect(contents).toEqual(['first', 'second']);
  });

  it('fails with TRASH_UNAVAILABLE when unpackaged BOTS_TEST_TRASH_DIR is missing or not a directory', async () => {
    const targetFile = path.join(rootDir, 'safe.txt');
    const notADir = path.join(rootDir, 'not-a-dir');
    await writeFile(targetFile, 'intact', 'utf8');
    await writeFile(notADir, 'file', 'utf8');
    const shellTrashItem = vi.fn(async () => undefined);

    const missingDirHandler = createDesktopTrashItemHandler({
      isPackaged: false,
      env: { BOTS_TEST_TRASH_DIR: path.join(rootDir, 'does-not-exist') },
      shellTrashItem,
    });
    await expect(missingDirHandler(targetFile)).rejects.toMatchObject({
      code: 'TRASH_UNAVAILABLE',
    });

    const fileAsDirHandler = createDesktopTrashItemHandler({
      isPackaged: false,
      env: { BOTS_TEST_TRASH_DIR: notADir },
      shellTrashItem,
    });
    await expect(fileAsDirHandler(targetFile)).rejects.toMatchObject({
      code: 'TRASH_UNAVAILABLE',
    });

    expect(shellTrashItem).not.toHaveBeenCalled();
    expect(await readFile(targetFile, 'utf8')).toBe('intact');
  });

  it('MachineBridgeClient advertises delete_path by default and omits capabilities with custom toolHandler', async () => {
    const makeCreds = (): MachineCredentialSource => ({
      getSessionToken: async () => 'tok-cap',
      getOrCreateMachineId: async () => 'machine-cap-test',
      clearSessionToken: async () => undefined,
      onTokenChange: () => () => undefined,
    });

    const sentFrames: string[][] = [];
    const makeSocketFactory = () => {
      const sent: string[] = [];
      sentFrames.push(sent);
      return (_url: string): MachineWebSocketLike => {
        const ws: MachineWebSocketLike = {
          readyState: 1,
          onopen: null,
          onmessage: null,
          onclose: null,
          onerror: null,
          send: (data: string) => {
            sent.push(data);
          },
          close: () => undefined,
        };
        queueMicrotask(() => ws.onopen?.({}));
        return ws;
      };
    };
    const fetchFn = (async () =>
      new Response(JSON.stringify({ ticket: 't-cap' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })) as typeof fetch;

    const defaultClient = new MachineBridgeClient({
      serverBaseUrl: 'http://127.0.0.1:3000',
      serverMachineWsUrl: 'ws://127.0.0.1:3000/ws/machine',
      credentialStore: makeCreds(),
      appVersion: '0.1.0',
      fetchFn,
      createWebSocket: makeSocketFactory(),
    });
    const customClient = new MachineBridgeClient({
      serverBaseUrl: 'http://127.0.0.1:3000',
      serverMachineWsUrl: 'ws://127.0.0.1:3000/ws/machine',
      credentialStore: makeCreds(),
      appVersion: '0.1.0',
      toolHandler: async () => ({ ok: true }),
      fetchFn,
      createWebSocket: makeSocketFactory(),
    });

    defaultClient.start();
    customClient.start();
    await vi.waitFor(() => {
      expect(sentFrames[0]?.length).toBeGreaterThan(0);
      expect(sentFrames[1]?.length).toBeGreaterThan(0);
    });

    const defaultHello = JSON.parse(sentFrames[0]![0]!) as Record<string, unknown>;
    const customHello = JSON.parse(sentFrames[1]![0]!) as Record<string, unknown>;
    expect(defaultHello.capabilities).toEqual(['delete_path']);
    expect('capabilities' in customHello).toBe(false);

    defaultClient.dispose();
    customClient.dispose();
  });
});
