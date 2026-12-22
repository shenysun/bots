import { nextTick, onBeforeUnmount, watch, type Ref } from 'vue';

const FOCUSABLE_SELECTOR = [
  'a[href]',
  'button:not([disabled])',
  'input:not([disabled]):not([type="hidden"])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
].join(', ');

function getFocusableElements(container: HTMLElement): HTMLElement[] {
  const candidates = Array.from(
    container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR),
  );
  return candidates.filter((el) => {
    if (el.hasAttribute('disabled') || el.getAttribute('aria-hidden') === 'true') {
      return false;
    }
    if (el.closest('[inert]')) {
      return false;
    }
    return true;
  });
}

export interface DialogFocusTrapOptions {
  readonly containerRef: Ref<HTMLElement | null>;
  readonly isOpen: Ref<boolean>;
  readonly onClose: () => void;
  readonly closeDisabled?: Ref<boolean>;
  readonly paused?: Ref<boolean>;
}

/**
 * Traps Tab focus inside an open dialog/drawer, handles Escape to close,
 * and restores focus to the previously focused trigger when closed.
 */
export function useDialogFocusTrap(options: DialogFocusTrapOptions): void {
  let previousFocus: HTMLElement | null = null;
  let active = false;

  function handleKeydown(event: KeyboardEvent): void {
    const container = options.containerRef.value;
    if (!container || !options.isOpen.value || options.paused?.value) {
      return;
    }

    if (event.key === 'Escape') {
      if (options.closeDisabled?.value) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      options.onClose();
      return;
    }

    if (event.key !== 'Tab') {
      return;
    }

    const focusables = getFocusableElements(container);
    if (focusables.length === 0) {
      event.preventDefault();
      container.focus();
      return;
    }

    const first = focusables[0]!;
    const last = focusables[focusables.length - 1]!;
    const current = document.activeElement as HTMLElement | null;

    if (event.shiftKey) {
      if (!current || current === first || !container.contains(current)) {
        event.preventDefault();
        last.focus();
      }
      return;
    }

    if (!current || current === last || !container.contains(current)) {
      event.preventDefault();
      first.focus();
    }
  }

  function activate(): void {
    if (active || typeof document === 'undefined') {
      return;
    }
    active = true;
    const current = document.activeElement;
    previousFocus = current instanceof HTMLElement ? current : null;
    document.addEventListener('keydown', handleKeydown, true);

    void nextTick(() => {
      if (!options.isOpen.value) {
        return;
      }
      const container = options.containerRef.value;
      if (!container) {
        return;
      }
      const focusables = getFocusableElements(container);
      const target = focusables[0] ?? container;
      target.focus();
    });
  }

  function deactivate(restoreFocus: boolean): void {
    if (!active || typeof document === 'undefined') {
      return;
    }
    active = false;
    document.removeEventListener('keydown', handleKeydown, true);
    const toRestore = previousFocus;
    previousFocus = null;
    if (restoreFocus && toRestore && toRestore.isConnected) {
      toRestore.focus();
    }
  }

  watch(
    options.isOpen,
    (open) => {
      if (open) {
        activate();
      } else {
        deactivate(true);
      }
    },
    { immediate: true },
  );

  onBeforeUnmount(() => {
    deactivate(false);
  });
}
