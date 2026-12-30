<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue';
import type {
  ActiveSessionRun, TranscribeAudioOptions, UploadAttachmentOptions, WsConnectionStatus,
} from '@bots/client-core';
import type {
  AttachmentDto, BotDto, PendingChatMessage, TurnOverrides, VoiceTranscribeResult,
} from '@bots/protocol';
import { useComposerAttachments } from '../composables/useComposerAttachments.js';
import { useComposerSlashCommands } from '../composables/useComposerSlashCommands.js';
import { useGroupMentionAutocomplete } from '../composables/useGroupMentionAutocomplete.js';
import {
  MAX_CHAT_SEND_CONTENT_CHARS,
  canSubmitComposerAnnotations,
  formatComposerAnnotationsMessage,
  type ComposerArtifactAnnotation,
} from '../utils/artifactAnnotations.js';
import {
  EMPTY_COMPOSER_SLASH_CONTEXT,
  type AutocompleteCandidate,
  type ComposerSlashContext,
} from '../utils/slashCommands.js';
import AttachmentPreviewStrip from './AttachmentPreviewStrip.vue';
import BotAvatar from './BotAvatar.vue';
import ComposerAnnotationStrip from './ComposerAnnotationStrip.vue';
import ComposerSlashBar from './ComposerSlashBar.vue';
import ComposerVoiceButton from './ComposerVoiceButton.vue';
import MentionAutocomplete from './MentionAutocomplete.vue';
import PendingMessageBar from './PendingMessageBar.vue';

export interface ComposerSendPayload {
  readonly content: string;
  readonly attachmentIds?: string[];
  readonly mentionBotIds?: string[];
  readonly mentionAll?: boolean;
  readonly turnOverrides?: TurnOverrides;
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
    voiceSttEnabled?: boolean;
    transcribeAudio?: (
      audio: Blob,
      options?: TranscribeAudioOptions,
    ) => Promise<VoiceTranscribeResult>;
    slashContext?: ComposerSlashContext;
    annotations?: readonly ComposerArtifactAnnotation[];
    focusSignal?: number;
  }>(),
  {
    groupMembers: () => [],
    voiceSttEnabled: false,
    annotations: () => [],
    focusSignal: 0,
  },
);

const emit = defineEmits<{
  sendMessage: [payload: ComposerSendPayload];
  stopRun: [];
  interruptAndSend: [];
  removeAnnotation: [annotationId: string];
  clearAnnotations: [];
}>();

const MAX_TEXTAREA_HEIGHT = 160;
const draft = ref('');
const textareaRef = ref<HTMLTextAreaElement | null>(null);
const fileInputRef = ref<HTMLInputElement | null>(null);
const voiceError = ref<string | null>(null);

const mentions = useGroupMentionAutocomplete({
  isGroupSession: () => props.isGroupSession,
  groupMembers: () => props.groupMembers,
  draft,
  textareaRef,
  onTextUpdated: syncTextareaHeight,
});

const attachments = useComposerAttachments({
  fileInputRef,
  uploadAttachment: () => props.uploadAttachment,
});

const effectiveSlashContext = computed<ComposerSlashContext>(
  () => props.slashContext ?? EMPTY_COMPOSER_SLASH_CONTEXT,
);

const slash = useComposerSlashCommands({
  context: () => effectiveSlashContext.value,
  draft,
  textareaRef,
  onTextUpdated: syncTextareaHeight,
  isMentionActive: () => mentions.mentionCandidates.value.length > 0,
});

const activeAutocompleteMode = computed<'mention' | 'slash' | null>(() => {
  if (mentions.mentionCandidates.value.length > 0) return 'mention';
  if (slash.slashCandidates.value.length > 0) return 'slash';
  return null;
});

const autocompleteCandidates = computed<readonly AutocompleteCandidate[]>(() => {
  if (activeAutocompleteMode.value === 'mention') {
    return mentions.mentionCandidates.value;
  }
  if (activeAutocompleteMode.value === 'slash') {
    return slash.slashCandidates.value;
  }
  return [];
});

const autocompleteActiveIndex = computed(() =>
  activeAutocompleteMode.value === 'mention'
    ? mentions.mentionActiveIndex.value
    : slash.slashActiveIndex.value,
);

const autocompleteAriaLabel = computed(() =>
  activeAutocompleteMode.value === 'slash' ? '斜杠指令建议' : '提及群组成员',
);

const isLocalHelpCommand = computed(
  () => draft.value.trim().toLowerCase() === '/help',
);

const serializedMessageLength = computed(
  () => formatComposerAnnotationsMessage(props.annotations, draft.value).length,
);

const isMessageOverLimit = computed(
  () => serializedMessageLength.value > MAX_CHAT_SEND_CONTENT_CHARS,
);

const annotationOverflowNotice = computed(() => {
  if (!isMessageOverLimit.value) return null;
  const maxLabel = MAX_CHAT_SEND_CONTENT_CHARS.toLocaleString();
  const currentLabel = serializedMessageLength.value.toLocaleString();
  if (props.annotations.length > 0) {
    return `消息与批注总长度已超过 ${maxLabel} 字上限（当前 ${currentLabel} 字），请删减内容或移除部分批注后再发送。`;
  }
  return `消息长度已超过 ${maxLabel} 字符上限（当前 ${currentLabel} 字符），请删减内容后再发送。`;
});

