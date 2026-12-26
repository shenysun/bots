import { computed, nextTick, ref, type Ref } from 'vue';
import type {
  TurnModelTierOverride,
  TurnOverrides,
  TurnTargetOverride,
} from '@bots/protocol';
import {
  buildSlashCandidates,
  extractLeadingSlashDirectives,
  findActiveSlashQuery,
  type ComposerSlashContext,
  type SlashAutocompleteCandidate,
  type SlashQuery,
} from '../utils/slashCommands.js';

export interface UseComposerSlashCommandsOptions {
  readonly context: () => ComposerSlashContext;
  readonly draft: Ref<string>;
  readonly textareaRef: Ref<HTMLTextAreaElement | null>;
  readonly onTextUpdated: () => void;
  readonly isMentionActive?: () => boolean;
}

export type SlashSubmitResolution =
  | { readonly action: 'help' }
  | { readonly action: 'commit_chips' }
  | { readonly action: 'noop' }
  | {
      readonly action: 'send';
      readonly content: string;
      readonly turnOverrides?: TurnOverrides;
    };

export function useComposerSlashCommands(
  options: UseComposerSlashCommandsOptions,
) {
  const skillSlug = ref<string | undefined>(undefined);
  const target = ref<TurnTargetOverride | undefined>(undefined);
  const modelTier = ref<TurnModelTierOverride | undefined>(undefined);
  const showHelp = ref(false);
  const activeSlashQuery = ref<SlashQuery | null>(null);
  const slashActiveIndex = ref(0);

  const slashCandidates = computed<SlashAutocompleteCandidate[]>(() => {
    if (options.isMentionActive?.() || !activeSlashQuery.value) {
      return [];
    }
    return buildSlashCandidates(activeSlashQuery.value, options.context());
  });

  const activeOverrides = computed<TurnOverrides | undefined>(() => {
    if (
      skillSlug.value === undefined &&
      target.value === undefined &&
      modelTier.value === undefined
    ) {
      return undefined;
    }
    return {
      ...(skillSlug.value !== undefined ? { skillSlug: skillSlug.value } : {}),
      ...(target.value !== undefined ? { target: target.value } : {}),
      ...(modelTier.value !== undefined ? { modelTier: modelTier.value } : {}),
    };
  });

  function refreshSlashQuery(): void {
    const el = options.textareaRef.value;
    const caret = el?.selectionStart ?? options.draft.value.length;
    activeSlashQuery.value = findActiveSlashQuery(
      options.draft.value,
      caret,
      options.context().machines,
    );
    slashActiveIndex.value = 0;
  }

  function removeOverride(kind: 'skill' | 'target' | 'tier'): void {
    if (kind === 'skill') skillSlug.value = undefined;
    if (kind === 'target') target.value = undefined;
    if (kind === 'tier') modelTier.value = undefined;
  }

  function dismissHelp(): void {
    showHelp.value = false;
  }

  function resetSlash(): void {
    skillSlug.value = undefined;
    target.value = undefined;
    modelTier.value = undefined;
    showHelp.value = false;
    activeSlashQuery.value = null;
    slashActiveIndex.value = 0;
  }

  async function focusTextareaAt(caretIndex: number): Promise<void> {
    await nextTick();
    const el = options.textareaRef.value;
    if (el) {
      el.focus();
      el.setSelectionRange(caretIndex, caretIndex);
    }
    options.onTextUpdated();
  }

  async function selectSlashCandidate(
    candidate: SlashAutocompleteCandidate,
  ): Promise<void> {
    const query = activeSlashQuery.value;
    if (!query) return;

    const current = options.draft.value;
    const before = current.slice(0, query.start);
    const after = current.slice(query.end);

    if (candidate.kind === 'slash-command') {
      if (candidate.command === 'help') {
        showHelp.value = true;
        options.draft.value = (before + after.replace(/^[ \t]+/, '')).trimStart();
        activeSlashQuery.value = null;
        slashActiveIndex.value = 0;
        await focusTextareaAt(options.draft.value.length);
        return;
      }

      const insertion = candidate.insertText ?? `/${candidate.label} `;
      const nextText = before + insertion + after;
      const nextCaret = before.length + insertion.length;
      options.draft.value = nextText;
      await focusTextareaAt(nextCaret);
      refreshSlashQuery();
      return;
    }

    if (candidate.command === 'skill' && candidate.skillSlug) {
      skillSlug.value = candidate.skillSlug;
    } else if (candidate.command === 'target' && candidate.target) {
      target.value = candidate.target;
    } else if (
      candidate.command === 'tier' &&
      candidate.modelTier !== undefined
    ) {
      modelTier.value = candidate.modelTier;
    }

    options.draft.value = before + after.replace(/^[ \t]+/, '');
    activeSlashQuery.value = null;
    slashActiveIndex.value = 0;
    await focusTextareaAt(before.length);
  }

  function handleSlashKeydown(event: KeyboardEvent): boolean {
    const candidates = slashCandidates.value;
    if (candidates.length === 0) {
      if (event.key === 'Escape' && showHelp.value) {
        event.preventDefault();
        showHelp.value = false;
        return true;
      }
      return false;
    }
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      slashActiveIndex.value = (slashActiveIndex.value + 1) % candidates.length;
      return true;
    }
    if (event.key === 'ArrowUp') {
      event.preventDefault();
      slashActiveIndex.value =
        (slashActiveIndex.value - 1 + candidates.length) % candidates.length;
      return true;
    }
    if ((event.key === 'Enter' && !event.shiftKey) || event.key === 'Tab') {
      event.preventDefault();
      const chosen = candidates[slashActiveIndex.value] ?? candidates[0];
      if (chosen) {
        void selectSlashCandidate(chosen);
      }
      return true;
    }
    if (event.key === 'Escape') {
      event.preventDefault();
      activeSlashQuery.value = null;
      return true;
    }
    return false;
  }

  function resolveSubmit(
    rawDraft: string,
    hasAttachments: boolean,
  ): SlashSubmitResolution {
    const extracted = extractLeadingSlashDirectives(rawDraft, options.context());
    if (extracted.isHelpOnly) {
      showHelp.value = true;
      activeSlashQuery.value = null;
      return { action: 'help' };
    }

    const mergedSkillSlug = extracted.skillSlug ?? skillSlug.value;
    const mergedTarget = extracted.target ?? target.value;
    const mergedModelTier =
      extracted.modelTier !== undefined ? extracted.modelTier : modelTier.value;

    // Bare `/target ...` or `/tier ...` without trailing prose commits chips instead of sending empty turns.
    if (
      extracted.matchedCount > 0 &&
      extracted.remainingText.length === 0 &&
      !hasAttachments &&
      extracted.skillSlug === undefined
    ) {
      if (extracted.target !== undefined) target.value = extracted.target;
      if (extracted.modelTier !== undefined) modelTier.value = extracted.modelTier;
      activeSlashQuery.value = null;
      return { action: 'commit_chips' };
    }

    let content: string;
    if (extracted.remainingText.length > 0) {
      content = extracted.remainingText;
    } else if (hasAttachments) {
      content = '';
    } else if (mergedSkillSlug) {
      content = `/skill ${mergedSkillSlug}`;
    } else {
      return { action: 'noop' };
    }

    const turnOverrides: TurnOverrides | undefined =
      mergedSkillSlug !== undefined ||
      mergedTarget !== undefined ||
      mergedModelTier !== undefined
        ? {
            ...(mergedSkillSlug !== undefined
              ? { skillSlug: mergedSkillSlug }
              : {}),
            ...(mergedTarget !== undefined ? { target: mergedTarget } : {}),
            ...(mergedModelTier !== undefined
              ? { modelTier: mergedModelTier }
              : {}),
          }
        : undefined;

    return {
      action: 'send',
      content,
      ...(turnOverrides ? { turnOverrides } : {}),
    };
  }

  return {
    skillSlug,
    target,
    modelTier,
    showHelp,
    slashCandidates,
    slashActiveIndex,
    activeOverrides,
    refreshSlashQuery,
    selectSlashCandidate,
    handleSlashKeydown,
    removeOverride,
    dismissHelp,
    resetSlash,
    resolveSubmit,
  };
}
