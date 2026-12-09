import { onBeforeUnmount, onMounted, type Ref } from 'vue';

const SHEEN_SELECTOR = '.liquid-interactive';

/**
 * Delegated pointer-reactive specular sheen for `.liquid-interactive` glass surfaces.
 * Uses a single root listener + rAF batching, and automatically stays inert on touch
 * devices or when `prefers-reduced-motion: reduce` is active.
 */
export function usePointerSheen(rootRef: Ref<HTMLElement | null>): void {
  let activeSurface: HTMLElement | null = null;
  let pendingX = 0;
  let pendingY = 0;
  let pendingTarget: HTMLElement | null = null;
  let rafId: number | null = null;

  function canAnimatePointerSheen(): boolean {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
      return false;
    }
    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (reduced) return false;
    const finePointer = window.matchMedia('(hover: hover) and (pointer: fine)').matches;
    return finePointer;
  }

  function flushSheen(): void {
    rafId = null;
    const target = pendingTarget;
    if (!target) return;
    const rect = target.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    const x = Math.round(pendingX - rect.left);
    const y = Math.round(pendingY - rect.top);
    target.style.setProperty('--mx', `${x}px`);
    target.style.setProperty('--my', `${y}px`);
  }

  function handlePointerMove(event: PointerEvent): void {
    if (event.pointerType && event.pointerType !== 'mouse' && event.pointerType !== 'pen') {
      return;
    }
    if (!canAnimatePointerSheen()) return;

    const rawTarget = event.target;
    const surface =
      rawTarget instanceof Element
        ? rawTarget.closest<HTMLElement>(SHEEN_SELECTOR)
        : null;

    if (activeSurface && activeSurface !== surface) {
      activeSurface.removeAttribute('data-sheen-active');
      activeSurface = null;
    }

    if (!surface) return;

    if (activeSurface !== surface) {
      activeSurface = surface;
      activeSurface.setAttribute('data-sheen-active', 'true');
    }

    pendingTarget = surface;
    pendingX = event.clientX;
    pendingY = event.clientY;

    if (rafId === null) {
      rafId = window.requestAnimationFrame(flushSheen);
    }
  }

  function handlePointerLeave(): void {
    if (activeSurface) {
      activeSurface.removeAttribute('data-sheen-active');
      activeSurface = null;
    }
    pendingTarget = null;
    if (rafId !== null) {
      window.cancelAnimationFrame(rafId);
      rafId = null;
    }
  }

  onMounted(() => {
    const root = rootRef.value;
    if (!root) return;
    root.addEventListener('pointermove', handlePointerMove, { passive: true });
    root.addEventListener('pointerleave', handlePointerLeave, { passive: true });
  });

  onBeforeUnmount(() => {
    const root = rootRef.value;
    if (root) {
      root.removeEventListener('pointermove', handlePointerMove);
      root.removeEventListener('pointerleave', handlePointerLeave);
    }
    handlePointerLeave();
  });
}
