import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import {
  MachineBridgeClient,
  WsRpcError,
  createBotsClient,
  type BotsClient,
  type MachineToolCallHandler,
} from '@bots/client-core';
import { buildServer, type BotsServerContext } from '../src/app.js';
import { parseServerEnv } from '../src/config/env.js';
import { InMemoryCloudSandboxDriver } from '../src/execution/memory-sandbox-driver.js';
import type { GroupResponderRouter } from '../src/orchestrator/group-router.js';
import { InMemoryBotsRepository } from '../src/repositories/memory-repository.js';
import { waitFor } from './support/async.js';
import {
  ControlledInferenceRunner,
  startedTurn,
} from './support/controlled-inference-runner.js';
import {
  createBearerBridge,
  createMemoryMachineCredentials,
  createNodeMachineWsAdapter,
} from './support/machine-bridge-helpers.js';

function createTestMachineBridge(input: {
  baseUrl: string;
  machineId: string;
  label: string;
  defaultCwd: string;
  token: string;
  toolHandler: MachineToolCallHandler;
}): MachineBridgeClient {
  const { store } = createMemoryMachineCredentials(input.machineId, input.token);
  return new MachineBridgeClient({
    serverBaseUrl: input.baseUrl,
    serverMachineWsUrl: `${input.baseUrl.replace(/^http/, 'ws')}/ws/machine`,
    credentialStore: store,
    appVersion: '0.2.0',
    label: input.label,
    platform: 'darwin',
    arch: 'arm64',
    defaultCwd: input.defaultCwd,
    fetchFn: (url, init) => globalThis.fetch(url, init),
    createWebSocket: (url) => createNodeMachineWsAdapter(url),
    toolHandler: input.toolHandler,
  });
}

