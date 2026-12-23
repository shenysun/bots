import { computed, ref, watch, type ComputedRef } from 'vue';
import {
  artifactRevisionCacheKey,
  computeRetainedArtifactVersions,
  type ClientState,
} from '@bots/client-core';
import type {
  ArtifactDetailDto,
  ArtifactKind,
  ArtifactShareDto,
  ArtifactStateDto,
  ArtifactSummaryDto,
  JsonObject,
} from '@bots/protocol';
import type { ArtifactUnavailableState } from '../components/ArtifactPreviewPanel.vue';
import {
  isDesktopViewport,
  resolveEditInChatSessionId,
  shouldAutoOpenArtifactUpdate,
} from '../utils/artifactCards.js';

export interface OpenArtifactTarget {
  readonly artifactId: string;
  readonly version?: number;
  readonly title?: string;
  readonly kind?: ArtifactKind;
}

export interface UseArtifactPreviewOptions {
  readonly state: ComputedRef<ClientState>;
  readonly getArtifact?: () =>
    | ((artifactId: string, version?: number) => Promise<ArtifactDetailDto>)
    | undefined;
  readonly pinArtifact?: () =>
    | ((artifactId: string, pinned: boolean) => Promise<ArtifactSummaryDto>)
    | undefined;
  readonly deleteArtifact?: () =>
    | ((artifactId: string) => Promise<void>)
    | undefined;
  readonly getArtifactState?: () =>
    | ((artifactId: string) => Promise<ArtifactStateDto>)
    | undefined;
  readonly patchArtifactState?: () =>
    | ((input: {
        artifactId: string;
        patch: JsonObject;
        expectedVersion?: number;
      }) => Promise<ArtifactStateDto>)
    | undefined;
  readonly getArtifactShare?: () =>
    | ((artifactId: string) => Promise<ArtifactShareDto | null>)
    | undefined;
  readonly createArtifactShare?: () =>
    | ((
        artifactId: string,
      ) => Promise<{ share: ArtifactShareDto; url: string }>)
    | undefined;
  readonly revokeArtifactShare?: () =>
    | ((
        artifactId: string,
      ) => Promise<{ revoked: true; artifactId: string }>)
    | undefined;
  readonly onWillOpen?: () => void;
  readonly onSelectSession?: (sessionId: string) => void;
}

export type ArtifactPreviewController = ReturnType<typeof useArtifactPreview>;

