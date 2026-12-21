import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import sharp from 'sharp';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createBotsClient,
  WsRpcError,
  type BotsClient,
} from '@bots/client-core';
import { buildServer, type BotsServerContext } from '../src/app.js';
import { MemoryAttachmentStorage } from '../src/attachments/memory-storage.js';
import { parseServerEnv } from '../src/config/env.js';
import type { GroupResponderRouter } from '../src/orchestrator/group-router.js';
import type {
  InferenceRunRequest,
  InferenceRunner,
  InferenceStreamEvent,
} from '../src/orchestrator/types.js';
import { InMemoryBotsRepository } from '../src/repositories/memory-repository.js';
import { waitFor } from './support/async.js';
import { createNodePlatformBridge } from './support/node-platform-bridge.js';

class RecordingGroupMultimodalRunner implements InferenceRunner {
  readonly requests: InferenceRunRequest[] = [];

  async *runTurn(
    request: InferenceRunRequest,
  ): AsyncIterable<InferenceStreamEvent> {
    this.requests.push(request);
    const sessionId = request.resumeSessionId ?? `sdk-sess-${randomUUID()}`;
    yield { type: 'session_id', sessionId };

    const replyText = `[${request.bot.name}] saw ${request.userContentBlocks?.length ?? 0} block(s)`;
    yield { type: 'text_delta', delta: replyText };

    yield {
      type: 'completed',
      message: {
        id: `a-${randomUUID()}`,
        role: 'assistant',
        content: replyText,
        createdAt: new Date().toISOString(),
      },
    };
  }
}

async function createValidPng(width = 32, height = 32): Promise<Buffer> {
  return sharp({
    create: {
      width,
      height,
      channels: 4,
      background: { r: 60, g: 120, b: 220, alpha: 1 },
    },
  })
    .png()
    .toBuffer();
}

