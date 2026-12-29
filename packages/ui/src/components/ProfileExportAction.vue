<script setup lang="ts">
const props = defineProps<{
  archived: boolean;
}>();

const emit = defineEmits<{
  export: [];
}>();
</script>

<template>
  <button
    v-if="!props.archived"
    type="button"
    data-testid="profile-export-btn"
    class="w-full min-h-[44px] md:min-h-0 rounded-pill border border-hairline bg-ink/[0.035] px-4 py-2 text-xs font-medium text-ink hover:bg-[var(--glass-item-hover)] transition-colors duration-200 ease-liquid"
    @click="emit('export')"
  >
    导出配置包
  </button>
</template>
