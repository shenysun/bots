import { open, readdir, stat, type FileHandle } from 'node:fs/promises';
import path from 'node:path';
import { isNodeErrorCode, resolveTargetPath } from './path-guard.js';
import {
  assertAborted,
  DesktopToolError,
  globToRegExp,
  MAX_FIND_FILES,
  MAX_LIST_ENTRIES,
  MAX_READ_FILE_BYTES,
  MAX_READ_SCAN_BYTES,
  MAX_WALK_ENTRIES,
  shouldIgnoreWalkDir,
  truncateUtf8WithMarker,
  utf8ByteLength,
} from './types.js';

export { executeSearchContent } from './search-runner.js';

const READ_CHUNK_BYTES = 64 * 1024;

interface ReadFileWindowResult {
  readonly content: string;
  readonly totalLines: number;
  readonly startLine: number;
  readonly endLine: number;
  readonly truncated: boolean;
}

class LineWindowAccumulator {
  private readonly collected: string[] = [];
  private collectedBytes = 0;
  private totalLines = 0;
  private reachedLineLimit = false;
  private reachedByteLimit = false;
  private pendingLine = '';
  private hasSeenData = false;

  constructor(
    private readonly startLine: number,
    private readonly maxLines: number | undefined,
  ) {}

  pushChunk(text: string): void {
    this.hasSeenData = true;
    const combined = `${this.pendingLine}${text}`;
    const parts = combined.split('\n');
    this.pendingLine = parts.pop() ?? '';
    for (const line of parts) {
      this.acceptLine(line);
    }
  }

  finalize(stoppedAtScanLimit: boolean): ReadFileWindowResult {
    // Match String.prototype.split('\n') semantics: empty file has 1 empty line,
    // trailing '\n' leaves an empty string as the final line.
    if (!this.hasSeenData || !stoppedAtScanLimit) {
      this.acceptLine(this.pendingLine);
    }

    const slicedText = this.collected.join('\n');
    const truncatedResult = truncateUtf8WithMarker(
      slicedText,
      MAX_READ_FILE_BYTES,
    );
    const endLine =
      this.collected.length > 0
        ? this.startLine + this.collected.length - 1
        : this.startLine - 1;

    return {
      content: truncatedResult.text,
      totalLines: this.totalLines,
      startLine: this.startLine,
      endLine,
      truncated:
        stoppedAtScanLimit ||
        truncatedResult.truncated ||
        this.reachedByteLimit ||
        this.startLine - 1 + this.collected.length < this.totalLines,
    };
  }

  private acceptLine(line: string): void {
    this.totalLines += 1;
    if (
      this.totalLines < this.startLine ||
      this.reachedLineLimit ||
      this.reachedByteLimit
    ) {
      return;
    }
    if (this.maxLines !== undefined && this.collected.length >= this.maxLines) {
      this.reachedLineLimit = true;
      return;
    }
    const lineBytes = utf8ByteLength(line) + 1;
    if (
      this.collectedBytes + lineBytes > MAX_READ_FILE_BYTES &&
      this.collected.length > 0
    ) {
      this.reachedByteLimit = true;
      return;
    }
    this.collected.push(line);
    this.collectedBytes += lineBytes;
  }
}

function assertRegularFileStat(
  info: { isFile(): boolean; isDirectory(): boolean },
  targetPath: string,
): void {
  if (info.isFile()) return;
  const kind = info.isDirectory() ? 'directory' : 'non-regular file';
  throw new DesktopToolError(
    'VALIDATION_ERROR',
    `Path is a ${kind}, not a regular file: ${targetPath}`,
  );
}

