import { describe, expect, it, vi } from 'vitest';
import { mount } from '@vue/test-utils';
import { nextTick } from 'vue';
import {
  ARTIFACT_BRIDGE_CHANNEL,
  ARTIFACT_STATE_MAX_WRITES_PER_SECOND,
  type ArtifactStateDto,
} from '@bots/protocol';
import ArtifactPreviewContent from '../src/components/ArtifactPreviewContent.vue';

function extractNonceFromSrcdoc(srcdoc: string): string {
  const match = /"nonce":"([^"]+)"/.exec(srcdoc);
  if (!match?.[1]) {
    throw new Error('Could not extract bridge nonce from srcdoc');
  }
  return match[1];
}

function makeSnapshot(version: number, state: Record<string, unknown>): ArtifactStateDto {
  return {
    artifactId: 'art-1',
    version,
    state,
    updatedBy: 'user-1',
    updatedAt: `2026-04-01T00:0${version}:00.000Z`,
  };
}

describe('ArtifactPreviewContent window.botsState bridge seam', () => {
  it('accepts opaque origin "null" from valid source+nonce+artifactId and rejects forged messages', async () => {
    const onPatchState = vi.fn(async (input) =>
      makeSnapshot(2, { count: input.patch.count }),
    );
    const wrapper = mount(ArtifactPreviewContent, {
      attachTo: document.body,
      props: {
        artifactId: 'art-1',
        kind: 'html',
        content: '<h1>App</h1>',
        viewMode: 'preview',
        stateSnapshot: makeSnapshot(1, { count: 1 }),
        onPatchState,
      },
    });

    const iframe = wrapper.find('[data-testid="artifact-html-iframe"]');
    const srcdoc = iframe.attributes('srcdoc') ?? '';
    const nonce = extractNonceFromSrcdoc(srcdoc);
    const iframeWin = (iframe.element as HTMLIFrameElement).contentWindow;
    const postMessageSpy = vi.spyOn(iframeWin!, 'postMessage');

    // Forged: wrong source
    window.dispatchEvent(
      new MessageEvent('message', {
        origin: 'null',
        source: window,
        data: {
          channel: ARTIFACT_BRIDGE_CHANNEL,
          type: 'state.patch',
          reqId: 'forged-1',
          artifactId: 'art-1',
          nonce,
          patch: { count: 999 },
        },
      }),
    );

    // Forged: right source, wrong nonce (simulates self-navigated iframe)
    window.dispatchEvent(
      new MessageEvent('message', {
        origin: 'null',
        source: iframeWin,
        data: {
          channel: ARTIFACT_BRIDGE_CHANNEL,
          type: 'state.patch',
          reqId: 'forged-2',
          artifactId: 'art-1',
          nonce: 'wrong-nonce',
          patch: { count: 888 },
        },
      }),
    );

    // Forged: right source+nonce, wrong artifactId
    window.dispatchEvent(
      new MessageEvent('message', {
        origin: 'null',
        source: iframeWin,
        data: {
          channel: ARTIFACT_BRIDGE_CHANNEL,
          type: 'state.patch',
          reqId: 'forged-3',
          artifactId: 'art-other',
          nonce,
          patch: { count: 777 },
        },
      }),
    );

    await nextTick();
    expect(onPatchState).not.toHaveBeenCalled();

    // Valid ready handshake with opaque origin "null"
    window.dispatchEvent(
      new MessageEvent('message', {
        origin: 'null',
        source: iframeWin,
        data: {
          channel: ARTIFACT_BRIDGE_CHANNEL,
          type: 'ready',
          artifactId: 'art-1',
          nonce,
        },
      }),
    );
    await nextTick();
    expect(postMessageSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        channel: ARTIFACT_BRIDGE_CHANNEL,
        type: 'state.init',
        artifactId: 'art-1',
        nonce,
        snapshot: expect.objectContaining({ version: 1 }),
      }),
      '*',
    );

    // Valid patch succeeds
    window.dispatchEvent(
      new MessageEvent('message', {
        origin: 'null',
        source: iframeWin,
        data: {
          channel: ARTIFACT_BRIDGE_CHANNEL,
          type: 'state.patch',
          reqId: 'valid-1',
          artifactId: 'art-1',
          nonce,
          patch: { count: 2 },
        },
      }),
    );
    await Promise.resolve();
    await nextTick();
    expect(onPatchState).toHaveBeenCalledTimes(1);
    expect(onPatchState).toHaveBeenCalledWith({
      artifactId: 'art-1',
      patch: { count: 2 },
      expectedVersion: undefined,
    });

    wrapper.unmount();
  });

  it('pushes state updates via postMessage without regenerating srcdoc and skips stale versions', async () => {
    const wrapper = mount(ArtifactPreviewContent, {
      attachTo: document.body,
      props: {
        artifactId: 'art-1',
        kind: 'html',
        content: '<h1>Live</h1>',
        viewMode: 'preview',
        stateSnapshot: makeSnapshot(1, { step: 1 }),
      },
    });

    const iframe = wrapper.find('[data-testid="artifact-html-iframe"]');
    const initialSrcdoc = iframe.attributes('srcdoc') ?? '';
    const nonce = extractNonceFromSrcdoc(initialSrcdoc);
    const iframeWin = (iframe.element as HTMLIFrameElement).contentWindow;
    const postMessageSpy = vi.spyOn(iframeWin!, 'postMessage');

    // Ready handshake
    window.dispatchEvent(
      new MessageEvent('message', {
        origin: 'null',
        source: iframeWin,
        data: {
          channel: ARTIFACT_BRIDGE_CHANNEL,
          type: 'ready',
          artifactId: 'art-1',
          nonce,
        },
      }),
    );
    await nextTick();
    postMessageSpy.mockClear();

    // Update to v3 -> pushes state.updated WITHOUT changing srcdoc
    await wrapper.setProps({ stateSnapshot: makeSnapshot(3, { step: 3 }) });
    await nextTick();
    expect(iframe.attributes('srcdoc')).toBe(initialSrcdoc);
    expect(postMessageSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'state.updated',
        snapshot: expect.objectContaining({ version: 3 }),
      }),
      '*',
    );
    postMessageSpy.mockClear();

    // Stale v2 update is dropped
    await wrapper.setProps({ stateSnapshot: makeSnapshot(2, { step: 2 }) });
    await nextTick();
    expect(postMessageSpy).not.toHaveBeenCalled();

    wrapper.unmount();
  });

  it('rate-limits writes beyond 20 per second', async () => {
    const onPatchState = vi.fn(async () => makeSnapshot(2, { ok: true }));
    const wrapper = mount(ArtifactPreviewContent, {
      attachTo: document.body,
      props: {
        artifactId: 'art-1',
        kind: 'html',
        content: '<h1>Flood</h1>',
        viewMode: 'preview',
        stateSnapshot: makeSnapshot(0, {}),
        onPatchState,
      },
    });

    const iframe = wrapper.find('[data-testid="artifact-html-iframe"]');
    const nonce = extractNonceFromSrcdoc(iframe.attributes('srcdoc') ?? '');
    const iframeWin = (iframe.element as HTMLIFrameElement).contentWindow;
    const postMessageSpy = vi.spyOn(iframeWin!, 'postMessage');

    for (let i = 0; i < ARTIFACT_STATE_MAX_WRITES_PER_SECOND + 1; i += 1) {
      window.dispatchEvent(
        new MessageEvent('message', {
          origin: 'null',
          source: iframeWin,
          data: {
            channel: ARTIFACT_BRIDGE_CHANNEL,
            type: 'state.patch',
            reqId: `req-${i}`,
            artifactId: 'art-1',
            nonce,
            patch: { i },
          },
        }),
      );
    }
    await Promise.resolve();
    await nextTick();

    expect(onPatchState).toHaveBeenCalledTimes(ARTIFACT_STATE_MAX_WRITES_PER_SECOND);
    expect(postMessageSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'state.result',
        reqId: `req-${ARTIFACT_STATE_MAX_WRITES_PER_SECOND}`,
        ok: false,
        error: expect.objectContaining({ code: 'RATE_LIMITED' }),
      }),
      '*',
    );

    wrapper.unmount();
  });
});
