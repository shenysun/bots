import type {
  DesktopHostDto,
  ExecutionApprovalDecision,
  LoginRequest,
  RegisterRequest,
  ThreadDto,
  ThreadMessageDto,
  UserDto,
  WsEventMap,
  WsMethodMap,
} from '@bots/protocol';
import { AuthClient, ClientApiError } from './auth-client.js';
import {
  INITIAL_CLIENT_STATE,
  applyClientStatePatch,
  createUnauthenticatedStatePatch,
  reduceBotDeleted,
  reduceBotsList,
  reduceMachineUpserted,
  type AuthStatus,
  type BotsClientOptions,
  type ClientState,
} from './bots-client-state.js';
import {
  adoptBotThreads,
  followThreadRun,
  readThreadMessagesFromServer,
  showThreadInClient,
  type BotsClientThreadContext,
} from './bots-client-threads.js';
import { bindBotsClientWsEvents } from './bots-client-ws.js';
import {
  createBrowserPlatformBridge,
  type PlatformBridge,
} from './platform-bridge.js';
import { messagesOf, withMessages } from './run-events.js';
import { ThreadResynchronizer } from './thread-sync.js';
import { WsClient, WsRpcError, type WsConnectionStatus } from './ws-client.js';

export type { AuthStatus, BotsClientOptions, ClientState };

export class BotsClient {
  private readonly bridge: PlatformBridge;
  private readonly auth: AuthClient;
  readonly ws: WsClient;
  private readonly sync: ThreadResynchronizer;
  private state: ClientState = INITIAL_CLIENT_STATE;
  private readonly listeners = new Set<(state: ClientState) => void>();
  private readonly unsubscribers: Array<() => void> = [];
  /** Threads whose messages are complete as of this connection. */
  private readonly currentThreadIds = new Set<string>();
  private machinesLoaded = false;
  private disposed = false;

  constructor(options: BotsClientOptions) {
    const bridge = options.bridge ?? createBrowserPlatformBridge();
    this.bridge = bridge;
    this.auth = new AuthClient(options.baseUrl, bridge);
    this.ws = new WsClient({
      wsUrl: options.wsUrl,
      bridge,
      getTicket: async () => (await this.auth.issueWsTicket()).ticket,
      heartbeatIntervalMs: options.heartbeatIntervalMs,
      requestTimeoutMs: options.requestTimeoutMs,
      baseReconnectDelayMs: options.baseReconnectDelayMs,
    });
    this.sync = new ThreadResynchronizer({
      getState: () => this.state,
      isCurrent: (threadId) => this.currentThreadIds.has(threadId),
      apply: (patch) => this.updateState(patch),
      readThreadMessages: (threadId) =>
        readThreadMessagesFromServer(this.threadContext(), threadId),
      subscribe: async (threadId, cursor, take) => {
        await this.ws.call('threads.subscribe', { threadId, ...cursor }, take);
      },
    });
    this.unsubscribers.push(
      ...bindBotsClientWsEvents({
        ws: this.ws,
        sync: this.sync,
        getState: () => this.state,
        updateState: (patch) => this.updateState(patch),
        setMachinesLoaded: (loaded) => {
          this.machinesLoaded = loaded;
        },
        onWsStatus: (wsStatus) => this.applyWsStatus(wsStatus),
        onBotDeleted: (botId) => this.applyBotDeleted(botId),
        onThreadsUpdated: (payload) => this.applyThreadsUpdate(payload),
        onSessionRevoked: () => {
          void this.auth.clearLocalSession().catch(() => undefined);
          this.clearSessionState();
        },
      }),
    );
  }

  getState(): ClientState {
    return this.state;
  }

