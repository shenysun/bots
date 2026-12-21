import { Readable } from 'node:stream';
import {
  DeleteObjectCommand,
  GetObjectCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { getSignedUrl as awsGetSignedUrl } from '@aws-sdk/s3-request-presigner';
import { buildContentDisposition } from './signing.js';
import {
  readBodyToBuffer,
  type AttachmentGetResult,
  type AttachmentPutInput,
  type AttachmentSignedUrlOptions,
  type AttachmentStorage,
} from './types.js';

export interface S3ClientLike {
  send(command: unknown): Promise<unknown>;
}

export type S3PresignFn = (
  client: S3ClientLike,
  command: GetObjectCommand,
  options?: { expiresIn?: number },
) => Promise<string>;

export interface S3AttachmentStorageOptions {
  bucket: string;
  region: string;
  endpoint?: string;
  accessKeyId?: string;
  secretAccessKey?: string;
  forcePathStyle?: boolean;
  s3Client?: S3ClientLike;
  presignFn?: S3PresignFn;
}

function isNotFoundS3Error(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) {
    return false;
  }
  const name = 'name' in err ? String((err as { name?: unknown }).name) : '';
  if (name === 'NoSuchKey' || name === 'NotFound') {
    return true;
  }
  const meta =
    '$metadata' in err
      ? (err as { $metadata?: { httpStatusCode?: number } }).$metadata
      : undefined;
  return meta?.httpStatusCode === 404;
}

function toNodeReadable(body: unknown): Readable {
  if (body instanceof Readable) {
    return body;
  }
  if (Buffer.isBuffer(body) || body instanceof Uint8Array) {
    return Readable.from([body]);
  }
  if (
    typeof body === 'object' &&
    body !== null &&
    'transformToByteArray' in body &&
    typeof (body as { transformToByteArray?: unknown }).transformToByteArray ===
      'function'
  ) {
    const byteArrayPromise = (
      body as { transformToByteArray: () => Promise<Uint8Array> }
    ).transformToByteArray();
    return Readable.from(
      (async function* () {
        yield Buffer.from(await byteArrayPromise);
      })(),
    );
  }
  throw new Error('Unexpected S3 GetObject Body stream type');
}

export class S3AttachmentStorage implements AttachmentStorage {
  readonly driver = 's3' as const;
  private readonly bucket: string;
  private readonly client: S3ClientLike;
  private readonly presignFn: S3PresignFn;

  constructor(options: S3AttachmentStorageOptions) {
    this.bucket = options.bucket;
    this.client =
      options.s3Client ??
      new S3Client({
        region: options.region,
        ...(options.endpoint ? { endpoint: options.endpoint } : {}),
        ...(options.forcePathStyle !== undefined
          ? { forcePathStyle: options.forcePathStyle }
          : {}),
        ...(options.accessKeyId && options.secretAccessKey
          ? {
              credentials: {
                accessKeyId: options.accessKeyId,
                secretAccessKey: options.secretAccessKey,
              },
            }
          : {}),
      });
    this.presignFn =
      options.presignFn ??
      ((client, command, opts) =>
        awsGetSignedUrl(client as S3Client, command, opts));
  }

  async putObject(input: AttachmentPutInput): Promise<{ sizeBytes: number }> {
    // shortcut: omitting contentLength buffers up to maxFileBytes in Node RAM, upgrade to @aws-sdk/lib-storage Upload when maxFileBytes grows beyond ~50 MiB or upload concurrency is high.
    const body =
      input.contentLength !== undefined && input.body instanceof Readable
        ? input.body
        : await readBodyToBuffer(input.body);
    const sizeBytes = Buffer.isBuffer(body)
      ? body.length
      : (input.contentLength ?? 0);

    await this.client.send(
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: input.key,
        Body: body,
        ContentType: input.contentType,
        ContentLength: sizeBytes,
      }),
    );
    return { sizeBytes };
  }

  async getObject(key: string): Promise<AttachmentGetResult | null> {
    try {
      const result = (await this.client.send(
        new GetObjectCommand({
          Bucket: this.bucket,
          Key: key,
        }),
      )) as {
        Body?: unknown;
        ContentLength?: number;
        ContentType?: string;
      };
      if (!result.Body) {
        return null;
      }
      return {
        stream: toNodeReadable(result.Body),
        contentLength: result.ContentLength,
        contentType: result.ContentType,
      };
    } catch (err) {
      if (isNotFoundS3Error(err)) {
        return null;
      }
      throw err;
    }
  }

  async deleteObject(key: string): Promise<void> {
    try {
      await this.client.send(
        new DeleteObjectCommand({
          Bucket: this.bucket,
          Key: key,
        }),
      );
    } catch (err) {
      if (isNotFoundS3Error(err)) {
        return;
      }
      throw err;
    }
  }

  async getSignedUrl(options: AttachmentSignedUrlOptions): Promise<string> {
    const disposition = options.filename
      ? buildContentDisposition(
          options.filename,
          options.forceDownload === false ? 'inline' : 'attachment',
        )
      : undefined;
    const command = new GetObjectCommand({
      Bucket: this.bucket,
      Key: options.key,
      ...(disposition ? { ResponseContentDisposition: disposition } : {}),
      ...(options.mimeType ? { ResponseContentType: options.mimeType } : {}),
    });
    return this.presignFn(this.client, command, {
      expiresIn: options.expiresInSec,
    });
  }
}
