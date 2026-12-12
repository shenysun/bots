<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue';
import type { ActiveSessionRun, WsConnectionStatus } from '@bots/client-core';
import type {
  BotDto,
  ChatMessageDto,
  ExecutionApprovalDecision,
  GroupDto,
} from '@bots/protocol';
import {
  resolveRunVisualState,
  type BotVisualState,
} from '../utils/botVisualState.js';
import BotAvatar from './BotAvatar.vue';
import ExecutionApprovalCard from './ExecutionApprovalCard.vue';
import GroupAvatar from './GroupAvatar.vue';
import MarkdownContent from './MarkdownContent.vue';
import SubagentActivityCard from './SubagentActivityCard.vue';

export interface SendMessagePayload {
  readonly content: string;
  readonly mentionBotIds?: string[];
  readonly mentionAll?: boolean;
}

export interface ChatActionError {
  readonly message: string;
  readonly retryLabel?: string;
}

const props = withDefaults(
  defineProps<{
    bot: BotDto | null;
    group?: GroupDto | null;
    groupMembers?: readonly BotDto[];
    messages: ChatMessageDto[];
    activeRun?: ActiveSessionRun;
    visualState?: BotVisualState;
    chatError?: string | null;
    actionError?: ChatActionError | null;
    wsStatus: WsConnectionStatus;
    pendingApprovalIds?: Readonly<Record<string, boolean>>;
    approvalErrors?: Readonly<Record<string, string | undefined>>;
  }>(),
  {
    group: null,
    groupMembers: () => [],
    actionError: null,
  },
);

const emit = defineEmits<{
  sendMessage: [payload: SendMessagePayload];
  stopRun: [];
  resolveApproval: [
    payload: {
      runId: string;
      approvalId: string;
      decision: ExecutionApprovalDecision;
    },
  ];
  retryActionError: [];
  dismissActionError: [];
}>();

const MAX_TEXTAREA_HEIGHT = 160;

const draft = ref('');
const mentionAll = ref(false);
const selectedMentionBotIds = ref<string[]>([]);
const scrollContainer = ref<HTMLElement | null>(null);
const textareaRef = ref<HTMLTextAreaElement | null>(null);

const isGroupSession = computed(() => Boolean(props.group));
const activeSessionId = computed(
  () => props.group?.id ?? props.bot?.id ?? null,
);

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
    (msg) => msg.role === 'user' || msg.content.trim().length > 0,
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

watch(activeSessionId, async () => {
  mentionAll.value = false;
  selectedMentionBotIds.value = [];
  await nextTick();
  syncTextareaHeight();
});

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

function toggleMentionAll(): void {
  mentionAll.value = !mentionAll.value;
  if (mentionAll.value) {
    selectedMentionBotIds.value = [];
  }
}

function toggleMentionBot(botId: string): void {
  mentionAll.value = false;
  if (selectedMentionBotIds.value.includes(botId)) {
    selectedMentionBotIds.value = selectedMentionBotIds.value.filter(
      (id) => id !== botId,
    );
  } else {
    selectedMentionBotIds.value = [...selectedMentionBotIds.value, botId];
  }
}

function submitDraft(): void {
  const text = draft.value.trim();
  const canSend = props.wsStatus === 'connected' && !props.activeRun;
  if (!text || !activeSessionId.value || !canSend) {
    return;
  }
  const payload: SendMessagePayload = {
    content: text,
    ...(isGroupSession.value && mentionAll.value ? { mentionAll: true } : {}),
    ...(isGroupSession.value &&
    !mentionAll.value &&
    selectedMentionBotIds.value.length > 0
      ? { mentionBotIds: [...selectedMentionBotIds.value] }
      : {}),
  };
  draft.value = '';
  mentionAll.value = false;
  selectedMentionBotIds.value = [];
  emit('sendMessage', payload);
}

function handleKeydown(event: KeyboardEvent): void {
  if (event.key === 'Enter' && !event.shiftKey) {
    event.preventDefault();
    submitDraft();
  }
}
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
                class="max-w-[78%] rounded-[22px_22px_6px_22px] bg-[image:var(--user-bubble-bg)] text-[var(--user-bubble-text)] shadow-glass-sm backdrop-blur-md px-4 py-3 text-[14.5px] whitespace-pre-wrap leading-[1.64] ring-1 ring-inset ring-white/45 dark:ring-white/10"
              >
                {{ msg.content }}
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

      <!-- Floating Liquid Glass Composer (+ Group @Mention Pill Bar) -->
      <div
        class="shrink-0 px-4 md:px-8 pt-2 pb-[max(1rem,env(safe-area-inset-bottom))] space-y-2"
      >
        <!-- Group @Mention Capsule Bar -->
        <div
          v-if="isGroupSession && props.groupMembers.length > 0"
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

        <form
          class="liquid-glass-strong liquid-interactive mx-auto max-w-[660px] rounded-modal flex items-end gap-2.5 pl-4 pr-2.5 py-2 transition-shadow duration-200 ease-liquid focus-within:ring-1 focus-within:ring-accent/40"
          @submit.prevent="submitDraft"
        >
          <textarea
            ref="textareaRef"
            v-model="draft"
            data-testid="chat-input"
            rows="1"
            :placeholder="
              isGroupSession
                ? mentionAll
                  ? '@全员 提问…'
                  : selectedMentionBotIds.length > 0
                    ? `向已选 ${selectedMentionBotIds.length} 位成员提问…`
                    : '在群组中提问，或点上方 @提及 指定成员…'
                : '输入消息，按 Enter 发送…'
            "
            class="flex-1 resize-none bg-transparent py-2 text-[14.5px] leading-snug text-ink placeholder:text-ink-muted focus:outline-none max-h-[160px] overflow-y-hidden"
            @input="syncTextareaHeight"
            @keydown="handleKeydown"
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
            v-else
            type="submit"
            data-testid="chat-send-btn"
            :disabled="!draft.trim() || props.wsStatus !== 'connected'"
            class="shrink-0 min-h-[44px] md:min-h-0 rounded-pill bg-accent text-accent-foreground px-4 py-2 text-xs font-medium shadow-glass-sm hover:opacity-90 disabled:opacity-40 disabled:pointer-events-none transition-all duration-200 ease-liquid active:scale-95"
          >
            发送
          </button>
        </form>
      </div>
    </template>
  </div>
</template>
