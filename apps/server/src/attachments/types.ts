import type { Readable } from 'node:stream';

export type AttachmentStorageDriver = 's3' | 'local' | 'memory';

export interface AttachmentPutInput {
  key: string;
  body: Readable | Buffer | Uint8Array;
  contentType: string;
  contentLength?: number;
}

export interface AttachmentGetResult {
  stream: Readable;
  contentLength?: number;
  contentType?: string;
}

export interface AttachmentSignedUrlOptions {
  attachmentId: string;
  key: string;
  expiresInSec: number;
  filename?: string;
  mimeType?: string;
  forceDownload?: boolean;
}

export interface AttachmentStorage {
  readonly driver: AttachmentStorageDriver;
  putObject(input: AttachmentPutInput): Promise<{ sizeBytes: number }>;
  getObject(key: string): Promise<AttachmentGetResult | null>;
  deleteObject(key: string): Promise<void>;
  getSignedUrl(options: AttachmentSignedUrlOptions): Promise<string>;
}

export async function readBodyToBuffer(
  body: Readable | Buffer | Uint8Array,
): Promise<Buffer> {
  if (Buffer.isBuffer(body)) {
    return body;
  }
  if (body instanceof Uint8Array) {
    return Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  }
  const chunks: Buffer[] = [];
  for await (const chunk of body) {
    chunks.push(
      Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array),
    );
  }
  return Buffer.concat(chunks);
}
