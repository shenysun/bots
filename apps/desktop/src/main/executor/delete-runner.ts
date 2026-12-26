import { createHash } from 'node:crypto';
import { lstat, readdir, rm, unlink } from 'node:fs/promises';
import path from 'node:path';
import {
  isDestructiveActionPreviewWithinBudget,
  MAX_DELETE_PREVIEW_DISPLAY_PATH_CHARS,
  MAX_DELETE_PREVIEW_JSON_BYTES,
  MAX_DELETE_PREVIEW_SAMPLE_PATHS,
  MAX_DELETE_PREVIEW_SCAN_ENTRIES,
  MAX_DELETE_PREVIEW_TIME_MS,
  sanitizeControlAndBidiText,
  type DestructiveActionPreview,
  type DestructiveDeleteMode,
  type DestructivePreviewTargetKind,
  type MachineDeletePathFailure,
  type MachineDeleteTarget,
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

export interface PreviewDeleteArgs {
  readonly paths: readonly string[];
  readonly permanent?: boolean;
}

export interface PreviewDeleteResult {
  readonly mode: DestructiveDeleteMode;
  readonly resolvedTargets: MachineDeleteTarget[];
  readonly missingPaths: string[];
  readonly allMissing: boolean;
  readonly expectedDigest?: string;
  readonly destructivePreview: DestructiveActionPreview;
}

export interface DeletePathArgs {
  readonly paths: readonly string[];
  readonly permanent?: boolean;
  readonly expectedTargets?: readonly MachineDeleteTarget[];
  readonly expectedDigest?: string;
}

export interface DeletePathResult {
  readonly mode: DestructiveDeleteMode;
  readonly deleted: MachineDeleteTarget[];
  readonly missing: string[];
  readonly failed: MachineDeletePathFailure[];
}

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

function sanitizeDisplayPath(
  rawPath: string,
  maxChars: number = MAX_DELETE_PREVIEW_DISPLAY_PATH_CHARS,
): string {
  return sanitizeControlAndBidiText(rawPath, maxChars) || '(invalid path)';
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
      info = await lstat(resolvedPath);
    } catch (err) {
      if (isNodeErrorCode(err, 'ENOENT')) {
        missingPaths.push(resolvedPath);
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

    const kind = classifyLstatKind(info, resolvedPath);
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
      samplePaths.push(sanitizeDisplayPath(rawPath));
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
      pushSample(target.resolvedPath);
      recordManifest(target.canonicalPath, '.', 'file', target.size);
    } else if (target.kind === 'symlink') {
      symlinkCount += 1;
      pushSample(target.resolvedPath);
      recordManifest(target.canonicalPath, '.', 'symlink', 0);
    } else {
      dirCount += 1;
      recordManifest(target.canonicalPath, '.', 'dir', 0);
      const hadLeaf = await walkDir(
        target.canonicalPath,
        target.resolvedPath,
        target.resolvedPath,
      );
      if (!hadLeaf) {
        pushSample(target.resolvedPath);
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

function fitPreviewToBudget(
  preview: DestructiveActionPreview,
): DestructiveActionPreview {
  const within = (candidate: DestructiveActionPreview) =>
    isDestructiveActionPreviewWithinBudget(candidate, MAX_DELETE_PREVIEW_JSON_BYTES);
  if (within(preview)) return preview;

  const samplePaths = [...preview.samplePaths];
  while (samplePaths.length > 0) {
    samplePaths.pop();
    const candidate: DestructiveActionPreview = { ...preview, samplePaths };
    if (within(candidate)) return candidate;
  }

  const missingPaths = [...preview.missingPaths];
  while (missingPaths.length > 0) {
    missingPaths.pop();
    const candidate: DestructiveActionPreview = { ...preview, samplePaths, missingPaths };
    if (within(candidate)) return candidate;
  }

  for (const cap of [128, 64, 32]) {
    const candidate: DestructiveActionPreview = {
      ...preview,
      targets: preview.targets.map((t) => ({ path: sanitizeDisplayPath(t.path, cap), kind: t.kind })),
      samplePaths: [],
      missingPaths: [],
    };
    if (within(candidate)) return candidate;
  }

  return { ...preview, targets: preview.targets.slice(0, 10), samplePaths: [], missingPaths: [] };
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

  const destructivePreview = fitPreviewToBudget({
    mode,
    targets: existingTargets.map((t) => ({ path: sanitizeDisplayPath(t.resolvedPath), kind: t.kind })),
    fileCount: stats.fileCount,
    dirCount: stats.dirCount,
    symlinkCount: stats.symlinkCount,
    totalBytes: stats.totalBytes,
    samplePaths: stats.samplePaths,
    missingPaths: missingPaths.map((p) => sanitizeDisplayPath(p)),
    truncated: stats.truncated,
  });

  return {
    mode,
    resolvedTargets: existingTargets.map((t) => ({ path: t.resolvedPath, kind: t.kind })),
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
    const resolvedPath = resolveTargetPath(expected.path, defaultCwd);
    const canonicalPath = await canonicalizeDeleteTargetPath(resolvedPath);
    assertNotProtectedDeletePath(resolvedPath, canonicalPath, anchors);
    expectedMap.set(normalizePathForCompare(canonicalPath), expected.kind);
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
        `Target "${target.resolvedPath}" changed type since preview (expected ${expectedKind ?? 'missing'}, found ${target.kind}).`,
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
    const verifyWalk = await walkTargets(
      existingTargets,
      args.expectedDigest !== undefined,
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
    if (
      args.expectedDigest !== undefined &&
      verifyWalk.expectedDigest !== args.expectedDigest
    ) {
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
        await options.trashItem!(target.resolvedPath);
      } catch (err) {
        if (err instanceof DesktopToolError && err.code === 'TRASH_UNAVAILABLE') {
          throw err;
        }
        throw new DesktopToolError(
          'TRASH_UNAVAILABLE',
          `Failed to move "${target.resolvedPath}" to OS Trash: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      deleted.push({ path: target.resolvedPath, kind: target.kind });
    } else {
      try {
        if (target.kind === 'dir') {
          await rm(target.resolvedPath, { recursive: true, force: false });
        } else {
          await unlink(target.resolvedPath);
        }
        deleted.push({ path: target.resolvedPath, kind: target.kind });
      } catch (err) {
        if (isNodeErrorCode(err, 'ENOENT')) {
          missing.push(target.resolvedPath);
          continue;
        }
        failed.push({
          path: target.resolvedPath,
          code: 'EXECUTION_ERROR',
          message: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  return { mode, deleted, missing, failed };
}
