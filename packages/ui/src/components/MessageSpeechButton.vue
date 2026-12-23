<script setup lang="ts">
const props = defineProps<{
  speaking: boolean;
}>();

const emit = defineEmits<{
  toggle: [];
}>();
</script>

<template>
  <button
    type="button"
    data-testid="message-speech-btn"
    :aria-pressed="props.speaking"
    :aria-label="props.speaking ? '停止朗读' : '朗读消息'"
    :title="props.speaking ? '停止朗读' : '朗读消息'"
    class="inline-flex items-center justify-center gap-1 min-h-[32px] min-w-[32px] md:min-h-0 md:min-w-0 rounded-pill px-2 py-1 text-[11px] transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-accent"
    :class="
      props.speaking
        ? 'bg-accent-soft text-accent'
        : 'text-ink-muted hover:text-ink hover:bg-surface-hover'
    "
    @click="emit('toggle')"
  >
    <svg
      v-if="props.speaking"
      class="w-3.5 h-3.5 shrink-0"
      viewBox="0 0 16 16"
      fill="currentColor"
      aria-hidden="true"
    >
      <rect x="4" y="4" width="8" height="8" rx="1.5" />
    </svg>
    <svg
      v-else
      class="w-3.5 h-3.5 shrink-0"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      stroke-width="1.5"
      stroke-linecap="round"
      stroke-linejoin="round"
      aria-hidden="true"
    >
      <path d="M2.5 6.25h2.25L8 3.5v9l-3.25-2.75H2.5a.75.75 0 0 1-.75-.75v-2a.75.75 0 0 1 .75-.75Z" />
      <path d="M10.5 5.5a3.25 3.25 0 0 1 0 5" />
      <path d="M12.25 3.75a5.75 5.75 0 0 1 0 8.5" />
    </svg>
    <span>{{ props.speaking ? '停止' : '朗读' }}</span>
  </button>
</template>
