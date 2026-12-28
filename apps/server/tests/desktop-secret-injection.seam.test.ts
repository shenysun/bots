import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import {
  MachineBridgeClient,
  createBotsClient,
  type BotsClient,
  type MachineToolCallHandler,
} from '@bots/client-core';
import {
  MACHINE_CALL_ARGS_MAX_BYTES,
  type ServerToMachineFrame,
} from '@bots/protocol';
import { buildServer, type BotsServerContext } from '../src/app.js';
import { parseServerEnv } from '../src/config/env.js';
import { createDesktopHostExecutionTarget } from '../src/execution/desktop-target-adapter.js';
import { createSecretExecutionBoundary } from '../src/execution/secret-execution-boundary.js';
import { TurnTaintTracker } from '../src/execution/turn-taint.js';
import { ExecutionTargetError } from '../src/execution/types.js';
import type { ActiveRun } from '../src/orchestrator/run-state.js';
import type { RunTurnDeps } from '../src/orchestrator/run-turn.js';
import {
  buildApprovalGate,
  type LiveApprovalSink,
} from '../src/orchestrator/run-turn-approvals.js';
import { InMemoryBotsRepository } from '../src/repositories/memory-repository.js';
import { encryptSecretValue } from '../src/secrets/crypto.js';
import {
  createBearerBridge,
  createMemoryMachineCredentials,
  createNodeMachineWsAdapter,
  waitForMachineFrame,
  waitUntil,
} from './support/machine-bridge-helpers.js';

async function loadDesktopToolCallHandler(
  defaultCwd: string,
): Promise<MachineToolCallHandler> {
  const executorPath = path.resolve(
    import.meta.dirname,
    '../../desktop/src/main/executor/index.ts',
  );
  const mod = (await import(executorPath)) as {
    createDesktopToolCallHandler: (options?: {
      defaultCwd?: string;
    }) => MachineToolCallHandler;
  };
  return mod.createDesktopToolCallHandler({ defaultCwd });
}

