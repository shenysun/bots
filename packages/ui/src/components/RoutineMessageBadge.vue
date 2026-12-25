<script setup lang="ts">
import type { RoutineTriggerMeta } from '@bots/protocol';
import { formatRoutineTriggerKindLabel } from '../utils/routineFormat.js';

defineProps<{
  meta: RoutineTriggerMeta;
}>();
</script>

<template>
  <div
    data-testid="routine-message-badge"
    class="flex items-center gap-2 pb-1.5 border-b border-hairline text-[11px]"
  >
    <span
      data-testid="routine-trigger-kind"
      class="inline-flex items-center gap-1 rounded-pill bg-accent-soft px-2 py-0.5 font-medium text-accent shrink-0"
    >
      <svg
        v-if="meta.triggerKind === 'webhook'"
        class="w-3 h-3 shrink-0"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        stroke-width="2"
        aria-hidden="true"
      >
        <path
          stroke-linecap="round"
          stroke-linejoin="round"
          d="M13 10V3L4 14h7v7l9-11h-7Z"
        />
      </svg>
      <svg
        v-else
        class="w-3 h-3 shrink-0"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        stroke-width="2"
        aria-hidden="true"
      >
        <circle cx="12" cy="12" r="9" />
        <path stroke-linecap="round" stroke-linejoin="round" d="M12 7v5l3 2" />
      </svg>
      <span>{{ formatRoutineTriggerKindLabel(meta.triggerKind) }}</span>
    </span>
    <span
      data-testid="routine-message-name"
      class="font-medium text-ink truncate"
    >
      {{ meta.routineName }}
    </span>
  </div>
</template>
