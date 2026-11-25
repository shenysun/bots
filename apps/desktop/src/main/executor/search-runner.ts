import { stat } from 'node:fs/promises';
import { Worker } from 'node:worker_threads';
import { resolveTargetPath } from './path-guard.js';
import {
  assertAborted,
  DEFAULT_SEARCH_TIMEOUT_MS,
  DESKTOP_IGNORED_DIR_NAMES,
  DesktopToolError,
  MAX_SEARCH_FILE_BYTES,
  MAX_SEARCH_LINE_LENGTH,
  MAX_SEARCH_MATCHES,
  MAX_WALK_ENTRIES,
} from './types.js';

export interface SearchMatchItem {
  readonly path: string;
  readonly line: number;
  readonly text: string;
}

export interface SearchContentResult {
  readonly basePath: string;
  readonly matches: SearchMatchItem[];
  readonly truncated: boolean;
}

const SEARCH_WORKER_SCRIPT = `
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { parentPort, workerData } = require('node:worker_threads');

const MAX_LINE_EVAL_CHARS = 8192;
const {
  basePath,
  query,
  isRegex,
  caseSensitive,
  ignoredNames,
  maxFileBytes,
  maxLineLength,
  maxMatches,
  maxWalkEntries,
} = workerData;

const ignoredSet = new Set(ignoredNames);
const matches = [];
let truncated = false;
let visitedEntries = 0;

function shouldIgnoreDir(parentDir, name) {
  if (ignoredSet.has(name)) return true;
  if (name === 'Caches' && (parentDir.endsWith('/Library') || parentDir.endsWith('\\\\Library'))) {
    return true;
  }
  return false;
}

function createMatcher() {
  if (isRegex) {
    const regex = new RegExp(query, caseSensitive ? '' : 'i');
    return (line) => regex.test(line.length > MAX_LINE_EVAL_CHARS ? line.slice(0, MAX_LINE_EVAL_CHARS) : line);
  }
  const needle = caseSensitive ? query : query.toLowerCase();
  return (line) => {
    const hay = line.length > MAX_LINE_EVAL_CHARS ? line.slice(0, MAX_LINE_EVAL_CHARS) : line;
    return (caseSensitive ? hay : hay.toLowerCase()).includes(needle);
  };
}

const lineMatches = createMatcher();

function scanFile(filePath) {
  let info;
  try {
    info = fs.statSync(filePath);
  } catch {
    return;
  }
  if (!info.isFile() || info.size > maxFileBytes) return;

  let buf;
  try {
    buf = fs.readFileSync(filePath);
  } catch {
    return;
  }
  if (buf.includes(0)) return;

  const lines = buf.toString('utf8').split('\\n');
  for (let idx = 0; idx < lines.length; idx += 1) {
    const lineText = lines[idx] ?? '';
    if (!lineMatches(lineText)) continue;
    matches.push({
      path: filePath,
      line: idx + 1,
      text: lineText.length > maxLineLength ? lineText.slice(0, maxLineLength) + '…' : lineText,
    });
    if (matches.length >= maxMatches) {
      truncated = true;
      return;
    }
  }
}

function walk(dir) {
  if (matches.length >= maxMatches || visitedEntries >= maxWalkEntries) {
    truncated = true;
    return;
  }
  let dirents;
  try {
    dirents = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  dirents.sort((a, b) => a.name.localeCompare(b.name));

  for (const dirent of dirents) {
    if (matches.length >= maxMatches || visitedEntries >= maxWalkEntries) {
      truncated = true;
      return;
    }
    visitedEntries += 1;
    const entryPath = path.join(dir, dirent.name);
    if (dirent.isDirectory()) {
      if (shouldIgnoreDir(dir, dirent.name)) continue;
      walk(entryPath);
    } else if (dirent.isFile()) {
      scanFile(entryPath);
    }
  }
}

walk(basePath);
parentPort.postMessage({ basePath, matches, truncated });
`;

function validateSearchArgs(args: {
  query: string;
  isRegex?: boolean;
  caseSensitive?: boolean;
}): void {
  if (!args.query) {
    throw new DesktopToolError(
      'VALIDATION_ERROR',
      'Search query must not be empty.',
    );
  }
  if (args.isRegex) {
    try {
      new RegExp(args.query, args.caseSensitive ? '' : 'i');
    } catch (err) {
      throw new DesktopToolError(
        'VALIDATION_ERROR',
        `Invalid search regex: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
}

async function assertSearchDir(basePath: string): Promise<void> {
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
    if (
      err !== null &&
      typeof err === 'object' &&
      'code' in err &&
      err.code === 'ENOENT'
    ) {
      throw new DesktopToolError(
        'NOT_FOUND',
        `Directory not found: ${basePath}`,
      );
    }
    throw new DesktopToolError(
      'EXECUTION_ERROR',
      `Failed to access directory "${basePath}": ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

export async function executeSearchContent(
  args: {
    query: string;
    path?: string;
    isRegex?: boolean;
    caseSensitive?: boolean;
  },
  defaultCwd: string,
  signal?: AbortSignal,
  options?: { readonly timeoutMs?: number },
): Promise<SearchContentResult> {
  assertAborted(signal);
  validateSearchArgs(args);

  const basePath = args.path
    ? resolveTargetPath(args.path, defaultCwd)
    : defaultCwd;
  await assertSearchDir(basePath);
  assertAborted(signal);

  const timeoutMs = options?.timeoutMs ?? DEFAULT_SEARCH_TIMEOUT_MS;

  return new Promise((resolve, reject) => {
    const worker = new Worker(SEARCH_WORKER_SCRIPT, {
      eval: true,
      workerData: {
        basePath,
        query: args.query,
        isRegex: args.isRegex ?? false,
        caseSensitive: args.caseSensitive ?? false,
        ignoredNames: [...DESKTOP_IGNORED_DIR_NAMES],
        maxFileBytes: MAX_SEARCH_FILE_BYTES,
        maxLineLength: MAX_SEARCH_LINE_LENGTH,
        maxMatches: MAX_SEARCH_MATCHES,
        maxWalkEntries: MAX_WALK_ENTRIES,
      },
    });

    let settled = false;
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    };

    const failWithTerminate = (err: DesktopToolError) => {
      if (settled) return;
      settled = true;
      cleanup();
      void worker.terminate();
      reject(err);
    };

    const onAbort = () => {
      const reason = signal?.reason;
      const err =
        reason instanceof DesktopToolError
          ? reason
          : new DesktopToolError('EXECUTION_ERROR', 'Search aborted');
      failWithTerminate(err);
    };

    const timer = setTimeout(() => {
      failWithTerminate(
        new DesktopToolError(
          'TIMEOUT',
          `Content search timed out after ${timeoutMs}ms`,
        ),
      );
    }, timeoutMs);

    signal?.addEventListener('abort', onAbort, { once: true });

    worker.once('message', (result: SearchContentResult) => {
      if (settled) return;
      settled = true;
      cleanup();
      void worker.terminate();
      resolve(result);
    });

    worker.once('error', (err) => {
      failWithTerminate(
        new DesktopToolError(
          'EXECUTION_ERROR',
          `Search worker failed: ${err.message}`,
        ),
      );
    });

    worker.once('exit', (code) => {
      if (settled) return;
      failWithTerminate(
        new DesktopToolError(
          'EXECUTION_ERROR',
          `Search worker exited unexpectedly with code ${code}`,
        ),
      );
    });
  });
}
