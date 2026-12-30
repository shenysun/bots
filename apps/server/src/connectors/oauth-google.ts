import { registerClient } from '@modelcontextprotocol/sdk/client/auth.js';
import type {
  AuthorizationServerMetadata,
  OAuthClientInformationMixed,
  OAuthProtectedResourceMetadata,
  OAuthTokens,
} from '@modelcontextprotocol/sdk/shared/auth.js';
import type { FetchLike } from '@modelcontextprotocol/sdk/shared/transport.js';
import type { PendingOAuthFlow } from './oauth-flow-store.js';
import {
  ConnectorOAuthError,
  type OAuthClientSource,
  type StaticOAuthClientCredentials,
  type StoredConnectorOAuthState,
} from './oauth-helpers.js';
import { ConnectorValidationError } from './validation.js';

const GOOGLE_ACCOUNTS_HOST = 'accounts.google.com';

export function isGoogleAccountsUrl(rawUrl?: string): boolean {
  if (!rawUrl) return false;
  try {
    return new URL(rawUrl).hostname.toLowerCase() === GOOGLE_ACCOUNTS_HOST;
  } catch {
    return false;
  }
}

export function isGoogleAuthorizationServer(
  authorizationServerUrl?: string,
  authorizationEndpoint?: string,
): boolean {
  return (
    isGoogleAccountsUrl(authorizationServerUrl) ||
    isGoogleAccountsUrl(authorizationEndpoint)
  );
}

export function normalizeScopeString(raw?: string): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim().replace(/\s+/g, ' ');
  return trimmed.length > 0 ? trimmed : undefined;
}

export function resolveAuthorizationScope(options: {
  readonly inputScope?: string;
  readonly existingState: StoredConnectorOAuthState;
  readonly authorizationServerUrl: string;
  readonly resourceUrl?: string;
  readonly resourceMetadata?: OAuthProtectedResourceMetadata;
}): string | undefined {
  const explicit = normalizeScopeString(options.inputScope);
  if (explicit) {
    return explicit;
  }
  const priorGrant = options.existingState.grantedContext;
  const priorAuthServer =
    priorGrant?.authorizationServerUrl ??
    options.existingState.authorizationServerUrl;
  const sameAuthServer =
    !priorAuthServer || priorAuthServer === options.authorizationServerUrl;
  const priorResource =
    priorGrant?.resourceUrl ??
    options.existingState.resourceUrl ??
    options.existingState.resourceMetadata?.resource;
  const sameResource =
    !priorResource ||
    !options.resourceUrl ||
    priorResource === options.resourceUrl;
  if (sameAuthServer && sameResource) {
    const persisted = normalizeScopeString(
      priorGrant?.requestedScope ?? options.existingState.requestedScope,
    );
    if (persisted) {
      return persisted;
    }
  }
  return normalizeScopeString(
    options.resourceMetadata?.scopes_supported?.join(' '),
  );
}

export function stripServerDefaultClientSecret(
  source: OAuthClientSource | undefined,
  clientInformation: OAuthClientInformationMixed | undefined,
): OAuthClientInformationMixed | undefined {
  if (!clientInformation) return undefined;
  if (source !== 'server_default') {
    return clientInformation;
  }
  return { client_id: clientInformation.client_id };
}

export function resolveEffectiveOAuthClientInformation(options: {
  readonly source: OAuthClientSource | undefined;
  readonly storedClientInformation: OAuthClientInformationMixed | undefined;
  readonly googleWorkspaceOAuthClient?: StaticOAuthClientCredentials;
  readonly requireConfigured: boolean;
}): OAuthClientInformationMixed | undefined {
  if (options.source === 'server_default') {
    const live = options.googleWorkspaceOAuthClient;
    if (!live) {
      if (options.requireConfigured) {
        throw new ConnectorOAuthError(
          'OAUTH_CLIENT_NOT_CONFIGURED',
          '服务端已移除或未配置 Google Workspace OAuth 客户端凭据，请联系管理员重新配置或在高级设置中填写您自己的 Client ID 与 Client Secret。',
        );
      }
      return options.storedClientInformation
        ? { client_id: options.storedClientInformation.client_id }
        : undefined;
    }
    return {
      client_id: live.clientId,
      client_secret: live.clientSecret,
    };
  }
  return options.storedClientInformation;
}

