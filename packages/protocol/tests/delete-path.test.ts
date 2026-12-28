import { describe, expect, it } from 'vitest';
import {
  AttentionItemSchema,
  CONTROL_AND_BIDI_RE,
  ChatToolApprovalRequestedPayloadSchema,
  DestructiveActionPreviewSchema,
  DestructiveActionPreviewTargetSchema,
  DestructiveDeleteModeSchema,
  DestructivePreviewTargetKindSchema,
  ExecutionApprovalCategorySchema,
  ExecutionErrorCodeSchema,
  MAX_DELETE_PATHS,
  MAX_DELETE_PREVIEW_DISPLAY_PATH_CHARS,
  MAX_DELETE_PREVIEW_JSON_BYTES,
  MAX_DELETE_PREVIEW_SAMPLE_PATHS,
  MAX_DELETE_PREVIEW_SCAN_ENTRIES,
  MAX_DELETE_PREVIEW_TIME_MS,
  MachineApprovalRequestedFrameSchema,
  MachineDeletePathArgsSchema,
  MachineDeletePathResultSchema,
  MachineHelloFrameSchema,
  MachinePreviewDeleteArgsSchema,
  MachinePreviewDeleteResultSchema,
  MachineToolArgsSchemas,
  MachineToolNameSchema,
  MachineToolResultSchemas,
  ToolApprovalMetadataSchema,
  cloneDestructiveActionPreview,
  isApprovalSessionExemptible,
  isDestructiveActionPreviewWithinBudget,
  isSessionExemptibleApprovalCategory,
  sanitizeControlAndBidiText,
  sanitizeDestructiveActionPreview,
  type DestructiveActionPreview,
  type MachineDeletePathArgs,
  type MachineDeletePathResult,
  type MachinePreviewDeleteArgs,
  type MachinePreviewDeleteResult,
} from '../src/index.js';

const NOW = '2026-12-26T07:15:00.000Z';

function makePreview(
  overrides: Partial<DestructiveActionPreview> = {},
): DestructiveActionPreview {
  return {
    mode: 'trash',
    targets: [{ path: '/Users/alice/docs/old', kind: 'dir' }],
    fileCount: 12,
    dirCount: 3,
    symlinkCount: 1,
    totalBytes: 48_128,
    samplePaths: ['/Users/alice/docs/old/a.txt', '/Users/alice/docs/old/b.txt'],
    missingPaths: [],
    truncated: false,
    ...overrides,
  };
}

