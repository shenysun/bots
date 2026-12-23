<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue';
import type {
  ActiveSessionRun,
  FetchAttachmentBlobResult,
  TranscribeAudioOptions,
  UploadAttachmentOptions,
  WsConnectionStatus,
} from '@bots/client-core';
import type {
  ArtifactKind,
  AttachmentDto,
  BotDto,
  ChatMessageDto,
  ExecutionApprovalDecision,
  GroupDto,
  PendingChatMessage,
  VoiceTranscribeResult,
} from '@bots/protocol';
import { extractArtifactToolCards } from '../utils/artifactCards.js';
import {
  resolveRunVisualState,
  type BotVisualState,
} from '../utils/botVisualState.js';
import { extractCreatedSessionJumps } from '../utils/createdSessionJump.js';
import { formatRoutineTriggerKindLabel } from '../utils/routineFormat.js';
import { useVoiceSpeech } from '../composables/useVoiceSpeech.js';
import ArtifactInlineCard from './ArtifactInlineCard.vue';
import BotAvatar from './BotAvatar.vue';
import ChatComposer, { type ComposerSendPayload } from './ChatComposer.vue';
import CreatedSessionJumpCard from './CreatedSessionJumpCard.vue';
import ExecutionApprovalCard from './ExecutionApprovalCard.vue';
import GroupAvatar from './GroupAvatar.vue';
import ImageLightbox from './ImageLightbox.vue';
import MarkdownContent from './MarkdownContent.vue';
import MessageAttachments from './MessageAttachments.vue';
import MessageSpeechButton from './MessageSpeechButton.vue';
import SubagentActivityCard from './SubagentActivityCard.vue';

export type SendMessagePayload = ComposerSendPayload;

export interface ChatActionError {
  readonly message: string;
  readonly retryLabel?: string;
}

const props = withDefaults(
  defineProps<{
    bot: BotDto | null;
    group?: GroupDto | null;
    groupMembers?: readonly BotDto[];
    allBots?: readonly BotDto[];
    allGroups?: readonly GroupDto[];
    messages: ChatMessageDto[];
    activeRun?: ActiveSessionRun;
    pendingMessage?: PendingChatMessage | null;
    visualState?: BotVisualState;
    chatError?: string | null;
    actionError?: ChatActionError | null;
    wsStatus: WsConnectionStatus;
    pendingApprovalIds?: Readonly<Record<string, boolean>>;
    approvalErrors?: Readonly<Record<string, string | undefined>>;
    uploadAttachment?: (
      file: Blob,
      options?: UploadAttachmentOptions,
    ) => Promise<AttachmentDto>;
    fetchAttachmentBlob?: (
      urlOrId: string,
      options?: { signal?: AbortSignal },
    ) => Promise<FetchAttachmentBlobResult>;
    voiceSttEnabled?: boolean;
    transcribeAudio?: (
      audio: Blob,
      options?: TranscribeAudioOptions,
    ) => Promise<VoiceTranscribeResult>;
    activeArtifactId?: string | null;
    activeArtifactVersion?: number | null;
  }>(),
  {
    group: null,
    groupMembers: () => [],
    allBots: () => [],
    allGroups: () => [],
    actionError: null,
  },
);

const emit = defineEmits<{
  sendMessage: [payload: SendMessagePayload];
  stopRun: [];
  interruptAndSend: [];
  selectSession: [sessionId: string];
  resolveApproval: [
    payload: {
      runId: string;
      approvalId: string;
      decision: ExecutionApprovalDecision;
    },
  ];
  openLiveView: [payload: { approvalId: string }];
  retryActionError: [];
  dismissActionError: [];
  openArtifact: [
    payload: {
      artifactId: string;
      version: number;
      title: string;
      kind: ArtifactKind;
    },
  ];
}>();

const scrollContainer = ref<HTMLElement | null>(null);
const lightboxState = ref<{
  attachment: AttachmentDto;
  previewUrl: string | null;
} | null>(null);

