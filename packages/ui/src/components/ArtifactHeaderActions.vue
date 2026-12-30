<script setup lang="ts">
import type { ArtifactPreviewMode } from '../composables/useArtifactPreview.js';

const props = withDefaults(
  defineProps<{
    pinned: boolean;
    pinning?: boolean;
    mode?: ArtifactPreviewMode;
    canEditInChat?: boolean;
    editInChatTitle?: string;
  }>(),
  {
    pinning: false,
    mode: 'split',
    canEditInChat: true,
    editInChatTitle: '在来源对话中继续编辑',
  },
);

const emit = defineEmits<{
  togglePin: [];
  editInChat: [];
  requestShare: [];
  requestDelete: [];
}>();
</script>

<template>
  <button
    v-if="props.mode === 'full' || props.mode === 'modal'"
    type="button"
    data-testid="artifact-edit-in-chat-btn"
    :disabled="!props.canEditInChat"
    :title="props.editInChatTitle"
    class="h-8 rounded-pill bg-accent-soft px-3 text-[11px] font-medium text-accent hover:opacity-90 disabled:opacity-40 disabled:cursor-not-allowed transition-opacity"
    @click="emit('editInChat')"
  >
    在对话中编辑
  </button>

  <button
    type="button"
    data-testid="artifact-pin-btn"
    :aria-pressed="props.pinned ? 'true' : 'false'"
    :aria-label="props.pinned ? '取消固定 Space' : '固定到 Spaces'"
    :title="props.pinned ? '取消固定' : '固定到 Spaces'"
    :disabled="props.pinning"
    class="h-8 rounded-pill border px-2.5 text-[11px] font-medium transition-colors disabled:opacity-50"
    :class="
      props.pinned
        ? 'border-accent/40 bg-accent-soft text-accent'
        : 'border-hairline text-ink-secondary hover:bg-[var(--glass-item-hover)] hover:text-ink'
    "
    @click="emit('togglePin')"
  >
    {{ props.pinned ? '取消固定' : '固定' }}
  </button>

  <button
    type="button"
    data-testid="artifact-share-btn"
    aria-label="分享链接"
    title="分享只读快照链接"
    class="h-8 rounded-pill border border-hairline px-2.5 text-[11px] font-medium text-ink-secondary hover:bg-[var(--glass-item-hover)] hover:text-ink transition-colors"
    @click="emit('requestShare')"
  >
    分享
  </button>

  <button
    type="button"
    data-testid="artifact-delete-btn"
    aria-label="删除交互产物"
    title="删除交互产物"
    class="h-8 rounded-pill border border-hairline px-2.5 text-[11px] font-medium text-danger-foreground hover:bg-danger-soft transition-colors"
    @click="emit('requestDelete')"
  >
    删除
  </button>
</template>