describe('delete_path execution constants, TRASH_UNAVAILABLE, and BiDi sanitization', () => {
  it('exports TRASH_UNAVAILABLE error code and bounded preview constants', () => {
    expect(ExecutionErrorCodeSchema.parse('TRASH_UNAVAILABLE')).toBe(
      'TRASH_UNAVAILABLE',
    );
    expect(MAX_DELETE_PATHS).toBe(50);
    expect(MAX_DELETE_PREVIEW_SCAN_ENTRIES).toBe(5_000);
    expect(MAX_DELETE_PREVIEW_TIME_MS).toBe(5_000);
    expect(MAX_DELETE_PREVIEW_SAMPLE_PATHS).toBe(20);
    expect(MAX_DELETE_PREVIEW_DISPLAY_PATH_CHARS).toBe(256);
    expect(MAX_DELETE_PREVIEW_JSON_BYTES).toBe(16 * 1024);
  });

  it('strips control and BiDi override/isolate characters, collapses whitespace, and caps length', () => {
    // BiDi RLO (U+202E), LRI (U+2066), PDI (U+2069), LRM (U+200E), RLM (U+200F), ALM (U+061C), C0/C1 controls
    expect(
      sanitizeControlAndBidiText(
        '  /tmp/\u202efdp.exe\u0000\n\t\u0085\u2066hidden\u2069\u200e\u200f\u061c  ',
        256,
      ),
    ).toBe('/tmp/ fdp.exe hidden');

    expect(sanitizeControlAndBidiText('Routine: Daily\u202e\nDigest', 120)).toBe(
      'Routine: Daily Digest',
    );

    const longPath = `/Users/alice/${'a'.repeat(300)}`;
    const capped = sanitizeControlAndBidiText(
      longPath,
      MAX_DELETE_PREVIEW_DISPLAY_PATH_CHARS,
    );
    expect(capped.length).toBe(MAX_DELETE_PREVIEW_DISPLAY_PATH_CHARS);
    expect(capped.endsWith('...')).toBe(true);

    // Small/zero maxChars edge cases never exceed maxChars
    expect(sanitizeControlAndBidiText('abcdef', 0)).toBe('');
    expect(sanitizeControlAndBidiText('abcdef', 2)).toBe('ab');
    expect(sanitizeControlAndBidiText('abcdef', 3)).toBe('abc');
    expect(sanitizeControlAndBidiText('abcdef', 5)).toBe('ab...');

    // Exported regex strips control and BiDi override characters
    expect('/tmp/\u202ea\u0000b\u2066c'.replace(CONTROL_AND_BIDI_RE, ' ')).toBe(
      '/tmp/ a b c',
    );
  });

  it('sanitizes DestructiveActionPreview display paths and trims to the 16 KiB JSON budget', () => {
    const hugePreview: DestructiveActionPreview = {
      mode: 'trash',
      targets: Array.from({ length: MAX_DELETE_PATHS + 5 }, (_, i) => ({
        path: `/Users/alice/\u202edir-${i}/${'x'.repeat(300)}`,
        kind: 'dir' as const,
      })),
      fileCount: 150,
      dirCount: 55,
      symlinkCount: 2,
      totalBytes: 12_500_000,
      samplePaths: Array.from(
        { length: MAX_DELETE_PREVIEW_SAMPLE_PATHS + 5 },
        (_, i) => `/Users/alice/\u202esample-${i}/${'y'.repeat(300)}`,
      ),
      missingPaths: Array.from(
        { length: MAX_DELETE_PATHS + 5 },
        (_, i) => `/Users/alice/\u2066missing-${i}/${'z'.repeat(300)}`,
      ),
      truncated: false,
    };

    const sanitized = sanitizeDestructiveActionPreview(hugePreview);
    expect(DestructiveActionPreviewSchema.safeParse(sanitized).success).toBe(
      true,
    );
    expect(
      isDestructiveActionPreviewWithinBudget(
        sanitized,
        MAX_DELETE_PREVIEW_JSON_BYTES,
      ),
    ).toBe(true);
    expect(sanitized.targets.length).toBeLessThanOrEqual(MAX_DELETE_PATHS);
    expect(sanitized.targets[0]!.path).not.toContain('\u202e');
    expect(sanitized.targets[0]!.path.length).toBeLessThanOrEqual(
      MAX_DELETE_PREVIEW_DISPLAY_PATH_CHARS,
    );

    // Fallback placeholder when a path consists solely of control/BiDi chars
    const controlOnly = sanitizeDestructiveActionPreview(
      makePreview({
        targets: [{ path: '\u202e\u0007', kind: 'file' }],
        samplePaths: ['\u2066\n'],
        missingPaths: ['\u0000'],
      }),
    );
    expect(controlOnly.targets[0]!.path).toBe('(path)');
    expect(controlOnly.samplePaths[0]).toBe('(path)');
    expect(controlOnly.missingPaths[0]).toBe('(path)');

    // Type-level verification that inferred machine delete payload types are exported
    const previewArgs: MachinePreviewDeleteArgs = { paths: ['/tmp/a'] };
    const deleteArgs: MachineDeletePathArgs = {
      paths: ['/tmp/a'],
      permanent: true,
      expectedTargets: [{ path: '/tmp/a', kind: 'file' }],
      expectedDigest: 'a'.repeat(64),
    };
    const previewRes: MachinePreviewDeleteResult = {
      mode: 'trash',
      resolvedTargets: [],
      missingPaths: [],
      allMissing: true,
      destructivePreview: makePreview(),
    };
    const deleteRes: MachineDeletePathResult = {
      mode: 'trash',
      deleted: [],
      missing: [],
      failed: [],
    };
    expect([previewArgs, deleteArgs, previewRes, deleteRes]).toHaveLength(4);
  });
});

