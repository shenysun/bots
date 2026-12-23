import { isPrivateOrLoopbackHost } from '../connectors/validation.js';

export const MAX_PUSH_ENDPOINT_LENGTH = 2048;

export class PushEndpointValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PushEndpointValidationError';
  }
}

/**
 * Validates and normalizes a Web Push subscription endpoint.
 * Requires HTTPS, rejects embedded credentials, and blocks private/loopback SSRF hosts.
 */
export function validatePushEndpoint(rawEndpoint: string): string {
  const trimmed = rawEndpoint.trim();
  if (!trimmed || trimmed.length > MAX_PUSH_ENDPOINT_LENGTH) {
    throw new PushEndpointValidationError('Invalid push endpoint URL');
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new PushEndpointValidationError('Invalid push endpoint URL');
  }

  if (parsed.protocol !== 'https:') {
    throw new PushEndpointValidationError('Push endpoint must use HTTPS');
  }

  if (parsed.username || parsed.password) {
    throw new PushEndpointValidationError(
      'Push endpoint must not embed credentials',
    );
  }

  if (isPrivateOrLoopbackHost(parsed.hostname)) {
    throw new PushEndpointValidationError(
      'Private or loopback push endpoints are not allowed',
    );
  }

  const normalized = parsed.toString();
  if (normalized.length > MAX_PUSH_ENDPOINT_LENGTH) {
    throw new PushEndpointValidationError('Push endpoint URL is too long');
  }

  return normalized;
}
