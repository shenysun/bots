import { z } from 'zod';

export const DESKTOP_CAPTURE_MAX_BYTES = 20 * 1024 * 1024;

export const DesktopClipboardImageErrorReasonSchema = z.enum([
  'empty',
  'too-large',
  'unavailable',
]);

export type DesktopClipboardImageErrorReason = z.infer<
  typeof DesktopClipboardImageErrorReasonSchema
>;

export const DesktopClipboardImageResultSchema = z.discriminatedUnion('ok', [
  z
    .object({
      ok: z.literal(true),
      dataBase64: z.string().min(1),
      mimeType: z.literal('image/png'),
      byteLength: z.number().int().positive().max(DESKTOP_CAPTURE_MAX_BYTES),
      width: z.number().int().positive(),
      height: z.number().int().positive(),
    })
    .strict(),
  z
    .object({
      ok: z.literal(false),
      reason: DesktopClipboardImageErrorReasonSchema,
    })
    .strict(),
]);

export type DesktopClipboardImageResult = z.infer<
  typeof DesktopClipboardImageResultSchema
>;

export const DesktopScreenCaptureErrorReasonSchema = z.enum([
  'empty',
  'permission-denied',
  'too-large',
  'unavailable',
]);

export type DesktopScreenCaptureErrorReason = z.infer<
  typeof DesktopScreenCaptureErrorReasonSchema
>;

export const DesktopScreenCaptureResultSchema = z.discriminatedUnion('ok', [
  z
    .object({
      ok: z.literal(true),
      dataBase64: z.string().min(1),
      mimeType: z.literal('image/png'),
      byteLength: z.number().int().positive().max(DESKTOP_CAPTURE_MAX_BYTES),
      width: z.number().int().positive(),
      height: z.number().int().positive(),
      displayId: z.string().min(1),
    })
    .strict(),
  z
    .object({
      ok: z.literal(false),
      reason: DesktopScreenCaptureErrorReasonSchema,
    })
    .strict(),
]);

export type DesktopScreenCaptureResult = z.infer<
  typeof DesktopScreenCaptureResultSchema
>;

export const DesktopQuickCaptureInteractionStateSchema = z
  .object({
    suppressBlurHide: z.boolean(),
  })
  .strict();

export type DesktopQuickCaptureInteractionState = z.infer<
  typeof DesktopQuickCaptureInteractionStateSchema
>;
