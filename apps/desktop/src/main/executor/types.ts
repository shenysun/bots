import { MachineToolExecutionError } from '@bots/client-core';
import type { BrowserController } from './browser-controller.js';
import {
  DEFAULT_SHELL_TIMEOUT_MS,
  globToRegExp,
  IGNORED_WALK_DIRS,
  MAX_COMMAND_LENGTH,
  MAX_EDIT_FILE_BYTES,
  MAX_FIND_FILES,
  MAX_LIST_ENTRIES,
  MAX_PATH_LENGTH,
  MAX_READ_FILE_BYTES,
  MAX_SEARCH_LINE_LENGTH,
  MAX_SEARCH_MATCHES,
  MAX_SHELL_OUTPUT_BYTES,
  MAX_SHELL_TIMEOUT_MS,
  MAX_WRITE_FILE_BYTES,
  measureUtf8Budget,
  resolveShellTimeoutMs as resolveProtocolShellTimeoutMs,
  TRUNCATION_MARKER,
  truncateUtf8WithMarker,
  utf8ByteLength,
  type MachineToolErrorCode,
} from '@bots/protocol';

export {
  DEFAULT_SHELL_TIMEOUT_MS,
  globToRegExp,
  IGNORED_WALK_DIRS,
  MAX_COMMAND_LENGTH,
  MAX_EDIT_FILE_BYTES,
  MAX_FIND_FILES,
  MAX_LIST_ENTRIES,
  MAX_PATH_LENGTH,
  MAX_READ_FILE_BYTES,
  MAX_SEARCH_LINE_LENGTH,
  MAX_SEARCH_MATCHES,
  MAX_SHELL_OUTPUT_BYTES,
  MAX_SHELL_TIMEOUT_MS,
  MAX_WRITE_FILE_BYTES,
  measureUtf8Budget,
  resolveProtocolShellTimeoutMs,
  TRUNCATION_MARKER,
  truncateUtf8WithMarker,
  utf8ByteLength,
};

export const MAX_WALK_ENTRIES = 10_000;
export const MAX_READ_SCAN_BYTES = 16 * 1024 * 1024;
export const MAX_SEARCH_FILE_BYTES = 2 * 1024 * 1024;
export const DEFAULT_SEARCH_TIMEOUT_MS = 15_000;

export const DESKTOP_IGNORED_DIR_NAMES = new Set([
  ...IGNORED_WALK_DIRS,
  '.Trash',
  '.cache',
  'AppData',
]);

export function shouldIgnoreWalkDir(parentDir: string, dirName: string): boolean {
  if (DESKTOP_IGNORED_DIR_NAMES.has(dirName)) {
    return true;
  }
  if (dirName === 'Caches' && parentDir.endsWith('/Library')) {
    return true;
  }
  if (dirName === 'Caches' && parentDir.endsWith('\\Library')) {
    return true;
  }
  return false;
}

export class DesktopToolError extends MachineToolExecutionError {
  constructor(code: MachineToolErrorCode, message: string) {
    super(code, message);
    this.name = 'DesktopToolError';
  }
}

export type DesktopTrashItemFn = (absolutePath: string) => Promise<void>;

export interface DesktopExecutorOptions {
  readonly defaultCwd?: string;
  readonly browserController?: BrowserController;
  readonly trashItem?: DesktopTrashItemFn;
}

export function assertAborted(signal?: AbortSignal): void {
  if (!signal?.aborted) {
    return;
  }
  const reason = signal.reason;
  if (
    reason instanceof DesktopToolError ||
    reason instanceof MachineToolExecutionError
  ) {
    throw reason;
  }
  throw new DesktopToolError(
    'EXECUTION_ERROR',
    reason instanceof Error ? reason.message : 'Operation aborted',
  );
}
