import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, rm, stat } from 'node:fs/promises';
import { dirname, isAbsolute, resolve, sep } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { buildLocalSignedUrl, signAttachmentToken } from './signing.js';
import type {
  AttachmentGetResult,
  AttachmentPutInput,
  AttachmentSignedUrlOptions,
  AttachmentStorage,
} from './types.js';

export class AttachmentPathTraversalError extends Error {
  constructor(key: string) {
    super(`Invalid attachment storage key: "${key}"`);
    this.name = 'AttachmentPathTraversalError';
  }
}

export interface LocalAttachmentStorageOptions {
  rootDir: string;
  publicBaseUrl: string;
  signingSecret: string;
  nowMs?: () => number;
}

function isErrnoCode(err: unknown, code: string): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    'code' in err &&
    (err as { code?: unknown }).code === code
  );
}

export class LocalAttachmentStorage implements AttachmentStorage {
  readonly driver = 'local' as const;
  private readonly rootDir: string;
  private readonly publicBaseUrl: string;
  private readonly signingSecret: string;
  private readonly nowMs: () => number;

  constructor(options: LocalAttachmentStorageOptions) {
    this.rootDir = resolve(options.rootDir);
    this.publicBaseUrl = options.publicBaseUrl;
    this.signingSecret = options.signingSecret;
    this.nowMs = options.nowMs ?? (() => Date.now());
  }

  private resolveSafePath(key: string): string {
    if (
      !key ||
      key.includes('\0') ||
      key.includes('\\') ||
      isAbsolute(key) ||
      key.startsWith('/')
    ) {
      throw new AttachmentPathTraversalError(key);
    }
    const segments = key.split('/');
    if (segments.some((s) => s === '' || s === '.' || s === '..')) {
      throw new AttachmentPathTraversalError(key);
    }
    const target = resolve(this.rootDir, ...segments);
    if (!target.startsWith(`${this.rootDir}${sep}`)) {
      throw new AttachmentPathTraversalError(key);
    }
    return target;
  }

  async putObject(input: AttachmentPutInput): Promise<{ sizeBytes: number }> {
    const filePath = this.resolveSafePath(input.key);
    await mkdir(dirname(filePath), { recursive: true });

    let sizeBytes = 0;
    const counter = new Transform({
      transform(chunk, _encoding, callback) {
        sizeBytes += Buffer.isBuffer(chunk)
          ? chunk.length
          : Buffer.byteLength(chunk);
        callback(null, chunk);
      },
    });

    const source =
      input.body instanceof Readable
        ? input.body
        : Readable.from([
            Buffer.isBuffer(input.body) ? input.body : Buffer.from(input.body),
          ]);

    try {
      await pipeline(source, counter, createWriteStream(filePath));
      return { sizeBytes };
    } catch (err) {
      await rm(filePath, { force: true }).catch(() => undefined);
      throw err;
    }
  }

  async getObject(key: string): Promise<AttachmentGetResult | null> {
    const filePath = this.resolveSafePath(key);
    try {
      const info = await stat(filePath);
      return {
        stream: createReadStream(filePath),
        contentLength: info.size,
      };
    } catch (err) {
      if (isErrnoCode(err, 'ENOENT')) {
        return null;
      }
      throw err;
    }
  }

  async deleteObject(key: string): Promise<void> {
    const filePath = this.resolveSafePath(key);
    await rm(filePath, { force: true });
  }

  async getSignedUrl(options: AttachmentSignedUrlOptions): Promise<string> {
    const expiresAtMs = this.nowMs() + options.expiresInSec * 1000;
    const token = signAttachmentToken({
      attachmentId: options.attachmentId,
      expiresAtMs,
      secret: this.signingSecret,
    });
    return buildLocalSignedUrl(this.publicBaseUrl, options.attachmentId, token);
  }
}
