import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import sharp from 'sharp';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createBotsClient,
  WsRpcError,
  type BotsClient,
} from '@bots/client-core';
import { ChatSendParamsSchema } from '@bots/protocol';
import { buildServer, type BotsServerContext } from '../src/app.js';
import { MemoryAttachmentStorage } from '../src/attachments/memory-storage.js';
import { parseServerEnv } from '../src/config/env.js';
import { EMPTY_RUN_PROJECTION } from '../src/orchestrator/run-state.js';
import { buildInterruptedTurnEntries } from '../src/orchestrator/run-transcript.js';
import type {
  InferenceRunRequest,
  InferenceRunner,
  InferenceStreamEvent,
} from '../src/orchestrator/types.js';
import { InMemoryBotsRepository } from '../src/repositories/memory-repository.js';
import { waitFor } from './support/async.js';
import { createNodePlatformBridge } from './support/node-platform-bridge.js';

class RecordingMultimodalRunner implements InferenceRunner {
  readonly requests: InferenceRunRequest[] = [];

  async *runTurn(
    request: InferenceRunRequest,
  ): AsyncIterable<InferenceStreamEvent> {
    this.requests.push(request);
    const sessionId = request.resumeSessionId ?? `sdk-sess-${randomUUID()}`;
    const projectKey = request.claudeConfigDir.replace(/[^a-zA-Z0-9_-]/g, '-');

    yield { type: 'session_id', sessionId };

    const replyText = `Observed ${request.userContentBlocks?.length ?? 1} block(s)`;
    yield { type: 'text_delta', delta: replyText };

    const nowIso = new Date().toISOString();
    const storedContent =
      request.userContentBlocks && request.userContentBlocks.length > 0
        ? request.userContentBlocks
        : request.userMessage;

    await request.sessionStore.append(
      { projectKey, sessionId },
      [
        {
          type: 'user',
          uuid: `u-${randomUUID()}`,
          timestamp: nowIso,
          message: { role: 'user', content: storedContent },
        },
        {
          type: 'assistant',
          uuid: `a-${randomUUID()}`,
          timestamp: nowIso,
          message: {
            role: 'assistant',
            content: [{ type: 'text', text: replyText }],
          },
        },
      ],
    );

    yield {
      type: 'completed',
      message: {
        id: `a-${randomUUID()}`,
        role: 'assistant',
        content: replyText,
        createdAt: nowIso,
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
      background: { r: 40, g: 160, b: 120, alpha: 1 },
    },
  })
    .png()
    .toBuffer();
}

