<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import type { FetchAttachmentBlobResult } from '@bots/client-core';
import type { AttachmentDto } from '@bots/protocol';
import {
  formatAttachmentSize,
  formatFileExtensionBadge,
  triggerBlobDownload,
} from '../utils/attachments.js';

const props = defineProps<{
  attachments: readonly AttachmentDto[];
  fetchAttachmentBlob?: (
    urlOrId: string,
    options?: { signal?: AbortSignal },
  ) => Promise<FetchAttachmentBlobResult>;
}>();

const emit = defineEmits<{
  openLightbox: [payload: { attachment: AttachmentDto; previewUrl: string | null }];
}>();

const imageAttachments = computed(() =>
  props.attachments.filter((att) => att.kind === 'image'),
);
const fileAttachments = computed(() =>
  props.attachments.filter((att) => att.kind !== 'image'),
);

const imageUrlsById = ref<Readonly<Record<string, string>>>({});
const imageErrorById = ref<Readonly<Record<string, boolean>>>({});
const downloadingById = ref<Readonly<Record<string, boolean>>>({});
const downloadError = ref<string | null>(null);

const controllersById = new Map<string, AbortController>();
const loadedBlobUrls = new Map<string, string>();

function revokeUrl(url: string): void {
  if (typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
    URL.revokeObjectURL(url);
  }
}

async function loadImage(att: AttachmentDto): Promise<void> {
  if (!props.fetchAttachmentBlob) return;
  if (loadedBlobUrls.has(att.id) || controllersById.has(att.id)) return;

  const controller = new AbortController();
  controllersById.set(att.id, controller);

  try {
    const result = await props.fetchAttachmentBlob(att.id, {
      signal: controller.signal,
    });
    if (controller.signal.aborted) return;
    const objectUrl = URL.createObjectURL(result.blob);
    loadedBlobUrls.set(att.id, objectUrl);
    imageUrlsById.value = {
      ...imageUrlsById.value,
      [att.id]: objectUrl,
    };
  } catch {
    if (controller.signal.aborted) return;
    imageErrorById.value = {
      ...imageErrorById.value,
      [att.id]: true,
    };
  } finally {
    if (controllersById.get(att.id) === controller) {
      controllersById.delete(att.id);
    }
  }
}

watch(
  imageAttachments,
  (nextImages) => {
    const activeIds = new Set(nextImages.map((img) => img.id));

    for (const [id, controller] of controllersById.entries()) {
      if (!activeIds.has(id)) {
        controller.abort();
        controllersById.delete(id);
      }
    }

    let removedAny = false;
    for (const [id, url] of loadedBlobUrls.entries()) {
      if (!activeIds.has(id)) {
        revokeUrl(url);
        loadedBlobUrls.delete(id);
        removedAny = true;
      }
    }
    if (removedAny) {
      const nextMap: Record<string, string> = {};
      for (const [id, url] of loadedBlobUrls.entries()) {
        nextMap[id] = url;
      }
      imageUrlsById.value = nextMap;
    }

    for (const img of nextImages) {
      void loadImage(img);
    }
  },
  { immediate: true },
);

onBeforeUnmount(() => {
  for (const controller of controllersById.values()) {
    controller.abort();
  }
  controllersById.clear();
  for (const url of loadedBlobUrls.values()) {
    revokeUrl(url);
  }
  loadedBlobUrls.clear();
});

async function handleDownloadFile(att: AttachmentDto): Promise<void> {
  if (!props.fetchAttachmentBlob || downloadingById.value[att.id]) return;
  downloadError.value = null;
  downloadingById.value = {
    ...downloadingById.value,
    [att.id]: true,
  };
  try {
    const result = await props.fetchAttachmentBlob(att.id);
    triggerBlobDownload(result.blob, att.filename);
  } catch {
    downloadError.value = `下载「${att.filename}」失败，请稍后重试`;
  } finally {
    const { [att.id]: _removed, ...rest } = downloadingById.value;
    downloadingById.value = rest;
  }
}
</script>