export function useArtifactPreview(options: UseArtifactPreviewOptions) {
  const isOpen = ref(false);
  const mode = ref<'split' | 'full'>('split');
  const activeArtifactId = ref<string | null>(null);
  const activeVersion = ref<number | null>(null);
  const fallbackTitle = ref<string | undefined>(undefined);
  const fallbackKind = ref<ArtifactKind | undefined>(undefined);
  const detail = ref<ArtifactDetailDto | null>(null);
  const loading = ref(false);
  const unavailable = ref<ArtifactUnavailableState | null>(null);
  const pinningArtifactId = ref<string | null>(null);
  const deleteCandidate = ref<ArtifactSummaryDto | null>(null);
  const deleting = ref(false);
  const deleteError = ref<string | null>(null);
  const shareCandidate = ref<ArtifactSummaryDto | null>(null);
  const shareInfo = ref<ArtifactShareDto | null>(null);
  const shareUrl = ref<string | null>(null);
  const shareLoading = ref(false);
  const shareBusy = ref(false);
  const shareError = ref<string | null>(null);
  let shareSeq = 0;

  const activeSpaceId = computed(() =>
    isOpen.value && mode.value === 'full' ? activeArtifactId.value : null,
  );

  const activeStateSnapshot = computed<ArtifactStateDto | null>(() =>
    activeArtifactId.value
      ? (options.state.value.artifactStatesById[activeArtifactId.value] ?? null)
      : null,
  );

  const liveSummary = computed(() =>
    activeArtifactId.value
      ? (options.state.value.artifacts.find(
          (a) => a.id === activeArtifactId.value,
        ) ?? null)
      : null,
  );

  const liveDetail = computed<ArtifactDetailDto | null>(() => {
    if (!detail.value) return null;
    const summary = liveSummary.value;
    if (!summary || summary.id !== detail.value.artifact.id) {
      return detail.value;
    }
    return {
      ...detail.value,
      artifact: summary,
      availableVersions: computeRetainedArtifactVersions(summary.currentVersion),
    };
  });

  let loadSeq = 0;

  async function loadRevision(
    artifactId: string,
    version?: number,
    meta?: { title?: string; kind?: ArtifactKind; soft?: boolean },
  ): Promise<void> {
    const seq = ++loadSeq;
    activeArtifactId.value = artifactId;
    activeVersion.value = version ?? null;
    if (meta?.title) fallbackTitle.value = meta.title;
    if (meta?.kind) fallbackKind.value = meta.kind;
    unavailable.value = null;

    const currentState = options.state.value;
    const summary = currentState.artifacts.find((a) => a.id === artifactId);
    if (summary) {
      fallbackTitle.value = summary.title;
      fallbackKind.value = summary.kind;
    }

    const fetchState = options.getArtifactState?.();
    if (fetchState && (summary?.kind ?? meta?.kind) === 'html') {
      void fetchState(artifactId).catch(() => {});
    }

    const targetVersion = version ?? summary?.currentVersion;
    if (targetVersion !== undefined) {
      const cached =
        currentState.artifactRevisionsByKey[
          artifactRevisionCacheKey(artifactId, targetVersion)
        ];
      if (cached) {
        detail.value = cached;
        activeVersion.value = cached.revision.version;
        loading.value = false;
        return;
      }
    }

    const fetchArtifact = options.getArtifact?.();
    if (!fetchArtifact) {
      loading.value = false;
      detail.value = null;
      unavailable.value = {
        reason: 'error',
        title: fallbackTitle.value,
        kind: fallbackKind.value,
        message: '暂不支持加载该交互产物',
      };
      return;
    }

    loading.value = true;
    if (!meta?.soft) {
      detail.value = null;
    }
    try {
      const fetched = await fetchArtifact(artifactId, version);
      if (seq !== loadSeq) return;
      detail.value = fetched;
      activeVersion.value = fetched.revision.version;
      fallbackTitle.value = fetched.artifact.title;
      fallbackKind.value = fetched.artifact.kind;
      unavailable.value = null;
    } catch (err) {
      if (seq !== loadSeq) return;
      const latestSummary = options.state.value.artifacts.find(
        (a) => a.id === artifactId,
      );
      const errCode =
        typeof err === 'object' && err !== null && 'code' in err
          ? (err as { code?: unknown }).code
          : undefined;
      const errMessage = err instanceof Error ? err.message : undefined;

      detail.value = null;
      if (errCode === 'ARTIFACT_VERSION_NOT_FOUND') {
        unavailable.value = {
          reason: 'pruned',
          title: latestSummary?.title ?? fallbackTitle.value,
          kind: latestSummary?.kind ?? fallbackKind.value,
          requestedVersion: version,
          latestVersion: latestSummary?.currentVersion,
        };
      } else if (errCode === 'ARTIFACT_NOT_FOUND') {
        unavailable.value = {
          reason: 'deleted',
          title: fallbackTitle.value,
          kind: fallbackKind.value,
          requestedVersion: version,
        };
      } else {
        unavailable.value = {
          reason: 'error',
          title: latestSummary?.title ?? fallbackTitle.value,
          kind: latestSummary?.kind ?? fallbackKind.value,
          message: errMessage,
        };
      }
    } finally {
      if (seq === loadSeq) {
        loading.value = false;
      }
    }
  }

  function openArtifact(
    target: OpenArtifactTarget,
    openMode: 'split' | 'full' = 'split',
  ): void {
    options.onWillOpen?.();
    mode.value = openMode;
    isOpen.value = true;
    void loadRevision(target.artifactId, target.version, {
      title: target.title,
      kind: target.kind,
    });
  }

  function openSpace(artifactId: string): void {
    openArtifact({ artifactId }, 'full');
  }

  function switchToSplit(): void {
    if (!isOpen.value) return;
    mode.value = 'split';
  }

  function selectVersion(version: number): void {
    if (!activeArtifactId.value) return;
    void loadRevision(activeArtifactId.value, version);
  }

  function closePreview(): void {
    loadSeq += 1;
    isOpen.value = false;
    mode.value = 'split';
    loading.value = false;
  }

  const editInChatTarget = computed(() =>
    resolveEditInChatSessionId({
      sourceSessionId: liveDetail.value?.artifact.sourceSessionId ?? null,
      bots: options.state.value.bots,
      groups: options.state.value.groups,
    }),
  );

  function editInChat(): void {
    const targetId = editInChatTarget.value.sessionId;
    if (!targetId) return;
    switchToSplit();
    options.onSelectSession?.(targetId);
  }

  async function togglePin(): Promise<void> {
    const current = liveDetail.value?.artifact;
    const pinArtifact = options.pinArtifact?.();
    if (!current || !pinArtifact || pinningArtifactId.value === current.id) {
      return;
    }
    pinningArtifactId.value = current.id;
    try {
      await pinArtifact(current.id, !current.pinned);
    } finally {
      if (pinningArtifactId.value === current.id) {
        pinningArtifactId.value = null;
      }
    }
  }

  function requestDelete(): void {
    const current = liveDetail.value?.artifact;
    if (!current) return;
    deleteError.value = null;
    deleteCandidate.value = current;
  }

  function cancelDelete(): void {
    if (deleting.value) return;
    deleteError.value = null;
    deleteCandidate.value = null;
  }

  async function confirmDelete(): Promise<void> {
    const target = deleteCandidate.value;
    const deleteArtifact = options.deleteArtifact?.();
    if (!target || !deleteArtifact || deleting.value) return;
    deleting.value = true;
    deleteError.value = null;
    try {
      await deleteArtifact(target.id);
      deleteCandidate.value = null;
    } catch (err) {
      deleteError.value =
        err instanceof Error && err.message ? err.message : '删除交互产物失败，请重试';
    } finally {
      deleting.value = false;
    }
  }

  async function openShare(): Promise<void> {
    const current = liveDetail.value?.artifact;
    if (!current) return;
    const seq = ++shareSeq;
    shareCandidate.value = current;
    shareInfo.value = null;
    shareUrl.value = null;
    shareError.value = null;
    shareBusy.value = false;

    if (current.kind !== 'html') {
      shareLoading.value = false;
      return;
    }

    const fetchShare = options.getArtifactShare?.();
    if (!fetchShare) {
      shareLoading.value = false;
      return;
    }

    shareLoading.value = true;
    try {
      const share = await fetchShare(current.id);
      if (seq !== shareSeq) return;
      shareInfo.value = share;
    } catch (err) {
      if (seq !== shareSeq) return;
      shareError.value =
        err instanceof Error && err.message ? err.message : '加载分享状态失败，请重试';
    } finally {
      if (seq === shareSeq) {
        shareLoading.value = false;
      }
    }
  }

  function closeShare(): void {
    if (shareBusy.value) return;
    shareSeq += 1;
    shareCandidate.value = null;
    shareInfo.value = null;
    shareUrl.value = null;
    shareLoading.value = false;
    shareError.value = null;
  }

  async function createOrRotateShare(): Promise<void> {
    const target = shareCandidate.value;
    const createShare = options.createArtifactShare?.();
    if (!target || !createShare || shareBusy.value) return;
    shareBusy.value = true;
    shareError.value = null;
    try {
      const result = await createShare(target.id);
      shareInfo.value = result.share;
      shareUrl.value = result.url;
    } catch (err) {
      shareError.value =
        err instanceof Error && err.message ? err.message : '创建分享链接失败，请重试';
    } finally {
      shareBusy.value = false;
    }
  }

  async function revokeShare(): Promise<void> {
    const target = shareCandidate.value;
    const doRevoke = options.revokeArtifactShare?.();
    if (!target || !doRevoke || shareBusy.value) return;
    shareBusy.value = true;
    shareError.value = null;
    try {
      await doRevoke(target.id);
      shareInfo.value = null;
      shareUrl.value = null;
    } catch (err) {
      shareError.value =
        err instanceof Error && err.message ? err.message : '撤销分享链接失败，请重试';
    } finally {
      shareBusy.value = false;
    }
  }

  // Reflect background Routine updates and Space unpinning in real time
  watch(liveSummary, (next, prev) => {
    if (!isOpen.value || !next || !prev || next.id !== prev.id) {
      return;
    }
    if (mode.value === 'full' && prev.pinned && !next.pinned) {
      closePreview();
      return;
    }
    if (
      next.currentVersion > prev.currentVersion &&
      activeVersion.value === prev.currentVersion
    ) {
      void loadRevision(next.id, next.currentVersion, { soft: true });
    }
  });

  // Auto-open/focus on Desktop ONLY for active run in currently selected session,
  // and never hijack an open full-width Space view.
  watch(
    () => options.state.value.lastArtifactUpdatedEvent,
    (event) => {
      if (isOpen.value && mode.value === 'full') {
        return;
      }
      const s = options.state.value;
      const activeRun = s.selectedSessionId
        ? s.activeRunBySessionId[s.selectedSessionId]
        : undefined;
      if (
        shouldAutoOpenArtifactUpdate({
          event,
          selectedSessionId: s.selectedSessionId,
          activeRun,
          isDesktop: isDesktopViewport(),
        }) &&
        event
      ) {
        openArtifact({
          artifactId: event.artifact.id,
          version: event.artifact.currentVersion,
          title: event.artifact.title,
          kind: event.artifact.kind,
        });
      }
    },
  );

  // If the currently open artifact is deleted while open, evict it from the preview / Space view
  const openArtifactExists = computed(() => {
    if (!activeArtifactId.value) return false;
    return options.state.value.artifacts.some(
      (a) => a.id === activeArtifactId.value,
    );
  });

  watch(
    [activeArtifactId, openArtifactExists],
    ([id, exists], [prevId, prevExists]) => {
      if (isOpen.value && id !== null && id === prevId && prevExists && !exists) {
        if (deleteCandidate.value?.id === id) {
          deleteCandidate.value = null;
        }
        if (shareCandidate.value?.id === id) {
          shareSeq += 1;
          shareCandidate.value = null;
          shareInfo.value = null;
          shareUrl.value = null;
          shareLoading.value = false;
          shareError.value = null;
        }
        closePreview();
      }
    },
  );

  async function getState(artifactId: string): Promise<ArtifactStateDto> {
    const fetchState = options.getArtifactState?.();
    if (!fetchState) {
      return (
        options.state.value.artifactStatesById[artifactId] ?? {
          artifactId,
          version: 0,
          state: {},
          updatedBy: null,
          updatedAt: null,
        }
      );
    }
    return fetchState(artifactId);
  }

  async function patchState(input: {
    artifactId: string;
    patch: JsonObject;
    expectedVersion?: number;
  }): Promise<ArtifactStateDto> {
    const doPatch = options.patchArtifactState?.();
    if (!doPatch) {
      throw new Error('Artifact state persistence is unavailable');
    }
    return doPatch(input);
  }

  return {
    isOpen,
    mode,
    activeSpaceId,
    activeArtifactId,
    activeVersion,
    stateSnapshot: activeStateSnapshot,
    fallbackTitle,
    fallbackKind,
    detail: liveDetail,
    loading,
    unavailable,
    pinningArtifactId,
    deleteCandidate,
    deleting,
    deleteError,
    shareCandidate,
    shareInfo,
    shareUrl,
    shareLoading,
    shareBusy,
    shareError,
    editInChatTarget,
    openArtifact,
    openSpace,
    switchToSplit,
    editInChat,
    togglePin,
    requestDelete,
    cancelDelete,
    confirmDelete,
    openShare,
    closeShare,
    createOrRotateShare,
    revokeShare,
    selectVersion,
    closePreview,
    getState,
    patchState,
  };
}
