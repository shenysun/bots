import { z } from 'zod';
import { ExecutionErrorCodeSchema } from './execution.js';

export const BROWSER_LIVE_HANDOFF_TTL_MS = 10 * 60 * 1000;
export const BROWSER_LIVE_IDLE_TIMEOUT_MS = 5 * 60 * 1000;
export const BROWSER_LIVE_MAX_LEASE_MS = 10 * 60 * 1000;
export const BROWSER_LIVE_WS_MAX_PAYLOAD_BYTES = 2 * 1024 * 1024;
export const BROWSER_LIVE_MAX_META_BYTES = 16 * 1024;
export const BROWSER_LIVE_MAX_JPEG_BYTES = 1536 * 1024;
export const BROWSER_LIVE_WS_PATH = '/ws/browser-live' as const;

export const BrowserLiveModeSchema = z.enum(['view', 'takeover']);
export type BrowserLiveMode = z.infer<typeof BrowserLiveModeSchema>;

/**
 * Tool input for `browser_request_handoff`. Strictly rejects extra keys so the
 * model can never supply `threadId` or `tabId` (both are server-bound).
 */
export const BrowserRequestHandoffInputSchema = z
  .object({
    reason: z.string().trim().min(1).max(200),
    prompt: z.string().trim().min(1).max(1000),
  })
  .strict();
export type BrowserRequestHandoffInput = z.infer<
  typeof BrowserRequestHandoffInputSchema
>;

export const BrowserRequestHandoffResultSchema = z.object({
  resumed: z.boolean(),
  url: z.string(),
  title: z.string(),
});
export type BrowserRequestHandoffResult = z.infer<
  typeof BrowserRequestHandoffResultSchema
>;

/** Server-side Handoff Registry binding connecting ApprovalCoordinator and live view. */
export const HandoffRegistryEntrySchema = z.object({
  userId: z.string().min(1),
  threadId: z.string().min(1),
  runId: z.string().min(1),
  botId: z.string().min(1),
  approvalId: z.string().min(1),
  liveSessionId: z.string().min(1),
  tabId: z.string().min(1),
  expiresAt: z.string(),
});
export type HandoffRegistryEntry = z.infer<typeof HandoffRegistryEntrySchema>;

export const BrowserLiveOpenParamsSchema = z.object({
  threadId: z.string().trim().min(1).max(128),
  approvalId: z.string().trim().min(1).max(128),
  mode: BrowserLiveModeSchema.default('takeover'),
});
export type BrowserLiveOpenParams = z.infer<typeof BrowserLiveOpenParamsSchema>;

export const BrowserLiveOpenResultSchema = z.object({
  ticket: z.string().min(1),
  expiresAt: z.string(),
  liveSessionId: z.string().min(1),
  mode: BrowserLiveModeSchema,
  wsPath: z.literal(BROWSER_LIVE_WS_PATH),
});
export type BrowserLiveOpenResult = z.infer<typeof BrowserLiveOpenResultSchema>;

export interface BrowserLiveWsMethodMap {
  'browserLive.open': {
    params: BrowserLiveOpenParams;
    result: BrowserLiveOpenResult;
  };
}

export const BrowserLiveMouseButtonSchema = z.enum([
  'left',
  'right',
  'middle',
  'none',
]);
export type BrowserLiveMouseButton = z.infer<
  typeof BrowserLiveMouseButtonSchema
>;

export const BrowserLiveStartCommandSchema = z.object({
  type: z.literal('start'),
  liveSessionId: z.string().min(1),
  threadId: z.string().min(1),
  tabId: z.string().min(1),
  mode: BrowserLiveModeSchema,
  maxWidth: z.number().int().positive().max(3840).optional(),
  maxHeight: z.number().int().positive().max(2160).optional(),
  quality: z.number().int().min(1).max(100).optional(),
});

export const BrowserLiveAckCommandSchema = z.object({
  type: z.literal('ack'),
  seq: z.number().int().nonnegative(),
});

