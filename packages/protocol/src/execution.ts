import { z } from 'zod';

export const EXECUTION_TOOL_ARGS_MAX_BYTES = 256 * 1024;
export const EXECUTION_RESULT_MAX_BYTES = 4 * 1024 * 1024;
export const EXECUTION_WS_MAX_PAYLOAD_BYTES = 5 * 1024 * 1024;
export const CLIENT_WS_MAX_PAYLOAD_BYTES = 1024 * 1024;

export const MAX_PATH_LENGTH = 1024;
export const MAX_COMMAND_LENGTH = 16_384;
export const DEFAULT_SHELL_TIMEOUT_MS = 30_000;
export const MAX_SHELL_TIMEOUT_MS = 120_000;
export const EXECUTION_APPROVAL_TIMEOUT_MS = 300_000;
export const MAX_SHELL_OUTPUT_BYTES = 64 * 1024;
export const MAX_READ_FILE_BYTES = 256 * 1024;
export const MAX_WRITE_FILE_BYTES = 256 * 1024;
export const MAX_EDIT_FILE_BYTES = 2 * 1024 * 1024;
export const MAX_LIST_ENTRIES = 200;
export const MAX_FIND_FILES = 200;
export const MAX_SEARCH_MATCHES = 100;
export const MAX_SEARCH_LINE_LENGTH = 500;
export const MAX_DELETE_PATHS = 50;
export const MAX_DELETE_PREVIEW_SCAN_ENTRIES = 5_000;
export const MAX_DELETE_PREVIEW_TIME_MS = 5_000;
export const MAX_DELETE_PREVIEW_SAMPLE_PATHS = 20;
export const MAX_DELETE_PREVIEW_DISPLAY_PATH_CHARS = 256;
export const MAX_DELETE_PREVIEW_JSON_BYTES = 16 * 1024;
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

export const ExecutionErrorCodeSchema = z.enum([
  'VALIDATION_ERROR',
  'PATH_ESCAPE',
  'PAYLOAD_TOO_LARGE',
  'TIMEOUT',
  'NOT_FOUND',
  'EDIT_CONFLICT',
  'SANDBOX_EXPIRED',
  'SANDBOX_UNAVAILABLE',
  'BROWSER_UNAVAILABLE',
  'BROWSER_TAKEOVER_ACTIVE',
  'APPROVAL_DENIED',
  'APPROVAL_TIMEOUT',
  'TRASH_UNAVAILABLE',
  'NETWORK_BLOCKED',
  'EXECUTION_ERROR',
]);

export type ExecutionErrorCode = z.infer<typeof ExecutionErrorCodeSchema>;

const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder('utf-8', { fatal: false });

export function utf8ByteLength(text: string): number {
  return utf8Encoder.encode(text).byteLength;
}

export function measureUtf8Budget(
  text: string,
  maxBytes: number,
): { ok: boolean; bytes: number } {
  const bytes = utf8ByteLength(text);
  return { ok: bytes <= maxBytes, bytes };
}

export function resolveShellTimeoutMs(
  requestedTimeoutMs?: number,
): { ok: true; timeoutMs: number } | { ok: false; message: string } {
  if (requestedTimeoutMs === undefined) {
    return { ok: true, timeoutMs: DEFAULT_SHELL_TIMEOUT_MS };
  }
  if (!Number.isFinite(requestedTimeoutMs) || requestedTimeoutMs <= 0) {
    return { ok: false, message: 'timeoutMs must be a positive number.' };
  }
  if (requestedTimeoutMs > MAX_SHELL_TIMEOUT_MS) {
    return {
      ok: false,
      message: `timeoutMs (${requestedTimeoutMs}) exceeds hard limit of ${MAX_SHELL_TIMEOUT_MS}ms.`,
    };
  }
  return { ok: true, timeoutMs: Math.floor(requestedTimeoutMs) };
}

export function truncateUtf8WithMarker(
  text: string,
  maxBytes: number = MAX_SHELL_OUTPUT_BYTES,
): { text: string; truncated: boolean } {
  const encoded = utf8Encoder.encode(text);
  if (encoded.byteLength <= maxBytes) {
    return { text, truncated: false };
  }

  const markerBytes = utf8Encoder.encode(TRUNCATION_MARKER).byteLength;
  const sliceBudget = Math.max(0, maxBytes - markerBytes);
  let end = sliceBudget;
  // Back up over any incomplete trailing UTF-8 continuation bytes (10xxxxxx)
  while (end > 0 && (encoded[end]! & 0xc0) === 0x80) {
    end -= 1;
  }
  // If we stopped on a multi-byte lead byte whose sequence was cut short, drop it too
  if (end > 0 && (encoded[end - 1]! & 0x80) !== 0) {
    const lead = findUtf8LeadByte(encoded, end);
    if (lead !== -1 && lead + utf8SequenceLength(encoded[lead]!) > end) {
      end = lead;
    }
  }
  const decoded = utf8Decoder.decode(encoded.subarray(0, end));
  return {
    text: `${decoded}${TRUNCATION_MARKER}`,
    truncated: true,
  };
}

function findUtf8LeadByte(bytes: Uint8Array, end: number): number {
  for (let i = end - 1; i >= Math.max(0, end - 4); i -= 1) {
    if ((bytes[i]! & 0xc0) !== 0x80) {
      return i;
    }
  }
  return -1;
}

function utf8SequenceLength(leadByte: number): number {
  if ((leadByte & 0x80) === 0) return 1;
  if ((leadByte & 0xe0) === 0xc0) return 2;
  if ((leadByte & 0xf0) === 0xe0) return 3;
  return 4;
}

// eslint-disable-next-line no-control-regex
export const CONTROL_AND_BIDI_RE =
  /[\u0000-\u001F\u007F-\u009F\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/g;

/**
 * Strips C0/C1 control and Unicode BiDi override/isolate characters, collapses
 * whitespace to single spaces, and caps output to `maxChars`.
 */
export function sanitizeControlAndBidiText(
  raw: string,
  maxChars: number = MAX_DELETE_PREVIEW_DISPLAY_PATH_CHARS,
): string {
  const limit = Math.max(0, Math.floor(maxChars));
  if (limit === 0) {
    return '';
  }
  const cleaned = raw
    .replace(CONTROL_AND_BIDI_RE, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (cleaned.length <= limit) {
    return cleaned;
  }
  if (limit <= 3) {
    return cleaned.slice(0, limit);
  }
  return `${cleaned.slice(0, limit - 3)}...`;
}

export function globToRegExp(pattern: string): RegExp {
  const normalized = pattern.replaceAll('\\', '/');
  const escaped = normalized
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*/g, '___GLOBSTAR___')
    .replace(/\*/g, '[^/]*')
    .replace(/___GLOBSTAR___/g, '.*')
    .replace(/\?/g, '.');
  return new RegExp(`^${escaped}$`);
}
