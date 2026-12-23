<script setup lang="ts">
import { computed, onBeforeUnmount, ref } from 'vue';
import type { RotatedRoutineWebhookSecret } from '@bots/client-core';
import { useDialogFocusTrap } from '../composables/useDialogFocusTrap.js';

const props = defineProps<{
  secret: RotatedRoutineWebhookSecret | null;
}>();

const emit = defineEmits<{
  dismiss: [];
}>();

const dialogRef = ref<HTMLElement | null>(null);
const copiedField = ref<'url' | 'token' | 'curl' | null>(null);
let copyTimer: ReturnType<typeof setTimeout> | null = null;

const isOpen = computed(() => props.secret !== null);

useDialogFocusTrap({
  containerRef: dialogRef,
  isOpen,
  onClose: () => emit('dismiss'),
});

const curlExample = computed(() => {
  if (!props.secret) return '';
  return `curl -X POST "${props.secret.webhookUrl}" -H "Authorization: Bearer ${props.secret.webhookToken}" -H "Content-Type: application/json" -d '{"event":"ping"}'`;
});

async function copyText(
  field: 'url' | 'token' | 'curl',
  value: string,
): Promise<void> {
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(value).catch(() => undefined);
  }
  copiedField.value = field;
  if (copyTimer !== null) {
    clearTimeout(copyTimer);
  }
  copyTimer = setTimeout(() => {
    copiedField.value = null;
    copyTimer = null;
  }, 2000);
}

onBeforeUnmount(() => {
  if (copyTimer !== null) {
    clearTimeout(copyTimer);
    copyTimer = null;
  }
});
</script>

<template>
  <Transition name="bots-backdrop">
    <div
      v-if="props.secret"
      data-testid="routine-rotate-dialog-backdrop"
      class="fixed inset-0 z-[60] bg-black/45 backdrop-blur-xs flex items-center justify-center p-4"
      @click.self="emit('dismiss')"
    >
      <div
        ref="dialogRef"
        role="dialog"
        aria-modal="true"
        aria-label="Webhook 新密钥"
        tabindex="-1"
        data-testid="routine-rotate-dialog"
        class="w-full max-w-md liquid-glass-strong rounded-sheet p-5 space-y-4 text-ink shadow-glass-lg focus:outline-none"
      >
        <div class="flex items-start justify-between gap-3">
          <div class="space-y-1 min-w-0">
            <h3 class="text-sm font-semibold text-ink truncate">
              Webhook 密钥已轮换 · {{ props.secret.routineName }}
            </h3>
            <p class="text-xs text-warn-foreground bg-warn-soft rounded-item px-2.5 py-1.5 leading-relaxed">
              该明文密钥仅展示这一次，关闭后无法再次查看；旧密钥已立即失效。
            </p>
          </div>
        </div>

        <div class="space-y-3">
          <div class="space-y-1">
            <div class="flex items-center justify-between gap-2">
              <span class="text-[11px] font-medium uppercase tracking-wider text-ink-muted">
                Webhook URL
              </span>
              <button
                type="button"
                data-testid="copy-webhook-url-btn"
                class="text-[11px] font-medium text-accent hover:underline"
                @click="void copyText('url', props.secret.webhookUrl)"
              >
                {{ copiedField === 'url' ? '已复制' : '复制 URL' }}
              </button>
            </div>
            <div
              data-testid="rotated-webhook-url"
              class="rounded-item border border-hairline bg-code px-3 py-2 text-xs font-mono text-ink break-all select-all"
            >
              {{ props.secret.webhookUrl }}
            </div>
          </div>

          <div class="space-y-1">
            <div class="flex items-center justify-between gap-2">
              <span class="text-[11px] font-medium uppercase tracking-wider text-ink-muted">
                Bearer Token
              </span>
              <button
                type="button"
                data-testid="copy-webhook-token-btn"
                class="text-[11px] font-medium text-accent hover:underline"
                @click="void copyText('token', props.secret.webhookToken)"
              >
                {{ copiedField === 'token' ? '已复制' : '复制密钥' }}
              </button>
            </div>
            <div
              data-testid="rotated-webhook-token"
              class="rounded-item border border-hairline bg-code px-3 py-2 text-xs font-mono text-ink break-all select-all"
            >
              {{ props.secret.webhookToken }}
            </div>
          </div>

          <div class="space-y-1">
            <div class="flex items-center justify-between gap-2">
              <span class="text-[11px] font-medium uppercase tracking-wider text-ink-muted">
                调用示例
              </span>
              <button
                type="button"
                data-testid="copy-webhook-curl-btn"
                class="text-[11px] font-medium text-accent hover:underline"
                @click="void copyText('curl', curlExample)"
              >
                {{ copiedField === 'curl' ? '已复制' : '复制 curl' }}
              </button>
            </div>
            <pre
              class="rounded-item border border-hairline bg-code px-3 py-2 text-[11px] font-mono text-ink-secondary overflow-x-auto whitespace-pre-wrap break-all select-all"
            >{{ curlExample }}</pre>
          </div>
        </div>

        <div class="pt-1 flex justify-end">
          <button
            type="button"
            data-testid="dismiss-rotated-webhook-btn"
            class="min-h-[40px] md:min-h-0 rounded-pill bg-accent text-accent-foreground px-4 py-2 text-xs font-medium shadow-glass-sm hover:opacity-92 transition-opacity"
            @click="emit('dismiss')"
          >
            我已保存，关闭
          </button>
        </div>
      </div>
    </div>
  </Transition>
</template>