describe('Primary Seam: Group Multimodal Routing/Relay & Attachment Lifecycle Cleanup', () => {
  const cleanupClients: BotsClient[] = [];
  let serverCtx: BotsServerContext | null = null;

  afterEach(async () => {
    for (const c of cleanupClients) {
      c.dispose();
    }
    cleanupClients.length = 0;
    if (serverCtx) {
      await serverCtx.app.close();
      serverCtx = null;
    }
  });

  async function startServer(options?: {
    groupResponderRouter?: GroupResponderRouter;
    attachmentNowMs?: () => number;
    envOverrides?: Record<string, string>;
  }) {
    const repository = new InMemoryBotsRepository();
    const attachmentStorage = new MemoryAttachmentStorage({
      publicBaseUrl: 'http://127.0.0.1:0',
      signingSecret: 'test-session-secret-0123456789abcdef',
      nowMs: options?.attachmentNowMs,
    });
    const runner = new RecordingGroupMultimodalRunner();
    const env = parseServerEnv({
      NODE_ENV: 'test',
      HOST: '127.0.0.1',
      PORT: '0',
      SESSION_SECRET: 'test-session-secret-0123456789abcdef',
      BOTS_LLM_MODEL: 'claude-sonnet-4-5',
      ATTACHMENT_STORAGE_DRIVER: 'memory',
      ...options?.envOverrides,
    });
    serverCtx = await buildServer({
      env,
      repository,
      attachmentStorage,
      inferenceRunner: runner,
      groupResponderRouter: options?.groupResponderRouter,
      attachmentNowMs: options?.attachmentNowMs,
    });
    await serverCtx.app.listen({ host: '127.0.0.1', port: 0 });
    const addr = serverCtx.app.server.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${addr.port}`;
    const wsUrl = `ws://127.0.0.1:${addr.port}/ws`;
    return {
      baseUrl,
      wsUrl,
      repository,
      attachmentStorage,
      runner,
      serverCtx,
    };
  }

  async function registerClient(
    baseUrl: string,
    wsUrl: string,
    email: string,
  ): Promise<BotsClient> {
    const client = createBotsClient({
      baseUrl,
      wsUrl,
      bridge: createNodePlatformBridge(),
    });
    cleanupClients.push(client);
    await client.register({
      email,
      password: 'password1234',
      displayName: email.split('@')[0],
    });
    await waitFor(
      () =>
        client.getState().wsStatus === 'connected' &&
        client.getState().bots.length > 0,
    );
    return client;
  }

  async function loginClient(
    baseUrl: string,
    wsUrl: string,
    email: string,
  ): Promise<BotsClient> {
    const client = createBotsClient({
      baseUrl,
      wsUrl,
      bridge: createNodePlatformBridge(),
    });
    cleanupClients.push(client);
    await client.login({ email, password: 'password1234' });
    await waitFor(
      () =>
        client.getState().wsStatus === 'connected' &&
        client.getState().bots.length > 0,
    );
    return client;
  }

  it('sends group messages with attachments (including attachment-only), broadcasts lightweight AttachmentDto across clients, rejects duplicate binds, and hydrates history cleanly', async () => {
    const { baseUrl, wsUrl, repository } = await startServer();
    const clientA = await registerClient(baseUrl, wsUrl, 'grp-a@example.com');
    const clientB = await loginClient(baseUrl, wsUrl, 'grp-a@example.com');
    const userId = clientA.getState().user!.id;
    const defaultBotId = clientA.getState().bots[0]!.id;

    const { bot: analyst } = await repository.createDerivedBot({
      userId,
      name: 'Analyst',
      description: 'Data specialist',
      avatar: 'chart',
      systemPrompt: 'You are Analyst.',
    });

    const group = await clientA.createGroup({
      name: 'Design Review',
      memberBotIds: [defaultBotId, analyst.id],
    });
    await waitFor(() =>
      clientB.getState().groups.some((g) => g.id === group.id),
    );
    await clientA.selectSession(group.id);
    await clientB.selectSession(group.id);

    const pngBytes = await createValidPng();
    const csvBytes = Buffer.from('col1,col2\n1,2\n', 'utf8');
    const imgAtt = await clientA.uploadAttachment(
      new Blob([new Uint8Array(pngBytes)], { type: 'image/png' }),
      { filename: 'mockup.png' },
    );
    const csvAtt = await clientA.uploadAttachment(
      new Blob([new Uint8Array(csvBytes)], { type: 'text/csv' }),
      { filename: 'metrics.csv' },
    );

    // 1. Send with text + attachments
    await clientA.sendMessage(group.id, 'Please inspect this mockup and CSV', {
      attachmentIds: [imgAtt.id, csvAtt.id],
      mentionBotIds: [analyst.id],
    });

    await waitFor(
      () =>
        clientA.getState().activeRunBySessionId[group.id] === undefined &&
        (clientA.getState().messagesBySessionId[group.id]?.length ?? 0) >= 2 &&
        (clientB.getState().messagesBySessionId[group.id]?.length ?? 0) >= 2,
    );

    // Multi-client WS broadcast contains lightweight AttachmentDto[]
    const userMsgB = clientB
      .getState()
      .messagesBySessionId[group.id]!.find((m) => m.role === 'user');
    expect(userMsgB?.content).toBe('Please inspect this mockup and CSV');
    expect(userMsgB?.attachments?.map((a) => a.id)).toEqual([
      imgAtt.id,
      csvAtt.id,
    ]);

    // DB records are atomically bound to ('group', group.id, userMsg.id)
    const bound = await repository.listAttachmentsByScope('group', group.id);
    expect(bound).toHaveLength(2);
    expect(bound.every((r) => r.status === 'bound' && r.scopeId === group.id)).toBe(true);

    // Reusing already-bound attachment ID in group is rejected
    await expect(
      clientA.sendMessage(group.id, 'Reuse attempt', {
        attachmentIds: [imgAtt.id],
        mentionBotIds: [analyst.id],
      }),
    ).rejects.toThrow(WsRpcError);

    // 2. Attachment-only send (empty text)
    const img2 = await clientA.uploadAttachment(
      new Blob([new Uint8Array(pngBytes)], { type: 'image/png' }),
      { filename: 'only-image.png' },
    );
    await clientA.sendMessage(group.id, '', {
      attachmentIds: [img2.id],
      mentionBotIds: [analyst.id],
    });

    await waitFor(
      () =>
        clientA.getState().activeRunBySessionId[group.id] === undefined &&
        (clientA.getState().messagesBySessionId[group.id]?.length ?? 0) >= 4,
    );

    // 3. Fresh client reconnect hydrates group history with attachments and no internal markers
    const clientC = await loginClient(baseUrl, wsUrl, 'grp-a@example.com');
    const history = await clientC.loadSessionMessages(group.id);
    const userMessages = history.filter((m) => m.role === 'user');
    expect(userMessages).toHaveLength(2);
    expect(userMessages[0]!.content).toBe('Please inspect this mockup and CSV');
    expect(userMessages[0]!.content).not.toContain('<bots_attachments');
    expect(userMessages[0]!.attachments?.map((a) => a.filename)).toEqual([
      'mockup.png',
      'metrics.csv',
    ]);
    expect(userMessages[1]!.content).toBe('');
    expect(userMessages[1]!.attachments?.map((a) => a.filename)).toEqual([
      'only-image.png',
    ]);
  });

  it('passes only lightweight attachment metadata to group-router, shares native image blocks + signed URLs across primary and relay bots, and keeps subsequent turns base64-free', async () => {
    let designerId = '';
    let coderId = '';
    const selectResponders = vi.fn<GroupResponderRouter['selectResponders']>(
      async () => [designerId, coderId],
    );

    const { baseUrl, wsUrl, repository, runner } = await startServer({
      groupResponderRouter: { selectResponders },
    });
    const client = await registerClient(baseUrl, wsUrl, 'relay-mm@example.com');
    const userId = client.getState().user!.id;

    const { bot: designer } = await repository.createDerivedBot({
      userId,
      name: 'Designer',
      description: 'Visual UI specialist',
      avatar: 'sparkles',
      systemPrompt: 'You are Designer.',
    });
    const { bot: coder } = await repository.createDerivedBot({
      userId,
      name: 'Coder',
      description: 'Frontend TypeScript engineer',
      avatar: 'code',
      systemPrompt: 'You are Coder.',
    });
    designerId = designer.id;
    coderId = coder.id;

    const group = await client.createGroup({
      name: 'UI Engineering',
      memberBotIds: [designer.id, coder.id],
    });
    await client.selectSession(group.id);

    const pngBytes = await createValidPng(24, 24);
    const pngBase64 = pngBytes.toString('base64');
    const imgAtt = await client.uploadAttachment(
      new Blob([new Uint8Array(pngBytes)], { type: 'image/png' }),
      { filename: 'hero-banner.png' },
    );
    const specAtt = await client.uploadAttachment(
      new Blob([new Uint8Array(Buffer.from('# Design Spec\n', 'utf8'))], {
        type: 'text/markdown',
      }),
      { filename: 'spec.md' },
    );

    // Turn 1: Unmentioned message -> triggers group-router -> relays Designer -> Coder
    await client.sendMessage(group.id, 'Build this hero banner per the spec', {
      attachmentIds: [imgAtt.id, specAtt.id],
    });

    await waitFor(
      () =>
        client.getState().activeRunBySessionId[group.id] === undefined &&
        runner.requests.length === 2,
    );

    // 1. Verify group-router received text + lightweight attachment metadata ONLY (zero base64)
    expect(selectResponders).toHaveBeenCalledTimes(1);
    const routerInput = selectResponders.mock.calls[0]![0];
    expect(routerInput.userMessage).toBe('Build this hero banner per the spec');
    expect(routerInput.attachments?.map((a) => ({
      filename: a.filename,
      mimeType: a.mimeType,
      sizeBytes: a.sizeBytes,
    }))).toEqual([
      { filename: 'hero-banner.png', mimeType: 'image/png', sizeBytes: pngBytes.byteLength },
      { filename: 'spec.md', mimeType: 'text/markdown', sizeBytes: Buffer.byteLength('# Design Spec\n') },
    ]);
    expect(JSON.stringify(routerInput)).not.toContain(pngBase64);

    // 2. Verify BOTH primary responder (Designer) AND relay responder (Coder) received native image block + signed URLs
    const [primaryReq, relayReq] = runner.requests;
    for (const req of [primaryReq!, relayReq!]) {
      expect(req.userContentBlocks).toBeDefined();
      const imageBlocks = req.userContentBlocks!.filter((b) => b.type === 'image');
      expect(imageBlocks).toHaveLength(1);
      expect(imageBlocks[0]!.source.media_type).toBe('image/png');
      expect(imageBlocks[0]!.source.data).toBe(pngBase64);

      const textBlock = req.userContentBlocks!.find((b) => b.type === 'text');
      expect(textBlock?.text).toContain('hero-banner.png');
      expect(textBlock?.text).toContain('spec.md');
      expect(textBlock?.text).toContain('token=');
    }
    expect(primaryReq!.bot.id).toBe(designer.id);
    expect(relayReq!.bot.id).toBe(coder.id);

    // 3. Turn 2: Follow-up text-only question -> must NOT re-inject old image base64,
    //    but SHOULD preserve lightweight attachment summary in group history context.
    selectResponders.mockResolvedValueOnce([coder.id]);
    await client.sendMessage(group.id, 'What padding should we use?');

    await waitFor(
      () =>
        client.getState().activeRunBySessionId[group.id] === undefined &&
        runner.requests.length === 3,
    );

    const turn2Req = runner.requests[2]!;
    expect(turn2Req.userContentBlocks).toBeUndefined();
    expect(turn2Req.userMessage).toContain('hero-banner.png');
    expect(turn2Req.userMessage).toContain('spec.md');
    expect(turn2Req.userMessage).not.toContain(pngBase64);
    expect(turn2Req.userMessage).not.toContain('token=');
  });

  it('sweeps expired pending orphan attachments (> 24h TTL) from both DB and AttachmentStorage while preserving fresh pending and bound attachments', async () => {
    const HOUR_MS = 60 * 60 * 1000;
    let fakeNowMs = Date.parse('2026-12-21T00:00:00.000Z');
    const { baseUrl, wsUrl, repository, attachmentStorage, serverCtx: ctx } =
      await startServer({
        attachmentNowMs: () => fakeNowMs,
      });

    const client = await registerClient(baseUrl, wsUrl, 'ttl@example.com');
    const botId = client.getState().bots[0]!.id;
    await client.selectSession(botId);

    const pngBytes = await createValidPng(16, 16);

    // Upload 1: orphan pending at t0
    const orphanAtt = await client.uploadAttachment(
      new Blob([new Uint8Array(pngBytes)], { type: 'image/png' }),
      { filename: 'orphan.png' },
    );
    const orphanRecord = await repository.findAttachmentById(orphanAtt.id);
    expect(orphanRecord).not.toBeNull();

    // Upload 2: bound at t0
    const boundAtt = await client.uploadAttachment(
      new Blob([new Uint8Array(pngBytes)], { type: 'image/png' }),
      { filename: 'bound.png' },
    );
    const boundRecord = await repository.findAttachmentById(boundAtt.id);
    expect(boundRecord).not.toBeNull();
    await client.sendMessage(botId, 'Keep this bound image', {
      attachmentIds: [boundAtt.id],
    });
    await waitFor(
      () => client.getState().activeRunBySessionId[botId] === undefined,
    );

    // Upload 3: fresh pending at t0 + 23h
    fakeNowMs += 23 * HOUR_MS;
    const freshAtt = await client.uploadAttachment(
      new Blob([new Uint8Array(pngBytes)], { type: 'image/png' }),
      { filename: 'fresh.png' },
    );
    const freshRecord = await repository.findAttachmentById(freshAtt.id);
    expect(freshRecord).not.toBeNull();

    // Advance to t0 + 24h + 1min -> only orphanAtt is expired
    fakeNowMs += HOUR_MS + 60_000;
    const deletedCount = await ctx.attachmentCleanupSweeper.sweepOnce();
    expect(deletedCount).toBe(1);

    // Expired orphan is gone from DB, storage, and HTTP GET returns 404
    expect(await repository.findAttachmentById(orphanAtt.id)).toBeNull();
    expect(await attachmentStorage.getObject(orphanRecord!.storageKey)).toBeNull();
    await expect(client.fetchAttachmentBlob(orphanAtt.id)).rejects.toMatchObject({
      status: 404,
    });

    // Bound attachment is untouched
    expect(await repository.findAttachmentById(boundAtt.id)).not.toBeNull();
    expect(await attachmentStorage.getObject(boundRecord!.storageKey)).not.toBeNull();
    const fetchedBound = await client.fetchAttachmentBlob(boundAtt.id);
    expect(fetchedBound.blob.size).toBe(pngBytes.byteLength);

    // Fresh pending attachment is untouched
    expect(await repository.findAttachmentById(freshAtt.id)).not.toBeNull();
    expect(await attachmentStorage.getObject(freshRecord!.storageKey)).not.toBeNull();
  });

  it('cascade-deletes bound attachments from DB and storage when deleting a Group (WS & MCP) or a Bot (including its 1v1 Thread and auto-deleted empty Group)', async () => {
    const customRunner: InferenceRunner = {
      async *runTurn(request) {
        const sessionId = request.resumeSessionId ?? `sdk-sess-${randomUUID()}`;
        yield { type: 'session_id', sessionId };

        if (request.userMessage.startsWith('RUN_DELETE_GROUP:')) {
          const groupId = request.userMessage.slice('RUN_DELETE_GROUP:'.length).trim();
          const res = await request.selfConfigTools.invoke('delete_group', {
            groupId,
            userConfirmed: true,
          });
          expect(res.ok).toBe(true);
        } else if (request.userMessage.startsWith('RUN_DELETE_BOT:')) {
          const botId = request.userMessage.slice('RUN_DELETE_BOT:'.length).trim();
          const res = await request.selfConfigTools.invoke('delete_bot', {
            botId,
            userConfirmed: true,
          });
          expect(res.ok).toBe(true);
        }

        const reply = 'Done';
        yield { type: 'text_delta', delta: reply };
        yield {
          type: 'completed',
          message: {
            id: `a-${randomUUID()}`,
            role: 'assistant',
            content: reply,
            createdAt: new Date().toISOString(),
          },
        };
      },
    };

    const repository = new InMemoryBotsRepository();
    const attachmentStorage = new MemoryAttachmentStorage({
      publicBaseUrl: 'http://127.0.0.1:0',
      signingSecret: 'test-session-secret-0123456789abcdef',
    });
    const env = parseServerEnv({
      NODE_ENV: 'test',
      HOST: '127.0.0.1',
      PORT: '0',
      SESSION_SECRET: 'test-session-secret-0123456789abcdef',
      BOTS_LLM_MODEL: 'claude-sonnet-4-5',
      ATTACHMENT_STORAGE_DRIVER: 'memory',
    });
    serverCtx = await buildServer({
      env,
      repository,
      attachmentStorage,
      inferenceRunner: customRunner,
    });
    await serverCtx.app.listen({ host: '127.0.0.1', port: 0 });
    const addr = serverCtx.app.server.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${addr.port}`;
    const wsUrl = `ws://127.0.0.1:${addr.port}/ws`;

    const client = await registerClient(baseUrl, wsUrl, 'cascade@example.com');
    const userId = client.getState().user!.id;
    const defaultBotId = client.getState().bots[0]!.id;

    const { bot: helperBot } = await repository.createDerivedBot({
      userId,
      name: 'Helper',
      description: 'Derived bot to be deleted',
      avatar: 'bot',
      systemPrompt: 'You are Helper.',
    });

    const pngBytes = await createValidPng(16, 16);
    const upload = (filename: string) =>
      client.uploadAttachment(
        new Blob([new Uint8Array(pngBytes)], { type: 'image/png' }),
        { filename },
      );

    // 1. Keep an unrelated attachment on defaultBot to verify isolation
    const keepAtt = await upload('keep.png');
    await client.sendMessage(defaultBotId, 'Keep me', {
      attachmentIds: [keepAtt.id],
    });
    await waitFor(
      () => client.getState().activeRunBySessionId[defaultBotId] === undefined,
    );

    // 2. Group deleted via WS `groups.delete`
    const wsGroup = await client.createGroup({
      name: 'WS Deleted Group',
      memberBotIds: [defaultBotId],
    });
    const wsGroupAtt = await upload('ws-group.png');
    const wsGroupRec = (await repository.findAttachmentById(wsGroupAtt.id))!;
    await client.sendMessage(wsGroup.id, 'Attached to wsGroup', {
      attachmentIds: [wsGroupAtt.id],
    });
    await waitFor(
      () => client.getState().activeRunBySessionId[wsGroup.id] === undefined,
    );

    await client.deleteGroup(wsGroup.id);
    expect(await repository.findAttachmentById(wsGroupAtt.id)).toBeNull();
    expect(await attachmentStorage.getObject(wsGroupRec.storageKey)).toBeNull();
    await expect(client.fetchAttachmentBlob(wsGroupAtt.id)).rejects.toMatchObject({
      status: 404,
    });

    // 3. Group deleted via MCP `delete_group`
    const mcpGroup = await client.createGroup({
      name: 'MCP Deleted Group',
      memberBotIds: [defaultBotId],
    });
    const mcpGroupAtt = await upload('mcp-group.png');
    const mcpGroupRec = (await repository.findAttachmentById(mcpGroupAtt.id))!;
    await client.sendMessage(mcpGroup.id, 'Attached to mcpGroup', {
      attachmentIds: [mcpGroupAtt.id],
    });
    await waitFor(
      () => client.getState().activeRunBySessionId[mcpGroup.id] === undefined,
    );

    await client.sendMessage(defaultBotId, `RUN_DELETE_GROUP:${mcpGroup.id}`);
    await waitFor(
      () => client.getState().activeRunBySessionId[defaultBotId] === undefined,
    );
    expect(await repository.findAttachmentById(mcpGroupAtt.id)).toBeNull();
    expect(await attachmentStorage.getObject(mcpGroupRec.storageKey)).toBeNull();
    await expect(client.fetchAttachmentBlob(mcpGroupAtt.id)).rejects.toMatchObject({
      status: 404,
    });

    // 4. Bot deleted via MCP `delete_bot` -> cascades BOTH its 1v1 Thread AND solo Group
    const threadAtt = await upload('helper-thread.png');
    const threadRec = (await repository.findAttachmentById(threadAtt.id))!;
    await client.sendMessage(helperBot.id, 'Attached to helperBot thread', {
      attachmentIds: [threadAtt.id],
    });
    await waitFor(
      () => client.getState().activeRunBySessionId[helperBot.id] === undefined,
    );

    const soloGroup = await client.createGroup({
      name: 'Helper Solo Group',
      memberBotIds: [helperBot.id],
    });
    const soloGroupAtt = await upload('solo-group.png');
    const soloGroupRec = (await repository.findAttachmentById(soloGroupAtt.id))!;
    await client.sendMessage(soloGroup.id, 'Attached to soloGroup', {
      attachmentIds: [soloGroupAtt.id],
    });
    await waitFor(
      () => client.getState().activeRunBySessionId[soloGroup.id] === undefined,
    );

    await client.sendMessage(defaultBotId, `RUN_DELETE_BOT:${helperBot.id}`);
    await waitFor(
      () => client.getState().activeRunBySessionId[defaultBotId] === undefined,
    );

    // Helper's 1v1 Thread attachment purged
    expect(await repository.findAttachmentById(threadAtt.id)).toBeNull();
    expect(await attachmentStorage.getObject(threadRec.storageKey)).toBeNull();
    await expect(client.fetchAttachmentBlob(threadAtt.id)).rejects.toMatchObject({
      status: 404,
    });

    // Helper's auto-deleted empty Group attachment purged
    expect(await repository.findAttachmentById(soloGroupAtt.id)).toBeNull();
    expect(await attachmentStorage.getObject(soloGroupRec.storageKey)).toBeNull();
    await expect(client.fetchAttachmentBlob(soloGroupAtt.id)).rejects.toMatchObject({
      status: 404,
    });

    // Unrelated defaultBot attachment is still intact
    expect(await repository.findAttachmentById(keepAtt.id)).not.toBeNull();
    const kept = await client.fetchAttachmentBlob(keepAtt.id);
    expect(kept.blob.size).toBe(pngBytes.byteLength);
  });
});