<template>
  <div
    v-if="props.attachments.length > 0"
    data-testid="message-attachments"
    class="space-y-2"
  >
    <!-- Responsive Image Grid -->
    <div
      v-if="imageAttachments.length > 0"
      data-testid="message-image-grid"
      class="grid gap-1.5"
      :class="
        imageAttachments.length === 1
          ? 'grid-cols-1'
          : imageAttachments.length === 2
            ? 'grid-cols-2'
            : 'grid-cols-2 sm:grid-cols-3'
      "
    >
      <button
        v-for="img in imageAttachments"
        :key="img.id"
        type="button"
        data-testid="message-attachment-image"
        :aria-label="`预览图片 ${img.filename}`"
        class="group relative block overflow-hidden rounded-card bg-black/10 dark:bg-white/10 focus:outline-none focus-visible:ring-2 focus-visible:ring-accent"
        :class="
          imageAttachments.length === 1
            ? 'max-w-[280px] max-h-[260px]'
            : 'aspect-square w-full min-w-[96px]'
        "
        @click="
          emit('openLightbox', {
            attachment: img,
            previewUrl: imageUrlsById[img.id] ?? null,
          })
        "
      >
        <img
          v-if="imageUrlsById[img.id]"
          :src="imageUrlsById[img.id]"
          :alt="img.filename"
          loading="lazy"
          class="w-full h-full object-cover transition-transform duration-200 ease-liquid group-hover:scale-[1.02]"
        />
        <div
          v-else-if="imageErrorById[img.id]"
          class="flex h-24 w-36 items-center justify-center px-2 text-center text-[11px] opacity-80"
        >
          图片加载失败
        </div>
        <div
          v-else
          class="flex h-24 w-36 items-center justify-center text-[11px] opacity-75 animate-pulse"
        >
          加载图片中…
        </div>
      </button>
    </div>

    <!-- File Attachment Cards -->
    <div
      v-if="fileAttachments.length > 0"
      class="flex flex-col gap-1.5"
    >
      <button
        v-for="file in fileAttachments"
        :key="file.id"
        type="button"
        data-testid="message-attachment-file"
        :disabled="Boolean(downloadingById[file.id])"
        :aria-label="`下载文件 ${file.filename}`"
        class="w-full min-w-[200px] max-w-[320px] min-h-[44px] rounded-card bg-white/18 dark:bg-black/20 hover:bg-white/28 dark:hover:bg-black/30 ring-1 ring-inset ring-white/25 dark:ring-white/10 px-3 py-2 flex items-center gap-2.5 text-left transition-colors disabled:opacity-60"
        @click="handleDownloadFile(file)"
      >
        <span
          class="shrink-0 w-9 h-9 rounded-control bg-white/25 dark:bg-white/10 flex items-center justify-center text-[10px] font-semibold tracking-wide"
        >
          {{ formatFileExtensionBadge(file.filename, file.mimeType) }}
        </span>
        <span class="min-w-0 flex-1">
          <span class="block text-xs font-medium truncate" :title="file.filename">
            {{ file.filename }}
          </span>
          <span class="block text-[11px] opacity-80">
            {{
              downloadingById[file.id]
                ? '下载中…'
                : formatAttachmentSize(file.sizeBytes)
            }}
          </span>
        </span>
        <svg
          class="w-4 h-4 shrink-0 opacity-80"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="2"
          aria-hidden="true"
        >
          <path
            stroke-linecap="round"
            stroke-linejoin="round"
            d="M12 3v12m0 0-4-4m4 4 4-4M4 19h16"
          />
        </svg>
      </button>
    </div>

    <p
      v-if="downloadError"
      role="alert"
      class="text-[11px] text-danger-foreground bg-danger-soft/90 rounded-control px-2.5 py-1"
    >
      {{ downloadError }}
    </p>
  </div>
</template>
