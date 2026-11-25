import { lstat, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { DesktopToolError, MAX_PATH_LENGTH } from './types.js';

export function isNodeErrorCode(err: unknown, code: string): boolean {
  return (
    err !== null &&
    typeof err === 'object' &&
    'code' in err &&
    err.code === code
  );
}

export function resolveTargetPath(rawPath: string, defaultCwd: string): string {
  if (rawPath.includes('\0')) {
    throw new DesktopToolError(
      'VALIDATION_ERROR',
      'Path must not contain null bytes.',
    );
  }
  if (rawPath.length > MAX_PATH_LENGTH) {
    throw new DesktopToolError(
      'VALIDATION_ERROR',
      `Path exceeds maximum length of ${MAX_PATH_LENGTH} characters.`,
    );
  }

  const home = homedir();
  let expanded = rawPath;
  if (rawPath === '~') {
    expanded = home;
  } else if (rawPath.startsWith('~/') || rawPath.startsWith('~\\')) {
    expanded = path.join(home, rawPath.slice(2));
  }

  return path.resolve(defaultCwd, expanded);
}

async function resolveSymlinkTarget(linkPath: string): Promise<string> {
  try {
    return await realpath(linkPath);
  } catch (err) {
    if (isNodeErrorCode(err, 'ENOENT')) {
      throw new DesktopToolError(
        'PATH_ESCAPE',
        `Refusing to traverse dangling symlink: ${linkPath}`,
      );
    }
    if (isNodeErrorCode(err, 'ELOOP')) {
      throw new DesktopToolError(
        'PATH_ESCAPE',
        `Refusing to traverse cyclic symlink: ${linkPath}`,
      );
    }
    throw new DesktopToolError(
      'PATH_ESCAPE',
      `Failed to resolve symlink "${linkPath}": ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

async function assertExistingAncestorIsDir(cursor: string): Promise<void> {
  const info = await lstat(cursor);
  if (info.isSymbolicLink()) {
    const resolved = await resolveSymlinkTarget(cursor);
    const targetInfo = await stat(resolved);
    if (!targetInfo.isDirectory()) {
      throw new DesktopToolError(
        'VALIDATION_ERROR',
        `Ancestor path is not a directory: ${cursor}`,
      );
    }
    return;
  }
  if (!info.isDirectory()) {
    throw new DesktopToolError(
      'VALIDATION_ERROR',
      `Ancestor path is not a directory: ${cursor}`,
    );
  }
}

async function assertAncestorChainSafe(parentDir: string): Promise<void> {
  let cursor = parentDir;
  while (true) {
    try {
      await assertExistingAncestorIsDir(cursor);
      return;
    } catch (err) {
      if (err instanceof DesktopToolError) throw err;
      if (isNodeErrorCode(err, 'ELOOP')) {
        throw new DesktopToolError(
          'PATH_ESCAPE',
          `Cyclic symlink detected in path: ${cursor}`,
        );
      }
      if (isNodeErrorCode(err, 'ENOENT')) {
        const next = path.dirname(cursor);
        if (next === cursor) return;
        cursor = next;
        continue;
      }
      throw new DesktopToolError(
        'EXECUTION_ERROR',
        `Failed to inspect ancestor path "${cursor}": ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
}

export interface SafeWriteTargetInfo {
  readonly resolvedPath: string;
  readonly existingMode: number | undefined;
}

async function inspectExistingTarget(
  targetPath: string,
): Promise<SafeWriteTargetInfo> {
  const info = await lstat(targetPath);
  if (info.isDirectory()) {
    throw new DesktopToolError(
      'VALIDATION_ERROR',
      `Cannot overwrite directory: ${targetPath}`,
    );
  }
  if (info.isSymbolicLink()) {
    const resolved = await resolveSymlinkTarget(targetPath);
    const targetInfo = await stat(resolved);
    if (targetInfo.isDirectory()) {
      throw new DesktopToolError(
        'VALIDATION_ERROR',
        `Refusing to overwrite directory through symlink: ${targetPath}`,
      );
    }
    if (!targetInfo.isFile()) {
      throw new DesktopToolError(
        'VALIDATION_ERROR',
        `Refusing to overwrite non-regular file through symlink: ${targetPath}`,
      );
    }
    // Write atomically to the real target path so the symlink itself stays intact
    return { resolvedPath: resolved, existingMode: targetInfo.mode & 0o777 };
  }
  if (!info.isFile()) {
    throw new DesktopToolError(
      'VALIDATION_ERROR',
      `Refusing to overwrite non-regular file: ${targetPath}`,
    );
  }
  return { resolvedPath: targetPath, existingMode: info.mode & 0o777 };
}

/**
 * Validates that a write/edit target is not an existing directory,
 * dangling symlink, cyclic symlink, or symlink pointing to a non-regular file.
 * For symlinks pointing to a regular file, resolves to the real file path so
 * atomic replacement preserves the symlink itself.
 */
export async function assertSafeWriteTarget(
  targetPath: string,
): Promise<SafeWriteTargetInfo> {
  await assertAncestorChainSafe(path.dirname(targetPath));

  try {
    return await inspectExistingTarget(targetPath);
  } catch (err) {
    if (err instanceof DesktopToolError) throw err;
    if (isNodeErrorCode(err, 'ENOENT')) {
      return { resolvedPath: targetPath, existingMode: undefined };
    }
    if (isNodeErrorCode(err, 'ELOOP')) {
      throw new DesktopToolError(
        'PATH_ESCAPE',
        `Cyclic symlink at target path: ${targetPath}`,
      );
    }
    throw new DesktopToolError(
      'EXECUTION_ERROR',
      `Failed to inspect target path "${targetPath}": ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}
