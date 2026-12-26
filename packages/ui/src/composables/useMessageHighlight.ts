import {
  computed,
  nextTick,
  onBeforeUnmount,
  ref,
  watch,
  type ComputedRef,
  type Ref,
} from 'vue';
import type { ChatMessageDto } from '@bots/protocol';

const HIGHLIGHT_DURATION_MS = 2400;
const PENDING_WAIT_TIMEOUT_MS = 5000;

function escapeAttrValue(value: string): string {
  if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') {
    return CSS.escape(value);
  }
  return value.replace(/["\\]/g, '\\$&');
}

export interface UseMessageHighlightOptions {
  readonly scrollContainer: Ref<HTMLElement | null>;
  readonly activeSessionId: ComputedRef<string | null>;
  readonly messages: ComputedRef<readonly ChatMessageDto[]>;
  readonly highlightMessageId: ComputedRef<string | null | undefined>;
  readonly onClearHighlight: () => void;
}

export function useMessageHighlight(options: UseMessageHighlightOptions) {
  const activeHighlightId = ref<string | null>(null);
  const pendingTargetId = ref<string | null>(null);
  const isJumpScrollSuppressed = computed(
    () => pendingTargetId.value !== null || activeHighlightId.value !== null,
  );

  let highlightTimer: ReturnType<typeof setTimeout> | null = null;
  let waitTimer: ReturnType<typeof setTimeout> | null = null;
  let lastAppliedKey: string | null = null;
  let dismissedStaleTarget: string | null = null;
  let jumpSeq = 0;

  function clearHighlightTimer(): void {
    if (highlightTimer !== null) {
      clearTimeout(highlightTimer);
      highlightTimer = null;
    }
  }

  function clearWaitTimer(): void {
    if (waitTimer !== null) {
      clearTimeout(waitTimer);
      waitTimer = null;
    }
  }

  function clearTimers(): void {
    clearHighlightTimer();
    clearWaitTimer();
  }

  function scheduleWaitTimeout(targetId: string): void {
    clearWaitTimer();
    waitTimer = setTimeout(() => {
      waitTimer = null;
      if (pendingTargetId.value === targetId) {
        pendingTargetId.value = null;
        options.onClearHighlight();
      }
    }, PENDING_WAIT_TIMEOUT_MS);
  }

  const hasTargetMessage = computed(() => {
    const targetId = options.highlightMessageId.value;
    if (!targetId) return false;
    return options.messages.value.some((msg) => msg.id === targetId);
  });

  watch(
    [
      options.activeSessionId,
      options.highlightMessageId,
      hasTargetMessage,
      options.scrollContainer,
    ],
    ([sessionId, targetId, targetPresent, container], prev) => {
      const prevSessionId = prev?.[0];
      const prevTargetId = prev?.[1];
      const sessionChanged = prev !== undefined && sessionId !== prevSessionId;

      if (sessionChanged) {
        clearTimers();
        jumpSeq += 1;
        activeHighlightId.value = null;
        pendingTargetId.value = null;
        lastAppliedKey = null;
        if (targetId && targetId === prevTargetId) {
          dismissedStaleTarget = targetId;
          options.onClearHighlight();
          return;
        }
        dismissedStaleTarget = null;
      }

      if (!targetId) {
        dismissedStaleTarget = null;
        lastAppliedKey = null;
        if (pendingTargetId.value !== null) {
          clearWaitTimer();
          pendingTargetId.value = null;
        }
        return;
      }

      if (dismissedStaleTarget === targetId) {
        return;
      }

      const key = `${sessionId ?? ''}:${targetId}`;
      if (lastAppliedKey === key) {
        return;
      }

      if (!targetPresent) {
        if (pendingTargetId.value !== targetId) {
          pendingTargetId.value = targetId;
          scheduleWaitTimeout(targetId);
        }
        return;
      }

      if (!container) {
        pendingTargetId.value = targetId;
        return;
      }

      clearWaitTimer();
      pendingTargetId.value = null;
      activeHighlightId.value = targetId;
      lastAppliedKey = key;
      const runSeq = ++jumpSeq;

      clearHighlightTimer();
      highlightTimer = setTimeout(() => {
        highlightTimer = null;
        if (activeHighlightId.value === targetId) {
          activeHighlightId.value = null;
        }
        options.onClearHighlight();
      }, HIGHLIGHT_DURATION_MS);

      void nextTick().then(() => {
        if (runSeq !== jumpSeq || options.activeSessionId.value !== sessionId) {
          return;
        }
        const currentContainer = options.scrollContainer.value;
        const targetEl = currentContainer?.querySelector<HTMLElement>(
          `[data-message-id="${escapeAttrValue(targetId)}"]`,
        );
        if (targetEl && typeof targetEl.scrollIntoView === 'function') {
          targetEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
        }
      });
    },
    { immediate: true },
  );

  onBeforeUnmount(() => {
    clearTimers();
    jumpSeq += 1;
  });

  return {
    activeHighlightId,
    isJumpScrollSuppressed,
  };
}
