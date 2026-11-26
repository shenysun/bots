<script setup lang="ts">
import { nextTick, ref, watch } from 'vue';
import type { ActiveThreadRun, WsConnectionStatus } from '@bots/client-core';
import type {
  BotDto,
  ExecutionApprovalDecision,
  ThreadDto,
  ThreadMessageDto,
} from '@bots/protocol';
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
  <div class="flex-1 min-h-0 flex flex-col">
    <!-- Empty No-Thread State -->
    <div
      v-if="!props.thread"
      class="flex-1 flex flex-col items-center justify-center px-4 py-8 text-center"
    >
      <div class="max-w-md space-y-4">
        <div
          class="mx-auto w-11 h-11 rounded-2xl bg-zinc-900 border border-white/10 flex items-center justify-center text-base text-zinc-200"
        >
          ✦
        </div>
        <div class="space-y-1">
          <h3 data-testid="stage-bot-name" class="text-lg font-semibold text-white">
            {{ props.bot?.name ?? 'Bots' }}
          </h3>
          <p class="text-sm text-zinc-400">
            {{ props.bot?.description ?? 'Start a new thread to begin.' }}
          </p>
        </div>
        <button
          v-if="props.bot"
          type="button"
          data-testid="empty-new-thread-btn"
          class="inline-flex items-center gap-2 rounded-xl bg-white px-4 py-2 text-xs font-medium text-zinc-950 hover:bg-zinc-200 transition-colors"
          @click="emit('createThread')"
        >
          <span>New Thread</span>
        </button>
      </div>
    </div>

    <!-- Active Thread Stream + Composer -->
    <template v-else>
      <div
        ref="scrollContainer"
        data-testid="chat-scroll-area"
        class="flex-1 overflow-y-auto px-4 md:px-8 py-6"
      >
        <div class="mx-auto max-w-3xl space-y-6">
          <!-- Intro when thread has no messages yet -->
          <div
            v-if="props.messages.length === 0 && !props.activeRun"
            class="py-12 text-center space-y-2"
          >
            <div
              class="mx-auto w-10 h-10 rounded-2xl bg-zinc-900 border border-white/10 flex items-center justify-center text-sm text-zinc-300"
            >
              ✦
            </div>
            <h3 data-testid="stage-bot-name" class="text-base font-semibold text-white">
              {{ props.bot?.name ?? 'Ready' }}
            </h3>
            <p class="text-xs text-zinc-400 max-w-sm mx-auto">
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
              class="max-w-[85%] rounded-2xl bg-zinc-800/90 px-4 py-2.5 text-sm text-zinc-100 whitespace-pre-wrap leading-relaxed"
            >
              {{ msg.content }}
            </div>

            <div v-else class="w-full space-y-2">
              <ToolCallCapsule
                v-if="msg.toolCalls && msg.toolCalls.length > 0"
                :tool-calls="msg.toolCalls"
              />
              <div
                v-if="msg.content"
                data-testid="assistant-message-text"
                class="text-sm text-zinc-200 leading-relaxed whitespace-pre-wrap"
              >
                {{ msg.content }}
              </div>
            </div>
          </div>

          <!-- Active Streaming Turn -->
          <div v-if="props.activeRun" data-testid="streaming-turn" class="space-y-2">
            <div
              v-if="props.activeRun.status === 'thinking' || props.activeRun.thinking"
              data-testid="streaming-thinking"
              class="flex items-center gap-2 text-xs text-zinc-400"
            >
              <span class="w-1.5 h-1.5 rounded-full bg-zinc-400 animate-pulse shrink-0" />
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
              class="text-sm text-zinc-200 leading-relaxed whitespace-pre-wrap"
            >
              {{ props.activeRun.content }}<span
                class="inline-block w-1.5 h-4 bg-zinc-400 animate-pulse align-middle ml-0.5"
              />
            </div>
          </div>
        </div>
      </div>

      <!-- Error Notice -->
      <div
        v-if="props.chatError"
        class="mx-auto w-full max-w-3xl px-4 md:px-8 pb-2"
      >
        <div
          class="rounded-xl border border-rose-500/30 bg-rose-950/40 px-3 py-2 text-xs text-rose-200"
        >
          {{ props.chatError }}
        </div>
      </div>

      <!-- Bottom Composer -->
      <div
        class="shrink-0 border-t border-white/10 bg-zinc-950/95 px-4 md:px-8 pt-3 pb-[max(0.75rem,env(safe-area-inset-bottom))]"
      >
        <form
          class="mx-auto max-w-3xl rounded-2xl border border-white/10 bg-zinc-900/80 flex items-end gap-2 px-3 py-2 focus-within:border-white/25 transition-colors"
          @submit.prevent="submitDraft"
        >
          <textarea
            v-model="draft"
            data-testid="chat-input"
            rows="1"
            placeholder="Message…"
            class="flex-1 resize-none bg-transparent py-1.5 text-sm text-zinc-100 placeholder:text-zinc-500 focus:outline-none max-h-36"
            @keydown="handleKeydown"
          />
          <button
            v-if="props.activeRun"
            type="button"
            data-testid="chat-stop-btn"
            :disabled="props.wsStatus !== 'connected'"
            class="shrink-0 rounded-xl bg-zinc-100 px-3.5 py-1.5 text-xs font-medium text-zinc-950 hover:bg-white disabled:opacity-40 disabled:pointer-events-none transition-colors"
            @click="emit('stopRun')"
          >
            Stop
          </button>
          <button
            v-else
            type="submit"
            data-testid="chat-send-btn"
            :disabled="!draft.trim() || props.wsStatus !== 'connected'"
            class="shrink-0 rounded-xl bg-white px-3.5 py-1.5 text-xs font-medium text-zinc-950 hover:bg-zinc-200 disabled:opacity-40 disabled:pointer-events-none transition-colors"
          >
            Send
          </button>
        </form>
      </div>
    </template>
  </div>
</template>
