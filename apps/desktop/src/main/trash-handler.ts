import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import {
  access,
  cp,
  lstat,
  rename,
  rm,
  stat,
  unlink,
} from 'node:fs/promises';
import path from 'node:path';
import { isNodeErrorCode } from './executor/path-guard.js';
import { DesktopToolError, type DesktopTrashItemFn } from './executor/types.js';

export interface DesktopTrashItemHandlerOptions {
  readonly isPackaged: boolean;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly shellTrashItem: (absolutePath: string) => Promise<void>;
}

async function moveIntoTestTrashDir(
  sourcePath: string,
  testTrashDir: string,
): Promise<void> {
  const resolvedTrashDir = path.resolve(testTrashDir);
  try {
    const dirInfo = await stat(resolvedTrashDir);
    if (!dirInfo.isDirectory()) {
      throw new Error(`"${resolvedTrashDir}" is not a directory`);
    }
    await access(resolvedTrashDir, constants.W_OK);
  } catch (err) {
    throw new DesktopToolError(
      'TRASH_UNAVAILABLE',
      `Invalid BOTS_TEST_TRASH_DIR "${resolvedTrashDir}": ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  const destPath = path.join(
    resolvedTrashDir,
    `${Date.now()}-${randomUUID().slice(0, 8)}-${path.basename(sourcePath)}`,
  );

  try {
    await rename(sourcePath, destPath);
  } catch (err) {
    if (!isNodeErrorCode(err, 'EXDEV')) {
      throw new DesktopToolError(
        'TRASH_UNAVAILABLE',
        `Failed to move "${sourcePath}" into test trash dir: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    // Cross-device fallback for isolated test mounts (never removes source unless copy succeeds).
    try {
      const info = await lstat(sourcePath);
      await cp(sourcePath, destPath, {
        recursive: true,
        verbatimSymlinks: true,
        errorOnExist: true,
      });
      if (info.isDirectory()) {
        await rm(sourcePath, { recursive: true, force: false });
      } else {
        await unlink(sourcePath);
      }
    } catch (copyErr) {
      await rm(destPath, { recursive: true, force: true }).catch(() => undefined);
      throw new DesktopToolError(
        'TRASH_UNAVAILABLE',
        `Failed to relocate "${sourcePath}" into test trash dir: ${copyErr instanceof Error ? copyErr.message : String(copyErr)}`,
      );
    }
  }
}

export function createDesktopTrashItemHandler(
  options: DesktopTrashItemHandlerOptions,
): DesktopTrashItemFn {
  const testTrashDir = options.isPackaged
    ? undefined
    : options.env?.BOTS_TEST_TRASH_DIR?.trim() || undefined;

  return async (absolutePath: string): Promise<void> => {
    if (testTrashDir) {
      await moveIntoTestTrashDir(absolutePath, testTrashDir);
      return;
    }

    try {
      await options.shellTrashItem(absolutePath);
    } catch (err) {
      if (err instanceof DesktopToolError && err.code === 'TRASH_UNAVAILABLE') {
        throw err;
      }
      throw new DesktopToolError(
        'TRASH_UNAVAILABLE',
        `Failed to move "${absolutePath}" to OS Trash: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  };
}