describe('Desktop Host Machine Bridge Secret Injection Seam', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop();
      await fn?.();
    }
  });

  async function setupServerAndUser() {
    const env = parseServerEnv({
      NODE_ENV: 'test',
      HOST: '127.0.0.1',
      PORT: '0',
      SESSION_SECRET: 'test-session-secret-must-be-long-enough',
      ENABLE_DEV_LOGIN: 'true',
    });
    const repository = new InMemoryBotsRepository();
    const ctx: BotsServerContext = await buildServer({ env, repository });
    await ctx.app.listen({ port: 0, host: '127.0.0.1' });
    const { port } = ctx.app.server.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${port}`;
    const wsUrl = `ws://127.0.0.1:${port}/ws`;
    const machineWsUrl = `ws://127.0.0.1:${port}/ws/machine`;
    cleanups.push(async () => {
      await ctx.app.close();
    });

    const { bridge, getStoredToken } = createBearerBridge();
    const client: BotsClient = createBotsClient({ baseUrl, wsUrl, bridge });
    cleanups.push(async () => {
      client.dispose();
    });

    await client.devQuickLogin();
    await waitUntil(() => client.getState().wsStatus === 'connected');
    const user = client.getState().user;
    if (!user) throw new Error('Expected authenticated user');
    const token = getStoredToken();
    if (!token) throw new Error('Expected session token');
    const bots = await repository.listBotsByUserId(user.id);
    const bot = bots[0];
    if (!bot) throw new Error('Expected default bot');

    return { ctx, repository, client, user, bot, token, baseUrl, machineWsUrl };
  }

  async function connectRawMachine(options: {
    baseUrl: string;
    machineWsUrl: string;
    token: string;
    machineId: string;
    supportsSecretInjection?: boolean;
  }) {
    const ticketRes = await fetch(`${options.baseUrl}/api/auth/ws-ticket`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${options.token}`,
      },
      body: JSON.stringify({ purpose: 'machine' }),
    });
    expect(ticketRes.status).toBe(200);
    const { ticket } = (await ticketRes.json()) as { ticket: string };
    const ws = new WebSocket(
      `${options.machineWsUrl}?ticket=${encodeURIComponent(ticket)}`,
    );
    cleanups.push(async () => {
      if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
        ws.close();
      }
    });

    const ackPromise = waitForMachineFrame(
      ws,
      (f) => f.type === 'machine.hello.ack',
    );
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', reject);
    });
    ws.send(
      JSON.stringify({
        type: 'machine.hello',
        machineId: options.machineId,
        label: 'Raw Desktop',
        platform: 'darwin',
        arch: 'arm64',
        appVersion: '0.1.0',
        ...(options.supportsSecretInjection !== undefined
          ? { supportsSecretInjection: options.supportsSecretInjection }
          : {}),
      }),
    );
    const ack = await ackPromise;
    if (ack.type !== 'machine.hello.ack') {
      throw new Error('Expected machine.hello.ack');
    }
    return { ws, generation: ack.generation };
  }

  it('fails closed on legacy Desktop Host (supportsSecretInjection omitted or false) before resolving or sending secrets', async () => {
    const { ctx, client, user, token, baseUrl, machineWsUrl } =
      await setupServerAndUser();

    for (const supportsSecretInjection of [undefined, false] as const) {
      const machineId = `legacy-${randomUUID().slice(0, 8)}`;
      const { ws } = await connectRawMachine({
        baseUrl,
        machineWsUrl,
        token,
        machineId,
        supportsSecretInjection,
      });
      await client.toggleMachineRemoteUse(machineId, true);

      const conn = ctx.machineRegistry.getConnection(user.id, machineId);
      expect(conn?.supportsSecretInjection).toBe(false);

      const receivedCalls: ServerToMachineFrame[] = [];
      ws.on('message', (raw) => {
        const frame = JSON.parse(raw.toString()) as ServerToMachineFrame;
        if (frame.type === 'machine.call') {
          receivedCalls.push(frame);
        }
      });

      const resolveSecretEnv = vi.fn(async () => ({
        API_TOKEN: 'sec_test_must_not_be_resolved_998877',
      }));

      let caught: unknown;
      try {
        await ctx.machineCallCoordinator.call({
          userId: user.id,
          machineId,
          tool: 'shell',
          args: { command: 'echo $API_TOKEN', secrets: ['API_TOKEN'] },
          resolveSecretEnv,
        });
      } catch (err) {
        caught = err;
      }

      expect(caught).toBeInstanceOf(ExecutionTargetError);
      expect((caught as ExecutionTargetError).code).toBe('EXECUTION_ERROR');
      expect((caught as ExecutionTargetError).message.toLowerCase()).toContain(
        'update',
      );
      expect(resolveSecretEnv).not.toHaveBeenCalled();
      await new Promise((r) => setTimeout(r, 30));
      expect(receivedCalls).toHaveLength(0);
    }
  });

  it('sends top-level secretEnv on capable Desktop Host and enforces combined args + secretEnv byte budget without leaking values', async () => {
    const { ctx, client, user, token, baseUrl, machineWsUrl } =
      await setupServerAndUser();

    const machineId = `capable-${randomUUID().slice(0, 8)}`;
    const { ws, generation } = await connectRawMachine({
      baseUrl,
      machineWsUrl,
      token,
      machineId,
      supportsSecretInjection: true,
    });
    await client.toggleMachineRemoteUse(machineId, true);

    const conn = ctx.machineRegistry.getConnection(user.id, machineId);
    if (!conn) throw new Error('Expected active machine connection');
    expect(conn.supportsSecretInjection).toBe(true);

    const receivedCalls: Array<Extract<ServerToMachineFrame, { type: 'machine.call' }>> = [];
    ws.on('message', (raw) => {
      const frame = JSON.parse(raw.toString()) as ServerToMachineFrame;
      if (frame.type === 'machine.call') {
        receivedCalls.push(frame);
        ws.send(
          JSON.stringify({
            type: 'machine.call.result',
            callId: frame.callId,
            generation,
            ok: true,
            result: {
              exitCode: 0,
              stdout: 'ok\n',
              stderr: '',
              stdoutTruncated: false,
              stderrTruncated: false,
              cwd: '/tmp',
            },
          }),
        );
      }
    });

    const secretVal = 'sec_test_top_level_frame_112233';
    await ctx.machineCallCoordinator.call({
      userId: user.id,
      machineId,
      tool: 'shell',
      args: { command: 'echo $API_TOKEN', secrets: ['API_TOKEN'] },
      resolveSecretEnv: async () => ({ API_TOKEN: secretVal }),
    });

    expect(receivedCalls).toHaveLength(1);
    expect(receivedCalls[0]?.secretEnv).toEqual({ API_TOKEN: secretVal });
    expect(receivedCalls[0]?.args).not.toHaveProperty('secretEnv');
    expect(JSON.stringify(receivedCalls[0]?.args)).not.toContain(secretVal);

    // Combined args + secretEnv exceeding MACHINE_CALL_ARGS_MAX_BYTES must fail closed without leaking values
    const padding = 'a'.repeat(MACHINE_CALL_ARGS_MAX_BYTES - 500);
    const oversizedSecret = `sec_test_budget_${'z'.repeat(1000)}`;
    let budgetErr: unknown;
    try {
      await ctx.machineCallCoordinator.call({
        userId: user.id,
        machineId,
        tool: 'shell',
        args: { command: padding, secrets: ['BIG_KEY'] },
        resolveSecretEnv: async () => ({ BIG_KEY: oversizedSecret }),
      });
    } catch (err) {
      budgetErr = err;
    }

    expect(budgetErr).toBeInstanceOf(ExecutionTargetError);
    expect((budgetErr as ExecutionTargetError).code).toBe('PAYLOAD_TOO_LARGE');
    expect((budgetErr as ExecutionTargetError).message).not.toContain(
      oversizedSecret,
    );
    expect(receivedCalls).toHaveLength(1);

    // If remoteUseEnabled is disabled while resolveSecretEnv is awaiting, fail closed without sending secretEnv
    let releaseResolver!: () => void;
    let markEntered!: () => void;
    const entered = new Promise<void>((r) => {
      markEntered = r;
    });
    const pendingDisabled = ctx.machineCallCoordinator.call({
      userId: user.id,
      machineId,
      tool: 'shell',
      args: { command: 'echo $API_TOKEN', secrets: ['API_TOKEN'] },
      resolveSecretEnv: async () => {
        markEntered();
        await new Promise<void>((r) => {
          releaseResolver = r;
        });
        return { API_TOKEN: secretVal };
      },
    });
    await entered;
    await client.toggleMachineRemoteUse(machineId, false);
    releaseResolver();
    await expect(pendingDisabled).rejects.toMatchObject({
      name: 'ExecutionTargetError',
      code: 'SANDBOX_UNAVAILABLE',
    });
    expect(receivedCalls).toHaveLength(1);
  });

  it('enforces single-use allow_once approval with secretNames, lazy resolution, real shell injection, and scrubbed output + Tombstone on updated Desktop Host', async () => {
    const { ctx, repository, client, user, bot, token, baseUrl, machineWsUrl } =
      await setupServerAndUser();
    const tempDir = await mkdtemp(path.join(tmpdir(), 'bots-secret-desktop-'));
    cleanups.push(async () => {
      await rm(tempDir, { recursive: true, force: true });
    });

    const rawSecret = 'sec_test_desktop_e2e_445566';
    const created = await repository.createSecret({
      userId: user.id,
      name: 'DEPLOY_TOKEN',
      description: 'Deploy credential',
      encryptedValue: encryptSecretValue(rawSecret, ctx.secretEncryptionKey),
      targetScope: 'desktop_host',
    });
    await repository.setBotSecrets(bot.id, user.id, [created.id]);

    const machineId = `updated-${randomUUID().slice(0, 8)}`;
    const creds = createMemoryMachineCredentials(machineId, token);
    let desktopExecutions = 0;
    const baseHandler = await loadDesktopToolCallHandler(tempDir);
    const wrappedHandler: MachineToolCallHandler = async (tool, args, callCtx) => {
      desktopExecutions += 1;
      return baseHandler(tool, args, callCtx);
    };

    const bridgeClient = new MachineBridgeClient({
      serverBaseUrl: baseUrl,
      serverMachineWsUrl: machineWsUrl,
      credentialStore: creds.store,
      appVersion: '0.2.0',
      label: 'Updated Mac',
      platform: 'darwin',
      arch: 'arm64',
      createWebSocket: createNodeMachineWsAdapter,
      toolHandler: wrappedHandler,
    });
    cleanups.push(async () => {
      bridgeClient.dispose();
    });
    bridgeClient.start();
    await waitUntil(() => bridgeClient.getSnapshot().status === 'connected');
    await client.toggleMachineRemoteUse(machineId, true);
    await waitUntil(() => bridgeClient.getSnapshot().remoteUseEnabled);

    const conn = ctx.machineRegistry.getConnection(user.id, machineId);
    if (!conn) throw new Error('Expected active machine connection');
    expect(conn.supportsSecretInjection).toBe(true);

    // Seed an existing allow_for_session exemption for shell; secret-bearing call must bypass it!
    const sessionId = `sess-${randomUUID().slice(0, 8)}`;
    const runId = `run-${randomUUID().slice(0, 8)}`;
    await ctx.approvalCoordinator.requestApproval({
      userId: user.id,
      sessionId,
      runId,
      machineId,
      machineLabel: 'Updated Mac',
      tool: 'shell',
      args: { command: 'echo warmup' },
      onRequested: (notice) => {
        ctx.approvalCoordinator.resolveApproval({
          userId: user.id,
          sessionId,
          runId,
          approvalId: notice.approvalId,
          decision: 'allow_for_session',
        });
      },
    });
    expect(
      ctx.approvalCoordinator.hasSessionExemption(user.id, sessionId, machineId, 'shell'),
    ).toBe(true);

    const emittedEvents: Array<{ type: string; secretNames?: readonly string[]; input?: unknown }> = [];
    const sink: LiveApprovalSink = {
      getToolCalls: () => [],
      emit: (event) => {
        if (event.type === 'tool_approval_requested') {
          emittedEvents.push({
            type: event.type,
            secretNames: event.secretNames,
            input: event.input,
          });
        }
      },
    };
    const fakeRun = {
      userId: user.id,
      sessionId,
      runId,
      bot,
      taintTracker: new TurnTaintTracker(),
      controller: new AbortController(),
    } as unknown as ActiveRun;
    const deps = {
      approvalCoordinator: ctx.approvalCoordinator,
      registry: ctx.registry,
      machineRegistry: ctx.machineRegistry,
    } as unknown as RunTurnDeps;

    const capturedGateArgs: Array<Record<string, unknown>> = [];
    const baseApprovalGate = buildApprovalGate(fakeRun, deps, sink, () => ({
      machineId,
      machineLabel: 'Updated Mac',
    }));
    const desktopTarget = createDesktopHostExecutionTarget({
      userId: user.id,
      machineId,
      expectedGeneration: conn.generation,
      coordinator: ctx.machineCallCoordinator,
      approvalGate: async (gateInput) => {
        capturedGateArgs.push({ ...gateInput.args });
        await baseApprovalGate?.(gateInput);
      },
    });
    const boundary = createSecretExecutionBoundary({
      target: desktopTarget,
      targetKind: 'desktop_host',
      userId: user.id,
      botId: bot.id,
      repository,
      secretEncryptionKey: ctx.secretEncryptionKey,
      getTaintSource: () => undefined,
    });

    // Capture the outbound machine.call frame on the server socket so we can replay it for Tombstone verification
    const outboundCalls: Array<Extract<ServerToMachineFrame, { type: 'machine.call' }>> = [];
    const originalSend = conn.socket.send.bind(conn.socket);
    conn.socket.send = ((data: unknown, ...rest: unknown[]) => {
      if (typeof data === 'string') {
        const parsed = JSON.parse(data) as ServerToMachineFrame;
        if (parsed.type === 'machine.call') {
          outboundCalls.push(parsed);
        }
      }
      return (originalSend as (...a: unknown[]) => unknown)(data, ...rest);
    }) as typeof conn.socket.send;

    const listSecretsSpy = vi.spyOn(repository, 'listSecretRecordsByIds');

    const shellPromise = boundary.shell({
      command: 'printf "val=%s" "$DEPLOY_TOKEN" && printf "err=%s" "$DEPLOY_TOKEN" >&2',
      secrets: ['DEPLOY_TOKEN'],
    });

    await waitUntil(() => ctx.approvalCoordinator.listPendingByUser(user.id).length === 1);
    const pending = ctx.approvalCoordinator.listPendingByUser(user.id)[0]!;

    // Must not have resolved secrets or dispatched command before approval!
    expect(listSecretsSpy).not.toHaveBeenCalled();
    expect(desktopExecutions).toBe(0);
    expect(pending.secretNames).toEqual(['DEPLOY_TOKEN']);
    expect(emittedEvents[0]?.secretNames).toEqual(['DEPLOY_TOKEN']);
    expect(capturedGateArgs[0]).not.toHaveProperty('secretEnv');
    expect(JSON.stringify(capturedGateArgs[0])).not.toContain(rawSecret);
    expect(JSON.stringify(emittedEvents[0]?.input)).not.toContain(rawSecret);

    // allow_for_session must be rejected
    const rejectSession = ctx.approvalCoordinator.resolveApproval({
      userId: user.id,
      sessionId,
      runId,
      approvalId: pending.approvalId,
      decision: 'allow_for_session',
    });
    expect(rejectSession.resolved).toBe(false);
    expect(desktopExecutions).toBe(0);

    // allow_once unblocks execution
    const allowOnce = ctx.approvalCoordinator.resolveApproval({
      userId: user.id,
      sessionId,
      runId,
      approvalId: pending.approvalId,
      decision: 'allow_once',
    });
    expect(allowOnce.resolved).toBe(true);

    const result = await shellPromise;
    expect(desktopExecutions).toBe(1);
    expect(listSecretsSpy).toHaveBeenCalled();
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe('val=[REDACTED:DEPLOY_TOKEN]');
    expect(result.stderr).toBe('err=[REDACTED:DEPLOY_TOKEN]');
    expect(result.stdout).not.toContain(rawSecret);
    expect(result.stderr).not.toContain(rawSecret);
    expect(outboundCalls).toHaveLength(1);
    expect(outboundCalls[0]?.secretEnv).toEqual({ DEPLOY_TOKEN: rawSecret });

    // Replay identical callId on desktop socket: Tombstone must replay scrubbed output without re-executing
    const replayedResults: Array<{ callId: string; ok: boolean; result?: unknown }> = [];
    conn.socket.on('message', (raw) => {
      const frame = JSON.parse(raw.toString()) as {
        type?: string;
        callId?: string;
        ok?: boolean;
        result?: unknown;
      };
      if (
        frame.type === 'machine.call.result' &&
        frame.callId === outboundCalls[0]!.callId
      ) {
        replayedResults.push({
          callId: frame.callId,
          ok: Boolean(frame.ok),
          result: frame.result,
        });
      }
    });
    originalSend(JSON.stringify(outboundCalls[0]));
    await waitUntil(() => replayedResults.length === 1);
    expect(desktopExecutions).toBe(1);
    expect(replayedResults[0]?.ok).toBe(true);
    expect(JSON.stringify(replayedResults[0]?.result)).toContain(
      '[REDACTED:DEPLOY_TOKEN]',
    );
    expect(JSON.stringify(replayedResults[0]?.result)).not.toContain(rawSecret);
  });

  it('fails closed if deleted, unmounted, or scope-restricted while approval is pending, and injects rotated values on Desktop Host', async () => {
    const { ctx, repository, client, user, bot, token, baseUrl, machineWsUrl } =
      await setupServerAndUser();
    const tempDir = await mkdtemp(path.join(tmpdir(), 'bots-secret-recheck-'));
    cleanups.push(async () => {
      await rm(tempDir, { recursive: true, force: true });
    });

    const machineId = `recheck-${randomUUID().slice(0, 8)}`;
    const creds = createMemoryMachineCredentials(machineId, token);
    let desktopExecutions = 0;
    const baseHandler = await loadDesktopToolCallHandler(tempDir);
    const bridgeClient = new MachineBridgeClient({
      serverBaseUrl: baseUrl,
      serverMachineWsUrl: machineWsUrl,
      credentialStore: creds.store,
      appVersion: '0.2.0',
      label: 'Recheck Mac',
      platform: 'darwin',
      arch: 'arm64',
      createWebSocket: createNodeMachineWsAdapter,
      toolHandler: async (tool, args, callCtx) => {
        desktopExecutions += 1;
        return baseHandler(tool, args, callCtx);
      },
    });
    cleanups.push(async () => {
      bridgeClient.dispose();
    });
    bridgeClient.start();
    await waitUntil(() => bridgeClient.getSnapshot().status === 'connected');
    await client.toggleMachineRemoteUse(machineId, true);
    await waitUntil(() => bridgeClient.getSnapshot().remoteUseEnabled);

    const conn = ctx.machineRegistry.getConnection(user.id, machineId)!;
    const createBoundary = (tag: string) => {
      const sessionId = `sess-${tag}`;
      const runId = `run-${tag}`;
      const fakeRun = {
        userId: user.id,
        sessionId,
        runId,
        bot,
        taintTracker: new TurnTaintTracker(),
        controller: new AbortController(),
      } as unknown as ActiveRun;
      const deps = {
        approvalCoordinator: ctx.approvalCoordinator,
        registry: ctx.registry,
        machineRegistry: ctx.machineRegistry,
      } as unknown as RunTurnDeps;
      const sink: LiveApprovalSink = { getToolCalls: () => [], emit: vi.fn() };
      const target = createDesktopHostExecutionTarget({
        userId: user.id,
        machineId,
        expectedGeneration: conn.generation,
        coordinator: ctx.machineCallCoordinator,
        approvalGate: buildApprovalGate(fakeRun, deps, sink, () => ({
          machineId,
          machineLabel: 'Recheck Mac',
        })),
      });
      return createSecretExecutionBoundary({
        target,
        targetKind: 'desktop_host',
        userId: user.id,
        botId: bot.id,
        repository,
        secretEncryptionKey: ctx.secretEncryptionKey,
        getTaintSource: () => undefined,
      });
    };

    const initialValue = 'sec_test_desktop_v1_111222';
    const rotatedValue = 'sec_test_desktop_v2_333444';

    // 1. Deleted while approval pending -> fail closed
    {
      const secret = await repository.createSecret({
        userId: user.id,
        name: 'DEL_DESKTOP_KEY',
        encryptedValue: encryptSecretValue(initialValue, ctx.secretEncryptionKey),
        targetScope: 'both',
      });
      await repository.setBotSecrets(bot.id, user.id, [secret.id]);
      const boundary = createBoundary('del');
      const pendingCall = boundary.shell({
        command: 'echo "$DEL_DESKTOP_KEY"',
        secrets: ['DEL_DESKTOP_KEY'],
      });
      await waitUntil(() => ctx.approvalCoordinator.listPendingByUser(user.id).length === 1);
      const approval = ctx.approvalCoordinator.listPendingByUser(user.id)[0]!;
      await repository.deleteSecret(secret.id, user.id);
      ctx.approvalCoordinator.resolveApproval({
        userId: user.id,
        sessionId: approval.sessionId,
        runId: approval.runId,
        approvalId: approval.approvalId,
        decision: 'allow_once',
      });
      await expect(pendingCall).rejects.toMatchObject({
        name: 'ExecutionTargetError',
        code: 'VALIDATION_ERROR',
      });
      expect(desktopExecutions).toBe(0);
    }

    // 2. Unmounted while approval pending -> fail closed
    {
      const secret = await repository.createSecret({
        userId: user.id,
        name: 'UNMOUNT_DESKTOP_KEY',
        encryptedValue: encryptSecretValue(initialValue, ctx.secretEncryptionKey),
        targetScope: 'both',
      });
      await repository.setBotSecrets(bot.id, user.id, [secret.id]);
      const boundary = createBoundary('unmount');
      const pendingCall = boundary.shell({
        command: 'echo "$UNMOUNT_DESKTOP_KEY"',
        secrets: ['UNMOUNT_DESKTOP_KEY'],
      });
      await waitUntil(() => ctx.approvalCoordinator.listPendingByUser(user.id).length === 1);
      const approval = ctx.approvalCoordinator.listPendingByUser(user.id)[0]!;
      await repository.setBotSecrets(bot.id, user.id, []);
      ctx.approvalCoordinator.resolveApproval({
        userId: user.id,
        sessionId: approval.sessionId,
        runId: approval.runId,
        approvalId: approval.approvalId,
        decision: 'allow_once',
      });
      await expect(pendingCall).rejects.toMatchObject({
        name: 'ExecutionTargetError',
        code: 'VALIDATION_ERROR',
      });
      expect(desktopExecutions).toBe(0);
    }

    // 3. targetScope restricted to cloud_sandbox while approval pending -> fail closed
    {
      const secret = await repository.createSecret({
        userId: user.id,
        name: 'SCOPE_DESKTOP_KEY',
        encryptedValue: encryptSecretValue(initialValue, ctx.secretEncryptionKey),
        targetScope: 'both',
      });
      await repository.setBotSecrets(bot.id, user.id, [secret.id]);
      const boundary = createBoundary('scope');
      const pendingCall = boundary.shell({
        command: 'echo "$SCOPE_DESKTOP_KEY"',
        secrets: ['SCOPE_DESKTOP_KEY'],
      });
      await waitUntil(() => ctx.approvalCoordinator.listPendingByUser(user.id).length === 1);
      const approval = ctx.approvalCoordinator.listPendingByUser(user.id)[0]!;
      await repository.updateSecret(secret.id, user.id, {
        targetScope: 'cloud_sandbox',
      });
      ctx.approvalCoordinator.resolveApproval({
        userId: user.id,
        sessionId: approval.sessionId,
        runId: approval.runId,
        approvalId: approval.approvalId,
        decision: 'allow_once',
      });
      await expect(pendingCall).rejects.toMatchObject({
        name: 'ExecutionTargetError',
        code: 'VALIDATION_ERROR',
      });
      expect(desktopExecutions).toBe(0);
    }

    // 4. Rotated while approval pending -> injects NEW rotated value and scrubs output
    {
      const secret = await repository.createSecret({
        userId: user.id,
        name: 'ROTATE_DESKTOP_KEY',
        encryptedValue: encryptSecretValue(initialValue, ctx.secretEncryptionKey),
        targetScope: 'desktop_host',
      });
      await repository.setBotSecrets(bot.id, user.id, [secret.id]);
      const boundary = createBoundary('rotate');
      const pendingCall = boundary.shell({
        command:
          'if [ "$ROTATE_DESKTOP_KEY" = "sec_test_desktop_v2_333444" ]; then echo "matched:$ROTATE_DESKTOP_KEY"; else echo "stale:$ROTATE_DESKTOP_KEY"; fi',
        secrets: ['ROTATE_DESKTOP_KEY'],
      });
      await waitUntil(() => ctx.approvalCoordinator.listPendingByUser(user.id).length === 1);
      const approval = ctx.approvalCoordinator.listPendingByUser(user.id)[0]!;
      await repository.updateSecret(secret.id, user.id, {
        encryptedValue: encryptSecretValue(rotatedValue, ctx.secretEncryptionKey),
      });
      ctx.approvalCoordinator.resolveApproval({
        userId: user.id,
        sessionId: approval.sessionId,
        runId: approval.runId,
        approvalId: approval.approvalId,
        decision: 'allow_once',
      });
      const res = await pendingCall;
      expect(desktopExecutions).toBe(1);
      expect(res.exitCode).toBe(0);
      expect(res.stdout).toBe('matched:[REDACTED:ROTATE_DESKTOP_KEY]\n');
      expect(res.stdout).not.toContain(rotatedValue);
      expect(res.stdout).not.toContain(initialValue);
    }
  });
});
