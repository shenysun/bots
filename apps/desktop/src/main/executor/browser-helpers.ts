import {
  DESKTOP_METADATA_BLOCKED_HOSTNAMES,
  EXECUTION_RESULT_MAX_BYTES,
  utf8ByteLength,
  type MachineToolArgsSchemas,
  type MachineToolResultSchemas,
} from '@bots/protocol';
import { assertAborted, DesktopToolError } from './types.js';

export type BrowserNavigateArgs =
  (typeof MachineToolArgsSchemas)['browser_navigate']['_output'];
export type BrowserNavigateResult =
  (typeof MachineToolResultSchemas)['browser_navigate']['_output'];
export type BrowserSnapshotArgs =
  (typeof MachineToolArgsSchemas)['browser_snapshot']['_output'];
export type BrowserSnapshotResult =
  (typeof MachineToolResultSchemas)['browser_snapshot']['_output'];
export type BrowserScreenshotArgs =
  (typeof MachineToolArgsSchemas)['browser_screenshot']['_output'];
export type BrowserScreenshotResult =
  (typeof MachineToolResultSchemas)['browser_screenshot']['_output'];
export type BrowserActArgs =
  (typeof MachineToolArgsSchemas)['browser_act']['_output'];
export type BrowserActResult =
  (typeof MachineToolResultSchemas)['browser_act']['_output'];

const DEFAULT_SCROLL_AMOUNT = 600;
const DEFAULT_WAIT_MS = 1000;

export const DEFAULT_BROWSER_VIEWPORT = { width: 1280, height: 800 } as const;
export const MAX_SCREENSHOT_WIDTH = 1280;
export const BROWSER_SCREENSHOT_JPEG_QUALITY = 75;
export const MAX_BROWSER_SNAPSHOT_BYTES = 128 * 1024;
export const MAX_BROWSER_TABS = 10;
export const DEFAULT_BROWSER_IDLE_TIMEOUT_MS = 15 * 60 * 1000;
export const DEFAULT_BROWSER_ACTION_TIMEOUT_MS = 30_000;

export const DESKTOP_BROWSER_HOST_RESOLVER_RULES =
  DESKTOP_METADATA_BLOCKED_HOSTNAMES.map(
    (host) => `MAP ${host} ~NOTFOUND`,
  ).join(', ');

export function buildDesktopBrowserLaunchArgs(): readonly string[] {
  return [`--host-resolver-rules=${DESKTOP_BROWSER_HOST_RESOLVER_RULES}`];
}

export interface BrowserLaunchOptions {
  readonly headless: false;
  readonly viewport: { readonly width: number; readonly height: number };
  readonly args?: readonly string[];
  readonly channel?: 'chrome' | 'msedge';
  readonly executablePath?: string;
}

export interface BrowserLocatorLike {
  click(options?: { timeout?: number; signal?: AbortSignal }): Promise<void>;
  fill(
    value: string,
    options?: { timeout?: number; signal?: AbortSignal },
  ): Promise<void>;
  pressSequentially(
    text: string,
    options?: { timeout?: number; signal?: AbortSignal },
  ): Promise<void>;
  press(
    key: string,
    options?: { timeout?: number; signal?: AbortSignal },
  ): Promise<void>;
  selectOption(
    value: string,
    options?: { timeout?: number; signal?: AbortSignal },
  ): Promise<string[]>;
  hover(options?: { timeout?: number; signal?: AbortSignal }): Promise<void>;
  waitFor(options?: {
    state?: 'attached' | 'detached' | 'visible' | 'hidden';
    timeout?: number;
    signal?: AbortSignal;
  }): Promise<void>;
}

