<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import type { FetchAttachmentBlobResult } from '@bots/client-core';
import type { AttachmentDto } from '@bots/protocol';
import { useDialogFocusTrap } from '../composables/useDialogFocusTrap.js';
import {
  formatAttachmentSize,
  triggerBlobDownload,
} from '../utils/attachments.js';

const props = defineProps<{
  attachment: AttachmentDto | null;
  previewUrl?: string | null;
  fetchAttachmentBlob?: (
    urlOrId: string,
    options?: { signal?: AbortSignal },
  ) => Promise<FetchAttachmentBlobResult>;
}>();

const emit = defineEmits<{
  close: [];
}>();

const dialogRef = ref<HTMLElement | null>(null);
const fallbackObjectUrl = ref<string | null>(null);
const isDownloading = ref(false);
const errorText = ref<string | null>(null);

const isOpen = computed(() => props.attachment !== null);
const resolvedImageUrl = computed(
  () => props.previewUrl || fallbackObjectUrl.value,
);

useDialogFocusTrap({
  containerRef: dialogRef,
  isOpen,
  onClose: () => emit('close'),
});

let activeController: AbortController | null = null;

function revokeFallbackUrl(): void {
  if (
    fallbackObjectUrl.value &&
    typeof URL !== 'undefined' &&
    typeof URL.revokeObjectURL === 'function'
  ) {
    URL.revokeObjectURL(fallbackObjectUrl.value);
  }
  fallbackObjectUrl.value = null;
}

watch(
  () => [props.attachment, props.previewUrl] as const,
  async ([att, existingUrl]) => {
    activeController?.abort();
    activeController = null;
    revokeFallbackUrl();
    errorText.value = null;

    if (!att || existingUrl || !props.fetchAttachmentBlob) {
      return;
    }

    const controller = new AbortController();
    activeController = controller;
    try {
      const result = await props.fetchAttachmentBlob(att.id, {
        signal: controller.signal,
      });
      if (controller.signal.aborted) return;
      fallbackObjectUrl.value = URL.createObjectURL(result.blob);
    } catch {
      if (controller.signal.aborted) return;
      errorText.value = '加载原图失败，请稍后重试';
    }
  },
  { immediate: true },
);

onBeforeUnmount(() => {
  activeController?.abort();
  revokeFallbackUrl();
});

async function handleDownload(): Promise<void> {
  if (!props.attachment || !props.fetchAttachmentBlob || isDownloading.value) {
    return;
  }
  isDownloading.value = true;
  errorText.value = null;
  try {
    const result = await props.fetchAttachmentBlob(props.attachment.id);
    triggerBlobDownload(result.blob, props.attachment.filename);
  } catch {
    errorText.value = '下载原图失败，请稍后重试';
  } finally {
    isDownloading.value = false;
  }
}
</script>

<template>
  <Teleport to="body">
    <Transition name="bots-modal">
      <div
        v-if="props.attachment"
        ref="dialogRef"
        data-testid="image-lightbox"
        role="dialog"
        aria-modal="true"
        :aria-label="`图片预览：${props.attachment.filename}`"
        tabindex="-1"
        class="fixed inset-0 z-50 bg-black/80 backdrop-blur-md flex flex-col items-center justify-center p-4 sm:p-8 focus:outline-none"
        @click.self="emit('close')"
      >
        <!-- Top Action Bar -->
        <div
          class="w-full max-w-4xl flex items-center justify-between gap-3 pb-3 text-white"
        >
          <div class="min-w-0">
            <p class="text-sm font-medium truncate" :title="props.attachment.filename">
              {{ props.attachment.filename }}
            </p>
            <p class="text-xs text-white/70">
              {{ formatAttachmentSize(props.attachment.sizeBytes) }}
            </p>
          </div>
          <div class="flex items-center gap-2 shrink-0">
            <button
              type="button"
              data-testid="lightbox-download-btn"
              :disabled="isDownloading || !props.fetchAttachmentBlob"
              class="min-h-[40px] md:min-h-[34px] rounded-pill bg-white/15 hover:bg-white/25 px-3.5 py-1.5 text-xs font-medium text-white transition-colors disabled:opacity-50"
              @click="handleDownload"
            >
              {{ isDownloading ? '下载中…' : '下载原图' }}
            </button>
            <button
              type="button"
              data-testid="lightbox-close-btn"
              aria-label="关闭预览"
              class="min-h-[40px] min-w-[40px] md:min-h-[34px] md:min-w-[34px] rounded-pill bg-white/15 hover:bg-white/25 inline-flex items-center justify-center text-base text-white transition-colors"
              @click="emit('close')"
            >
              ×
            </button>
          </div>
        </div>

        <!-- Image Stage -->
        <div
          class="flex-1 min-h-0 w-full max-w-5xl flex items-center justify-center"
          @click.self="emit('close')"
        >
          <img
            v-if="resolvedImageUrl"
            data-testid="lightbox-image"
            :src="resolvedImageUrl"
            :alt="props.attachment.filename"
            class="max-h-[82dvh] max-w-full rounded-card object-contain shadow-2xl select-none"
          />
          <p v-else-if="errorText" class="text-sm text-white/85">
            {{ errorText }}
          </p>
          <p v-else class="text-sm text-white/75 animate-pulse">
            正在加载原图…
          </p>
        </div>
      </div>
    </Transition>
  </Teleport>
</template>
