import { flushPromises, mount } from '@vue/test-utils';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { reactive } from 'vue';
import type { ClientState } from '@bots/client-core';
import type {
  ArtifactDetailDto,
  ArtifactShareDto,
  ArtifactSummaryDto,
  BotDto,
  UserDto,
} from '@bots/protocol';
import AppShell from '../src/components/AppShell.vue';
import { createTestClientState } from './support/test-client-state.js';

const NOW = '2026-04-12T10:00:00.000Z';

function makeBot(overrides: Partial<BotDto> & { id: string; name: string }): BotDto {
  return {
    userId: 'user-1',
    description: '',
    avatar: 'sparkles',
    systemPrompt: '',
    memoryNotes: '',
    executionEnabled: true,
    webSearchEnabled: false,
    targetPreference: 'auto',
    skillIds: [],
    secretIds: [],
    isDefault: false,
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

function makeArtifact(
  overrides: Partial<ArtifactSummaryDto> & { id: string },
): ArtifactSummaryDto {
  return {
    title: 'Sample Artifact',
    kind: 'html',
    currentVersion: 1,
    pinned: false,
    summary: null,
    sourceSessionId: 'bot-prime',
    creatorBotId: 'bot-prime',
    lastAuthorBotId: 'bot-prime',
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

function makeDetail(
  artifact: ArtifactSummaryDto,
  content: string,
): ArtifactDetailDto {
  return {
    artifact,
    revision: {
      artifactId: artifact.id,
      version: artifact.currentVersion,
      content,
      summary: artifact.summary,
      authorBotId: artifact.lastAuthorBotId,
      createdAt: artifact.updatedAt,
    },
    availableVersions: [artifact.currentVersion],
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createReactiveState(artifacts: ArtifactSummaryDto[]): ClientState {
  const user: UserDto = {
    id: 'user-1',
    email: 'dev@bots.local',
    displayName: 'Dev',
    createdAt: NOW,
  };
  const bots = [makeBot({ id: 'bot-prime', name: 'Prime', isDefault: true })];
  return reactive<ClientState>(
    createTestClientState({
      user,
      bots,
      selectedSessionId: 'bot-prime',
      artifacts: [...artifacts],
    }),
  );
}

describe('Artifact Gallery concurrency & shareSeq fencing seam', () => {
  const wrappers: Array<{ unmount: () => void }> = [];

  afterEach(() => {
    while (wrappers.length > 0) {
      wrappers.pop()?.unmount();
    }
  });

  it('tracks pinning per artifact ID and prevents stale Gallery Space pin resolutions from hijacking a newer Space intent', async () => {
    const artA = makeArtifact({ id: 'art-a', title: 'Alpha Board', pinned: false });
    const artB = makeArtifact({ id: 'art-b', title: 'Beta Board', pinned: false });
    const state = createReactiveState([artA, artB]);

    const pinA = deferred<ArtifactSummaryDto>();
    const pinB = deferred<ArtifactSummaryDto>();
    const pinArtifact = vi.fn((artifactId: string) =>
      artifactId === 'art-a' ? pinA.promise : pinB.promise,
    );
    const getArtifact = vi.fn(async (artifactId: string) => {
      const target = artifactId === 'art-a' ? artA : artB;
      return makeDetail(target, `<p>${target.title}</p>`);
    });

    const wrapper = mount(AppShell, {
      props: { state, getArtifact, pinArtifact },
    });
    wrappers.push(wrapper);

    await wrapper
      .get('[data-testid="desktop-sidebar"] [data-testid="open-artifact-gallery-btn"]')
      .trigger('click');

    const spaceBtnA = () =>
      wrapper.get('[data-testid="gallery-card-art-a"] [data-testid="gallery-card-space-btn"]');
    const spaceBtnB = () =>
      wrapper.get('[data-testid="gallery-card-art-b"] [data-testid="gallery-card-space-btn"]');

    // Click Space on card A, then immediately click Space on card B while A is still in flight
    await spaceBtnA().trigger('click');
    await spaceBtnB().trigger('click');

    // Both cards must remain disabled/pinning concurrently
    expect((spaceBtnA().element as HTMLButtonElement).disabled).toBe(true);
    expect((spaceBtnB().element as HTMLButtonElement).disabled).toBe(true);

    // Card A resolves first -> stale intent MUST NOT hijack into Space A, and card B must stay pinning
    pinA.resolve({ ...artA, pinned: true });
    await flushPromises();
    expect(wrapper.find('[data-testid="artifact-gallery-view"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="artifact-preview-panel"]').exists()).toBe(false);
    expect((spaceBtnA().element as HTMLButtonElement).disabled).toBe(false);
    expect((spaceBtnB().element as HTMLButtonElement).disabled).toBe(true);

    // Card B resolves -> latest intent opens Space B cleanly
    pinB.resolve({ ...artB, pinned: true });
    await flushPromises();
    expect(wrapper.find('[data-testid="artifact-gallery-view"]').exists()).toBe(false);
    expect(
      wrapper.get('[data-testid="artifact-preview-panel"]').attributes('data-mode'),
    ).toBe('full');
    expect(wrapper.get('[data-testid="artifact-preview-title"]').text()).toBe(
      'Beta Board',
    );
  });

  it('prevents an in-flight Gallery Space pin from hijacking an opened modal viewer or surfacing stale errors', async () => {
    const artA = makeArtifact({ id: 'art-a', title: 'Alpha Board', pinned: false });
    const artB = makeArtifact({ id: 'art-b', title: 'Beta Board', pinned: false });
    const state = createReactiveState([artA, artB]);

    const pinA = deferred<ArtifactSummaryDto>();
    const pinArtifact = vi.fn(() => pinA.promise);
    const getArtifact = vi.fn(async (artifactId: string) => {
      const target = artifactId === 'art-a' ? artA : artB;
      return makeDetail(target, `<p>${target.title}</p>`);
    });

    const wrapper = mount(AppShell, {
      props: { state, getArtifact, pinArtifact },
    });
    wrappers.push(wrapper);

    await wrapper
      .get('[data-testid="desktop-sidebar"] [data-testid="open-artifact-gallery-btn"]')
      .trigger('click');

    // Start pinning card A, then open card B in modal viewer before A settles
    await wrapper
      .get('[data-testid="gallery-card-art-a"] [data-testid="gallery-card-space-btn"]')
      .trigger('click');
    await wrapper
      .get('[data-testid="gallery-card-art-b"] [data-testid="gallery-card-body-btn"]')
      .trigger('click');
    await flushPromises();

    expect(
      wrapper.get('[data-testid="artifact-preview-panel"]').attributes('data-mode'),
    ).toBe('modal');
    expect(wrapper.get('[data-testid="artifact-preview-title"]').text()).toBe(
      'Beta Board',
    );

    // Card A's pin resolves late -> must NOT hijack the open modal into Space A
    pinA.resolve({ ...artA, pinned: true });
    await flushPromises();

    expect(wrapper.find('[data-testid="artifact-gallery-view"]').exists()).toBe(true);
    expect(
      wrapper.get('[data-testid="artifact-preview-panel"]').attributes('data-mode'),
    ).toBe('modal');
    expect(wrapper.get('[data-testid="artifact-preview-title"]').text()).toBe(
      'Beta Board',
    );

    // Close modal, start another pin that fails after user opens modal -> stale error must not appear
    await wrapper.get('[data-testid="artifact-preview-close-btn"]').trigger('click');
    const pinAFail = deferred<ArtifactSummaryDto>();
    pinArtifact.mockReturnValueOnce(pinAFail.promise);

    await wrapper
      .get('[data-testid="gallery-card-art-a"] [data-testid="gallery-card-space-btn"]')
      .trigger('click');
    await wrapper
      .get('[data-testid="gallery-card-art-b"] [data-testid="gallery-card-body-btn"]')
      .trigger('click');
    await flushPromises();

    pinAFail.reject(new Error('Stale pin error'));
    await flushPromises();
    expect(wrapper.find('[data-testid="gallery-action-error"]').exists()).toBe(false);
  });

  it('fences createOrRotateShare and revokeShare with shareSeq so mid-flight deletion cannot overwrite a newly opened Share dialog', async () => {
    const artA = makeArtifact({ id: 'art-a', title: 'Alpha Share', kind: 'html' });
    const artB = makeArtifact({ id: 'art-b', title: 'Beta Share', kind: 'html' });
    const artC = makeArtifact({ id: 'art-c', title: 'Gamma Share', kind: 'html' });
    const state = createReactiveState([artA, artB, artC]);

    const existingShareB: ArtifactShareDto = {
      artifactId: 'art-b',
      tokenPrefix: 'shr_beta',
      snapshotVersion: 1,
      createdAt: NOW,
    };
    const createDeferred = deferred<{ share: ArtifactShareDto; url: string }>();
    const revokeDeferred = deferred<{ revoked: true; artifactId: string }>();

    const getArtifactShare = vi.fn(async (artifactId: string) =>
      artifactId === 'art-b' ? existingShareB : null,
    );
    const createArtifactShare = vi.fn(() => createDeferred.promise);
    const revokeArtifactShare = vi.fn(() => revokeDeferred.promise);

    const wrapper = mount(AppShell, {
      props: {
        state,
        getArtifactShare,
        createArtifactShare,
        revokeArtifactShare,
      },
    });
    wrappers.push(wrapper);

    await wrapper
      .get('[data-testid="desktop-sidebar"] [data-testid="open-artifact-gallery-btn"]')
      .trigger('click');

    // 1. Open Share dialog on art-a and start creating share
    await wrapper
      .get('[data-testid="gallery-card-art-a"] [data-testid="gallery-card-share-btn"]')
      .trigger('click');
    await flushPromises();
    await wrapper.get('[data-testid="artifact-share-confirm-checkbox"]').setValue(true);
    await wrapper.get('[data-testid="artifact-share-create-btn"]').trigger('click');

    // Remote delete removes art-a while createShare is in flight -> dialog evicts immediately
    state.artifacts = [artB, artC];
    await flushPromises();
    expect(wrapper.find('[data-testid="artifact-share-dialog"]').exists()).toBe(false);

    // User opens Share dialog on art-b while art-a's createShare is still in flight
    await wrapper
      .get('[data-testid="gallery-card-art-b"] [data-testid="gallery-card-share-btn"]')
      .trigger('click');
    await flushPromises();
    expect(wrapper.find('[data-testid="artifact-share-revoke-btn"]').exists()).toBe(true);

    // Late createShare resolution for deleted art-a MUST NOT overwrite art-b's share state or URL
    createDeferred.resolve({
      share: {
        artifactId: 'art-a',
        tokenPrefix: 'shr_stale',
        snapshotVersion: 1,
        createdAt: NOW,
      },
      url: 'https://bots.test/share/shr_stale',
    });
    await flushPromises();
    expect(wrapper.find('[data-testid="artifact-share-url"]').exists()).toBe(false);
    expect(wrapper.get('[data-testid="artifact-share-dialog"]').text()).not.toContain(
      'shr_stale',
    );
    expect(wrapper.get('[data-testid="artifact-share-dialog"]').text()).toContain(
      'shr_beta',
    );

    // 2. Start revoking art-b's share, then remotely delete art-b and open art-c's share dialog
    await wrapper.get('[data-testid="artifact-share-revoke-btn"]').trigger('click');
    state.artifacts = [artC];
    await flushPromises();
    expect(wrapper.find('[data-testid="artifact-share-dialog"]').exists()).toBe(false);

    await wrapper
      .get('[data-testid="gallery-card-art-c"] [data-testid="gallery-card-share-btn"]')
      .trigger('click');
    await flushPromises();

    // Late revoke failure for deleted art-b MUST NOT inject an error into art-c's Share dialog
    revokeDeferred.reject(new Error('Stale revoke error'));
    await flushPromises();
    expect(wrapper.find('[data-testid="artifact-share-dialog"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="artifact-share-error"]').exists()).toBe(false);
  });
});