async function openRegularHandle(targetPath: string): Promise<FileHandle> {
  try {
    return await open(targetPath, 'r');
  } catch (err) {
    if (isNodeErrorCode(err, 'ENOENT')) {
      throw new DesktopToolError('NOT_FOUND', `File not found: ${targetPath}`);
    }
    throw new DesktopToolError(
      'EXECUTION_ERROR',
      `Failed to open file "${targetPath}": ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

async function openVerifiedRegularFile(
  targetPath: string,
): Promise<FileHandle> {
  // Check stat() before open() so opening a POSIX FIFO never blocks in open(O_RDONLY).
  let preInfo;
  try {
    preInfo = await stat(targetPath);
  } catch (err) {
    if (isNodeErrorCode(err, 'ENOENT')) {
      throw new DesktopToolError('NOT_FOUND', `File not found: ${targetPath}`);
    }
    throw new DesktopToolError(
      'EXECUTION_ERROR',
      `Failed to stat file "${targetPath}": ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  assertRegularFileStat(preInfo, targetPath);

  const handle = await openRegularHandle(targetPath);
  try {
    assertRegularFileStat(await handle.stat(), targetPath);
    return handle;
  } catch (err) {
    await handle.close().catch(() => undefined);
    throw err;
  }
}

async function readRegularFileWindow(
  handle: FileHandle,
  startLine: number,
  maxLines: number | undefined,
  signal?: AbortSignal,
): Promise<ReadFileWindowResult> {
  const accumulator = new LineWindowAccumulator(startLine, maxLines);
  const decoder = new TextDecoder('utf-8', { fatal: false });
  const chunkBuf = Buffer.allocUnsafe(READ_CHUNK_BYTES);
  let totalBytesRead = 0;
  let stoppedAtScanLimit = false;

  while (true) {
    assertAborted(signal);
    const remainingBudget = MAX_READ_SCAN_BYTES - totalBytesRead;
    if (remainingBudget <= 0) {
      stoppedAtScanLimit = true;
      break;
    }
    const toRead = Math.min(READ_CHUNK_BYTES, remainingBudget);
    const { bytesRead } = await handle.read(chunkBuf, 0, toRead, null);
    assertAborted(signal);
    if (bytesRead === 0) {
      break;
    }
    totalBytesRead += bytesRead;
    accumulator.pushChunk(decoder.decode(chunkBuf.subarray(0, bytesRead), { stream: true }));
  }

  const tail = decoder.decode();
  if (tail.length > 0) {
    accumulator.pushChunk(tail);
  }
  return accumulator.finalize(stoppedAtScanLimit);
}

export async function executeReadFile(
  args: { path: string; offset?: number; limit?: number },
  defaultCwd: string,
  signal?: AbortSignal,
): Promise<{
  path: string;
  content: string;
  totalLines: number;
  startLine: number;
  endLine: number;
  truncated: boolean;
}> {
  assertAborted(signal);
  const targetPath = resolveTargetPath(args.path, defaultCwd);
  const handle = await openVerifiedRegularFile(targetPath);
  try {
    const startLine = Math.max(1, args.offset ?? 1);
    const windowResult = await readRegularFileWindow(
      handle,
      startLine,
      args.limit,
      signal,
    );
    return { path: targetPath, ...windowResult };
  } finally {
    await handle.close().catch(() => undefined);
  }
}

interface DirEntryItem {
  readonly name: string;
  readonly path: string;
  readonly type: 'file' | 'dir';
  readonly size?: number;
}

export async function executeListDirectory(
  args: { path?: string },
  defaultCwd: string,
  signal?: AbortSignal,
): Promise<{ path: string; entries: DirEntryItem[]; truncated: boolean }> {
  assertAborted(signal);
  const targetPath = args.path
    ? resolveTargetPath(args.path, defaultCwd)
    : defaultCwd;

  let dirents;
  try {
    dirents = await readdir(targetPath, { withFileTypes: true });
  } catch (err) {
    if (isNodeErrorCode(err, 'ENOENT')) {
      throw new DesktopToolError('NOT_FOUND', `Directory not found: ${targetPath}`);
    }
    throw new DesktopToolError(
      'VALIDATION_ERROR',
      `Cannot list directory "${targetPath}": ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  const entries: DirEntryItem[] = [];
  for (const dirent of dirents) {
    assertAborted(signal);
    const entryPath = path.join(targetPath, dirent.name);
    if (dirent.isDirectory()) {
      entries.push({ name: dirent.name, path: entryPath, type: 'dir' });
    } else if (dirent.isFile() || dirent.isSymbolicLink()) {
      const info = await stat(entryPath).catch(() => null);
      if (!info) continue;
      if (info.isDirectory()) {
        entries.push({ name: dirent.name, path: entryPath, type: 'dir' });
      } else if (info.isFile()) {
        entries.push({ name: dirent.name, path: entryPath, type: 'file', size: info.size });
      }
    }
  }

  entries.sort((a, b) => a.name.localeCompare(b.name));
  const truncated = entries.length > MAX_LIST_ENTRIES;
  return {
    path: targetPath,
    entries: entries.slice(0, MAX_LIST_ENTRIES),
    truncated,
  };
}

async function assertWalkBaseDir(basePath: string): Promise<void> {
  try {
    const info = await stat(basePath);
    if (!info.isDirectory()) {
      throw new DesktopToolError(
        'VALIDATION_ERROR',
        `Base path is not a directory: ${basePath}`,
      );
    }
  } catch (err) {
    if (err instanceof DesktopToolError) throw err;
    if (isNodeErrorCode(err, 'ENOENT')) {
      throw new DesktopToolError('NOT_FOUND', `Directory not found: ${basePath}`);
    }
    throw new DesktopToolError(
      'EXECUTION_ERROR',
      `Failed to access directory "${basePath}": ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

export async function executeFindFiles(
  args: { pattern: string; path?: string },
  defaultCwd: string,
  signal?: AbortSignal,
): Promise<{ basePath: string; files: string[]; truncated: boolean }> {
  assertAborted(signal);
  const basePath = args.path
    ? resolveTargetPath(args.path, defaultCwd)
    : defaultCwd;
  await assertWalkBaseDir(basePath);

  const matcher = globToRegExp(args.pattern);
  const files: string[] = [];
  let truncated = false;
  let visitedEntries = 0;

  async function walk(dir: string): Promise<void> {
    if (files.length >= MAX_FIND_FILES || visitedEntries >= MAX_WALK_ENTRIES) {
      truncated = true;
      return;
    }
    assertAborted(signal);
    const dirents = await readdir(dir, { withFileTypes: true }).catch(() => []);
    dirents.sort((a, b) => a.name.localeCompare(b.name));

    for (const dirent of dirents) {
      if (files.length >= MAX_FIND_FILES || visitedEntries >= MAX_WALK_ENTRIES) {
        truncated = true;
        return;
      }
      assertAborted(signal);
      visitedEntries += 1;
      const entryPath = path.join(dir, dirent.name);
      if (dirent.isDirectory()) {
        if (!shouldIgnoreWalkDir(dir, dirent.name)) {
          await walk(entryPath);
        }
      } else if (dirent.isFile()) {
        const rel = path.relative(basePath, entryPath).replaceAll('\\', '/');
        if (matcher.test(rel) || matcher.test(dirent.name)) {
          files.push(entryPath);
        }
      }
    }
  }

  await walk(basePath);
  return { basePath, files, truncated };
}
