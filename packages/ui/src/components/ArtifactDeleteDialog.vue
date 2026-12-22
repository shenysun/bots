<script setup lang="ts">
import { computed, ref } from 'vue';
import type { ArtifactSummaryDto } from '@bots/protocol';
import { useDialogFocusTrap } from '../composables/useDialogFocusTrap.js';

const props = withDefaults(
  defineProps<{
    artifact: ArtifactSummaryDto | null;
    deleting?: boolean;
    error?: string | null;
  }>(),
  {
    deleting: false,
    error: null,
  },
);

const emit = defineEmits<{
  cancel: [];
  confirm: [];
}>();

const dialogRef = ref<HTMLElement | null>(null);
const isOpen = computed(() => props.artifact !== null);

useDialogFocusTrap({
  containerRef: dialogRef,
  isOpen,
  onClose: () => {
    if (!props.deleting) {
      emit('cancel');
    }
  },
});
</script>

<template>
  <div
    v-if="props.artifact"
    class="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/40 backdrop-blur-xs"
    @click.self="!props.deleting && emit('cancel')"
  >
    <div
      ref="dialogRef"
      role="alertdialog"
      aria-modal="true"
      aria-labelledby="artifact-delete-title"
      data-testid="artifact-delete-dialog"
      tabindex="-1"
      class="w-full max-w-sm rounded-sheet liquid-glass-strong p-5 space-y-4 text-ink shadow-glass-lg focus:outline-none"
    >
      <div class="space-y-1.5">
        <h3 id="artifact-delete-title" class="text-sm font-semibold text-ink">
          确认删除交互产物？
        </h3>
        <p class="text-xs text-ink-secondary leading-relaxed">
          将永久删除「{{ props.artifact.title }}」及其全部历史版本，并从 Spaces 侧边栏与已打开的预览中移除。此操作无法撤销。
        </p>
      </div>

      <p
        v-if="props.error"
        data-testid="artifact-delete-error"
        role="alert"
        class="rounded-control bg-danger-soft px-3 py-2 text-xs text-danger-foreground"
      >
        {{ props.error }}
      </p>

      <div class="flex items-center justify-end gap-2">
        <button
          type="button"
          data-testid="artifact-delete-cancel-btn"
          :disabled="props.deleting"
          class="h-9 rounded-pill border border-hairline px-3.5 text-xs font-medium text-ink-secondary hover:bg-[var(--glass-item-hover)] hover:text-ink disabled:opacity-50 transition-colors"
          @click="emit('cancel')"
        >
          取消
        </button>
        <button
          type="button"
          data-testid="artifact-delete-confirm-btn"
          :disabled="props.deleting"
          class="h-9 rounded-pill bg-danger-soft px-3.5 text-xs font-semibold text-danger-foreground hover:opacity-90 disabled:opacity-50 transition-opacity"
          @click="emit('confirm')"
        >
          {{ props.deleting ? '正在删除…' : '确认删除' }}
        </button>
      </div>
    </div>
  </div>
</template>
