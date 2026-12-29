import { computed, ref, watch } from 'vue';
import type { ArtifactSummaryDto } from '@bots/protocol';
import type { AppShellProps } from '../components/app-shell-types.js';
import {
  MAX_ANNOTATIONS_PER_SESSION,
  type ComposerArtifactAnnotationInput,
} from '../utils/artifactAnnotations.js';
import { resolveEditInChatSessionId } from '../utils/artifactCards.js';
import {
  useArtifactPreview,
  type OpenArtifactTarget,
} from './useArtifactPreview.js';
import {
  useComposerAnnotations,
  type AddComposerAnnotationResult,
} from './useComposerAnnotations.js';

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
  const annotationError = ref<string | null>(null);
  const pendingFocusSessionId = ref<string | null>(null);
  const extraFocusSignal = ref(0);
  let gallerySpaceOpenSeq = 0;
  const stateRef = computed(() => options.props.state);
  const composerAnnotations = useComposerAnnotations();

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
    gallerySpaceOpenSeq += 1;
    if (preview.isOpen.value) {
      preview.closePreview();
    }
    options.onCloseProfileDrawer();
    options.onCloseMobileDrawer();
    galleryActionError.value = null;
    isGalleryOpen.value = true;
  }

  function selectSession(sessionId: string, preserveHighlight = false): void {
    gallerySpaceOpenSeq += 1;
    isGalleryOpen.value = false;
    galleryActionError.value = null;
    if (preview.mode.value === 'full' || preview.mode.value === 'modal') {
      preview.closePreview();
    }
    options.onSelectSession(sessionId, preserveHighlight);
    options.onCloseMobileDrawer();
  }

  function selectSpace(artifactId: string): void {
    gallerySpaceOpenSeq += 1;
    isGalleryOpen.value = false;
    galleryActionError.value = null;
    preview.openSpace(artifactId);
    options.onCloseMobileDrawer();
  }

  function openArtifactFromChat(target: OpenArtifactTarget): void {
    gallerySpaceOpenSeq += 1;
    isGalleryOpen.value = false;
    galleryActionError.value = null;
    preview.openArtifact(target, 'split');
  }

  function openGalleryViewer(artifact: ArtifactSummaryDto): void {
    gallerySpaceOpenSeq += 1;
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
      gallerySpaceOpenSeq += 1;
      isGalleryOpen.value = false;
      preview.openSpace(artifact.id);
      return;
    }
    if (preview.isPinningArtifact(artifact.id)) {
      return;
    }
    const seq = ++gallerySpaceOpenSeq;
    try {
      await preview.pinArtifactTarget(artifact, true);
      if (
        seq === gallerySpaceOpenSeq &&
        isGalleryOpen.value &&
        !preview.isOpen.value
      ) {
        isGalleryOpen.value = false;
        preview.openSpace(artifact.id);
      }
    } catch (err) {
      if (seq !== gallerySpaceOpenSeq || !isGalleryOpen.value) {
        return;
      }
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
    gallerySpaceOpenSeq += 1;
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

  const activeAnnotationTargetSessionId = computed<string | null>(() => {
    if (preview.mode.value === 'split') {
      return stateRef.value.selectedSessionId;
    }
    return preview.editInChatTarget.value.sessionId;
  });

  const activeTargetAnnotationCount = computed(() =>
    composerAnnotations.getAnnotationsForSession(
      activeAnnotationTargetSessionId.value,
    ).length,
  );

  const isAnnotationAttachDisabled = computed(
    () =>
      activeAnnotationTargetSessionId.value === null ||
      activeTargetAnnotationCount.value >= MAX_ANNOTATIONS_PER_SESSION,
  );

  const annotationNotice = computed<string | null>(() => {
    if (annotationError.value) {
      return annotationError.value;
    }
    if (activeAnnotationTargetSessionId.value === null) {
      return '暂无可用对话会话';
    }
    if (activeTargetAnnotationCount.value >= MAX_ANNOTATIONS_PER_SESSION) {
      return `当前会话最多附加 ${MAX_ANNOTATIONS_PER_SESSION} 条批注，请先发送或移除已有批注`;
    }
    return null;
  });

  const activeSessionAnnotations = computed(() =>
    composerAnnotations.getAnnotationsForSession(
      stateRef.value.selectedSessionId,
    ),
  );

  const composerFocusSignal = computed(
    () => composerAnnotations.focusSignal.value + extraFocusSignal.value,
  );

  function attachAnnotation(
    payload: ComposerArtifactAnnotationInput,
  ): AddComposerAnnotationResult {
    const detail = preview.detail.value;
    const artifact = detail?.artifact ?? null;
    const currentMode = preview.mode.value;

    const targetSessionId =
      currentMode === 'split'
        ? stateRef.value.selectedSessionId
        : resolveEditInChatSessionId({
            sourceSessionId: artifact?.sourceSessionId ?? null,
            bots: stateRef.value.bots,
            groups: stateRef.value.groups,
          }).sessionId;

    if (!targetSessionId) {
      annotationError.value = '暂无可用对话会话';
      return { ok: false, reason: 'invalid_session' };
    }

    const mappedInput: ComposerArtifactAnnotationInput = {
      artifactId: artifact?.id ?? payload.artifactId,
      title: artifact?.title ?? payload.title,
      kind: artifact?.kind ?? payload.kind,
      version: detail?.revision.version ?? payload.version,
      ...(payload.quote !== undefined ? { quote: payload.quote } : {}),
      ...(payload.note !== undefined ? { note: payload.note } : {}),
    };

    const result = composerAnnotations.addAnnotation(
      targetSessionId,
      mappedInput,
    );
    if (!result.ok) {
      annotationError.value =
        result.reason === 'limit_reached'
          ? `当前会话最多附加 ${MAX_ANNOTATIONS_PER_SESSION} 条批注，请先发送或移除已有批注`
          : '暂无可用对话会话';
      return result;
    }

    annotationError.value = null;

    if (currentMode === 'modal' || currentMode === 'full') {
      isGalleryOpen.value = false;
      galleryActionError.value = null;
      preview.switchToSplit();
      if (stateRef.value.selectedSessionId !== targetSessionId) {
        pendingFocusSessionId.value = targetSessionId;
      }
      options.onSelectSession(targetSessionId, false);
      options.onCloseMobileDrawer();
    }

    return result;
  }

  function removeActiveSessionAnnotation(annotationId: string): void {
    const sessionId = stateRef.value.selectedSessionId;
    if (!sessionId) return;
    composerAnnotations.removeAnnotation(sessionId, annotationId);
    annotationError.value = null;
  }

  function clearActiveSessionAnnotations(): void {
    composerAnnotations.clearAnnotationsForSession(
      stateRef.value.selectedSessionId,
    );
    annotationError.value = null;
  }

  watch(
    () => stateRef.value.artifacts.map((artifact) => artifact.id).join('\0'),
    () => {
      composerAnnotations.pruneDeletedArtifacts(
        stateRef.value.artifacts.map((artifact) => artifact.id),
      );
    },
  );

  watch(
    () => [
      preview.activeArtifactId.value,
      preview.activeVersion.value,
      preview.mode.value,
      preview.isOpen.value,
    ],
    () => {
      annotationError.value = null;
    },
  );

  watch(
    () => [
      stateRef.value.selectedSessionId,
      isGalleryOpen.value,
      preview.activeSpaceId.value,
    ],
    ([selectedSessionId, galleryOpen, activeSpaceId]) => {
      if (
        pendingFocusSessionId.value !== null &&
        selectedSessionId === pendingFocusSessionId.value &&
        !galleryOpen &&
        activeSpaceId === null
      ) {
        pendingFocusSessionId.value = null;
        extraFocusSignal.value += 1;
      }
    },
  );

  return {
    preview,
    isGalleryOpen,
    galleryActionError,
    activeSessionAnnotations,
    composerFocusSignal,
    isAnnotationAttachDisabled,
    annotationNotice,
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
    attachAnnotation,
    removeActiveSessionAnnotation,
    clearActiveSessionAnnotations,
  };
}