export interface ResolvedStartOAuthClient {
  readonly oauthClientSource: OAuthClientSource;
  readonly clientInformation: OAuthClientInformationMixed;
  readonly persistableClientInformation: OAuthClientInformationMixed;
}

export async function resolveStartOAuthClient(options: {
  readonly inputClientId?: string;
  readonly inputClientSecret?: string;
  readonly existingState: StoredConnectorOAuthState;
  readonly authorizationServerUrl: string;
  readonly authorizationServerMetadata?: AuthorizationServerMetadata;
  readonly redirectUri: string;
  readonly scope?: string;
  readonly googleWorkspaceOAuthClient?: StaticOAuthClientCredentials;
  readonly fetchFn: FetchLike;
}): Promise<ResolvedStartOAuthClient> {
  // 1. Caller-supplied BYO credentials
  if (options.inputClientId) {
    const existingStoredSecret =
      options.existingState.oauthClientSource === 'user_provided' &&
      options.existingState.clientInformation?.client_id ===
        options.inputClientId &&
      'client_secret' in options.existingState.clientInformation
        ? options.existingState.clientInformation.client_secret
        : undefined;
    const effectiveSecret = options.inputClientSecret || existingStoredSecret;
    const clientInformation: OAuthClientInformationMixed = {
      client_id: options.inputClientId,
      ...(effectiveSecret ? { client_secret: effectiveSecret } : {}),
    };
    return {
      oauthClientSource: 'user_provided',
      clientInformation,
      persistableClientInformation: clientInformation,
    };
  }

  const sameServerAndRedirect =
    options.existingState.authorizationServerUrl ===
      options.authorizationServerUrl &&
    options.existingState.clientRedirectUri === options.redirectUri;

  // 2. Existing matching user_provided credentials
  if (
    sameServerAndRedirect &&
    options.existingState.oauthClientSource === 'user_provided' &&
    options.existingState.clientInformation
  ) {
    return {
      oauthClientSource: 'user_provided',
      clientInformation: options.existingState.clientInformation,
      persistableClientInformation: options.existingState.clientInformation,
    };
  }

  // 3. Server-configured Google Workspace OAuth client for accounts.google.com
  const isGoogle = isGoogleAuthorizationServer(
    options.authorizationServerUrl,
    options.authorizationServerMetadata?.authorization_endpoint,
  );
  if (isGoogle) {
    const serverClient = options.googleWorkspaceOAuthClient;
    if (!serverClient) {
      throw new ConnectorOAuthError(
        'OAUTH_CLIENT_NOT_CONFIGURED',
        '服务端未配置 Google Workspace OAuth 客户端，请在高级设置中填写您自己的 Google Cloud OAuth Client ID 与 Client Secret。',
      );
    }
    // Never include server client_secret in persisted DB rows or pending flows.
    const publicClientInfo: OAuthClientInformationMixed = {
      client_id: serverClient.clientId,
    };
    return {
      oauthClientSource: 'server_default',
      clientInformation: publicClientInfo,
      persistableClientInformation: publicClientInfo,
    };
  }

  // 4. Existing matching DCR (or legacy untagged) registration, else RFC 7591 DCR
  if (
    sameServerAndRedirect &&
    options.existingState.clientInformation &&
    (options.existingState.oauthClientSource === 'dcr' ||
      options.existingState.oauthClientSource === undefined)
  ) {
    return {
      oauthClientSource: 'dcr',
      clientInformation: options.existingState.clientInformation,
      persistableClientInformation: options.existingState.clientInformation,
    };
  }

  try {
    const registered = await registerClient(options.authorizationServerUrl, {
      metadata: options.authorizationServerMetadata,
      clientMetadata: {
        client_name: 'Bots',
        redirect_uris: [options.redirectUri],
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        token_endpoint_auth_method: 'none',
      },
      ...(options.scope ? { scope: options.scope } : {}),
      fetchFn: options.fetchFn,
    });
    return {
      oauthClientSource: 'dcr',
      clientInformation: registered,
      persistableClientInformation: registered,
    };
  } catch (err) {
    if (err instanceof ConnectorValidationError) {
      throw err;
    }
    throw new ConnectorOAuthError(
      'DCR_UNSUPPORTED',
      '该 MCP 服务不支持动态客户端注册（DCR），请在高级选项中填写 Client ID 或改用手动粘贴 Token 模式。',
    );
  }
}

