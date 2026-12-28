import { describe, expect, it } from 'vitest';
import type {
  BotDto,
  DesktopHostDto,
  ExecutionTargetStatus,
  PendingChatMessage,
} from '@bots/protocol';
import {
  INITIAL_CLIENT_STATE,
  applyClientStatePatch,
  createUnauthenticatedStatePatch,
  reduceBotDeleted,
  reduceBotsMerged,
  reduceConnectionReadyExecution,
  reduceGroupDeleted,
  resolveClientExecutionTargetStatus,
  type ClientState,
} from '../src/bots-client-state.js';
import { pendingUpdated } from '../src/run-events.js';

function makeBot(overrides: Partial<BotDto> = {}): BotDto {
  const ts = '2026-01-01T00:00:00.000Z';
  return {
    id: 'bot-1',
    userId: 'user-1',
    name: 'Main Bot',
    description: '',
    avatar: 'spark',
    systemPrompt: 'sys',
    memoryNotes: '',
    executionEnabled: true,
    webSearchEnabled: false,
    targetPreference: 'auto',
    skillIds: [],
    secretIds: [],
    isDefault: true,
    createdAt: ts,
    updatedAt: ts,
    ...overrides,
  };
}

function makeMachine(overrides: Partial<DesktopHostDto> = {}): DesktopHostDto {
  const ts = '2026-01-01T00:00:00.000Z';
  return {
    id: 'h-1',
    machineId: 'm-1',
    label: 'Old Mac',
    platform: 'darwin',
    arch: 'arm64',
    appVersion: '0.1.0',
    online: true,
    remoteUseEnabled: true,
    lastSeenAt: ts,
    createdAt: ts,
    updatedAt: ts,
    ...overrides,
  };
}

const cloudReady: ExecutionTargetStatus = {
  kind: 'cloud_sandbox',
  status: 'ready',
  label: 'Personal Cloud Sandbox',
};

const desktopConnected: ExecutionTargetStatus = {
  kind: 'desktop_host',
  status: 'connected',
  label: 'Desktop Host (Studio Mac)',
};

const desktopOffline: ExecutionTargetStatus = {
  kind: 'desktop_host',
  status: 'offline',
  label: 'Desktop Host',
};

describe('bots-client-state target status resolution', () => {
  it('does not leak desktop offline/unavailable status to auto Bot when machines are not yet loaded', () => {
    const autoBot = makeBot({ targetPreference: 'auto' });
    const state: ClientState = {
      ...INITIAL_CLIENT_STATE,
      bots: [autoBot],
      selectedSessionId: autoBot.id,
      cloudSandboxStatus: cloudReady,
      executionTargetStatus: desktopOffline,
      machines: [],
    };

    expect(resolveClientExecutionTargetStatus(state, false)).toEqual(cloudReady);

    const connectedState: ClientState = {
      ...state,
      executionTargetStatus: desktopConnected,
    };
    expect(resolveClientExecutionTargetStatus(connectedState, false)).toEqual(
      desktopConnected,
    );
  });

  it('does not let stale pre-disconnect machines override connection.ready status before machinesLoaded becomes true', () => {
    const autoBot = makeBot({ targetPreference: 'auto' });
    const staleState: ClientState = {
      ...INITIAL_CLIENT_STATE,
      bots: [autoBot],
      selectedSessionId: autoBot.id,
      machines: [makeMachine({ online: true, remoteUseEnabled: true })],
      cloudSandboxStatus: cloudReady,
      executionTargetStatus: desktopConnected,
    };

    const patch = reduceConnectionReadyExecution(staleState, {
      executionTargetStatus: cloudReady,
      cloudSandboxStatus: cloudReady,
    });
    expect(patch).not.toBeNull();
    const next = applyClientStatePatch(staleState, patch!, false);
    expect(next.executionTargetStatus).toEqual(cloudReady);
  });

  it('merges bots.updated payloads losslessly without dropping unrelated Bots and honors preferredMachineId', () => {
    const botA = makeBot({ id: 'bot-a', name: 'Prime', isDefault: true });
    const botB = makeBot({
      id: 'bot-b',
      name: 'Researcher',
      isDefault: false,
      preferredMachineId: 'm-studio',
    });
    const studio = makeMachine({
      machineId: 'm-studio',
      label: 'Studio Mac',
      lastSeenAt: '2026-01-01T00:01:00.000Z',
    });
    const laptop = makeMachine({
      machineId: 'm-laptop',
      label: 'Travel Laptop',
      lastSeenAt: '2026-01-01T00:05:00.000Z',
    });

    const state: ClientState = {
      ...INITIAL_CLIENT_STATE,
      bots: [botA, botB],
      selectedSessionId: botB.id,
      machines: [studio, laptop],
      cloudSandboxStatus: cloudReady,
    };

    // A partial bots.updated containing only botA must preserve botB and selectedSessionId
    const updatedBotA: BotDto = { ...botA, connectorIds: ['conn-1'] };
    const mergedPatch = reduceBotsMerged(state, [updatedBotA]);
    const next = applyClientStatePatch(state, mergedPatch, true);
    expect(next.bots.map((b) => b.id)).toEqual(['bot-a', 'bot-b']);
    expect(next.bots[0]?.connectorIds).toEqual(['conn-1']);
    expect(next.selectedSessionId).toBe('bot-b');
    expect(next.executionTargetStatus).toEqual({
      kind: 'desktop_host',
      status: 'connected',
      label: 'Desktop Host (Studio Mac)',
    });
  });
});

