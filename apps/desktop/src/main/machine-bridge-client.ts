import { homedir, hostname } from 'node:os';
import {
  MachineBridgeClient as CoreMachineBridgeClient,
  normalizeDesktopPlatform as normalizeCoreDesktopPlatform,
  type MachineBridgeClientOptions as CoreMachineBridgeClientOptions,
  type MachineBridgeSnapshot,
  type MachineBridgeStatus,
  type MachineCredentialSource,
  type MachineToolCallHandler,
  type MachineWebSocketLike,
} from '@bots/client-core';
import type { DesktopPlatform } from '@bots/protocol';
import {
  BrowserController,
  createDesktopToolCallHandler,
} from './executor/index.js';

export type {
  MachineBridgeSnapshot,
  MachineBridgeStatus,
  MachineCredentialSource,
  MachineToolCallHandler,
  MachineWebSocketLike,
};

export interface MachineBridgeClientOptions
  extends CoreMachineBridgeClientOptions {
  readonly defaultCwd?: string;
  readonly browserController?: BrowserController;
}

export function normalizeDesktopPlatform(
  raw: string = process.platform,
): DesktopPlatform {
  return normalizeCoreDesktopPlatform(raw);
}

/**
 * Thin Electron main-process wrapper over `@bots/client-core`'s
 * `MachineBridgeClient`, supplying Node host defaults (`hostname`, `platform`,
 * `arch`, and the local seven-primitive executor).
 */
export class MachineBridgeClient extends CoreMachineBridgeClient {
  constructor(options: MachineBridgeClientOptions) {
    const defaultCwd = options.defaultCwd ?? homedir();
    super({
      ...options,
      label: options.label ?? (hostname().trim() || 'Desktop Host'),
      platform: options.platform ?? normalizeDesktopPlatform(),
      arch: options.arch ?? process.arch,
      defaultCwd,
      toolHandler:
        options.toolHandler ??
        createDesktopToolCallHandler({
          defaultCwd,
          browserController: options.browserController,
        }),
    });
  }
}
