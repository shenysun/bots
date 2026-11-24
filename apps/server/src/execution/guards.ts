import { ExecutionTargetError } from './types.js';

export const MAX_TOOL_ARGS_BYTES = 256 * 1024;
export const MAX_PATH_LENGTH = 1024;
export const MAX_COMMAND_LENGTH = 16_384;
export const DEFAULT_SHELL_TIMEOUT_MS = 30_000;
export const MAX_SHELL_TIMEOUT_MS = 120_000;
export const MAX_SHELL_OUTPUT_BYTES = 64 * 1024;
export const MAX_READ_FILE_BYTES = 256 * 1024;
export const MAX_WRITE_FILE_BYTES = 256 * 1024;
export const MAX_LIST_ENTRIES = 200;
export const MAX_FIND_FILES = 200;
export const MAX_SEARCH_MATCHES = 100;
export const MAX_SEARCH_LINE_LENGTH = 500;
export const TRUNCATION_MARKER = '\n[output truncated]';

export const IGNORED_WALK_DIRS = new Set([
  'node_modules',
  '.git',
  '.next',
  'dist',
  'build',
  '.turbo',
  '__pycache__',
  '.venv',
]);

export function assertToolArgsBudget(rawArgs: unknown): void {
  let serialized: string;
  try {
    serialized = JSON.stringify(rawArgs ?? {});
  } catch {
    throw new ExecutionTargetError(
      'VALIDATION_ERROR',
      'Tool arguments must be JSON-serializable.',
    );
  }
  const bytes = Buffer.byteLength(serialized, 'utf8');
  if (bytes > MAX_TOOL_ARGS_BYTES) {
    throw new ExecutionTargetError(
      'PAYLOAD_TOO_LARGE',
      `Tool arguments exceed maximum budget of ${MAX_TOOL_ARGS_BYTES} bytes (received ${bytes} bytes).`,
    );
  }
}

export function assertPathLength(rawPath: string): void {
  if (rawPath.length > MAX_PATH_LENGTH) {
    throw new ExecutionTargetError(
      'VALIDATION_ERROR',
      `Path exceeds maximum length of ${MAX_PATH_LENGTH} characters.`,
    );
  }
}

export function assertCommandLength(command: string): void {
  if (command.trim().length === 0) {
    throw new ExecutionTargetError(
      'VALIDATION_ERROR',
      'Shell command must not be empty.',
    );
  }
  if (command.length > MAX_COMMAND_LENGTH) {
    throw new ExecutionTargetError(
      'PAYLOAD_TOO_LARGE',
      `Shell command exceeds maximum length of ${MAX_COMMAND_LENGTH} characters.`,
    );
  }
}

export function resolveShellTimeoutMs(requestedTimeoutMs?: number): number {
  if (requestedTimeoutMs === undefined) {
    return DEFAULT_SHELL_TIMEOUT_MS;
  }
  if (!Number.isFinite(requestedTimeoutMs) || requestedTimeoutMs <= 0) {
    throw new ExecutionTargetError(
      'VALIDATION_ERROR',
      'timeoutMs must be a positive number.',
    );
  }
  if (requestedTimeoutMs > MAX_SHELL_TIMEOUT_MS) {
    throw new ExecutionTargetError(
      'VALIDATION_ERROR',
      `timeoutMs (${requestedTimeoutMs}) exceeds hard limit of ${MAX_SHELL_TIMEOUT_MS}ms.`,
    );
  }
  return Math.floor(requestedTimeoutMs);
}

export function assertWriteContentBudget(content: string): number {
  const bytes = Buffer.byteLength(content, 'utf8');
  if (bytes > MAX_WRITE_FILE_BYTES) {
    throw new ExecutionTargetError(
      'PAYLOAD_TOO_LARGE',
      `File content exceeds maximum write limit of ${MAX_WRITE_FILE_BYTES} bytes (received ${bytes} bytes).`,
    );
  }
  return bytes;
}

export function truncateUtf8WithMarker(
  text: string,
  maxBytes: number = MAX_SHELL_OUTPUT_BYTES,
): { text: string; truncated: boolean } {
  const totalBytes = Buffer.byteLength(text, 'utf8');
  if (totalBytes <= maxBytes) {
    return { text, truncated: false };
  }

  const markerBytes = Buffer.byteLength(TRUNCATION_MARKER, 'utf8');
  const sliceBudget = Math.max(0, maxBytes - markerBytes);
  const buf = Buffer.from(text, 'utf8').subarray(0, sliceBudget);
  // Decode cleanly; strip trailing replacement char if a multi-byte sequence was split
  let decoded = buf.toString('utf8');
  if (decoded.endsWith('�')) {
    decoded = decoded.slice(0, -1);
  }
  return {
    text: `${decoded}${TRUNCATION_MARKER}`,
    truncated: true,
  };
}
