import type { AttachmentDto } from '@bots/protocol';
import sharp from 'sharp';
import type { AttachmentRecord } from '../repositories/attachment-types.js';
import type { ImageMediaType, UserContentBlock } from '../orchestrator/types.js';
import { readBodyToBuffer, type AttachmentStorage } from './types.js';

export const DEFAULT_MODEL_VISION_MAX_BYTES = 5 * 1024 * 1024;
export const DEFAULT_SIGNED_URL_TTL_SEC = 3600;
const MAX_VISION_DIMENSION = 2048;

export const SUPPORTED_VISION_IMAGE_MIMES: ReadonlySet<string> =
  new Set<ImageMediaType>([
    'image/png',
    'image/jpeg',
    'image/webp',
    'image/gif',
  ]);

const MANIFEST_BLOCK_RE =
  /<bots_attachments\s+ids="([^"]*)">[\s\S]*?<\/bots_attachments>/g;
const IMAGE_OMITTED_RE = /<bots_image_omitted(?:\s+[^>]*)?\s*\/>/g;

export interface StrippedManifestResult {
  readonly cleanText: string;
  readonly attachmentIds: string[];
}

export function stripAttachmentManifest(text: string): StrippedManifestResult {
  const attachmentIds: string[] = [];
  const withoutManifest = text.replace(
    MANIFEST_BLOCK_RE,
    (_full, rawIds: string) => {
      for (const raw of rawIds.split(',')) {
        const id = raw.trim();
        if (id.length > 0 && !attachmentIds.includes(id)) {
          attachmentIds.push(id);
        }
      }
      return '';
    },
  );
  const cleanText = withoutManifest.replace(IMAGE_OMITTED_RE, '').trim();
  return { cleanText, attachmentIds };
}

export function formatAttachmentSize(bytes: number): string {
  if (bytes < 1024) {
    return `${bytes} B`;
  }
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)} KB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function formatAttachmentsSummary(
  attachments:
    | readonly Pick<AttachmentDto, 'filename' | 'mimeType' | 'sizeBytes'>[]
    | undefined,
): string {
  if (!attachments || attachments.length === 0) {
    return '';
  }
  const items = attachments.map(
    (a) => `${a.filename} (${a.mimeType}, ${formatAttachmentSize(a.sizeBytes)})`,
  );
  return `[Attachments: ${items.join(', ')}]`;
}

function isSupportedVisionMime(mime: string): mime is ImageMediaType {
  return SUPPORTED_VISION_IMAGE_MIMES.has(mime);
}

async function prepareImageForVision(
  rawBytes: Buffer,
  mimeType: ImageMediaType,
  maxVisionBytes: number,
): Promise<{ data: Buffer; mediaType: ImageMediaType } | null> {
  try {
    const metadata = await sharp(rawBytes).metadata();
    if (!metadata.format || !metadata.width || !metadata.height) {
      return null;
    }
    const withinDimensions =
      metadata.width <= MAX_VISION_DIMENSION &&
      metadata.height <= MAX_VISION_DIMENSION;
    if (rawBytes.byteLength <= maxVisionBytes && withinDimensions) {
      return { data: rawBytes, mediaType: mimeType };
    }
    const attempts: ReadonlyArray<{ maxDim: number; quality: number }> = [
      { maxDim: MAX_VISION_DIMENSION, quality: 82 },
      { maxDim: 1600, quality: 72 },
      { maxDim: 1280, quality: 60 },
      { maxDim: 1024, quality: 48 },
      { maxDim: 768, quality: 38 },
    ];
    for (const attempt of attempts) {
      const candidate = await sharp(rawBytes)
        .rotate()
        .resize({
          width: attempt.maxDim,
          height: attempt.maxDim,
          fit: 'inside',
          withoutEnlargement: true,
        })
        .jpeg({ quality: attempt.quality, mozjpeg: true })
        .toBuffer();
      if (candidate.byteLength <= maxVisionBytes) {
        return { data: candidate, mediaType: 'image/jpeg' };
      }
    }
    return null;
  } catch {
    return null;
  }
}

export interface BuildMultimodalUserContentInput {
  readonly userText: string;
  readonly attachments: readonly AttachmentRecord[];
  readonly attachmentStorage: AttachmentStorage;
  readonly signedUrlTtlSec?: number;
  readonly maxVisionBytes?: number;
}

export interface MultimodalUserContent {
  readonly textPrompt: string;
  readonly contentBlocks: readonly UserContentBlock[];
}

export async function buildMultimodalUserContent(
  input: BuildMultimodalUserContentInput,
): Promise<MultimodalUserContent> {
  const ttlSec = input.signedUrlTtlSec ?? DEFAULT_SIGNED_URL_TTL_SEC;
  const maxVisionBytes = input.maxVisionBytes ?? DEFAULT_MODEL_VISION_MAX_BYTES;
  const imageBlocks: UserContentBlock[] = [];
  const manifestLines: string[] = [];

  for (const record of input.attachments) {
    const signedUrl = await input.attachmentStorage.getSignedUrl({
      attachmentId: record.id,
      key: record.storageKey,
      expiresInSec: ttlSec,
      filename: record.filename,
      mimeType: record.mimeType,
      forceDownload: !(
        record.kind === 'image' && isSupportedVisionMime(record.mimeType)
      ),
    });

    let note = '';
    if (record.kind === 'image' && isSupportedVisionMime(record.mimeType)) {
      const stored = await input.attachmentStorage.getObject(record.storageKey);
      const prepared = stored
        ? await prepareImageForVision(
            await readBodyToBuffer(stored.stream),
            record.mimeType,
            maxVisionBytes,
          )
        : null;
      if (prepared) {
        imageBlocks.push({
          type: 'image',
          source: {
            type: 'base64',
            media_type: prepared.mediaType,
            data: prepared.data.toString('base64'),
          },
        });
      } else {
        note =
          ' [note: image preview unavailable; could not be decoded or compressed for vision input]';
      }
    }

    manifestLines.push(
      `- ${record.filename} (${record.mimeType}, ${formatAttachmentSize(record.sizeBytes)}) — download: ${signedUrl}${note}`,
    );
  }

  const idsAttr = input.attachments.map((a) => a.id).join(',');
  const trimmedText = input.userText.trim();
  const intro =
    trimmedText.length > 0
      ? 'The user attached the following files. For images, you can inspect them directly above. For any file you need to process with tools, download it via its signed URL (valid for a limited time, no cookies required):'
      : 'The user sent the following attachment(s) without additional text. For images, you can inspect them directly above. For any file you need to process with tools, download it via its signed URL (valid for a limited time, no cookies required):';

  const manifestBlock = [
    `<bots_attachments ids="${idsAttr}">`,
    intro,
    ...manifestLines,
    '</bots_attachments>',
  ].join('\n');

  const textPrompt =
    trimmedText.length > 0
      ? `${trimmedText}\n\n${manifestBlock}`
      : manifestBlock;

  const contentBlocks: UserContentBlock[] = [
    ...imageBlocks,
    { type: 'text', text: textPrompt },
  ];

  return { textPrompt, contentBlocks };
}
