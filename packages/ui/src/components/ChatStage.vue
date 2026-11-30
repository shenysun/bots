<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue';
import type { ActiveSessionRun, WsConnectionStatus } from '@bots/client-core';
import type {
  BotDto,
  ChatMessageDto,
  ExecutionApprovalDecision,
  GroupDto,
} from '@bots/protocol';
import { resolveRunVisualState } from '../utils/botVisualState.js';
import BotAvatar from './BotAvatar.vue';
import GroupAvatar from './GroupAvatar.vue';
import ToolCallCapsule from './ToolCallCapsule.vue';

export interface SendMessagePayload {
  readonly content: string;
  readonly mentionBotIds?: string[];
  readonly mentionAll?: boolean;
}

const props = withDefaults(
  defineProps<{
    bot: BotDto | null;
    group?: GroupDto | null;
    groupMembers?: readonly BotDto[];
    messages: ChatMessageDto[];
    activeRun?: ActiveSessionRun;
    chatError?: string | null;
    wsStatus: WsConnectionStatus;
    pendingApprovalIds?: Readonly<Record<string, boolean>>;
  }>(),
  {
    group: null,
    groupMembers: () => [],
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
}>();

const draft = ref('');
const mentionAll = ref(false);
const selectedMentionBotIds = ref<string[]>([]);
const scrollContainer = ref<HTMLElement | null>(null);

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

const sessionVisualState = computed(() =>
  resolveRunVisualState(props.activeRun, props.chatError),
);

const activeStreamingSpeaker = computed<BotDto | null>(() => {
  if (!isGroupSession.value || !props.activeRun) {
    return null;
  }
  return memberById.value.get(props.activeRun.botId) ?? null;
});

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

watch(activeSessionId, () => {
  mentionAll.value = false;
  selectedMentionBotIds.value = [];
});

watch(
  () => [
    activeSessionId.value,
    props.messages.length,
    props.activeRun?.botId,
    props.activeRun?.content,
    props.activeRun?.thinking,
    props.activeRun?.toolCalls.length,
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
            Select a bot or group to begin.
          </p>
        </div>
      </div>
    </div>

    <!-- Active Session Stream + Floating Composer -->
    <template v-else>
      <div
        ref="scrollContainer"
        data-testid="chat-scroll-area"
        class="flex-1 overflow-y-auto px-4 md:px-8 pt-4 pb-8 scroll-smooth"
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
                  : props.bot?.description || 'Ask anything to start chatting.'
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
          <div
            v-for="msg in props.messages"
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

              <ToolCallCapsule
                v-if="msg.toolCalls && msg.toolCalls.length > 0"
                :tool-calls="msg.toolCalls"
              />
              <div
                v-if="msg.content"
                data-testid="assistant-message-text"
                class="text-[15.5px] text-ink leading-[1.8] tracking-[-0.006em] whitespace-pre-wrap"
              >
                {{ msg.content }}
              </div>
            </div>
          </div>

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

            <div
              v-if="
                props.activeRun.status === 'thinking' ||
                props.activeRun.thinking
              "
              data-testid="streaming-thinking"
              class="flex items-center gap-2 text-xs text-ink-secondary"
            >
              <span
                class="w-1.5 h-1.5 rounded-pill bg-accent animate-pulse shrink-0"
              />
              <span class="truncate">
                {{
                  props.activeRun.thinking
                    ? props.activeRun.thinking
                    : 'Thinking…'
                }}
              </span>
            </div>

            <ToolCallCapsule
              v-if="props.activeRun.toolCalls.length > 0"
              :tool-calls="props.activeRun.toolCalls"
              :pending-approval-ids="props.pendingApprovalIds"
              @resolve-approval="
                (payload) =>
                  props.activeRun &&
                  emit('resolveApproval', {
                    runId: props.activeRun.runId,
                    ...payload,
                  })
              "
            />

            <div
              v-if="props.activeRun.content"
              data-testid="streaming-text"
              class="text-[15.5px] text-ink leading-[1.8] tracking-[-0.006em] whitespace-pre-wrap"
            >
              {{ props.activeRun.content
              }}<span
                class="inline-block w-1.5 h-4 rounded-xs bg-accent/80 animate-pulse align-middle ml-0.5"
              />
            </div>
          </div>
        </div>
      </div>

      <!-- Error Notice -->
      <div
        v-if="props.chatError"
        class="mx-auto w-full max-w-[660px] px-4 md:px-0 pb-2"
      >
        <div
          class="liquid-glass rounded-item px-3.5 py-2.5 text-xs text-danger-foreground bg-danger-soft ring-1 ring-inset ring-danger/25"
        >
          {{ props.chatError }}
        </div>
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
            class="shrink-0 min-h-[36px] md:min-h-[32px] px-3 rounded-pill text-xs font-medium inline-flex items-center gap-1.5 transition-all duration-150 ease-liquid active:scale-95"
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
            class="shrink-0 min-h-[36px] md:min-h-[32px] pl-1.5 pr-3 rounded-pill text-xs font-medium inline-flex items-center gap-1.5 transition-all duration-150 ease-liquid active:scale-95"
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
          class="liquid-glass-strong mx-auto max-w-[660px] rounded-modal flex items-end gap-2.5 pl-4 pr-2.5 py-2 transition-shadow duration-200 ease-liquid focus-within:ring-1 focus-within:ring-accent/40"
          @submit.prevent="submitDraft"
        >
          <textarea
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
                : 'Message…'
            "
            class="flex-1 resize-none bg-transparent py-2 text-[14.5px] leading-snug text-ink placeholder:text-ink-muted focus:outline-none max-h-36"
            @keydown="handleKeydown"
          />
          <button
            v-if="props.activeRun"
            type="button"
            data-testid="chat-stop-btn"
            :disabled="props.wsStatus !== 'connected'"
            class="shrink-0 rounded-pill bg-ink text-canvas px-4 py-2 text-xs font-medium hover:opacity-90 disabled:opacity-40 disabled:pointer-events-none transition-all duration-200 ease-liquid active:scale-95"
            @click="emit('stopRun')"
          >
            Stop
          </button>
          <button
            v-else
            type="submit"
            data-testid="chat-send-btn"
            :disabled="!draft.trim() || props.wsStatus !== 'connected'"
            class="shrink-0 rounded-pill bg-accent text-accent-foreground px-4 py-2 text-xs font-medium shadow-glass-sm hover:opacity-90 disabled:opacity-40 disabled:pointer-events-none transition-all duration-200 ease-liquid active:scale-95"
          >
            Send
          </button>
        </form>
      </div>
    </template>
  </div>
</template>