describe('Primary Seam: Turn Overrides in Group Relays & Pending Messages', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop();
      if (fn) await fn();
    }
  });

  async function bootServer(options?: {
    groupResponderRouter?: GroupResponderRouter;
  }): Promise<{
    server: BotsServerContext;
    baseUrl: string;
    driver: InMemoryCloudSandboxDriver;
    runner: ControlledInferenceRunner;
  }> {
    const repository = new InMemoryBotsRepository();
    const driver = new InMemoryCloudSandboxDriver();
    const runner = new ControlledInferenceRunner();

    const env = parseServerEnv({
      NODE_ENV: 'test',
      PORT: '0',
      DATABASE_URL: 'mysql://localhost:3306/bots_test',
      SESSION_SECRET: 'group-pending-override-secret-0123456789',
      ANTHROPIC_API_KEY: 'test-key',
      ENABLE_DEV_LOGIN: 'true',
      BOTS_SESSION_LEASE_TTL_MS: '60000',
      BOTS_LLM_MODEL: 'claude-default-4',
      BOTS_LLM_TIER_FAST: 'claude-fast-4',
      BOTS_LLM_TIER_BALANCED: 'claude-balanced-4',
      BOTS_LLM_TIER_DEEP: 'claude-deep-4',
    });

    const server = await buildServer({
      env, repository, sandboxDriver: driver,
      inferenceRunner: runner, groupResponderRouter: options?.groupResponderRouter,
    });
    await server.app.listen({ port: 0, host: '127.0.0.1' });
    const addr = server.app.server.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${addr.port}`;
    cleanups.push(() => server.app.close());
    return { server, baseUrl, driver, runner };
  }

  async function registerClient(baseUrl: string, email: string): Promise<{ client: BotsClient; getToken: () => string }> {
    const { bridge, getStoredToken } = createBearerBridge();
    const client = createBotsClient({ baseUrl, wsUrl: `${baseUrl.replace(/^http/, 'ws')}/ws`, bridge });
    cleanups.push(async () => { client.dispose(); });
    await client.register({ email, password: 'password1234', displayName: 'Group Override Tester' });
    await client.refreshMachines();
    return { client, getToken: () => getStoredToken()! };
  }

  it('propagates turnOverrides.modelTier and turnOverrides.target across all responder steps in a Group relay without mutating Bot rows', async () => {
    const { server, baseUrl, driver, runner } = await bootServer();
    const { client, getToken } = await registerClient(
      baseUrl,
      'group-relay-overrides@bots.local',
    );
    const userId = client.getState().user!.id;

    const hostCalls: string[] = [];
    const bridge = createTestMachineBridge({
      baseUrl,
      machineId: 'mac-group-1',
      label: 'Group Mac',
      defaultCwd: '/Users/group',
      token: getToken(),
      toolHandler: async (tool) => {
        hostCalls.push(tool);
        return { content: 'from-mac' };
      },
    });
    cleanups.push(async () => { bridge.dispose(); });
    bridge.start();
    await waitFor(
      () =>
        client
          .getState()
          .machines.some((m) => m.machineId === 'mac-group-1' && m.online),
    );
    await client.toggleMachineRemoteUse('mac-group-1', true);

    const { bot: botA } = await server.repository.createDerivedBot({
      userId,
      name: 'Alpha',
      systemPrompt: 'Alpha bot',
      executionEnabled: true,
      targetPreference: 'prefer_desktop',
      preferredMachineId: 'mac-group-1',
      modelTier: 'balanced',
    });
    const { bot: botB } = await server.repository.createDerivedBot({
      userId,
      name: 'Beta',
      systemPrompt: 'Beta bot',
      executionEnabled: true,
      targetPreference: 'prefer_desktop',
      preferredMachineId: 'mac-group-1',
      modelTier: 'deep',
    });
    const group = await server.repository.createGroup({
      userId,
      name: 'Ops Squad',
      memberBotIds: [botA.id, botB.id],
    });
    await client.refreshGroups();

    await client.sendMessage(group.id, 'check both environments', {
      mentionAll: true,
      turnOverrides: {
        modelTier: 'fast',
        target: { targetPreference: 'cloud_only' },
      },
    });

    const step0 = await startedTurn(runner, 0);
    expect(step0.request.bot.id).toBe(botA.id);
    expect(step0.request.model).toBe('claude-fast-4');
    expect(step0.request.systemPrompt).toContain(
      '# Execution Workspace (Personal Cloud Sandbox)',
    );
    expect(step0.request.systemPrompt.split('# Runtime Context')[1]).toContain(
      'cloud_only',
    );
    const listA = await step0.request.computerTools.invoke('list_machines', {});
    expect(listA.ok).toBe(true);
    expect((listA.data as { targetPreference: string }).targetPreference).toBe(
      'cloud_only',
    );
    const readA = await step0.request.computerTools.invoke('read_file', {
      path: 'README.md',
    });
    expect(readA.ok).toBe(false);
    expect(readA.message).toContain('/home/user/workspace/bots/');
    step0.bindSession('sdk-group-step-0');
    step0.text('Alpha done');
    step0.complete();

    const step1 = await startedTurn(runner, 1);
    expect(step1.request.bot.id).toBe(botB.id);
    expect(step1.request.model).toBe('claude-fast-4');
    expect(step1.request.systemPrompt).toContain(
      '# Execution Workspace (Personal Cloud Sandbox)',
    );
    expect(step1.request.systemPrompt.split('# Runtime Context')[1]).toContain(
      'cloud_only',
    );
    const listB = await step1.request.computerTools.invoke('list_machines', {});
    expect(listB.ok).toBe(true);
    expect((listB.data as { targetPreference: string }).targetPreference).toBe(
      'cloud_only',
    );
    const readB = await step1.request.computerTools.invoke('read_file', {
      path: 'README.md',
    });
    expect(readB.ok).toBe(false);
    expect(readB.message).toContain('/home/user/workspace/bots/');
    step1.bindSession('sdk-group-step-1');
    step1.text('Beta done');
    step1.complete();

    await waitFor(
      () => client.getState().activeRunBySessionId[group.id] === undefined,
    );
    expect(hostCalls).toEqual([]);
    expect(driver.createdCount).toBe(1);

    // Persisted Bot rows remain unchanged
    expect(
      (await server.repository.findBotByIdForUser(botA.id, userId)),
    ).toMatchObject({
      modelTier: 'balanced',
      targetPreference: 'prefer_desktop',
      preferredMachineId: 'mac-group-1',
    });
    expect(
      (await server.repository.findBotByIdForUser(botB.id, userId)),
    ).toMatchObject({
      modelTier: 'deep',
      targetPreference: 'prefer_desktop',
      preferredMachineId: 'mac-group-1',
    });
  });

  it('narrows Group /skill auto-routing to mounted members and rejects explicit mentionBotIds, inline @BotName, and mentionAll before unarchiving when any addressed member lacks the Skill', async () => {
    const routerSeenMemberIds: string[][] = [];
    let routerReturnIds: readonly string[] = [];
    const router: GroupResponderRouter = {
      async selectResponders(input) {
        routerSeenMemberIds.push(input.members.map((m) => m.id));
        return routerReturnIds;
      },
    };
    const { server, baseUrl, runner } = await bootServer({
      groupResponderRouter: router,
    });
    const { client } = await registerClient(
      baseUrl,
      'group-skill-routing@bots.local',
    );
    const userId = client.getState().user!.id;

    const { bot: botA } = await server.repository.createDerivedBot({
      userId, name: 'ReleaseA', systemPrompt: 'Release A',
    });
    const { bot: botB } = await server.repository.createDerivedBot({
      userId, name: 'ReleaseB', systemPrompt: 'Release B',
    });
    const { bot: botC } = await server.repository.createDerivedBot({
      userId, name: 'GeneralC', systemPrompt: 'General C',
    });
    const skill = await server.repository.createSkill({
      userId, name: 'Release Checklist', slug: 'release-checklist',
      description: 'Verify preflight checks',
      content: '# Release Checklist\nDO_NOT_INLINE_GROUP_SKILL',
      mountBotIds: [botA.id, botB.id],
    });
    const group = await server.repository.createGroup({
      userId, name: 'Release Room', memberBotIds: [botC.id, botA.id, botB.id],
    });
    await client.refreshGroups();

    // First make GeneralC (unmounted) the most recent speaker in the Group
    await client.sendMessage(group.id, 'warm up', { mentionBotIds: [botC.id] });
    const warmup = await startedTurn(runner, 0);
    expect(warmup.request.bot.id).toBe(botC.id);
    warmup.bindSession('sdk-warmup');
    warmup.text('GeneralC spoke last');
    warmup.complete();
    await waitFor(
      () => client.getState().activeRunBySessionId[group.id] === undefined,
    );

    // 1. Auto-routing with /skill narrows candidates to [botA, botB];
    //    even if router returns GeneralC (invalid) or empty, fallback picks botA (never GeneralC)
    routerReturnIds = [botC.id];
    await client.sendMessage(group.id, 'run release checks', {
      turnOverrides: { skillSlug: skill.slug },
    });
    const autoTurn = await startedTurn(runner, 1);
    expect(routerSeenMemberIds).toEqual([[botA.id, botB.id]]);
    expect(autoTurn.request.bot.id).toBe(botA.id);
    expect(autoTurn.request.mountedSkillSlugs).toEqual(['release-checklist']);
    expect(autoTurn.request.systemPrompt.split('# Runtime Context')[1]).toContain(
      'release-checklist',
    );
    expect(autoTurn.request.systemPrompt).not.toContain('DO_NOT_INLINE_GROUP_SKILL');
    autoTurn.bindSession('sdk-auto-skill');
    autoTurn.text('ReleaseA checked');
    autoTurn.complete();
    await waitFor(
      () => client.getState().activeRunBySessionId[group.id] === undefined,
    );

    // 2. Explicit mentionBotIds targeting both mounted members carries /skill directive to both steps
    await client.sendMessage(group.id, 'double check', {
      mentionBotIds: [botA.id, botB.id],
      turnOverrides: { skillSlug: skill.slug },
    });
    const pair0 = await startedTurn(runner, 2);
    expect(pair0.request.bot.id).toBe(botA.id);
    expect(pair0.request.systemPrompt.split('# Runtime Context')[1]).toContain(
      'release-checklist',
    );
    pair0.bindSession('sdk-pair-0');
    pair0.text('A ok');
    pair0.complete();

    const pair1 = await startedTurn(runner, 3);
    expect(pair1.request.bot.id).toBe(botB.id);
    expect(pair1.request.systemPrompt.split('# Runtime Context')[1]).toContain(
      'release-checklist',
    );
    pair1.bindSession('sdk-pair-1');
    pair1.text('B ok');
    pair1.complete();
    await waitFor(
      () => client.getState().activeRunBySessionId[group.id] === undefined,
    );

    // 3. Archive the Group and verify explicit mentionBotIds, inline @GeneralC, and mentionAll
    //    all reject with VALIDATION_ERROR BEFORE unarchiving when an addressed member lacks the Skill
    await server.repository.setGroupArchived(group.id, userId, true);
    const invalidCalls: Array<() => Promise<void>> = [
      () =>
        client.sendMessage(group.id, 'check this', {
          mentionBotIds: [botA.id, botC.id],
          turnOverrides: { skillSlug: skill.slug },
        }),
      () =>
        client.sendMessage(group.id, '@GeneralC please run checklist', {
          turnOverrides: { skillSlug: skill.slug },
        }),
      () =>
        client.sendMessage(group.id, 'everyone run checklist', {
          mentionAll: true,
          turnOverrides: { skillSlug: skill.slug },
        }),
    ];
    for (const invoke of invalidCalls) {
      let caught: unknown = null;
      try {
        await invoke();
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(WsRpcError);
      expect((caught as WsRpcError).code).toBe('VALIDATION_ERROR');
      expect(
        (await server.repository.findGroupByIdForUser(group.id, userId))
          ?.archivedAt,
      ).not.toBeNull();
    }
    expect(runner.turns).toHaveLength(4);
  });

  it('preserves turnOverrides on queued pending messages across auto-drain and interruptAndSend', async () => {
    const { server, baseUrl, runner } = await bootServer();
    const { client } = await registerClient(
      baseUrl,
      'pending-preserve-overrides@bots.local',
    );
    const userId = client.getState().user!.id;
    const botId = client.getState().selectedSessionId!;
    await server.repository.updateBot(botId, userId, { modelTier: 'balanced' });
    const skill = await server.repository.createSkill({
      userId,
      name: 'Release Checklist',
      slug: 'release-checklist',
      description: 'Verify preflight checks',
      content: '# Release Checklist',
      mountBotIds: [botId],
    });

    // 1. Start turn 1 (active), then queue turn 2 with full turnOverrides
    await client.sendMessage(botId, 'turn 1 active');
    const turn1 = await startedTurn(runner, 0);
    expect(turn1.request.model).toBe('claude-balanced-4');
    turn1.bindSession('sdk-pending-1');

    const queuedOverrides = {
      modelTier: 'deep' as const,
      target: { targetPreference: 'cloud_only' as const },
      skillSlug: skill.slug,
    };
    await client.sendMessage(botId, 'turn 2 queued', {
      turnOverrides: queuedOverrides,
    });
    await waitFor(
      () => client.getState().pendingMessageBySessionId[botId] !== undefined,
    );
    expect(
      client.getState().pendingMessageBySessionId[botId]?.turnOverrides,
    ).toEqual(queuedOverrides);

    // Complete turn 1 -> auto-drain dispatches turn 2 with all overrides intact
    turn1.text('turn 1 done');
    turn1.complete();

    const turn2 = await startedTurn(runner, 1);
    expect(turn2.request.userMessage).toBe('turn 2 queued');
    expect(turn2.request.model).toBe('claude-deep-4');
    expect(turn2.request.systemPrompt).toContain(
      '# Execution Workspace (Personal Cloud Sandbox)',
    );
    expect(turn2.request.systemPrompt.split('# Runtime Context')[1]).toContain(
      'release-checklist',
    );

    // 2. While turn 2 is active, queue turn 3 with modelTier: 'fast' and interruptAndSend
    await client.sendMessage(botId, 'turn 3 interrupt', {
      turnOverrides: { modelTier: 'fast' },
    });
    await waitFor(
      () =>
        client.getState().pendingMessageBySessionId[botId]?.content ===
        'turn 3 interrupt',
    );
    expect(
      client.getState().pendingMessageBySessionId[botId]?.turnOverrides,
    ).toEqual({ modelTier: 'fast' });

    await client.interruptAndSendPending(botId);
    const turn3 = await startedTurn(runner, 2);
    expect(turn2.request.signal?.aborted).toBe(true);
    expect(turn3.request.userMessage).toBe('turn 3 interrupt');
    expect(turn3.request.model).toBe('claude-fast-4');
    turn3.bindSession('sdk-pending-1');
    turn3.text('turn 3 done');
    turn3.complete();
    await waitFor(
      () => client.getState().activeRunBySessionId[botId] === undefined,
    );
  });

  it('validates stale pending messages (unmounted Skill or removed Desktop Host) before aborting on interruptAndSend and surfaces auto-drain errors in chatErrorBySessionId', async () => {
    const { server, baseUrl, runner } = await bootServer();
    const { client, getToken } = await registerClient(
      baseUrl,
      'stale-pending-overrides@bots.local',
    );
    const userId = client.getState().user!.id;
    const botId = client.getState().selectedSessionId!;

    const skill = await server.repository.createSkill({
      userId,
      name: 'Release Checklist',
      slug: 'release-checklist',
      description: 'Verify preflight checks',
      content: '# Release Checklist',
      mountBotIds: [botId],
    });

    // Case A: Skill unmounted mid-run
    await client.sendMessage(botId, 'active turn A');
    const turnA = await startedTurn(runner, 0);
    turnA.bindSession('sdk-stale-a');

    await client.sendMessage(botId, 'pending skill turn', {
      turnOverrides: { skillSlug: skill.slug },
    });
    await waitFor(
      () => client.getState().pendingMessageBySessionId[botId] !== undefined,
    );

    // Unmount the skill while turnA is still running
    await server.repository.setBotSkills(botId, userId, []);

    // interruptAndSend MUST fail with VALIDATION_ERROR BEFORE aborting turnA or clearing pending slot
    let interruptSkillErr: unknown = null;
    try {
      await client.interruptAndSendPending(botId);
    } catch (err) {
      interruptSkillErr = err;
    }
    expect(interruptSkillErr).toBeInstanceOf(WsRpcError);
    expect((interruptSkillErr as WsRpcError).code).toBe('VALIDATION_ERROR');
    expect(turnA.request.signal?.aborted).toBe(false);
    expect(client.getState().activeRunBySessionId[botId]).toBeDefined();
    expect(client.getState().pendingMessageBySessionId[botId]?.content).toBe(
      'pending skill turn',
    );

    // Completing turnA triggers auto-drain -> clears stale pending message and surfaces error
    turnA.text('turn A finished');
    turnA.complete();
    await waitFor(
      () =>
        client.getState().activeRunBySessionId[botId] === undefined &&
        client.getState().pendingMessageBySessionId[botId] === undefined &&
        Boolean(client.getState().chatErrorBySessionId[botId]),
    );
    expect(client.getState().chatErrorBySessionId[botId]).toContain(
      'release-checklist',
    );
    expect(runner.turns).toHaveLength(1);

    // Case B: Desktop Host removed mid-run
    const bridge = createTestMachineBridge({
      baseUrl,
      machineId: 'mac-ephemeral',
      label: 'Temp Mac',
      defaultCwd: '/Users/temp',
      token: getToken(),
      toolHandler: async () => ({}),
    });
    cleanups.push(async () => { bridge.dispose(); });
    bridge.start();
    await waitFor(() =>
      client
        .getState()
        .machines.some((m) => m.machineId === 'mac-ephemeral' && m.online),
    );
    await client.toggleMachineRemoteUse('mac-ephemeral', true);

    await client.sendMessage(botId, 'active turn B');
    const turnB = await startedTurn(runner, 1);
    turnB.bindSession('sdk-stale-a');

    await client.sendMessage(botId, 'pending machine turn', {
      turnOverrides: {
        target: {
          targetPreference: 'prefer_desktop',
          preferredMachineId: 'mac-ephemeral',
        },
      },
    });
    await waitFor(
      () =>
        client.getState().pendingMessageBySessionId[botId]?.content ===
        'pending machine turn',
    );

    // Remove the Desktop Host while turnB is still running
    await client.removeMachine('mac-ephemeral');
    bridge.dispose();

    // interruptAndSend MUST fail with VALIDATION_ERROR without aborting turnB or clearing pending slot
    let interruptHostErr: unknown = null;
    try {
      await client.interruptAndSendPending(botId);
    } catch (err) {
      interruptHostErr = err;
    }
    expect(interruptHostErr).toBeInstanceOf(WsRpcError);
    expect((interruptHostErr as WsRpcError).code).toBe('VALIDATION_ERROR');
    expect(turnB.request.signal?.aborted).toBe(false);
    expect(client.getState().pendingMessageBySessionId[botId]?.content).toBe(
      'pending machine turn',
    );

    // Completing turnB triggers auto-drain -> clears stale pending message and surfaces error
    turnB.text('turn B finished');
    turnB.complete();
    await waitFor(
      () =>
        client.getState().activeRunBySessionId[botId] === undefined &&
        client.getState().pendingMessageBySessionId[botId] === undefined &&
        (client.getState().chatErrorBySessionId[botId] ?? '').includes(
          'mac-ephemeral',
        ),
    );
    expect(runner.turns).toHaveLength(2);
  });
});