const isGroupSession = computed(() => Boolean(props.group));
const activeSessionId = computed(
  () => props.group?.id ?? props.bot?.id ?? null,
);
const voiceSpeech = useVoiceSpeech(activeSessionId);

const memberById = computed(() => {
  const map = new Map<string, BotDto>();
  for (const member of props.groupMembers) {
    map.set(member.id, member);
  }
  return map;
});

const effectiveChatError = computed(
  () => props.actionError?.message ?? props.chatError ?? null,
);

const sessionVisualState = computed(
  () =>
    props.visualState ??
    resolveRunVisualState(props.activeRun, effectiveChatError.value),
);

const activeStreamingSpeaker = computed<BotDto | null>(() => {
  if (!isGroupSession.value || !props.activeRun) {
    return null;
  }
  return memberById.value.get(props.activeRun.botId) ?? null;
});

const visibleMessages = computed(() =>
  props.messages.filter(
    (msg) =>
      msg.role === 'user' ||
      msg.content.trim().length > 0 ||
      extractArtifactToolCards(msg).length > 0,
  ),
);

const awaitingApprovalTools = computed(() =>
  (props.activeRun?.toolCalls ?? []).filter(
    (tc) => tc.status === 'awaiting_approval' && tc.approval !== undefined,
  ),
);

const activeSubagents = computed(() => props.activeRun?.subagents ?? []);

function speakerForMessage(msg: ChatMessageDto): BotDto | null {
  if (!isGroupSession.value || msg.role !== 'assistant' || !msg.senderBotId) {
    return null;
  }
  return memberById.value.get(msg.senderBotId) ?? null;
}

function scrollToBottom(): void {
  const el = scrollContainer.value;
  if (!el) return;
  el.scrollTop = el.scrollHeight;
}

watch(
  () => [
    activeSessionId.value,
    visibleMessages.value.length,
    props.activeRun?.botId,
    props.activeRun?.content,
    props.activeRun?.thinking,
    props.activeRun?.statusText,
    activeSubagents.value.length,
    awaitingApprovalTools.value.length,
  ],
  async () => {
    await nextTick();
    scrollToBottom();
  },
);
</script>

