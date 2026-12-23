import { computed, onBeforeUnmount, ref, type Ref } from 'vue';
import type { UploadAttachmentOptions } from '@bots/client-core';
import type { AttachmentDto } from '@bots/protocol';
import type { PendingAttachmentItem } from '../components/AttachmentPreviewStrip.vue';
import {
  formatAttachmentUploadError,
  inferAttachmentKind,
  MAX_ATTACHMENTS_PER_MESSAGE,
  validateAttachmentFile,
} from '../utils/attachments.js';

export function useComposerAttachments(options: {
  fileInputRef: Ref<HTMLInputElement | null>;
  uploadAttachment: () =>
    | ((file: Blob, options?: UploadAttachmentOptions) => Promise<AttachmentDto>)
    | undefined;
}) {
  const pendingItems = ref<PendingAttachmentItem[]>([]);
  const limitNotice = ref<string | null>(null);
  const isDragActive = ref(false);
  let dragEnterDepth = 0;
  let localSeq = 0;
  const abortByLocalId = new Map<string, AbortController>();

  const hasUploadingAttachment = computed(() =>
    pendingItems.value.some((item) => item.status === 'uploading'),
  );
  const readyAttachmentIds = computed(() =>
    pendingItems.value
      .filter((item) => item.status === 'ready' && item.uploaded !== null)
      .map((item) => item.uploaded!.id),
  );

  function revokePreviewUrl(url: string | null): void {
    if (url && typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
      URL.revokeObjectURL(url);
    }
  }

  function clearPendingAttachments(abortInFlight: boolean): void {
    if (abortInFlight) {
      for (const controller of abortByLocalId.values()) {
        controller.abort();
      }
      abortByLocalId.clear();
    }
    for (const item of pendingItems.value) {
      revokePreviewUrl(item.previewUrl);
    }
    pendingItems.value = [];
    limitNotice.value = null;
  }

  function updateItem(
    localId: string,
    updater: (item: PendingAttachmentItem) => PendingAttachmentItem,
  ): void {
    pendingItems.value = pendingItems.value.map((item) =>
      item.localId === localId ? updater(item) : item,
    );
  }

  async function startUpload(localId: string, file: File): Promise<void> {
    const uploadFn = options.uploadAttachment();
    if (!uploadFn) {
      updateItem(localId, (item) => ({
        ...item,
        status: 'error',
        error: '当前环境暂不支持上传附件',
        canRetry: false,
      }));
      return;
    }

    const controller = new AbortController();
    abortByLocalId.set(localId, controller);

    updateItem(localId, (item) => ({
      ...item,
      status: 'uploading',
      progressPercent: 0,
      error: null,
      canRetry: false,
    }));

    try {
      const uploaded = await uploadFn(file, {
        filename: file.name || 'attachment',
        signal: controller.signal,
        onProgress: (progress) => {
          updateItem(localId, (item) =>
            item.status === 'uploading'
              ? { ...item, progressPercent: progress.percent }
              : item,
          );
        },
      });
      if (!pendingItems.value.some((i) => i.localId === localId)) {
        return;
      }
      updateItem(localId, (item) => ({
        ...item,
        status: 'ready',
        progressPercent: 100,
        uploaded,
        error: null,
        canRetry: false,
      }));
    } catch (err) {
      if (controller.signal.aborted) {
        return;
      }
      if (!pendingItems.value.some((i) => i.localId === localId)) {
        return;
      }
      updateItem(localId, (item) => ({
        ...item,
        status: 'error',
        error: formatAttachmentUploadError(err),
        canRetry: true,
      }));
    } finally {
      if (abortByLocalId.get(localId) === controller) {
        abortByLocalId.delete(localId);
      }
    }
  }

  function addFiles(rawFiles: readonly File[]): void {
    if (rawFiles.length === 0) return;

    const remainingSlots = MAX_ATTACHMENTS_PER_MESSAGE - pendingItems.value.length;
    if (remainingSlots <= 0) {
      limitNotice.value = `单条消息最多添加 ${MAX_ATTACHMENTS_PER_MESSAGE} 个附件`;
      return;
    }

    let filesToAdd = rawFiles;
    if (rawFiles.length > remainingSlots) {
      filesToAdd = rawFiles.slice(0, remainingSlots);
      limitNotice.value = `单条消息最多添加 ${MAX_ATTACHMENTS_PER_MESSAGE} 个附件，已忽略超出的 ${rawFiles.length - remainingSlots} 个文件`;
    } else {
      limitNotice.value = null;
    }

    const createdItems: PendingAttachmentItem[] = [];
    const toUpload: Array<{ localId: string; file: File }> = [];

    for (const file of filesToAdd) {
      localSeq += 1;
      const localId = `pending-att-${localSeq}`;
      const kind = inferAttachmentKind(file);
      const previewUrl =
        kind === 'image' &&
        typeof URL !== 'undefined' &&
        typeof URL.createObjectURL === 'function'
          ? URL.createObjectURL(file)
          : null;
      const validationError = validateAttachmentFile(file);

      if (validationError) {
        createdItems.push({
          localId,
          file,
          filename: file.name || 'attachment',
          mimeType: file.type || 'application/octet-stream',
          kind,
          sizeBytes: file.size,
          previewUrl,
          status: 'error',
          progressPercent: 0,
          uploaded: null,
          error: validationError,
          canRetry: false,
        });
      } else {
        createdItems.push({
          localId,
          file,
          filename: file.name || 'attachment',
          mimeType: file.type || 'application/octet-stream',
          kind,
          sizeBytes: file.size,
          previewUrl,
          status: 'uploading',
          progressPercent: 0,
          uploaded: null,
          error: null,
          canRetry: false,
        });
        toUpload.push({ localId, file });
      }
    }

    pendingItems.value = [...pendingItems.value, ...createdItems];
    for (const entry of toUpload) {
      void startUpload(entry.localId, entry.file);
    }
  }

  function openFilePicker(): void {
    options.fileInputRef.value?.click();
  }

  function handleFileInputChange(event: Event): void {
    const input = event.target as HTMLInputElement | null;
    if (!input?.files || input.files.length === 0) return;
    addFiles(Array.from(input.files));
    input.value = '';
  }

  function handleRemovePending(localId: string): void {
    const controller = abortByLocalId.get(localId);
    if (controller) {
      controller.abort();
      abortByLocalId.delete(localId);
    }
    const target = pendingItems.value.find((i) => i.localId === localId);
    if (target) {
      revokePreviewUrl(target.previewUrl);
    }
    pendingItems.value = pendingItems.value.filter((i) => i.localId !== localId);
  }

  function handleRetryPending(localId: string): void {
    const target = pendingItems.value.find((i) => i.localId === localId);
    if (!target || !target.canRetry) return;
    void startUpload(localId, target.file);
  }

  function handleDragEnter(event: DragEvent): void {
    if (!event.dataTransfer) return;
    dragEnterDepth += 1;
    isDragActive.value = true;
  }

  function handleDragOver(event: DragEvent): void {
    event.preventDefault();
    if (event.dataTransfer) {
      event.dataTransfer.dropEffect = 'copy';
    }
    isDragActive.value = true;
  }

  function handleDragLeave(): void {
    dragEnterDepth = Math.max(0, dragEnterDepth - 1);
    if (dragEnterDepth === 0) {
      isDragActive.value = false;
    }
  }

  function handleDrop(event: DragEvent): void {
    event.preventDefault();
    dragEnterDepth = 0;
    isDragActive.value = false;
    const files = event.dataTransfer?.files;
    if (!files || files.length === 0) return;
    addFiles(Array.from(files));
  }

  function handlePaste(event: ClipboardEvent): void {
    const clipboard = event.clipboardData;
    if (!clipboard) return;
    const pastedFiles: File[] = [];
    if (clipboard.files && clipboard.files.length > 0) {
      for (const file of Array.from(clipboard.files)) {
        pastedFiles.push(file);
      }
    } else if (clipboard.items) {
      for (const item of Array.from(clipboard.items)) {
        if (item.kind === 'file') {
          const file = item.getAsFile();
          if (file) pastedFiles.push(file);
        }
      }
    }
    if (pastedFiles.length === 0) return;
    event.preventDefault();
    addFiles(pastedFiles);
  }

  onBeforeUnmount(() => {
    clearPendingAttachments(true);
  });

  return {
    pendingItems,
    limitNotice,
    isDragActive,
    hasUploadingAttachment,
    readyAttachmentIds,
    clearPendingAttachments,
    openFilePicker,
    handleFileInputChange,
    handleRemovePending,
    handleRetryPending,
    handleDragEnter,
    handleDragOver,
    handleDragLeave,
    handleDrop,
    handlePaste,
  };
}
