import { computed, ref } from 'vue';
import type { ArtifactSummaryDto } from '@bots/protocol';
import type { AppShellProps } from '../components/app-shell-types.js';
import { resolveEditInChatSessionId } from '../utils/artifactCards.js';
import {
  useArtifactPreview,
  type OpenArtifactTarget,
} from './useArtifactPreview.js';

export interface UseAppShellArtifactStageOptions {
  readonly props: AppShellProps;
  readonly onCloseProfileDrawer: () => void;
  readonly onCloseMobileDrawer: () => void;
  readonly onSelectSession: (
    sessionId: string,
    preserveHighlight?: boolean,
  ) => void;
}

export type AppShellArtifactStageController = ReturnType<
  typeof useAppShellArtifactStage
>;

export function useAppShellArtifactStage(
  options: UseAppShellArtifactStageOptions,
) {
  const isGalleryOpen = ref(false);
  const galleryActionError = ref<string | null>(null);
  const stateRef = computed(() => options.props.state);

  const preview = useArtifactPreview({
    state: stateRef,
    isGalleryOpen,
    getArtifact: () => options.props.getArtifact,
    pinArtifact: () => options.props.pinArtifact,
    deleteArtifact: () => options.props.deleteArtifact,
    getArtifactState: () => options.props.getArtifactState,
    patchArtifactState: () => options.props.patchArtifactState,
    getArtifactShare: () => options.props.getArtifactShare,
    createArtifactShare: () => options.props.createArtifactShare,
    revokeArtifactShare: () => options.props.revokeArtifactShare,
    onWillOpen: () => {
      options.onCloseProfileDrawer();
    },
    onSelectSession: (sessionId) => {
      isGalleryOpen.value = false;
      galleryActionError.value = null;
      options.onSelectSession(sessionId, false);
      options.onCloseMobileDrawer();
    },
  });

  function dismissGalleryActionError(): void {
    galleryActionError.value = null;
  }

  function openGallery(): void {
    if (preview.isOpen.value) {
      preview.closePreview();
    }
    options.onCloseProfileDrawer();
    options.onCloseMobileDrawer();
    galleryActionError.value = null;
    isGalleryOpen.value = true;
  }

  function selectSession(sessionId: string, preserveHighlight = false): void {
    isGalleryOpen.value = false;
    galleryActionError.value = null;
    if (preview.mode.value === 'full' || preview.mode.value === 'modal') {
      preview.closePreview();
    }
    options.onSelectSession(sessionId, preserveHighlight);
    options.onCloseMobileDrawer();
  }

  function selectSpace(artifactId: string): void {
    isGalleryOpen.value = false;
    galleryActionError.value = null;
    preview.openSpace(artifactId);
    options.onCloseMobileDrawer();
  }

  function openArtifactFromChat(target: OpenArtifactTarget): void {
    isGalleryOpen.value = false;
    galleryActionError.value = null;
    preview.openArtifact(target, 'split');
  }

  function openGalleryViewer(artifact: ArtifactSummaryDto): void {
    galleryActionError.value = null;
    preview.openArtifact(
      {
        artifactId: artifact.id,
        version: artifact.currentVersion,
        title: artifact.title,
        kind: artifact.kind,
      },
      'modal',
    );
  }

  async function openGalleryAsSpace(
    artifact: ArtifactSummaryDto,
  ): Promise<void> {
    galleryActionError.value = null;
    if (artifact.pinned) {
      isGalleryOpen.value = false;
      preview.openSpace(artifact.id);
      return;
    }
    if (preview.pinningArtifactId.value === artifact.id) {
      return;
    }
    try {
      await preview.pinArtifactTarget(artifact, true);
      if (isGalleryOpen.value) {
        isGalleryOpen.value = false;
        preview.openSpace(artifact.id);
      }
    } catch (err) {
      galleryActionError.value =
        err instanceof Error && err.message
          ? err.message
          : '固定为 Space 失败，请稍后重试';
    }
  }

  function shareGalleryArtifact(artifact: ArtifactSummaryDto): void {
    galleryActionError.value = null;
    void preview.openShare(artifact);
  }

  function jumpToGallerySource(artifact: ArtifactSummaryDto): void {
    const target = resolveEditInChatSessionId({
      sourceSessionId: artifact.sourceSessionId,
      bots: stateRef.value.bots,
      groups: stateRef.value.groups,
    });
    if (!target.sessionId) return;
    isGalleryOpen.value = false;
    galleryActionError.value = null;
    options.onSelectSession(target.sessionId, false);
    options.onCloseMobileDrawer();
    preview.openArtifact(
      {
        artifactId: artifact.id,
        version: artifact.currentVersion,
        title: artifact.title,
        kind: artifact.kind,
      },
      'split',
    );
  }

  function deleteGalleryArtifact(artifact: ArtifactSummaryDto): void {
    galleryActionError.value = null;
    preview.requestDelete(artifact);
  }

  return {
    preview,
    isGalleryOpen,
    galleryActionError,
    dismissGalleryActionError,
    openGallery,
    selectSession,
    selectSpace,
    openArtifactFromChat,
    openGalleryViewer,
    openGalleryAsSpace,
    shareGalleryArtifact,
    jumpToGallerySource,
    deleteGalleryArtifact,
  };
}
