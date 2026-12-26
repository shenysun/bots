import { EventEmitter } from 'node:events';
import {
  MAX_DELETE_PREVIEW_DISPLAY_PATH_CHARS,
  MAX_DELETE_PREVIEW_JSON_BYTES,
  utf8ByteLength,
  type DestructiveActionPreview,
} from '@bots/protocol';
import { describe, expect, it, vi } from 'vitest';
import type { WebSocket } from 'ws';
import {
  ApprovalCoordinator,
  classifyToolApprovalCategory,
  sanitizeApprovalInputPreview,
  summarizeApprovalToolCall,
  type ApprovalRequestedNotice,
} from '../src/execution/approval-coordinator.js';
import { CloudSandboxManager } from '../src/execution/cloud-sandbox-manager.js';
import { createDesktopHostExecutionTarget } from '../src/execution/desktop-target-adapter.js';
import { ExecutionTargetRouter } from '../src/execution/execution-target-router.js';
import { InMemoryCloudSandboxDriver } from '../src/execution/memory-sandbox-driver.js';
import { createBotExecutionTarget } from '../src/execution/sandbox-target-adapter.js';
import { ExecutionTargetError } from '../src/execution/types.js';
import { InMemoryBotsRepository } from '../src/repositories/memory-repository.js';
import { WsConnectionRegistry } from '../src/ws/connection.js';
import { MachineCallCoordinator } from '../src/ws/machine-call-coordinator.js';
import { attachMachineSocket, parseMachineFrame } from '../src/ws/machine-gateway.js';
import { MachineRegistry } from '../src/ws/machine-registry.js';

class FakeMachineSocket extends EventEmitter {
  readonly OPEN = 1;
  readonly CLOSED = 3;
  readyState = 1;
  readonly sent: string[] = [];

  send = vi.fn((payload: string) => {
    this.sent.push(payload);
  });

  close = vi.fn(() => {
    this.readyState = this.CLOSED;
    this.emit('close');
  });
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 6; i += 1) {
    await Promise.resolve();
  }
}

