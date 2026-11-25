import type {
  BotDto,
  ChatRunEventName,
  DesktopHostDto,
  LoginRequest,
  RegisterRequest,
  ThreadDto,
  ThreadMessageDto,
  UserDto,
  WsEventMap,
} from '@bots/protocol';
import { AuthClient, ClientApiError } from './auth-client.js';
import {
  INITIAL_CLIENT_STATE,
  applyClientStatePatch,
  createUnauthenticatedStatePatch,
  nextThreadIdOf,
  reduceBotCreated,
  reduceBotDeleted,
  reduceBotsList,
  reduceConnectionReadyExecution,
  reduceExecutionTargetUpdated,
  reduceMachineUpserted,
  type AuthStatus,
  type BotsClientOptions,
  type ClientState,
} from './bots-client-state.js';
import {
  createBrowserPlatformBridge,
  type PlatformBridge,
} from './platform-bridge.js';
import {
  appendOnce,
  messagesOf,
  omitKeys,
  runCancelled,
  runCompleted,
  runFailed,
  runStarted,
  textDelta,
  thinkingDelta,
  toolCompleted,
  toolStarted,
  withMessages,
  type RunReducer,
} from './run-events.js';
import { ThreadResynchronizer, type RunCursor } from './thread-sync.js';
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
      getTicket: async () => {
        const res = await this.auth.issueWsTicket();
        return res.ticket;
      },
      heartbeatIntervalMs: options.heartbeatIntervalMs,
      requestTimeoutMs: options.requestTimeoutMs,
      baseReconnectDelayMs: options.baseReconnectDelayMs,
    });
    this.sync = new ThreadResynchronizer({
      getState: () => this.state,
      isCurrent: (threadId) => this.currentThreadIds.has(threadId),
      apply: (patch) => this.updateState(patch),
      readThreadMessages: (threadId) => this.readThreadMessages(threadId),
      subscribe: async (threadId, cursor, take) => {
        await this.ws.call('threads.subscribe', { threadId, ...cursor }, take);
      },
    });

    this.unsubscribers.push(
      this.ws.onStatusChange((wsStatus) => this.applyWsStatus(wsStatus)),
      this.ws.onEvent('connection.ready', (payload) => {
        const patch = reduceConnectionReadyExecution(this.state, payload);
        if (patch) {
          this.updateState(patch);
        }
      }),
      this.ws.onEvent('execution.target.updated', (payload) => {
        this.updateState(reduceExecutionTargetUpdated(this.state, payload));
      }),
      this.ws.onEvent('machines.updated', (payload) => {
        this.machinesLoaded = true;
        this.updateState({
          machines: payload.machines,
        });
      }),
      this.ws.onEvent('bots.created', (payload) => {
        this.updateState(reduceBotCreated(this.state, payload));
      }),
      this.ws.onEvent('bots.updated', ({ bots }) => {
        this.updateState(reduceBotsList(this.state, bots));
      }),
      this.ws.onEvent('bots.deleted', (payload) => {
        this.applyBotDeleted(payload.botId);
      }),
      this.ws.onEvent('threads.updated', (payload) => {
        this.applyThreadsUpdate(payload);
      }),
      this.listenRunEvent('chat.run.started', runStarted),
      this.listenRunEvent('chat.thinking.delta', thinkingDelta),
      this.listenRunEvent('chat.text.delta', textDelta),
      this.listenRunEvent('chat.tool.started', toolStarted),
      this.listenRunEvent('chat.tool.completed', toolCompleted),
      this.listenRunEvent('chat.run.completed', runCompleted),
      this.listenRunEvent('chat.run.cancelled', runCancelled),
      this.listenRunEvent('chat.run.failed', runFailed),
      this.ws.onEvent('session.revoked', () => {
        void this.auth.clearLocalSession().catch(() => undefined);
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
        await this.auth.clearLocalSession().catch(() => undefined);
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
      await this.showThread(nextThreadId, true);
    }
  }

  async selectThread(threadId: string): Promise<void> {
    this.updateState({ selectedThreadId: threadId });
    await this.showThread(threadId, false);
  }

  async createThread(botId: string, title?: string): Promise<ThreadDto> {
    const { thread } = await this.ws.call('threads.create', {
      botId,
      ...(title ? { title } : {}),
    });
    const known = this.state.threadsByBotId[botId] ?? [];
    // A new Thread has no messages, so there are none left unread.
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
    // The `threads.updated` event sent ahead of the response has already taken
    // the Thread away, and moved the selection on if it was the one on screen.
    await this.ws.call('threads.delete', { threadId });
  }

  /** The Thread's messages, once it is known whether its run is still going. */
  async loadThreadMessages(threadId: string): Promise<ThreadMessageDto[]> {
    await this.sync.settled(threadId);
    return this.readThreadMessages(threadId);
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
        // The turn is already under way: its run is joined, not begun again.
        this.followThread(threadId);
      }
    } catch (err) {
      if (err instanceof WsRpcError && err.code === 'THREAD_BUSY') {
        // A turn is going that nothing here is streaming: join it, so that it
        // can be followed and stopped.
        this.updateState({
          chatErrorByThreadId: {
            ...this.state.chatErrorByThreadId,
            [threadId]: err.message,
          },
        });
        this.followThread(threadId);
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
    // The run followed here was not the one stopped: ask what became of it.
    if (!result.stopped) {
      this.followThread(threadId);
    }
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

  private async enterAuthenticatedWorkspace(user: UserDto): Promise<void> {
    if (this.disposed) {
      return;
    }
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

  /** Folds one run event into the state, then does what it left undone. */
  private listenRunEvent<E extends ChatRunEventName>(
    event: E,
    reduce: RunReducer<E>,
  ): () => void {
    return this.ws.onEvent(event, (payload, frame) => {
      const { state, followUp } = reduce(this.state, payload, frame.seq);
      if (state !== null) {
        this.updateState(state);
      }
      if (followUp !== null) {
        this.sync.follow(followUp);
      }
    });
  }

  private applyWsStatus(wsStatus: WsConnectionStatus): void {
    this.updateState({ wsStatus });
    // Signing in loads the workspace itself once its connection is up.
    if (
      wsStatus !== 'connected' ||
      this.state.authStatus !== 'authenticated' ||
      this.state.isLoadingWorkspace
    ) {
      return;
    }
    void this.resyncAfterReconnect();
  }

  /**
   * Rereads what may have changed while the connection was down. Every Thread
   * read earlier is stale from here on: those with a run being followed, and
   * the one on screen, are caught up now from their last event, and the Bots
   * and their Threads are listed again.
   */
  private async resyncAfterReconnect(): Promise<void> {
    this.currentThreadIds.clear();
    await this.sync.reconnected();
    await this.refreshBots().catch(() => undefined);
    await this.refreshMachines().catch(() => undefined);
  }

  private applyThreadsUpdate(payload: WsEventMap['threads.updated']): void {
    const toShow = this.adoptThreads(payload.botId, payload.threads);
    if (toShow !== null) {
      void this.showThread(toShow, false).catch(() => undefined);
    }
  }

  /**
   * Takes a Bot's Threads as they now are. A Thread that is gone takes its
   * messages and run with it. Returns the Thread whose messages are to be read:
   * the one the selection moved to, or the selected one once it is no longer
   * current; `null` when none.
   */
  private adoptThreads(botId: string, threads: ThreadDto[]): string | null {
    const previousSelected = this.state.selectedThreadId;
    const known = this.state.threadsByBotId[botId] ?? [];
    const gone = known
      .filter((t) => !threads.some((n) => n.id === t.id))
      .map((t) => t.id);
    const selectedThreadId = nextThreadIdOf(this.state, botId, threads);
    this.updateState({
      threadsByBotId: {
        ...this.state.threadsByBotId,
        [botId]: threads,
      },
      selectedThreadId,
      messagesByThreadId: omitKeys(this.state.messagesByThreadId, gone),
      activeRunByThreadId: omitKeys(this.state.activeRunByThreadId, gone),
      chatErrorByThreadId: omitKeys(this.state.chatErrorByThreadId, gone),
    });
    for (const threadId of gone) {
      this.currentThreadIds.delete(threadId);
      this.sync.forget(threadId);
    }
    if (
      selectedThreadId === null ||
      (selectedThreadId === previousSelected &&
        this.currentThreadIds.has(selectedThreadId))
    ) {
      return null;
    }
    return selectedThreadId;
  }

  /** Shows a Thread: reads its messages unless current, then follows it. */
  private async showThread(threadId: string, reload: boolean): Promise<void> {
    if (reload || !this.currentThreadIds.has(threadId)) {
      await this.loadThreadMessages(threadId);
    }
    this.followThread(threadId);
  }

  private async loadThreadsForBot(botId: string): Promise<void> {
    const { threads } = await this.ws.call('threads.list', { botId });
    const toShow = this.adoptThreads(botId, threads);
    if (toShow !== null) {
      await this.showThread(toShow, false).catch(() => undefined);
    }
  }

  /**
   * Reads the Thread's messages whole, and shows them: a run still going is not
   * among what is stored yet, so its prompt is put back on screen until its
   * last event lands. Resolves with what is on screen.
   */
  private async readThreadMessages(
    threadId: string,
  ): Promise<ThreadMessageDto[]> {
    // Shown as the answer is read: the server leaves a run out of the list up
    // to its last event, which may be read right after the answer.
    await this.ws.call('threads.messages.list', { threadId }, ({ messages }) =>
      this.showStoredMessages(threadId, messages),
    );
    return messagesOf(this.state, threadId);
  }

  /** Shows what the Thread stored, and the prompt of its run still going. */
  private showStoredMessages(threadId: string, messages: ThreadMessageDto[]) {
    const run = this.state.activeRunByThreadId[threadId];
    const shown =
      run === undefined ? messages : appendOnce(messages, run.prompt);
    this.currentThreadIds.add(threadId);
    this.updateState({
      messagesByThreadId: withMessages(
        this.state.messagesByThreadId,
        threadId,
        shown,
      ),
    });
  }

  /** Asks what became of the Thread's run, without holding anything up. */
  private followThread(threadId: string, cursor?: RunCursor): void {
    void this.sync.attach(threadId, cursor).catch(() => undefined);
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
}

export function createBotsClient(options: BotsClientOptions): BotsClient {
  return new BotsClient(options);
}
