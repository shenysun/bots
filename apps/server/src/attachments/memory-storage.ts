import { Readable } from 'node:stream';
import { createLocalSignedDownloadUrl } from './signing.js';
import {
  readBodyToBuffer,
  type AttachmentGetResult,
  type AttachmentPutInput,
  type AttachmentSignedUrlOptions,
  type AttachmentStorage,
} from './types.js';

export interface MemoryAttachmentStorageOptions {
  publicBaseUrl: string;
  signingSecret: string;
  nowMs?: () => number;
}

interface StoredObject {
  data: Buffer;
  contentType: string;
}

export class MemoryAttachmentStorage implements AttachmentStorage {
  readonly driver = 'memory' as const;
  private readonly objects = new Map<string, StoredObject>();
  private readonly publicBaseUrl: string;
  private readonly signingSecret: string;
  private readonly nowMs: () => number;

  constructor(options: MemoryAttachmentStorageOptions) {
    this.publicBaseUrl = options.publicBaseUrl;
    this.signingSecret = options.signingSecret;
    this.nowMs = options.nowMs ?? (() => Date.now());
  }

  async putObject(input: AttachmentPutInput): Promise<{ sizeBytes: number }> {
    const data = await readBodyToBuffer(input.body);
    this.objects.set(input.key, {
      data,
      contentType: input.contentType,
    });
    return { sizeBytes: data.length };
  }

  async getObject(key: string): Promise<AttachmentGetResult | null> {
    const entry = this.objects.get(key);
    if (!entry) {
      return null;
    }
    return {
      stream: Readable.from([entry.data]),
      contentLength: entry.data.length,
      contentType: entry.contentType,
    };
  }

  async deleteObject(key: string): Promise<void> {
    this.objects.delete(key);
  }

  async getSignedUrl(options: AttachmentSignedUrlOptions): Promise<string> {
    return createLocalSignedDownloadUrl({
      publicBaseUrl: this.publicBaseUrl,
      signingSecret: this.signingSecret,
      attachmentId: options.attachmentId,
      expiresInSec: options.expiresInSec,
      nowMs: this.nowMs(),
    });
  }
}