export interface BrowserPageLike {
  url(): string;
  title(): Promise<string>;
  isClosed(): boolean;
  goto(
    url: string,
    options?: {
      waitUntil?: 'load' | 'domcontentloaded' | 'networkidle' | 'commit';
      timeout?: number;
      signal?: AbortSignal;
    },
  ): Promise<unknown>;
  goBack(options?: { timeout?: number; signal?: AbortSignal }): Promise<unknown>;
  goForward(options?: {
    timeout?: number;
    signal?: AbortSignal;
  }): Promise<unknown>;
  reload(options?: { timeout?: number; signal?: AbortSignal }): Promise<unknown>;
  bringToFront(): Promise<void>;
  close(): Promise<void>;
  on(event: 'close', listener: () => void): void;
  ariaSnapshot(options?: {
    mode?: 'ai' | 'default';
    timeout?: number;
    signal?: AbortSignal;
  }): Promise<string>;
  screenshot(options?: {
    type?: 'jpeg' | 'png';
    quality?: number;
    fullPage?: boolean;
    timeout?: number;
    signal?: AbortSignal;
  }): Promise<Buffer>;
  getByRef(ref: string): BrowserLocatorLike;
  readonly keyboard: {
    press(key: string): Promise<void>;
    type(text: string): Promise<void>;
  };
  readonly mouse: {
    wheel(deltaX: number, deltaY: number): Promise<void>;
  };
}

export interface BrowserFrameLike {
  page(): BrowserPageLike;
  parentFrame(): BrowserFrameLike | null;
}

export interface BrowserRequestLike {
  url(): string;
  isNavigationRequest(): boolean;
  frame(): BrowserFrameLike;
}

export interface BrowserRouteLike {
  abort(errorCode?: string): Promise<void>;
  continue(): Promise<void>;
}

export type BrowserRouteHandler = (
  route: BrowserRouteLike,
  request: BrowserRequestLike,
) => Promise<void> | void;

export interface BrowserContextLike {
  pages(): BrowserPageLike[];
  newPage(): Promise<BrowserPageLike>;
  route(url: string, handler: BrowserRouteHandler): Promise<unknown>;
  on(event: 'close', listener: () => void): void;
  close(): Promise<void>;
}

export interface BrowserLauncherLike {
  launchPersistentContext(
    userDataDir: string,
    options: BrowserLaunchOptions,
  ): Promise<BrowserContextLike>;
}

export type JpegResizer = (
  buffer: Buffer,
  maxWidth: number,
  quality: number,
) => { readonly buffer: Buffer; readonly width: number; readonly height: number };

export function createPlaywrightBrowserLauncher(): BrowserLauncherLike {
  return {
    async launchPersistentContext(userDataDir, options) {
      const { chromium } = await import('playwright-core');
      // Never set proxy/--proxy-server or serviceWorkers: 'block' on Desktop Host (ADR-0021).
      const args = [...(options.args ?? buildDesktopBrowserLaunchArgs())];
      return chromium.launchPersistentContext(userDataDir, {
        headless: options.headless,
        viewport: options.viewport,
        args,
        ...(options.channel ? { channel: options.channel } : {}),
        ...(options.executablePath
          ? { executablePath: options.executablePath }
          : {}),
      });
    },
  };
}

export function assertDesktopBrowserHttpUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    throw new DesktopToolError('VALIDATION_ERROR', 'URL must not be empty.');
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new DesktopToolError(
      'VALIDATION_ERROR',
      `Invalid URL "${rawUrl}". Only http:// and https:// URLs are allowed.`,
    );
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new DesktopToolError(
      'VALIDATION_ERROR',
      `Unsupported URL scheme "${parsed.protocol}". Only http: and https: URLs are allowed.`,
    );
  }
  return parsed.toString();
}