export const BrowserLiveMouseCommandSchema = z.object({
  type: z.literal('input_mouse'),
  event: z.enum(['click', 'down', 'up', 'move']),
  x: z.number().finite(),
  y: z.number().finite(),
  button: BrowserLiveMouseButtonSchema.default('left'),
  clickCount: z.number().int().min(0).max(3).default(1),
  modifiers: z.number().int().min(0).max(15).optional(),
});

export const BrowserLiveWheelCommandSchema = z.object({
  type: z.literal('input_wheel'),
  x: z.number().finite(),
  y: z.number().finite(),
  deltaX: z.number().finite(),
  deltaY: z.number().finite(),
  modifiers: z.number().int().min(0).max(15).optional(),
});

export const BrowserLiveKeyCommandSchema = z.object({
  type: z.literal('input_key'),
  event: z.enum(['keyDown', 'keyUp']),
  key: z.string().min(1).max(64),
  code: z.string().min(1).max(64).optional(),
  text: z.string().max(64).optional(),
  modifiers: z.number().int().min(0).max(15).optional(),
});

export const BrowserLiveInsertTextCommandSchema = z.object({
  type: z.literal('input_text'),
  text: z.string().min(1).max(4096),
});

export const BrowserLiveSetModeCommandSchema = z.object({
  type: z.literal('set_mode'),
  mode: BrowserLiveModeSchema,
});

export const BrowserLiveStopCommandSchema = z.object({
  type: z.literal('stop'),
  reason: z.string().max(200).optional(),
});

export const BrowserLiveBridgeCommandSchema = z.discriminatedUnion('type', [
  BrowserLiveStartCommandSchema,
  BrowserLiveAckCommandSchema,
  BrowserLiveMouseCommandSchema,
  BrowserLiveWheelCommandSchema,
  BrowserLiveKeyCommandSchema,
  BrowserLiveInsertTextCommandSchema,
  BrowserLiveSetModeCommandSchema,
  BrowserLiveStopCommandSchema,
]);
export type BrowserLiveBridgeCommand = z.infer<
  typeof BrowserLiveBridgeCommandSchema
>;

/** Commands a browser viewer client may send over `/ws/browser-live` (excludes `start` and `ack`). */
export const BrowserLiveClientCommandSchema = z.discriminatedUnion('type', [
  BrowserLiveMouseCommandSchema,
  BrowserLiveWheelCommandSchema,
  BrowserLiveKeyCommandSchema,
  BrowserLiveInsertTextCommandSchema,
  BrowserLiveSetModeCommandSchema,
  BrowserLiveStopCommandSchema,
]);
export type BrowserLiveClientCommand = z.infer<
  typeof BrowserLiveClientCommandSchema
>;

export interface BrowserLiveClientRect {
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
}

/**
 * Converts client pointer coordinates over an `object-fit: contain` frame element
 * into main-frame viewport CSS pixels using CDP screencast metadata.
 * Returns `null` if the pointer falls inside letterbox/pillarbox margins, the
 * `offsetTop` chrome strip, or when dimensions are invalid.
 */
export function mapClientPointToViewport(
  clientX: number,
  clientY: number,
  rect: BrowserLiveClientRect,
  meta: Pick<
    BrowserLiveFrameMeta,
    'width' | 'height' | 'offsetTop' | 'pageScaleFactor' | 'deviceWidth' | 'deviceHeight'
  >,
): { x: number; y: number } | null {
  if (
    rect.width <= 0 ||
    rect.height <= 0 ||
    meta.width <= 0 ||
    meta.height <= 0 ||
    meta.deviceWidth <= 0 ||
    meta.deviceHeight <= 0 ||
    meta.pageScaleFactor <= 0
  ) {
    return null;
  }
  const imgAspect = meta.width / meta.height;
  const boxAspect = rect.width / rect.height;
  let renderWidth: number;
  let renderHeight: number;
  let padX: number;
  let padY: number;
  if (boxAspect > imgAspect) {
    renderHeight = rect.height;
    renderWidth = renderHeight * imgAspect;
    padX = (rect.width - renderWidth) / 2;
    padY = 0;
  } else {
    renderWidth = rect.width;
    renderHeight = renderWidth / imgAspect;
    padX = 0;
    padY = (rect.height - renderHeight) / 2;
  }
  const relX = clientX - rect.left - padX;
  const relY = clientY - rect.top - padY;
  if (relX < 0 || relX > renderWidth || relY < 0 || relY > renderHeight) {
    return null;
  }
  const u = relX / renderWidth;
  const v = relY / renderHeight;
  const rawY = (v * meta.deviceHeight - meta.offsetTop) / meta.pageScaleFactor;
  if (rawY < 0) {
    return null;
  }
  const x = (u * meta.deviceWidth) / meta.pageScaleFactor;
  return { x: Math.round(x * 100) / 100, y: Math.round(rawY * 100) / 100 };
}

