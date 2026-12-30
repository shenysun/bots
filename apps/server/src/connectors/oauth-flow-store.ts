import type {
  AuthorizationServerMetadata,
  OAuthClientInformationMixed,
  OAuthProtectedResourceMetadata,
} from '@modelcontextprotocol/sdk/shared/auth.js';
import type { OAuthClientSource } from './oauth-helpers.js';

export const DEFAULT_OAUTH_FLOW_TTL_MS = 10 * 60 * 1000;

export interface PendingOAuthFlow {
  readonly state: string;
  readonly userId: string;
  readonly connectorId: string;
  readonly connectorName: string;
  readonly codeVerifier: string;
  readonly redirectUri: string;
  readonly authorizationServerUrl: string;
  readonly authorizationServerMetadata?: AuthorizationServerMetadata;
  readonly resourceMetadata?: OAuthProtectedResourceMetadata;
  readonly oauthClientSource: OAuthClientSource;
  readonly requestedScope?: string;
  readonly clientInformation: OAuthClientInformationMixed;
  readonly resourceUrl?: string;
  readonly startedEpoch?: number;
  readonly mountBotId?: string;
  readonly sessionId?: string;
  readonly userMessageSeq?: number;
  readonly expiresAt: number;
}

/**
 * One-time, short-lived store for in-flight OAuth 2.1 authorization flows.
 * shortcut: in-memory pending OAuth state; upgrade to shared store (Redis/MySQL) when running multiple server replicas.
 */
export class PendingOAuthFlowStore {
  private readonly flows = new Map<string, PendingOAuthFlow>();

  constructor(private readonly ttlMs = DEFAULT_OAUTH_FLOW_TTL_MS) {}

  save(flow: Omit<PendingOAuthFlow, 'expiresAt'>): PendingOAuthFlow {
    this.sweep();
    const record: PendingOAuthFlow = {
      ...flow,
      expiresAt: Date.now() + this.ttlMs,
    };
    this.flows.set(flow.state, record);
    return record;
  }

  consume(state: string): PendingOAuthFlow | null {
    this.sweep();
    const flow = this.flows.get(state);
    if (!flow) {
      return null;
    }
    this.flows.delete(state);
    if (flow.expiresAt <= Date.now()) {
      return null;
    }
    return flow;
  }

  get size(): number {
    this.sweep();
    return this.flows.size;
  }

  private sweep(): void {
    const now = Date.now();
    for (const [key, flow] of this.flows.entries()) {
      if (flow.expiresAt <= now) {
        this.flows.delete(key);
      }
    }
  }
}
