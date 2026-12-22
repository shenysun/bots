<script setup lang="ts">
import type { WsConnectionStatus } from '@bots/client-core';
import type { PendingChatMessage } from '@bots/protocol';

const props = defineProps<{
  pendingMessage: PendingChatMessage;
  wsStatus: WsConnectionStatus;
}>();

const emit = defineEmits<{
  interruptAndSend: [];
}>();
</script>

<template>
  <div
    data-testid="pending-message-bar"
    role="status"
    aria-live="polite"
    class="liquid-glass mx-auto max-w-[660px] rounded-item px-3.5 py-2 flex items-center justify-between gap-3 text-xs ring-1 ring-inset ring-accent/25"
  >
    <div class="min-w-0 flex items-center gap-2">
      <span
        class="shrink-0 rounded-pill bg-accent/15 text-accent px-2 py-0.5 text-[11px] font-medium"
      >
        待发送
      </span>
      <span
        data-testid="pending-message-content"
        class="min-w-0 truncate text-ink"
      >
        {{
          props.pendingMessage.content ||
          (props.pendingMessage.attachments?.length
            ? `${props.pendingMessage.attachments.length} 个附件`
            : '')
        }}
      </span>
      <span
        v-if="
          props.pendingMessage.content &&
          props.pendingMessage.attachments?.length
        "
        class="shrink-0 text-ink-muted"
      >
        · {{ props.pendingMessage.attachments.length }} 个附件
      </span>
    </div>

    <button
      type="button"
      data-testid="interrupt-and-send-btn"
      :disabled="props.wsStatus !== 'connected'"
      class="shrink-0 min-h-[32px] rounded-pill bg-accent text-accent-foreground px-3 py-1 text-[11px] font-medium shadow-glass-sm hover:opacity-90 disabled:opacity-40 disabled:pointer-events-none transition-all duration-150 ease-liquid active:scale-95"
      @click="emit('interruptAndSend')"
    >
      打断并发送
    </button>
  </div>
</template>