export const BrowserLiveFrameMetaSchema = z.object({
  seq: z.number().int().nonnegative(),
  timestampMs: z.number().finite(),
  width: z.number().int().positive(),
  height: z.number().int().positive(),
  offsetTop: z.number().finite(),
  pageScaleFactor: z.number().finite().positive(),
  deviceWidth: z.number().finite().positive(),
  deviceHeight: z.number().finite().positive(),
  url: z.string(),
  title: z.string(),
  tabId: z.string().min(1),
  mode: BrowserLiveModeSchema,
  jpegByteLength: z.number().int().positive().max(BROWSER_LIVE_MAX_JPEG_BYTES),
});
export type BrowserLiveFrameMeta = z.infer<typeof BrowserLiveFrameMetaSchema>;

export const BrowserLiveBridgeReadySchema = z.object({
  type: z.literal('ready'),
  liveSessionId: z.string().min(1),
  tabId: z.string().min(1),
  url: z.string(),
  title: z.string(),
  mode: BrowserLiveModeSchema,
});

export const BrowserLiveBridgeFrameSchema = z.object({
  type: z.literal('frame'),
  meta: BrowserLiveFrameMetaSchema,
  dataBase64: z.string().min(1),
});

export const BrowserLiveBridgeAckEventSchema = z.object({
  type: z.literal('ack'),
  seq: z.number().int().nonnegative(),
});

export const BrowserLiveBridgeErrorSchema = z.object({
  type: z.literal('error'),
  code: ExecutionErrorCodeSchema,
  message: z.string(),
  fatal: z.boolean().optional(),
});

export const BrowserLiveBridgeStoppedSchema = z.object({
  type: z.literal('stopped'),
  reason: z.string().max(200).optional(),
});

export const BrowserLiveBridgeModeSchema = z.object({
  type: z.literal('mode'),
  mode: BrowserLiveModeSchema,
});

export const BrowserLiveBridgeEventSchema = z.discriminatedUnion('type', [
  BrowserLiveBridgeReadySchema,
  BrowserLiveBridgeFrameSchema,
  BrowserLiveBridgeAckEventSchema,
  BrowserLiveBridgeModeSchema,
  BrowserLiveBridgeErrorSchema,
  BrowserLiveBridgeStoppedSchema,
]);
export type BrowserLiveBridgeEvent = z.infer<
  typeof BrowserLiveBridgeEventSchema
>;

/** Server-to-client JSON control messages sent over `/ws/browser-live`. */
export const BrowserLiveServerReadyMessageSchema = BrowserLiveBridgeReadySchema;
export const BrowserLiveServerFallbackScreenshotMessageSchema = z.object({
  type: z.literal('fallback_screenshot'),
  url: z.string(),
  title: z.string(),
  mimeType: z.string(),
  base64: z.string(),
  width: z.number().int().nonnegative(),
  height: z.number().int().nonnegative(),
  reason: z.string(),
});
export const BrowserLiveServerUnavailableMessageSchema = z.object({
  type: z.literal('unavailable'),
  reason: z.string(),
});
export const BrowserLiveServerModeMessageSchema = BrowserLiveBridgeModeSchema;
export const BrowserLiveServerInputRejectedMessageSchema = z.object({
  type: z.literal('input_rejected'),
  code: z.string(),
  message: z.string(),
});
export const BrowserLiveServerMessageSchema = z.discriminatedUnion('type', [
  BrowserLiveServerReadyMessageSchema,
  BrowserLiveServerFallbackScreenshotMessageSchema,
  BrowserLiveServerUnavailableMessageSchema,
  BrowserLiveServerModeMessageSchema,
  BrowserLiveServerInputRejectedMessageSchema,
]);
export type BrowserLiveReadyMessage = z.infer<
  typeof BrowserLiveServerReadyMessageSchema
