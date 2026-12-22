import { computed, nextTick, ref, type Ref } from 'vue';
import type { BotDto } from '@bots/protocol';
import {
  applyMentionSelection,
  filterMentionCandidates,
  findActiveMentionQuery,
  parseInlineMentions,
  type MentionCandidate,
  type MentionRange,
} from '../utils/groupMentions.js';

export interface UseGroupMentionAutocompleteOptions {
  readonly isGroupSession: () => boolean;
  readonly groupMembers: () => readonly BotDto[];
  readonly draft: Ref<string>;
  readonly textareaRef: Ref<HTMLTextAreaElement | null>;
  readonly onTextUpdated: () => void;
}

export function useGroupMentionAutocomplete(
  options: UseGroupMentionAutocompleteOptions,
) {
  const mentionAll = ref(false);
  const selectedMentionBotIds = ref<string[]>([]);
  const activeMentionRange = ref<MentionRange | null>(null);
  const mentionActiveIndex = ref(0);

  const mentionCandidates = computed<MentionCandidate[]>(() => {
    const members = options.groupMembers();
    if (
      !options.isGroupSession() ||
      members.length === 0 ||
      !activeMentionRange.value
    ) {
      return [];
    }
    return filterMentionCandidates(members, activeMentionRange.value.query);
  });

  function resetMentions(): void {
    mentionAll.value = false;
    selectedMentionBotIds.value = [];
    activeMentionRange.value = null;
    mentionActiveIndex.value = 0;
  }

  function toggleMentionAll(): void {
    mentionAll.value = !mentionAll.value;
    if (mentionAll.value) {
      selectedMentionBotIds.value = [];
    }
  }

  function toggleMentionBot(botId: string): void {
    mentionAll.value = false;
    if (selectedMentionBotIds.value.includes(botId)) {
      selectedMentionBotIds.value = selectedMentionBotIds.value.filter(
        (id) => id !== botId,
      );
    } else {
      selectedMentionBotIds.value = [...selectedMentionBotIds.value, botId];
    }
  }

  function refreshMentionQuery(): void {
    if (!options.isGroupSession() || options.groupMembers().length === 0) {
      activeMentionRange.value = null;
      return;
    }
    const el = options.textareaRef.value;
    const caret = el?.selectionStart ?? options.draft.value.length;
    activeMentionRange.value = findActiveMentionQuery(options.draft.value, caret);
    mentionActiveIndex.value = 0;
  }

  async function selectMentionCandidate(
    candidate: MentionCandidate,
  ): Promise<void> {
    const range = activeMentionRange.value;
    if (!range) return;
    const applied = applyMentionSelection(
      options.draft.value,
      range,
      candidate.label,
    );
    options.draft.value = applied.text;
    activeMentionRange.value = null;
    mentionActiveIndex.value = 0;
    await nextTick();
    const el = options.textareaRef.value;
    if (el) {
      el.focus();
      el.setSelectionRange(applied.caretIndex, applied.caretIndex);
    }
    options.onTextUpdated();
  }

  function handleMentionKeydown(event: KeyboardEvent): boolean {
    const candidates = mentionCandidates.value;
    if (candidates.length === 0) return false;
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      mentionActiveIndex.value = (mentionActiveIndex.value + 1) % candidates.length;
      return true;
    }
    if (event.key === 'ArrowUp') {
      event.preventDefault();
      mentionActiveIndex.value =
        (mentionActiveIndex.value - 1 + candidates.length) % candidates.length;
      return true;
    }
    if ((event.key === 'Enter' && !event.shiftKey) || event.key === 'Tab') {
      event.preventDefault();
      const chosen = candidates[mentionActiveIndex.value] ?? candidates[0];
      if (chosen) {
        void selectMentionCandidate(chosen);
      }
      return true;
    }
    if (event.key === 'Escape') {
      event.preventDefault();
      activeMentionRange.value = null;
      return true;
    }
    return false;
  }

  function resolveSubmitMentions(text: string): {
    mentionAll?: boolean;
    mentionBotIds?: string[];
  } {
    if (!options.isGroupSession()) return {};
    const parsed = parseInlineMentions(text, options.groupMembers());
    if (mentionAll.value || parsed.mentionAll) {
      return { mentionAll: true };
    }
    const merged = Array.from(
      new Set([...selectedMentionBotIds.value, ...parsed.mentionBotIds]),
    );
    return merged.length > 0 ? { mentionBotIds: merged } : {};
  }

  return {
    mentionAll,
    selectedMentionBotIds,
    mentionCandidates,
    mentionActiveIndex,
    resetMentions,
    toggleMentionAll,
    toggleMentionBot,
    refreshMentionQuery,
    selectMentionCandidate,
    handleMentionKeydown,
    resolveSubmitMentions,
  };
}
