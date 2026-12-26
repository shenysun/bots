<script setup lang="ts">
import type { SessionSearchHitDto } from '@bots/protocol';
import { formatRoutineTimestamp } from '../utils/routineFormat.js';

const props = defineProps<{
  hits: readonly SessionSearchHitDto[];
  loading?: boolean;
  truncated?: boolean;
  error?: string | null;
}>();

const emit = defineEmits<{
  selectHit: [hit: SessionSearchHitDto];
}>();
</script>

<template>
  <section
    data-testid="sidebar-search-hits"
    class="mt-3 space-y-1.5"
  >
    <div
      class="flex items-center justify-between px-2 text-[11px] font-medium uppercase tracking-wider text-ink-muted"
    >
      <span>消息记录</span>
      <span
        v-if="props.loading"
        data-testid="search-hits-loading"
        class="normal-case tracking-normal text-[10px] font-normal text-ink-muted"
      >
        搜索中…
      </span>
    </div>

    <div
      v-if="props.error"
      data-testid="search-hits-error"
      class="rounded-item border border-hairline bg-danger-soft/50 px-2.5 py-2 text-[11px] text-danger-foreground"
    >
      {{ props.error }}
    </div>

    <div v-else-if="props.hits.length > 0" class="space-y-1">
      <button
        v-for="hit in props.hits"
        :key="`${hit.sessionId}:${hit.messageId}`"
        type="button"
        data-testid="search-hit-item"
        :data-hit-session-id="hit.sessionId"
        :data-hit-message-id="hit.messageId"
        class="liquid-interactive w-full rounded-item px-2.5 py-2 text-left transition-[background-color,color,box-shadow] duration-200 ease-liquid text-ink-secondary hover:bg-[var(--glass-item-hover)] hover:text-ink"
        @click="emit('selectHit', hit)"
      >
        <div class="flex items-center justify-between gap-2">
          <div class="flex items-center gap-1.5 min-w-0">
            <span class="truncate text-[12px] font-medium text-ink">
              {{ hit.title }}
            </span>
            <span
              v-if="hit.archived"
              data-testid="search-hit-archived-badge"
              class="shrink-0 rounded-pill bg-ink/[0.06] px-1.5 py-0.5 text-[10px] font-medium text-ink-muted"
            >
              已归档
            </span>
          </div>
          <span class="shrink-0 text-[10px] text-ink-muted">
            {{ formatRoutineTimestamp(hit.matchedAt) }}
          </span>
        </div>
        <p class="mt-0.5 line-clamp-2 text-[11px] leading-snug text-ink-muted break-words">
          {{ hit.snippet }}
        </p>
      </button>

      <p
        v-if="props.truncated"
        data-testid="search-hits-truncated"
        class="px-2 pt-1 text-[10px] text-ink-muted"
      >
        仅显示部分结果，可输入更精确关键词缩小范围
      </p>
    </div>
  </section>
</template>
