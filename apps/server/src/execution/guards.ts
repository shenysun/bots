import {
  checkBrowserEgressUrl,
  DEFAULT_SHELL_TIMEOUT_MS,
  EXECUTION_TOOL_ARGS_MAX_BYTES,
  IGNORED_WALK_DIRS,
  MAX_COMMAND_LENGTH,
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
  type EgressPolicy,
} from '@bots/protocol';
import { ExecutionTargetError } from './types.js';

export const MAX_TOOL_ARGS_BYTES = EXECUTION_TOOL_ARGS_MAX_BYTES;
export {
  DEFAULT_SHELL_TIMEOUT_MS,
  IGNORED_WALK_DIRS,
  MAX_COMMAND_LENGTH,
  MAX_FIND_FILES,
  MAX_LIST_ENTRIES,
  MAX_PATH_LENGTH,
  MAX_READ_FILE_BYTES,
  MAX_SEARCH_LINE_LENGTH,
  MAX_SEARCH_MATCHES,
  MAX_SHELL_OUTPUT_BYTES,
  MAX_SHELL_TIMEOUT_MS,
  MAX_WRITE_FILE_BYTES,
  TRUNCATION_MARKER,
  truncateUtf8WithMarker,
};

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
  const budget = measureUtf8Budget(serialized, MAX_TOOL_ARGS_BYTES);
  if (!budget.ok) {
    throw new ExecutionTargetError(
      'PAYLOAD_TOO_LARGE',
      `Tool arguments exceed maximum budget of ${MAX_TOOL_ARGS_BYTES} bytes (received ${budget.bytes} bytes).`,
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
  const resolved = resolveProtocolShellTimeoutMs(requestedTimeoutMs);
  if (!resolved.ok) {
    throw new ExecutionTargetError('VALIDATION_ERROR', resolved.message);
  }
  return resolved.timeoutMs;
}

export function assertWriteContentBudget(content: string): number {
  const budget = measureUtf8Budget(content, MAX_WRITE_FILE_BYTES);
  if (!budget.ok) {
    throw new ExecutionTargetError(
      'PAYLOAD_TOO_LARGE',
      `File content exceeds maximum write limit of ${MAX_WRITE_FILE_BYTES} bytes (received ${budget.bytes} bytes).`,
    );
  }
  return budget.bytes;
}

export function assertBrowserHttpUrl(rawUrl: string): void {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new ExecutionTargetError(
      'VALIDATION_ERROR',
      'Browser navigation URL must be a valid http: or https: URL.',
    );
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new ExecutionTargetError(
      'VALIDATION_ERROR',
      `Disallowed URL scheme "${parsed.protocol}". Only http: and https: URLs are permitted.`,
    );
  }
}

export function assertSafeBrowserUrl(
  rawUrl: string,
  policy: EgressPolicy,
): void {
  assertBrowserHttpUrl(rawUrl);
  const check = checkBrowserEgressUrl(rawUrl, policy);
  if (!check.allowed) {
    throw new ExecutionTargetError('NETWORK_BLOCKED', check.reason);
  }
}
