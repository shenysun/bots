import { isTrustedRendererUrl } from './ipc-handlers.js';

export interface PermissionRequestDetailsLike {
  readonly isMainFrame?: boolean;
  readonly mediaTypes?: readonly string[];
  readonly requestingUrl?: string;
}

export interface PermissionWebContentsLike {
  getURL(): string;
}

export interface DesktopPermissionHandlerOptions {
  readonly trustedRendererFileUrl: string;
  readonly allowedDevOrigin: string | null;
}

export function createDesktopPermissionRequestHandler(
  options: DesktopPermissionHandlerOptions,
) {
  return (
    webContents: PermissionWebContentsLike | null,
    permission: string,
    callback: (granted: boolean) => void,
    details?: PermissionRequestDetailsLike,
  ): void => {
    if (permission !== 'media' || details?.isMainFrame === false) {
      callback(false);
      return;
    }
    const requestingUrl = details?.requestingUrl ?? webContents?.getURL();
    if (
      !isTrustedRendererUrl(
        requestingUrl,
        options.trustedRendererFileUrl,
        options.allowedDevOrigin,
      )
    ) {
      callback(false);
      return;
    }
    const mediaTypes = details?.mediaTypes;
    if (
      !mediaTypes ||
      mediaTypes.length === 0 ||
      !mediaTypes.every((type) => type === 'audio')
    ) {
      callback(false);
      return;
    }
    callback(true);
  };
}