describe('Desktop Host capabilities & delete_path server seams', () => {
  it('persists capabilities from machine.hello on RegisteredMachineConnection and defaults legacy clients to empty set', async () => {
    const repository = new InMemoryBotsRepository();
    const { user } = await repository.createUserWithDefaultBot({
      email: 'caps@bots.local',
      passwordHash: 'hash',
      displayName: 'Caps User',
    });
    const registry = new WsConnectionRegistry();
    const machineRegistry = new MachineRegistry();
    const machineCallCoordinator = new MachineCallCoordinator({
      repository,
      machineRegistry,
    });

    const modernSocket = new FakeMachineSocket();
    attachMachineSocket(
      modernSocket as unknown as WebSocket,
      {
        connectionId: 'conn-modern',
        userId: user.id,
        sessionId: 'sess-modern',
        socket: modernSocket as unknown as WebSocket,
      },
      {
        repository,
        registry,
        machineRegistry,
        machineCallCoordinator,
        config: { helloTimeoutMs: 0, heartbeatIntervalMs: 0, readTimeoutMs: 0 },
      },
    );
    modernSocket.emit(
      'message',
      JSON.stringify({
        type: 'machine.hello',
        machineId: 'mac-modern',
        label: 'Modern Mac',
        platform: 'darwin',
        arch: 'arm64',
        appVersion: '0.2.0',
        capabilities: ['delete_path'],
      }),
    );

    const legacySocket = new FakeMachineSocket();
    attachMachineSocket(
      legacySocket as unknown as WebSocket,
      {
        connectionId: 'conn-legacy',
        userId: user.id,
        sessionId: 'sess-legacy',
        socket: legacySocket as unknown as WebSocket,
      },
      {
        repository,
        registry,
        machineRegistry,
        machineCallCoordinator,
        config: { helloTimeoutMs: 0, heartbeatIntervalMs: 0, readTimeoutMs: 0 },
      },
    );
    legacySocket.emit(
      'message',
      JSON.stringify({
        type: 'machine.hello',
        machineId: 'mac-legacy',
        label: 'Legacy Mac',
        platform: 'darwin',
        arch: 'arm64',
        appVersion: '0.1.0',
      }),
    );

    await flushMicrotasks();

    const modernConn = machineRegistry.getConnection(user.id, 'mac-modern');
    expect(modernConn).not.toBeNull();
    expect(modernConn?.capabilities.has('delete_path')).toBe(true);
    expect(modernConn?.capabilities.size).toBe(1);

    const legacyConn = machineRegistry.getConnection(user.id, 'mac-legacy');
    expect(legacyConn).not.toBeNull();
    expect(legacyConn?.capabilities.has('delete_path')).toBe(false);
    expect(legacyConn?.capabilities.size).toBe(0);

    // TRASH_UNAVAILABLE is preserved through machine-gateway frame parsing
    expect(
      parseMachineFrame(
        JSON.stringify({
          type: 'machine.call.result',
          callId: 'call-trash',
          generation: 1,
          ok: false,
          error: {
            code: 'TRASH_UNAVAILABLE',
            message: 'OS Trash unavailable on mounted volume',
          },
        }),
      ),
    ).toEqual({
      type: 'machine.call.result',
      callId: 'call-trash',
      generation: 1,
      ok: false,
      error: {
        code: 'TRASH_UNAVAILABLE',
        message: 'OS Trash unavailable on mounted volume',
      },
    });
  });

  it('classifies preview_delete as read-only, delete_path as file_delete, and fails closed with VALIDATION_ERROR on unknown tools', () => {
    for (const readOnly of [
      'read_file',
      'list_directory',
      'find_files',
      'search_content',
      'browser_navigate',
      'browser_snapshot',
      'browser_screenshot',
      'preview_delete',
    ]) {
      expect(classifyToolApprovalCategory(readOnly)).toBeNull();
    }
    expect(classifyToolApprovalCategory('delete_path')).toBe('file_delete');

    expect(() => classifyToolApprovalCategory('unknown_tool')).toThrowError(
      ExecutionTargetError,
    );
    try {
      classifyToolApprovalCategory('rm_rf');
      expect.unreachable('expected unknown tool to throw');
    } catch (err) {
      expect(err).toBeInstanceOf(ExecutionTargetError);
      expect((err as ExecutionTargetError).code).toBe('VALIDATION_ERROR');
    }
  });

  it('enforces non-exemptible file_delete approvals, sanitizes/caps destructivePreview immutably, and scrubs BiDi from tool.input', async () => {
    const coordinator = new ApprovalCoordinator({ approvalTimeoutMs: 5_000 });

    // Grant both file_write and shell exemptions first; neither may bypass file_delete.
    for (const tool of ['write_file', 'shell'] as const) {
      let grantId = '';
      const grant = coordinator.requestApproval({
        userId: 'u-1',
        sessionId: 's-1',
        runId: 'r-1',
        machineId: 'm-1',
        machineLabel: 'Work Mac',
        tool,
        args: tool === 'shell' ? { command: 'echo ok' } : { path: 'a.txt', content: '1' },
        onRequested: (n) => {
          grantId = n.approvalId;
        },
      });
      coordinator.resolveApproval({
        userId: 'u-1',
        sessionId: 's-1',
        runId: 'r-1',
        approvalId: grantId,
        decision: 'allow_for_session',
      });
      await grant;
    }

    const hugePreview: DestructiveActionPreview = {
      mode: 'trash',
      targets: Array.from({ length: 40 }, (_, i) => ({
        path: `/Users/alice/\u202edir-${i}/${'x'.repeat(300)}`,
        kind: 'dir' as const,
      })),
      fileCount: 150,
      dirCount: 40,
      symlinkCount: 2,
      totalBytes: 12_500_000,
      samplePaths: Array.from({ length: 20 }, (_, i) => `/Users/alice/sample-\u202e${i}/${'y'.repeat(300)}`),
      missingPaths: Array.from({ length: 40 }, (_, i) => `/Users/alice/missing-\u2066${i}/${'z'.repeat(300)}`),
      truncated: false,
    };

    let notice: ApprovalRequestedNotice | null = null;
    const pendingDelete = coordinator.requestApproval({
      userId: 'u-1',
      sessionId: 's-1',
      runId: 'r-1',
      machineId: 'm-1',
      machineLabel: 'Work Mac',
      tool: 'delete_path',
      args: {
        paths: [`/Users/alice/\u202e${'a'.repeat(300)}.txt`],
        permanent: false,
        expectedTargets: [
          { path: '/Users/alice/\u202eevil\nfile.txt', kind: 'file' },
        ],
      },
      destructivePreview: hugePreview,
      onRequested: (ev) => {
        notice = ev;
      },
    });

    expect(notice).not.toBeNull();
    expect(notice!.category).toBe('file_delete');
    expect(notice!.destructivePreview).toBeDefined();
    const emittedPreview = notice!.destructivePreview!;
    expect(utf8ByteLength(JSON.stringify(emittedPreview))).toBeLessThanOrEqual(
      MAX_DELETE_PREVIEW_JSON_BYTES,
    );
    expect(emittedPreview.targets[0]!.path).not.toContain('\u202e');
    expect(emittedPreview.targets[0]!.path.length).toBeLessThanOrEqual(
      MAX_DELETE_PREVIEW_DISPLAY_PATH_CHARS,
    );

    // Mutating the emitted notice preview must NOT mutate listPendingByUser snapshot
    emittedPreview.targets[0]!.path = 'MUTATED';
    const inboxItems = coordinator.listPendingByUser('u-1');
    expect(inboxItems).toHaveLength(1);
    expect(inboxItems[0]!.destructivePreview).toBeDefined();
    expect(inboxItems[0]!.destructivePreview!.targets[0]!.path).not.toBe('MUTATED');
    expect(Object.isFrozen(inboxItems[0]!.destructivePreview)).toBe(true);
    expect(Object.isFrozen(inboxItems[0]!.destructivePreview!.targets)).toBe(true);

    // tool.input must scrub BiDi/control chars at all depths and cap delete_path strings at 256 chars
    const serializedInput = JSON.stringify(notice!.input);
    expect(serializedInput).not.toContain('\u202e');
    expect(serializedInput).not.toContain('\\n');
    const previewPaths = notice!.input.paths as string[];
    expect(previewPaths[0]!.length).toBeLessThanOrEqual(
      MAX_DELETE_PREVIEW_DISPLAY_PATH_CHARS,
    );
    const directSanitized = sanitizeApprovalInputPreview(
      {
        paths: [`/tmp/\u202e${'b'.repeat(320)}`],
        expectedTargets: [{ path: '/tmp/\u2066nested\u202e.txt', kind: 'file' }],
      },
      'delete_path',
    );
    expect(JSON.stringify(directSanitized)).not.toContain('\u202e');
    expect(JSON.stringify(directSanitized)).not.toContain('\u2066');
    expect((directSanitized.paths as string[])[0]!.length).toBeLessThanOrEqual(256);

    // allow_for_session is rejected server-side for file_delete
    const sessionAttempt = coordinator.resolveApproval({
      userId: 'u-1',
      sessionId: 's-1',
      runId: 'r-1',
      approvalId: notice!.approvalId,
      decision: 'allow_for_session',
    });
    expect(sessionAttempt).toEqual({
      resolved: false,
      approvalId: notice!.approvalId,
    });
    expect(coordinator.pendingCount).toBe(1);

    // allow_once resolves cleanly
    const allowOnce = coordinator.resolveApproval({
      userId: 'u-1',
      sessionId: 's-1',
      runId: 'r-1',
      approvalId: notice!.approvalId,
      decision: 'allow_once',
    });
    expect(allowOnce).toEqual({
      resolved: true,
      approvalId: notice!.approvalId,
      outcome: 'allow_once',
    });
    await expect(pendingDelete).resolves.toBeUndefined();
    coordinator.dispose();
  });

  it('formats concise <=120-char delete_path summaries containing mode, counts, bytes, truncation, and target label without leaking samplePaths', () => {
    const trashPreview: DestructiveActionPreview = {
      mode: 'trash',
      targets: [
        { path: '/Users/alice/Downloads/old-builds', kind: 'dir' },
        { path: '/Users/alice/Downloads/temp.log', kind: 'file' },
      ],
      fileCount: 12,
      dirCount: 2,
      symlinkCount: 1,
      totalBytes: 2_621_440,
      samplePaths: ['/Users/alice/Downloads/old-builds/secret-sample-file.env'],
      missingPaths: [],
      truncated: false,
    };
    const trashSummary = summarizeApprovalToolCall(
      'delete_path',
      { paths: ['/Users/alice/Downloads/old-builds'] },
      trashPreview,
    );
    expect(trashSummary.length).toBeLessThanOrEqual(120);
    expect(trashSummary).toContain('Trash');
    expect(trashSummary).toContain('12 files');
    expect(trashSummary).toContain('2 dirs');
    expect(trashSummary).toContain('1 symlink');
    expect(trashSummary).toContain('2.5 MB');
    expect(trashSummary).toContain('old-builds');
    expect(trashSummary).not.toContain('secret-sample-file.env');

    const permanentTruncatedPreview: DestructiveActionPreview = {
      mode: 'permanent',
      targets: [{ path: `/Users/alice/${'very-long-folder-name-'.repeat(12)}`, kind: 'dir' }],
      fileCount: 5000,
      dirCount: 320,
      symlinkCount: 4,
      totalBytes: 104_857_600,
      samplePaths: ['/Users/alice/private-nested-secret.pem'],
      missingPaths: [],
      truncated: true,
    };
    const permSummary = summarizeApprovalToolCall(
      'delete_path',
      { paths: ['/Users/alice/huge'], permanent: true },
      permanentTruncatedPreview,
    );
    expect(permSummary.length).toBeLessThanOrEqual(120);
    expect(permSummary).toContain('PERMANENT DELETE');
    expect(permSummary).toContain('5000+ files');
    expect(permSummary).toContain('320+ dirs');
    expect(permSummary).toContain('4+ symlinks');
    expect(permSummary).toContain('100.0 MB+');
    expect(permSummary).toContain('truncated');
    expect(permSummary).not.toContain('private-nested-secret.pem');
  });

  it('rejects deletePath on Cloud Sandbox with VALIDATION_ERROR guiding model to shell', async () => {
    const driver = new InMemoryCloudSandboxDriver();
    const sandbox = await driver.createSandbox();
    const target = createBotExecutionTarget('bot-1', async (op) => ({
      result: await op(sandbox, { recreated: false }),
      recreated: false,
    }));

    await expect(target.deletePath({ paths: ['tmp/a.txt'] })).rejects.toMatchObject({
      name: 'ExecutionTargetError',
      code: 'VALIDATION_ERROR',
      message:
        'delete_path is only supported on Desktop Host; use shell to remove files in Cloud Sandbox.',
    });
  });

  it('fails fast with SANDBOX_UNAVAILABLE when Desktop Host lacks delete_path capability and fails closed with EXECUTION_ERROR when approvalGate is missing', async () => {
    const callSpy = vi.fn();
    const approvalGate = vi.fn(async () => undefined);
    const fakeCoordinator = { call: callSpy } as unknown as MachineCallCoordinator;

    // 1. Missing capabilities (legacy Desktop Host)
    const legacyTarget = createDesktopHostExecutionTarget({
      userId: 'u-1',
      machineId: 'm-legacy',
      coordinator: fakeCoordinator,
      approvalGate,
    });
    await expect(
      legacyTarget.deletePath({ paths: ['/tmp/old.txt'] }),
    ).rejects.toMatchObject({
      name: 'ExecutionTargetError',
      code: 'SANDBOX_UNAVAILABLE',
    });
    expect(callSpy).not.toHaveBeenCalled();
    expect(approvalGate).not.toHaveBeenCalled();

    // 2. Empty capability set
    const emptyCapsTarget = createDesktopHostExecutionTarget({
      userId: 'u-1',
      machineId: 'm-empty',
      capabilities: new Set<string>(),
      coordinator: fakeCoordinator,
      approvalGate,
    });
    await expect(
      emptyCapsTarget.deletePath({ paths: ['/tmp/old.txt'] }),
    ).rejects.toMatchObject({
      name: 'ExecutionTargetError',
      code: 'SANDBOX_UNAVAILABLE',
    });
    expect(callSpy).not.toHaveBeenCalled();

    // 3. Capability present, but approvalGate omitted -> fail closed with EXECUTION_ERROR
    const ungatedTarget = createDesktopHostExecutionTarget({
      userId: 'u-1',
      machineId: 'm-modern',
      capabilities: new Set(['delete_path']),
      coordinator: fakeCoordinator,
    });
    await expect(
      ungatedTarget.deletePath({ paths: ['/tmp/old.txt'] }),
    ).rejects.toMatchObject({
      name: 'ExecutionTargetError',
      code: 'EXECUTION_ERROR',
    });
    expect(callSpy).not.toHaveBeenCalled();
  });

  it('runs preview_delete before approval, fails fast on allMissing NOT_FOUND and truncated permanent delete, blocks dispatch on deny, and dispatches expectedTargets/expectedDigest on approve', async () => {
    const approvalCoordinator = new ApprovalCoordinator({ approvalTimeoutMs: 5_000 });
    const rpcCalls: Array<{ tool: string; args: Record<string, unknown> }> = [];
    const notices: ApprovalRequestedNotice[] = [];

    let previewMode:
      | 'all_missing'
      | 'empty_targets'
      | 'perm_truncated'
      | 'perm_missing_digest'
      | 'perm_blank_digest'
      | 'trash_ok'
      | 'perm_ok' = 'all_missing';

    const fakeCoordinator = {
      call: vi.fn(async (req: { tool: string; args: Record<string, unknown> }) => {
        rpcCalls.push({ tool: req.tool, args: req.args });
        if (req.tool === 'preview_delete') {
          if (previewMode === 'all_missing') {
            return {
              mode: 'trash',
              resolvedTargets: [],
              missingPaths: ['/tmp/missing.txt'],
              allMissing: true,
              destructivePreview: {
                mode: 'trash',
                targets: [],
                fileCount: 0,
                dirCount: 0,
                symlinkCount: 0,
                totalBytes: 0,
                samplePaths: [],
                missingPaths: ['/tmp/missing.txt'],
                truncated: false,
              },
            };
          }
          if (previewMode === 'empty_targets') {
            return {
              mode: 'trash',
              resolvedTargets: [],
              missingPaths: [],
              allMissing: false,
              destructivePreview: {
                mode: 'trash',
                targets: [],
                fileCount: 0,
                dirCount: 0,
                symlinkCount: 0,
                totalBytes: 0,
                samplePaths: [],
                missingPaths: [],
                truncated: false,
              },
            };
          }
          if (previewMode === 'perm_truncated') {
            return {
              mode: 'permanent',
              resolvedTargets: [{ path: '/tmp/huge', kind: 'dir' }],
              missingPaths: [],
              allMissing: false,
              destructivePreview: {
                mode: 'permanent',
                targets: [{ path: '/tmp/huge', kind: 'dir' }],
                fileCount: 5000,
                dirCount: 200,
                symlinkCount: 0,
                totalBytes: 50_000_000,
                samplePaths: ['/tmp/huge/a.bin'],
                missingPaths: [],
                truncated: true,
              },
            };
          }
          if (previewMode === 'perm_missing_digest' || previewMode === 'perm_blank_digest') {
            return {
              mode: 'permanent',
              resolvedTargets: [{ path: '/tmp/secret.key', kind: 'file' }],
              missingPaths: [],
              allMissing: false,
              ...(previewMode === 'perm_blank_digest' ? { expectedDigest: '   ' } : {}),
              destructivePreview: {
                mode: 'permanent',
                targets: [{ path: '/tmp/secret.key', kind: 'file' }],
                fileCount: 1,
                dirCount: 0,
                symlinkCount: 0,
                totalBytes: 2048,
                samplePaths: ['/tmp/secret.key'],
                missingPaths: [],
                truncated: false,
              },
            };
          }
          if (previewMode === 'perm_ok') {
            return {
              mode: 'permanent',
              resolvedTargets: [{ path: '/tmp/secret.key', kind: 'file' }],
              missingPaths: [],
              allMissing: false,
              expectedDigest: 'sha256:abcdef1234567890',
              destructivePreview: {
                mode: 'permanent',
                targets: [{ path: '/tmp/secret.key', kind: 'file' }],
                fileCount: 1,
                dirCount: 0,
                symlinkCount: 0,
                totalBytes: 2048,
                samplePaths: ['/tmp/secret.key'],
                missingPaths: [],
                truncated: false,
              },
            };
          }
          return {
            mode: 'trash',
            resolvedTargets: [{ path: '/tmp/report.pdf', kind: 'file' }],
            missingPaths: [],
            allMissing: false,
            destructivePreview: {
              mode: 'trash',
              targets: [{ path: '/tmp/report.pdf', kind: 'file' }],
              fileCount: 1,
              dirCount: 0,
              symlinkCount: 0,
              totalBytes: 1536,
              samplePaths: ['/tmp/report.pdf'],
              missingPaths: [],
              truncated: false,
            },
          };
        }
        if (req.tool === 'delete_path') {
          return {
            mode: req.args.permanent === true ? 'permanent' : 'trash',
            deleted: req.args.expectedTargets,
            missing: [],
            failed: [],
          };
        }
        throw new Error(`Unexpected tool ${req.tool}`);
      }),
    } as unknown as MachineCallCoordinator;

    let nextDecision: 'deny' | 'allow_once' = 'deny';
    const target = createDesktopHostExecutionTarget({
      userId: 'u-1',
      machineId: 'm-1',
      capabilities: new Set(['delete_path']),
      coordinator: fakeCoordinator,
      approvalGate: async ({ tool, args, signal, destructivePreview }) => {
        await approvalCoordinator.requestApproval({
          userId: 'u-1',
          sessionId: 's-1',
          runId: 'r-1',
          machineId: 'm-1',
          machineLabel: 'Work Mac',
          tool,
          args,
          signal,
          ...(destructivePreview ? { destructivePreview } : {}),
          onRequested: (notice) => {
            notices.push(notice);
            approvalCoordinator.resolveApproval({
              userId: 'u-1',
              sessionId: 's-1',
              runId: 'r-1',
              approvalId: notice.approvalId,
              decision: nextDecision,
            });
          },
        });
      },
    });

    // 1. allMissing -> NOT_FOUND without prompting approval or calling delete_path
    previewMode = 'all_missing';
    await expect(
      target.deletePath({ paths: ['/tmp/missing.txt'] }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(rpcCalls.map((c) => c.tool)).toEqual(['preview_delete']);
    expect(notices).toHaveLength(0);

    // 2. resolvedTargets empty -> NOT_FOUND without prompting approval
    rpcCalls.length = 0;
    previewMode = 'empty_targets';
    await expect(
      target.deletePath({ paths: ['/tmp/missing.txt'] }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(rpcCalls.map((c) => c.tool)).toEqual(['preview_delete']);
    expect(notices).toHaveLength(0);

    // 3. permanent + truncated -> VALIDATION_ERROR without prompting approval
    rpcCalls.length = 0;
    previewMode = 'perm_truncated';
    await expect(
      target.deletePath({ paths: ['/tmp/huge'], permanent: true }),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    expect(rpcCalls.map((c) => c.tool)).toEqual(['preview_delete']);
    expect(notices).toHaveLength(0);

    // 3b. permanent + missing/blank expectedDigest -> fail closed with EXECUTION_ERROR before approval
    for (const mode of ['perm_missing_digest', 'perm_blank_digest'] as const) {
      rpcCalls.length = 0;
      previewMode = mode;
      await expect(
        target.deletePath({ paths: ['/tmp/secret.key'], permanent: true }),
      ).rejects.toMatchObject({ code: 'EXECUTION_ERROR' });
      expect(rpcCalls.map((c) => c.tool)).toEqual(['preview_delete']);
      expect(notices).toHaveLength(0);
    }

    // 4. Deny blocks delete_path dispatch after preview_delete
    rpcCalls.length = 0;
    previewMode = 'trash_ok';
    nextDecision = 'deny';
    await expect(
      target.deletePath({ paths: ['/tmp/report.pdf'] }),
    ).rejects.toMatchObject({ code: 'APPROVAL_DENIED' });
    expect(rpcCalls.map((c) => c.tool)).toEqual(['preview_delete']);
    expect(notices).toHaveLength(1);
    expect(notices[0]!.category).toBe('file_delete');
    expect(notices[0]!.destructivePreview?.mode).toBe('trash');
    expect(notices[0]!.summary).toContain('Trash 1 file (1.5 KB): report.pdf');

    // 5. Approve permanent delete dispatches expectedTargets and expectedDigest
    rpcCalls.length = 0;
    notices.length = 0;
    previewMode = 'perm_ok';
    nextDecision = 'allow_once';
    const result = await target.deletePath({
      paths: ['/tmp/secret.key'],
      permanent: true,
    });
    expect(rpcCalls.map((c) => c.tool)).toEqual(['preview_delete', 'delete_path']);
    expect(rpcCalls[1]!.args).toEqual({
      paths: ['/tmp/secret.key'],
      permanent: true,
      expectedTargets: [{ path: '/tmp/secret.key', kind: 'file' }],
      expectedDigest: 'sha256:abcdef1234567890',
    });
    expect(notices).toHaveLength(1);
    expect(notices[0]!.destructivePreview?.mode).toBe('permanent');
    expect(notices[0]!.summary).toContain('PERMANENT DELETE 1 file (2.0 KB): secret.key');
    expect(result).toEqual({
      mode: 'permanent',
      deleted: [{ path: '/tmp/secret.key', kind: 'file' }],
      missing: [],
      failed: [],
    });

    approvalCoordinator.dispose();
  });

  it('propagates RegisteredMachineConnection.capabilities from ExecutionTargetRouter into DesktopHostExecutionTarget', async () => {
    const repository = new InMemoryBotsRepository();
    const { user, defaultBot: bot } = await repository.createUserWithDefaultBot({
      email: 'router-caps@bots.local',
      passwordHash: 'hash',
      displayName: 'Router Caps',
    });
    const registry = new WsConnectionRegistry();
    const driver = new InMemoryCloudSandboxDriver();
    const cloudSandboxManager = new CloudSandboxManager({
      repository,
      driver,
      registry,
    });
    const machineRegistry = new MachineRegistry();
    const callSpy = vi.fn(async () => ({
      mode: 'trash',
      resolvedTargets: [],
      missingPaths: ['/tmp/none.txt'],
      allMissing: true,
      destructivePreview: {
        mode: 'trash',
        targets: [],
        fileCount: 0,
        dirCount: 0,
        symlinkCount: 0,
        totalBytes: 0,
        samplePaths: [],
        missingPaths: ['/tmp/none.txt'],
        truncated: false,
      },
    }));
    const machineCallCoordinator = {
      call: callSpy,
    } as unknown as MachineCallCoordinator;
    const router = new ExecutionTargetRouter({
      repository,
      cloudSandboxManager,
      machineRegistry,
      machineCallCoordinator,
      registry,
    });

    await repository.upsertDesktopHost({
      userId: user.id,
      machineId: 'm-caps',
      label: 'Caps Mac',
      platform: 'darwin',
      arch: 'arm64',
      appVersion: '0.2.0',
    });
    await repository.updateDesktopHostRemoteUse(user.id, 'm-caps', true);

    const openSocket = new FakeMachineSocket() as unknown as WebSocket;

    // Without capabilities -> SANDBOX_UNAVAILABLE without RPC
    machineRegistry.register({
      userId: user.id,
      machineId: 'm-caps',
      sessionId: 's-1',
      connectionId: 'c-1',
      socket: openSocket,
    });
    const resolvedLegacy = await router.resolveForTurn({
      userId: user.id,
      bot: { ...bot, executionEnabled: true, targetPreference: 'prefer_desktop' },
      approvalGate: async () => undefined,
    });
    await expect(
      resolvedLegacy!.target.deletePath({ paths: ['/tmp/none.txt'] }),
    ).rejects.toMatchObject({ code: 'SANDBOX_UNAVAILABLE' });
    expect(callSpy).not.toHaveBeenCalled();

    // With delete_path capability -> proceeds to preview_delete (returns NOT_FOUND on allMissing)
    machineRegistry.register({
      userId: user.id,
      machineId: 'm-caps',
      sessionId: 's-2',
      connectionId: 'c-2',
      socket: openSocket,
      capabilities: ['delete_path'],
    });
    const resolvedModern = await router.resolveForTurn({
      userId: user.id,
      bot: { ...bot, executionEnabled: true, targetPreference: 'prefer_desktop' },
      approvalGate: async () => undefined,
    });
    await expect(
      resolvedModern!.target.deletePath({ paths: ['/tmp/none.txt'] }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(callSpy).toHaveBeenCalledTimes(1);
  });
});