<template>
  <div class="flex-1 min-h-0 flex flex-col relative">
    <!-- Empty No-Session State -->
    <div
      v-if="!activeSessionId"
      class="flex-1 flex flex-col items-center justify-center px-4 py-10 text-center"
    >
      <div class="max-w-md space-y-5 flex flex-col items-center">
        <div
          class="w-[68px] h-[68px] rounded-pill liquid-glass flex items-center justify-center text-xl text-accent"
        >
          ✦
        </div>
        <div class="space-y-2">
          <h3
            data-testid="stage-bot-name"
            class="font-editorial text-[28px] leading-tight tracking-tight text-ink"
          >
            Bots
          </h3>
          <p class="text-sm text-ink-secondary leading-relaxed max-w-sm">
            从左侧选择一个 Bot 或群组开始对话。
          </p>
        </div>
      </div>
    </div>

    <!-- Active Session Stream + Floating Composer -->
    <template v-else>
      <div class="relative flex-1 min-h-0 flex flex-col">
        <div
          data-testid="stage-fade-top"
          aria-hidden="true"
          class="stage-fade-top absolute inset-x-0 top-0 h-7 z-10"
        />
        <div
          ref="scrollContainer"
          data-testid="chat-scroll-area"
          class="flex-1 overflow-y-auto px-4 md:px-8 pt-6 pb-10 scroll-smooth"
        >
        <div class="mx-auto max-w-[660px] space-y-6">
          <!-- Intro when session has no messages yet -->
          <div
            v-if="props.messages.length === 0 && !props.activeRun"
            class="py-14 text-center flex flex-col items-center space-y-3"
          >
            <GroupAvatar
              v-if="props.group"
              :name="props.group.name"
              :members="props.groupMembers"
              :state="sessionVisualState"
              size="xl"
            />
            <BotAvatar
              v-else-if="props.bot"
              :bot-id="props.bot.id"
              :name="props.bot.name"
              :state="sessionVisualState"
              size="xl"
            />
            <h3
              data-testid="stage-bot-name"
              class="font-editorial text-[26px] leading-tight tracking-tight text-ink"
            >
              {{ props.group?.name ?? props.bot?.name }}
            </h3>
            <p class="text-sm text-ink-secondary leading-relaxed max-w-sm">
              {{
                props.group
                  ? props.group.description ||
                    '直接提问由最匹配的成员回复，或使用下方 @提及 指定多位成员串行接力。'
                  : props.bot?.description || '发一句消息，随时开始协作。'
              }}
            </p>
            <div
              v-if="props.group && props.groupMembers.length > 0"
              class="flex flex-wrap items-center justify-center gap-1.5 pt-2"
            >
              <span
                v-for="member in props.groupMembers"
                :key="member.id"
                class="liquid-glass-pill inline-flex items-center gap-1.5 px-2.5 py-1 rounded-pill text-xs text-ink-secondary"
              >
                <BotAvatar :bot-id="member.id" :name="member.name" size="xs" />
                <span>{{ member.name }}</span>
              </span>
            </div>
          </div>

          <!-- Persisted History Messages -->
          <TransitionGroup
            :key="activeSessionId ?? 'empty'"
            name="bots-message"
            tag="div"
            class="space-y-5"
          >
            <div
              v-for="msg in visibleMessages"
              :key="msg.id"
              :data-testid="
                msg.role === 'user' ? 'user-message' : 'assistant-message'
              "
              class="flex"
              :class="msg.role === 'user' ? 'justify-end' : 'justify-start'"
            >
              <div
                v-if="msg.role === 'user'"
                class="max-w-[78%] shadow-glass-sm backdrop-blur-md px-4 py-3 text-[14.5px] leading-[1.64] space-y-2.5"
                :class="
                  msg.routineMeta
                    ? 'rounded-[18px_18px_6px_18px] liquid-glass text-ink ring-1 ring-inset ring-accent/35'
                    : 'rounded-[22px_22px_6px_22px] bg-[image:var(--user-bubble-bg)] text-[var(--user-bubble-text)] ring-1 ring-inset ring-white/45 dark:ring-white/10'
                "
              >
                <div
                  v-if="msg.routineMeta"
                  data-testid="routine-message-badge"
                  class="flex items-center gap-2 pb-1.5 border-b border-hairline text-[11px]"
                >
                  <span
                    data-testid="routine-trigger-kind"
                    class="inline-flex items-center gap-1 rounded-pill bg-accent-soft px-2 py-0.5 font-medium text-accent shrink-0"
                  >
                    <svg
                      v-if="msg.routineMeta.triggerKind === 'webhook'"
                      class="w-3 h-3 shrink-0"
                      viewBox="0 0 24 24"
                      fill="none"
                      stroke="currentColor"
                      stroke-width="2"
                      aria-hidden="true"
                    >
                      <path
                        stroke-linecap="round"
                        stroke-linejoin="round"
                        d="M13 10V3L4 14h7v7l9-11h-7Z"
                      />
                    </svg>
                    <svg
                      v-else
                      class="w-3 h-3 shrink-0"
                      viewBox="0 0 24 24"
                      fill="none"
                      stroke="currentColor"
                      stroke-width="2"
                      aria-hidden="true"
                    >
                      <circle cx="12" cy="12" r="9" />
                      <path stroke-linecap="round" stroke-linejoin="round" d="M12 7v5l3 2" />
                    </svg>
                    <span>{{ formatRoutineTriggerKindLabel(msg.routineMeta.triggerKind) }}</span>
                  </span>
                  <span
                    data-testid="routine-message-name"
                    class="font-medium text-ink truncate"
                  >
                    {{ msg.routineMeta.routineName }}
                  </span>
                </div>
                <MessageAttachments
                  v-if="msg.attachments && msg.attachments.length > 0"
                  :attachments="msg.attachments"
                  :fetch-attachment-blob="props.fetchAttachmentBlob"
                  @open-lightbox="(payload) => (lightboxState = payload)"
                />
                <div v-if="msg.content" class="whitespace-pre-wrap break-words">
                  {{ msg.content }}
                </div>
              </div>

              <div v-else class="w-full space-y-2.5">
                <!-- Group Speaker Attribution Bar (20px micro-orb + Name · Role) -->
                <div
                  v-if="speakerForMessage(msg)"
                  data-testid="group-speaker-bar"
                  class="flex items-center gap-2 text-xs text-ink-secondary"
                >
                  <BotAvatar
                    :bot-id="speakerForMessage(msg)!.id"
                    :name="speakerForMessage(msg)!.name"
                    size="xs"
                  />
                  <span class="font-medium text-ink">
                    {{ speakerForMessage(msg)!.name }}
                  </span>
                  <span
                    v-if="speakerForMessage(msg)!.description"
                    class="text-ink-muted truncate"
                  >
                    · {{ speakerForMessage(msg)!.description }}
                  </span>
                </div>

                <MarkdownContent
                  v-if="msg.content"
                  data-testid="assistant-message-text"
                  :content="msg.content"
                />

                <div
                  v-if="
                    voiceSpeech.isSupported.value && msg.content.trim().length > 0
                  "
                  class="flex items-center"
                >
                  <MessageSpeechButton
                    :speaking="voiceSpeech.speakingMessageId.value === msg.id"
                    @toggle="voiceSpeech.toggle(msg.id, msg.content)"
                  />
                </div>

                <CreatedSessionJumpCard
                  :targets="
                    extractCreatedSessionJumps(
                      msg,
                      props.allBots,
                      props.allGroups,
                    )
                  "
                  :bots="props.allBots"
                  @select-session="(id) => emit('selectSession', id)"
                />

                <ArtifactInlineCard
                  :cards="extractArtifactToolCards(msg)"
                  :active-artifact-id="props.activeArtifactId"
                  :active-artifact-version="props.activeArtifactVersion"
                  @open-artifact="(payload) => emit('openArtifact', payload)"
                />
              </div>
            </div>
          </TransitionGroup>

          <!-- Active Streaming Turn -->
          <div
            v-if="props.activeRun"
            data-testid="streaming-turn"
            class="space-y-2.5"
          >
            <!-- Group Streaming Speaker Attribution Bar -->
            <div
              v-if="activeStreamingSpeaker"
              data-testid="streaming-speaker-bar"
              class="flex items-center gap-2 text-xs text-ink-secondary"
            >
              <BotAvatar
                :bot-id="activeStreamingSpeaker.id"
                :name="activeStreamingSpeaker.name"
                :state="sessionVisualState"
                size="xs"
              />
              <span class="font-medium text-ink">
                {{ activeStreamingSpeaker.name }}
              </span>
              <span
                v-if="activeStreamingSpeaker.description"
                class="text-ink-muted truncate"
              >
                · {{ activeStreamingSpeaker.description }}
              </span>
            </div>

            <Transition name="bots-status">
              <div
                v-if="
                  activeSubagents.length === 0 &&
                  (props.activeRun.status === 'thinking' ||
                    props.activeRun.thinking ||
                    props.activeRun.statusText)
                "
                data-testid="streaming-thinking"
                role="status"
                aria-live="polite"
                class="flex items-center gap-2 text-xs text-ink-secondary"
              >
                <span
                  class="w-1.5 h-1.5 rounded-pill bg-accent animate-pulse shrink-0"
                />
                <span class="truncate">
                  {{
                    props.activeRun.statusText ||
                    props.activeRun.thinking ||
                    '思考中…'
                  }}
                </span>
              </div>
            </Transition>

            <Transition name="bots-status">
              <SubagentActivityCard
                v-if="activeSubagents.length > 0"
                :subagents="activeSubagents"
                :has-streaming-content="Boolean(props.activeRun.content)"
              />
            </Transition>

            <ExecutionApprovalCard
              v-if="awaitingApprovalTools.length > 0"
              :tool-calls="awaitingApprovalTools"
              :pending-approval-ids="props.pendingApprovalIds"
              :approval-errors="props.approvalErrors"
              @resolve-approval="
                (payload) =>
                  props.activeRun &&
                  emit('resolveApproval', {
                    runId: props.activeRun.runId,
                    ...payload,
                  })
              "
              @open-live-view="(payload) => emit('openLiveView', payload)"
            />

            <MarkdownContent
              v-if="props.activeRun.content"
              data-testid="streaming-text"
              :content="props.activeRun.content"
              :streaming="true"
            />
          </div>
        </div>
      </div>

      <slot name="inline-card" />

      <!-- Error Notice -->
      <Transition name="bots-status">
        <div
          v-if="effectiveChatError"
          class="mx-auto w-full max-w-[660px] px-4 md:px-0 pb-2"
        >
          <div
            data-testid="chat-error-banner"
            role="alert"
            aria-live="assertive"
            class="liquid-glass rounded-item px-3.5 py-2.5 text-xs text-danger-foreground bg-danger-soft ring-1 ring-inset ring-danger/25 flex items-center justify-between gap-3"
          >
            <span class="min-w-0 break-words">{{ effectiveChatError }}</span>
            <div
              v-if="props.actionError"
              class="flex items-center gap-1.5 shrink-0"
            >
              <button
                type="button"
                data-testid="chat-error-retry-btn"
                class="min-h-[36px] md:min-h-0 rounded-pill bg-danger-foreground/15 px-3 py-1 text-[11px] font-medium text-danger-foreground hover:bg-danger-foreground/25 transition-colors"
                @click="emit('retryActionError')"
              >
                {{ props.actionError.retryLabel ?? '重试' }}
              </button>
              <button
                type="button"
                data-testid="chat-error-dismiss-btn"
                aria-label="关闭错误提示"
                class="min-h-[36px] min-w-[36px] md:min-h-0 md:min-w-0 rounded-pill px-2 py-1 text-[11px] text-danger-foreground/80 hover:text-danger-foreground hover:bg-danger-foreground/10 transition-colors"
                @click="emit('dismissActionError')"
              >
                ×
              </button>
            </div>
          </div>
        </div>
      </Transition>
        <div
          data-testid="stage-fade-bottom"
          aria-hidden="true"
          class="stage-fade-bottom absolute inset-x-0 bottom-0 h-9 z-10"
        />
      </div>

      <!-- Floating Liquid Glass Composer (+ Attachments & Group @Mention Pill Bar) -->
      <ChatComposer
        :session-id="activeSessionId"
        :is-group-session="isGroupSession"
        :group-members="props.groupMembers"
        :active-run="props.activeRun"
        :pending-message="props.pendingMessage"
        :ws-status="props.wsStatus"
        :upload-attachment="props.uploadAttachment"
        :voice-stt-enabled="props.voiceSttEnabled"
        :transcribe-audio="props.transcribeAudio"
        @send-message="(payload) => emit('sendMessage', payload)"
        @stop-run="emit('stopRun')"
        @interrupt-and-send="emit('interruptAndSend')"
      />

      <!-- Fullscreen Image Lightbox -->
      <ImageLightbox
        :attachment="lightboxState?.attachment ?? null"
        :preview-url="lightboxState?.previewUrl ?? null"
        :fetch-attachment-blob="props.fetchAttachmentBlob"
        @close="lightboxState = null"
      />
    </template>
  </div>
</template>