describe('file_delete approval category and DestructiveActionPreview contract', () => {
  it('marks file_delete as a valid non-exemptible approval category', () => {
    expect(ExecutionApprovalCategorySchema.parse('file_delete')).toBe(
      'file_delete',
    );
    expect(isSessionExemptibleApprovalCategory('file_delete')).toBe(false);
    expect(isApprovalSessionExemptible('file_delete')).toBe(false);
    expect(isApprovalSessionExemptible('file_delete', 'web')).toBe(false);
  });

  it('validates DestructiveActionPreview bounds, byte cap helper, and deep clone immutability', () => {
    expect(DestructiveDeleteModeSchema.parse('trash')).toBe('trash');
    expect(DestructiveDeleteModeSchema.parse('permanent')).toBe('permanent');
    expect(DestructiveDeleteModeSchema.safeParse('recycle').success).toBe(false);

    for (const kind of ['file', 'dir', 'symlink'] as const) {
      expect(DestructivePreviewTargetKindSchema.parse(kind)).toBe(kind);
    }
    expect(DestructivePreviewTargetKindSchema.safeParse('fifo').success).toBe(
      false,
    );

    expect(
      DestructiveActionPreviewTargetSchema.parse({
        path: '/tmp/a.txt',
        kind: 'file',
      }),
    ).toEqual({ path: '/tmp/a.txt', kind: 'file' });
    expect(
      DestructiveActionPreviewTargetSchema.safeParse({
        path: 'a'.repeat(MAX_DELETE_PREVIEW_DISPLAY_PATH_CHARS + 1),
        kind: 'file',
      }).success,
    ).toBe(false);

    const preview = makePreview();
    expect(DestructiveActionPreviewSchema.parse(preview)).toEqual(preview);
    expect(isDestructiveActionPreviewWithinBudget(preview)).toBe(true);

    // Rejects > 50 targets, > 20 samplePaths, > 50 missingPaths, negative counts
    expect(
      DestructiveActionPreviewSchema.safeParse(
        makePreview({
          targets: Array.from({ length: MAX_DELETE_PATHS + 1 }, (_, i) => ({
            path: `/tmp/f-${i}`,
            kind: 'file' as const,
          })),
        }),
      ).success,
    ).toBe(false);
    expect(
      DestructiveActionPreviewSchema.safeParse(
        makePreview({
          samplePaths: Array.from(
            { length: MAX_DELETE_PREVIEW_SAMPLE_PATHS + 1 },
            (_, i) => `/tmp/s-${i}`,
          ),
        }),
      ).success,
    ).toBe(false);
    expect(
      DestructiveActionPreviewSchema.safeParse(
        makePreview({
          missingPaths: Array.from(
            { length: MAX_DELETE_PATHS + 1 },
            (_, i) => `/tmp/m-${i}`,
          ),
        }),
      ).success,
    ).toBe(false);
    expect(
      DestructiveActionPreviewSchema.safeParse(makePreview({ totalBytes: -1 }))
        .success,
    ).toBe(false);

    // Rejects preview that fits array/char caps individually but exceeds 16 KiB serialized JSON
    const oversizedPreview = makePreview({
      targets: Array.from({ length: MAX_DELETE_PATHS }, (_, i) => ({
        path: `/${i}-${'x'.repeat(MAX_DELETE_PREVIEW_DISPLAY_PATH_CHARS - 6)}`,
        kind: 'file' as const,
      })),
      missingPaths: Array.from({ length: MAX_DELETE_PATHS }, (_, i) =>
        `/${i}-${'y'.repeat(MAX_DELETE_PREVIEW_DISPLAY_PATH_CHARS - 6)}`,
      ),
    });
    expect(isDestructiveActionPreviewWithinBudget(oversizedPreview)).toBe(false);
    expect(DestructiveActionPreviewSchema.safeParse(oversizedPreview).success).toBe(
      false,
    );

    // Deep clone produces independent nested arrays & target objects
    const cloned = cloneDestructiveActionPreview(preview);
    expect(cloned).toEqual(preview);
    expect(cloned).not.toBe(preview);
    expect(cloned.targets).not.toBe(preview.targets);
    expect(cloned.targets[0]).not.toBe(preview.targets[0]);
    expect(cloned.samplePaths).not.toBe(preview.samplePaths);
    expect(cloned.missingPaths).not.toBe(preview.missingPaths);
  });

  it('supports optional destructivePreview on approval metadata, chat event, and attention item while staying backward compatible', () => {
    const preview = makePreview({ mode: 'permanent', truncated: false });

    const legacyMeta = {
      approvalId: 'apr-1',
      category: 'file_delete' as const,
      machineId: 'mach-1',
      machineLabel: 'MacBook Pro',
      toolName: 'delete_path',
      summary: 'PERMANENT DELETE: 12 files',
      expiresAt: NOW,
    };
    expect(ToolApprovalMetadataSchema.parse(legacyMeta)).toEqual(legacyMeta);
    expect(
      ToolApprovalMetadataSchema.parse({
        ...legacyMeta,
        destructivePreview: preview,
      }),
    ).toEqual({ ...legacyMeta, destructivePreview: preview });
    expect(
      ToolApprovalMetadataSchema.safeParse({
        ...legacyMeta,
        destructivePreview: { mode: 'invalid' },
      }).success,
    ).toBe(false);

    const legacyChat = {
      sessionId: 'sess-1',
      runId: 'run-1',
      toolCallId: 'tc-1',
      approvalId: 'apr-1',
      category: 'file_delete' as const,
      machineId: 'mach-1',
      machineLabel: 'MacBook Pro',
      toolName: 'delete_path',
      summary: 'PERMANENT DELETE: 12 files',
      expiresAt: NOW,
    };
    expect(ChatToolApprovalRequestedPayloadSchema.parse(legacyChat)).toEqual(
      legacyChat,
    );
    expect(
      ChatToolApprovalRequestedPayloadSchema.parse({
        ...legacyChat,
        destructivePreview: preview,
      }),
    ).toEqual({ ...legacyChat, destructivePreview: preview });

    const legacyAttention = {
      kind: 'execution_approval' as const,
      approvalId: 'apr-1',
      sessionId: 'sess-1',
      runId: 'run-1',
      machineId: 'mach-1',
      machineLabel: 'MacBook Pro',
      toolName: 'delete_path',
      category: 'file_delete' as const,
      summary: 'PERMANENT DELETE: 12 files',
      expiresAt: NOW,
      createdAt: NOW,
    };
    expect(AttentionItemSchema.parse(legacyAttention)).toEqual(legacyAttention);
    expect(
      AttentionItemSchema.parse({
        ...legacyAttention,
        destructivePreview: preview,
      }),
    ).toEqual({ ...legacyAttention, destructivePreview: preview });

    // MachineApprovalRequestedFrameSchema accepts file_delete category without exposing destructivePreview
    expect(
      MachineApprovalRequestedFrameSchema.parse({
        type: 'machine.approval.requested',
        approvalId: 'apr-1',
        sessionId: 'sess-1',
        runId: 'run-1',
        toolName: 'delete_path',
        category: 'file_delete',
        summary: 'Trash: 12 files',
        expiresAt: NOW,
      }).category,
    ).toBe('file_delete');
    expect('destructivePreview' in MachineApprovalRequestedFrameSchema.shape).toBe(
      false,
    );
  });
});

