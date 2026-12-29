import { HttpErrorResponseSchema } from '@bots/protocol';
import { ClientApiError } from './auth-client.js';
import type { PlatformBridge } from './platform-bridge.js';

export async function buildRequestAuth(bridge: PlatformBridge): Promise<{
  headers: Record<string, string>;
  credentials: RequestCredentials;
}> {
  const tokenStore = bridge.sessionToken;
  const bearerToken = tokenStore ? await tokenStore.get() : null;
  return {
    headers: bearerToken ? { authorization: `Bearer ${bearerToken}` } : {},
    credentials: tokenStore ? 'omit' : 'include',
  };
}

export async function parseHttpErrorResponse(
  response: Response,
): Promise<ClientApiError> {
  const text = await response.text().catch(() => '');
  let parsed: unknown = null;
  if (text.length > 0) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = null;
    }
  }
  const errResult = HttpErrorResponseSchema.safeParse(parsed);
  if (errResult.success) {
    return new ClientApiError(
      errResult.data.error.code,
      errResult.data.error.message,
      response.status,
      errResult.data.error.details,
    );
  }
  const code =
    response.status === 401
      ? 'UNAUTHORIZED'
      : response.status === 413
        ? 'PAYLOAD_TOO_LARGE'
        : response.status === 429
          ? 'RATE_LIMITED'
          : response.status === 503
            ? 'SERVICE_UNAVAILABLE'
            : 'INTERNAL_ERROR';
  return new ClientApiError(code, `HTTP ${response.status} error`, response.status);
}