describe('Primary Seam: 1v1 Thread Multimodal Chat & Base64-Free SessionStore', () => {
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

  async function startServer(envOverrides?: Record<string, string>) {
    const repository = new InMemoryBotsRepository();
    const attachmentStorage = new MemoryAttachmentStorage({
      publicBaseUrl: 'http://127.0.0.1:0',
      signingSecret: 'test-session-secret-0123456789abcdef',
    });
    const runner = new RecordingMultimodalRunner();
    const env = parseServerEnv({
      NODE_ENV: 'test',
      HOST: '127.0.0.1',
      PORT: '0',
      SESSION_SECRET: 'test-session-secret-0123456789abcdef',
      BOTS_LLM_MODEL: 'claude-sonnet-4-5',
      ATTACHMENT_STORAGE_DRIVER: 'memory',
      ...envOverrides,
    });
    serverCtx = await buildServer({
      env,
      repository,
      attachmentStorage,
      inferenceRunner: runner,
    });
    await serverCtx.app.listen({ host: '127.0.0.1', port: 0 });
    const addr = serverCtx.app.server.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${addr.port}`;
    const wsUrl = `ws://127.0.0.1:${addr.port}/ws`;
    return { baseUrl, wsUrl, repository, attachmentStorage, runner };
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

  it('binds attachments on 1v1 text+attachment and attachment-only sends, broadcasts lightweight DTOs to all connected clients, and rejects invalid/cross-user/already-bound/over-limit attachmentIds', async () => {
    const { baseUrl, wsUrl } = await startServer({
      ATTACHMENT_MAX_PER_MESSAGE: '2',
    });
    const sender = await registerClient(baseUrl, wsUrl, 'alice@example.com');
    const bystander = await loginClient(baseUrl, wsUrl, 'alice@example.com');
    const bob = await registerClient(baseUrl, wsUrl, 'bob@example.com');

    const botId = sender.getState().bots[0]!.id;
    const pngBytes = await createValidPng();
    const csvBytes = Buffer.from('col1,col2\n1,2\n', 'utf-8');

    const imgAtt = await sender.uploadAttachment(
      new Blob([new Uint8Array(pngBytes)], { type: 'image/png' }),
      { filename: 'error.png' },
    );
    const csvAtt = await sender.uploadAttachment(
      new Blob([new Uint8Array(csvBytes)], { type: 'text/csv' }),
      { filename: 'data.csv' },
    );
    const extraAtt = await sender.uploadAttachment(
      new Blob([new Uint8Array(pngBytes)], { type: 'image/png' }),
      { filename: 'extra.png' },
    );
    const bobAtt = await bob.uploadAttachment(
      new Blob([new Uint8Array(pngBytes)], { type: 'image/png' }),
      { filename: 'bob-secret.png' },
    );

    // Rejects non-existent attachmentId
    await expect(
      sender.sendMessage(botId, 'hello', { attachmentIds: ['att-missing'] }),
    ).rejects.toBeInstanceOf(WsRpcError);

    // Rejects cross-user attachmentId
    await expect(
      sender.sendMessage(botId, 'hello', { attachmentIds: [bobAtt.id] }),
    ).rejects.toBeInstanceOf(WsRpcError);

    // Rejects over maxPerMessage (2)
    await expect(
      sender.sendMessage(botId, 'hello', {
        attachmentIds: [imgAtt.id, csvAtt.id, extraAtt.id],
      }),
    ).rejects.toBeInstanceOf(WsRpcError);

    // Valid text + attachments send
    await sender.sendMessage(botId, '请分析截图和数据', {
      attachmentIds: [imgAtt.id, csvAtt.id],
    });

    await waitFor(() => {
      const senderMsgs = sender.getState().messagesBySessionId[botId] ?? [];
      const bystanderMsgs =
        bystander.getState().messagesBySessionId[botId] ?? [];
      return senderMsgs.length >= 2 && bystanderMsgs.length >= 2;
    });

    const senderUserMsg = sender.getState().messagesBySessionId[botId]![0]!;
    const bystanderUserMsg =
      bystander.getState().messagesBySessionId[botId]![0]!;

    expect(senderUserMsg.content).toBe('请分析截图和数据');
    expect(senderUserMsg.attachments).toHaveLength(2);
    expect(senderUserMsg.attachments![0]).toMatchObject({
      id: imgAtt.id,
      filename: 'error.png',
      mimeType: 'image/png',
      kind: 'image',
      url: `/api/attachments/${imgAtt.id}`,
    });
    expect(senderUserMsg.attachments![1]).toMatchObject({
      id: csvAtt.id,
      filename: 'data.csv',
      mimeType: 'text/csv',
      kind: 'file',
      url: `/api/attachments/${csvAtt.id}`,
    });
    // Bystander receives identical lightweight AttachmentDto[]
    expect(bystanderUserMsg.attachments).toEqual(senderUserMsg.attachments);

    // Rejects already-bound attachmentId on a subsequent message
    await expect(
      sender.sendMessage(botId, 'reuse attempt', {
        attachmentIds: [imgAtt.id],
      }),
    ).rejects.toBeInstanceOf(WsRpcError);

    // Valid attachment-only send (empty content)
    await sender.sendMessage(botId, '   ', {
      attachmentIds: [extraAtt.id],
    });

    await waitFor(() => {
      const msgs = sender.getState().messagesBySessionId[botId] ?? [];
      return msgs.length >= 4;
    });

    const attachmentOnlyMsg =
      sender.getState().messagesBySessionId[botId]![2]!;
    expect(attachmentOnlyMsg.role).toBe('user');
    expect(attachmentOnlyMsg.content).toBe('');
    expect(attachmentOnlyMsg.attachments).toHaveLength(1);
    expect(attachmentOnlyMsg.attachments![0]!.id).toBe(extraAtt.id);
  });

  it('builds multimodal content with signed URLs for all attachments, native image blocks only for images, compresses >5 MiB images while preserving originals, and degrades gracefully on corrupt images', async () => {
    const { baseUrl, wsUrl, runner } = await startServer();
    // Point storage publicBaseUrl at the actual listening server so signed URLs are live-fetchable
    const client = await registerClient(baseUrl, wsUrl, 'vision@example.com');
    const botId = client.getState().bots[0]!.id;

    // 1. Small valid image + CSV file
    const smallPng = await createValidPng(64, 64);
    const csvContent = 'id,score\n1,99\n2,88\n';
    const imgAtt = await client.uploadAttachment(
      new Blob([new Uint8Array(smallPng)], { type: 'image/png' }),
      { filename: 'chart.png' },
    );
    const csvAtt = await client.uploadAttachment(
      new Blob([csvContent], { type: 'text/csv' }),
      { filename: 'scores.csv' },
    );

    await client.sendMessage(botId, '看看图表和分数', {
      attachmentIds: [imgAtt.id, csvAtt.id],
    });
    await waitFor(() => runner.requests.length >= 1);

    const req1 = runner.requests[0]!;
    expect(req1.userMessage).toContain('看看图表和分数');
    expect(req1.userMessage).toContain('chart.png');
    expect(req1.userMessage).toContain('image/png');
    expect(req1.userMessage).toContain('scores.csv');
    expect(req1.userMessage).toContain('text/csv');
    expect(req1.userMessage).toContain('?token=');

    const blocks1 = req1.userContentBlocks ?? [];
    const imageBlocks1 = blocks1.filter((b) => b.type === 'image');
    const textBlocks1 = blocks1.filter((b) => b.type === 'text');
    expect(imageBlocks1).toHaveLength(1);
    expect(textBlocks1).toHaveLength(1);
    expect(imageBlocks1[0]!.source.media_type).toBe('image/png');
    expect(Buffer.from(imageBlocks1[0]!.source.data, 'base64')).toEqual(
      smallPng,
    );

    // Extract signed URL for scores.csv and verify it is live-downloadable without cookies/Bearer
    const csvUrlMatch = req1.userMessage.match(
      new RegExp(`https?://[^\\s]+/api/attachments/${csvAtt.id}\\?token=[^\\s]+`),
    );
    expect(csvUrlMatch).not.toBeNull();
    // Rewrite port 0 in MemoryAttachmentStorage baseUrl to actual server port for live fetch verification
    const liveCsvUrl = csvUrlMatch![0].replace(
      'http://127.0.0.1:0',
      baseUrl,
    );
    const signedRes = await fetch(liveCsvUrl);
    expect(signedRes.status).toBe(200);
    expect(await signedRes.text()).toBe(csvContent);

    // 2. >5 MiB real PNG image: compressed for model, original preserved in storage
    const width = 1600;
    const height = 1200;
    const rawNoise = Buffer.allocUnsafe(width * height * 3);
    for (let i = 0; i < rawNoise.length; i += 1) {
      rawNoise[i] = (i * 31 + (i >> 3) * 17) & 0xff;
    }
    const hugePng = await sharp(rawNoise, {
      raw: { width, height, channels: 3 },
    })
      .png({ compressionLevel: 0 })
      .toBuffer();
    expect(hugePng.byteLength).toBeGreaterThan(5 * 1024 * 1024);

    const hugeAtt = await client.uploadAttachment(
      new Blob([new Uint8Array(hugePng)], { type: 'image/png' }),
      { filename: 'huge-photo.png' },
    );

    await waitFor(
      () => client.getState().activeRunBySessionId[botId] === undefined,
    );
    await client.sendMessage(botId, '分析高清大图', {
      attachmentIds: [hugeAtt.id],
    });
    await waitFor(() => runner.requests.length >= 2, 15_000);

    const req2 = runner.requests[1]!;
    const imageBlocks2 = (req2.userContentBlocks ?? []).filter(
      (b) => b.type === 'image',
    );
    expect(imageBlocks2).toHaveLength(1);
    const sentBytes = Buffer.from(imageBlocks2[0]!.source.data, 'base64');
    expect(sentBytes.byteLength).toBeLessThanOrEqual(5 * 1024 * 1024);
    expect(sentBytes.byteLength).toBeGreaterThan(0);

    // Original in storage is completely untouched
    const downloadedOriginal = await client.fetchAttachmentBlob(hugeAtt.url);
    const downloadedBuf = Buffer.from(
      await downloadedOriginal.blob.arrayBuffer(),
    );
    expect(downloadedBuf.byteLength).toBe(hugePng.byteLength);
    expect(downloadedBuf.equals(hugePng)).toBe(true);

    // 3. Corrupt PNG degrades gracefully without failing the turn
    const corruptPng = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      Buffer.from('not-a-valid-png-body-at-all', 'utf-8'),
    ]);
    const corruptAtt = await client.uploadAttachment(
      new Blob([new Uint8Array(corruptPng)], { type: 'image/png' }),
      { filename: 'corrupt.png' },
    );

    await waitFor(
      () => client.getState().activeRunBySessionId[botId] === undefined,
    );
    await client.sendMessage(botId, '看看坏图', {
      attachmentIds: [corruptAtt.id],
    });
    await waitFor(() => runner.requests.length >= 3);

    const req3 = runner.requests[2]!;
    const imageBlocks3 = (req3.userContentBlocks ?? []).filter(
      (b) => b.type === 'image',
    );
    expect(imageBlocks3).toHaveLength(0);
    expect(req3.userMessage).toContain('corrupt.png');
    expect(req3.userMessage).toContain('?token=');
  }, 20_000);

  it('strips image base64 from BotsSessionStore and projects clean history with hydrated AttachmentDto on reconnect (including attachment-only messages)', async () => {
    const { baseUrl, wsUrl, repository } = await startServer();
    const client = await registerClient(baseUrl, wsUrl, 'history@example.com');
    const botId = client.getState().bots[0]!.id;

    // Create a recognizable PNG (~20 KB) so its base64 is unmistakable if leaked
    const width = 128;
    const height = 128;
    const rawPixels = Buffer.allocUnsafe(width * height * 3);
    for (let i = 0; i < rawPixels.length; i += 1) {
      rawPixels[i] = (i * 13 + 7) & 0xff;
    }
    const pngBytes = await sharp(rawPixels, {
      raw: { width, height, channels: 3 },
    })
      .png({ compressionLevel: 0 })
      .toBuffer();
    const pngBase64Snippet = pngBytes.toString('base64').slice(0, 64);

    const img1 = await client.uploadAttachment(
      new Blob([new Uint8Array(pngBytes)], { type: 'image/png' }),
      { filename: 'screen1.png' },
    );
    const pdf1 = await client.uploadAttachment(
      new Blob([Buffer.from('%PDF-1.4\nhello', 'utf-8')], {
        type: 'application/pdf',
      }),
      { filename: 'spec.pdf' },
    );
    const img2 = await client.uploadAttachment(
      new Blob([new Uint8Array(pngBytes)], { type: 'image/png' }),
      { filename: 'only-image.png' },
    );

    // Turn 1: text + image + PDF
    await client.sendMessage(botId, '请检查截图和报表', {
      attachmentIds: [img1.id, pdf1.id],
    });
    await waitFor(
      () =>
        (client.getState().messagesBySessionId[botId]?.length ?? 0) >= 2 &&
        client.getState().activeRunBySessionId[botId] === undefined,
    );

    // Turn 2: attachment-only
    await client.sendMessage(botId, '', {
      attachmentIds: [img2.id],
    });
    await waitFor(
      () =>
        (client.getState().messagesBySessionId[botId]?.length ?? 0) >= 4 &&
        client.getState().activeRunBySessionId[botId] === undefined,
    );

    // Verify BotsSessionStore persisted JSON has ZERO base64 image payloads
    const userId = client.getState().user!.id;
    const botRecord = await repository.findBotRecordByIdForUser(botId, userId);
    expect(botRecord?.sdkSessionId).toBeTruthy();
    const rawEntries = await repository.loadTranscriptEntries({
      sessionId: botRecord!.sdkSessionId!,
      subpath: '',
    });
    expect(rawEntries).not.toBeNull();
    expect(rawEntries!.length).toBeGreaterThanOrEqual(4);
    for (const raw of rawEntries!) {
      expect(raw).not.toContain(pngBase64Snippet);
      expect(raw).not.toContain('"type":"base64"');
    }

    // Reconnect with a brand-new client (loads history via chat.messages.list)
    const reconnected = await loginClient(
      baseUrl,
      wsUrl,
      'history@example.com',
    );
    await waitFor(
      () =>
        (reconnected.getState().messagesBySessionId[botId]?.length ?? 0) >= 4,
    );

    const history = reconnected.getState().messagesBySessionId[botId]!;
    expect(history).toHaveLength(4);

    // Turn 1 user message: clean text, hydrated attachments, no internal manifest/signed URL
    expect(history[0]!.role).toBe('user');
    expect(history[0]!.content).toBe('请检查截图和报表');
    expect(history[0]!.content).not.toContain('<bots_attachments');
    expect(history[0]!.content).not.toContain('?token=');
    expect(history[0]!.content).not.toContain('bots_image_omitted');
    expect(history[0]!.attachments).toHaveLength(2);
    expect(history[0]!.attachments!.map((a) => a.id)).toEqual([
      img1.id,
      pdf1.id,
    ]);
    expect(history[0]!.attachments![0]!.url).toBe(
      `/api/attachments/${img1.id}`,
    );

    // Turn 2 user message (attachment-only): NOT dropped, empty clean text, hydrated image attachment
    expect(history[2]!.role).toBe('user');
    expect(history[2]!.content).toBe('');
    expect(history[2]!.attachments).toHaveLength(1);
    expect(history[2]!.attachments![0]).toMatchObject({
      id: img2.id,
      filename: 'only-image.png',
      kind: 'image',
      url: `/api/attachments/${img2.id}`,
    });
  });

  it('rejects empty content without attachments in ChatSendParamsSchema and does not duplicate image-only user prompts on interrupted turns', () => {
    expect(
      ChatSendParamsSchema.safeParse({ sessionId: 'bot-1', content: '   ' })
        .success,
    ).toBe(false);
    expect(
      ChatSendParamsSchema.safeParse({
        sessionId: 'bot-1',
        content: '',
        attachmentIds: [],
      }).success,
    ).toBe(false);
    expect(
      ChatSendParamsSchema.safeParse({
        sessionId: 'bot-1',
        content: '',
        attachmentIds: ['att-1'],
      }).success,
    ).toBe(true);

    const interrupted = buildInterruptedTurnEntries({
      content: '',
      userMessageId: 'msg-1',
      baselineEntryCount: 0,
      projection: { ...EMPTY_RUN_PROJECTION, content: 'partial reply' },
      transcript: [
        {
          type: 'user',
          uuid: 'u-image-only',
          timestamp: new Date().toISOString(),
          message: {
            role: 'user',
            content: [
              {
                type: 'image',
                source: {
                  type: 'base64',
                  media_type: 'image/png',
                  data: 'AAAA',
                },
              },
            ],
          },
        },
      ],
    });
    expect(interrupted.some((e) => e.type === 'user')).toBe(false);
    expect(interrupted.some((e) => e.type === 'assistant')).toBe(true);
  });

  it('deduplicates idempotent clientMessageId retries with attachmentIds without throwing InvalidAttachmentError', async () => {
    const { baseUrl, wsUrl, repository, runner } = await startServer();
    const client = await registerClient(baseUrl, wsUrl, 'retry@example.com');
    const botId = client.getState().bots[0]!.id;
    const userId = client.getState().user!.id;

    const pngBytes = await createValidPng(32, 32);
    const att = await client.uploadAttachment(
      new Blob([new Uint8Array(pngBytes)], { type: 'image/png' }),
      { filename: 'retry.png' },
    );

    const clientMessageId = `retry-msg-${randomUUID()}`;
    await client.sendMessage(botId, '幂等重试测试', {
      attachmentIds: [att.id],
      clientMessageId,
    });
    await waitFor(() => runner.requests.length >= 1);

    const originalRun = await repository.findChatRunByClientMessageId(
      botId,
      clientMessageId,
    );
    expect(originalRun).not.toBeNull();

    // Retry via WS client with the exact same clientMessageId and already-bound attachmentIds
    await expect(
      client.sendMessage(botId, '幂等重试测试', {
        attachmentIds: [att.id],
        clientMessageId,
      }),
    ).resolves.toBeUndefined();

    // Orchestrator directly returns deduplicated: true with the original runId
    const dedup = await serverCtx!.orchestrator.startChatTurn({
      sessionId: botId,
      userId,
      content: '幂等重试测试',
      attachmentIds: [att.id],
      clientMessageId,
    });
    expect(dedup).toEqual({
      runId: originalRun!.id,
      sessionId: botId,
      deduplicated: true,
    });
    expect(runner.requests).toHaveLength(1);
  });

  it('resizes small-byte-size images exceeding 2048px vision dimensions while preserving the original in storage', async () => {
    const { baseUrl, wsUrl, runner } = await startServer();
    const client = await registerClient(baseUrl, wsUrl, 'dim@example.com');
    const botId = client.getState().bots[0]!.id;

    // Solid-color 3000x1500 PNG is tiny in bytes (<< 5 MiB) but exceeds 2048px dimension limit
    const widePng = await createValidPng(3000, 1500);
    expect(widePng.byteLength).toBeLessThan(5 * 1024 * 1024);

    const wideAtt = await client.uploadAttachment(
      new Blob([new Uint8Array(widePng)], { type: 'image/png' }),
      { filename: 'wide-canvas.png' },
    );

    await client.sendMessage(botId, '检查超宽图', {
      attachmentIds: [wideAtt.id],
    });
    await waitFor(() => runner.requests.length >= 1, 10_000);

    const imageBlocks = (runner.requests[0]!.userContentBlocks ?? []).filter(
      (b) => b.type === 'image',
    );
    expect(imageBlocks).toHaveLength(1);
    const sentBytes = Buffer.from(imageBlocks[0]!.source.data, 'base64');
    const sentMeta = await sharp(sentBytes).metadata();
    expect(sentMeta.width).toBeLessThanOrEqual(2048);
    expect(sentMeta.height).toBeLessThanOrEqual(2048);
    expect(sentMeta.width).toBe(2048);
    expect(sentMeta.height).toBe(1024);

    // Original in storage remains untouched at 3000x1500
    const downloadedOriginal = await client.fetchAttachmentBlob(wideAtt.url);
    const originalBuf = Buffer.from(
      await downloadedOriginal.blob.arrayBuffer(),
    );
    expect(originalBuf.equals(widePng)).toBe(true);
  }, 15_000);
});
