import { execFile } from 'node:child_process';
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createDesktopToolCallHandler } from '../src/main/executor/index.js';
import { MAX_READ_FILE_BYTES } from '../src/main/executor/types.js';

const execFileAsync = promisify(execFile);

describe('Desktop Host Local File & Search Primitives', () => {
  let rootDir: string;
  let handler: ReturnType<typeof createDesktopToolCallHandler>;

  beforeEach(async () => {
    rootDir = await mkdtemp(path.join(tmpdir(), 'bots-desktop-exec-'));
    handler = createDesktopToolCallHandler({ defaultCwd: rootDir });
  });

  afterEach(async () => {
    await rm(rootDir, { recursive: true, force: true });
  });

  function ctx(signal?: AbortSignal) {
    return {
      callId: 'test-call',
      signal: signal ?? new AbortController().signal,
    };
  }

  it('supports write_file, read_file (with line ranges and truncation), and edit_file via relative and absolute paths', async () => {
    const written = (await handler(
      'write_file',
      { path: 'notes/hello.txt', content: 'line1\nline2\nline3\nline4' },
      ctx(),
    )) as { path: string; bytesWritten: number };

    expect(written.path).toBe(path.join(rootDir, 'notes/hello.txt'));
    expect(written.bytesWritten).toBe(23);

    // Read by line range using absolute path
    const slice = (await handler(
      'read_file',
      { path: written.path, offset: 2, limit: 2 },
      ctx(),
    )) as {
      content: string;
      totalLines: number;
      startLine: number;
      endLine: number;
      truncated: boolean;
    };
    expect(slice).toEqual({
      path: written.path,
      content: 'line2\nline3',
      totalLines: 4,
      startLine: 2,
      endLine: 3,
      truncated: true,
    });

    // Edit single occurrence & conflict checks
    const edited = (await handler(
      'edit_file',
      { path: 'notes/hello.txt', oldText: 'line2', newText: 'LINE_TWO' },
      ctx(),
    )) as { path: string; replacements: number };
    expect(edited.replacements).toBe(1);

    await expect(
      handler(
        'edit_file',
        { path: 'notes/hello.txt', oldText: 'line', newText: 'x' },
        ctx(),
      ),
    ).rejects.toMatchObject({ code: 'EDIT_CONFLICT' });

    const editedAll = (await handler(
      'edit_file',
      {
        path: 'notes/hello.txt',
        oldText: 'line',
        newText: 'row',
        replaceAll: true,
      },
      ctx(),
    )) as { replacements: number };
    expect(editedAll.replacements).toBe(3);
    expect(await readFile(written.path, 'utf8')).toBe(
      'row1\nLINE_TWO\nrow3\nrow4',
    );

    // Large file read truncation protection
    const bigPath = path.join(rootDir, 'big.txt');
    await writeFile(bigPath, 'a'.repeat(MAX_READ_FILE_BYTES + 2048), 'utf8');
    const bigRead = (await handler(
      'read_file',
      { path: bigPath },
      ctx(),
    )) as { content: string; truncated: boolean };
    expect(bigRead.truncated).toBe(true);
    expect(Buffer.byteLength(bigRead.content, 'utf8')).toBeLessThanOrEqual(
      MAX_READ_FILE_BYTES,
    );
  });

  it('preserves file mode on atomic write/edit and cleans up temporary files on abort', async () => {
    const scriptPath = path.join(rootDir, 'run.sh');
    await writeFile(scriptPath, '#!/bin/sh\necho old\n', 'utf8');
    await chmod(scriptPath, 0o755);

    await handler(
      'edit_file',
      { path: scriptPath, oldText: 'echo old', newText: 'echo new' },
      ctx(),
    );
    const infoAfterEdit = await stat(scriptPath);
    expect(infoAfterEdit.mode & 0o777).toBe(0o755);

    await handler(
      'write_file',
      { path: scriptPath, content: '#!/bin/sh\necho replaced\n' },
      ctx(),
    );
    const infoAfterWrite = await stat(scriptPath);
    expect(infoAfterWrite.mode & 0o777).toBe(0o755);

    // Aborted write leaves no .bots-tmp residue
    const controller = new AbortController();
    controller.abort(new Error('cancelled'));
    await expect(
      handler(
        'write_file',
        { path: 'aborted.txt', content: 'should not exist' },
        ctx(controller.signal),
      ),
    ).rejects.toThrow();

    const entries = await readdir(rootDir);
    expect(entries.some((name) => name.includes('.bots-tmp'))).toBe(false);
    expect(entries.includes('aborted.txt')).toBe(false);
  });

  it('blocks directory overwrite, dangling symlinks, cyclic symlinks, and directory symlinks', async () => {
    const subDir = path.join(rootDir, 'folder');
    await mkdir(subDir);

    await expect(
      handler('write_file', { path: 'folder', content: 'x' }, ctx()),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });

    const danglingLink = path.join(rootDir, 'dangling');
    await symlink(path.join(rootDir, 'missing-target'), danglingLink);
    await expect(
      handler('write_file', { path: danglingLink, content: 'x' }, ctx()),
    ).rejects.toMatchObject({ code: 'PATH_ESCAPE' });

    const dirLink = path.join(rootDir, 'dir-link');
    await symlink(subDir, dirLink);
    await expect(
      handler('write_file', { path: dirLink, content: 'x' }, ctx()),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });

    const cycleA = path.join(rootDir, 'cycle-a');
    const cycleB = path.join(rootDir, 'cycle-b');
    await symlink(cycleB, cycleA);
    await symlink(cycleA, cycleB);
    await expect(
      handler('write_file', { path: cycleA, content: 'x' }, ctx()),
    ).rejects.toMatchObject({ code: 'PATH_ESCAPE' });
  });

  it('lists directories, finds files, and searches content while skipping ignored dirs unless explicitly targeted', async () => {
    await mkdir(path.join(rootDir, 'src'), { recursive: true });
    await mkdir(path.join(rootDir, 'node_modules/pkg'), { recursive: true });
    await mkdir(path.join(rootDir, '.git/objects'), { recursive: true });

    await writeFile(path.join(rootDir, 'src/app.ts'), 'const needle = "hello";\n', 'utf8');
    await writeFile(
      path.join(rootDir, 'node_modules/pkg/index.ts'),
      'const needle = "hidden";\n',
      'utf8',
    );
    await writeFile(path.join(rootDir, '.git/HEAD'), 'ref: refs/heads/main\n', 'utf8');

    const listed = (await handler('list_directory', {}, ctx())) as {
      entries: Array<{ name: string; type: string }>;
    };
    expect(listed.entries.map((e) => e.name)).toEqual(['.git', 'node_modules', 'src']);

    const foundDefault = (await handler(
      'find_files',
      { pattern: '**/*.ts' },
      ctx(),
    )) as { files: string[] };
    expect(foundDefault.files).toEqual([path.join(rootDir, 'src/app.ts')]);

    // Explicitly targeting node_modules includes its files
    const foundExplicit = (await handler(
      'find_files',
      { pattern: '**/*.ts', path: 'node_modules' },
      ctx(),
    )) as { files: string[] };
    expect(foundExplicit.files).toEqual([
      path.join(rootDir, 'node_modules/pkg/index.ts'),
    ]);

    const searched = (await handler(
      'search_content',
      { query: 'needle' },
      ctx(),
    )) as { matches: Array<{ path: string; line: number; text: string }> };
    expect(searched.matches).toEqual([
      {
        path: path.join(rootDir, 'src/app.ts'),
        line: 1,
        text: 'const needle = "hello";',
      },
    ]);
  });

  it('treats $$, $&, and $\' literally in edit_file and rejects binary / non-UTF-8 files', async () => {
    const target = path.join(rootDir, 'template.txt');
    await writeFile(target, 'prefix TOKEN suffix', 'utf8');

    await handler(
      'edit_file',
      {
        path: target,
        oldText: 'TOKEN',
        newText: '$$1 $& $\' $`',
      },
      ctx(),
    );
    expect(await readFile(target, 'utf8')).toBe('prefix $$1 $& $\' $` suffix');

    const nulPath = path.join(rootDir, 'binary.bin');
    await writeFile(nulPath, Buffer.from([0x61, 0x00, 0x62]));
    await expect(
      handler('edit_file', { path: nulPath, oldText: 'a', newText: 'c' }, ctx()),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });

    const invalidUtf8Path = path.join(rootDir, 'latin1.txt');
    await writeFile(invalidUtf8Path, Buffer.from([0xff, 0xfe, 0x61, 0x62]));
    await expect(
      handler(
        'edit_file',
        { path: invalidUtf8Path, oldText: 'ab', newText: 'cd' },
        ctx(),
      ),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
  });

  it('preserves symlinks to regular files on write/edit and supports >200-byte filenames', async () => {
    const realFile = path.join(rootDir, 'real-target.txt');
    await writeFile(realFile, 'alpha\nbeta\n', 'utf8');
    const linkFile = path.join(rootDir, 'alias.txt');
    await symlink(realFile, linkFile);

    await handler(
      'edit_file',
      { path: linkFile, oldText: 'beta', newText: 'BETA' },
      ctx(),
    );
    expect((await lstat(linkFile)).isSymbolicLink()).toBe(true);
    expect(await readFile(realFile, 'utf8')).toBe('alpha\nBETA\n');

    await handler(
      'write_file',
      { path: linkFile, content: 'overwritten-via-symlink\n' },
      ctx(),
    );
    expect((await lstat(linkFile)).isSymbolicLink()).toBe(true);
    expect(await readFile(realFile, 'utf8')).toBe('overwritten-via-symlink\n');

    // >200-byte filename atomic write does not trigger ENAMETOOLONG
    const longName = `${'x'.repeat(220)}.txt`;
    const written = (await handler(
      'write_file',
      { path: longName, content: 'long-name-ok' },
      ctx(),
    )) as { path: string };
    expect(await readFile(written.path, 'utf8')).toBe('long-name-ok');
  });

  it('handles CRLF and trailing newlines consistently in read_file and rejects FIFOs', async () => {
    const crlfPath = path.join(rootDir, 'crlf.txt');
    await writeFile(crlfPath, 'one\r\ntwo\r\nthree\r\n', 'utf8');

    const slice = (await handler(
      'read_file',
      { path: crlfPath, offset: 2, limit: 2 },
      ctx(),
    )) as {
      content: string;
      totalLines: number;
      startLine: number;
      endLine: number;
      truncated: boolean;
    };
    expect(slice).toEqual({
      path: crlfPath,
      content: 'two\r\nthree\r',
      totalLines: 4,
      startLine: 2,
      endLine: 3,
      truncated: true,
    });

    const trailingLfPath = path.join(rootDir, 'trailing-lf.txt');
    await writeFile(trailingLfPath, 'a\nb\n', 'utf8');
    const lfRes = (await handler('read_file', { path: trailingLfPath }, ctx())) as {
      content: string;
      totalLines: number;
      startLine: number;
      endLine: number;
      truncated: boolean;
    };
    expect(lfRes).toEqual({
      path: trailingLfPath,
      content: 'a\nb\n',
      totalLines: 3,
      startLine: 1,
      endLine: 3,
      truncated: false,
    });

    if (process.platform !== 'win32') {
      const fifoPath = path.join(rootDir, 'pipe.fifo');
      await execFileAsync('mkfifo', [fifoPath]);
      await expect(
        handler('read_file', { path: fifoPath }, ctx()),
      ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
      await expect(
        handler('edit_file', { path: fifoPath, oldText: 'a', newText: 'b' }, ctx()),
      ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    }
  });
});
