import type {
  AttentionItem,
  ChatMessageDto,
  ChatRunSnapshot,
  DestructiveActionPreview,
} from '@bots/protocol';
import { describe, expect, it } from 'vitest';
import { reduceAttentionUpdated } from '../src/bots-client-activity.js';
import {
  MachineBridgeClient,
  type MachineCredentialSource,
  type MachineWebSocketLike,
} from '../src/machine-bridge-client.js';
import {
  activeRunFromSnapshot,
  runStarted,
  toolApprovalRequested,
  type RunSyncState,
} from '../src/run-events.js';

const NOW = '2026-12-26T07:20:00.000Z';

function makePreview(): DestructiveActionPreview {
  return {
    mode: 'trash',
    targets: [{ path: '/Users/alice/docs/old', kind: 'dir' }],
    fileCount: 5,
    dirCount: 2,
    symlinkCount: 0,
    totalBytes: 2048,
    samplePaths: ['/Users/alice/docs/old/a.txt'],
    missingPaths: ['/Users/alice/docs/missing.txt'],
    truncated: false,
  };
}

class FakeMachineWs implements MachineWebSocketLike {
  readyState = 0;
  onopen: ((event: unknown) => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: ((event: { code?: number; reason?: string }) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  readonly sent: string[] = [];

  open(): void {
    this.readyState = 1;
    this.onopen?.({});
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {
    this.readyState = 3;
  }
}

function createCredentialStore(): MachineCredentialSource {
  return {
    getSessionToken: async () => 'tok-1',
    getOrCreateMachineId: async () => 'mach-1',
    clearSessionToken: async () => undefined,
    onTokenChange: () => () => undefined,
  };
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 30; i += 1) {
    await Promise.resolve();
  }
}

function makeStartedState(): RunSyncState {
  const userMessage: ChatMessageDto = {
    id: 'u-1',
    role: 'user',
    content: 'clean up folder',
    createdAt: NOW,
  };
  const initial: RunSyncState = {
    messagesBySessionId: {},
    activeRunBySessionId: {},
    pendingMessageBySessionId: {},
    chatErrorBySessionId: {},
  };
  const out = runStarted(
    initial,
    { sessionId: 'bot-1', runId: 'run-1', botId: 'bot-1', userMessage },
    1,
  );
  return { ...initial, ...out.state };
}

describe('MachineBridgeClient optional capabilities handshake', () => {
  it('omits capabilities from machine.hello by default and emits an immutable snapshot when provided', async () => {
    const fetchFn = (async () =>
      new Response(JSON.stringify({ ticket: 'ticket-1' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })) as typeof fetch;

    const defaultSockets: FakeMachineWs[] = [];
    const defaultClient = new MachineBridgeClient({
      serverBaseUrl: 'http://127.0.0.1:3000',
      serverMachineWsUrl: 'ws://127.0.0.1:3000/ws/machine',
      credentialStore: createCredentialStore(),
      appVersion: '0.2.0',
      label: 'Test Mac',
      platform: 'darwin',
      arch: 'arm64',
      fetchFn,
      createWebSocket: () => {
        const ws = new FakeMachineWs();
        defaultSockets.push(ws);
        return ws;
      },
    });
    defaultClient.start();
    await flushMicrotasks();
    defaultSockets[0]!.open();
    const defaultHello = JSON.parse(defaultSockets[0]!.sent[0]!) as Record<
      string,
      unknown
    >;
    expect('capabilities' in defaultHello).toBe(false);
    defaultClient.dispose();

    const caps = ['delete_path'];
    const capSockets: FakeMachineWs[] = [];
    const capClient = new MachineBridgeClient({
      serverBaseUrl: 'http://127.0.0.1:3000',
      serverMachineWsUrl: 'ws://127.0.0.1:3000/ws/machine',
      credentialStore: createCredentialStore(),
      appVersion: '0.2.0',
      label: 'Test Mac',
      platform: 'darwin',
      arch: 'arm64',
      capabilities: caps,
      fetchFn,
      createWebSocket: () => {
        const ws = new FakeMachineWs();
        capSockets.push(ws);
        return ws;
      },
    });
    // Mutating caller's array after construction must not affect emitted hello
    caps.push('mutated_cap');

    capClient.start();
    await flushMicrotasks();
    capSockets[0]!.open();
    const capHello = JSON.parse(capSockets[0]!.sent[0]!) as Record<
      string,
      unknown
    >;
    expect(capHello['capabilities']).toEqual(['delete_path']);
    capClient.dispose();
  });
});

describe('immutable destructivePreview propagation in client-core reducers', () => {
  it('deep-clones destructivePreview in toolApprovalRequested and omits it when absent', () => {
    const state = makeStartedState();
    const preview = makePreview();

    const out = toolApprovalRequested(
      state,
      {
        sessionId: 'bot-1',
        runId: 'run-1',
        toolCallId: 'tc-del',
        approvalId: 'apr-del',
        category: 'file_delete',
        machineId: 'mach-1',
        machineLabel: 'MacBook Pro',
        toolName: 'delete_path',
        summary: 'Trash: 5 files, 2 dirs (2.0 KB)',
        expiresAt: NOW,
        destructivePreview: preview,
      },
      2,
    );

    const stored =
      out.state?.activeRunBySessionId?.['bot-1']?.toolCalls[0]?.approval
        ?.destructivePreview;
    expect(stored).toEqual(makePreview());
    expect(stored).not.toBe(preview);
    expect(stored?.targets).not.toBe(preview.targets);
    expect(stored?.targets[0]).not.toBe(preview.targets[0]);
    expect(stored?.samplePaths).not.toBe(preview.samplePaths);
    expect(stored?.missingPaths).not.toBe(preview.missingPaths);

    // Mutate input payload deeply; state must remain intact
    preview.targets[0]!.path = '/mutated';
    preview.samplePaths.push('/mutated/sample');
    preview.missingPaths.push('/mutated/missing');
    expect(stored).toEqual(makePreview());

    // Without destructivePreview, key is not present
    const legacyOut = toolApprovalRequested(
      { ...state, ...out.state },
      {
        sessionId: 'bot-1',
        runId: 'run-1',
        toolCallId: 'tc-sh',
        approvalId: 'apr-sh',
        category: 'shell',
        machineId: 'mach-1',
        machineLabel: 'MacBook Pro',
        toolName: 'shell',
        summary: 'ls',
        expiresAt: NOW,
      },
      3,
    );
    const legacyApproval =
      legacyOut.state?.activeRunBySessionId?.['bot-1']?.toolCalls[1]?.approval;
    expect('destructivePreview' in (legacyApproval ?? {})).toBe(false);
  });

  it('deep-clones destructivePreview in activeRunFromSnapshot and reduceAttentionUpdated', () => {
    const preview = makePreview();
    const snapshot: ChatRunSnapshot = {
      runId: 'run-1',
      botId: 'bot-1',
      userMessage: {
        id: 'u-1',
        role: 'user',
        content: 'delete old',
        createdAt: NOW,
      },
      status: 'streaming',
      thinking: '',
      content: '',
      toolCalls: [
        {
          id: 'tc-del',
          name: 'delete_path',
          status: 'awaiting_approval',
          summary: 'Trash: 5 files',
          approval: {
            approvalId: 'apr-del',
            category: 'file_delete',
            machineId: 'mach-1',
            machineLabel: 'MacBook Pro',
            toolName: 'delete_path',
            summary: 'Trash: 5 files',
            expiresAt: NOW,
            destructivePreview: preview,
          },
        },
      ],
      seq: 4,
    };

    const active = activeRunFromSnapshot(snapshot);
    const snapPreview = active.toolCalls[0]?.approval?.destructivePreview;
    expect(snapPreview).toEqual(makePreview());
    expect(snapPreview).not.toBe(preview);
    expect(snapPreview?.targets[0]).not.toBe(preview.targets[0]);

    preview.targets[0]!.path = '/changed-after-snapshot';
    preview.samplePaths.push('/extra');
    expect(snapPreview).toEqual(makePreview());

    const attPreview = makePreview();
    const attItem: AttentionItem = {
      kind: 'execution_approval',
      approvalId: 'apr-att',
      sessionId: 'bot-1',
      runId: 'run-1',
      machineId: 'mach-1',
      machineLabel: 'MacBook Pro',
      toolName: 'delete_path',
      category: 'file_delete',
      summary: 'Trash: 5 files',
      expiresAt: NOW,
      createdAt: NOW,
      destructivePreview: attPreview,
    };
    const attPatch = reduceAttentionUpdated([attItem]);
    const storedAttPreview = attPatch.attentionItems?.[0]?.destructivePreview;
    expect(storedAttPreview).toEqual(makePreview());
    expect(storedAttPreview).not.toBe(attPreview);
    expect(storedAttPreview?.targets[0]).not.toBe(attPreview.targets[0]);

    attPreview.targets[0]!.path = '/changed-after-attention';
    attPreview.missingPaths.push('/extra-missing');
    expect(storedAttPreview).toEqual(makePreview());
  });
});
