import { randomUUID } from 'node:crypto';
import type { SessionStoreEntry } from '@anthropic-ai/claude-agent-sdk';
import type {
  ChatMessageDto,
  ExecutionTargetRef,
  ToolCallProjection,
  WsEventMap,
} from '@bots/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import type { WebSocket } from 'ws';
import { TURN_TRACES_SUBPATH } from '../src/transcript/turn-traces.js';
import { waitFor } from './support/async.js';
import {
  settledAs,
  startChatRig,
  type ChatRig,
  type ChatRigOptions,
} from './support/chat-rig.js';
import {
  startedTurn,
  type ControlledTurn,
} from './support/controlled-inference-runner.js';

interface RecordedToolBlock {
  readonly id: string;
  readonly name: string;
  readonly summary: string;
  readonly input: Record<string, unknown>;
  readonly output: string;
  readonly isError: boolean;
  readonly startedAt?: string;
  readonly completedAt?: string;
}

const CLOUD_TARGET: ExecutionTargetRef = {
  kind: 'cloud_sandbox',
  label: 'Cloud Sandbox',
};

function createFakeOpenSocket(): WebSocket {
  return {
    readyState: 1,
    OPEN: 1,
    CLOSED: 3,
    send: () => {},
    close: () => {},
    terminate: () => {},
    once: () => {},
    off: () => {},
  } as unknown as WebSocket;
}

async function registerOnlineDesktopHost(
  rig: ChatRig,
  input: { readonly machineId: string; readonly label: string },
): Promise<() => void> {
  await rig.repository.upsertDesktopHost({
    userId: rig.userId,
    machineId: input.machineId,
    label: input.label,
    platform: 'darwin',
    arch: 'arm64',
    appVersion: '0.2.0',
  });
  await rig.repository.updateDesktopHostRemoteUse(
    rig.userId,
    input.machineId,
    true,
  );
  const socket = createFakeOpenSocket();
  const { connection } = rig.server.machineRegistry.register({
    userId: rig.userId,
    machineId: input.machineId,
    sessionId: `auth-${input.machineId}`,
    connectionId: `conn-${input.machineId}`,
    defaultCwd: '/Users/dev/project',
    socket,
  });
  return () => {
    rig.server.machineRegistry.unregisterIfMatch(
      rig.userId,
      input.machineId,
      socket,
      connection.generation,
    );
  };
}

function emitToolStart(
  turn: ControlledTurn,
  tool: Pick<RecordedToolBlock, 'id' | 'name' | 'summary' | 'input' | 'startedAt'>,
): void {
  turn.emit({
    type: 'tool_started',
    toolCallId: tool.id,
    name: tool.name,
    summary: tool.summary,
    input: tool.input,
    ...(tool.startedAt !== undefined ? { startedAt: tool.startedAt } : {}),
  });
}

function emitToolComplete(turn: ControlledTurn, tool: RecordedToolBlock): void {
  turn.emit({
    type: 'tool_completed',
    toolCallId: tool.id,
    name: tool.name,
    summary: tool.summary,
    input: tool.input,
    output: tool.output,
    isError: tool.isError,
    ...(tool.completedAt !== undefined ? { completedAt: tool.completedAt } : {}),
  });
}

/**
 * Completes a ControlledTurn while splicing realistic SDK `tool_use` and
 * `tool_result` entries into the turn's transcript append before `completed`
 * fires, mirroring real Claude Agent SDK persistence.
 */
function completeTurnWithTools(
  rig: ChatRig,
  turn: ControlledTurn,
  sdkSessionId: string,
  tools: readonly RecordedToolBlock[],
): void {
  const store = rig.server.sessionStore;
  const originalAppend = store.append.bind(store);
  store.append = async (key, entries) => {
    if (key.sessionId === sdkSessionId && entries.length >= 2) {
      store.append = originalAppend;
      const now = new Date().toISOString();
      const [userEntry, ...rest] = entries;
      const toolEntries: SessionStoreEntry[] = [
        {
          type: 'assistant',
          uuid: randomUUID(),
          timestamp: now,
          message: {
            role: 'assistant',
            content: tools.map((t) => ({
              type: 'tool_use',
              id: t.id,
              name: t.name,
              input: t.input,
            })),
          },
        },
        {
          type: 'user',
          uuid: randomUUID(),
          timestamp: now,
          message: {
            role: 'user',
            content: tools.map((t) => ({
              type: 'tool_result',
              tool_use_id: t.id,
              content: t.output,
              is_error: t.isError,
            })),
          },
        },
      ];
      return originalAppend(key, [userEntry!, ...toolEntries, ...rest]);
    }
    return originalAppend(key, entries);
  };
  turn.complete();
}

