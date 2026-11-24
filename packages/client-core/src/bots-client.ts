import type {
  BotDto,
  LoginRequest,
  RegisterRequest,
  ThreadDto,
  UserDto,
} from '@bots/protocol';
import { AuthClient, ClientApiError } from './auth-client.js';
import {
  createBrowserPlatformBridge,
  type PlatformBridge,
} from './platform-bridge.js';
import { WsClient, type WsConnectionStatus } from './ws-client.js';

export type AuthStatus = 'unknown' | 'authenticated' | 'unauthenticated';

export interface ClientState {
  authStatus: AuthStatus;
  user: UserDto | null;
  wsStatus: WsConnectionStatus;
  bots: BotDto[];
  selectedBotId: string | null;
  threadsByBotId: Record<string, ThreadDto[]>;
  selectedThreadId: string | null;
  isLoadingAuth: boolean;
  isLoadingWorkspace: boolean;
  authError: string | null;
  devLoginEnabled: boolean;
}

export interface BotsClientOptions {
  baseUrl: string;
  wsUrl: string;
  bridge?: PlatformBridge;
  heartbeatIntervalMs?: number;
  requestTimeoutMs?: number;
  baseReconnectDelayMs?: number;
}

const INITIAL_STATE: ClientState = {
  authStatus: 'unknown',
  user: null,
  wsStatus: 'disconnected',
  bots: [],
  selectedBotId: null,
  threadsByBotId: {},
  selectedThreadId: null,
  isLoadingAuth: false,
  isLoadingWorkspace: false,
  authError: null,
  devLoginEnabled: false,
};

export class BotsClient {
  private readonly auth: AuthClient;
  readonly ws: WsClient;
  private state: ClientState = INITIAL_STATE;
  private readonly listeners = new Set<(state: ClientState) => void>();
  private readonly unsubscribers: Array<() => void> = [];

  constructor(options: BotsClientOptions) {
    const bridge = options.bridge ?? createBrowserPlatformBridge();
    this.auth = new AuthClient(options.baseUrl, bridge);
    this.ws = new WsClient({
      wsUrl: options.wsUrl,
      bridge,
      getTicket: async () => {
        const res = await this.auth.issueWsTicket();
        return res.ticket;
      },
      heartbeatIntervalMs: options.heartbeatIntervalMs,
      requestTimeoutMs: options.requestTimeoutMs,
      baseReconnectDelayMs: options.baseReconnectDelayMs,
    });

    this.unsubscribers.push(
      this.ws.onStatusChange((wsStatus) => {
        this.updateState({ wsStatus });
      }),
      this.ws.onEvent('bots.updated', (payload) => {
        this.applyBotsList(payload.bots);
      }),
      this.ws.onEvent('threads.updated', (payload) => {
        this.updateState({
          threadsByBotId: {
            ...this.state.threadsByBotId,
            [payload.botId]: payload.threads,
          },
        });
      }),
      this.ws.onEvent('session.revoked', () => {
        this.clearSessionState();
      }),
    );
  }

  getState(): ClientState {
    return this.state;
  }