export function parseJpegDimensions(
  buffer: Buffer,
): { readonly width: number; readonly height: number } {
  if (buffer.length < 4 || buffer[0] !== 0xff || buffer[1] !== 0xd8) {
    return { width: 0, height: 0 };
  }
  let offset = 2;
  while (offset + 4 <= buffer.length) {
    if (buffer[offset] !== 0xff) {
      offset += 1;
      continue;
    }
    const marker = buffer[offset + 1];
    if (marker === undefined) break;
    // Skip padding 0xFF bytes
    if (marker === 0xff) {
      offset += 1;
      continue;
    }
    // Standalone markers without length
    if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7)) {
      offset += 2;
      continue;
    }
    const segmentLength = buffer.readUInt16BE(offset + 2);
    if (segmentLength < 2 || offset + 2 + segmentLength > buffer.length) {
      break;
    }
    // SOF0..SOF3, SOF5..SOF7, SOF9..SOF11, SOF13..SOF15
    const isSof =
      (marker >= 0xc0 && marker <= 0xc3) ||
      (marker >= 0xc5 && marker <= 0xc7) ||
      (marker >= 0xc9 && marker <= 0xcb) ||
      (marker >= 0xcd && marker <= 0xcf);
    if (isSof && offset + 9 <= buffer.length) {
      const height = buffer.readUInt16BE(offset + 5);
      const width = buffer.readUInt16BE(offset + 7);
      return { width, height };
    }
    offset += 2 + segmentLength;
  }
  return { width: 0, height: 0 };
}

export function assertScreenshotPayloadBudget(base64: string): void {
  // Reserve headroom for surrounding JSON envelope fields.
  const maxBase64Bytes = EXECUTION_RESULT_MAX_BYTES - 32 * 1024;
  if (utf8ByteLength(base64) > maxBase64Bytes) {
    throw new DesktopToolError(
      'PAYLOAD_TOO_LARGE',
      'Browser screenshot exceeds maximum execution result payload size.',
    );
  }
}

export async function captureBrowserScreenshot(
  page: BrowserPageLike,
  fullPage: boolean,
  resizeJpeg: JpegResizer | undefined,
  signal?: AbortSignal,
): Promise<BrowserScreenshotResult> {
  const rawBuffer = await page.screenshot({
    type: 'jpeg',
    quality: BROWSER_SCREENSHOT_JPEG_QUALITY,
    fullPage,
    timeout: DEFAULT_BROWSER_ACTION_TIMEOUT_MS,
    signal,
  });

  let finalBuffer = rawBuffer;
  let { width, height } = parseJpegDimensions(rawBuffer);
  if (resizeJpeg) {
    const resized = resizeJpeg(
      rawBuffer,
      MAX_SCREENSHOT_WIDTH,
      BROWSER_SCREENSHOT_JPEG_QUALITY,
    );
    finalBuffer = resized.buffer;
    width = resized.width;
    height = resized.height;
  }

  const base64 = finalBuffer.toString('base64');
  assertScreenshotPayloadBudget(base64);

  return {
    url: page.url(),
    title: await page.title(),
    mimeType: 'image/jpeg',
    base64,
    width,
    height,
  };
}

export function normalizeBrowserError(error: unknown, fallback: string): DesktopToolError {
  if (error instanceof DesktopToolError) {
    return error;
  }
  const message = error instanceof Error ? error.message : fallback;
  if (/timeout/i.test(message)) {
    return new DesktopToolError('TIMEOUT', message);
  }
  return new DesktopToolError('EXECUTION_ERROR', message || fallback);
}

