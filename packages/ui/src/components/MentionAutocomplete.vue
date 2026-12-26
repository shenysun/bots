<script setup lang="ts">
import type { AutocompleteCandidate } from '../utils/slashCommands.js';
import BotAvatar from './BotAvatar.vue';

const props = withDefaults(
  defineProps<{
    candidates: readonly AutocompleteCandidate[];
    activeIndex: number;
    ariaLabel?: string;
  }>(),
  {
    ariaLabel: '提及群组成员',
  },
);

const emit = defineEmits<{
  select: [candidate: AutocompleteCandidate];
}>();

function formatCandidateLabel(candidate: AutocompleteCandidate): string {
  if (candidate.kind === 'bot' || candidate.kind === 'all') {
    return `@${candidate.label}`;
  }
  if (candidate.kind === 'slash-command') {
    return `/${candidate.label}`;
  }
  return candidate.label;
}

function badgeClass(tone: 'neutral' | 'success' | 'warning' | undefined): string {
  if (tone === 'success') {
    return 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300';
  }
  if (tone === 'warning') {
    return 'bg-amber-500/15 text-amber-700 dark:text-amber-300';
  }
  return 'bg-ink/[0.08] text-ink-muted';
}
</script>

<template>
  <div
    v-if="props.candidates.length > 0"
    data-testid="mention-autocomplete"
    role="listbox"
    :aria-label="props.ariaLabel"
    class="mx-auto max-w-[660px] liquid-glass-strong rounded-card p-1.5 shadow-glass-md space-y-0.5 max-h-52 overflow-y-auto"
  >
    <button
      v-for="(candidate, index) in props.candidates"
      :key="candidate.key"
      type="button"
      role="option"
      data-testid="mention-autocomplete-item"
      :aria-selected="index === props.activeIndex"
      class="w-full flex items-center gap-2 rounded-item px-2.5 py-1.5 text-left text-xs transition-colors"
      :class="
        index === props.activeIndex
          ? 'bg-accent/15 text-ink'
          : 'text-ink-secondary hover:bg-ink/[0.05] hover:text-ink'
      "
      @mousedown.prevent
      @click="emit('select', candidate)"
    >
      <BotAvatar
        v-if="candidate.kind === 'bot'"
        :bot-id="candidate.bot.id"
        :name="candidate.bot.name"
        class="!w-5 !h-5 shrink-0"
      />
      <span
        v-else
        class="w-5 h-5 rounded-pill bg-accent/15 text-accent inline-flex items-center justify-center text-[11px] font-semibold shrink-0"
      >
        {{ candidate.kind === 'all' ? '@' : '/' }}
      </span>
      <span class="font-medium text-ink shrink-0">
        {{ formatCandidateLabel(candidate) }}
      </span>
      <span
        v-if="
          (candidate.kind === 'slash-command' ||
            candidate.kind === 'slash-option') &&
          candidate.badge
        "
        data-testid="autocomplete-item-badge"
        class="shrink-0 rounded-pill px-1.5 py-0.5 text-[10px] font-medium"
        :class="badgeClass(candidate.badgeTone)"
      >
        {{ candidate.badge }}
      </span>
      <span
        v-if="candidate.description"
        class="text-[11px] text-ink-muted truncate"
      >
        {{ candidate.description }}
      </span>
    </button>
  </div>
</template>
