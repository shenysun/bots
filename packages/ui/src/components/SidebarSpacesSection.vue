<script setup lang="ts">
import type { ArtifactSummaryDto } from '@bots/protocol';
import { ARTIFACT_KIND_LABELS } from '../utils/artifactCards.js';

const props = defineProps<{
  artifacts: readonly ArtifactSummaryDto[];
  activeSpaceId: string | null;
}>();

const emit = defineEmits<{
  selectSpace: [artifactId: string];
}>();
</script>

<template>
  <section
    v-if="props.artifacts.length > 0"
    data-testid="sidebar-spaces-section"
    aria-label="Spaces"
    class="space-y-1.5 mb-4"
  >
    <div
      class="px-2 flex items-center justify-between text-[11px] font-medium uppercase tracking-wider text-ink-muted"
    >
      <span>Spaces</span>
      <span class="text-[10px] opacity-75">{{ props.artifacts.length }}</span>
    </div>
    <div class="space-y-1">
      <button
        v-for="item in props.artifacts"
        :key="item.id"
        type="button"
        data-testid="sidebar-space-item"
        :data-artifact-id="item.id"
        :aria-current="item.id === props.activeSpaceId ? 'page' : undefined"
        class="liquid-interactive w-full flex items-center justify-between gap-2 rounded-item px-2.5 py-2 text-left text-sm transition-[background-color,color,box-shadow] duration-200 ease-liquid"
        :class="
          item.id === props.activeSpaceId
            ? 'bg-[image:var(--glass-item-active)] text-ink shadow-glass-sm ring-1 ring-inset ring-white/40 dark:ring-white/10'
            : 'text-ink-secondary hover:bg-[var(--glass-item-hover)] hover:text-ink'
        "
        @click="emit('selectSpace', item.id)"
      >
        <div class="flex items-center gap-2 min-w-0">
          <span
            class="w-6 h-6 rounded-control bg-accent-soft text-accent flex items-center justify-center shrink-0"
            aria-hidden="true"
          >
            <svg
              class="w-3.5 h-3.5"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="2"
            >
              <path
                stroke-linecap="round"
                stroke-linejoin="round"
                d="M12 17v5M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z"
              />
            </svg>
          </span>
          <span class="truncate font-medium text-[13px]">
            {{ item.title }}
          </span>
        </div>
        <span
          class="shrink-0 rounded-pill bg-ink/[0.06] px-1.5 py-0.5 text-[10px] font-medium text-ink-muted"
        >
          {{ ARTIFACT_KIND_LABELS[item.kind] }}
        </span>
      </button>
    </div>
  </section>
</template>