  subscribe(listener: (state: ClientState) => void): () => void {
    this.listeners.add(listener);
    listener(this.state);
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
        await this.auth.clearLocalSession().catch(() => undefined);
      }
      this.updateState({
        authStatus: 'unauthenticated',
        user: null,
        isLoadingAuth: false,
      });
    }
  }

  async register(input: RegisterRequest): Promise<void> {
    return this.runAuthAction(
      () => this.auth.register(input),
      'Registration failed',
    );
  }

  async login(input: LoginRequest): Promise<void> {
    return this.runAuthAction(() => this.auth.login(input), 'Login failed');
  }

  async devQuickLogin(): Promise<void> {
    return this.runAuthAction(() => this.auth.devLogin(), 'Dev login failed');
  }

  async logout(): Promise<void> {
    try {
      await this.auth.logout();
    } finally {
      this.ws.disconnect('User logged out');
      this.clearSessionState();
    }
  }

  /** Resets local session state on external credential invalidation without `/api/auth/logout`. */
  resetSessionState(reason = 'Session cleared'): void {
    this.ws.disconnect(reason);
    this.clearSessionState();
  }

  async refreshBots(): Promise<void> {
    const { bots } = await this.ws.call('bots.list', {});
    this.updateState(reduceBotsList(this.state, bots));
    const activeBotId = this.state.selectedBotId;
    if (activeBotId) {
      await this.loadThreadsForBot(activeBotId);
    }
  }

  async refreshMachines(): Promise<DesktopHostDto[]> {
    const { machines } = await this.ws.call('machines.list', {});
    this.machinesLoaded = true;
    this.updateState({ machines });
    return machines;
  }

  async toggleMachineRemoteUse(
    machineId: string,
    enabled: boolean,
  ): Promise<DesktopHostDto> {
    const { machine } = await this.ws.call('machines.toggleRemoteUse', {
      machineId,
      enabled,
    });
    this.machinesLoaded = true;
    this.updateState({
      machines: reduceMachineUpserted(this.state.machines, machine),
    });
    return machine;
  }

  async removeMachine(machineId: string): Promise<void> {
    await this.ws.call('machines.remove', { machineId });
    this.machinesLoaded = true;
    this.updateState({
      machines: this.state.machines.filter((m) => m.machineId !== machineId),
    });
  }

  async selectBot(botId: string): Promise<void> {
    if (this.state.selectedBotId === botId) {
      return;
    }
    const knownThreads = this.state.threadsByBotId[botId];
    const nextThreadId = knownThreads?.[0]?.id ?? null;
    this.updateState({
      selectedBotId: botId,
      selectedThreadId: nextThreadId,
    });

    if (knownThreads === undefined) {
      await this.loadThreadsForBot(botId);
    } else if (nextThreadId !== null) {
      await showThreadInClient(this.threadContext(), nextThreadId, true);
    }
  }

  async selectThread(threadId: string): Promise<void> {
    this.updateState({ selectedThreadId: threadId });
    await showThreadInClient(this.threadContext(), threadId, false);
  }

  async createThread(botId: string, title?: string): Promise<ThreadDto> {
    const { thread } = await this.ws.call('threads.create', {
      botId,
      ...(title ? { title } : {}),
    });
    const known = this.state.threadsByBotId[botId] ?? [];
    this.currentThreadIds.add(thread.id);
    const threads = known.some((t) => t.id === thread.id)
      ? known
      : [thread, ...known];
    this.updateState({
      threadsByBotId: { ...this.state.threadsByBotId, [botId]: threads },
      selectedBotId: botId,
      selectedThreadId: thread.id,
      messagesByThreadId: withMessages(
        this.state.messagesByThreadId,
        thread.id,
        messagesOf(this.state, thread.id),
      ),
    });
    return thread;
  }

  async deleteThread(threadId: string): Promise<void> {
    await this.ws.call('threads.delete', { threadId });
  }

  /** The Thread's messages, once it is known whether its run is still going. */
  async loadThreadMessages(threadId: string): Promise<ThreadMessageDto[]> {
    await this.sync.settled(threadId);
    return readThreadMessagesFromServer(this.threadContext(), threadId);
  }

  /**
   * Starts the Thread's next turn. Resending a message with the
   * `clientMessageId` of a turn still going joins that turn instead of
   * starting another.
   */
  async sendMessage(
    threadId: string,
    content: string,
    options?: { clientMessageId?: string },
  ): Promise<void> {
    const trimmed = content.trim();
    if (!trimmed) {
      return;
    }
    const clientMessageId =
      options?.clientMessageId ?? this.bridge.randomUUID();
    try {
      const result = await this.ws.call('chat.send', {
        threadId,
        content: trimmed,
        clientMessageId,
      });
      if (result.deduplicated) {
        followThreadRun(this.threadContext(), threadId);
      }
    } catch (err) {
      if (err instanceof WsRpcError && err.code === 'THREAD_BUSY') {
        this.updateState({
          chatErrorByThreadId: {
            ...this.state.chatErrorByThreadId,
            [threadId]: err.message,
          },
        });
        followThreadRun(this.threadContext(), threadId);
      }
      throw err;
    }
  }

  /** Stops the Thread's run, resolving once the server has settled it. */
  async stopRun(threadId: string): Promise<void> {
    const run = this.state.activeRunByThreadId[threadId];
    if (run === undefined) {
      return;
    }
    const result = await this.ws.call('chat.stop', {
      threadId,
      runId: run.runId,
    });
    if (!result.stopped) {
      followThreadRun(this.threadContext(), threadId);
    }
  }

  /** Resolves a pending execution approval request on a running Thread turn. */
  async resolveExecutionApproval(input: {
    threadId: string;
    runId: string;
    approvalId: string;
    decision: ExecutionApprovalDecision;
  }): Promise<WsMethodMap['chat.approval.resolve']['result']> {
    return this.ws.call('chat.approval.resolve', input);
  }

  clearAuthError(): void {
    if (this.state.authError !== null) {
      this.updateState({ authError: null });
    }
  }

  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    for (const unsub of this.unsubscribers) {
      unsub();
    }
    this.unsubscribers.length = 0;
    this.sync.reset();
    this.ws.disconnect('Client disposed');
    this.listeners.clear();
  }

  private async runAuthAction(
    action: () => Promise<{ user: UserDto }>,
    fallbackError: string,
  ): Promise<void> {
    this.updateState({ isLoadingAuth: true, authError: null });
    try {
      const { user } = await action();
      await this.enterAuthenticatedWorkspace(user);
    } catch (err) {
      this.updateState({
        isLoadingAuth: false,
        authError: err instanceof Error ? err.message : fallbackError,
      });
      throw err;
    }
  }

  private async enterAuthenticatedWorkspace(user: UserDto): Promise<void> {
    if (this.disposed) {
      return;
    }
    this.machinesLoaded = false;
    this.updateState({
      authStatus: 'authenticated',
      user,
      isLoadingAuth: false,
      isLoadingWorkspace: true,
      authError: null,
    });

    try {
      await this.ws.connect();
      if (this.disposed) {
        this.ws.disconnect('Client disposed');
        return;
      }
      await this.refreshBots();
      await this.refreshMachines().catch(() => []);
    } finally {
      if (!this.disposed) {
        this.updateState({ isLoadingWorkspace: false });
      }
    }
  }

  private applyWsStatus(wsStatus: WsConnectionStatus): void {
    if (wsStatus !== 'connected') {
      this.machinesLoaded = false;
    }
    this.updateState({ wsStatus });
    if (
      wsStatus !== 'connected' ||
      this.state.authStatus !== 'authenticated' ||
      this.state.isLoadingWorkspace
    ) {
      return;
    }
    void this.resyncAfterReconnect();
  }

  private async resyncAfterReconnect(): Promise<void> {
    this.machinesLoaded = false;
    this.currentThreadIds.clear();
    await this.sync.reconnected();
    await this.refreshBots().catch(() => undefined);
    await this.refreshMachines().catch(() => undefined);
  }

  private applyThreadsUpdate(payload: WsEventMap['threads.updated']): void {
    const toShow = adoptBotThreads(
      this.threadContext(),
      payload.botId,
      payload.threads,
    );
    if (toShow !== null) {
      void showThreadInClient(this.threadContext(), toShow, false).catch(
        () => undefined,
      );
    }
  }

  private async loadThreadsForBot(botId: string): Promise<void> {
    const { threads } = await this.ws.call('threads.list', { botId });
    const toShow = adoptBotThreads(this.threadContext(), botId, threads);
    if (toShow !== null) {
      await showThreadInClient(this.threadContext(), toShow, false).catch(
        () => undefined,
      );
    }
  }

  private applyBotDeleted(botId: string): void {
    const { patch, botIdToLoadThreads } = reduceBotDeleted(this.state, botId);
    this.updateState(patch);
    if (botIdToLoadThreads) {
      void this.loadThreadsForBot(botIdToLoadThreads).catch(() => undefined);
    }
  }

  private clearSessionState(): void {
    this.sync.reset();
    this.currentThreadIds.clear();
    this.machinesLoaded = false;
    this.updateState(createUnauthenticatedStatePatch());
  }

  private updateState(patch: Partial<ClientState>): void {
    this.state = applyClientStatePatch(this.state, patch, this.machinesLoaded);
    for (const listener of this.listeners) {
      listener(this.state);
    }
  }

  private threadContext(): BotsClientThreadContext {
    return {
      ws: this.ws,
      sync: this.sync,
      currentThreadIds: this.currentThreadIds,
      getState: () => this.state,
      updateState: (patch) => this.updateState(patch),
    };
  }
}

export function createBotsClient(options: BotsClientOptions): BotsClient {
  return new BotsClient(options);
}
