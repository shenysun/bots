<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue';
import type {
  ActiveSessionRun,
  UploadAttachmentOptions,
  WsConnectionStatus,
} from '@bots/client-core';
import type { AttachmentDto, BotDto, PendingChatMessage } from '@bots/protocol';
import { useGroupMentionAutocomplete } from '../composables/useGroupMentionAutocomplete.js';
import {
  formatAttachmentUploadError,
  inferAttachmentKind,
  MAX_ATTACHMENTS_PER_MESSAGE,
  validateAttachmentFile,
} from '../utils/attachments.js';
import AttachmentPreviewStrip, {
  type PendingAttachmentItem,
} from './AttachmentPreviewStrip.vue';
import BotAvatar from './BotAvatar.vue';
import MentionAutocomplete from './MentionAutocomplete.vue';
import PendingMessageBar from './PendingMessageBar.vue';

export interface ComposerSendPayload {
  readonly content: string;
  readonly attachmentIds?: string[];
  readonly mentionBotIds?: string[];
  readonly mentionAll?: boolean;
}

const props = withDefaults(
  defineProps<{
    sessionId: string | null;
    isGroupSession: boolean;
    groupMembers?: readonly BotDto[];
    activeRun?: ActiveSessionRun;
    pendingMessage?: PendingChatMessage | null;
    wsStatus: WsConnectionStatus;
    uploadAttachment?: (
      file: Blob,
      options?: UploadAttachmentOptions,
    ) => Promise<AttachmentDto>;
  }>(),
  {
    groupMembers: () => [],
  },
);

const emit = defineEmits<{
  sendMessage: [payload: ComposerSendPayload];
  stopRun: [];
  interruptAndSend: [];
}>();

const MAX_TEXTAREA_HEIGHT = 160;

const draft = ref('');
const textareaRef = ref<HTMLTextAreaElement | null>(null);
const fileInputRef = ref<HTMLInputElement | null>(null);

const {
  mentionAll,
  selectedMentionBotIds,
  mentionCandidates,
  mentionActiveIndex,
  resetMentions,
  toggleMentionAll,
  toggleMentionBot,
  refreshMentionQuery,
  selectMentionCandidate,
  handleMentionKeydown,
  resolveSubmitMentions,
} = useGroupMentionAutocomplete({
  isGroupSession: () => props.isGroupSession,
  groupMembers: () => props.groupMembers,
  draft,
  textareaRef,
  onTextUpdated: syncTextareaHeight,
});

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
const canSend = computed(() => {
  if (!props.sessionId || props.wsStatus !== 'connected') {
    return false;
  }
  if (hasUploadingAttachment.value) {
    return false;
  }
  return draft.value.trim().length > 0 || readyAttachmentIds.value.length > 0;
});

function handleTextareaInput(): void {
  syncTextareaHeight();
  refreshMentionQuery();
}

function syncTextareaHeight(): void {
  const el = textareaRef.value;
  if (!el) return;
  el.style.height = 'auto';
  const scrollHeight = el.scrollHeight;
  if (scrollHeight > 0) {
    el.style.height = `${Math.min(scrollHeight, MAX_TEXTAREA_HEIGHT)}px`;
  }
  el.style.overflowY = scrollHeight > MAX_TEXTAREA_HEIGHT ? 'auto' : 'hidden';
}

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

watch(draft, async () => {
  await nextTick();
  syncTextareaHeight();
});

watch(
  () => props.sessionId,
  async () => {
    resetMentions();
    clearPendingAttachments(true);
    await nextTick();
    syncTextareaHeight();
  },
);

onBeforeUnmount(() => {
  clearPendingAttachments(true);
});

function updateItem(
  localId: string,
  updater: (item: PendingAttachmentItem) => PendingAttachmentItem,
): void {
  pendingItems.value = pendingItems.value.map((item) =>
    item.localId === localId ? updater(item) : item,
  );
}

