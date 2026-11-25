import { hostname } from 'node:os';
import {
  MachineBridgeClient as CoreMachineBridgeClient,
  normalizeDesktopPlatform as normalizeCoreDesktopPlatform,
  type MachineBridgeClientOptions,
  type MachineBridgeSnapshot,
  type MachineBridgeStatus,
  type MachineCredentialSource,
  type MachineWebSocketLike,
} from '@bots/client-core';
import type { DesktopPlatform } from '@bots/protocol';

export type {
  MachineBridgeClientOptions,
  MachineBridgeSnapshot,
  MachineBridgeStatus,
  MachineCredentialSource,
  MachineWebSocketLike,
};

export function normalizeDesktopPlatform(
  raw: string = process.platform,
): DesktopPlatform {
  return normalizeCoreDesktopPlatform(raw);
}

/**
 * Thin Electron main-process wrapper over `@bots/client-core`'s
 * `MachineBridgeClient`, supplying Node host defaults (`hostname`, `platform`, `arch`).
 */
export class MachineBridgeClient extends CoreMachineBridgeClient {
  constructor(options: MachineBridgeClientOptions) {
    super({
      ...options,
      label: options.label ?? (hostname().trim() || 'Desktop Host'),
      platform: options.platform ?? normalizeDesktopPlatform(),
      arch: options.arch ?? process.arch,
    });
  }
}
