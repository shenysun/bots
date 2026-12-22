import { computed, ref, watch, type ComputedRef } from 'vue';
import type { ClientState } from '@bots/client-core';
import type {
  ArtifactDetailDto,
  ArtifactKind,
  ArtifactSummaryDto,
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
  readonly getArtifact?: (
    artifactId: string,
    version?: number,
  ) => Promise<ArtifactDetailDto>;
  readonly pinArtifact?: (
    artifactId: string,
    pinned: boolean,
  ) => Promise<ArtifactSummaryDto>;
  readonly deleteArtifact?: (artifactId: string) => Promise<void>;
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

  const activeSpaceId = computed(() =>
    isOpen.value && mode.value === 'full' ? activeArtifactId.value : null,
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
    const availableVersions = detail.value.availableVersions.includes(
      summary.currentVersion,
    )
      ? detail.value.availableVersions
      : [...detail.value.availableVersions, summary.currentVersion];
    return {
      ...detail.value,
      artifact: summary,
      availableVersions,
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

    const targetVersion = version ?? summary?.currentVersion;
    if (targetVersion !== undefined) {
      const cached =
        currentState.artifactRevisionsByKey[`${artifactId}:${targetVersion}`];
      if (cached) {
        detail.value = cached;
        activeVersion.value = cached.revision.version;
        loading.value = false;
        return;
      }
    }

    if (!options.getArtifact) {
      loading.value = false;
      detail.value = null;
      unavailable.value = {
        reason: summary ? 'pruned' : 'deleted',
        title: fallbackTitle.value,
        kind: fallbackKind.value,
        requestedVersion: version,
        latestVersion: summary?.currentVersion,
      };
      return;
    }

    loading.value = true;
    if (!meta?.soft) {
      detail.value = null;
    }
    try {
      const fetched = await options.getArtifact(artifactId, version);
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
      const isPruned =
        latestSummary !== undefined &&
        version !== undefined &&
        version !== latestSummary.currentVersion;
      const errMessage = err instanceof Error ? err.message : undefined;
      const isNotFound =
        errMessage?.toLowerCase().includes('not found') ||
        (typeof err === 'object' &&
          err !== null &&
          'code' in err &&
          (err as { code?: unknown }).code === 'NOT_FOUND');

      detail.value = null;
      unavailable.value = isPruned
        ? {
            reason: 'pruned',
            title: latestSummary.title,
            kind: latestSummary.kind,
            requestedVersion: version,
            latestVersion: latestSummary.currentVersion,
          }
        : isNotFound || !latestSummary
          ? {
              reason: 'deleted',
              title: fallbackTitle.value,
              kind: fallbackKind.value,
              requestedVersion: version,
            }
          : {
              reason: 'error',
              title: fallbackTitle.value,
              kind: fallbackKind.value,
              message: errMessage,
            };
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
    if (!current || !options.pinArtifact || pinningArtifactId.value === current.id) {
      return;
    }
    pinningArtifactId.value = current.id;
    try {
      await options.pinArtifact(current.id, !current.pinned);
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
    if (!target || !options.deleteArtifact || deleting.value) return;
    deleting.value = true;
    deleteError.value = null;
    try {
      await options.deleteArtifact(target.id);
      deleteCandidate.value = null;
    } catch (err) {
      deleteError.value =
        err instanceof Error && err.message ? err.message : '删除交互产物失败，请重试';
    } finally {
      deleting.value = false;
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

  // Auto-open/focus on Desktop ONLY for active run in currently selected session
  watch(
    () => options.state.value.lastArtifactUpdatedEvent,
    (event) => {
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
        closePreview();
      }
    },
  );

  return {
    isOpen,
    mode,
    activeSpaceId,
    activeArtifactId,
    activeVersion,
    fallbackTitle,
    fallbackKind,
    detail: liveDetail,
    loading,
    unavailable,
    pinningArtifactId,
    deleteCandidate,
    deleting,
    deleteError,
    editInChatTarget,
    openArtifact,
    openSpace,
    switchToSplit,
    editInChat,
    togglePin,
    requestDelete,
    cancelDelete,
    confirmDelete,
    selectVersion,
    closePreview,
  };
}