async function startUpload(localId: string, file: File): Promise<void> {
  if (!props.uploadAttachment) {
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
    const uploaded = await props.uploadAttachment(file, {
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
  fileInputRef.value?.click();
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

function submitDraft(): void {
  if (!canSend.value) return;
  const text = draft.value.trim();
  const attachmentIds = [...readyAttachmentIds.value];
  const payload: ComposerSendPayload = {
    content: text,
    ...(attachmentIds.length > 0 ? { attachmentIds } : {}),
    ...resolveSubmitMentions(text),
  };
  draft.value = '';
  resetMentions();
  clearPendingAttachments(false);
  emit('sendMessage', payload);
}

function handleKeydown(event: KeyboardEvent): void {
  if (handleMentionKeydown(event)) {
    return;
  }
  if (event.key === 'Enter' && !event.shiftKey) {
    event.preventDefault();
    submitDraft();
  }
}
</script>

<template>
  <div
    data-testid="chat-composer-dropzone"
    class="relative shrink-0 px-4 md:px-8 pt-2 pb-[max(1rem,env(safe-area-inset-bottom))] space-y-2"
    @dragenter.prevent="handleDragEnter"
    @dragover="handleDragOver"
    @dragleave="handleDragLeave"
    @drop="handleDrop"
  >
    <!-- Drag-and-Drop Overlay Highlight -->
    <div
      v-if="isDragActive"
      data-testid="composer-drop-overlay"
      class="pointer-events-none absolute inset-x-4 md:inset-x-8 inset-y-1 z-20 mx-auto max-w-[660px] rounded-modal bg-accent/12 backdrop-blur-sm ring-2 ring-dashed ring-accent flex items-center justify-center text-xs font-medium text-accent"
    >
      松开即可添加图片或文件附件
    </div>

    <!-- Group @Mention Capsule Bar -->
    <div
      v-if="props.isGroupSession && props.groupMembers.length > 0"
      data-testid="mention-bar"
      class="mx-auto max-w-[660px] flex items-center gap-1.5 overflow-x-auto pb-0.5 no-scrollbar"
    >
      <button
        type="button"
        data-testid="mention-all-pill"
        :aria-pressed="mentionAll"
        class="liquid-interactive shrink-0 min-h-[36px] md:min-h-[32px] px-3 rounded-pill text-xs font-medium inline-flex items-center gap-1.5 transition-all duration-150 ease-liquid active:scale-95"
        :class="
          mentionAll
            ? 'bg-accent text-accent-foreground shadow-glass-sm'
            : 'liquid-glass-pill text-ink-secondary hover:text-ink'
        "
        @click="toggleMentionAll"
      >
        <span>@全员</span>
      </button>

      <button
        v-for="member in props.groupMembers"
        :key="member.id"
        type="button"
        data-testid="mention-member-pill"
        :aria-pressed="selectedMentionBotIds.includes(member.id)"
        class="liquid-interactive shrink-0 min-h-[36px] md:min-h-[32px] pl-1.5 pr-3 rounded-pill text-xs font-medium inline-flex items-center gap-1.5 transition-all duration-150 ease-liquid active:scale-95"
        :class="
          selectedMentionBotIds.includes(member.id)
            ? 'bg-accent text-accent-foreground shadow-glass-sm'
            : 'liquid-glass-pill text-ink-secondary hover:text-ink'
        "
        @click="toggleMentionBot(member.id)"
      >
        <BotAvatar
          :bot-id="member.id"
          :name="member.name"
          class="!w-4 !h-4"
        />
        <span>@{{ member.name }}</span>
      </button>
    </div>

    <!-- Queued Pending Message Bar -->
    <PendingMessageBar
      v-if="props.pendingMessage"
      :pending-message="props.pendingMessage"
      :ws-status="props.wsStatus"
      @interrupt-and-send="emit('interruptAndSend')"
    />

    <!-- Inline @Mention Autocomplete Popover -->
    <MentionAutocomplete
      :candidates="mentionCandidates"
      :active-index="mentionActiveIndex"
      @select="(candidate) => void selectMentionCandidate(candidate)"
    />

    <!-- Pending Attachments Preview Strip -->
    <AttachmentPreviewStrip
      :items="pendingItems"
      :notice="limitNotice"
      @remove="handleRemovePending"
      @retry="handleRetryPending"
      @dismiss-notice="limitNotice = null"
    />

    <!-- Floating Liquid Glass Composer Form -->
    <form
      class="liquid-glass-strong liquid-interactive mx-auto max-w-[660px] rounded-modal flex items-end gap-2 pl-2.5 pr-2.5 py-2 transition-shadow duration-200 ease-liquid focus-within:ring-1 focus-within:ring-accent/40"
      @submit.prevent="submitDraft"
    >
      <input
        ref="fileInputRef"
        data-testid="attachment-file-input"
        type="file"
        multiple
        class="hidden"
        @change="handleFileInputChange"
      />
      <button
        type="button"
        data-testid="attachment-picker-btn"
        aria-label="添加附件"
        title="添加图片或文件附件"
        :disabled="props.wsStatus !== 'connected'"
        class="shrink-0 min-h-[44px] min-w-[44px] md:min-h-[34px] md:min-w-[34px] rounded-pill inline-flex items-center justify-center text-ink-secondary hover:text-ink hover:bg-ink/[0.06] disabled:opacity-40 disabled:pointer-events-none transition-colors"
        @click="openFilePicker"
      >
        <svg
          class="w-4 h-4"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="2"
          aria-hidden="true"
        >
          <path
            stroke-linecap="round"
            stroke-linejoin="round"
            d="m21.44 11.05-9.19 9.19a6 6 0 0 1-8.49-8.49l8.57-8.57A4 4 0 1 1 18 8.84l-8.59 8.57a2 2 0 0 1-2.83-2.83l8.49-8.48"
          />
        </svg>
      </button>

      <textarea
        ref="textareaRef"
        v-model="draft"
        data-testid="chat-input"
        rows="1"
        :placeholder="
          props.isGroupSession
            ? mentionAll
              ? '@全员 提问…'
              : selectedMentionBotIds.length > 0
                ? `向已选 ${selectedMentionBotIds.length} 位成员提问…`
                : '在群组中提问，或点上方 @提及 指定成员…'
            : '输入消息，按 Enter 发送，支持粘贴截图或拖入文件…'
        "
        class="flex-1 resize-none bg-transparent py-2 text-[14.5px] leading-snug text-ink placeholder:text-ink-muted focus:outline-none max-h-[160px] overflow-y-hidden"
        @input="handleTextareaInput"
        @click="refreshMentionQuery"
        @keydown="handleKeydown"
        @paste="handlePaste"
      />

      <button
        v-if="props.activeRun"
        type="button"
        data-testid="chat-stop-btn"
        :disabled="props.wsStatus !== 'connected'"
        class="shrink-0 min-h-[44px] md:min-h-0 rounded-pill bg-ink text-canvas px-4 py-2 text-xs font-medium hover:opacity-90 disabled:opacity-40 disabled:pointer-events-none transition-all duration-200 ease-liquid active:scale-95"
        @click="emit('stopRun')"
      >
        停止
      </button>
      <button
        v-if="!props.activeRun || canSend"
        type="submit"
        data-testid="chat-send-btn"
        :disabled="!canSend"
        class="shrink-0 min-h-[44px] md:min-h-0 rounded-pill bg-accent text-accent-foreground px-4 py-2 text-xs font-medium shadow-glass-sm hover:opacity-90 disabled:opacity-40 disabled:pointer-events-none transition-all duration-200 ease-liquid active:scale-95"
      >
        发送
      </button>
    </form>
  </div>
</template>
