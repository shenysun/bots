import { randomUUID } from 'node:crypto';
import {
  chmod,
  mkdir,
  open,
  rename,
  rm,
  stat,
  type FileHandle,
} from 'node:fs/promises';
import path from 'node:path';
import {
  assertSafeWriteTarget,
  isNodeErrorCode,
  resolveTargetPath,
} from './path-guard.js';
import {
  assertAborted,
  DesktopToolError,
  MAX_EDIT_FILE_BYTES,
  MAX_WRITE_FILE_BYTES,
  measureUtf8Budget,
} from './types.js';

const utf8FatalDecoder = new TextDecoder('utf-8', { fatal: true });

export function assertWriteContentBudget(content: string): number {
  const budget = measureUtf8Budget(content, MAX_WRITE_FILE_BYTES);
  if (!budget.ok) {
    throw new DesktopToolError(
      'PAYLOAD_TOO_LARGE',
      `File content exceeds maximum write limit of ${MAX_WRITE_FILE_BYTES} bytes (received ${budget.bytes} bytes).`,
    );
  }
  return budget.bytes;
}

export async function atomicWriteFile(
  targetPath: string,
  content: string,
  existingMode: number | undefined,
  signal?: AbortSignal,
): Promise<number> {
  const bytesWritten = assertWriteContentBudget(content);
  assertAborted(signal);

  const parentDir = path.dirname(targetPath);
  await mkdir(parentDir, { recursive: true });
  assertAborted(signal);

  const tmpPath = path.join(parentDir, `.bots-tmp-${randomUUID()}`);
  let handle: FileHandle | null = null;
  let renamed = false;

  try {
    handle = await open(tmpPath, 'wx', existingMode ?? 0o666);
    assertAborted(signal);
    await handle.writeFile(content, 'utf8');
    assertAborted(signal);
    await handle.sync();
    await handle.close();
    handle = null;

    if (existingMode !== undefined) {
      await chmod(tmpPath, existingMode);
    }
    assertAborted(signal);
    await rename(tmpPath, targetPath);
    renamed = true;
    return bytesWritten;
  } finally {
    if (handle !== null) {
      await handle.close().catch(() => undefined);
    }
    if (!renamed) {
      await rm(tmpPath, { force: true }).catch(() => undefined);
    }
  }
}

export async function executeWriteFile(
  args: { path: string; content: string },
  defaultCwd: string,
  signal?: AbortSignal,
): Promise<{ path: string; bytesWritten: number }> {
  assertAborted(signal);
  const targetPath = resolveTargetPath(args.path, defaultCwd);
  assertWriteContentBudget(args.content);

  const safeTarget = await assertSafeWriteTarget(targetPath);
  const bytesWritten = await atomicWriteFile(
    safeTarget.resolvedPath,
    args.content,
    safeTarget.existingMode,
    signal,
  );
  return { path: targetPath, bytesWritten };
}

async function openRegularEditHandle(
  resolvedPath: string,
  displayPath: string,
): Promise<FileHandle> {
  // Check stat() before open() so opening a POSIX FIFO never blocks in open(O_RDONLY).
  const preInfo = await stat(resolvedPath);
  if (!preInfo.isFile()) {
    throw new DesktopToolError(
      'VALIDATION_ERROR',
      `Path is not a regular file: ${displayPath}`,
    );
  }
  const handle = await open(resolvedPath, 'r');
  try {
    const info = await handle.stat();
    if (!info.isFile()) {
      throw new DesktopToolError(
        'VALIDATION_ERROR',
        `Path is not a regular file: ${displayPath}`,
      );
    }
    if (info.size > MAX_EDIT_FILE_BYTES) {
      throw new DesktopToolError(
        'PAYLOAD_TOO_LARGE',
        `File exceeds maximum edit limit of ${MAX_EDIT_FILE_BYTES} bytes (file size ${info.size} bytes).`,
      );
    }
    return handle;
  } catch (err) {
    await handle.close().catch(() => undefined);
    throw err;
  }
}

function decodeUtf8EditBytes(bytes: Buffer, displayPath: string): string {
  if (bytes.includes(0)) {
    throw new DesktopToolError(
      'VALIDATION_ERROR',
      `Refusing to edit binary file containing NUL bytes: ${displayPath}`,
    );
  }
  try {
    return utf8FatalDecoder.decode(bytes);
  } catch {
    throw new DesktopToolError(
      'VALIDATION_ERROR',
      `Refusing to edit non-UTF-8 file: ${displayPath}`,
    );
  }
}

async function readRegularUtf8ForEdit(
  resolvedPath: string,
  displayPath: string,
  signal?: AbortSignal,
): Promise<string> {
  let handle: FileHandle | null = null;
  try {
    handle = await openRegularEditHandle(resolvedPath, displayPath);
    assertAborted(signal);
    const bytes = await handle.readFile();
    assertAborted(signal);
    return decodeUtf8EditBytes(bytes, displayPath);
  } catch (err) {
    if (err instanceof DesktopToolError) throw err;
    if (isNodeErrorCode(err, 'ENOENT')) {
      throw new DesktopToolError('NOT_FOUND', `File not found: ${displayPath}`);
    }
    throw new DesktopToolError(
      'EXECUTION_ERROR',
      `Failed to read file "${displayPath}": ${err instanceof Error ? err.message : String(err)}`,
    );
  } finally {
    if (handle !== null) {
      await handle.close().catch(() => undefined);
    }
  }
}

function applyTextReplacement(
  existing: string,
  oldText: string,
  newText: string,
  replaceAll: boolean | undefined,
  targetPath: string,
): { updated: string; replacements: number } {
  const occurrences = existing.split(oldText).length - 1;
  if (occurrences === 0) {
    throw new DesktopToolError('EDIT_CONFLICT', `oldText not found in "${targetPath}".`);
  }
  if (!replaceAll && occurrences > 1) {
    throw new DesktopToolError(
      'EDIT_CONFLICT',
      `oldText matched ${occurrences} times in "${targetPath}". Provide more context or set replaceAll=true.`,
    );
  }
  const updated = replaceAll
    ? existing.replaceAll(oldText, () => newText)
    : existing.replace(oldText, () => newText);
  return { updated, replacements: replaceAll ? occurrences : 1 };
}

export async function executeEditFile(
  args: {
    path: string;
    oldText: string;
    newText: string;
    replaceAll?: boolean;
  },
  defaultCwd: string,
  signal?: AbortSignal,
): Promise<{ path: string; replacements: number }> {
  assertAborted(signal);
  if (args.oldText.length === 0) {
    throw new DesktopToolError('VALIDATION_ERROR', 'oldText must not be empty.');
  }

  const targetPath = resolveTargetPath(args.path, defaultCwd);
  const safeTarget = await assertSafeWriteTarget(targetPath);
  if (safeTarget.existingMode === undefined) {
    throw new DesktopToolError('NOT_FOUND', `File not found: ${targetPath}`);
  }

  const existing = await readRegularUtf8ForEdit(
    safeTarget.resolvedPath,
    targetPath,
    signal,
  );
  const { updated, replacements } = applyTextReplacement(
    existing,
    args.oldText,
    args.newText,
    args.replaceAll,
    targetPath,
  );
  await atomicWriteFile(
    safeTarget.resolvedPath,
    updated,
    safeTarget.existingMode,
    signal,
  );
  return { path: targetPath, replacements };
}
