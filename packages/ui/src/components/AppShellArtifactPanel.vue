<script setup lang="ts">
import { computed } from 'vue';
import type {
  ArtifactPreviewController,
  ArtifactPreviewMode,
} from '../composables/useArtifactPreview.js';
import type { ComposerArtifactAnnotationInput } from '../utils/artifactAnnotations.js';
import type { ArtifactSelectionCapture } from '../utils/artifactSelection.js';
import ArtifactHeaderActions from './ArtifactHeaderActions.vue';
import ArtifactPreviewPanel from './ArtifactPreviewPanel.vue';

const props = withDefaults(
  defineProps<{
    preview: ArtifactPreviewController;
    mode: ArtifactPreviewMode;
    showSidebarToggle?: boolean;
    annotationDisabled?: boolean;
    annotationNotice?: string | null;
  }>(),
  {
    showSidebarToggle: false,
    annotationDisabled: false,
    annotationNotice: null,
  },
);

const emit = defineEmits<{
  openSidebar: [];
  toggleMobileDrawer: [];
  selectionChange: [capture: ArtifactSelectionCapture | null];
  attachAnnotation: [payload: ComposerArtifactAnnotationInput];
}>();

const editInChatTitle = computed(() => {
  const target = props.preview.editInChatTarget.value;
  if (target.sessionId === null) {
    return '暂无可用对话会话';
  }
  return target.isFallback
    ? '来源会话已删除，将在默认 Bot 对话中继续编辑'
    : '在来源对话中继续编辑';
});
const hasNestedDialogOpen = computed(
  () =>
    props.preview.shareCandidate.value !== null ||
    props.preview.deleteCandidate.value !== null,
);
</script>

<template>
  <ArtifactPreviewPanel
    :mode="props.mode"
    :show-sidebar-toggle="props.showSidebarToggle"
    :focus-trap-paused="hasNestedDialogOpen"
    :detail="props.preview.detail.value"
    :loading="props.preview.loading.value"
    :unavailable="props.preview.unavailable.value"
    :fallback-title="props.preview.fallbackTitle.value"
    :fallback-kind="props.preview.fallbackKind.value"
    :annotation-disabled="props.annotationDisabled"
    :annotation-notice="props.annotationNotice"
    :state-snapshot="props.preview.stateSnapshot.value"
    :on-get-state="props.preview.getState"
    :on-patch-state="props.preview.patchState"
    @close="props.preview.closePreview()"
    @open-sidebar="emit('openSidebar')"
    @toggle-mobile-drawer="emit('toggleMobileDrawer')"
    @select-version="props.preview.selectVersion"
    @selection-change="(capture) => emit('selectionChange', capture)"
    @attach-annotation="(payload) => emit('attachAnnotation', payload)"
  >
    <template v-if="props.preview.detail.value" #header-actions>
      <ArtifactHeaderActions
        :pinned="props.preview.detail.value.artifact.pinned"
        :pinning="props.preview.pinningArtifactId.value === props.preview.detail.value.artifact.id"
        :mode="props.mode"
        :can-edit-in-chat="props.preview.editInChatTarget.value.sessionId !== null"
        :edit-in-chat-title="editInChatTitle"
        @toggle-pin="props.preview.togglePin()"
        @edit-in-chat="props.preview.editInChat()"
        @request-share="props.preview.openShare()"
        @request-delete="props.preview.requestDelete()"
      />
    </template>
  </ArtifactPreviewPanel>
</template>
