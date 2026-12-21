import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import {
  DeleteObjectCommand,
  GetObjectCommand,
  PutObjectCommand,
} from '@aws-sdk/client-s3';
import { afterEach, describe, expect, it } from 'vitest';
import { LocalAttachmentStorage } from '../src/attachments/local-storage.js';
import { MemoryAttachmentStorage } from '../src/attachments/memory-storage.js';
import {
  S3AttachmentStorage,
  type S3ClientLike,
} from '../src/attachments/s3-storage.js';
import { verifyAttachmentToken } from '../src/attachments/signing.js';
import type { AttachmentStorage } from '../src/attachments/types.js';

async function streamToBuffer(stream: Readable): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array));
  }
  return Buffer.concat(chunks);
}

function createFakeS3Client(): {
  client: S3ClientLike;
  objects: Map<string, { body: Buffer; contentType?: string }>;
} {
  const objects = new Map<string, { body: Buffer; contentType?: string }>();
  const client: S3ClientLike = {
    async send(command: unknown): Promise<unknown> {
      if (command instanceof PutObjectCommand) {
        const { Bucket, Key, Body, ContentType } = command.input;
        if (!Bucket || !Key) {
          throw new Error('Bucket and Key are required');
        }
        let buf: Buffer;
        if (Buffer.isBuffer(Body)) {
          buf = Body;
        } else if (Body instanceof Uint8Array) {
          buf = Buffer.from(Body);
        } else if (typeof Body === 'string') {
          buf = Buffer.from(Body);
        } else if (Body instanceof Readable) {
          buf = await streamToBuffer(Body);
        } else {
          buf = Buffer.alloc(0);
        }
        objects.set(`${Bucket}/${Key}`, { body: buf, contentType: ContentType });
        return {};
      }
      if (command instanceof GetObjectCommand) {
        const { Bucket, Key } = command.input;
        const entry = objects.get(`${Bucket}/${Key}`);
        if (!entry) {
          const err = new Error('The specified key does not exist.');
          err.name = 'NoSuchKey';
          throw err;
        }
        return {
          Body: Readable.from([entry.body]),
          ContentLength: entry.body.length,
          ContentType: entry.contentType,
        };
      }
      if (command instanceof DeleteObjectCommand) {
        const { Bucket, Key } = command.input;
        objects.delete(`${Bucket}/${Key}`);
        return {};
      }
      throw new Error(`Unsupported S3 command: ${String(command)}`);
    },
  };
  return { client, objects };
}

function runStorageContractSuite(
  name: string,
  createStorage: (options: { nowMs: () => number }) => Promise<{
    storage: AttachmentStorage;
    cleanup?: () => Promise<void> | void;
  }>,
  expectedDriver: 'memory' | 'local' | 's3',
): void {
  describe(`AttachmentStorage Contract: ${name}`, () => {
    let cleanupFn: (() => Promise<void> | void) | undefined;

    afterEach(async () => {
      if (cleanupFn) {
        await cleanupFn();
        cleanupFn = undefined;
      }
    });

    it('puts, reads, and idempotently deletes streamed objects', async () => {
      const nowMs = 1_700_000_000_000;
      const { storage, cleanup } = await createStorage({ nowMs: () => nowMs });
      cleanupFn = cleanup;

      expect(storage.driver).toBe(expectedDriver);

      const payload = Buffer.from('hello-attachment-binary-\x00\x01\x02\xff');
      const key = 'user-1/2026/att-1.bin';

      const putResult = await storage.putObject({
        key,
        body: Readable.from([payload.subarray(0, 10), payload.subarray(10)]),
        contentType: 'application/octet-stream',
      });
      expect(putResult.sizeBytes).toBe(payload.length);

      const fetched = await storage.getObject(key);
      expect(fetched).not.toBeNull();
      const fetchedBytes = await streamToBuffer(fetched!.stream);
      expect(fetchedBytes.equals(payload)).toBe(true);

      await storage.deleteObject(key);
      expect(await storage.getObject(key)).toBeNull();

      // Deleting a missing key is idempotent and does not throw
      await expect(storage.deleteObject(key)).resolves.toBeUndefined();
    });

    it('returns null when reading a non-existent key', async () => {
      const { storage, cleanup } = await createStorage({
        nowMs: () => 1_700_000_000_000,
      });
      cleanupFn = cleanup;

      expect(await storage.getObject('missing/key.txt')).toBeNull();
    });

    it('generates a short-lived signed download URL', async () => {
      let nowMs = 1_700_000_000_000;
      const { storage, cleanup } = await createStorage({ nowMs: () => nowMs });
      cleanupFn = cleanup;

      const signedUrl = await storage.getSignedUrl({
        attachmentId: 'att-signed-1',
        key: 'user-1/att-signed-1.png',
        expiresInSec: 3600,
        filename: 'photo.png',
        mimeType: 'image/png',
        forceDownload: false,
      });

      const parsed = new URL(signedUrl);
      expect(parsed.protocol).toMatch(/^https?:$/);
      if (expectedDriver === 's3') {
        expect(signedUrl).toContain('att-signed-1.png');
        expect(parsed.searchParams.get('X-Amz-Expires')).toBe('3600');
      } else {
        expect(parsed.pathname).toBe('/api/attachments/att-signed-1');
        const token = parsed.searchParams.get('token');
        expect(token).toBeTruthy();
        expect(
          verifyAttachmentToken({
            token: token!,
            attachmentId: 'att-signed-1',
            secret: 'contract-test-signing-secret',
            nowMs,
          }),
        ).toBe(true);
        // Tampered attachmentId fails
        expect(
          verifyAttachmentToken({
            token: token!,
            attachmentId: 'att-other',
            secret: 'contract-test-signing-secret',
            nowMs,
          }),
        ).toBe(false);
        // Expired token fails
        nowMs += 3600 * 1000 + 1;
        expect(
          verifyAttachmentToken({
            token: token!,
            attachmentId: 'att-signed-1',
            secret: 'contract-test-signing-secret',
            nowMs,
          }),
        ).toBe(false);
      }
    });
  });
}

