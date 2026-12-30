import vm from 'node:vm';
import { describe, expect, it, vi } from 'vitest';
import {
  ARTIFACT_BRIDGE_CHANNEL,
  ARTIFACT_HTML_CSP,
  ARTIFACT_SELECTION_MAX_CHARS,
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

  it('validates selection.changed guest bridge messages and enforces 1,000-char limit', () => {
    expect(ARTIFACT_SELECTION_MAX_CHARS).toBe(1000);

    const valid = ArtifactBridgeGuestMessageSchema.parse({
      channel: ARTIFACT_BRIDGE_CHANNEL,
      type: 'selection.changed',
      artifactId: 'art-1',
      nonce: 'nonce-123',
      text: 'Selected excerpt',
    });
    expect(valid).toEqual({
      channel: ARTIFACT_BRIDGE_CHANNEL,
      type: 'selection.changed',
      artifactId: 'art-1',
      nonce: 'nonce-123',
      text: 'Selected excerpt',
    });

    // Empty string (selection cleared) and exact 1,000-char boundary are valid
    expect(
      ArtifactBridgeGuestMessageSchema.safeParse({
        channel: ARTIFACT_BRIDGE_CHANNEL,
        type: 'selection.changed',
        artifactId: 'art-1',
        nonce: 'nonce-123',
        text: '',
      }).success,
    ).toBe(true);
    expect(
      ArtifactBridgeGuestMessageSchema.safeParse({
        channel: ARTIFACT_BRIDGE_CHANNEL,
        type: 'selection.changed',
        artifactId: 'art-1',
        nonce: 'nonce-123',
        text: 'a'.repeat(1000),
      }).success,
    ).toBe(true);

    // > 1,000 chars rejected
    expect(
      ArtifactBridgeGuestMessageSchema.safeParse({
        channel: ARTIFACT_BRIDGE_CHANNEL,
        type: 'selection.changed',
        artifactId: 'art-1',
        nonce: 'nonce-123',
        text: 'a'.repeat(1001),
      }).success,
    ).toBe(false);

    // Wrong channel rejected
    expect(
      ArtifactBridgeGuestMessageSchema.safeParse({
        channel: 'wrong-channel',
        type: 'selection.changed',
        artifactId: 'art-1',
        nonce: 'nonce-123',
        text: 'hello',
      }).success,
    ).toBe(false);

    // Empty nonce or empty artifactId rejected
    expect(
      ArtifactBridgeGuestMessageSchema.safeParse({
        channel: ARTIFACT_BRIDGE_CHANNEL,
        type: 'selection.changed',
        artifactId: 'art-1',
        nonce: '',
        text: 'hello',
      }).success,
    ).toBe(false);
    expect(
      ArtifactBridgeGuestMessageSchema.safeParse({
        channel: ARTIFACT_BRIDGE_CHANNEL,
        type: 'selection.changed',
        artifactId: '',
        nonce: 'nonce-123',
        text: 'hello',
      }).success,
    ).toBe(false);
  });

  function runBridgeScriptInSandbox(srcdoc: string) {
    const match = /<script>([\s\S]*?)<\/script>/.exec(srcdoc);
    if (!match?.[1]) {
      throw new Error('Could not find inline bridge script in srcdoc');
    }

    const posted: Array<{ message: unknown; targetOrigin: string }> = [];
    const docListeners = new Map<string, Array<() => void>>();
    let selectionText = '';

    const parent = {
      postMessage(message: unknown, targetOrigin: string) {
        posted.push({ message, targetOrigin });
      },
    };
    const fakeWindow: Record<string, unknown> = {
      parent,
      addEventListener() {},
      getSelection: () => ({ toString: () => selectionText }),
    };
    const fakeDocument = {
      addEventListener(type: string, fn: () => void) {
        const list = docListeners.get(type) ?? [];
        list.push(fn);
        docListeners.set(type, list);
      },
    };

    vm.runInNewContext(match[1], {
      window: fakeWindow,
      document: fakeDocument,
      setTimeout,
      clearTimeout,
    });

    return {
      posted,
      docListeners,
      setSelection(text: string) {
        selectionText = text;
        for (const fn of docListeners.get('selectionchange') ?? []) {
          fn();
        }
      },
    };
  }

  it('omits selectionchange listener and emits zero postMessage frames in readonly HTML srcdoc', () => {
    vi.useFakeTimers();
    try {
      const built = buildSandboxedHtmlSrcdoc('<html><head></head><body>Hi</body></html>', {
        artifactId: 'art-ro',
        mode: 'readonly',
      });

      expect(built.srcdoc).not.toContain('selectionchange');
      expect(built.srcdoc).not.toContain('selection.changed');

      const env = runBridgeScriptInSandbox(built.srcdoc);
      expect(env.docListeners.get('selectionchange')).toBeUndefined();

      env.setSelection('Selected text');
      vi.advanceTimersByTime(500);
      expect(env.posted).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('debounces selectionchange by 150ms, clamps to 1,000 chars, and emits only on real changes in interactive mode', () => {
    vi.useFakeTimers();
    try {
      const built = buildSandboxedHtmlSrcdoc('<html><head></head><body>Hi</body></html>', {
        artifactId: 'art-int',
        mode: 'interactive',
      });
      const env = runBridgeScriptInSandbox(built.srcdoc);
      expect(env.docListeners.get('selectionchange')?.length).toBe(1);

      // Whitespace-only selection when initially empty emits nothing
      env.setSelection('   \n\t  ');
      vi.advanceTimersByTime(200);
      expect(env.posted).toEqual([]);

      // Rapid updates within 150ms coalesce to the latest selection
      env.setSelection('  first  ');
      vi.advanceTimersByTime(100);
      expect(env.posted).toEqual([]);

      env.setSelection('  second selection  ');
      vi.advanceTimersByTime(149);
      expect(env.posted).toEqual([]);

      vi.advanceTimersByTime(1);
      expect(env.posted).toEqual([
        {
          message: {
            channel: ARTIFACT_BRIDGE_CHANNEL,
            type: 'selection.changed',
            artifactId: 'art-int',
            nonce: built.nonce,
            text: 'second selection',
          },
          targetOrigin: '*',
        },
      ]);

      // Same trimmed selection does not re-emit
      env.setSelection('\n  second selection \t');
      vi.advanceTimersByTime(200);
      expect(env.posted).toHaveLength(1);

      // > 1,000 chars is clamped to 1,000 chars and deduplicated against another > 1,000 string with identical prefix
      const longPrefix = 'x'.repeat(1000);
      env.setSelection(`  ${longPrefix}EXTRA_ONE  `);
      vi.advanceTimersByTime(150);
      expect(env.posted).toHaveLength(2);
      expect(env.posted[1]?.message).toEqual({
        channel: ARTIFACT_BRIDGE_CHANNEL,
        type: 'selection.changed',
        artifactId: 'art-int',
        nonce: built.nonce,
        text: longPrefix,
      });

      env.setSelection(`${longPrefix}EXTRA_TWO`);
      vi.advanceTimersByTime(150);
      expect(env.posted).toHaveLength(2);

      // Clearing selection emits empty string once
      env.setSelection('');
      vi.advanceTimersByTime(150);
      expect(env.posted).toHaveLength(3);
      expect(env.posted[2]?.message).toEqual({
        channel: ARTIFACT_BRIDGE_CHANNEL,
        type: 'selection.changed',
        artifactId: 'art-int',
        nonce: built.nonce,
        text: '',
      });

      env.setSelection('   ');
      vi.advanceTimersByTime(150);
      expect(env.posted).toHaveLength(3);

      // Re-selecting identical text after a quick collapse (< 150ms) still emits selection.changed
      env.setSelection('repeat passage');
      vi.advanceTimersByTime(150);
      expect(env.posted).toHaveLength(4);

      env.setSelection('');
      vi.advanceTimersByTime(50);
      env.setSelection('repeat passage');
      vi.advanceTimersByTime(149);
      expect(env.posted).toHaveLength(4);
      vi.advanceTimersByTime(1);
      expect(env.posted).toHaveLength(5);
      expect(env.posted[4]?.message).toEqual({
        channel: ARTIFACT_BRIDGE_CHANNEL,
        type: 'selection.changed',
        artifactId: 'art-int',
        nonce: built.nonce,
        text: 'repeat passage',
      });
    } finally {
      vi.useRealTimers();
    }
  });
});
