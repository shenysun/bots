import { describe, expect, it, vi } from 'vitest';
import type { BotDto } from '@bots/protocol';
import type { WebSocket } from 'ws';
import { CloudSandboxManager } from '../src/execution/cloud-sandbox-manager.js';
import { ExecutionTargetRouter } from '../src/execution/execution-target-router.js';
import { InMemoryCloudSandboxDriver } from '../src/execution/memory-sandbox-driver.js';
import { ExecutionTargetError } from '../src/execution/types.js';
import {
  buildBotSystemPrompt,
  computeBotConfigFingerprint,
} from '../src/orchestrator/system-prompt.js';
import { InMemoryBotsRepository } from '../src/repositories/memory-repository.js';
import { WsConnectionRegistry } from '../src/ws/connection.js';
import { MachineCallCoordinator } from '../src/ws/machine-call-coordinator.js';
import { MachineRegistry } from '../src/ws/machine-registry.js';

function makeBot(overrides: Partial<BotDto> = {}): BotDto {
  const now = '2026-01-01T00:00:00.000Z';
  return {
    id: 'bot-1',
    userId: 'user-1',
    name: 'Prime',
    description: 'Default Bot',
    avatar: 'sparkles',
    systemPrompt: 'You are Prime.',
    memoryNotes: '',
    executionEnabled: true,
    webSearchEnabled: true,
    targetPreference: 'auto',
    isDefault: true,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function makeOpenSocket(): WebSocket {
  return {
    OPEN: 1,
    readyState: 1,
    send: vi.fn(),
    close: vi.fn(),
  } as unknown as WebSocket;
}

describe('ExecutionTargetRouter & dynamic system prompt', () => {
  it('returns null when executionEnabled is false', async () => {
    const repository = new InMemoryBotsRepository();
    const registry = new WsConnectionRegistry();
    const driver = new InMemoryCloudSandboxDriver();
    const cloudSandboxManager = new CloudSandboxManager({
      repository,
      driver,
      registry,
    });
    const machineRegistry = new MachineRegistry();
    const machineCallCoordinator = new MachineCallCoordinator({
      repository,
      machineRegistry,
    });
    const router = new ExecutionTargetRouter({
      repository,
      cloudSandboxManager,
      machineRegistry,
      machineCallCoordinator,
      registry,
    });

    const resolved = await router.resolveForTurn({
      userId: 'user-1',
      bot: makeBot({ executionEnabled: false }),
    });
    expect(resolved).toBeNull();
  });

  it('selects most recently active desktop host for auto and falls back to cloud_sandbox when offline', async () => {
    const repository = new InMemoryBotsRepository();
    const { user } = await repository.createUserWithDefaultBot({
      email: 'router@bots.local',
      passwordHash: 'hash',
      displayName: 'Router User',
    });
    const registry = new WsConnectionRegistry();
    const driver = new InMemoryCloudSandboxDriver();
    const cloudSandboxManager = new CloudSandboxManager({
      repository,
      driver,
      registry,
    });
    const machineRegistry = new MachineRegistry();
    const machineCallCoordinator = new MachineCallCoordinator({
      repository,
      machineRegistry,
    });
    const router = new ExecutionTargetRouter({
      repository,
      cloudSandboxManager,
      machineRegistry,
      machineCallCoordinator,
      registry,
    });

    // No machines -> auto falls back to cloud_sandbox
    const autoCloud = await router.resolveForTurn({
      userId: user.id,
      bot: makeBot({ userId: user.id, targetPreference: 'auto' }),
    });
    expect(autoCloud?.kind).toBe('cloud_sandbox');
    expect(autoCloud?.targetKey).toBe('cloud_sandbox');

    // Register two online machines with remoteUseEnabled: true
    await repository.upsertDesktopHost({
      userId: user.id,
      machineId: 'm-older',
      label: 'Older Mac',
      platform: 'darwin',
      arch: 'arm64',
      appVersion: '0.1.0',
    });
    await repository.updateDesktopHostRemoteUse(user.id, 'm-older', true);
    const baseNow = Date.now() + 10_000;
    machineRegistry.register({
      userId: user.id,
      machineId: 'm-older',
      sessionId: 'sess-1',
      connectionId: 'conn-1',
      socket: makeOpenSocket(),
      defaultCwd: '/Users/older',
      now: baseNow + 1_000,
    });

    await repository.upsertDesktopHost({
      userId: user.id,
      machineId: 'm-newer',
      label: 'Newer Mac',
      platform: 'darwin',
      arch: 'arm64',
      appVersion: '0.1.0',
    });
    await repository.updateDesktopHostRemoteUse(user.id, 'm-newer', true);
    machineRegistry.register({
      userId: user.id,
      machineId: 'm-newer',
      sessionId: 'sess-2',
      connectionId: 'conn-2',
      socket: makeOpenSocket(),
      defaultCwd: '/Users/newer',
      now: baseNow + 2_000,
    });

    const autoDesktop = await router.resolveForTurn({
      userId: user.id,
      bot: makeBot({ userId: user.id, targetPreference: 'auto' }),
    });
    expect(autoDesktop?.kind).toBe('desktop_host');
    expect(autoDesktop?.available).toBe(true);
    expect(autoDesktop?.targetKey).toBe(
      JSON.stringify(['desktop_host', 'm-newer', 'darwin', '/Users/newer']),
    );

    // Touch activity on m-older -> next turn selects m-older
    machineRegistry.touchActivity(user.id, 'm-older', baseNow + 5_000);
    const autoSwitched = await router.resolveForTurn({
      userId: user.id,
      bot: makeBot({ userId: user.id, targetPreference: 'auto' }),
    });
    expect(autoSwitched?.targetKey).toBe(
      JSON.stringify(['desktop_host', 'm-older', 'darwin', '/Users/older']),
    );

    // cloud_only always picks cloud_sandbox even when desktop hosts are online
    const cloudOnly = await router.resolveForTurn({
      userId: user.id,
      bot: makeBot({ userId: user.id, targetPreference: 'cloud_only' }),
    });
    expect(cloudOnly?.kind).toBe('cloud_sandbox');
    expect(cloudOnly?.targetKey).toBe('cloud_sandbox');
  });

  it('prefer_desktop returns unavailable ExecutionTarget without touching CloudSandboxManager', async () => {
    const repository = new InMemoryBotsRepository();
    const { user } = await repository.createUserWithDefaultBot({
      email: 'prefer@bots.local',
      passwordHash: 'hash',
      displayName: 'Prefer User',
    });
    const registry = new WsConnectionRegistry();
    const driver = new InMemoryCloudSandboxDriver();
    const cloudSandboxManager = new CloudSandboxManager({
      repository,
      driver,
      registry,
    });
    const machineRegistry = new MachineRegistry();
    const machineCallCoordinator = new MachineCallCoordinator({
      repository,
      machineRegistry,
    });
    const router = new ExecutionTargetRouter({
      repository,
      cloudSandboxManager,
      machineRegistry,
      machineCallCoordinator,
      registry,
    });

    // Offline case
    const offlineResolved = await router.resolveForTurn({
      userId: user.id,
      bot: makeBot({ userId: user.id, targetPreference: 'prefer_desktop' }),
    });
    expect(offlineResolved?.kind).toBe('desktop_host');
    expect(offlineResolved?.available).toBe(false);
    expect(offlineResolved?.targetKey).toBe('desktop_host:unavailable:offline');
    await expect(
      offlineResolved!.target.listDirectory({}),
    ).rejects.toMatchObject({
      code: 'SANDBOX_UNAVAILABLE',
    } satisfies Partial<ExecutionTargetError>);
    expect(driver.createdCount).toBe(0);

    // Online but remoteUseEnabled: false
    await repository.upsertDesktopHost({
      userId: user.id,
      machineId: 'm-disabled',
      label: 'Locked Mac',
      platform: 'darwin',
      arch: 'arm64',
      appVersion: '0.1.0',
    });
    await repository.updateDesktopHostRemoteUse(user.id, 'm-disabled', false);
    machineRegistry.register({
      userId: user.id,
      machineId: 'm-disabled',
      sessionId: 'sess-1',
      connectionId: 'conn-1',
      socket: makeOpenSocket(),
      defaultCwd: '/Users/locked',
    });

    const disabledResolved = await router.resolveForTurn({
      userId: user.id,
      bot: makeBot({ userId: user.id, targetPreference: 'prefer_desktop' }),
    });
    expect(disabledResolved?.kind).toBe('desktop_host');
    expect(disabledResolved?.available).toBe(false);
    expect(disabledResolved?.targetKey).toBe(
      'desktop_host:unavailable:remote_use_disabled',
    );
    await expect(
      disabledResolved!.target.shell({ command: 'pwd' }),
    ).rejects.toThrow(/Allow Remote Use/i);
    expect(driver.createdCount).toBe(0);
  });

  it('builds dynamic # Execution Workspace prompt and distinct fingerprints per resolvedTargetKey', () => {
    const bot = makeBot({ id: 'bot-42' });

    const cloudFingerprint = computeBotConfigFingerprint(bot, 'cloud_sandbox');
    const desktopFingerprint = computeBotConfigFingerprint(
      bot,
      'desktop_host:m-1:darwin:/Users/alice',
    );
    expect(cloudFingerprint).not.toBe(desktopFingerprint);

    const cloudPrompt = buildBotSystemPrompt(bot);
    expect(cloudPrompt).toContain('# Execution Workspace (Personal Cloud Sandbox)');
    expect(cloudPrompt).toContain('/home/user/workspace/bots/bot-42');

    const desktopPrompt = buildBotSystemPrompt(bot, {
      workspaceContext: {
        kind: 'desktop_host',
        available: true,
        label: 'MacBook Pro',
        platform: 'darwin',
        arch: 'arm64',
        defaultCwd: '/Users/alice',
      },
    });
    expect(desktopPrompt).toContain('# Execution Workspace (Desktop Host)');
    expect(desktopPrompt).toContain('MacBook Pro');
    expect(desktopPrompt).toContain('darwin');
    expect(desktopPrompt).toContain('/Users/alice');
    expect(desktopPrompt).not.toContain('Personal Cloud Sandbox');

    const unavailablePrompt = buildBotSystemPrompt(bot, {
      workspaceContext: {
        kind: 'desktop_host',
        available: false,
        reason: 'offline',
      },
    });
    expect(unavailablePrompt).toContain(
      '# Execution Workspace (Desktop Host — Unavailable)',
    );
    expect(unavailablePrompt).toContain('prefer_desktop');
  });
});