>;
export type BrowserLiveFallbackScreenshotMessage = z.infer<
  typeof BrowserLiveServerFallbackScreenshotMessageSchema
>;
export type BrowserLiveUnavailableMessage = z.infer<
  typeof BrowserLiveServerUnavailableMessageSchema
>;
export type BrowserLiveModeMessage = z.infer<
  typeof BrowserLiveServerModeMessageSchema
>;
export type BrowserLiveInputRejectedMessage = z.infer<
  typeof BrowserLiveServerInputRejectedMessageSchema
>;
export type BrowserLiveServerMessage = z.infer<
  typeof BrowserLiveServerMessageSchema
>;

export type BrowserLiveEnvelopeErrorCode =
  | 'INVALID_LENGTH'
  | 'META_TOO_LARGE'
  | 'JPEG_TOO_LARGE'
  | 'PAYLOAD_TOO_LARGE'
  | 'TRUNCATED_OR_TRAILING_BYTES'
  | 'INVALID_META_JSON'
  | 'INVALID_META_SCHEMA'
  | 'JPEG_LENGTH_MISMATCH';

export type BrowserLiveEnvelopeEncodeResult =
  | { ok: true; bytes: Uint8Array }
  | { ok: false; error: BrowserLiveEnvelopeErrorCode; message: string };

export type BrowserLiveEnvelopeDecodeResult =
  | { ok: true; meta: BrowserLiveFrameMeta; jpeg: Uint8Array }
  | { ok: false; error: BrowserLiveEnvelopeErrorCode; message: string };

const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder('utf-8', { fatal: true });

/**
 * Encodes a `/ws/browser-live` binary frame envelope:
 * `[uint32 BE metaLength][UTF-8 JSON meta][uint32 BE jpegLength][JPEG bytes]`
 */
export function encodeBrowserLiveFrameEnvelope(
  meta: BrowserLiveFrameMeta,
  jpeg: Uint8Array,
): BrowserLiveEnvelopeEncodeResult {
  if (jpeg.byteLength === 0) {
    return { ok: false, error: 'INVALID_LENGTH', message: 'JPEG payload is empty.' };
  }
  if (jpeg.byteLength > BROWSER_LIVE_MAX_JPEG_BYTES) {
    return {
      ok: false,
      error: 'JPEG_TOO_LARGE',
      message: `JPEG payload (${jpeg.byteLength}) exceeds ${BROWSER_LIVE_MAX_JPEG_BYTES} bytes.`,
    };
  }
  if (meta.jpegByteLength !== jpeg.byteLength) {
    return {
      ok: false,
      error: 'JPEG_LENGTH_MISMATCH',
      message: `meta.jpegByteLength (${meta.jpegByteLength}) does not match JPEG byteLength (${jpeg.byteLength}).`,
    };
  }
  const parsedMeta = BrowserLiveFrameMetaSchema.safeParse(meta);
  if (!parsedMeta.success) {
    return {
      ok: false,
      error: 'INVALID_META_SCHEMA',
      message: parsedMeta.error.issues[0]?.message ?? 'Invalid frame metadata.',
    };
  }
  const metaBytes = utf8Encoder.encode(JSON.stringify(parsedMeta.data));
  if (metaBytes.byteLength > BROWSER_LIVE_MAX_META_BYTES) {
    return {
      ok: false,
      error: 'META_TOO_LARGE',
      message: `Metadata (${metaBytes.byteLength}) exceeds ${BROWSER_LIVE_MAX_META_BYTES} bytes.`,
    };
  }
  const totalBytes = 8 + metaBytes.byteLength + jpeg.byteLength;
  if (totalBytes > BROWSER_LIVE_WS_MAX_PAYLOAD_BYTES) {
    return {
      ok: false,
      error: 'PAYLOAD_TOO_LARGE',
      message: `Envelope (${totalBytes}) exceeds ${BROWSER_LIVE_WS_MAX_PAYLOAD_BYTES} bytes.`,
    };
  }

  const out = new Uint8Array(totalBytes);
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
  view.setUint32(0, metaBytes.byteLength, false);
  out.set(metaBytes, 4);
  view.setUint32(4 + metaBytes.byteLength, jpeg.byteLength, false);
  out.set(jpeg, 8 + metaBytes.byteLength);
  return { ok: true, bytes: out };
}

