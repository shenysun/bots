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
  type DesktopTrashItemFn,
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
  readonly trashItem?: DesktopTrashItemFn;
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
    const capabilities =
      options.capabilities ??
      (options.toolHandler ? undefined : ['delete_path']);
    super({
      ...options,
      label: options.label ?? (hostname().trim() || 'Desktop Host'),
      platform: options.platform ?? normalizeDesktopPlatform(),
      arch: options.arch ?? process.arch,
      defaultCwd,
      ...(capabilities !== undefined ? { capabilities } : {}),
      toolHandler:
        options.toolHandler ??
        createDesktopToolCallHandler({
          defaultCwd,
          browserController: options.browserController,
          trashItem: options.trashItem,
        }),
    });
  }
}