function parityToolFields(tc: ToolCallProjection) {
  return {
    id: tc.id,
    name: tc.name,
    status: tc.status,
    summary: tc.summary,
    output: tc.output,
    isError: tc.isError,
    startedAt: tc.startedAt,
    completedAt: tc.completedAt,
    durationMs: tc.durationMs,
    executionTarget: tc.executionTarget,
  };
}

describe('Run Trace Orchestrator Integration (1v1 sidecar, cancellation, errors & Group relay)', () => {
  const rigs: ChatRig[] = [];

  afterEach(async () => {
    for (const rig of rigs) {
      await rig.close();
    }
    rigs.length = 0;
  });

  async function openRig(options?: ChatRigOptions): Promise<ChatRig> {
    const rig = await startChatRig(options);
    rigs.push(rig);
    return rig;
  }

  it('maintains Run Trace parity across live stream, reconnect resume, completion, and post-reload on Cloud Sandbox and Desktop Host', async () => {
    const rig = await openRig();
    const { client } = rig.first;
    const { sessionId } = rig;

    await rig.repository.updateBot(rig.botId, rig.userId, {
      executionEnabled: true,
      targetPreference: 'cloud_only',
    });

    const toolStarted: WsEventMap['chat.tool.started'][] = [];
    const toolCompleted: WsEventMap['chat.tool.completed'][] = [];
    const runCompleted: WsEventMap['chat.run.completed'][] = [];
    const sidecarCountOnBroadcast: number[] = [];
    client.ws.onEvent('chat.tool.started', (p) => toolStarted.push(p));
    client.ws.onEvent('chat.tool.completed', (p) => toolCompleted.push(p));
    client.ws.onEvent('chat.run.completed', (p) => {
      runCompleted.push(p);
      void rig.repository
        .loadTranscriptEntries({ sessionId, subpath: TURN_TRACES_SUBPATH })
        .then((rows) => sidecarCountOnBroadcast.push(rows?.length ?? 0));
    });

    // --- Turn 1: Cloud Sandbox ---
    const cloudTool1: RecordedToolBlock = {
      id: 'tc-cloud-1',
      name: 'mcp__computer__shell',
      summary: 'mcp__computer__shell: ls -la',
      input: { command: 'ls -la' },
      output: 'README.md\npackage.json',
      isError: false,
      startedAt: '2026-01-15T10:00:00.000Z',
      completedAt: '2026-01-15T10:00:00.400Z',
    };
    const cloudTool2: RecordedToolBlock = {
      id: 'tc-cloud-2',
      name: 'mcp__computer__read_file',
      summary: 'mcp__computer__read_file: README.md',
      input: { path: 'README.md' },
      output: '# Bots',
      isError: false,
      startedAt: '2026-01-15T10:00:00.500Z',
      completedAt: '2026-01-15T10:00:01.200Z',
    };

    const send1 = await client.ws.call('chat.send', {
      sessionId,
      content: 'Inspect repo in cloud',
    });
    const turn1 = await startedTurn(rig.runner, 0);
    turn1.bindSession('sdk-trace-1');

    emitToolStart(turn1, cloudTool1);
    await waitFor(() => toolStarted.length === 1);
    emitToolComplete(turn1, cloudTool1);
    await waitFor(() => toolCompleted.length === 1);
    expect(toolCompleted[0]!.durationMs).toBe(400);

    emitToolStart(turn1, cloudTool2);
    await waitFor(() => toolStarted.length === 2);

    // Mid-turn reconnect resume snapshot from a second device
    const second = await rig.openDevice();
    const resumeSub = await second.client.ws.call('chat.subscribe', {
      sessionId,
    });
    expect(resumeSub.mode).toBe('resume');
    if (resumeSub.mode === 'resume') {
      expect(resumeSub.run.toolCalls).toHaveLength(2);
      expect(resumeSub.run.toolCalls[0]).toMatchObject({
        id: 'tc-cloud-1',
        status: 'completed',
        startedAt: toolStarted[0]!.startedAt,
        completedAt: toolCompleted[0]!.completedAt,
        durationMs: 400,
        executionTarget: CLOUD_TARGET,
      });
      expect(resumeSub.run.toolCalls[1]).toMatchObject({
        id: 'tc-cloud-2',
        status: 'running',
        startedAt: toolStarted[1]!.startedAt,
        executionTarget: CLOUD_TARGET,
      });
    }

    emitToolComplete(turn1, cloudTool2);
    await waitFor(() => toolCompleted.length === 2);
    expect(toolCompleted[1]!.durationMs).toBe(700);
    turn1.text('Checked repo in Cloud Sandbox.');
    completeTurnWithTools(rig, turn1, 'sdk-trace-1', [cloudTool1, cloudTool2]);

    await waitFor(() => runCompleted.length === 1 && sidecarCountOnBroadcast.length === 1);
    await settledAs(rig, send1.runId!, 'completed');
    expect(sidecarCountOnBroadcast[0]).toBe(1);

    const completedMsg1 = runCompleted[0]!.message;
    expect(completedMsg1.runTrace).toEqual({
      executionTarget: CLOUD_TARGET,
      startedAt: cloudTool1.startedAt,
      completedAt: cloudTool2.completedAt,
      durationMs: 1200,
    });

    // Switch Bot to Desktop Host with an online machine BEFORE reloading Turn 1
    const disconnectDesktop = await registerOnlineDesktopHost(rig, {
      machineId: 'machine-studio-1',
      label: 'Studio Mac',
    });
    await rig.repository.updateBot(rig.botId, rig.userId, {
      executionEnabled: true,
      targetPreference: 'prefer_desktop',
    });

    // Post-reload MUST preserve historical Cloud Sandbox target & timings
    const listAfterTurn1 = await client.ws.call('chat.messages.list', {
      sessionId,
    });
    const reloadedTurn1 = listAfterTurn1.messages.find(
      (m) => m.role === 'assistant',
    );
    expect(reloadedTurn1!.toolCalls?.map(parityToolFields)).toEqual(
      completedMsg1.toolCalls?.map(parityToolFields),
    );
    expect(reloadedTurn1!.runTrace).toEqual(completedMsg1.runTrace);

    // --- Turn 2: Desktop Host (Studio Mac) ---
    const desktopTarget: ExecutionTargetRef = {
      kind: 'desktop_host',
      label: 'Studio Mac',
      machineId: 'machine-studio-1',
    };
    const deskTool: RecordedToolBlock = {
      id: 'tc-desk-1',
      name: 'mcp__computer__shell',
      summary: 'mcp__computer__shell: pwd',
      input: { command: 'pwd' },
      output: '/Users/dev/project',
      isError: false,
    };

    const send2 = await client.ws.call('chat.send', {
      sessionId,
      content: 'Check local files on Studio Mac',
    });
    const turn2 = await startedTurn(rig.runner, 1);

    emitToolStart(turn2, deskTool);
    await waitFor(() => toolStarted.length === 3);

    const deskResume = await second.client.ws.call('chat.subscribe', {
      sessionId,
    });
    expect(deskResume.mode).toBe('resume');
    if (deskResume.mode === 'resume') {
      expect(deskResume.run.toolCalls).toEqual([
        expect.objectContaining({
          id: 'tc-desk-1',
          status: 'running',
          startedAt: toolStarted[2]!.startedAt,
          executionTarget: desktopTarget,
        }),
      ]);
    }

    emitToolComplete(turn2, deskTool);
    await waitFor(() => toolCompleted.length === 3);
    expect(Number.isInteger(toolCompleted[2]!.durationMs)).toBe(true);
    expect(toolCompleted[2]!.durationMs).toBeGreaterThanOrEqual(0);
    turn2.text('Checked Studio Mac workspace.');
    completeTurnWithTools(rig, turn2, 'sdk-trace-1', [deskTool]);

    await waitFor(() => runCompleted.length === 2);
    await settledAs(rig, send2.runId!, 'completed');

    const completedMsg2 = runCompleted[1]!.message;
    expect(completedMsg2.runTrace).toEqual({
      executionTarget: desktopTarget,
      startedAt: toolStarted[2]!.startedAt,
      completedAt: toolCompleted[2]!.completedAt,
      durationMs: toolCompleted[2]!.durationMs,
    });

    // Disconnect Desktop Host and switch back to cloud_only, then reload
    disconnectDesktop();
    await rig.repository.updateBot(rig.botId, rig.userId, {
      targetPreference: 'cloud_only',
    });

    const listAfterTurn2 = await client.ws.call('chat.messages.list', {
      sessionId,
    });
    const assistants: ChatMessageDto[] = listAfterTurn2.messages.filter(
      (m) => m.role === 'assistant',
    );
    expect(assistants).toHaveLength(2);
    expect(assistants[0]!.runTrace?.executionTarget).toEqual(CLOUD_TARGET);
    expect(assistants[1]!.toolCalls?.map(parityToolFields)).toEqual(
      completedMsg2.toolCalls?.map(parityToolFields),
    );
    expect(assistants[1]!.runTrace).toEqual(completedMsg2.runTrace);

    // Zero-tool text-only reply neither attaches runTrace nor writes a sidecar row
    const send3 = await client.ws.call('chat.send', {
      sessionId,
      content: 'Thanks!',
    });
    const turn3 = await startedTurn(rig.runner, 2);
    turn3.text('You are welcome.');
    turn3.complete();
    await waitFor(() => runCompleted.length === 3);
    await settledAs(rig, send3.runId!, 'completed');
    expect(runCompleted[2]!.message.runTrace).toBeUndefined();
    const sidecars = await rig.repository.loadTranscriptEntries({
      sessionId,
      subpath: TURN_TRACES_SUBPATH,
    });
    expect(sidecars).toHaveLength(2);
  });

  it('matches cancelled tool duration, status, target, and runTrace between chat.run.cancelled and post-reload chat.messages.list', async () => {
    const rig = await openRig();
    const { client } = rig.first;
    const { sessionId } = rig;

    await rig.repository.updateBot(rig.botId, rig.userId, {
      executionEnabled: true,
      targetPreference: 'cloud_only',
    });

    const toolStarted: WsEventMap['chat.tool.started'][] = [];
    const runCancelled: WsEventMap['chat.run.cancelled'][] = [];
    client.ws.onEvent('chat.tool.started', (p) => toolStarted.push(p));
    client.ws.onEvent('chat.run.cancelled', (p) => runCancelled.push(p));

    const send = await client.ws.call('chat.send', {
      sessionId,
      content: 'Run long command and stop it',
    });
    const turn = await startedTurn(rig.runner, 0);
    turn.bindSession('sdk-cancel-1');

    emitToolStart(turn, {
      id: 'tc-cancel-1',
      name: 'mcp__computer__shell',
      summary: 'mcp__computer__shell: sleep 60',
      input: { command: 'sleep 60' },
    });
    await waitFor(() => toolStarted.length === 1);

    await client.stopRun(sessionId);
    await waitFor(() => runCancelled.length === 1);
    await settledAs(rig, send.runId!, 'cancelled');

    const cancelledMsg = runCancelled[0]!.message;
    const cancelledTool = cancelledMsg.toolCalls![0]!;
    expect(cancelledTool).toMatchObject({
      id: 'tc-cancel-1',
      name: 'mcp__computer__shell',
      status: 'cancelled',
      startedAt: toolStarted[0]!.startedAt,
      executionTarget: CLOUD_TARGET,
    });
    expect(typeof cancelledTool.completedAt).toBe('string');
    expect(Number.isInteger(cancelledTool.durationMs)).toBe(true);
    expect(cancelledTool.durationMs).toBeGreaterThanOrEqual(0);
    expect(cancelledMsg.runTrace).toEqual({
      executionTarget: CLOUD_TARGET,
      startedAt: cancelledTool.startedAt,
      completedAt: cancelledTool.completedAt,
      durationMs: cancelledTool.durationMs,
    });

    const list = await client.ws.call('chat.messages.list', { sessionId });
    const reloaded = list.messages.find((m) => m.role === 'assistant')!;
    expect(reloaded.toolCalls).toHaveLength(1);
    expect(reloaded.toolCalls![0]).toMatchObject({
      id: 'tc-cancel-1',
      name: 'mcp__computer__shell',
      status: 'cancelled',
      startedAt: cancelledTool.startedAt,
      completedAt: cancelledTool.completedAt,
      durationMs: cancelledTool.durationMs,
      executionTarget: CLOUD_TARGET,
    });
    expect(reloaded.runTrace).toEqual(cancelledMsg.runTrace);
  });

  it('preserves tool error output and status across live tool_completed, chat.run.completed, and post-reload chat.messages.list', async () => {
    const rig = await openRig();
    const { client } = rig.first;
    const { sessionId } = rig;

    await rig.repository.updateBot(rig.botId, rig.userId, {
      executionEnabled: true,
      targetPreference: 'cloud_only',
    });

    const toolStarted: WsEventMap['chat.tool.started'][] = [];
    const toolCompleted: WsEventMap['chat.tool.completed'][] = [];
    const runCompleted: WsEventMap['chat.run.completed'][] = [];
    client.ws.onEvent('chat.tool.started', (p) => toolStarted.push(p));
    client.ws.onEvent('chat.tool.completed', (p) => toolCompleted.push(p));
    client.ws.onEvent('chat.run.completed', (p) => runCompleted.push(p));

    const okTool: RecordedToolBlock = {
      id: 'tc-ok-1',
      name: 'mcp__computer__shell',
      summary: 'mcp__computer__shell: pwd',
      input: { command: 'pwd' },
      output: '/workspace',
      isError: false,
      startedAt: '2026-01-15T10:01:00.000Z',
      completedAt: '2026-01-15T10:01:00.150Z',
    };
    const errorOutput = 'ENOENT: no such file or directory, open missing.yaml';
    const errTool: RecordedToolBlock = {
      id: 'tc-err-2',
      name: 'mcp__computer__read_file',
      summary: 'mcp__computer__read_file: missing.yaml',
      input: { path: 'missing.yaml' },
      output: errorOutput,
      isError: true,
      startedAt: '2026-01-15T10:01:00.200Z',
      completedAt: '2026-01-15T10:01:00.500Z',
    };

    const send = await client.ws.call('chat.send', {
      sessionId,
      content: 'Read a missing config file',
    });
    const turn = await startedTurn(rig.runner, 0);
    turn.bindSession('sdk-error-1');

    emitToolStart(turn, okTool);
    await waitFor(() => toolStarted.length === 1);
    emitToolComplete(turn, okTool);
    await waitFor(() => toolCompleted.length === 1);
    emitToolStart(turn, errTool);
    await waitFor(() => toolStarted.length === 2);
    emitToolComplete(turn, errTool);
    await waitFor(() => toolCompleted.length === 2);

    expect(toolCompleted[1]).toMatchObject({
      toolCallId: 'tc-err-2',
      output: errorOutput,
      isError: true,
      executionTarget: CLOUD_TARGET,
    });

    turn.text('The file missing.yaml does not exist.');
    completeTurnWithTools(rig, turn, 'sdk-error-1', [okTool, errTool]);

    await waitFor(() => runCompleted.length === 1);
    await settledAs(rig, send.runId!, 'completed');

    const completedMsg = runCompleted[0]!.message;
    expect(completedMsg.toolCalls?.[1]).toMatchObject({
      id: 'tc-err-2',
      status: 'error',
      isError: true,
      output: errorOutput,
      executionTarget: CLOUD_TARGET,
    });

    const list = await client.ws.call('chat.messages.list', { sessionId });
    const reloaded = list.messages.find((m) => m.role === 'assistant')!;
    expect(reloaded.toolCalls?.map(parityToolFields)).toEqual(
      completedMsg.toolCalls?.map(parityToolFields),
    );
    expect(reloaded.runTrace).toEqual(completedMsg.runTrace);
  });

  it('persists independent Execution Target and tool timings per responder in multi-responder Group relay and on mid-tool Group cancel', async () => {
    let cloudBotId = '';
    let desktopBotId = '';
    const rig = await openRig({
      seed: async ({ repository, userId }) => {
        const { bot: cloudBot } = await repository.createDerivedBot({
          userId,
          name: 'CloudBot',
          description: 'Runs in cloud sandbox',
          avatar: 'cloud',
          systemPrompt: 'Use Cloud Sandbox.',
          executionEnabled: true,
          targetPreference: 'cloud_only',
        });
        const { bot: desktopBot } = await repository.createDerivedBot({
          userId,
          name: 'DesktopBot',
          description: 'Runs on desktop host',
          avatar: 'laptop',
          systemPrompt: 'Use Desktop Host.',
          executionEnabled: true,
          targetPreference: 'prefer_desktop',
        });
        cloudBotId = cloudBot.id;
        desktopBotId = desktopBot.id;
      },
    });
    const { client } = rig.first;

    const desktopTarget: ExecutionTargetRef = {
      kind: 'desktop_host',
      label: 'Studio Mac',
      machineId: 'machine-group-mac',
    };
    await registerOnlineDesktopHost(rig, {
      machineId: 'machine-group-mac',
      label: 'Studio Mac',
    });

    const group = await client.createGroup({
      name: 'Hybrid Execution Squad',
      memberBotIds: [cloudBotId, desktopBotId],
    });

    const toolStarted: WsEventMap['chat.tool.started'][] = [];
    const toolCompleted: WsEventMap['chat.tool.completed'][] = [];
    const relaySteps: WsEventMap['chat.relay.step'][] = [];
    const runCompleted: WsEventMap['chat.run.completed'][] = [];
    const runCancelled: WsEventMap['chat.run.cancelled'][] = [];
    client.ws.onEvent('chat.tool.started', (p) => toolStarted.push(p));
    client.ws.onEvent('chat.tool.completed', (p) => toolCompleted.push(p));
    client.ws.onEvent('chat.relay.step', (p) => relaySteps.push(p));
    client.ws.onEvent('chat.run.completed', (p) => runCompleted.push(p));
    client.ws.onEvent('chat.run.cancelled', (p) => runCancelled.push(p));

    // --- Relay turn 1: CloudBot -> DesktopBot ---
    const send1 = await client.ws.call('chat.send', {
      sessionId: group.id,
      content: 'Check cloud build and local disk',
      mentionBotIds: [cloudBotId, desktopBotId],
    });

    const turnA = await startedTurn(rig.runner, 0);
    expect(turnA.request.bot.id).toBe(cloudBotId);
    turnA.bindSession('group-ephemeral-a');
    const grpCloudTool: RecordedToolBlock = {
      id: 'grp-cloud-1',
      name: 'mcp__computer__shell',
      summary: 'mcp__computer__shell: pnpm build',
      input: { command: 'pnpm build' },
      output: 'build ok',
      isError: false,
      startedAt: '2026-01-15T10:02:00.000Z',
      completedAt: '2026-01-15T10:02:00.350Z',
    };
    emitToolStart(turnA, grpCloudTool);
    await waitFor(() => toolStarted.length === 1);
    emitToolComplete(turnA, grpCloudTool);
    await waitFor(() => toolCompleted.length === 1);
    turnA.text('Cloud build succeeded.');
    turnA.complete();

    await waitFor(() => relaySteps.length === 1);
    const stepMsgA = relaySteps[0]!.completedMessage;
    expect(stepMsgA.senderBotId).toBe(cloudBotId);
    expect(stepMsgA.runTrace).toEqual({
      executionTarget: CLOUD_TARGET,
      startedAt: grpCloudTool.startedAt,
      completedAt: grpCloudTool.completedAt,
      durationMs: 350,
    });

    const turnB = await startedTurn(rig.runner, 1);
    expect(turnB.request.bot.id).toBe(desktopBotId);
    turnB.bindSession('group-ephemeral-b');
    const grpDeskTool: RecordedToolBlock = {
      id: 'grp-desk-1',
      name: 'mcp__computer__shell',
      summary: 'mcp__computer__shell: df -h',
      input: { command: 'df -h' },
      output: '120Gi free',
      isError: false,
      startedAt: '2026-01-15T10:02:01.000Z',
      completedAt: '2026-01-15T10:02:01.250Z',
    };
    emitToolStart(turnB, grpDeskTool);
    await waitFor(() => toolStarted.length === 2);
    emitToolComplete(turnB, grpDeskTool);
    await waitFor(() => toolCompleted.length === 2);
    turnB.text('Studio Mac has 120Gi free.');
    turnB.complete();

    await waitFor(() => runCompleted.length === 1);
    await settledAs(rig, send1.runId!, 'completed');

    const finalMsgB = runCompleted[0]!.message;
    expect(finalMsgB.senderBotId).toBe(desktopBotId);
    expect(finalMsgB.runTrace).toEqual({
      executionTarget: desktopTarget,
      startedAt: grpDeskTool.startedAt,
      completedAt: grpDeskTool.completedAt,
      durationMs: 250,
    });

    // Post-reload retains each responder's own Execution Target & timings
    const reloadedGroup = await client.ws.call('chat.messages.list', {
      sessionId: group.id,
    });
    const groupAssistants = reloadedGroup.messages.filter(
      (m) => m.role === 'assistant',
    );
    expect(groupAssistants).toHaveLength(2);
    expect(groupAssistants[0]).toMatchObject({
      id: stepMsgA.id,
      senderBotId: cloudBotId,
      runTrace: stepMsgA.runTrace,
    });
    expect(groupAssistants[0]!.toolCalls?.map(parityToolFields)).toEqual(
      stepMsgA.toolCalls?.map(parityToolFields),
    );
    expect(groupAssistants[1]).toMatchObject({
      id: finalMsgB.id,
      senderBotId: desktopBotId,
      runTrace: finalMsgB.runTrace,
    });
    expect(groupAssistants[1]!.toolCalls?.map(parityToolFields)).toEqual(
      finalMsgB.toolCalls?.map(parityToolFields),
    );

    // --- Relay turn 2: cancelled mid-tool on DesktopBot ---
    const send2 = await client.ws.call('chat.send', {
      sessionId: group.id,
      content: 'Run a long local scan',
      mentionBotIds: [desktopBotId],
    });
    const turnCancel = await startedTurn(rig.runner, 2);
    turnCancel.bindSession('group-ephemeral-cancel');
    emitToolStart(turnCancel, {
      id: 'grp-cancel-1',
      name: 'mcp__computer__shell',
      summary: 'mcp__computer__shell: find /',
      input: { command: 'find /' },
    });
    await waitFor(() => toolStarted.length === 3);

    await client.stopRun(group.id);
    await waitFor(() => runCancelled.length === 1);
    await settledAs(rig, send2.runId!, 'cancelled');

    const cancelledPartial = runCancelled[0]!.message;
    expect(cancelledPartial.senderBotId).toBe(desktopBotId);
    expect(cancelledPartial.toolCalls?.[0]).toMatchObject({
      id: 'grp-cancel-1',
      status: 'cancelled',
      executionTarget: desktopTarget,
    });
    expect(Number.isInteger(cancelledPartial.toolCalls![0]!.durationMs)).toBe(
      true,
    );
    expect(cancelledPartial.toolCalls![0]!.durationMs).toBeGreaterThanOrEqual(0);
    expect(cancelledPartial.runTrace).toEqual({
      executionTarget: desktopTarget,
      startedAt: cancelledPartial.toolCalls![0]!.startedAt,
      completedAt: cancelledPartial.toolCalls![0]!.completedAt,
      durationMs: cancelledPartial.toolCalls![0]!.durationMs,
    });

    const reloadedAfterCancel = await client.ws.call('chat.messages.list', {
      sessionId: group.id,
    });
    const lastAssistant = reloadedAfterCancel.messages
      .filter((m) => m.role === 'assistant')
      .at(-1)!;
    expect(lastAssistant).toMatchObject({
      id: cancelledPartial.id,
      senderBotId: desktopBotId,
      runTrace: cancelledPartial.runTrace,
    });
    expect(lastAssistant.toolCalls?.map(parityToolFields)).toEqual(
      cancelledPartial.toolCalls?.map(parityToolFields),
    );
  });
});