/**
 * Decodes a `/ws/browser-live` binary frame envelope without throwing.
 * Fails closed on any length mismatch, oversize header, invalid JSON, or schema error.
 */
export function decodeBrowserLiveFrameEnvelope(
  bytes: Uint8Array,
): BrowserLiveEnvelopeDecodeResult {
  if (bytes.byteLength > BROWSER_LIVE_WS_MAX_PAYLOAD_BYTES) {
    return {
      ok: false,
      error: 'PAYLOAD_TOO_LARGE',
      message: `Envelope (${bytes.byteLength}) exceeds ${BROWSER_LIVE_WS_MAX_PAYLOAD_BYTES} bytes.`,
    };
  }
  if (bytes.byteLength < 8) {
    return {
      ok: false,
      error: 'INVALID_LENGTH',
      message: 'Envelope must be at least 8 bytes.',
    };
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const metaLength = view.getUint32(0, false);
  if (metaLength === 0) {
    return { ok: false, error: 'INVALID_LENGTH', message: 'Metadata length is 0.' };
  }
  if (metaLength > BROWSER_LIVE_MAX_META_BYTES) {
    return {
      ok: false,
      error: 'META_TOO_LARGE',
      message: `Metadata (${metaLength}) exceeds ${BROWSER_LIVE_MAX_META_BYTES} bytes.`,
    };
  }
  if (4 + metaLength + 4 > bytes.byteLength) {
    return {
      ok: false,
      error: 'TRUNCATED_OR_TRAILING_BYTES',
      message: 'Envelope truncated before JPEG length header.',
    };
  }

  const jpegLength = view.getUint32(4 + metaLength, false);
  if (jpegLength === 0) {
    return { ok: false, error: 'INVALID_LENGTH', message: 'JPEG length is 0.' };
  }
  if (jpegLength > BROWSER_LIVE_MAX_JPEG_BYTES) {
    return {
      ok: false,
      error: 'JPEG_TOO_LARGE',
      message: `JPEG (${jpegLength}) exceeds ${BROWSER_LIVE_MAX_JPEG_BYTES} bytes.`,
    };
  }
  const expectedTotal = 8 + metaLength + jpegLength;
  if (expectedTotal !== bytes.byteLength) {
    return {
      ok: false,
      error: 'TRUNCATED_OR_TRAILING_BYTES',
      message: `Expected ${expectedTotal} bytes but received ${bytes.byteLength}.`,
    };
  }

  let parsedJson: unknown;
  try {
    const metaText = utf8Decoder.decode(bytes.subarray(4, 4 + metaLength));
    parsedJson = JSON.parse(metaText);
  } catch {
    return {
      ok: false,
      error: 'INVALID_META_JSON',
      message: 'Frame metadata is not valid UTF-8 JSON.',
    };
  }

  const parsedMeta = BrowserLiveFrameMetaSchema.safeParse(parsedJson);
  if (!parsedMeta.success) {
    return {
      ok: false,
      error: 'INVALID_META_SCHEMA',
      message: parsedMeta.error.issues[0]?.message ?? 'Invalid frame metadata.',
    };
  }
  if (parsedMeta.data.jpegByteLength !== jpegLength) {
    return {
      ok: false,
      error: 'JPEG_LENGTH_MISMATCH',
      message: `meta.jpegByteLength (${parsedMeta.data.jpegByteLength}) does not match frame jpegLength (${jpegLength}).`,
    };
  }

  return {
    ok: true,
    meta: parsedMeta.data,
    jpeg: bytes.subarray(8 + metaLength, expectedTotal),
  };
}
