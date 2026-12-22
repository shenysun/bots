import { computed, ref, watch, type ComputedRef } from 'vue';
import type { ClientState } from '@bots/client-core';
import type { ArtifactDetailDto, ArtifactKind } from '@bots/protocol';
import type { ArtifactUnavailableState } from '../components/ArtifactPreviewPanel.vue';
import {
  isDesktopViewport,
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
  readonly onWillOpen?: () => void;
}

export function useArtifactPreview(options: UseArtifactPreviewOptions) {
  const isOpen = ref(false);
  const activeArtifactId = ref<string | null>(null);
  const activeVersion = ref<number | null>(null);
  const fallbackTitle = ref<string | undefined>(undefined);
  const fallbackKind = ref<ArtifactKind | undefined>(undefined);
  const detail = ref<ArtifactDetailDto | null>(null);
  const loading = ref(false);
  const unavailable = ref<ArtifactUnavailableState | null>(null);

  let loadSeq = 0;

  async function loadRevision(
    artifactId: string,
    version?: number,
    meta?: { title?: string; kind?: ArtifactKind },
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
    detail.value = null;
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

  function openArtifact(target: OpenArtifactTarget): void {
    options.onWillOpen?.();
    isOpen.value = true;
    void loadRevision(target.artifactId, target.version, {
      title: target.title,
      kind: target.kind,
    });
  }

  function selectVersion(version: number): void {
    if (!activeArtifactId.value) return;
    void loadRevision(activeArtifactId.value, version);
  }

  function closePreview(): void {
    loadSeq += 1;
    isOpen.value = false;
    loading.value = false;
  }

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

  // If the currently open artifact is deleted while open, show unavailable notice
  const openArtifactExists = computed(() => {
    if (!activeArtifactId.value) return true;
    return options.state.value.artifacts.some(
      (a) => a.id === activeArtifactId.value,
    );
  });

  watch(openArtifactExists, (exists, prevExists) => {
    if (isOpen.value && prevExists && !exists && detail.value) {
      detail.value = null;
      unavailable.value = {
        reason: 'deleted',
        title: fallbackTitle.value,
        kind: fallbackKind.value,
      };
    }
  });

  return {
    isOpen,
    activeArtifactId,
    activeVersion,
    fallbackTitle,
    fallbackKind,
    detail,
    loading,
    unavailable,
    openArtifact,
    selectVersion,
    closePreview,
  };
}
