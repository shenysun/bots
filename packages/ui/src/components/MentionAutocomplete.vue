<script setup lang="ts">
import type { MentionCandidate } from '../utils/groupMentions.js';
import BotAvatar from './BotAvatar.vue';

defineProps<{
  candidates: readonly MentionCandidate[];
  activeIndex: number;
}>();

const emit = defineEmits<{
  select: [candidate: MentionCandidate];
}>();
</script>

<template>
  <div
    v-if="candidates.length > 0"
    data-testid="mention-autocomplete"
    role="listbox"
    aria-label="提及群组成员"
    class="mx-auto max-w-[660px] liquid-glass-strong rounded-card p-1.5 shadow-glass-md space-y-0.5 max-h-52 overflow-y-auto"
  >
    <button
      v-for="(candidate, index) in candidates"
      :key="candidate.key"
      type="button"
      role="option"
      data-testid="mention-autocomplete-item"
      :aria-selected="index === activeIndex"
      class="w-full flex items-center gap-2 rounded-item px-2.5 py-1.5 text-left text-xs transition-colors"
      :class="
        index === activeIndex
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
        @
      </span>
      <span class="font-medium text-ink shrink-0">@{{ candidate.label }}</span>
      <span
        v-if="candidate.description"
        class="text-[11px] text-ink-muted truncate"
      >
        {{ candidate.description }}
      </span>
    </button>
  </div>
</template>
