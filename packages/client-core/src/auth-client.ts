import {
  AuthSessionResponseSchema,
  HealthResponseSchema,
  HttpErrorResponseSchema,
  WsTicketResponseSchema,
  type AuthSessionResponse,
  type ErrorCode,
  type HealthResponse,
  type LoginRequest,
  type RegisterRequest,
  type WsTicketResponse,
} from '@bots/protocol';
import type { PlatformBridge } from './platform-bridge.js';

export class ClientApiError extends Error {
  readonly code: ErrorCode;
  readonly status: number;
  readonly details?: unknown;

  constructor(
    code: ErrorCode,
    message: string,
    status: number,
    details?: unknown,
  ) {
    super(message);
    this.name = 'ClientApiError';
    this.code = code;
    this.status = status;
    if (details !== undefined) {
      this.details = details;
    }
  }
}

export class AuthClient {
  private readonly baseUrl: string;
  private readonly bridge: PlatformBridge;

  constructor(baseUrl: string, bridge: PlatformBridge) {
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.bridge = bridge;
  }

  async health(): Promise<HealthResponse> {
    const data = await this.requestJson('/healthz', { method: 'GET' });
    return HealthResponseSchema.parse(data);
  }

  async register(input: RegisterRequest): Promise<AuthSessionResponse> {
    const data = await this.requestJson('/api/auth/register', {
      method: 'POST',
      body: JSON.stringify(input),
    });
    const parsed = AuthSessionResponseSchema.parse(data);
    await this.persistSessionToken(parsed.sessionToken);
    return parsed;
  }

  async login(input: LoginRequest): Promise<AuthSessionResponse> {
    const data = await this.requestJson('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify(input),
    });
    const parsed = AuthSessionResponseSchema.parse(data);
    await this.persistSessionToken(parsed.sessionToken);
    return parsed;
  }

  async devLogin(): Promise<AuthSessionResponse> {
    const data = await this.requestJson('/api/auth/dev-login', {
      method: 'POST',
      body: JSON.stringify({}),
    });
    const parsed = AuthSessionResponseSchema.parse(data);
    await this.persistSessionToken(parsed.sessionToken);
    return parsed;
  }

  async me(
    onBearerToken?: (token: string | null) => void,
  ): Promise<AuthSessionResponse> {
    const data = await this.requestJson('/api/auth/me', { method: 'GET' }, onBearerToken);
    return AuthSessionResponseSchema.parse(data);
  }

  async logout(): Promise<void> {
    try {
      await this.requestJson('/api/auth/logout', {
        method: 'POST',
        body: JSON.stringify({}),
      });
    } finally {
      await this.clearLocalSession();
    }
  }

  async clearLocalSession(): Promise<void> {
    if (this.bridge.sessionToken) {
      await this.bridge.sessionToken.clear();
    }
  }

  async issueWsTicket(): Promise<WsTicketResponse> {
    const data = await this.requestJson('/api/auth/ws-ticket', {
      method: 'POST',
      body: JSON.stringify({}),
    });
    return WsTicketResponseSchema.parse(data);
  }

  async issueMachineTicket(): Promise<WsTicketResponse> {
    const data = await this.requestJson('/api/auth/machine-ticket', {
      method: 'POST',
      body: JSON.stringify({}),
    });
    return WsTicketResponseSchema.parse(data);
  }

  private async persistSessionToken(token: string | undefined): Promise<void> {
    if (token && this.bridge.sessionToken) {
      await this.bridge.sessionToken.set(token);
    }
  }

  private async requestJson(
    path: string,
    init: RequestInit,
    onBearerToken?: (token: string | null) => void,
  ): Promise<unknown> {
    const tokenStore = this.bridge.sessionToken;
    const bearerToken = tokenStore ? await tokenStore.get() : null;
    onBearerToken?.(bearerToken);

    const headers: Record<string, string> = {
      ...(init.body ? { 'content-type': 'application/json' } : {}),
      ...(bearerToken ? { authorization: `Bearer ${bearerToken}` } : {}),
    };

    const response = await this.bridge.fetch(`${this.baseUrl}${path}`, {
      ...init,
      credentials: tokenStore ? 'omit' : 'include',
      headers: {
        ...headers,
        ...(init.headers as Record<string, string> | undefined),
      },
    });

    const text = await response.text();
    let parsed: unknown = null;
    if (text.length > 0) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = null;
      }
    }

    if (!response.ok) {
      const errResult = HttpErrorResponseSchema.safeParse(parsed);
      if (errResult.success) {
        throw new ClientApiError(
          errResult.data.error.code,
          errResult.data.error.message,
          response.status,
          errResult.data.error.details,
        );
      }
      throw new ClientApiError(
        response.status === 401 ? 'UNAUTHORIZED' : 'INTERNAL_ERROR',
        `HTTP ${response.status} error`,
        response.status,
      );
    }

    return parsed;
  }
}
