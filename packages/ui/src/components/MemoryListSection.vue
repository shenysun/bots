<script setup lang="ts">
import type { MemoryDto } from '@bots/protocol';

const props = withDefaults(
  defineProps<{
    title: string;
    emptyText: string;
    memories?: readonly MemoryDto[];
    deletingIds?: Readonly<Record<string, boolean>>;
    error?: string | null;
    testIdPrefix: string;
  }>(),
  {
    memories: () => [],
    deletingIds: () => ({}),
    error: null,
  },
);

const emit = defineEmits<{
  deleteMemory: [memoryId: string];
}>();
</script>

<template>
  <section
    class="space-y-2.5"
    :data-testid="`${props.testIdPrefix}-section`"
  >
    <div class="flex items-center justify-between gap-2">
      <div class="text-[11px] font-medium uppercase tracking-wider text-ink-muted">
        {{ props.title }}
      </div>
      <span
        v-if="props.memories.length > 0"
        :data-testid="`${props.testIdPrefix}-count`"
        class="rounded-pill bg-ink/[0.05] px-2 py-0.5 text-[10px] font-medium text-ink-secondary tabular-nums"
      >
        {{ props.memories.length }}
      </span>
    </div>

    <div
      v-if="props.error"
      :data-testid="`${props.testIdPrefix}-error`"
      role="alert"
      aria-live="assertive"
      class="rounded-item bg-danger-soft px-3 py-2 text-xs text-danger-foreground ring-1 ring-inset ring-danger/25"
    >
      {{ props.error }}
    </div>

    <div
      v-if="props.memories.length === 0"
      :data-testid="`${props.testIdPrefix}-empty`"
      class="rounded-item border border-hairline bg-code p-3 text-xs text-ink-muted italic leading-relaxed"
    >
      {{ props.emptyText }}
    </div>

    <ul v-else class="space-y-1.5" :data-testid="`${props.testIdPrefix}-list`">
      <li
        v-for="item in props.memories"
        :key="item.id"
        :data-testid="`${props.testIdPrefix}-item-${item.id}`"
        class="group rounded-item border border-hairline bg-code px-3 py-2.5 flex items-start justify-between gap-2 transition-colors duration-150 ease-liquid hover:border-ink/15"
      >
        <div class="min-w-0 flex-1 space-y-1">
          <div v-if="item.categories && item.categories.length > 0" class="flex flex-wrap gap-1">
            <span
              v-for="cat in item.categories.slice(0, 2)"
              :key="cat"
              class="rounded-pill bg-accent-soft px-1.5 py-0.5 text-[10px] font-medium text-accent"
            >
              {{ cat }}
            </span>
          </div>
          <p class="text-xs text-ink-secondary leading-relaxed break-words">
            {{ item.content }}
          </p>
        </div>

        <button
          type="button"
          :disabled="Boolean(props.deletingIds[item.id])"
          :data-testid="`${props.testIdPrefix}-delete-${item.id}`"
          aria-label="删除该条记忆"
          title="删除该条记忆"
          class="shrink-0 min-h-[32px] md:min-h-0 rounded-pill px-2 py-1 text-[11px] text-ink-muted opacity-85 md:opacity-0 md:group-hover:opacity-100 md:focus-visible:opacity-100 hover:bg-danger-soft hover:text-danger-foreground transition-all duration-150 ease-liquid active:scale-[0.96] disabled:opacity-40 disabled:cursor-not-allowed"
          @click="emit('deleteMemory', item.id)"
        >
          {{ props.deletingIds[item.id] ? '…' : '删除' }}
        </button>
      </li>
    </ul>
  </section>
</template>
