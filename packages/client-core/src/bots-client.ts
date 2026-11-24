import type {
  BotDto,
  LoginRequest,
  RegisterRequest,
  ThreadDto,
  ThreadMessageDto,
  ToolCallProjection,
  UserDto,
} from '@bots/protocol';
import { AuthClient, ClientApiError } from './auth-client.js';
import {
  DEFAULT_EXECUTION_TARGET_STATUS,
  INITIAL_CLIENT_STATE,
  type ActiveThreadRun,
  type AuthStatus,
  type BotsClientOptions,
  type ClientState,
} from './bots-client-state.js';
import {
  createBrowserPlatformBridge,
  type PlatformBridge,
} from './platform-bridge.js';
import { WsClient } from './ws-client.js';

export type { ActiveThreadRun, AuthStatus, BotsClientOptions, ClientState };

export class BotsClient {
  private readonly auth: AuthClient;
  readonly ws: WsClient;
  private state: ClientState = INITIAL_CLIENT_STATE;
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
      this.ws.onEvent('connection.ready', (payload) => {
        if (payload.executionTargetStatus) {
          this.updateState({
            executionTargetStatus: payload.executionTargetStatus,
          });
        }
      }),
      this.ws.onEvent('execution.target.updated', (payload) => {
        this.updateState({
          executionTargetStatus: payload.status,
        });
      }),
      this.ws.onEvent('bots.created', (payload) => {
        const exists = this.state.bots.some((b) => b.id === payload.bot.id);
        const nextBots = exists
          ? this.state.bots.map((b) =>
              b.id === payload.bot.id ? payload.bot : b,
            )
          : [...this.state.bots, payload.bot];
        const existingThreads =
          this.state.threadsByBotId[payload.bot.id] ?? [];
        const hasInitialThread = existingThreads.some(
          (t) => t.id === payload.initialThread.id,
        );
        this.updateState({
          bots: nextBots,
          threadsByBotId: {
            ...this.state.threadsByBotId,
            [payload.bot.id]: hasInitialThread
              ? existingThreads
              : [payload.initialThread, ...existingThreads],
          },
        });
      }),
      this.ws.onEvent('bots.updated', (payload) => {
        this.applyBotsList(payload.bots);
      }),
      this.ws.onEvent('bots.deleted', (payload) => {
        this.applyBotDeleted(payload.botId);
      }),
      this.ws.onEvent('threads.updated', (payload) => {
        const nextSelectedThreadId =
          this.state.selectedBotId === payload.botId &&
          this.state.selectedThreadId !== null &&
          !payload.threads.some((t) => t.id === this.state.selectedThreadId)
            ? (payload.threads[0]?.id ?? null)
            : this.state.selectedThreadId;
        this.updateState({
          threadsByBotId: {
            ...this.state.threadsByBotId,
            [payload.botId]: payload.threads,
          },
          selectedThreadId: nextSelectedThreadId,
        });
      }),
      this.ws.onEvent('chat.run.started', (payload) => {
        const existing = this.state.messagesByThreadId[payload.threadId] ?? [];
        const alreadyHas = existing.some((m) => m.id === payload.userMessage.id);
        this.updateState({
          messagesByThreadId: {
            ...this.state.messagesByThreadId,
            [payload.threadId]: alreadyHas
              ? existing
              : [...existing, payload.userMessage],
          },
          activeRunByThreadId: {
            ...this.state.activeRunByThreadId,
            [payload.threadId]: {
              runId: payload.runId,
              status: 'thinking',
              thinking: '',
              content: '',
              toolCalls: [],
            },
          },
          chatErrorByThreadId: {
            ...this.state.chatErrorByThreadId,
            [payload.threadId]: null,
          },
        });
      }),
      this.ws.onEvent('chat.thinking.delta', (payload) => {
        const current = this.state.activeRunByThreadId[payload.threadId];
        if (!current || current.runId !== payload.runId) return;
        this.updateState({
          activeRunByThreadId: {
            ...this.state.activeRunByThreadId,
            [payload.threadId]: {
              ...current,
              status: 'thinking',
              thinking: current.thinking + payload.delta,
            },
          },
        });
      }),
      this.ws.onEvent('chat.text.delta', (payload) => {
        const current = this.state.activeRunByThreadId[payload.threadId];
        if (!current || current.runId !== payload.runId) return;
        this.updateState({
          activeRunByThreadId: {
            ...this.state.activeRunByThreadId,
            [payload.threadId]: {
              ...current,
              status: 'streaming',
              content: current.content + payload.delta,
            },
          },
        });
      }),
      this.ws.onEvent('chat.tool.started', (payload) => {
        const current = this.state.activeRunByThreadId[payload.threadId];
        if (!current || current.runId !== payload.runId) return;
        const nextTool: ToolCallProjection = {
          id: payload.toolCallId,
          name: payload.name,
          status: 'running',
          summary: payload.summary,
          ...(payload.input !== undefined ? { input: payload.input } : {}),
        };
        this.updateState({
          activeRunByThreadId: {
            ...this.state.activeRunByThreadId,
            [payload.threadId]: {
              ...current,
              toolCalls: [...current.toolCalls, nextTool],
            },
          },
        });
      }),
      this.ws.onEvent('chat.tool.completed', (payload) => {
        const current = this.state.activeRunByThreadId[payload.threadId];
        if (!current || current.runId !== payload.runId) return;
        const nextToolCalls = current.toolCalls.map((tc) =>
          tc.id === payload.toolCallId
            ? {
                ...tc,
                status: (payload.isError ? 'error' : 'completed') as
                  | 'error'
                  | 'completed',
                summary: payload.summary,
                ...(payload.output !== undefined
                  ? { output: payload.output }
                  : {}),
                ...(payload.isError !== undefined
                  ? { isError: payload.isError }
                  : {}),
              }
            : tc,
        );
        this.updateState({
          activeRunByThreadId: {
            ...this.state.activeRunByThreadId,
            [payload.threadId]: {
              ...current,
              toolCalls: nextToolCalls,
            },
          },
        });
      }),
      this.ws.onEvent('chat.run.completed', (payload) => {
        const existing = this.state.messagesByThreadId[payload.threadId] ?? [];
        const { [payload.threadId]: _removed, ...restActiveRuns } =
          this.state.activeRunByThreadId;
        this.updateState({
          messagesByThreadId: {
            ...this.state.messagesByThreadId,
            [payload.threadId]: [...existing, payload.message],
          },
          activeRunByThreadId: restActiveRuns,
        });
      }),
      this.ws.onEvent('chat.run.failed', (payload) => {
        const { [payload.threadId]: _removed, ...restActiveRuns } =
          this.state.activeRunByThreadId;
        this.updateState({
          activeRunByThreadId: restActiveRuns,
          chatErrorByThreadId: {
            ...this.state.chatErrorByThreadId,
            [payload.threadId]: payload.error.message,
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
    const nextThreadId = existingThreads?.[0]?.id ?? null;
    this.updateState({
      selectedBotId: botId,
      selectedThreadId: nextThreadId,
    });

    if (!existingThreads) {
      await this.loadThreadsForBot(botId);
    } else if (nextThreadId) {
      await this.loadThreadMessages(nextThreadId);
    }
  }

  async selectThread(threadId: string): Promise<void> {
    this.updateState({ selectedThreadId: threadId });
    if (!this.state.messagesByThreadId[threadId]) {
      await this.loadThreadMessages(threadId);
    }
  }

  async createThread(botId: string, title?: string): Promise<ThreadDto> {
    const { thread } = await this.ws.call('threads.create', {
      botId,
      ...(title ? { title } : {}),
    });
    const existing = this.state.threadsByBotId[botId] ?? [];
    const nextThreads = existing.some((t) => t.id === thread.id)
      ? existing
      : [thread, ...existing];
    this.updateState({
      threadsByBotId: {
        ...this.state.threadsByBotId,
        [botId]: nextThreads,
      },
      selectedBotId: botId,
      selectedThreadId: thread.id,
      messagesByThreadId: {
        ...this.state.messagesByThreadId,
        [thread.id]: this.state.messagesByThreadId[thread.id] ?? [],
      },
    });
    return thread;
  }

  async deleteThread(threadId: string): Promise<void> {
    const { botId } = await this.ws.call('threads.delete', { threadId });
    const existing = this.state.threadsByBotId[botId] ?? [];
    const nextThreads = existing.filter((t) => t.id !== threadId);
    const { [threadId]: _removedMsgs, ...restMessages } =
      this.state.messagesByThreadId;
    const { [threadId]: _removedRun, ...restRuns } =
      this.state.activeRunByThreadId;

    const nextSelectedThreadId =
      this.state.selectedThreadId === threadId
        ? (nextThreads[0]?.id ?? null)
        : this.state.selectedThreadId;

    this.updateState({
      threadsByBotId: {
        ...this.state.threadsByBotId,
        [botId]: nextThreads,
      },
      selectedThreadId: nextSelectedThreadId,
      messagesByThreadId: restMessages,
      activeRunByThreadId: restRuns,
    });

    if (nextSelectedThreadId && !this.state.messagesByThreadId[nextSelectedThreadId]) {
      await this.loadThreadMessages(nextSelectedThreadId);
    }
  }

  async loadThreadMessages(threadId: string): Promise<ThreadMessageDto[]> {
    const { messages } = await this.ws.call('threads.messages.list', {
      threadId,
    });
    this.updateState({
      messagesByThreadId: {
        ...this.state.messagesByThreadId,
        [threadId]: messages,
      },
    });
    return messages;
  }

  async sendMessage(threadId: string, content: string): Promise<void> {
    const trimmed = content.trim();
    if (!trimmed) {
      return;
    }
    await this.ws.call('chat.send', {
      threadId,
      content: trimmed,
    });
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

    if (currentSelected && !this.state.messagesByThreadId[currentSelected]) {
      await this.loadThreadMessages(currentSelected).catch(() => undefined);
    }
  }

  private applyBotDeleted(botId: string): void {
    const nextBots = this.state.bots.filter((b) => b.id !== botId);
    const { [botId]: _removedThreads, ...restThreadsByBot } =
      this.state.threadsByBotId;
    const wasSelected = this.state.selectedBotId === botId;
    const nextSelectedBotId = wasSelected
      ? (nextBots.find((b) => b.isDefault)?.id ?? nextBots[0]?.id ?? null)
      : this.state.selectedBotId;
    const nextThreads = nextSelectedBotId
      ? (restThreadsByBot[nextSelectedBotId] ?? [])
      : [];
    const nextSelectedThreadId = wasSelected
      ? (nextThreads[0]?.id ?? null)
      : this.state.selectedThreadId;

    this.updateState({
      bots: nextBots,
      threadsByBotId: restThreadsByBot,
      selectedBotId: nextSelectedBotId,
      selectedThreadId: nextSelectedThreadId,
    });

    if (wasSelected && nextSelectedBotId && !restThreadsByBot[nextSelectedBotId]) {
      void this.loadThreadsForBot(nextSelectedBotId).catch(() => undefined);
    }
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
      messagesByThreadId: {},
      activeRunByThreadId: {},
      chatErrorByThreadId: {},
      isLoadingAuth: false,
      isLoadingWorkspace: false,
      authError: null,
      executionTargetStatus: DEFAULT_EXECUTION_TARGET_STATUS,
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
