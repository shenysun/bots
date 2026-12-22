import { afterEach, describe, expect, it, vi } from 'vitest';
import type { GroupResponderRouter } from '../src/orchestrator/group-router.js';
import { waitFor } from './support/async.js';
import {
  messagesOf,
  runOf,
  settledAs,
  startChatRig,
  type ChatRig,
} from './support/chat-rig.js';

describe('Group Chat Seam (CRUD, Cascade Delete, Routing & Serial Relay)', () => {
  const rigs: ChatRig[] = [];

  afterEach(async () => {
    for (const rig of rigs) {
      await rig.close();
    }
    rigs.length = 0;
  });

  it('creates, updates, broadcasts across devices, and cascades bot deletion to group membership and empty-group soft delete', async () => {
    const rig = await startChatRig();
    rigs.push(rig);

    const { bot: coder } = await rig.repository.createDerivedBot({
      userId: rig.userId,
      name: 'Coder',
      description: 'TypeScript engineer',
      avatar: 'code',
      systemPrompt: 'You are Coder.',
    });
    const { bot: muse } = await rig.repository.createDerivedBot({
      userId: rig.userId,
      name: 'Muse',
      description: 'UI designer',
      avatar: 'sparkles',
      systemPrompt: 'You are Muse.',
    });

    const second = await rig.openDevice();

    // Create group from first device -> broadcasted to second device
    const created = await rig.first.client.createGroup({
      name: 'Product Squad',
      description: 'Design & Engineering',
      memberBotIds: [coder.id, muse.id],
    });
    expect(created.memberBotIds).toEqual([coder.id, muse.id]);

    await waitFor(() =>
      second.client.getState().groups.some((g) => g.id === created.id),
    );

    // Update group -> broadcasted to second device
    const updated = await rig.first.client.updateGroup({
      groupId: created.id,
      name: 'Core Squad',
      memberBotIds: [coder.id, muse.id],
    });
    expect(updated.name).toBe('Core Squad');
    await waitFor(
      () =>
        second.client.getState().groups.find((g) => g.id === created.id)?.name ===
        'Core Squad',
    );

    // Deleting Coder removes Coder from group and keeps Muse
    await rig.repository.deleteBot(coder.id, rig.userId);
    const firstCascade = await rig.repository.removeBotFromGroups(
      coder.id,
      rig.userId,
    );
    expect(firstCascade.updatedGroups).toHaveLength(1);
    expect(firstCascade.updatedGroups[0]?.memberBotIds).toEqual([muse.id]);
    expect(firstCascade.deletedGroupIds).toEqual([]);

    // Deleting Muse leaves 0 members -> group is automatically soft-deleted
    await rig.repository.deleteBot(muse.id, rig.userId);
    const secondCascade = await rig.repository.removeBotFromGroups(
      muse.id,
      rig.userId,
    );
    expect(secondCascade.updatedGroups).toEqual([]);
    expect(secondCascade.deletedGroupIds).toEqual([created.id]);
    expect(
      await rig.repository.findGroupByIdForUser(created.id, rig.userId),
    ).toBeNull();

    // Explicit groups.delete RPC broadcasts groups.deleted to all devices
    const soloGroup = await rig.first.client.createGroup({
      name: 'Solo Room',
      memberBotIds: [rig.botId],
    });
    await waitFor(() =>
      second.client.getState().groups.some((g) => g.id === soloGroup.id),
    );
    await rig.first.client.deleteGroup(soloGroup.id);
    await waitFor(
      () =>
        !second.client.getState().groups.some((g) => g.id === soloGroup.id),
    );
  });

  it('relays serially for explicit @mentions, routes via GroupResponderRouter when unmentioned, and never pollutes DM sdkSessionId', async () => {
    const selectResponders = vi.fn<GroupResponderRouter['selectResponders']>(
      async () => [coderId],
    );
    let coderId = '';
    let museId = '';

    const rig = await startChatRig({
      groupResponderRouter: { selectResponders },
      seed: async ({ repository, userId }) => {
        const { bot: coder } = await repository.createDerivedBot({
          userId,
          name: 'Coder',
          description: 'Backend TypeScript specialist',
          avatar: 'code',
          systemPrompt: 'You are Coder.',
        });
        const { bot: muse } = await repository.createDerivedBot({
          userId,
          name: 'Muse',
          description: 'Visual UI designer',
          avatar: 'sparkles',
          systemPrompt: 'You are Muse.',
        });
        coderId = coder.id;
        museId = muse.id;
      },
    });
    rigs.push(rig);

    const group = await rig.first.client.createGroup({
      name: 'Build Team',
      description: 'Full-stack collaboration',
      memberBotIds: [rig.botId, coderId, museId],
    });
    await rig.first.client.selectSession(group.id);

    // 1. Explicit @mentions: bypasses router, runs Coder then Muse serially
    const sendPromise = rig.first.client.ws.call('chat.send', {
      sessionId: group.id,
      content: 'Review the API and UI',
      mentionBotIds: [coderId, museId],
    });

    await waitFor(() => rig.runner.turns.length === 1);
    const turn1 = rig.runner.turns[0]!;
    expect(turn1.request.bot.id).toBe(coderId);
    expect(turn1.request.resumeSessionId).toBeNull();
    turn1.bindSession('group-ephemeral-coder-1');
    turn1.text('API contract looks solid.');
    turn1.complete();

    // Second relay turn starts after first finishes, and sees first bot's reply in prompt
    await waitFor(() => rig.runner.turns.length === 2);
    const turn2 = rig.runner.turns[1]!;
    expect(turn2.request.bot.id).toBe(museId);
    expect(turn2.request.userMessage).toContain('API contract looks solid.');
    turn2.bindSession('group-ephemeral-muse-1');
    turn2.text('UI layout pairs nicely with that API.');
    turn2.complete();

    const { runId } = await sendPromise;
    await settledAs(rig, runId, 'completed');
    expect(selectResponders).not.toHaveBeenCalled();

    // Client message history has user prompt + Coder reply + Muse reply with senderBotId
    await waitFor(() => messagesOf(rig.first.client, group.id).length === 3);
    const groupMsgs = messagesOf(rig.first.client, group.id);
    expect(groupMsgs[0]?.role).toBe('user');
    expect(groupMsgs[1]?.role).toBe('assistant');
    expect(groupMsgs[1]?.senderBotId).toBe(coderId);
    expect(groupMsgs[1]?.content).toBe('API contract looks solid.');
    expect(groupMsgs[2]?.role).toBe('assistant');
    expect(groupMsgs[2]?.senderBotId).toBe(museId);
    expect(groupMsgs[2]?.content).toBe('UI layout pairs nicely with that API.');

    // Individual Bots' DM sdkSessionId MUST remain untouched (null)
    const coderBot = await rig.repository.findBotRecordByIdForUser(coderId, rig.userId);
    const museBot = await rig.repository.findBotRecordByIdForUser(museId, rig.userId);
    expect(coderBot?.sdkSessionId).toBeNull();
    expect(museBot?.sdkSessionId).toBeNull();

    // 2. Unmentioned message -> invokes GroupResponderRouter
    const sendPromise2 = rig.first.client.ws.call('chat.send', {
      sessionId: group.id,
      content: 'What about SQL indexes?',
    });
    await waitFor(() => rig.runner.turns.length === 3);
    expect(selectResponders).toHaveBeenCalledTimes(1);
    const turn3 = rig.runner.turns[2]!;
    expect(turn3.request.bot.id).toBe(coderId);
    turn3.bindSession('group-ephemeral-coder-2');
    turn3.text('Add a composite index on (user_id, deleted_at).');
    turn3.complete();

    const { runId: runId2 } = await sendPromise2;
    await settledAs(rig, runId2, 'completed');
    await waitFor(() => messagesOf(rig.first.client, group.id).length === 5);

    // 3. Stopping mid-relay cancels current turn and skips remaining bots
    const sendPromise3 = rig.first.client.ws.call('chat.send', {
      sessionId: group.id,
      content: 'Everyone brainstorm',
      mentionAll: true,
    });
    await waitFor(() => rig.runner.turns.length === 4);
    const turn4 = rig.runner.turns[3]!;
    turn4.bindSession('group-ephemeral-stop-1');
    turn4.text('Partial thought...');
    await waitFor(() =>
      Boolean(runOf(rig.first.client, group.id)?.content.includes('Partial thought')),
    );

    const { runId: runId3 } = await sendPromise3;
    await rig.first.client.stopRun(group.id);
    await settledAs(rig, runId3, 'cancelled');
    // Only turn 4 ran; remaining bots in @all were NOT started
    expect(rig.runner.turns.length).toBe(4);
  });

  it('auto-routes via direct Anthropic HTTP API using app config credentials, fast router model, and mounted connector names', async () => {
    let docsBotId = '';
    const fetchCalls: Array<{ url: string; headers: Headers; body: string }> = [];
    const groupRouterFetchFn: typeof globalThis.fetch = async (input, init) => {
      fetchCalls.push({
        url: String(input),
        headers: new Headers(init?.headers),
        body: String(init?.body ?? ''),
      });
      return new Response(
        JSON.stringify({
          content: [{ type: 'text', text: JSON.stringify({ botIds: [docsBotId] }) }],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    };

    const rig = await startChatRig({
      groupRouterFetchFn,
      envOverrides: {
        ANTHROPIC_AUTH_TOKEN: 'seam-auth-token',
        ANTHROPIC_BASE_URL: 'https://anthropic-proxy.local',
        BOTS_GROUP_ROUTER_MODEL: 'claude-haiku-4-5',
      },
      seed: async ({ repository, userId }) => {
        const connector = await repository.createConnector({
          userId,
          name: 'Notion Workspace',
          slug: 'notion',
          transport: 'http',
          url: 'https://mcp.notion.com/mcp',
          encryptedHeaders: '',
          headerKeys: [],
          approvalMode: 'write_only',
          enabled: true,
        });
        const { bot: docsBot } = await repository.createDerivedBot({
          userId,
          name: 'DocsBot',
          description: 'Knowledge base specialist',
          avatar: 'book',
          systemPrompt: 'You manage docs.',
          webSearchEnabled: true,
          targetPreference: 'cloud_only',
        });
        await repository.setBotConnectors(docsBot.id, userId, [connector.id]);
        docsBotId = docsBot.id;
      },
    });
    rigs.push(rig);

    const group = await rig.first.client.createGroup({
      name: 'Ops Group',
      memberBotIds: [rig.botId, docsBotId],
    });
    await rig.first.client.selectSession(group.id);

    const sendPromise = rig.first.client.ws.call('chat.send', {
      sessionId: group.id,
      content: 'Find the onboarding doc in Notion',
    });

    await waitFor(() => rig.runner.turns.length === 1);
    expect(rig.runner.turns[0]?.request.bot.id).toBe(docsBotId);
    rig.runner.turns[0]!.bindSession('group-http-router-1');
    rig.runner.turns[0]!.text('Found the onboarding doc in Notion.');
    rig.runner.turns[0]!.complete();

    const { runId } = await sendPromise;
    await settledAs(rig, runId, 'completed');

    expect(fetchCalls).toHaveLength(1);
    expect(fetchCalls[0]?.url).toBe('https://anthropic-proxy.local/v1/messages');
    expect(fetchCalls[0]?.headers.get('authorization')).toBe('Bearer seam-auth-token');
    const parsedBody = JSON.parse(fetchCalls[0]!.body) as {
      model: string;
      messages: Array<{ content: string }>;
    };
    expect(parsedBody.model).toBe('claude-haiku-4-5');
    expect(parsedBody.messages[0]?.content).toContain('Notion Workspace');
    expect(parsedBody.messages[0]?.content).toContain('web_search');
    expect(parsedBody.messages[0]?.content).toContain('cloud_only');
  });
});
