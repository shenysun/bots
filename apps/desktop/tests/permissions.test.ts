import { describe, expect, it, vi } from 'vitest';
import { createDesktopPermissionRequestHandler } from '../src/main/permissions.js';

const TRUSTED_FILE_URL = 'file:///Applications/Bots.app/Contents/Resources/app.asar/dist/renderer/index.html';
const DEV_ORIGIN = 'http://localhost:5173';

function invokeHandler(
  handler: ReturnType<typeof createDesktopPermissionRequestHandler>,
  args: {
    url?: string;
    permission?: string;
    isMainFrame?: boolean;
    mediaTypes?: string[];
    requestingUrl?: string;
  },
): boolean {
  const callback = vi.fn<(granted: boolean) => void>();
  handler(
    args.url !== undefined ? { getURL: () => args.url! } : null,
    args.permission ?? 'media',
    callback,
    {
      isMainFrame: args.isMainFrame,
      mediaTypes: args.mediaTypes,
      requestingUrl: args.requestingUrl,
    },
  );
  expect(callback).toHaveBeenCalledTimes(1);
  return callback.mock.calls[0]![0];
}

describe('createDesktopPermissionRequestHandler', () => {
  const handler = createDesktopPermissionRequestHandler({
    trustedRendererFileUrl: TRUSTED_FILE_URL,
    allowedDevOrigin: DEV_ORIGIN,
  });

  it('allows audio-only media requests from trusted file:// main frame', () => {
    expect(
      invokeHandler(handler, {
        url: TRUSTED_FILE_URL,
        permission: 'media',
        isMainFrame: true,
        mediaTypes: ['audio'],
      }),
    ).toBe(true);
  });

  it('allows audio-only media requests from trusted dev origin main frame', () => {
    expect(
      invokeHandler(handler, {
        url: `${DEV_ORIGIN}/chat`,
        permission: 'media',
        isMainFrame: true,
        mediaTypes: ['audio'],
      }),
    ).toBe(true);
  });

  it('denies video and audio+video media requests', () => {
    expect(
      invokeHandler(handler, {
        url: TRUSTED_FILE_URL,
        mediaTypes: ['video'],
      }),
    ).toBe(false);
    expect(
      invokeHandler(handler, {
        url: TRUSTED_FILE_URL,
        mediaTypes: ['audio', 'video'],
      }),
    ).toBe(false);
    expect(
      invokeHandler(handler, {
        url: TRUSTED_FILE_URL,
        mediaTypes: [],
      }),
    ).toBe(false);
    expect(
      invokeHandler(handler, {
        url: TRUSTED_FILE_URL,
        mediaTypes: undefined,
      }),
    ).toBe(false);
  });

  it('denies subframe and missing isMainFrame requests', () => {
    expect(
      invokeHandler(handler, {
        url: TRUSTED_FILE_URL,
        isMainFrame: false,
        mediaTypes: ['audio'],
      }),
    ).toBe(false);
    expect(
      invokeHandler(handler, {
        url: TRUSTED_FILE_URL,
        mediaTypes: ['audio'],
      }),
    ).toBe(false);
  });

  it('denies untrusted origins even for audio-only main frame', () => {
    expect(
      invokeHandler(handler, {
        url: 'https://evil.example.com/',
        isMainFrame: true,
        mediaTypes: ['audio'],
      }),
    ).toBe(false);
    expect(
      invokeHandler(handler, {
        url: TRUSTED_FILE_URL,
        requestingUrl: 'https://evil.example.com/frame',
        isMainFrame: true,
        mediaTypes: ['audio'],
      }),
    ).toBe(false);
  });

  it('denies non-media permissions', () => {
    for (const permission of ['geolocation', 'notifications', 'clipboard-read', 'display-capture']) {
      expect(
        invokeHandler(handler, {
          url: TRUSTED_FILE_URL,
          permission,
          isMainFrame: true,
          mediaTypes: ['audio'],
        }),
      ).toBe(false);
    }
  });
});
