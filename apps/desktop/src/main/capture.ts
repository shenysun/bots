import {
  DESKTOP_CAPTURE_MAX_BYTES,
  type DesktopClipboardImageResult,
  type DesktopScreenCaptureResult,
} from '@bots/protocol';

const MAX_RESIZE_ATTEMPTS = 4;

export interface DesktopNativeImageLike {
  isEmpty(): boolean;
  getSize(): { width: number; height: number };
  toPNG(): Buffer;
  resize(options: { width?: number; height?: number }): DesktopNativeImageLike;
}

export interface DesktopClipboardLike {
  readImage(): DesktopNativeImageLike;
}

export interface DesktopScreenDisplayLike {
  readonly id: number;
  readonly size: { readonly width: number; readonly height: number };
  readonly scaleFactor?: number;
}

export interface DesktopScreenLike {
  getCursorScreenPoint(): { x: number; y: number };
  getDisplayNearestPoint(point: { x: number; y: number }): DesktopScreenDisplayLike;
}

export interface DesktopCapturerSourceLike {
  readonly id: string;
  readonly display_id: string;
  readonly thumbnail: DesktopNativeImageLike;
}

export interface DesktopCapturerLike {
  getSources(options: {
    types: ['screen'];
    thumbnailSize: { width: number; height: number };
  }): Promise<readonly DesktopCapturerSourceLike[]>;
}

export type ScreenMediaAccessStatus =
  | 'not-determined'
  | 'granted'
  | 'denied'
  | 'restricted'
  | 'unknown';

export interface DesktopSystemPreferencesLike {
  getMediaAccessStatus(mediaType: 'screen'): ScreenMediaAccessStatus;
}

export interface DesktopScreenCaptureDeps {
  readonly screen: DesktopScreenLike;
  readonly desktopCapturer: DesktopCapturerLike;
  readonly systemPreferences: DesktopSystemPreferencesLike;
  readonly maxBytes?: number;
}

export function readClipboardImage(
  clipboard: DesktopClipboardLike,
  maxBytes = DESKTOP_CAPTURE_MAX_BYTES,
): DesktopClipboardImageResult {
  try {
    const image = clipboard.readImage();
    if (!image || image.isEmpty()) {
      return { ok: false, reason: 'empty' };
    }
    const png = image.toPNG();
    if (png.byteLength === 0) {
      return { ok: false, reason: 'empty' };
    }
    if (png.byteLength > maxBytes) {
      return { ok: false, reason: 'too-large' };
    }
    const size = image.getSize();
    if (size.width <= 0 || size.height <= 0) {
      return { ok: false, reason: 'empty' };
    }
    return {
      ok: true,
      dataBase64: png.toString('base64'),
      mimeType: 'image/png',
      byteLength: png.byteLength,
      width: size.width,
      height: size.height,
    };
  } catch {
    return { ok: false, reason: 'unavailable' };
  }
}

export async function captureCursorDisplayScreen(
  deps: DesktopScreenCaptureDeps,
): Promise<DesktopScreenCaptureResult> {
  const maxBytes = deps.maxBytes ?? DESKTOP_CAPTURE_MAX_BYTES;
  let status: ScreenMediaAccessStatus;
  try {
    status = deps.systemPreferences.getMediaAccessStatus('screen');
  } catch {
    return { ok: false, reason: 'unavailable' };
  }

  if (status === 'denied' || status === 'restricted') {
    return { ok: false, reason: 'permission-denied' };
  }

  let display: DesktopScreenDisplayLike;
  try {
    const cursorPoint = deps.screen.getCursorScreenPoint();
    display = deps.screen.getDisplayNearestPoint(cursorPoint);
  } catch {
    return { ok: false, reason: 'unavailable' };
  }

  const displayId = String(display.id);
  const scaleFactor =
    typeof display.scaleFactor === 'number' && display.scaleFactor > 0
      ? display.scaleFactor
      : 1;
  const thumbnailSize = {
    width: Math.max(1, Math.round(display.size.width * scaleFactor)),
    height: Math.max(1, Math.round(display.size.height * scaleFactor)),
  };

  let sources: readonly DesktopCapturerSourceLike[];
  try {
    sources = await deps.desktopCapturer.getSources({
      types: ['screen'],
      thumbnailSize,
    });
  } catch {
    return {
      ok: false,
      reason: status === 'not-determined' ? 'permission-denied' : 'unavailable',
    };
  }

  const source = sources.find((candidate) => candidate.display_id === displayId);
  if (!source) {
    return { ok: false, reason: 'unavailable' };
  }

  let image = source.thumbnail;
  if (!image || image.isEmpty()) {
    return {
      ok: false,
      reason: status === 'not-determined' ? 'permission-denied' : 'empty',
    };
  }

  try {
    let png = image.toPNG();
    for (
      let attempt = 0;
      attempt < MAX_RESIZE_ATTEMPTS && png.byteLength > maxBytes;
      attempt += 1
    ) {
      const size = image.getSize();
      if (size.width <= 1 || size.height <= 1) {
        break;
      }
      const ratio = Math.min(0.85, Math.sqrt(maxBytes / png.byteLength) * 0.9);
      const nextWidth = Math.max(1, Math.floor(size.width * ratio));
      const nextHeight = Math.max(1, Math.floor(size.height * ratio));
      if (nextWidth === size.width && nextHeight === size.height) {
        break;
      }
      image = image.resize({ width: nextWidth, height: nextHeight });
      if (image.isEmpty()) {
        return { ok: false, reason: 'empty' };
      }
      png = image.toPNG();
    }

    if (png.byteLength === 0) {
      return { ok: false, reason: 'empty' };
    }
    if (png.byteLength > maxBytes) {
      return { ok: false, reason: 'too-large' };
    }
    const finalSize = image.getSize();
    if (finalSize.width <= 0 || finalSize.height <= 0) {
      return { ok: false, reason: 'empty' };
    }

    return {
      ok: true,
      dataBase64: png.toString('base64'),
      mimeType: 'image/png',
      byteLength: png.byteLength,
      width: finalSize.width,
      height: finalSize.height,
      displayId,
    };
  } catch {
    return { ok: false, reason: 'unavailable' };
  }
}
