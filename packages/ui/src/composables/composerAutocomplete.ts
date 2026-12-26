import { nextTick, type Ref } from 'vue';

export async function focusTextareaAt(
  textareaRef: Ref<HTMLTextAreaElement | null>,
  caretIndex: number,
  onTextUpdated: () => void,
): Promise<void> {
  await nextTick();
  const el = textareaRef.value;
  if (el) {
    el.focus();
    el.setSelectionRange(caretIndex, caretIndex);
  }
  onTextUpdated();
}

export function handleAutocompleteListboxKeydown<T>(
  event: KeyboardEvent,
  options: {
    readonly candidates: readonly T[];
    readonly activeIndex: Ref<number>;
    readonly onSelect: (candidate: T) => void;
    readonly onDismiss: () => void;
  },
): boolean {
  const { candidates, activeIndex, onSelect, onDismiss } = options;
  if (candidates.length === 0) return false;
  if (event.key === 'ArrowDown') {
    event.preventDefault();
    activeIndex.value = (activeIndex.value + 1) % candidates.length;
    return true;
  }
  if (event.key === 'ArrowUp') {
    event.preventDefault();
    activeIndex.value =
      (activeIndex.value - 1 + candidates.length) % candidates.length;
    return true;
  }
  if ((event.key === 'Enter' && !event.shiftKey) || event.key === 'Tab') {
    event.preventDefault();
    const chosen = candidates[activeIndex.value] ?? candidates[0];
    if (chosen) {
      onSelect(chosen);
    }
    return true;
  }
  if (event.key === 'Escape') {
    event.preventDefault();
    onDismiss();
    return true;
  }
  return false;
}
