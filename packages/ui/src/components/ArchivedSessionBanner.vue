<script setup lang="ts">
const emit = defineEmits<{
  unarchive: [];
}>();
</script>

<template>
  <div
    data-testid="archived-session-banner"
    role="status"
    class="shrink-0 px-4 md:px-8 pt-2.5"
  >
    <div
      class="mx-auto max-w-[660px] liquid-glass rounded-item px-3.5 py-2 text-xs text-ink-secondary ring-1 ring-inset ring-hairline flex items-center justify-between gap-3"
    >
      <span class="min-w-0 truncate">
        此会话已归档，发送新消息将自动取消归档。
      </span>
      <button
        type="button"
        data-testid="archived-banner-unarchive-btn"
        class="shrink-0 min-h-[32px] md:min-h-0 rounded-pill bg-accent-soft px-3 py-1 text-[11px] font-medium text-accent hover:opacity-85 transition-opacity"
        @click="emit('unarchive')"
      >
        取消归档
      </button>
    </div>
  </div>
</template>
