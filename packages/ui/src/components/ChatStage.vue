<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue';
import type { ActiveThreadRun, WsConnectionStatus } from '@bots/client-core';
import type {
  BotDto,
  ExecutionApprovalDecision,
  ThreadDto,
  ThreadMessageDto,
} from '@bots/protocol';
import { resolveRunVisualState } from '../utils/botVisualState.js';
import BotAvatar from './BotAvatar.vue';
import ToolCallCapsule from './ToolCallCapsule.vue';

const props = defineProps<{
  bot: BotDto | null;
  thread: ThreadDto | null;
  messages: ThreadMessageDto[];
  activeRun?: ActiveThreadRun;
  chatError?: string | null;
  wsStatus: WsConnectionStatus;
  pendingApprovalIds?: Readonly<Record<string, boolean>>;
}>();

const emit = defineEmits<{
  sendMessage: [content: string];
  stopRun: [];
  createThread: [];
  resolveApproval: [
    payload: {
      runId: string;
      approvalId: string;
      decision: ExecutionApprovalDecision;
    },
  ];
}>();

const draft = ref('');
const scrollContainer = ref<HTMLElement | null>(null);

const botState = computed(() =>
  resolveRunVisualState(props.activeRun, props.chatError),
);

function scrollToBottom(): void {
  const el = scrollContainer.value;
  if (!el) return;
  el.scrollTop = el.scrollHeight;
}

watch(
  () => [
    props.thread?.id,
    props.messages.length,
    props.activeRun?.content,
    props.activeRun?.thinking,
    props.activeRun?.toolCalls.length,
  ],
  async () => {
    await nextTick();
    scrollToBottom();
  },
);

function submitDraft(): void {
  const text = draft.value.trim();
  // A turn still going holds the Thread: the draft is kept for once it is over.
  const canSend = props.wsStatus === 'connected' && !props.activeRun;
  if (!text || !props.thread || !canSend) {
    return;
  }
  draft.value = '';
  emit('sendMessage', text);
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
    <!-- Empty No-Thread State (Muse Gallery Welcome) -->
    <div
      v-if="!props.thread"
      class="flex-1 flex flex-col items-center justify-center px-4 py-10 text-center"
    >
      <div class="max-w-md space-y-5 flex flex-col items-center">
        <BotAvatar
          v-if="props.bot"
          :bot-id="props.bot.id"
          :name="props.bot.name"
          :state="botState"
          size="xl"
        />
        <div
          v-else
          class="w-[68px] h-[68px] rounded-pill liquid-glass flex items-center justify-center text-xl text-accent"
        >
          ✦
        </div>
        <div class="space-y-2">
          <h3
            data-testid="stage-bot-name"
            class="font-editorial text-[28px] leading-tight tracking-tight text-ink"
          >
            {{ props.bot?.name ?? 'Bots' }}
          </h3>
          <p class="text-sm text-ink-secondary leading-relaxed max-w-sm">
            {{ props.bot?.description ?? 'Start a new thread to begin.' }}
          </p>
        </div>
        <button
          v-if="props.bot"
          type="button"
          data-testid="empty-new-thread-btn"
          class="inline-flex items-center gap-2 rounded-pill bg-accent px-5 py-2.5 text-xs font-medium text-accent-foreground shadow-glass-sm hover:opacity-90 transition-all duration-200 ease-liquid active:scale-[0.97]"
          @click="emit('createThread')"
        >
          <span>New Thread</span>
        </button>
      </div>
    </div>

    <!-- Active Thread Stream + Floating Composer -->
    <template v-else>
      <div
        ref="scrollContainer"
        data-testid="chat-scroll-area"
        class="flex-1 overflow-y-auto px-4 md:px-8 pt-4 pb-8 scroll-smooth"
      >
        <div class="mx-auto max-w-[660px] space-y-6">
          <!-- Intro when thread has no messages yet -->
          <div
            v-if="props.messages.length === 0 && !props.activeRun"
            class="py-14 text-center flex flex-col items-center space-y-3"
          >
            <BotAvatar
              v-if="props.bot"
              :bot-id="props.bot.id"
              :name="props.bot.name"
              :state="botState"
              size="xl"
            />
            <div
              v-else
              class="w-14 h-14 rounded-pill liquid-glass flex items-center justify-center text-base text-accent"
            >
              ✦
            </div>
            <h3
              data-testid="stage-bot-name"
              class="font-editorial text-[26px] leading-tight tracking-tight text-ink"
            >
              {{ props.bot?.name ?? 'Ready' }}
            </h3>
            <p class="text-sm text-ink-secondary leading-relaxed max-w-sm">
              {{ props.bot?.description ?? 'Ask anything to start this thread.' }}
            </p>
          </div>

          <!-- Persisted History Messages -->
          <div
            v-for="msg in props.messages"
            :key="msg.id"
            :data-testid="msg.role === 'user' ? 'user-message' : 'assistant-message'"
            class="flex"
            :class="msg.role === 'user' ? 'justify-end' : 'justify-start'"
          >
            <div
              v-if="msg.role === 'user'"
              class="max-w-[78%] rounded-[22px_22px_6px_22px] bg-[image:var(--user-bubble-bg)] text-[var(--user-bubble-text)] shadow-glass-sm backdrop-blur-md px-4 py-3 text-[14.5px] whitespace-pre-wrap leading-[1.64] ring-1 ring-inset ring-white/45 dark:ring-white/10"
            >
              {{ msg.content }}
            </div>

            <div v-else class="w-full space-y-3">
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
          <div v-if="props.activeRun" data-testid="streaming-turn" class="space-y-3">
            <div
              v-if="props.activeRun.status === 'thinking' || props.activeRun.thinking"
              data-testid="streaming-thinking"
              class="flex items-center gap-2 text-xs text-ink-secondary"
            >
              <span class="w-1.5 h-1.5 rounded-pill bg-accent animate-pulse shrink-0" />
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
              {{ props.activeRun.content }}<span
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

      <!-- Floating Liquid Glass Composer -->
      <div
        class="shrink-0 px-4 md:px-8 pt-2 pb-[max(1rem,env(safe-area-inset-bottom))]"
      >
        <form
          class="liquid-glass-strong mx-auto max-w-[660px] rounded-modal flex items-end gap-2.5 pl-4 pr-2.5 py-2 transition-shadow duration-200 ease-liquid focus-within:ring-1 focus-within:ring-accent/40"
          @submit.prevent="submitDraft"
        >
          <textarea
            v-model="draft"
            data-testid="chat-input"
            rows="1"
            placeholder="Message…"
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
