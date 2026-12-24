import { describe, expect, it } from 'vitest';
import {
  ARTIFACT_BRIDGE_CHANNEL,
  ARTIFACT_HTML_CSP,
  ARTIFACT_STATE_MAX_BYTES,
  ARTIFACT_STATE_MAX_DEPTH,
  ArtifactBridgeGuestMessageSchema,
  ArtifactBridgeHostMessageSchema,
  ArtifactStateDtoSchema,
  ArtifactsStatePatchParamsSchema,
  ArtifactsStateUpdatedPayloadSchema,
  ErrorCodeSchema,
  applyJsonMergePatch,
  buildSandboxedHtmlSrcdoc,
  escapeInlineScriptJson,
  validateArtifactStateObject,
} from '../src/index.js';

describe('@bots/protocol artifact state & bridge', () => {
  it('registers artifact state error codes and constants', () => {
    expect(ARTIFACT_STATE_MAX_BYTES).toBe(64 * 1024);
    expect(ARTIFACT_STATE_MAX_DEPTH).toBe(8);
    expect(ErrorCodeSchema.parse('ARTIFACT_STATE_TOO_LARGE')).toBe(
      'ARTIFACT_STATE_TOO_LARGE',
    );
    expect(ErrorCodeSchema.parse('ARTIFACT_STATE_INVALID')).toBe(
      'ARTIFACT_STATE_INVALID',
    );
    expect(ErrorCodeSchema.parse('ARTIFACT_STATE_CONFLICT')).toBe(
      'ARTIFACT_STATE_CONFLICT',
    );
  });

  it('applies RFC 7396 JSON Merge Patch strictly on object roots', () => {
    const target = {
      title: 'Habits',
      count: 1,
      nested: { a: 1, b: 2, removeMe: true },
      tags: ['old'],
    };
    const patch = {
      count: 2,
      nested: { b: 20, removeMe: null, c: 3 },
      tags: ['new-1', 'new-2'],
      title: null,
    };

    const result = applyJsonMergePatch(target, patch);
    expect(result).toEqual({
      count: 2,
      nested: { a: 1, b: 20, c: 3 },
      tags: ['new-1', 'new-2'],
    });
    // Must not mutate inputs
    expect(target.title).toBe('Habits');
    expect(target.nested.removeMe).toBe(true);
  });

  it('enforces object root, 8-level nesting depth, and 64 KB UTF-8 limits', () => {
    expect(validateArtifactStateObject('not-an-object').ok).toBe(false);
    expect(validateArtifactStateObject([1, 2, 3]).ok).toBe(false);
    expect(validateArtifactStateObject(null).ok).toBe(false);

    // Depth 8 is valid
    let depth8: Record<string, unknown> = { leaf: 1 };
    for (let i = 1; i < ARTIFACT_STATE_MAX_DEPTH; i += 1) {
      depth8 = { n: depth8 };
    }
    expect(validateArtifactStateObject(depth8).ok).toBe(true);

    // Depth 9 is rejected
    const depth9 = { n: depth8 };
    const depthResult = validateArtifactStateObject(depth9);
    expect(depthResult.ok).toBe(false);
    if (!depthResult.ok) {
      expect(depthResult.code).toBe('ARTIFACT_STATE_INVALID');
    }

    // > 64 KB UTF-8 is rejected even with fewer characters (3-byte CJK chars)
    const oversized = { text: '中'.repeat(Math.floor(ARTIFACT_STATE_MAX_BYTES / 3) + 1) };
    const sizeResult = validateArtifactStateObject(oversized);
    expect(sizeResult.ok).toBe(false);
    if (!sizeResult.ok) {
      expect(sizeResult.code).toBe('ARTIFACT_STATE_TOO_LARGE');
    }
  });

  it('omits sourceSessionId and runId from artifacts.state.updated payload', () => {
    const stateDto = ArtifactStateDtoSchema.parse({
      artifactId: 'art-1',
      version: 3,
      state: { done: true },
      updatedBy: 'bot-1',
      updatedAt: '2026-04-02T00:00:00.000Z',
    });
    const event = ArtifactsStateUpdatedPayloadSchema.parse({ state: stateDto });
    expect(event.state.version).toBe(3);
    expect('sourceSessionId' in event).toBe(false);
    expect('runId' in event).toBe(false);

    const patchParams = ArtifactsStatePatchParamsSchema.parse({
      artifactId: 'art-1',
      patch: { done: false },
      expectedVersion: 3,
    });
    expect(patchParams.expectedVersion).toBe(3);
  });

  it('validates strict bridge message schemas with nonce and artifactId', () => {
    const guestReady = ArtifactBridgeGuestMessageSchema.parse({
      channel: ARTIFACT_BRIDGE_CHANNEL,
      type: 'ready',
      artifactId: 'art-1',
      nonce: 'nonce-abc',
    });
    expect(guestReady.type).toBe('ready');

    const guestPatch = ArtifactBridgeGuestMessageSchema.parse({
      channel: ARTIFACT_BRIDGE_CHANNEL,
      type: 'state.patch',
      reqId: 'req-1',
      artifactId: 'art-1',
      nonce: 'nonce-abc',
      patch: { count: 42 },
      expectedVersion: 2,
    });
    expect(guestPatch.type).toBe('state.patch');

    // Missing nonce or wrong channel rejected
    expect(
      ArtifactBridgeGuestMessageSchema.safeParse({
        channel: ARTIFACT_BRIDGE_CHANNEL,
        type: 'ready',
        artifactId: 'art-1',
      }).success,
    ).toBe(false);
    expect(
      ArtifactBridgeGuestMessageSchema.safeParse({
        channel: 'other',
        type: 'ready',
        artifactId: 'art-1',
        nonce: 'n',
      }).success,
    ).toBe(false);

    const hostInit = ArtifactBridgeHostMessageSchema.parse({
      channel: ARTIFACT_BRIDGE_CHANNEL,
      type: 'state.init',
      artifactId: 'art-1',
      nonce: 'nonce-abc',
      snapshot: {
        artifactId: 'art-1',
        version: 1,
        state: { ok: true },
        updatedBy: null,
        updatedAt: null,
      },
    });
    expect(hostInit.type).toBe('state.init');
  });

  it('escapes </script, U+2028, and U+2029 in buildSandboxedHtmlSrcdoc bridge mode', () => {
    const hostileValue = {
      text: '</script><script>alert(1)</script>\u2028line\u2029sep',
    };
    const escaped = escapeInlineScriptJson(hostileValue);
    expect(escaped).not.toContain('</script');
    expect(escaped).not.toContain('\u2028');
    expect(escaped).not.toContain('\u2029');
    expect(escaped).toContain('\\u003c/script');
    expect(escaped).toContain('\\u2028');
    expect(escaped).toContain('\\u2029');

    // Existing non-bridge call stays string-compatible
    const plain = buildSandboxedHtmlSrcdoc('<h1>Static</h1>');
    expect(typeof plain).toBe('string');
    expect(plain).toContain(ARTIFACT_HTML_CSP);

    // Bridge mode returns { srcdoc, nonce } with fresh nonce per call
    const bridgedA = buildSandboxedHtmlSrcdoc('<html><head><title>App</title></head><body></body></html>', {
      artifactId: 'art-1',
      mode: 'interactive',
      initialSnapshot: {
        artifactId: 'art-1',
        version: 1,
        state: hostileValue,
        updatedBy: null,
        updatedAt: null,
      },
    });
    const bridgedB = buildSandboxedHtmlSrcdoc('<html><head></head><body></body></html>', {
      artifactId: 'art-1',
      mode: 'readonly',
      initialSnapshot: {
        artifactId: 'art-1',
        version: 1,
        state: {},
        updatedBy: null,
        updatedAt: null,
      },
    });

    expect(bridgedA.nonce).toBeTruthy();
    expect(bridgedA.nonce).not.toBe(bridgedB.nonce);
    expect(bridgedA.srcdoc).toContain(ARTIFACT_HTML_CSP);
    expect(bridgedA.srcdoc).toContain('window.botsState');
    expect(bridgedA.srcdoc).toContain(bridgedA.nonce);
    expect(bridgedA.srcdoc).not.toContain('</script><script>alert(1)');
    expect(bridgedA.srcdoc).not.toContain('\u2028');
    expect(bridgedA.srcdoc).not.toContain('\u2029');
  });
});