export async function launchBrowserWithFallback(
  launcher: BrowserLauncherLike,
  profileDir: string,
  env: Readonly<Record<string, string | undefined>>,
): Promise<BrowserContextLike> {
  const launchArgs = buildDesktopBrowserLaunchArgs();
  const candidates: BrowserLaunchOptions[] = [
    {
      headless: false,
      viewport: DEFAULT_BROWSER_VIEWPORT,
      args: launchArgs,
      channel: 'chrome',
    },
    {
      headless: false,
      viewport: DEFAULT_BROWSER_VIEWPORT,
      args: launchArgs,
      channel: 'msedge',
    },
  ];

  const overridePath = env.BOTS_BROWSER_EXECUTABLE_PATH?.trim();
  if (overridePath) {
    candidates.push({
      headless: false,
      viewport: DEFAULT_BROWSER_VIEWPORT,
      args: launchArgs,
      executablePath: overridePath,
    });
  }

  const errors: string[] = [];
  for (const candidate of candidates) {
    try {
      return await launcher.launchPersistentContext(profileDir, candidate);
    } catch (err) {
      const label = candidate.channel ?? candidate.executablePath ?? 'unknown';
      const msg = err instanceof Error ? err.message : String(err);
      errors.push(`${label}: ${msg}`);
    }
  }

  throw new DesktopToolError(
    'BROWSER_UNAVAILABLE',
    `No supported browser could be launched (tried Chrome, Microsoft Edge, and BOTS_BROWSER_EXECUTABLE_PATH). Install Google Chrome or Microsoft Edge, or set BOTS_BROWSER_EXECUTABLE_PATH. Details: ${errors.join('; ')}`,
  );
}

function requireRef(ref: string | undefined, action: string): string {
  if (!ref) {
    throw new DesktopToolError(
      'VALIDATION_ERROR',
      `browser_act "${action}" requires ref from browser_snapshot.`,
    );
  }
  return ref;
}

function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  assertAborted(signal);
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      try {
        assertAborted(signal);
      } catch (err) {
        reject(err);
      }
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export async function performBrowserAction(
  page: BrowserPageLike,
  args: BrowserActArgs,
  timeout: number,
  signal?: AbortSignal,
): Promise<void> {
  switch (args.action) {
    case 'click': {
      const ref = requireRef(args.ref, 'click');
      await page.getByRef(ref).click({ timeout, signal });
      return;
    }
    case 'fill': {
      const ref = requireRef(args.ref, 'fill');
      const value = args.text ?? args.value;
      if (value === undefined) {
        throw new DesktopToolError(
          'VALIDATION_ERROR',
          'browser_act "fill" requires text or value.',
        );
      }
      await page.getByRef(ref).fill(value, { timeout, signal });
      return;
    }
    case 'type': {
      const text = args.text ?? args.value;
      if (text === undefined) {
        throw new DesktopToolError(
          'VALIDATION_ERROR',
          'browser_act "type" requires text.',
        );
      }
      if (args.ref) {
        await page.getByRef(args.ref).pressSequentially(text, { timeout, signal });
      } else {
        await page.keyboard.type(text);
      }
      return;
    }
    case 'press': {
      if (!args.key) {
        throw new DesktopToolError(
          'VALIDATION_ERROR',
          'browser_act "press" requires key.',
        );
      }
      if (args.ref) {
        await page.getByRef(args.ref).press(args.key, { timeout, signal });
      } else {
        await page.keyboard.press(args.key);
      }
      return;
    }
    case 'select': {
      const ref = requireRef(args.ref, 'select');
      const value = args.value ?? args.text;
      if (value === undefined) {
        throw new DesktopToolError(
          'VALIDATION_ERROR',
          'browser_act "select" requires value.',
        );
      }
      await page.getByRef(ref).selectOption(value, { timeout, signal });
      return;
    }
    case 'hover': {
      const ref = requireRef(args.ref, 'hover');
      await page.getByRef(ref).hover({ timeout, signal });
      return;
    }
    case 'scroll': {
      const direction = args.direction ?? 'down';
      const amount = args.amount ?? DEFAULT_SCROLL_AMOUNT;
      const deltaX =
        direction === 'left' ? -amount : direction === 'right' ? amount : 0;
      const deltaY =
        direction === 'up' ? -amount : direction === 'down' ? amount : 0;
      await page.mouse.wheel(deltaX, deltaY);
      return;
    }
    case 'wait': {
      if (args.ref) {
        await page.getByRef(args.ref).waitFor({
          state: 'visible',
          timeout,
          signal,
        });
        return;
      }
      const waitMs = args.timeoutMs ?? DEFAULT_WAIT_MS;
      await sleepWithAbort(waitMs, signal);
      return;
    }
  }
}
