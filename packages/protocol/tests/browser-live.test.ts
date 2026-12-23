import { describe, expect, it } from 'vitest';
import {
  BROWSER_LIVE_MAX_JPEG_BYTES,
  BROWSER_LIVE_MAX_META_BYTES,
  BROWSER_LIVE_WS_MAX_PAYLOAD_BYTES,
  BrowserLiveBridgeCommandSchema,
  BrowserLiveBridgeEventSchema,
  BrowserLiveOpenParamsSchema,
  BrowserLiveOpenResultSchema,
  BrowserRequestHandoffInputSchema,
  BrowserRequestHandoffResultSchema,
  ExecutionApprovalCategorySchema,
  ExecutionErrorCodeSchema,
  HandoffRegistryEntrySchema,
  TicketPurposeSchema,
  decodeBrowserLiveFrameEnvelope,
  encodeBrowserLiveFrameEnvelope,
  type BrowserLiveFrameMeta,
} from '../src/index.js';

function makeMeta(
  jpegByteLength: number,
  overrides?: Partial<BrowserLiveFrameMeta>,
): BrowserLiveFrameMeta {
  return {
    seq: 1,
    timestampMs: 1_700_000_000_000,
    width: 1280,
    height: 720,
    offsetTop: 0,
    pageScaleFactor: 1,
    deviceWidth: 1280,
    deviceHeight: 720,
    url: 'https://example.com/login',
    title: 'Login',
    tabId: 'tab-1',
    mode: 'takeover',
    jpegByteLength,
    ...overrides,
  };
}

