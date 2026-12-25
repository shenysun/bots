import {
  computed,
  inject,
  type ComputedRef,
  type InjectionKey,
  type Ref,
} from 'vue';
import type { DesktopHostMode } from '@bots/protocol';

export interface DesktopHostModeControl {
  readonly mode: Readonly<Ref<DesktopHostMode>>;
  readonly busy: Readonly<Ref<boolean>>;
  readonly error: Readonly<Ref<string | null>>;
  /** Persists the requested mode and clears any prior error on invocation. */
  setMode(mode: DesktopHostMode): Promise<void>;
}

export const DESKTOP_HOST_MODE_KEY: InjectionKey<DesktopHostModeControl | null> =
  Symbol('bots.desktopHostMode');

export interface UseDesktopHostModeResult {
  readonly desktopHostMode: DesktopHostModeControl | null;
  readonly isRemoteOnly: ComputedRef<boolean>;
  readonly isHostModeBusy: ComputedRef<boolean>;
  toggleHostMode(): void;
}

export function useDesktopHostMode(): UseDesktopHostModeResult {
  const desktopHostMode = inject(DESKTOP_HOST_MODE_KEY, null);
  const isRemoteOnly = computed(
    () => desktopHostMode?.mode.value === 'remote_only',
  );
  const isHostModeBusy = computed(() => Boolean(desktopHostMode?.busy.value));

  function toggleHostMode(): void {
    if (!desktopHostMode || desktopHostMode.busy.value) {
      return;
    }
    void desktopHostMode.setMode(
      isRemoteOnly.value ? 'desktop_host' : 'remote_only',
    );
  }

  return { desktopHostMode, isRemoteOnly, isHostModeBusy, toggleHostMode };
}
