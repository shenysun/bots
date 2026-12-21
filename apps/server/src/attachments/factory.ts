import type { ServerEnv } from '../config/env.js';
import { LocalAttachmentStorage } from './local-storage.js';
import { MemoryAttachmentStorage } from './memory-storage.js';
import { S3AttachmentStorage } from './s3-storage.js';
import type { AttachmentStorage, AttachmentStorageDriver } from './types.js';

export interface CreateAttachmentStorageOptions {
  nowMs?: () => number;
}

export function resolveAttachmentPublicBaseUrl(env: ServerEnv): string {
  const configured = env.ATTACHMENT_PUBLIC_BASE_URL ?? env.PUBLIC_BASE_URL;
  if (configured) {
    return configured.replace(/\/+$/, '');
  }
  const host = env.HOST === '0.0.0.0' || env.HOST === '::' ? '127.0.0.1' : env.HOST;
  return `http://${host}:${env.PORT}`;
}

export function resolveAttachmentStorageDriver(
  env: ServerEnv,
): AttachmentStorageDriver {
  if (env.ATTACHMENT_STORAGE_DRIVER !== 'auto') {
    return env.ATTACHMENT_STORAGE_DRIVER;
  }
  if (env.ATTACHMENT_S3_BUCKET) {
    return 's3';
  }
  if (env.MYSQL_URL) {
    return 'local';
  }
  return 'memory';
}

export function createAttachmentStorageFromEnv(
  env: ServerEnv,
  options: CreateAttachmentStorageOptions = {},
): AttachmentStorage {
  const driver = resolveAttachmentStorageDriver(env);
  const publicBaseUrl = resolveAttachmentPublicBaseUrl(env);

  if (driver === 's3') {
    if (!env.ATTACHMENT_S3_BUCKET) {
      throw new Error(
        'ATTACHMENT_S3_BUCKET is required when attachment storage driver is "s3"',
      );
    }
    return new S3AttachmentStorage({
      bucket: env.ATTACHMENT_S3_BUCKET,
      region: env.ATTACHMENT_S3_REGION,
      endpoint: env.ATTACHMENT_S3_ENDPOINT,
      accessKeyId: env.ATTACHMENT_S3_ACCESS_KEY_ID,
      secretAccessKey: env.ATTACHMENT_S3_SECRET_ACCESS_KEY,
      forcePathStyle: env.ATTACHMENT_S3_FORCE_PATH_STYLE,
    });
  }

  if (driver === 'local') {
    return new LocalAttachmentStorage({
      rootDir: env.ATTACHMENT_LOCAL_DIR,
      publicBaseUrl,
      signingSecret: env.SESSION_SECRET,
      nowMs: options.nowMs,
    });
  }

  return new MemoryAttachmentStorage({
    publicBaseUrl,
    signingSecret: env.SESSION_SECRET,
    nowMs: options.nowMs,
  });
}