export function applyGoogleAuthorizationParams(authorizationUrl: URL): void {
  if (isGoogleAccountsUrl(authorizationUrl.toString())) {
    authorizationUrl.searchParams.set('access_type', 'offline');
    authorizationUrl.searchParams.set('prompt', 'consent');
  }
}

const GOOGLE_SCOPE_EQUIVALENTS: Readonly<Record<string, readonly string[]>> = {
  email: ['email', 'https://www.googleapis.com/auth/userinfo.email'],
  'https://www.googleapis.com/auth/userinfo.email': [
    'email',
    'https://www.googleapis.com/auth/userinfo.email',
  ],
  profile: ['profile', 'https://www.googleapis.com/auth/userinfo.profile'],
  'https://www.googleapis.com/auth/userinfo.profile': [
    'profile',
    'https://www.googleapis.com/auth/userinfo.profile',
  ],
};

function tokenizeScopes(raw?: string): string[] {
  const normalized = normalizeScopeString(raw);
  return normalized ? normalized.split(' ') : [];
}

function normalizeScopeKey(raw?: string): string | undefined {
  const tokens = tokenizeScopes(raw);
  if (tokens.length === 0) return undefined;
  return Array.from(new Set(tokens)).sort().join(' ');
}

export function findMissingRequestedScopes(
  requestedScope?: string,
  grantedScope?: string,
): string[] {
  const requested = tokenizeScopes(requestedScope);
  if (requested.length === 0 || grantedScope === undefined) {
    return [];
  }
  const grantedSet = new Set(tokenizeScopes(grantedScope));
  return requested.filter((scope) => {
    const equivalents = GOOGLE_SCOPE_EQUIVALENTS[scope] ?? [scope];
    return !equivalents.some((candidate) => grantedSet.has(candidate));
  });
}

export type CallbackRefreshTokenResolution =
  | { readonly ok: true; readonly refreshToken?: string }
  | { readonly ok: false; readonly error: string };

export function resolveCallbackRefreshToken(options: {
  readonly isGoogle: boolean;
  readonly flow: PendingOAuthFlow;
  readonly effectiveClientId: string;
  readonly tokens: OAuthTokens;
  readonly existingState: StoredConnectorOAuthState;
}): CallbackRefreshTokenResolution {
  if (options.tokens.refresh_token) {
    return { ok: true, refreshToken: options.tokens.refresh_token };
  }
  if (!options.isGoogle) {
    return { ok: true, refreshToken: undefined };
  }

  const priorRefreshToken = options.existingState.tokens?.refresh_token;
  if (priorRefreshToken) {
    const priorGrant = options.existingState.grantedContext ?? {
      authorizationServerUrl: options.existingState.authorizationServerUrl ?? '',
      resourceUrl:
        options.existingState.resourceUrl ??
        options.existingState.resourceMetadata?.resource,
      clientId: options.existingState.clientInformation?.client_id ?? '',
      requestedScope: options.existingState.requestedScope,
    };
    const matchesPriorGrant =
      priorGrant.authorizationServerUrl ===
        options.flow.authorizationServerUrl &&
      priorGrant.resourceUrl === options.flow.resourceUrl &&
      priorGrant.clientId === options.effectiveClientId &&
      normalizeScopeKey(priorGrant.requestedScope) ===
        normalizeScopeKey(options.flow.requestedScope);

    if (matchesPriorGrant) {
      return { ok: true, refreshToken: priorRefreshToken };
    }
  }

  return {
    ok: false,
    error:
      'Google 未返回 refresh_token，无法长期保持授权连接。请前往 Google 账号第三方权限管理页（https://myaccount.google.com/permissions）撤销该应用的旧授权后，再回到 Bots 重新授权。',
  };
}
