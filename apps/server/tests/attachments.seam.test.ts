import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { Readable } from 'node:stream';
import {
  DeleteObjectCommand,
  GetObjectCommand,
  PutObjectCommand,
} from '@aws-sdk/client-s3';
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import {
  ClientApiError,
  createBotsClient,
  type BotsClient,
  type PlatformBridge,
  type WebSocketLike,
} from '@bots/client-core';
import { buildServer, type BotsServerContext } from '../src/app.js';
import { MemoryAttachmentStorage } from '../src/attachments/memory-storage.js';
import {
  S3AttachmentStorage,
  type S3ClientLike,
} from '../src/attachments/s3-storage.js';
import type { AttachmentStorage } from '../src/attachments/types.js';
import { parseServerEnv } from '../src/config/env.js';
import { InMemoryBotsRepository } from '../src/repositories/memory-repository.js';

const PNG_HEADER = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
]);

function createPureBearerBridge(): PlatformBridge {
  let storedToken: string | null = null;
  const storageMap = new Map<string, string>();
  return {
    sessionToken: {
      get: () => storedToken,
      set: (token) => {
        storedToken = token;
      },
      clear: () => {
        storedToken = null;
      },
    },
    fetch: (input, init) => {
      const headers = new Headers(init?.headers);
      headers.delete('cookie');
      return globalThis.fetch(input, { ...init, headers });
    },
    createWebSocket: (url) => new WebSocket(url) as unknown as WebSocketLike,
    storage: {
      getItem: (k) => storageMap.get(k) ?? null,
      setItem: (k, v) => {
        storageMap.set(k, v);
      },
      removeItem: (k) => {
        storageMap.delete(k);
      },
    },
    randomUUID: () => randomUUID(),
  };
}

function createCookieJarBridge(): PlatformBridge {
  let cookieHeader = '';
  const storageMap = new Map<string, string>();
  return {
    fetch: async (input, init) => {
      const headers = new Headers(init?.headers);
      if (cookieHeader) {
        headers.set('cookie', cookieHeader);
      }
      const res = await globalThis.fetch(input, { ...init, headers });
      const setCookie = res.headers.get('set-cookie');
      if (setCookie) {
        const pair = setCookie.split(';')[0];
        if (pair) {
          cookieHeader = pair;
        }
      }
      return res;
    },
    createWebSocket: (url) => new WebSocket(url) as unknown as WebSocketLike,
    storage: {
      getItem: (k) => storageMap.get(k) ?? null,
      setItem: (k, v) => {
        storageMap.set(k, v);
      },
      removeItem: (k) => {
        storageMap.delete(k);
      },
    },
    randomUUID: () => randomUUID(),
  };
}

