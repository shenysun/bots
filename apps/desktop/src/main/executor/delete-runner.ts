import { createHash } from 'node:crypto';
import { lstat, readdir, rm, unlink } from 'node:fs/promises';
import path from 'node:path';
import {
  MAX_DELETE_PREVIEW_SAMPLE_PATHS,
  MAX_DELETE_PREVIEW_SCAN_ENTRIES,
  MAX_DELETE_PREVIEW_TIME_MS,
  sanitizeDestructiveActionPreview,
  type DestructiveDeleteMode,
  type DestructivePreviewTargetKind,
  type MachineDeletePathArgs,
  type MachineDeletePathFailure,
  type MachineDeletePathResult,
  type MachineDeleteTarget,
  type MachinePreviewDeleteArgs,
  type MachinePreviewDeleteResult,
} from '@bots/protocol';
import {
  assertNotProtectedDeletePath,
  buildProtectedDeleteAnchors,
  canonicalizeDeleteTargetPath,
  isNodeErrorCode,
  isStrictDescendantPath,
  normalizePathForCompare,
  resolveTargetPath,
  type ProtectedDeleteAnchors,
} from './path-guard.js';
import {
  assertAborted,
  DesktopToolError,
  type DesktopTrashItemFn,
} from './types.js';

export type PreviewDeleteArgs = MachinePreviewDeleteArgs;
export type PreviewDeleteResult = MachinePreviewDeleteResult;
export type DeletePathArgs = MachineDeletePathArgs;
export type DeletePathResult = MachineDeletePathResult;

export interface DeleteRunnerOptions {
  readonly trashItem?: DesktopTrashItemFn;
  readonly maxScanEntries?: number;
  readonly maxTimeMs?: number;
}

interface InspectedTarget {
  readonly resolvedPath: string;
  readonly canonicalPath: string;
  readonly kind: DestructivePreviewTargetKind;
  readonly size: number;
}

interface WalkStats {
  fileCount: number;
  dirCount: number;
  symlinkCount: number;
  totalBytes: number;
  truncated: boolean;
  readonly samplePaths: string[];
  readonly expectedDigest?: string;
}

function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function classifyLstatKind(
  info: { isSymbolicLink(): boolean; isDirectory(): boolean; isFile(): boolean },
  targetPath: string,
): DestructivePreviewTargetKind {
  if (info.isSymbolicLink()) return 'symlink';
  if (info.isDirectory()) return 'dir';
  if (info.isFile()) return 'file';
  throw new DesktopToolError(
    'VALIDATION_ERROR',
    `Unsupported filesystem entry type at "${targetPath}"`,
  );
}