describe('browser-live protocol contracts', () => {
  it('includes human_handoff approval category, BROWSER_TAKEOVER_ACTIVE error code, and browser_live ticket purpose', () => {
    expect(ExecutionApprovalCategorySchema.parse('human_handoff')).toBe(
      'human_handoff',
    );
    expect(ExecutionErrorCodeSchema.parse('BROWSER_TAKEOVER_ACTIVE')).toBe(
      'BROWSER_TAKEOVER_ACTIVE',
    );
    expect(TicketPurposeSchema.parse('browser_live')).toBe('browser_live');
  });

  it('strictly validates browser_request_handoff input without model-supplied threadId or tabId', () => {
    const valid = BrowserRequestHandoffInputSchema.safeParse({
      reason: 'captcha',
      prompt: 'Please complete the CAPTCHA to continue.',
    });
    expect(valid.success).toBe(true);

    expect(
      BrowserRequestHandoffInputSchema.safeParse({
        reason: 'login',
        prompt: 'Sign in',
        threadId: 'thread-1',
      }).success,
    ).toBe(false);

    expect(
      BrowserRequestHandoffInputSchema.safeParse({
        reason: '2fa',
        prompt: 'Enter code',
        tabId: 'tab-1',
      }).success,
    ).toBe(false);

    expect(
      BrowserRequestHandoffResultSchema.parse({
        resumed: true,
        url: 'https://example.com/dashboard',
        title: 'Dashboard',
      }),
    ).toEqual({
      resumed: true,
      url: 'https://example.com/dashboard',
      title: 'Dashboard',
    });
  });

  it('validates HandoffRegistryEntry and browserLive.open RPC schemas', () => {
    expect(
      HandoffRegistryEntrySchema.parse({
        userId: 'u-1',
        threadId: 't-1',
        runId: 'r-1',
        botId: 'b-1',
        approvalId: 'a-1',
        liveSessionId: 'ls-1',
        tabId: 'tab-1',
        expiresAt: '2026-01-01T00:10:00.000Z',
      }).liveSessionId,
    ).toBe('ls-1');

    expect(
      BrowserLiveOpenParamsSchema.parse({
        threadId: 't-1',
        approvalId: 'a-1',
      }).mode,
    ).toBe('takeover');

    expect(
      BrowserLiveOpenResultSchema.parse({
        ticket: 'tkt_123',
        expiresAt: '2026-01-01T00:01:00.000Z',
        liveSessionId: 'ls-1',
        mode: 'view',
        wsPath: '/ws/browser-live',
      }).wsPath,
    ).toBe('/ws/browser-live');
  });

  it('validates bridge/daemon JSONL command and event schemas', () => {
    expect(
      BrowserLiveBridgeCommandSchema.parse({
        type: 'start',
        liveSessionId: 'ls-1',
        threadId: 't-1',
        tabId: 'tab-1',
        mode: 'takeover',
      }).type,
    ).toBe('start');

    expect(
      BrowserLiveBridgeCommandSchema.parse({ type: 'ack', seq: 4 }).type,
    ).toBe('ack');

    expect(
      BrowserLiveBridgeCommandSchema.parse({
        type: 'input_mouse',
        event: 'click',
        x: 100,
        y: 200,
        button: 'left',
        clickCount: 1,
      }).type,
    ).toBe('input_mouse');

    expect(
      BrowserLiveBridgeCommandSchema.parse({
        type: 'stop',
        reason: 'handoff_resolved',
      }).type,
    ).toBe('stop');

    expect(
      BrowserLiveBridgeEventSchema.parse({
        type: 'frame',
        meta: makeMeta(4),
        dataBase64: 'AQIDBA==',
      }).type,
    ).toBe('frame');

    expect(
      BrowserLiveBridgeEventSchema.parse({
        type: 'error',
        code: 'BROWSER_UNAVAILABLE',
        message: 'daemon exited',
        fatal: true,
      }).type,
    ).toBe('error');

    expect(
      BrowserLiveBridgeEventSchema.parse({
        type: 'stopped',
        reason: 'idle_timeout',
      }).type,
    ).toBe('stopped');
  });

  it('round-trips the /ws/browser-live binary envelope', () => {
    const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
    const meta = makeMeta(jpeg.byteLength);
    const encoded = encodeBrowserLiveFrameEnvelope(meta, jpeg);
    expect(encoded.ok).toBe(true);
    if (!encoded.ok) return;

    const decoded = decodeBrowserLiveFrameEnvelope(encoded.bytes);
    expect(decoded.ok).toBe(true);
    if (!decoded.ok) return;

    expect(decoded.meta).toEqual(meta);
    expect(Array.from(decoded.jpeg)).toEqual(Array.from(jpeg));
  });

  it('rejects malformed, oversized, truncated, and length-mismatched envelopes', () => {
    // Too short (< 8 byte header)
    expect(decodeBrowserLiveFrameEnvelope(new Uint8Array(4))).toMatchObject({
      ok: false,
      error: 'INVALID_LENGTH',
    });

    // Meta length exceeds cap
    const metaTooLarge = new Uint8Array(8);
    new DataView(metaTooLarge.buffer).setUint32(
      0,
      BROWSER_LIVE_MAX_META_BYTES + 1,
      false,
    );
    expect(decodeBrowserLiveFrameEnvelope(metaTooLarge)).toMatchObject({
      ok: false,
      error: 'META_TOO_LARGE',
    });

    // JPEG length exceeds cap
    const jpegTooLarge = new Uint8Array(10);
    const dv1 = new DataView(jpegTooLarge.buffer);
    dv1.setUint32(0, 2, false);
    dv1.setUint32(6, BROWSER_LIVE_MAX_JPEG_BYTES + 1, false);
    expect(decodeBrowserLiveFrameEnvelope(jpegTooLarge)).toMatchObject({
      ok: false,
      error: 'JPEG_TOO_LARGE',
    });

    // Total payload exceeds max WS bytes
    expect(
      decodeBrowserLiveFrameEnvelope(
        new Uint8Array(BROWSER_LIVE_WS_MAX_PAYLOAD_BYTES + 1),
      ),
    ).toMatchObject({
      ok: false,
      error: 'PAYLOAD_TOO_LARGE',
    });

    // Truncated body
    const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xd9]);
    const valid = encodeBrowserLiveFrameEnvelope(
      makeMeta(jpeg.byteLength),
      jpeg,
    );
    expect(valid.ok).toBe(true);
    if (!valid.ok) return;

    expect(
      decodeBrowserLiveFrameEnvelope(
        valid.bytes.subarray(0, valid.bytes.byteLength - 1),
      ),
    ).toMatchObject({
      ok: false,
      error: 'TRUNCATED_OR_TRAILING_BYTES',
    });

    // Invalid JSON in metadata
    const badJsonMeta = new TextEncoder().encode('{not-json');
    const badJsonBuf = new Uint8Array(8 + badJsonMeta.byteLength + 1);
    const dv2 = new DataView(badJsonBuf.buffer);
    dv2.setUint32(0, badJsonMeta.byteLength, false);
    badJsonBuf.set(badJsonMeta, 4);
    dv2.setUint32(4 + badJsonMeta.byteLength, 1, false);
    badJsonBuf[8 + badJsonMeta.byteLength] = 0xff;
    expect(decodeBrowserLiveFrameEnvelope(badJsonBuf)).toMatchObject({
      ok: false,
      error: 'INVALID_META_JSON',
    });

    // Schema failure in metadata
    const badSchemaMeta = new TextEncoder().encode('{}');
    const badSchemaBuf = new Uint8Array(8 + badSchemaMeta.byteLength + 1);
    const dv3 = new DataView(badSchemaBuf.buffer);
    dv3.setUint32(0, badSchemaMeta.byteLength, false);
    badSchemaBuf.set(badSchemaMeta, 4);
    dv3.setUint32(4 + badSchemaMeta.byteLength, 1, false);
    badSchemaBuf[8 + badSchemaMeta.byteLength] = 0xff;
    expect(decodeBrowserLiveFrameEnvelope(badSchemaBuf)).toMatchObject({
      ok: false,
      error: 'INVALID_META_SCHEMA',
    });

    // jpegByteLength mismatch between meta and frame header
    const mismatchMeta = new TextEncoder().encode(JSON.stringify(makeMeta(99)));
    const mismatchBuf = new Uint8Array(8 + mismatchMeta.byteLength + 2);
    const dv4 = new DataView(mismatchBuf.buffer);
    dv4.setUint32(0, mismatchMeta.byteLength, false);
    mismatchBuf.set(mismatchMeta, 4);
    dv4.setUint32(4 + mismatchMeta.byteLength, 2, false);
    mismatchBuf[8 + mismatchMeta.byteLength] = 0xff;
    mismatchBuf[9 + mismatchMeta.byteLength] = 0xd8;
    expect(decodeBrowserLiveFrameEnvelope(mismatchBuf)).toMatchObject({
      ok: false,
      error: 'JPEG_LENGTH_MISMATCH',
    });
  });
});