  subscribe(listener: (state: ClientState) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  async initialize(): Promise<void> {
    this.updateState({ isLoadingAuth: true, authError: null });
    try {
      const health = await this.auth.health().catch(() => null);
      if (health) {
        this.updateState({ devLoginEnabled: health.devLoginEnabled });
      }

      const { user } = await this.auth.me();
      await this.enterAuthenticatedWorkspace(user);
    } catch (err) {
      if (err instanceof ClientApiError && err.status === 401) {
        this.updateState({
          authStatus: 'unauthenticated',
          user: null,
          isLoadingAuth: false,
        });
        return;
      }
      this.updateState({
        authStatus: 'unauthenticated',
        user: null,
        isLoadingAuth: false,
      });
    }
  }

  async register(input: RegisterRequest): Promise<void> {
    this.updateState({ isLoadingAuth: true, authError: null });
    try {
      const { user } = await this.auth.register(input);
      await this.enterAuthenticatedWorkspace(user);
    } catch (err) {
      this.updateState({
        isLoadingAuth: false,
        authError: err instanceof Error ? err.message : 'Registration failed',
      });
      throw err;
    }
  }

  async login(input: LoginRequest): Promise<void> {
    this.updateState({ isLoadingAuth: true, authError: null });
    try {
      const { user } = await this.auth.login(input);
      await this.enterAuthenticatedWorkspace(user);
    } catch (err) {
      this.updateState({
        isLoadingAuth: false,
        authError: err instanceof Error ? err.message : 'Login failed',
      });
      throw err;
    }
  }

  async devQuickLogin(): Promise<void> {
    this.updateState({ isLoadingAuth: true, authError: null });
    try {
      const { user } = await this.auth.devLogin();
      await this.enterAuthenticatedWorkspace(user);
    } catch (err) {
      this.updateState({
        isLoadingAuth: false,
        authError: err instanceof Error ? err.message : 'Dev login failed',
      });
      throw err;
    }
  }

  async logout(): Promise<void> {
    try {
      await this.auth.logout();
    } finally {
      this.ws.disconnect('User logged out');
      this.clearSessionState();
    }
  }

  async refreshBots(): Promise<void> {
    const { bots } = await this.ws.call('bots.list', {});
    this.applyBotsList(bots);

    const activeBotId = this.state.selectedBotId;
    if (activeBotId) {
      await this.loadThreadsForBot(activeBotId);
    }
  }

  async selectBot(botId: string): Promise<void> {
    if (this.state.selectedBotId === botId) {
      return;
    }
    const existingThreads = this.state.threadsByBotId[botId];
    this.updateState({
      selectedBotId: botId,
      selectedThreadId: existingThreads?.[0]?.id ?? null,
    });

    if (!existingThreads) {
      await this.loadThreadsForBot(botId);
    }
  }

  selectThread(threadId: string): void {
    this.updateState({ selectedThreadId: threadId });
  }

  clearAuthError(): void {
    if (this.state.authError !== null) {
      this.updateState({ authError: null });
    }
  }

  dispose(): void {
    for (const unsub of this.unsubscribers) {
      unsub();
    }
    this.unsubscribers.length = 0;
    this.ws.disconnect('Client disposed');
    this.listeners.clear();
  }

  private async enterAuthenticatedWorkspace(user: UserDto): Promise<void> {
    this.updateState({
      authStatus: 'authenticated',
      user,
      isLoadingAuth: false,
      isLoadingWorkspace: true,
      authError: null,
    });

    try {
      await this.ws.connect();
      await this.refreshBots();
    } finally {
      this.updateState({ isLoadingWorkspace: false });
    }
  }

  private async loadThreadsForBot(botId: string): Promise<void> {
    const { threads } = await this.ws.call('threads.list', { botId });
    const currentSelected =
      this.state.selectedBotId === botId
        ? threads.some((t) => t.id === this.state.selectedThreadId)
          ? this.state.selectedThreadId
          : (threads[0]?.id ?? null)
        : this.state.selectedThreadId;

    this.updateState({
      threadsByBotId: {
        ...this.state.threadsByBotId,
        [botId]: threads,
      },
      selectedThreadId: currentSelected,
    });
  }

  private applyBotsList(bots: BotDto[]): void {
    const currentSelected = this.state.selectedBotId;
    const stillExists =
      currentSelected !== null && bots.some((b) => b.id === currentSelected);
    const nextSelectedBotId = stillExists
      ? currentSelected
      : (bots.find((b) => b.isDefault)?.id ?? bots[0]?.id ?? null);

    this.updateState({
      bots,
      selectedBotId: nextSelectedBotId,
    });
  }

  private clearSessionState(): void {
    this.updateState({
      authStatus: 'unauthenticated',
      user: null,
      wsStatus: 'disconnected',
      bots: [],
      selectedBotId: null,
      threadsByBotId: {},
      selectedThreadId: null,
      isLoadingAuth: false,
      isLoadingWorkspace: false,
      authError: null,
    });
  }

  private updateState(patch: Partial<ClientState>): void {
    this.state = {
      ...this.state,
      ...patch,
    };
    for (const listener of this.listeners) {
      listener(this.state);
    }
  }
}

export function createBotsClient(options: BotsClientOptions): BotsClient {
  return new BotsClient(options);
}
