import { describe, expect, it } from 'vitest';
import {
  DESKTOP_CAPTURE_MAX_BYTES,
  DesktopClipboardImageResultSchema,
  DesktopQuickCaptureInteractionStateSchema,
  DesktopScreenCaptureResultSchema,
} from '../src/index.js';

describe('desktop-capture protocol schemas', () => {
  it('defines a 20 MiB max capture byte limit', () => {
    expect(DESKTOP_CAPTURE_MAX_BYTES).toBe(20 * 1024 * 1024);
  });

  it('validates clipboard image success and error payloads', () => {
    expect(
      DesktopClipboardImageResultSchema.parse({
        ok: true,
        dataBase64: 'iVBORw0KGgo=',
        mimeType: 'image/png',
        byteLength: 8,
        width: 120,
        height: 80,
      }),
    ).toEqual({
      ok: true,
      dataBase64: 'iVBORw0KGgo=',
      mimeType: 'image/png',
      byteLength: 8,
      width: 120,
      height: 80,
    });

    for (const reason of ['empty', 'too-large', 'unavailable'] as const) {
      expect(
        DesktopClipboardImageResultSchema.parse({ ok: false, reason }),
      ).toEqual({ ok: false, reason });
    }

    expect(
      DesktopClipboardImageResultSchema.safeParse({
        ok: true,
        dataBase64: 'iVBORw0KGgo=',
        mimeType: 'image/jpeg',
        byteLength: 8,
        width: 120,
        height: 80,
      }).success,
    ).toBe(false);

    expect(
      DesktopClipboardImageResultSchema.safeParse({
        ok: true,
        dataBase64: 'iVBORw0KGgo=',
        mimeType: 'image/png',
        byteLength: DESKTOP_CAPTURE_MAX_BYTES + 1,
        width: 120,
        height: 80,
      }).success,
    ).toBe(false);

    expect(
      DesktopClipboardImageResultSchema.safeParse({
        ok: false,
        reason: 'permission-denied',
      }).success,
    ).toBe(false);
  });

  it('validates screen capture success and error payloads', () => {
    expect(
      DesktopScreenCaptureResultSchema.parse({
        ok: true,
        dataBase64: 'iVBORw0KGgo=',
        mimeType: 'image/png',
        byteLength: 1024,
        width: 1440,
        height: 900,
        displayId: '69733248',
      }),
    ).toEqual({
      ok: true,
      dataBase64: 'iVBORw0KGgo=',
      mimeType: 'image/png',
      byteLength: 1024,
      width: 1440,
      height: 900,
      displayId: '69733248',
    });

    for (const reason of [
      'empty',
      'permission-denied',
      'too-large',
      'unavailable',
    ] as const) {
      expect(
        DesktopScreenCaptureResultSchema.parse({ ok: false, reason }),
      ).toEqual({ ok: false, reason });
    }

    expect(
      DesktopScreenCaptureResultSchema.safeParse({
        ok: true,
        dataBase64: 'iVBORw0KGgo=',
        mimeType: 'image/png',
        byteLength: 1024,
        width: 1440,
        height: 900,
        displayId: '',
      }).success,
    ).toBe(false);
  });

  it('validates quick-capture interaction state strictly', () => {
    expect(
      DesktopQuickCaptureInteractionStateSchema.parse({
        suppressBlurHide: true,
      }),
    ).toEqual({ suppressBlurHide: true });

    expect(
      DesktopQuickCaptureInteractionStateSchema.safeParse({
        suppressBlurHide: 'yes',
      }).success,
    ).toBe(false);

    expect(
      DesktopQuickCaptureInteractionStateSchema.safeParse({
        suppressBlurHide: false,
        extra: true,
      }).success,
    ).toBe(false);
  });
});