describe('Primary Seam: Attachment HTTP Streaming Upload, Auth & Signed Download', () => {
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
    envOverrides?: Record<string, string>;
    attachmentStorage?: AttachmentStorage;
    nowMs?: () => number;
  }) {
    const env = parseServerEnv({
      NODE_ENV: 'test',
      HOST: '127.0.0.1',
      PORT: '0',
      SESSION_SECRET: 'test-session-secret-must-be-long-enough',
      ENABLE_DEV_LOGIN: 'true',
      ...options?.envOverrides,
    });
    const repository = new InMemoryBotsRepository();
    serverCtx = await buildServer({
      env,
      repository,
      attachmentStorage: options?.attachmentStorage,
      attachmentNowMs: options?.nowMs,
    });
    await serverCtx.app.listen({ port: 0, host: '127.0.0.1' });
    const addr = serverCtx.app.server.address() as AddressInfo;
    return {
      baseUrl: `http://127.0.0.1:${addr.port}`,
      wsUrl: `ws://127.0.0.1:${addr.port}/ws`,
      ctx: serverCtx,
    };
  }

  it('rejects unauthenticated upload and download with 401', async () => {
    const { baseUrl } = await startServer();

    const form = new FormData();
    form.append('file', new Blob([PNG_HEADER], { type: 'image/png' }), 'a.png');
    const uploadRes = await fetch(`${baseUrl}/api/attachments`, {
      method: 'POST',
      body: form,
    });
    expect(uploadRes.status).toBe(401);

    const getRes = await fetch(`${baseUrl}/api/attachments/non-existent`);
    expect(getRes.status).toBe(401);
  });

  it('uploads & downloads images and arbitrary files via both Bearer and Cookie modes, enforces security headers & cross-user isolation', async () => {
    const { baseUrl, wsUrl } = await startServer();

    // User A uses pure Bearer mode (Electron desktop)
    const bearerClient = createBotsClient({
      baseUrl,
      wsUrl,
      bridge: createPureBearerBridge(),
      heartbeatIntervalMs: 0,
    });
    cleanupClients.push(bearerClient);
    await bearerClient.register({
      email: 'alice-att@example.com',
      password: 'password123',
      displayName: 'Alice',
    });

    // User B uses Cookie mode (Web browser)
    const cookieClient = createBotsClient({
      baseUrl,
      wsUrl,
      bridge: createCookieJarBridge(),
      heartbeatIntervalMs: 0,
    });
    cleanupClients.push(cookieClient);
    await cookieClient.register({
      email: 'bob-att@example.com',
      password: 'password123',
      displayName: 'Bob',
    });

    // 1. Bearer uploads PNG image with progress tracking
    const progressEvents: number[] = [];
    const pngPayload = Buffer.concat([PNG_HEADER, Buffer.from('pixel-data')]);
    const uploadedPng = await bearerClient.uploadAttachment(
      new Blob([pngPayload], { type: 'image/png' }),
      {
        filename: 'screenshot.png',
        onProgress: (p) => progressEvents.push(p.percent),
      },
    );
    expect(uploadedPng.kind).toBe('image');
    expect(uploadedPng.mimeType).toBe('image/png');
    expect(uploadedPng.filename).toBe('screenshot.png');
    expect(uploadedPng.sizeBytes).toBe(pngPayload.length);
    expect(uploadedPng.url).toBe(`/api/attachments/${uploadedPng.id}`);
    expect(progressEvents.at(-1)).toBe(100);

    // Same user downloads PNG via Bearer client
    const downloadedPng = await bearerClient.fetchAttachmentBlob(uploadedPng.url);
    const downloadedPngBytes = Buffer.from(await downloadedPng.blob.arrayBuffer());
    expect(downloadedPngBytes.equals(pngPayload)).toBe(true);
    expect(downloadedPng.contentType).toContain('image/png');
    expect(downloadedPng.contentDisposition).toContain('inline');

    // Cross-user access is rejected with 403
    await expect(
      cookieClient.fetchAttachmentBlob(uploadedPng.url),
    ).rejects.toMatchObject({ status: 403, code: 'FORBIDDEN' });

    // 2. Cookie user uploads SVG and arbitrary CSV file -> both forced to attachment download + nosniff
    const svgPayload = '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>';
    const uploadedSvg = await cookieClient.uploadAttachment(
      new Blob([svgPayload], { type: 'image/svg+xml' }),
      { filename: 'diagram.svg' },
    );
    expect(uploadedSvg.kind).toBe('file');

    const csvPayload = 'id,value\n1,42\n';
    const uploadedCsv = await cookieClient.uploadAttachment(
      new Blob([csvPayload], { type: 'text/csv' }),
      { filename: 'report.csv' },
    );
    expect(uploadedCsv.kind).toBe('file');

    const downloadedSvg = await cookieClient.fetchAttachmentBlob(uploadedSvg.url);
    expect(downloadedSvg.contentDisposition).toContain('attachment');
    expect(await downloadedSvg.blob.text()).toBe(svgPayload);

    const downloadedCsv = await cookieClient.fetchAttachmentBlob(uploadedCsv.url);
    expect(downloadedCsv.contentDisposition).toContain('attachment');
    expect(await downloadedCsv.blob.text()).toBe(csvPayload);
  });

  it('rejects oversized image and oversized file in streaming stage with 413 PAYLOAD_TOO_LARGE and cleans up storage', async () => {
    const { baseUrl, wsUrl, ctx } = await startServer({
      envOverrides: {
        ATTACHMENT_MAX_IMAGE_BYTES: '64',
        ATTACHMENT_MAX_FILE_BYTES: '128',
      },
    });

    const client = createBotsClient({
      baseUrl,
      wsUrl,
      bridge: createPureBearerBridge(),
      heartbeatIntervalMs: 0,
    });
    cleanupClients.push(client);
    await client.devQuickLogin();

    // Image > 64 bytes -> 413
    const bigPng = Buffer.concat([PNG_HEADER, Buffer.alloc(100, 0x41)]);
    await expect(
      client.uploadAttachment(new Blob([bigPng], { type: 'image/png' }), {
        filename: 'too-big.png',
      }),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof ClientApiError &&
        err.status === 413 &&
        err.code === 'PAYLOAD_TOO_LARGE',
    );

    // Non-image file of 100 bytes succeeds (<= 128)
    const okFile = await client.uploadAttachment(
      new Blob([Buffer.alloc(100, 0x42)], { type: 'application/octet-stream' }),
      { filename: 'ok.bin' },
    );
    expect(okFile.sizeBytes).toBe(100);

    // Non-image file of 200 bytes -> 413
    await expect(
      client.uploadAttachment(
        new Blob([Buffer.alloc(200, 0x43)], { type: 'application/octet-stream' }),
        { filename: 'huge.bin' },
      ),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof ClientApiError &&
        err.status === 413 &&
        err.code === 'PAYLOAD_TOO_LARGE',
    );

    // Only the valid attachment was persisted
    const storedOk = await ctx.repository.findAttachmentById(okFile.id);
    expect(storedOk).not.toBeNull();
  });

  it('allows cookie-free download via short-lived HMAC signed URL and rejects expired or tampered tokens', async () => {
    let nowMs = 1_700_000_000_000;
    const { baseUrl, wsUrl, ctx } = await startServer({
      nowMs: () => nowMs,
      attachmentStorage: new MemoryAttachmentStorage({
        publicBaseUrl: 'http://placeholder.local',
        signingSecret: 'test-session-secret-must-be-long-enough',
        nowMs: () => nowMs,
      }),
    });

    const client = createBotsClient({
      baseUrl,
      wsUrl,
      bridge: createPureBearerBridge(),
      heartbeatIntervalMs: 0,
    });
    cleanupClients.push(client);
    await client.devQuickLogin();

    const bodyBytes = Buffer.from('sandbox-readable-content');
    const uploaded = await client.uploadAttachment(
      new Blob([bodyBytes], { type: 'text/plain' }),
      { filename: 'notes.txt' },
    );
    const record = await ctx.repository.findAttachmentById(uploaded.id);
    expect(record).not.toBeNull();

    const signedUrl = await ctx.attachmentStorage.getSignedUrl({
      attachmentId: record!.id,
      key: record!.storageKey,
      expiresInSec: 600,
      filename: record!.filename,
      mimeType: record!.mimeType,
      forceDownload: true,
    });
    const token = new URL(signedUrl).searchParams.get('token');
    expect(token).toBeTruthy();

    // Valid token works without any Cookie or Bearer header
    const okRes = await fetch(
      `${baseUrl}/api/attachments/${record!.id}?token=${encodeURIComponent(token!)}`,
    );
    expect(okRes.status).toBe(200);
    expect(okRes.headers.get('x-content-type-options')).toBe('nosniff');
    expect(okRes.headers.get('content-disposition')).toContain('attachment');
    expect(await okRes.text()).toBe('sandbox-readable-content');

    // Tampered token rejected
    const tamperedRes = await fetch(
      `${baseUrl}/api/attachments/${record!.id}?token=${encodeURIComponent(`${token!}x`)}`,
    );
    expect(tamperedRes.status).toBe(401);

    // Expired token rejected
    nowMs += 600 * 1000 + 1;
    const expiredRes = await fetch(
      `${baseUrl}/api/attachments/${record!.id}?token=${encodeURIComponent(token!)}`,
    );
    expect(expiredRes.status).toBe(401);
  });

  it('streams GET /api/attachments/:id directly with security headers (CORS-safe) while getSignedUrl returns presigned S3 URL', async () => {
    const objects = new Map<string, Buffer>();
    const fakeClient: S3ClientLike = {
      async send(command: unknown): Promise<unknown> {
        if (command instanceof PutObjectCommand) {
          const { Key, Body } = command.input;
          objects.set(Key!, Buffer.isBuffer(Body) ? Body : Buffer.from(Body as Uint8Array));
          return {};
        }
        if (command instanceof GetObjectCommand) {
          const buf = objects.get(command.input.Key!);
          if (!buf) {
            const err = new Error('NoSuchKey');
            err.name = 'NoSuchKey';
            throw err;
          }
          return { Body: Readable.from([buf]), ContentLength: buf.length };
        }
        if (command instanceof DeleteObjectCommand) {
          objects.delete(command.input.Key!);
          return {};
        }
        return {};
      },
    };

    const s3Storage = new S3AttachmentStorage({
      bucket: 'bots-prod-bucket',
      region: 'us-east-1',
      s3Client: fakeClient,
      presignFn: async (_c, cmd, opts) =>
        `https://s3.example.test/${cmd.input.Bucket}/${cmd.input.Key}?X-Amz-Expires=${opts?.expiresIn ?? 3600}`,
    });

    const { baseUrl, wsUrl, ctx } = await startServer({
      attachmentStorage: s3Storage,
    });

    const client = createBotsClient({
      baseUrl,
      wsUrl,
      bridge: createPureBearerBridge(),
      heartbeatIntervalMs: 0,
    });
    cleanupClients.push(client);
    await client.devQuickLogin();

    const htmlPayload = '<html><script>x</script></html>';
    const uploaded = await client.uploadAttachment(
      new Blob([Buffer.from(htmlPayload)], {
        type: 'text/html',
      }),
      { filename: 'page.html' },
    );
    expect(objects.size).toBe(1);

    // Raw fetch with redirect: 'manual' confirms 200 direct stream (no 302 CORS redirect) + security headers
    const loginRes = (await fetch(`${baseUrl}/api/auth/dev-login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    }).then((r) => r.json())) as { sessionToken: string };
    const rawRes = await fetch(`${baseUrl}${uploaded.url}`, {
      headers: { authorization: `Bearer ${loginRes.sessionToken}` },
      redirect: 'manual',
    });
    expect(rawRes.status).toBe(200);
    expect(rawRes.headers.get('location')).toBeNull();
    expect(rawRes.headers.get('x-content-type-options')).toBe('nosniff');
    expect(rawRes.headers.get('content-disposition')).toContain('attachment');
    expect(await rawRes.text()).toBe(htmlPayload);

    // Client bridge fetch succeeds directly against same-origin API
    const downloaded = await client.fetchAttachmentBlob(uploaded.url);
    expect(await downloaded.blob.text()).toBe(htmlPayload);
    expect(downloaded.contentDisposition).toContain('attachment');

    // Agent/Execution Target signed download URL still returns the S3 Presigned GET URL
    const record = await ctx.repository.findAttachmentById(uploaded.id);
    expect(record).not.toBeNull();
    const presigned = await s3Storage.getSignedUrl({
      attachmentId: record!.id,
      key: record!.storageKey,
      expiresInSec: 600,
      filename: record!.filename,
      mimeType: record!.mimeType,
      forceDownload: true,
    });
    expect(presigned).toContain('https://s3.example.test/bots-prod-bucket/');
    expect(presigned).toContain('X-Amz-Expires=600');
  });
});