runStorageContractSuite(
  'MemoryAttachmentStorage',
  async ({ nowMs }) => ({
    storage: new MemoryAttachmentStorage({
      publicBaseUrl: 'http://127.0.0.1:3000',
      signingSecret: 'contract-test-signing-secret',
      nowMs,
    }),
  }),
  'memory',
);

runStorageContractSuite(
  'LocalAttachmentStorage',
  async ({ nowMs }) => {
    const dir = mkdtempSync(join(tmpdir(), 'bots-att-local-'));
    return {
      storage: new LocalAttachmentStorage({
        rootDir: dir,
        publicBaseUrl: 'http://127.0.0.1:3000',
        signingSecret: 'contract-test-signing-secret',
        nowMs,
      }),
      cleanup: () => rmSync(dir, { recursive: true, force: true }),
    };
  },
  'local',
);

runStorageContractSuite(
  'S3AttachmentStorage',
  async () => {
    const fake = createFakeS3Client();
    return {
      storage: new S3AttachmentStorage({
        bucket: 'bots-test-bucket',
        region: 'us-east-1',
        s3Client: fake.client,
        presignFn: async (_client, command, opts) => {
          const key = command.input.Key ?? '';
          const expires = opts?.expiresIn ?? 3600;
          const disposition = command.input.ResponseContentDisposition ?? '';
          const params = new URLSearchParams({
            'X-Amz-Expires': String(expires),
            ...(disposition ? { 'response-content-disposition': disposition } : {}),
          });
          return `https://s3.example.test/${command.input.Bucket}/${key}?${params.toString()}`;
        },
      }),
    };
  },
  's3',
);

describe('LocalAttachmentStorage path traversal protection', () => {
  let tempDir: string | null = null;

  afterEach(() => {
    if (tempDir) {
      rmSync(tempDir, { recursive: true, force: true });
      tempDir = null;
    }
  });

  it('rejects keys attempting directory traversal, absolute paths, or null bytes', async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'bots-att-traversal-'));
    const storage = new LocalAttachmentStorage({
      rootDir: tempDir,
      publicBaseUrl: 'http://127.0.0.1:3000',
      signingSecret: 'contract-test-signing-secret',
    });

    const badKeys = [
      '../outside.txt',
      'a/../../outside.txt',
      '/etc/passwd',
      '\\windows\\path.txt',
      'good/key\0.png',
      '',
    ];

    for (const key of badKeys) {
      await expect(
        storage.putObject({
          key,
          body: Buffer.from('x'),
          contentType: 'text/plain',
        }),
      ).rejects.toThrow();
      await expect(storage.getObject(key)).rejects.toThrow();
      await expect(storage.deleteObject(key)).rejects.toThrow();
    }
  });
});

describe('S3AttachmentStorage presigned URL disposition', () => {
  it('sets attachment ResponseContentDisposition when forceDownload is true', async () => {
    const fake = createFakeS3Client();
    let capturedDisposition: string | undefined;
    const storage = new S3AttachmentStorage({
      bucket: 'bots-test-bucket',
      region: 'us-east-1',
      s3Client: fake.client,
      presignFn: async (_client, command, opts) => {
        capturedDisposition = command.input.ResponseContentDisposition;
        return `https://s3.example.test/${command.input.Bucket}/${command.input.Key}?X-Amz-Expires=${opts?.expiresIn ?? 3600}`;
      },
    });

    const url = await storage.getSignedUrl({
      attachmentId: 'att-svg-1',
      key: 'user-1/evil.svg',
      expiresInSec: 900,
      filename: 'evil.svg',
      mimeType: 'image/svg+xml',
      forceDownload: true,
    });

    expect(url).toContain('X-Amz-Expires=900');
    expect(capturedDisposition).toContain('attachment');
    expect(capturedDisposition).toContain('evil.svg');

    capturedDisposition = undefined;
    await storage.getSignedUrl({
      attachmentId: 'att-svg-2',
      key: 'user-1/default.svg',
      expiresInSec: 900,
      filename: 'default.svg',
      mimeType: 'image/svg+xml',
    });
    expect(capturedDisposition).toContain('attachment');
  });
});
