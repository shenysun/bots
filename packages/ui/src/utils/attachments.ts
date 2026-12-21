import type { AttachmentKind } from '@bots/protocol';

export const MAX_ATTACHMENTS_PER_MESSAGE = 10;
export const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
export const MAX_FILE_BYTES = 100 * 1024 * 1024;

const INLINE_IMAGE_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
]);

export function isInlineImageMime(mimeType: string | undefined): boolean {
  if (!mimeType) return false;
  const normalized = mimeType.split(';')[0]?.trim().toLowerCase() ?? '';
  return INLINE_IMAGE_MIMES.has(normalized);
}

export function inferAttachmentKind(file: Pick<File, 'type'>): AttachmentKind {
  return isInlineImageMime(file.type) ? 'image' : 'file';
}

export function formatAttachmentSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb >= 100 ? Math.round(kb) : kb.toFixed(1)} KB`;
  const mb = kb / 1024;
  if (mb < 1024) return `${mb >= 100 ? Math.round(mb) : mb.toFixed(1)} MB`;
  const gb = mb / 1024;
  return `${gb.toFixed(2)} GB`;
}

export function formatFileExtensionBadge(
  filename: string,
  mimeType?: string,
): string {
  const cleanName = filename.trim();
  const dotIdx = cleanName.lastIndexOf('.');
  if (dotIdx > 0 && dotIdx < cleanName.length - 1) {
    const ext = cleanName.slice(dotIdx + 1).replace(/[^a-zA-Z0-9]/g, '');
    if (ext.length > 0 && ext.length <= 5) {
      return ext.toUpperCase();
    }
  }
  const sub = mimeType?.split('/')[1]?.split('+')[0]?.trim();
  if (sub && sub.length <= 5 && sub !== 'octet-stream') {
    return sub.toUpperCase();
  }
  return 'FILE';
}

export function validateAttachmentFile(file: File): string | null {
  const kind = inferAttachmentKind(file);
  if (kind === 'image' && file.size > MAX_IMAGE_BYTES) {
    return '图片大小不能超过 20 MB';
  }
  if (file.size > MAX_FILE_BYTES) {
    return '文件大小不能超过 100 MB';
  }
  return null;
}

export function formatAttachmentUploadError(err: unknown): string {
  if (err && typeof err === 'object') {
    const code = 'code' in err ? String((err as { code?: unknown }).code) : '';
    if (code === 'PAYLOAD_TOO_LARGE') {
      return '文件体积超过服务端限制';
    }
    if (code === 'UNAUTHORIZED') {
      return '登录状态已失效，请重新登录后再上传';
    }
  }
  if (err instanceof Error && err.message) {
    return `上传失败：${err.message}`;
  }
  return '上传失败，请重试';
}

export function triggerBlobDownload(blob: Blob, filename: string): void {
  if (typeof document === 'undefined' || typeof URL === 'undefined') {
    return;
  }
  const objectUrl = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = objectUrl;
  anchor.download = filename || 'attachment';
  anchor.rel = 'noopener noreferrer';
  anchor.style.display = 'none';
  document.body.appendChild(anchor);
  try {
    anchor.click();
  } finally {
    anchor.remove();
    // Defer revoke slightly in real browsers, or revoke immediately when safe.
    URL.revokeObjectURL(objectUrl);
  }
}
