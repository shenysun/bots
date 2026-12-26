import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import {
  isDestructiveActionPreviewWithinBudget,
  MAX_DELETE_PREVIEW_JSON_BYTES,
  MAX_DELETE_PREVIEW_SAMPLE_PATHS,
  MachineDeletePathResultSchema,
  MachinePreviewDeleteResultSchema,
} from '@bots/protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  executeDeletePath,
  executePreviewDelete,
} from '../src/main/executor/delete-runner.js';
import { createDesktopToolCallHandler } from '../src/main/executor/index.js';

function ctx(signal?: AbortSignal) {
  return {
    callId: 'test-delete-call',
    signal: signal ?? new AbortController().signal,
  };
}

describe('Desktop Host preview_delete and delete_path executor', () => {
  let rootDir: string;

  beforeEach(async () => {
    rootDir = await realpath(
      await mkdtemp(path.join(tmpdir(), 'bots-delete-runner-')),
    );
  });

  afterEach(async () => {
    await rm(rootDir, { recursive: true, force: true });
  });

  it('previews and trashes a single file via injected trashItem', async () => {
    const filePath = path.join(rootDir, 'note.txt');
    await writeFile(filePath, 'hello world', 'utf8');
    const trashed: string[] = [];

    const handler = createDesktopToolCallHandler({
      defaultCwd: rootDir,
      trashItem: async (targetPath) => {
        trashed.push(targetPath);
        await rm(targetPath, { force: true });
      },
    });

    const preview = MachinePreviewDeleteResultSchema.parse(
      await handler('preview_delete', { paths: ['note.txt'] }, ctx()),
    );

    expect(preview).toMatchObject({
      mode: 'trash',
      resolvedTargets: [{ path: filePath, kind: 'file' }],
      missingPaths: [],
      allMissing: false,
      destructivePreview: {
        mode: 'trash',
        targets: [{ path: filePath, kind: 'file' }],
        fileCount: 1,
        dirCount: 0,
        symlinkCount: 0,
        totalBytes: 11,
        samplePaths: [filePath],
        missingPaths: [],
        truncated: false,
      },
    });
    expect(preview.expectedDigest).toBeUndefined();

    const deleted = MachineDeletePathResultSchema.parse(
      await handler(
        'delete_path',
        {
          paths: ['note.txt'],
          expectedTargets: preview.resolvedTargets,
        },
        ctx(),
      ),
    );

    expect(deleted).toEqual({
      mode: 'trash',
      deleted: [{ path: filePath, kind: 'file' }],
      missing: [],
      failed: [],
    });
    expect(trashed).toEqual([filePath]);
    await expect(lstat(filePath)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('walks nested directories including node_modules and .git without skipping them', async () => {
    const projectDir = path.join(rootDir, 'project');
    await mkdir(path.join(projectDir, 'node_modules', 'pkg'), {
      recursive: true,
    });
    await mkdir(path.join(projectDir, '.git', 'objects'), { recursive: true });
    await writeFile(path.join(projectDir, 'index.ts'), '12345', 'utf8'); // 5 bytes
    await writeFile(
      path.join(projectDir, 'node_modules', 'pkg', 'dep.js'),
      '1234567890',
      'utf8',
    ); // 10 bytes
    await writeFile(
      path.join(projectDir, '.git', 'HEAD'),
      'ref: main',
      'utf8',
    ); // 9 bytes

    const handler = createDesktopToolCallHandler({ defaultCwd: rootDir });
    const preview = MachinePreviewDeleteResultSchema.parse(
      await handler('preview_delete', { paths: ['project'] }, ctx()),
    );

    // Dirs: project, node_modules, node_modules/pkg, .git, .git/objects = 5
    // Files: index.ts, dep.js, HEAD = 3 (total 24 bytes)
    expect(preview.destructivePreview.fileCount).toBe(3);
    expect(preview.destructivePreview.dirCount).toBe(5);
    expect(preview.destructivePreview.symlinkCount).toBe(0);
    expect(preview.destructivePreview.totalBytes).toBe(24);
    expect(preview.destructivePreview.truncated).toBe(false);
    expect(
      preview.destructivePreview.samplePaths.some((p) =>
        p.includes('node_modules'),
      ),
    ).toBe(true);
    expect(
      preview.destructivePreview.samplePaths.some((p) => p.includes('.git')),
    ).toBe(true);
  });

  it('never traverses symlink targets or symlinked subdirectories and only unlinks the symlink', async () => {
    const outsideDir = await mkdtemp(path.join(tmpdir(), 'bots-del-outside-'));
    try {
      const secretFile = path.join(outsideDir, 'secret.txt');
      await writeFile(secretFile, 'do not touch', 'utf8');

      const topLink = path.join(rootDir, 'link-to-outside');
      await symlink(outsideDir, topLink);

      const folderWithLink = path.join(rootDir, 'folder');
      await mkdir(folderWithLink);
      const nestedLink = path.join(folderWithLink, 'nested-link');
      await symlink(outsideDir, nestedLink);

      const handler = createDesktopToolCallHandler({ defaultCwd: rootDir });

      // Top-level symlink preview: 1 symlink, 0 files, 0 dirs, 0 bytes
      const linkPreview = MachinePreviewDeleteResultSchema.parse(
        await handler('preview_delete', { paths: ['link-to-outside'] }, ctx()),
      );
      expect(linkPreview.resolvedTargets).toEqual([
        { path: topLink, kind: 'symlink' },
      ]);
      expect(linkPreview.destructivePreview).toMatchObject({
        fileCount: 0,
        dirCount: 0,
        symlinkCount: 1,
        totalBytes: 0,
      });

      // Nested symlinked dir inside folder is NOT traversed
      const folderPreview = MachinePreviewDeleteResultSchema.parse(
        await handler(
          'preview_delete',
          { paths: ['folder'], permanent: true },
          ctx(),
        ),
      );
      expect(folderPreview.destructivePreview).toMatchObject({
        fileCount: 0,
        dirCount: 1,
        symlinkCount: 1,
        totalBytes: 0,
      });

      // Permanent delete of top-level symlink unlinks only the symlink; target stays intact
      const delLinkPreview = MachinePreviewDeleteResultSchema.parse(
        await handler(
          'preview_delete',
          { paths: ['link-to-outside'], permanent: true },
          ctx(),
        ),
      );
      const delRes = MachineDeletePathResultSchema.parse(
        await handler(
          'delete_path',
          {
            paths: ['link-to-outside'],
            permanent: true,
            expectedTargets: delLinkPreview.resolvedTargets,
            expectedDigest: delLinkPreview.expectedDigest,
          },
          ctx(),
        ),
      );
      expect(delRes.deleted).toEqual([{ path: topLink, kind: 'symlink' }]);
      await expect(lstat(topLink)).rejects.toMatchObject({ code: 'ENOENT' });
      expect(await readFile(secretFile, 'utf8')).toBe('do not touch');
    } finally {
      await rm(outsideDir, { recursive: true, force: true });
    }
  });

  it('deduplicates exact paths, collapses nested descendants of directories in the same batch, and reports allMissing', async () => {
    const dir = path.join(rootDir, 'batch');
    const sub = path.join(dir, 'sub');
    const nestedFile = path.join(sub, 'a.txt');
    await mkdir(sub, { recursive: true });
    await writeFile(nestedFile, 'abc', 'utf8');

    const handler = createDesktopToolCallHandler({ defaultCwd: rootDir });
    const preview = MachinePreviewDeleteResultSchema.parse(
      await handler(
        'preview_delete',
        {
          paths: [
            'batch/sub/a.txt',
            'batch',
            'batch/sub',
            './batch',
            'missing.txt',
            './missing.txt',
          ],
        },
        ctx(),
      ),
    );

    expect(preview.resolvedTargets).toEqual([{ path: dir, kind: 'dir' }]);
    expect(preview.missingPaths).toEqual([path.join(rootDir, 'missing.txt')]);
    expect(preview.allMissing).toBe(false);
    expect(preview.destructivePreview.fileCount).toBe(1);
    expect(preview.destructivePreview.dirCount).toBe(2);
    expect(preview.destructivePreview.totalBytes).toBe(3);

    const missingOnly = MachinePreviewDeleteResultSchema.parse(
      await handler(
        'preview_delete',
        { paths: ['nope-1.txt', 'nope-2.txt'] },
        ctx(),
      ),
    );
    expect(missingOnly.allMissing).toBe(true);
    expect(missingOnly.resolvedTargets).toEqual([]);
    expect(missingOnly.missingPaths).toHaveLength(2);
  });

  it('rejects protected paths via bidirectional realpath checks (root, homedir, defaultCwd, ancestors, Trash dirs)', async () => {
    const workParent = path.join(rootDir, 'real-parent');
    const realWorkDir = path.join(workParent, 'workspace');
    await mkdir(realWorkDir, { recursive: true });

    const aliasParent = path.join(rootDir, 'alias-parent');
    await symlink(workParent, aliasParent);
    const aliasWorkDir = path.join(rootDir, 'alias-workspace');
    await symlink(realWorkDir, aliasWorkDir);

    const home = homedir();
    const homeParent = path.dirname(home);
    const fsRoot = path.parse(realWorkDir).root;

    const realHandler = createDesktopToolCallHandler({
      defaultCwd: realWorkDir,
      trashItem: async () => undefined,
    });

    const protectedTargets = [
      fsRoot,
      '~',
      home,
      homeParent,
      '.',
      realWorkDir,
      '..',
      workParent,
      // Target resolved via symlinked parent -> canonical matches realWorkDir
      path.join(aliasParent, 'workspace'),
      path.join(home, '.Trash'),
      path.join(home, '.Trash', 'saved.txt'),
      path.join(home, '.local', 'share', 'Trash'),
      path.join(home, '.local', 'share', 'Trash', 'files', 'saved.txt'),
      path.join(realWorkDir, '$Recycle.Bin'),
      path.join(realWorkDir, 'drive', '$recycle.bin', 'old.txt'),
    ];

    for (const target of protectedTargets) {
      await expect(
        realHandler('preview_delete', { paths: [target] }, ctx()),
      ).rejects.toMatchObject({ code: 'PATH_ESCAPE' });
      await expect(
        realHandler('delete_path', { paths: [target], permanent: true }, ctx()),
      ).rejects.toMatchObject({ code: 'PATH_ESCAPE' });
    }

    // Reverse direction: defaultCwd is a symlink alias -> rejecting realWorkDir and its parent
    const aliasHandler = createDesktopToolCallHandler({
      defaultCwd: aliasWorkDir,
      trashItem: async () => undefined,
    });
    const canonicalRealWork = await realpath(realWorkDir);
    for (const target of [
      realWorkDir,
      canonicalRealWork,
      workParent,
      await realpath(workParent),
    ]) {
      await expect(
        aliasHandler('preview_delete', { paths: [target] }, ctx()),
      ).rejects.toMatchObject({ code: 'PATH_ESCAPE' });
      await expect(
        aliasHandler('delete_path', { paths: [target] }, ctx()),
      ).rejects.toMatchObject({ code: 'PATH_ESCAPE' });
    }
  });

  it('bounds preview walks by entry limit and time limit, allowing Trash truncation and refusing Permanent truncation', async () => {
    const bigDir = path.join(rootDir, 'many-files');
    await mkdir(bigDir);
    for (let i = 0; i < 25; i += 1) {
      await writeFile(path.join(bigDir, `f-${String(i).padStart(2, '0')}.txt`), 'x', 'utf8');
    }

    // Entry-limit truncation in Trash mode
    const trashEntryTruncated = MachinePreviewDeleteResultSchema.parse(
      await executePreviewDelete(
        { paths: ['many-files'] },
        rootDir,
        undefined,
        { maxScanEntries: 10 },
      ),
    );
    expect(trashEntryTruncated.destructivePreview.truncated).toBe(true);
    expect(trashEntryTruncated.destructivePreview.fileCount).toBeLessThan(25);
    expect(trashEntryTruncated.destructivePreview.fileCount).toBeGreaterThan(0);

    // Entry-limit truncation refused in Permanent mode (both preview and delete_path)
    await expect(
      executePreviewDelete(
        { paths: ['many-files'], permanent: true },
        rootDir,
        undefined,
        { maxScanEntries: 10 },
      ),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    await expect(
      executeDeletePath(
        {
          paths: ['many-files'],
          permanent: true,
          expectedDigest: '0'.repeat(64),
        },
        rootDir,
        undefined,
        { maxScanEntries: 10 },
      ),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });

    // Time-limit truncation via Date.now spy
    let tick = 1_000;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => {
      tick += 2_000;
      return tick;
    });
    try {
      const trashTimeTruncated = MachinePreviewDeleteResultSchema.parse(
        await executePreviewDelete(
          { paths: ['many-files'] },
          rootDir,
          undefined,
          { maxTimeMs: 5_000 },
        ),
      );
      expect(trashTimeTruncated.destructivePreview.truncated).toBe(true);

      await expect(
        executePreviewDelete(
          { paths: ['many-files'], permanent: true },
          rootDir,
          undefined,
          { maxTimeMs: 5_000 },
        ),
      ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    } finally {
      nowSpy.mockRestore();
    }

    // Non-truncated preview caps samplePaths at MAX_DELETE_PREVIEW_SAMPLE_PATHS (20)
    const fullPreview = MachinePreviewDeleteResultSchema.parse(
      await executePreviewDelete({ paths: ['many-files'] }, rootDir),
    );
    expect(fullPreview.destructivePreview.truncated).toBe(false);
    expect(fullPreview.destructivePreview.fileCount).toBe(25);
    expect(fullPreview.destructivePreview.samplePaths).toHaveLength(
      MAX_DELETE_PREVIEW_SAMPLE_PATHS,
    );
  });

  it('sanitizes BiDi RLO filenames in destructivePreview while preserving exact resolvedTargets and enforcing the 16 KiB JSON cap', async () => {
    const bidiName = `report\u202Etxt.exe`;
    const bidiPath = path.join(rootDir, bidiName);
    await writeFile(bidiPath, 'payload', 'utf8');

    const trashed: string[] = [];
    const handler = createDesktopToolCallHandler({
      defaultCwd: rootDir,
      trashItem: async (p) => {
        trashed.push(p);
        await rm(p, { force: true });
      },
    });

    const preview = MachinePreviewDeleteResultSchema.parse(
      await handler('preview_delete', { paths: [bidiName] }, ctx()),
    );
    // Machine target retains exact unsanitized path; display preview strips RLO (\u202E)
    expect(preview.resolvedTargets).toEqual([{ path: bidiPath, kind: 'file' }]);
    expect(preview.destructivePreview.targets[0]!.path).not.toContain('\u202E');
    expect(preview.destructivePreview.samplePaths[0]!).not.toContain('\u202E');

    await handler(
      'delete_path',
      { paths: [bidiPath], expectedTargets: preview.resolvedTargets },
      ctx(),
    );
    expect(trashed).toEqual([bidiPath]);
    await expect(lstat(bidiPath)).rejects.toMatchObject({ code: 'ENOENT' });

    // 16 KiB serialized JSON cap enforcement with 50 long paths
    const longDir = path.join(rootDir, 'a'.repeat(160));
    await mkdir(longDir, { recursive: true });
    const manyPaths: string[] = [];
    for (let i = 0; i < 50; i += 1) {
      const name = `file-${String(i).padStart(2, '0')}-${'b'.repeat(80)}.txt`;
      const full = path.join(longDir, name);
      await writeFile(full, 'z', 'utf8');
      manyPaths.push(full);
    }

    const cappedPreview = MachinePreviewDeleteResultSchema.parse(
      await handler('preview_delete', { paths: manyPaths }, ctx()),
    );
    expect(
      isDestructiveActionPreviewWithinBudget(
        cappedPreview.destructivePreview,
        MAX_DELETE_PREVIEW_JSON_BYTES,
      ),
    ).toBe(true);
  });

  it('returns TRASH_UNAVAILABLE with zero silent permanent fallback when trashItem is missing or fails', async () => {
    const filePath = path.join(rootDir, 'keep-me.txt');
    await writeFile(filePath, 'precious data', 'utf8');

    // Case 1: trashItem omitted
    const noTrashHandler = createDesktopToolCallHandler({ defaultCwd: rootDir });
    await expect(
      noTrashHandler('delete_path', { paths: ['keep-me.txt'] }, ctx()),
    ).rejects.toMatchObject({ code: 'TRASH_UNAVAILABLE' });
    expect(await readFile(filePath, 'utf8')).toBe('precious data');

    // Case 2: trashItem rejects
    const failingTrashHandler = createDesktopToolCallHandler({
      defaultCwd: rootDir,
      trashItem: async () => {
        throw new Error('No XDG trash directory on headless host');
      },
    });
    await expect(
      failingTrashHandler('delete_path', { paths: ['keep-me.txt'] }, ctx()),
    ).rejects.toMatchObject({ code: 'TRASH_UNAVAILABLE' });
    expect(await readFile(filePath, 'utf8')).toBe('precious data');
  });

  it('verifies permanent-mode expectedDigest and aborts with EDIT_CONFLICT on mid-approval directory change', async () => {
    const dir = path.join(rootDir, 'perm-dir');
    await mkdir(dir);
    await writeFile(path.join(dir, 'a.txt'), 'hello', 'utf8');

    const handler = createDesktopToolCallHandler({ defaultCwd: rootDir });
    const preview1 = MachinePreviewDeleteResultSchema.parse(
      await handler(
        'preview_delete',
        { paths: ['perm-dir'], permanent: true },
        ctx(),
      ),
    );
    const preview2 = MachinePreviewDeleteResultSchema.parse(
      await handler(
        'preview_delete',
        { paths: ['perm-dir'], permanent: true },
        ctx(),
      ),
    );
    expect(preview1.expectedDigest).toMatch(/^[a-f0-9]{64}$/);
    expect(preview1.expectedDigest).toBe(preview2.expectedDigest);

    // Mutate directory contents during approval window -> EDIT_CONFLICT, nothing removed
    await writeFile(path.join(dir, 'sneaky.txt'), 'surprise', 'utf8');
    await expect(
      handler(
        'delete_path',
        {
          paths: ['perm-dir'],
          permanent: true,
          expectedTargets: preview1.resolvedTargets,
          expectedDigest: preview1.expectedDigest,
        },
        ctx(),
      ),
    ).rejects.toMatchObject({ code: 'EDIT_CONFLICT' });
    expect(await readFile(path.join(dir, 'a.txt'), 'utf8')).toBe('hello');
    expect(await readFile(path.join(dir, 'sneaky.txt'), 'utf8')).toBe('surprise');

    // Re-preview after change -> permanent delete succeeds with fresh digest
    const freshPreview = MachinePreviewDeleteResultSchema.parse(
      await handler(
        'preview_delete',
        { paths: ['perm-dir'], permanent: true },
        ctx(),
      ),
    );
    expect(freshPreview.expectedDigest).not.toBe(preview1.expectedDigest);

    const result = MachineDeletePathResultSchema.parse(
      await handler(
        'delete_path',
        {
          paths: ['perm-dir'],
          permanent: true,
          expectedTargets: freshPreview.resolvedTargets,
          expectedDigest: freshPreview.expectedDigest,
        },
        ctx(),
      ),
    );
    expect(result.deleted).toEqual([{ path: dir, kind: 'dir' }]);
    await expect(lstat(dir)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('aborts with EDIT_CONFLICT when expectedTargets kind changes (file -> symlink or file -> dir) or target set drifts', async () => {
    const victim = path.join(rootDir, 'swap-target');
    const decoy = path.join(rootDir, 'decoy.txt');
    await writeFile(victim, 'original', 'utf8');
    await writeFile(decoy, 'decoy', 'utf8');

    const trashed: string[] = [];
    const handler = createDesktopToolCallHandler({
      defaultCwd: rootDir,
      trashItem: async (p) => {
        trashed.push(p);
        await rm(p, { recursive: true, force: true });
      },
    });

    const preview = MachinePreviewDeleteResultSchema.parse(
      await handler('preview_delete', { paths: ['swap-target'] }, ctx()),
    );
    expect(preview.resolvedTargets).toEqual([{ path: victim, kind: 'file' }]);

    // Swap file for a symlink before execution
    await rm(victim);
    await symlink(decoy, victim);

    await expect(
      handler(
        'delete_path',
        {
          paths: ['swap-target'],
          expectedTargets: preview.resolvedTargets,
        },
        ctx(),
      ),
    ).rejects.toMatchObject({ code: 'EDIT_CONFLICT' });
    expect(trashed).toEqual([]);
    expect((await lstat(victim)).isSymbolicLink()).toBe(true);

    // Swap symlink for a directory -> still EDIT_CONFLICT against original file preview
    await rm(victim);
    await mkdir(victim);
    await expect(
      handler(
        'delete_path',
        {
          paths: ['swap-target'],
          expectedTargets: preview.resolvedTargets,
        },
        ctx(),
      ),
    ).rejects.toMatchObject({ code: 'EDIT_CONFLICT' });
    expect(trashed).toEqual([]);

    // Target vanished -> EDIT_CONFLICT
    await rm(victim, { recursive: true });
    await expect(
      handler(
        'delete_path',
        {
          paths: ['swap-target'],
          expectedTargets: preview.resolvedTargets,
        },
        ctx(),
      ),
    ).rejects.toMatchObject({ code: 'EDIT_CONFLICT' });
  });

  it('aborts with EDIT_CONFLICT when a parent symlink is repointed between preview_delete and delete_path (Trash mode)', async () => {
    const dirA = path.join(rootDir, 'dir-a');
    const dirB = path.join(rootDir, 'dir-b');
    await mkdir(dirA);
    await mkdir(dirB);
    const fileA = path.join(dirA, 'a.txt');
    const fileB = path.join(dirB, 'a.txt');
    await writeFile(fileA, 'approved-a', 'utf8');
    await writeFile(fileB, 'unapproved-b', 'utf8');

    const linkDir = path.join(rootDir, 'linkdir');
    await symlink(dirA, linkDir);

    const trashed: string[] = [];
    const handler = createDesktopToolCallHandler({
      defaultCwd: rootDir,
      trashItem: async (p) => {
        trashed.push(p);
        await rm(p, { recursive: true, force: true });
      },
    });

    const canonicalFileA = await realpath(fileA);
    const preview = MachinePreviewDeleteResultSchema.parse(
      await handler('preview_delete', { paths: ['linkdir/a.txt'] }, ctx()),
    );
    expect(preview.resolvedTargets).toEqual([
      { path: canonicalFileA, kind: 'file' },
    ]);

    // Repoint parent symlink during approval window to dirB (which also contains a.txt)
    await rm(linkDir);
    await symlink(dirB, linkDir);

    await expect(
      handler(
        'delete_path',
        {
          paths: ['linkdir/a.txt'],
          expectedTargets: preview.resolvedTargets,
        },
        ctx(),
      ),
    ).rejects.toMatchObject({ code: 'EDIT_CONFLICT' });
    expect(trashed).toEqual([]);
    expect(await readFile(fileB, 'utf8')).toBe('unapproved-b');
    expect(await readFile(fileA, 'utf8')).toBe('approved-a');

    // Repointing back to dirA allows approved canonical target to be trashed
    await rm(linkDir);
    await symlink(dirA, linkDir);

    const deleted = MachineDeletePathResultSchema.parse(
      await handler(
        'delete_path',
        {
          paths: ['linkdir/a.txt'],
          expectedTargets: preview.resolvedTargets,
        },
        ctx(),
      ),
    );
    expect(deleted.deleted).toEqual([{ path: canonicalFileA, kind: 'file' }]);
    expect(trashed).toEqual([canonicalFileA]);
    await expect(lstat(fileA)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await readFile(fileB, 'utf8')).toBe('unapproved-b');
  });

  it('fails closed with VALIDATION_ERROR when permanent deletion omits or provides blank expectedDigest', async () => {
    const filePath = path.join(rootDir, 'must-stay.txt');
    await writeFile(filePath, 'do-not-delete', 'utf8');

    const handler = createDesktopToolCallHandler({ defaultCwd: rootDir });
    const preview = MachinePreviewDeleteResultSchema.parse(
      await handler(
        'preview_delete',
        { paths: ['must-stay.txt'], permanent: true },
        ctx(),
      ),
    );

    await expect(
      handler(
        'delete_path',
        {
          paths: ['must-stay.txt'],
          permanent: true,
          expectedTargets: preview.resolvedTargets,
        },
        ctx(),
      ),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });

    await expect(
      executeDeletePath(
        {
          paths: ['must-stay.txt'],
          permanent: true,
          expectedTargets: preview.resolvedTargets,
          expectedDigest: '   ',
        },
        rootDir,
      ),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });

    expect(await readFile(filePath, 'utf8')).toBe('do-not-delete');
  });

  it('honors AbortSignal in preview_delete and delete_path', async () => {
    const filePath = path.join(rootDir, 'abort-target.txt');
    await writeFile(filePath, 'hello', 'utf8');

    const handler = createDesktopToolCallHandler({
      defaultCwd: rootDir,
      trashItem: async () => undefined,
    });

    const controller = new AbortController();
    controller.abort(new Error('cancelled by user'));

    await expect(
      handler('preview_delete', { paths: ['abort-target.txt'] }, ctx(controller.signal)),
    ).rejects.toMatchObject({ code: 'EXECUTION_ERROR' });
    await expect(
      handler('delete_path', { paths: ['abort-target.txt'] }, ctx(controller.signal)),
    ).rejects.toMatchObject({ code: 'EXECUTION_ERROR' });
    expect(await readFile(filePath, 'utf8')).toBe('hello');
  });
});