describe('machine protocol schemas for capabilities, preview_delete, and delete_path', () => {
  it('validates optional bounded capabilities on MachineHelloFrameSchema and preserves legacy hello compatibility', () => {
    const legacyHello = {
      type: 'machine.hello' as const,
      machineId: 'mach-1',
      label: 'MacBook Pro',
      platform: 'darwin' as const,
      arch: 'arm64',
      appVersion: '0.2.0',
    };
    expect(MachineHelloFrameSchema.parse(legacyHello)).toEqual(legacyHello);

    const withCaps = {
      ...legacyHello,
      capabilities: ['delete_path'],
    };
    expect(MachineHelloFrameSchema.parse(withCaps)).toEqual(withCaps);

    // Rejects > 32 items
    expect(
      MachineHelloFrameSchema.safeParse({
        ...legacyHello,
        capabilities: Array.from({ length: 33 }, (_, i) => `cap_${i}`),
      }).success,
    ).toBe(false);

    // Rejects item > 64 chars
    expect(
      MachineHelloFrameSchema.safeParse({
        ...legacyHello,
        capabilities: ['c'.repeat(65)],
      }).success,
    ).toBe(false);

    // Rejects control characters or empty/blank strings in capabilities
    expect(
      MachineHelloFrameSchema.safeParse({
        ...legacyHello,
        capabilities: ['delete_path\nspoof'],
      }).success,
    ).toBe(false);
    expect(
      MachineHelloFrameSchema.safeParse({
        ...legacyHello,
        capabilities: ['delete_path\u0000'],
      }).success,
    ).toBe(false);
    expect(
      MachineHelloFrameSchema.safeParse({
        ...legacyHello,
        capabilities: ['   '],
      }).success,
    ).toBe(false);
  });

  it('validates preview_delete args & result and preserves expectedTargets and expectedDigest on delete_path args', () => {
    expect(MachineToolNameSchema.parse('preview_delete')).toBe('preview_delete');
    expect(MachineToolNameSchema.parse('delete_path')).toBe('delete_path');

    expect(MachineToolArgsSchemas.preview_delete).toBe(
      MachinePreviewDeleteArgsSchema,
    );
    expect(MachineToolResultSchemas.preview_delete).toBe(
      MachinePreviewDeleteResultSchema,
    );
    expect(MachineToolArgsSchemas.delete_path).toBe(MachineDeletePathArgsSchema);
    expect(MachineToolResultSchemas.delete_path).toBe(
      MachineDeletePathResultSchema,
    );

    // preview_delete args bounds
    expect(
      MachineToolArgsSchemas.preview_delete.parse({
        paths: ['/tmp/a.txt'],
        permanent: false,
      }),
    ).toEqual({ paths: ['/tmp/a.txt'], permanent: false });
    expect(
      MachineToolArgsSchemas.preview_delete.safeParse({ paths: [] }).success,
    ).toBe(false);
    expect(
      MachineToolArgsSchemas.preview_delete.safeParse({
        paths: Array.from({ length: MAX_DELETE_PATHS + 1 }, (_, i) => `/tmp/${i}`),
      }).success,
    ).toBe(false);

    // preview_delete result allows exact machine paths > 256 chars while destructivePreview display paths stay <= 256
    const exactLongPath = `/Users/alice/workspace/${'nested/'.repeat(45)}file.txt`;
    expect(exactLongPath.length).toBeGreaterThan(
      MAX_DELETE_PREVIEW_DISPLAY_PATH_CHARS,
    );
    const previewResult = {
      mode: 'permanent' as const,
      resolvedTargets: [{ path: exactLongPath, kind: 'file' as const }],
      missingPaths: ['/Users/alice/missing.txt'],
      allMissing: false,
      expectedDigest: 'a'.repeat(64),
      destructivePreview: makePreview({
        mode: 'permanent',
        targets: [
          {
            path: sanitizeControlAndBidiText(
              exactLongPath,
              MAX_DELETE_PREVIEW_DISPLAY_PATH_CHARS,
            ),
            kind: 'file',
          },
        ],
        missingPaths: ['/Users/alice/missing.txt'],
      }),
    };
    expect(MachinePreviewDeleteResultSchema.parse(previewResult)).toEqual(
      previewResult,
    );

    // delete_path args MUST preserve expectedTargets and expectedDigest (never stripped by Zod)
    const deleteArgsInput = {
      paths: [exactLongPath],
      permanent: true,
      expectedTargets: [{ path: exactLongPath, kind: 'file' as const }],
      expectedDigest: 'b'.repeat(64),
    };
    const parsedDeleteArgs =
      MachineToolArgsSchemas.delete_path.safeParse(deleteArgsInput);
    expect(parsedDeleteArgs.success).toBe(true);
    if (parsedDeleteArgs.success) {
      expect(parsedDeleteArgs.data).toEqual(deleteArgsInput);
      expect(parsedDeleteArgs.data.expectedTargets).toEqual([
        { path: exactLongPath, kind: 'file' },
      ]);
      expect(parsedDeleteArgs.data.expectedDigest).toBe('b'.repeat(64));
    }

    // delete_path result validates deleted, missing, and failed with TRASH_UNAVAILABLE
    const deleteResult = {
      mode: 'trash' as const,
      deleted: [{ path: '/tmp/a.txt', kind: 'file' as const }],
      missing: ['/tmp/gone.txt'],
      failed: [
        {
          path: '/mnt/net/file.txt',
          code: 'TRASH_UNAVAILABLE' as const,
          message: 'OS Trash is unavailable on this volume',
        },
      ],
    };
    expect(MachineDeletePathResultSchema.parse(deleteResult)).toEqual(
      deleteResult,
    );
  });
});