describe('bots-client-state single-slot pending message transitions', () => {
  const pending1: PendingChatMessage = {
    id: 'pending-1',
    sessionId: 'bot-1',
    content: 'First queued message',
    createdAt: '2026-01-01T00:00:01.000Z',
  };
  const pending2: PendingChatMessage = {
    id: 'pending-2',
    sessionId: 'bot-1',
    content: 'Replacement queued message',
    createdAt: '2026-01-01T00:00:02.000Z',
  };

  it('sets, replaces, and clears pendingMessageBySessionId immutably via pendingUpdated', () => {
    const initial = INITIAL_CLIENT_STATE;
    const afterSet = applyClientStatePatch(
      initial,
      pendingUpdated(initial, { sessionId: 'bot-1', pendingMessage: pending1 }),
      false,
    );
    expect(afterSet.pendingMessageBySessionId['bot-1']).toEqual(pending1);
    expect(initial.pendingMessageBySessionId['bot-1']).toBeUndefined();

    const afterReplace = applyClientStatePatch(
      afterSet,
      pendingUpdated(afterSet, { sessionId: 'bot-1', pendingMessage: pending2 }),
      false,
    );
    expect(afterReplace.pendingMessageBySessionId['bot-1']).toEqual(pending2);
    expect(afterSet.pendingMessageBySessionId['bot-1']).toEqual(pending1);

    const afterClear = applyClientStatePatch(
      afterReplace,
      pendingUpdated(afterReplace, { sessionId: 'bot-1', pendingMessage: null }),
      false,
    );
    expect(afterClear.pendingMessageBySessionId['bot-1']).toBeUndefined();
    expect('bot-1' in afterClear.pendingMessageBySessionId).toBe(false);
  });

  it('clears pendingMessageBySessionId on bot delete, group delete, and unauthenticated reset', () => {
    const state: ClientState = {
      ...INITIAL_CLIENT_STATE,
      bots: [makeBot({ id: 'bot-1' })],
      groups: [
        {
          id: 'group-1',
          userId: 'user-1',
          name: 'Team',
          description: '',
          memberBotIds: ['bot-1'],
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z',
        },
      ],
      pendingMessageBySessionId: {
        'bot-1': pending1,
        'group-1': { ...pending2, sessionId: 'group-1' },
      },
    };

    const botDeleted = reduceBotDeleted(state, 'bot-1');
    expect(botDeleted.patch.pendingMessageBySessionId?.['bot-1']).toBeUndefined();
    expect(botDeleted.patch.pendingMessageBySessionId?.['group-1']).toBeDefined();

    const groupDeleted = reduceGroupDeleted(state, 'group-1');
    expect(groupDeleted.patch.pendingMessageBySessionId?.['group-1']).toBeUndefined();
    expect(groupDeleted.patch.pendingMessageBySessionId?.['bot-1']).toBeDefined();

    const unauth = createUnauthenticatedStatePatch();
    expect(unauth.pendingMessageBySessionId).toEqual({});
  });
});