async function resolveAndInspectTargets(
  rawPaths: readonly string[],
  defaultCwd: string,
  signal?: AbortSignal,
): Promise<{
  existingTargets: InspectedTarget[];
  missingPaths: string[];
  anchors: ProtectedDeleteAnchors;
}> {
  const anchors = await buildProtectedDeleteAnchors(defaultCwd);
  const seenCanonical = new Set<string>();
  const existingTargets: InspectedTarget[] = [];
  const missingPaths: string[] = [];

  for (const rawPath of rawPaths) {
    assertAborted(signal);
    const resolvedPath = resolveTargetPath(rawPath, defaultCwd);
    const canonicalPath = await canonicalizeDeleteTargetPath(resolvedPath);
    assertNotProtectedDeletePath(resolvedPath, canonicalPath, anchors);
    const key = normalizePathForCompare(canonicalPath);
    if (seenCanonical.has(key)) {
      continue;
    }
    seenCanonical.add(key);

    let info;
    try {
      info = await lstat(canonicalPath);
    } catch (err) {
      if (isNodeErrorCode(err, 'ENOENT')) {
        missingPaths.push(canonicalPath);
        continue;
      }
      if (isNodeErrorCode(err, 'ELOOP')) {
        throw new DesktopToolError(
          'PATH_ESCAPE',
          `Cyclic symlink detected at "${resolvedPath}"`,
        );
      }
      throw new DesktopToolError(
        'EXECUTION_ERROR',
        `Failed to inspect "${resolvedPath}": ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    const kind = classifyLstatKind(info, canonicalPath);
    existingTargets.push({
      resolvedPath,
      canonicalPath,
      kind,
      size: kind === 'file' ? info.size : 0,
    });
  }

  // Collapse nested descendants of real directories already in the batch.
  const dirTargets = existingTargets.filter((t) => t.kind === 'dir');
  const collapsedTargets = existingTargets.filter(
    (target) =>
      !dirTargets.some(
        (dir) =>
          dir !== target &&
          isStrictDescendantPath(dir.canonicalPath, target.canonicalPath),
      ),
  );

  return { existingTargets: collapsedTargets, missingPaths, anchors };
}

async function walkTargets(
  targets: readonly InspectedTarget[],
  computeDigest: boolean,
  signal: AbortSignal | undefined,
  maxScanEntries: number,
  maxTimeMs: number,
): Promise<WalkStats> {
  const startedAt = Date.now();
  const samplePaths: string[] = [];
  const hash = computeDigest ? createHash('sha256') : null;
  let scannedEntries = 0;
  let fileCount = 0;
  let dirCount = 0;
  let symlinkCount = 0;
  let totalBytes = 0;
  let truncated = false;

  const isBudgetExhausted = (): boolean =>
    scannedEntries >= maxScanEntries || Date.now() - startedAt >= maxTimeMs;

  const pushSample = (rawPath: string): void => {
    if (samplePaths.length < MAX_DELETE_PREVIEW_SAMPLE_PATHS) {
      samplePaths.push(rawPath);
    }
  };

  const recordManifest = (
    rootCanonical: string,
    relPosix: string,
    kind: string,
    size: number,
  ): void => {
    hash?.update(`${rootCanonical}\0${relPosix}\0${kind}\0${size}\n`);
  };

  const sortedTargets = [...targets].sort((a, b) =>
    compareCodeUnits(a.canonicalPath, b.canonicalPath),
  );

  async function walkDir(
    rootCanonical: string,
    rootResolved: string,
    currentDir: string,
  ): Promise<boolean> {
    assertAborted(signal);
    if (isBudgetExhausted()) {
      truncated = true;
      return false;
    }

    let dirents;
    try {
      dirents = await readdir(currentDir, { withFileTypes: true });
    } catch (err) {
      if (isNodeErrorCode(err, 'ENOENT')) {
        return false;
      }
      throw new DesktopToolError(
        'EXECUTION_ERROR',
        `Failed to read directory "${currentDir}": ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    dirents.sort((a, b) => compareCodeUnits(a.name, b.name));
    let hadLeaf = false;

    for (const dirent of dirents) {
      assertAborted(signal);
      if (isBudgetExhausted()) {
        truncated = true;
        return hadLeaf;
      }

      const entryPath = path.join(currentDir, dirent.name);
      let entryInfo;
      try {
        entryInfo = await lstat(entryPath);
      } catch (err) {
        if (isNodeErrorCode(err, 'ENOENT')) {
          continue;
        }
        throw new DesktopToolError(
          'EXECUTION_ERROR',
          `Failed to inspect "${entryPath}": ${err instanceof Error ? err.message : String(err)}`,
        );
      }

      scannedEntries += 1;
      const relPosix = path
        .relative(rootResolved, entryPath)
        .replaceAll('\\', '/');

      if (entryInfo.isSymbolicLink()) {
        symlinkCount += 1;
        hadLeaf = true;
        pushSample(entryPath);
        recordManifest(rootCanonical, relPosix, 'symlink', 0);
      } else if (entryInfo.isDirectory()) {
        dirCount += 1;
        recordManifest(rootCanonical, relPosix, 'dir', 0);
        const childHadLeaf = await walkDir(rootCanonical, rootResolved, entryPath);
        if (childHadLeaf) {
          hadLeaf = true;
        }
      } else if (entryInfo.isFile()) {
        fileCount += 1;
        totalBytes += entryInfo.size;
        hadLeaf = true;
        pushSample(entryPath);
        recordManifest(rootCanonical, relPosix, 'file', entryInfo.size);
      } else {
        recordManifest(rootCanonical, relPosix, 'other', 0);
      }
    }

    return hadLeaf;
  }

  for (const target of sortedTargets) {
    assertAborted(signal);
    if (isBudgetExhausted()) {
      truncated = true;
      break;
    }

    scannedEntries += 1;
    if (target.kind === 'file') {
      fileCount += 1;
      totalBytes += target.size;
      pushSample(target.canonicalPath);
      recordManifest(target.canonicalPath, '.', 'file', target.size);
    } else if (target.kind === 'symlink') {
      symlinkCount += 1;
      pushSample(target.canonicalPath);
      recordManifest(target.canonicalPath, '.', 'symlink', 0);
    } else {
      dirCount += 1;
      recordManifest(target.canonicalPath, '.', 'dir', 0);
      const hadLeaf = await walkDir(
        target.canonicalPath,
        target.canonicalPath,
        target.canonicalPath,
      );
      if (!hadLeaf) {
        pushSample(target.canonicalPath);
      }
    }
  }

  return {
    fileCount,
    dirCount,
    symlinkCount,
    totalBytes,
    truncated,
    samplePaths,
    ...(hash && !truncated && targets.length > 0
      ? { expectedDigest: hash.digest('hex') }
      : {}),
  };
}

export async function executePreviewDelete(
  args: PreviewDeleteArgs,
  defaultCwd: string,
  signal?: AbortSignal,
  options: DeleteRunnerOptions = {},
): Promise<PreviewDeleteResult> {
  assertAborted(signal);
  const mode: DestructiveDeleteMode =
    args.permanent === true ? 'permanent' : 'trash';
  const maxScanEntries =
    options.maxScanEntries ?? MAX_DELETE_PREVIEW_SCAN_ENTRIES;
  const maxTimeMs = options.maxTimeMs ?? MAX_DELETE_PREVIEW_TIME_MS;

  const { existingTargets, missingPaths } = await resolveAndInspectTargets(
    args.paths,
    defaultCwd,
    signal,
  );
  const allMissing = existingTargets.length === 0;
  const stats: WalkStats = allMissing
    ? { fileCount: 0, dirCount: 0, symlinkCount: 0, totalBytes: 0, truncated: false, samplePaths: [] }
    : await walkTargets(existingTargets, mode === 'permanent', signal, maxScanEntries, maxTimeMs);

  if (mode === 'permanent' && stats.truncated) {
    throw new DesktopToolError(
      'VALIDATION_ERROR',
      'Permanent deletion cannot proceed when preview scan is truncated; use OS Trash or target smaller directories.',
    );
  }

  const destructivePreview = sanitizeDestructiveActionPreview({
    mode,
    targets: existingTargets.map((t) => ({ path: t.canonicalPath, kind: t.kind })),
    fileCount: stats.fileCount,
    dirCount: stats.dirCount,
    symlinkCount: stats.symlinkCount,
    totalBytes: stats.totalBytes,
    samplePaths: stats.samplePaths,
    missingPaths,
    truncated: stats.truncated,
  });

  return {
    mode,
    resolvedTargets: existingTargets.map((t) => ({ path: t.canonicalPath, kind: t.kind })),
    missingPaths,
    allMissing,
    ...(stats.expectedDigest ? { expectedDigest: stats.expectedDigest } : {}),
    destructivePreview,
  };
}

async function verifyExpectedTargets(
  expectedTargets: readonly MachineDeleteTarget[],
  existingTargets: readonly InspectedTarget[],
  defaultCwd: string,
  anchors: ProtectedDeleteAnchors,
): Promise<void> {
  const expectedMap = new Map<string, DestructivePreviewTargetKind>();
  for (const expected of expectedTargets) {
    const resolvedExpected = resolveTargetPath(expected.path, defaultCwd);
    // Compare against the canonical path pinned at preview time without re-following symlinks.
    assertNotProtectedDeletePath(resolvedExpected, resolvedExpected, anchors);
    expectedMap.set(normalizePathForCompare(resolvedExpected), expected.kind);
  }

  if (existingTargets.length !== expectedMap.size) {
    throw new DesktopToolError(
      'EDIT_CONFLICT',
      'Delete targets changed since preview; aborting deletion.',
    );
  }

  for (const target of existingTargets) {
    const expectedKind = expectedMap.get(
      normalizePathForCompare(target.canonicalPath),
    );
    if (expectedKind !== target.kind) {
      throw new DesktopToolError(
        'EDIT_CONFLICT',
        `Target "${target.canonicalPath}" changed type since preview (expected ${expectedKind ?? 'missing'}, found ${target.kind}).`,
      );
    }
  }
}

export async function executeDeletePath(
  args: DeletePathArgs,
  defaultCwd: string,
  signal?: AbortSignal,
  options: DeleteRunnerOptions = {},
): Promise<DeletePathResult> {
  assertAborted(signal);
  const mode: DestructiveDeleteMode =
    args.permanent === true ? 'permanent' : 'trash';
  const maxScanEntries =
    options.maxScanEntries ?? MAX_DELETE_PREVIEW_SCAN_ENTRIES;
  const maxTimeMs = options.maxTimeMs ?? MAX_DELETE_PREVIEW_TIME_MS;

  if (mode === 'trash' && !options.trashItem) {
    throw new DesktopToolError(
      'TRASH_UNAVAILABLE',
      'OS Trash handler is not available on this Desktop Host.',
    );
  }

  const { existingTargets, missingPaths, anchors } =
    await resolveAndInspectTargets(args.paths, defaultCwd, signal);

  if (args.expectedTargets !== undefined) {
    await verifyExpectedTargets(
      args.expectedTargets,
      existingTargets,
      defaultCwd,
      anchors,
    );
  }

  if (mode === 'permanent' && existingTargets.length > 0) {
    if (
      typeof args.expectedDigest !== 'string' ||
      args.expectedDigest.trim().length === 0
    ) {
      throw new DesktopToolError(
        'VALIDATION_ERROR',
        'Permanent deletion requires a non-empty expectedDigest from preview_delete.',
      );
    }
    const verifyWalk = await walkTargets(
      existingTargets,
      true,
      signal,
      maxScanEntries,
      maxTimeMs,
    );
    if (verifyWalk.truncated) {
      throw new DesktopToolError(
        'VALIDATION_ERROR',
        'Permanent deletion cannot proceed when directory scan exceeds safety limits; use OS Trash or target smaller directories.',
      );
    }
    if (verifyWalk.expectedDigest !== args.expectedDigest) {
      throw new DesktopToolError(
        'EDIT_CONFLICT',
        'Target directory contents changed since preview; permanent deletion aborted.',
      );
    }
  }

  const deleted: MachineDeleteTarget[] = [];
  const missing: string[] = [...missingPaths];
  const failed: MachineDeletePathFailure[] = [];

  for (const target of existingTargets) {
    assertAborted(signal);
    if (mode === 'trash') {
      try {
        await options.trashItem!(target.canonicalPath);
      } catch (err) {
        if (err instanceof DesktopToolError && err.code === 'TRASH_UNAVAILABLE') {
          throw err;
        }
        throw new DesktopToolError(
          'TRASH_UNAVAILABLE',
          `Failed to move "${target.canonicalPath}" to OS Trash: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      deleted.push({ path: target.canonicalPath, kind: target.kind });
    } else {
      try {
        if (target.kind === 'dir') {
          await rm(target.canonicalPath, { recursive: true, force: false });
        } else {
          await unlink(target.canonicalPath);
        }
        deleted.push({ path: target.canonicalPath, kind: target.kind });
      } catch (err) {
        if (isNodeErrorCode(err, 'ENOENT')) {
          missing.push(target.canonicalPath);
          continue;
        }
        failed.push({
          path: target.canonicalPath,
          code: 'EXECUTION_ERROR',
          message: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  return { mode, deleted, missing, failed };
}
