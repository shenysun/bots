import { resolve } from 'node:path';

export const DEFAULT_DESKTOP_SERVER_URL = 'http://127.0.0.1:3000';

export const BROWSER_WINDOW_SECURITY_PREFERENCES = Object.freeze({
  contextIsolation: true,
  sandbox: true,
  nodeIntegration: false,
  webSecurity: true,
  webviewTag: false,
  allowRunningInsecureContent: false,
} as const);

export interface DesktopServerEndpoints {
  readonly serverBaseUrl: string;
  readonly serverWsUrl: string;
  readonly serverMachineWsUrl: string;
}

export function resolveDesktopServerEndpoints(
  env: Readonly<Record<string, string | undefined>> = process.env,
): DesktopServerEndpoints {
  const rawUrl = env.BOTS_SERVER_URL?.trim() || DEFAULT_DESKTOP_SERVER_URL;
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid BOTS_SERVER_URL: "${rawUrl}"`);
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(
      `Unsupported BOTS_SERVER_URL protocol "${parsed.protocol}" (expected http: or https:)`,
    );
  }

  const basePath = parsed.pathname.replace(/\/+$/, '');
  const serverBaseUrl = `${parsed.origin}${basePath}`;
  const wsProtocol = parsed.protocol === 'https:' ? 'wss:' : 'ws:';
  const serverWsUrl = `${wsProtocol}//${parsed.host}${basePath}/ws`;
  const serverMachineWsUrl = `${wsProtocol}//${parsed.host}${basePath}/ws/machine`;

  return {
    serverBaseUrl,
    serverWsUrl,
    serverMachineWsUrl,
  };
}

export function resolveRendererDevUrl(
  env: Readonly<Record<string, string | undefined>> = process.env,
): string | null {
  const raw = env.BOTS_RENDERER_DEV_URL?.trim();
  if (!raw) {
    return null;
  }

  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(`Invalid BOTS_RENDERER_DEV_URL: "${raw}"`);
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(
      `Unsupported BOTS_RENDERER_DEV_URL protocol "${parsed.protocol}"`,
    );
  }

  return parsed.toString();
}

export function resolveUserDataDirOverride(
  env: Readonly<Record<string, string | undefined>> = process.env,
): string | null {
  const raw = env.BOTS_USER_DATA_DIR?.trim();
  return raw ? resolve(raw) : null;
}

export interface UserDataPathSetter {
  setPath(name: 'userData', path: string): void;
}

export function applyUserDataDirOverride(
  appLike: UserDataPathSetter,
  env: Readonly<Record<string, string | undefined>> = process.env,
): string | null {
  const override = resolveUserDataDirOverride(env);
  if (override !== null) {
    appLike.setPath('userData', override);
  }
  return override;
}
