<script setup lang="ts">
const props = defineProps<{
  archived: boolean;
}>();

const emit = defineEmits<{
  toggle: [];
}>();
</script>

<template>
  <button
    type="button"
    data-testid="profile-archive-btn"
    class="w-full min-h-[44px] md:min-h-0 rounded-pill border border-hairline px-4 py-2 text-xs font-medium transition-colors duration-200 ease-liquid"
    :class="
      props.archived
        ? 'bg-accent-soft text-accent border-accent/25 hover:opacity-90'
        : 'bg-ink/[0.035] text-ink-secondary hover:bg-[var(--glass-item-hover)] hover:text-ink'
    "
    @click="emit('toggle')"
  >
    {{ props.archived ? '取消归档' : '归档会话' }}
  </button>
</template>
