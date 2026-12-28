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
    skillIds: [],
    secretIds: [],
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
    expect(cloudPrompt).toContain('browser_navigate');
    expect(cloudPrompt).toContain('browser_act');
    expect(cloudPrompt).toMatch(/plaintext password/i);
    expect(cloudPrompt).not.toContain('delete_path');

    const explicitCloudPrompt = buildBotSystemPrompt(bot, {
      workspaceContext: { kind: 'cloud_sandbox', botId: 'bot-42' },
    });
    expect(explicitCloudPrompt).not.toContain('delete_path');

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
    expect(desktopPrompt).toContain('`delete_path`');
    expect(desktopPrompt).toMatch(/OS Trash/i);
    expect(desktopPrompt).toMatch(/permanent:\s*true/i);
    expect(desktopPrompt).toMatch(/instead of `shell`/i);
    expect(desktopPrompt).toContain('browser_navigate');
    expect(desktopPrompt).toContain('browser_snapshot');
    expect(desktopPrompt).toContain('browser_screenshot');
    expect(desktopPrompt).toContain('browser_act');
    expect(desktopPrompt).toMatch(/plaintext password/i);
    expect(desktopPrompt).toMatch(/2FA|CAPTCHA/i);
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
    expect(unavailablePrompt).toContain('browser_navigate');
    expect(unavailablePrompt).toContain('`delete_path`');
  });

  it('honors bot.preferredMachineId at turn start before falling back to most recent online desktop host or cloud', async () => {
    const repository = new InMemoryBotsRepository();
    const { user, defaultBot } = await repository.createUserWithDefaultBot({
      email: 'preferred-router@bots.local',
      passwordHash: 'hash',
      displayName: 'Preferred Router User',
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

    await repository.upsertDesktopHost({
      userId: user.id,
      machineId: 'm-studio',
      label: 'Studio Mac',
      platform: 'darwin',
      arch: 'arm64',
      appVersion: '0.1.0',
    });
    await repository.updateDesktopHostRemoteUse(user.id, 'm-studio', true);

    await repository.upsertDesktopHost({
      userId: user.id,
      machineId: 'm-laptop',
      label: 'Travel Laptop',
      platform: 'darwin',
      arch: 'arm64',
      appVersion: '0.1.0',
    });
    await repository.updateDesktopHostRemoteUse(user.id, 'm-laptop', true);

    const baseNow = Date.now() + 20_000;
    machineRegistry.register({
      userId: user.id,
      machineId: 'm-studio',
      sessionId: 'sess-1',
      connectionId: 'conn-1',
      socket: makeOpenSocket(),
      defaultCwd: '/Users/studio',
      now: baseNow + 1_000,
    });
    machineRegistry.register({
      userId: user.id,
      machineId: 'm-laptop',
      sessionId: 'sess-2',
      connectionId: 'conn-2',
      socket: makeOpenSocket(),
      defaultCwd: '/Users/laptop',
      now: baseNow + 5_000,
    });

    // Without preferredMachineId, newer m-laptop is selected.
    const defaultResolved = await router.resolveForTurn({
      userId: user.id,
      bot: makeBot({ userId: user.id, targetPreference: 'auto' }),
    });
    expect(defaultResolved?.machineId).toBe('m-laptop');

    // With preferredMachineId = 'm-studio', m-studio wins even though m-laptop is more recent.
    const preferredBot = (await repository.updateBot(defaultBot.id, user.id, {
      preferredMachineId: 'm-studio',
    }))!;
    const preferredResolved = await router.resolveForTurn({
      userId: user.id,
      bot: preferredBot,
    });
    expect(preferredResolved?.kind).toBe('desktop_host');
    expect(preferredResolved?.machineId).toBe('m-studio');
    expect(preferredResolved?.machineLabel).toBe('Studio Mac');

    // getStatusForUser also honors preferredMachineId for that Bot
    const statusForBot = await router.getStatusForUser(user.id, preferredBot.id);
    expect(statusForBot.status).toEqual({
      kind: 'desktop_host',
      status: 'connected',
      label: 'Desktop Host (Studio Mac)',
    });

    // If preferred machine has remoteUseEnabled=false, fall back to m-laptop
    await repository.updateDesktopHostRemoteUse(user.id, 'm-studio', false);
    const fallbackResolved = await router.resolveForTurn({
      userId: user.id,
      bot: preferredBot,
    });
    expect(fallbackResolved?.kind).toBe('desktop_host');
    expect(fallbackResolved?.machineId).toBe('m-laptop');

    // cloud_only ignores preferredMachineId
    const cloudOnlyResolved = await router.resolveForTurn({
      userId: user.id,
      bot: { ...preferredBot, targetPreference: 'cloud_only' },
    });
    expect(cloudOnlyResolved?.kind).toBe('cloud_sandbox');

    // Fingerprint changes when preferredMachineId changes
    const fpA = computeBotConfigFingerprint(
      makeBot({ preferredMachineId: 'm-studio' }),
    );
    const fpB = computeBotConfigFingerprint(
      makeBot({ preferredMachineId: 'm-laptop' }),
    );
    expect(fpA).not.toBe(fpB);
  });
});
