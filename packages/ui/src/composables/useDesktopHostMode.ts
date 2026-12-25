import type { InjectionKey, Ref } from 'vue';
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
