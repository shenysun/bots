<script setup lang="ts">
import type { AttachmentDto, AttachmentKind } from '@bots/protocol';
import {
  formatAttachmentSize,
  formatFileExtensionBadge,
} from '../utils/attachments.js';

export interface PendingAttachmentItem {
  readonly localId: string;
  readonly file: File;
  readonly filename: string;
  readonly mimeType: string;
  readonly kind: AttachmentKind;
  readonly sizeBytes: number;
  readonly previewUrl: string | null;
  readonly status: 'uploading' | 'ready' | 'error';
  readonly progressPercent: number;
  readonly uploaded: AttachmentDto | null;
  readonly error: string | null;
  readonly canRetry: boolean;
}

const props = defineProps<{
  items: readonly PendingAttachmentItem[];
  notice?: string | null;
}>();

const emit = defineEmits<{
  remove: [localId: string];
  retry: [localId: string];
  dismissNotice: [];
}>();
</script>

<template>
  <div
    v-if="props.items.length > 0 || props.notice"
    data-testid="pending-attachments-strip"
    class="mx-auto w-full max-w-[660px] space-y-2"
  >
    <div
      v-if="props.notice"
      data-testid="attachment-limit-notice"
      role="alert"
      class="liquid-glass rounded-item px-3 py-2 text-xs text-danger-foreground bg-danger-soft ring-1 ring-inset ring-danger/25 flex items-center justify-between gap-2"
    >
      <span class="min-w-0 break-words">{{ props.notice }}</span>
      <button
        type="button"
        data-testid="attachment-notice-dismiss"
        aria-label="关闭附件提示"
        class="shrink-0 min-h-[28px] min-w-[28px] rounded-pill text-xs text-danger-foreground/80 hover:text-danger-foreground hover:bg-danger-foreground/10 transition-colors"
        @click="emit('dismissNotice')"
      >
        ×
      </button>
    </div>

    <div
      v-if="props.items.length > 0"
      class="flex items-stretch gap-2 overflow-x-auto pb-1 no-scrollbar"
    >
      <div
        v-for="item in props.items"
        :key="item.localId"
        data-testid="pending-attachment-item"
        :data-status="item.status"
        class="liquid-glass relative shrink-0 w-[208px] rounded-card p-2 flex items-center gap-2.5 ring-1 ring-inset transition-all duration-150"
        :class="
          item.status === 'error'
            ? 'ring-danger/45 bg-danger-soft/50'
            : 'ring-hairline'
        "
      >
        <!-- Thumbnail or File Type Badge -->
        <div
          class="w-11 h-11 rounded-control overflow-hidden shrink-0 bg-ink/[0.06] flex items-center justify-center"
        >
          <img
            v-if="item.kind === 'image' && item.previewUrl"
            data-testid="pending-attachment-thumb"
            :src="item.previewUrl"
            :alt="item.filename"
            class="w-full h-full object-cover"
          />
          <span
            v-else
            data-testid="pending-attachment-badge"
            class="text-[10px] font-semibold tracking-wide text-accent px-1"
          >
            {{ formatFileExtensionBadge(item.filename, item.mimeType) }}
          </span>
        </div>

        <!-- Metadata + Progress / Error -->
        <div class="min-w-0 flex-1 space-y-0.5 pr-4">
          <p
            class="text-xs font-medium text-ink truncate"
            :title="item.filename"
          >
            {{ item.filename }}
          </p>

          <p
            v-if="item.status === 'uploading'"
            data-testid="pending-attachment-progress"
            class="text-[11px] text-ink-secondary"
          >
            上传中 {{ item.progressPercent }}%
          </p>
          <p
            v-else-if="item.status === 'error'"
            data-testid="pending-attachment-error"
            class="text-[11px] text-danger-foreground truncate"
            :title="item.error ?? undefined"
          >
            {{ item.error || '上传失败' }}
          </p>
          <p v-else class="text-[11px] text-ink-muted">
            {{ formatAttachmentSize(item.sizeBytes) }}
          </p>

          <!-- Progress Track -->
          <div
            v-if="item.status === 'uploading'"
            class="h-1 w-full rounded-pill bg-ink/10 overflow-hidden"
          >
            <div
              class="h-full bg-accent transition-all duration-150"
              :style="{ width: `${Math.max(8, item.progressPercent)}%` }"
            />
          </div>

          <!-- Retry Action on Upload Failure -->
          <button
            v-if="item.status === 'error' && item.canRetry"
            type="button"
            data-testid="pending-attachment-retry"
            class="mt-0.5 inline-flex items-center rounded-pill bg-danger-foreground/15 px-2 py-0.5 text-[10px] font-medium text-danger-foreground hover:bg-danger-foreground/25 transition-colors"
            @click="emit('retry', item.localId)"
          >
            重试
          </button>
        </div>

        <!-- Remove Button -->
        <button
          type="button"
          data-testid="pending-attachment-remove"
          :aria-label="`移除附件 ${item.filename}`"
          class="absolute top-1 right-1 w-6 h-6 rounded-pill inline-flex items-center justify-center text-xs text-ink-muted hover:text-ink hover:bg-ink/10 transition-colors"
          @click="emit('remove', item.localId)"
        >
          ×
        </button>
      </div>
    </div>
  </div>
</template>