const canSend = computed(() => {
  if (isLocalHelpCommand.value) return true;
  if (!props.sessionId || props.wsStatus !== 'connected') return false;
  if (attachments.hasUploadingAttachment.value) return false;
  if (isMessageOverLimit.value) return false;
  return (
    canSubmitComposerAnnotations(props.annotations, draft.value) ||
    attachments.readyAttachmentIds.value.length > 0 ||
    Boolean(slash.activeOverrides.value?.skillSlug)
  );
});

function refreshComposerQueries(): void {
  mentions.refreshMentionQuery();
  slash.refreshSlashQuery();
}

function handleTextareaInput(): void {
  syncTextareaHeight();
  refreshComposerQueries();
}

function handleAutocompleteSelect(candidate: AutocompleteCandidate): void {
  if (candidate.kind === 'bot' || candidate.kind === 'all') {
    void mentions.selectMentionCandidate(candidate);
  } else {
    void slash.selectSlashCandidate(candidate);
  }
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

watch(draft, async () => {
  await nextTick();
  syncTextareaHeight();
});

watch(
  () => props.sessionId,
  async () => {
    mentions.resetMentions();
    slash.resetSlash();
    attachments.clearPendingAttachments(true);
    voiceError.value = null;
    await nextTick();
    syncTextareaHeight();
  },
);

watch(
  () => props.focusSignal,
  async (next, prev) => {
    if (next <= 0 || next === prev) return;
    if (prev === undefined && props.annotations.length === 0) return;
    await nextTick();
    textareaRef.value?.focus();
  },
  { immediate: true },
);

function appendVoiceTranscript(text: string): void {
  const existing = draft.value.trimEnd();
  draft.value = existing.length > 0 ? `${existing} ${text}` : text;
  voiceError.value = null;
}

function submitDraft(): void {
  if (isLocalHelpCommand.value) {
    slash.resolveSubmit(draft.value, false);
    draft.value = '';
    return;
  }
  if (!canSend.value) return;
  const attachmentIds = [...attachments.readyAttachmentIds.value];
  const hasSubmittableAnnotations = canSubmitComposerAnnotations(
    props.annotations,
    '',
  );
  const resolution = slash.resolveSubmit(
    draft.value,
    attachmentIds.length > 0 || hasSubmittableAnnotations,
  );
  if (resolution.action === 'help' || resolution.action === 'commit_chips') {
    draft.value = '';
    return;
  }
  if (resolution.action === 'noop') return;

  const hadAnnotations = props.annotations.length > 0;
  const finalContent = hadAnnotations
    ? formatComposerAnnotationsMessage(props.annotations, resolution.content)
    : resolution.content;
  if (finalContent.length > MAX_CHAT_SEND_CONTENT_CHARS) return;

  const payload: ComposerSendPayload = {
    content: finalContent,
    ...(attachmentIds.length > 0 ? { attachmentIds } : {}),
    ...mentions.resolveSubmitMentions(resolution.content),
    ...(resolution.turnOverrides
      ? { turnOverrides: resolution.turnOverrides }
      : {}),
  };
  draft.value = '';
  mentions.resetMentions();
  slash.resetSlash();
  attachments.clearPendingAttachments(false);
  emit('sendMessage', payload);
  if (hadAnnotations) {
    emit('clearAnnotations');
  }
}

function handleKeydown(event: KeyboardEvent): void {
  if (
    activeAutocompleteMode.value === 'mention' &&
    mentions.handleMentionKeydown(event)
  ) {
    return;
  }
  if (slash.handleSlashKeydown(event)) return;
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
    @dragenter.prevent="attachments.handleDragEnter"
    @dragover="attachments.handleDragOver"
    @dragleave="attachments.handleDragLeave"
    @drop="attachments.handleDrop"
  >
    <!-- Drag-and-Drop Overlay Highlight -->
    <div
      v-if="attachments.isDragActive.value"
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
        :aria-pressed="mentions.mentionAll.value"
        class="liquid-interactive shrink-0 min-h-[36px] md:min-h-[32px] px-3 rounded-pill text-xs font-medium inline-flex items-center gap-1.5 transition-all duration-150 ease-liquid active:scale-95"
        :class="
          mentions.mentionAll.value
            ? 'bg-accent text-accent-foreground shadow-glass-sm'
            : 'liquid-glass-pill text-ink-secondary hover:text-ink'
        "
        @click="mentions.toggleMentionAll"
      >
        <span>@全员</span>
      </button>

      <button
        v-for="member in props.groupMembers"
        :key="member.id"
        type="button"
        data-testid="mention-member-pill"
        :aria-pressed="mentions.selectedMentionBotIds.value.includes(member.id)"
        class="liquid-interactive shrink-0 min-h-[36px] md:min-h-[32px] pl-1.5 pr-3 rounded-pill text-xs font-medium inline-flex items-center gap-1.5 transition-all duration-150 ease-liquid active:scale-95"
        :class="
          mentions.selectedMentionBotIds.value.includes(member.id)
            ? 'bg-accent text-accent-foreground shadow-glass-sm'
            : 'liquid-glass-pill text-ink-secondary hover:text-ink'
        "
        @click="mentions.toggleMentionBot(member.id)"
      >
        <BotAvatar :bot-id="member.id" :name="member.name" class="!w-4 !h-4" />
        <span>@{{ member.name }}</span>
      </button>
    </div>

    <!-- Per-Turn Slash Override Chips & Local /help Strip -->
    <ComposerSlashBar
      :overrides="slash.activeOverrides.value"
      :machines="effectiveSlashContext.machines"
      :execution-disabled-hint="effectiveSlashContext.executionDisabledHint"
      :show-help="slash.showHelp.value"
      @remove="slash.removeOverride"
      @dismiss-help="slash.dismissHelp"
    />

    <!-- Queued Pending Message Bar -->
    <PendingMessageBar
      v-if="props.pendingMessage"
      :pending-message="props.pendingMessage"
      :ws-status="props.wsStatus"
      :machines="effectiveSlashContext.machines"
      @interrupt-and-send="emit('interruptAndSend')"
    />

    <!-- Shared @Mention & /Slash Autocomplete Popover -->
    <MentionAutocomplete
      :candidates="autocompleteCandidates"
      :active-index="autocompleteActiveIndex"
      :aria-label="autocompleteAriaLabel"
      @select="handleAutocompleteSelect"
    />

    <!-- Artifact Annotation Context Chips & Overflow Notice -->
    <ComposerAnnotationStrip
      :annotations="props.annotations"
      :overflow-notice="annotationOverflowNotice"
      @remove="(annotationId) => emit('removeAnnotation', annotationId)"
    />

    <!-- Pending Attachments Preview Strip -->
    <AttachmentPreviewStrip
      :items="attachments.pendingItems.value"
      :notice="attachments.limitNotice.value"
      @remove="attachments.handleRemovePending"
      @retry="attachments.handleRetryPending"
      @dismiss-notice="attachments.limitNotice.value = null"
    />

    <!-- Voice Input Inline Error -->
    <div
      v-if="voiceError"
      data-testid="composer-voice-error"
      role="alert"
      class="mx-auto max-w-[660px] rounded-item px-3 py-1.5 text-xs text-danger-foreground bg-danger-soft ring-1 ring-inset ring-danger/25 flex items-center justify-between gap-2"
    >
      <span class="min-w-0 break-words">{{ voiceError }}</span>
      <button
        type="button"
        aria-label="关闭语音错误提示"
        class="shrink-0 text-danger-foreground/80 hover:text-danger-foreground"
        @click="voiceError = null"
      >
        ×
      </button>
    </div>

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
        @change="attachments.handleFileInputChange"
      />
      <button
        type="button"
        data-testid="attachment-picker-btn"
        aria-label="添加附件"
        title="添加图片或文件附件"
        :disabled="props.wsStatus !== 'connected'"
        class="shrink-0 min-h-[44px] min-w-[44px] md:min-h-[34px] md:min-w-[34px] rounded-pill inline-flex items-center justify-center text-ink-secondary hover:text-ink hover:bg-ink/[0.06] disabled:opacity-40 disabled:pointer-events-none transition-colors"
        @click="attachments.openFilePicker"
      >
        <svg class="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
          <path stroke-linecap="round" stroke-linejoin="round" d="m21.44 11.05-9.19 9.19a6 6 0 0 1-8.49-8.49l8.57-8.57A4 4 0 1 1 18 8.84l-8.59 8.57a2 2 0 0 1-2.83-2.83l8.49-8.48" />
        </svg>
      </button>

      <textarea
        ref="textareaRef"
        v-model="draft"
        data-testid="chat-input"
        rows="1"
        :placeholder="
          props.isGroupSession
            ? mentions.mentionAll.value
              ? '@全员 提问…'
              : mentions.selectedMentionBotIds.value.length > 0
                ? `向已选 ${mentions.selectedMentionBotIds.value.length} 位成员提问…`
                : '在群组中提问，或点上方 @提及 指定成员…'
            : '输入消息，按 Enter 发送，支持粘贴截图或拖入文件…'
        "
        class="flex-1 resize-none bg-transparent py-2 text-[14.5px] leading-snug text-ink placeholder:text-ink-muted focus:outline-none max-h-[160px] overflow-y-hidden"
        @input="handleTextareaInput"
        @click="refreshComposerQueries"
        @keydown="handleKeydown"
        @paste="attachments.handlePaste"
      />

      <ComposerVoiceButton
        :session-id="props.sessionId"
        :voice-stt-enabled="props.voiceSttEnabled"
        :disabled="props.wsStatus !== 'connected'"
        :transcribe-audio="props.transcribeAudio"
        @transcript="appendVoiceTranscript"
        @error-change="(msg) => (voiceError = msg)"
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
