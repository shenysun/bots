import { randomUUID } from 'node:crypto';
import type { ChatMessageDto, WsMethodMap } from '@bots/protocol';
import type { FastifyBaseLogger } from 'fastify';
import type { ConnectorOAuthService } from '../connectors/oauth-service.js';
import type { ApprovalCoordinator } from '../execution/approval-coordinator.js';
import type { CloudSandboxManager } from '../execution/cloud-sandbox-manager.js';
import type { ExecutionTargetRouter } from '../execution/execution-target-router.js';
import type { MachineRegistry } from '../ws/machine-registry.js';
import type { MemoryProvider } from '../memory/types.js';
import type { ChatRunRecord } from '../repositories/chat-runs-store.js';
import type { BotsRepository } from '../repositories/types.js';
import type { BotsSessionStore } from '../transcript/session-store.js';
import type { WsConnectionRegistry } from '../ws/connection.js';
import {
  createInitialGroupRun,
  executeGroupRelayRun,
  prepareGroupRelay,
} from './group-relay.js';
import type { GroupResponderRouter } from './group-router.js';
import { RunEventLog, type ChatRunEnvelope } from './run-buffer.js';
import {
  settleCancelledRun,
  settleCompletedRun,
  settleFailedRun,
  type RunFailure,
  type RunSettlementHost,
  type TerminalRunStatus,
} from './run-settlement.js';
import {
  EMPTY_RUN_PROJECTION,
  applyRunEvent,
  toRunEnvelope,
  type ActiveRun,
  type OpenedRun,
} from './run-state.js';
import {
  deliverRunSubscription,
  type RunDelivery,
  type RunSubscriptionSource,
} from './run-subscription.js';
import { streamRunTurn, type RunTurnDeps } from './run-turn.js';
import { SessionBusyError, SessionNotFoundError } from './session-errors.js';
import { SessionLeaseManager } from './session-leases.js';
import { deliverSettledSessionMessages } from './session-messages.js';
import { resolveSessionScope, type SessionScope } from './session-scope.js';
import { buildBotSystemPrompt } from './system-prompt.js';
import type { InferenceRunner, InferenceStreamEvent } from './types.js';
import { ChatRunSweeper } from './zombie-sweeper.js';

export { SessionBusyError, SessionNotFoundError };

type ChatSendParams = WsMethodMap['chat.send']['params'];
type ChatSendInput = ChatSendParams & { readonly userId: string };
type ChatSendResult = WsMethodMap['chat.send']['result'];
type ChatStopResult = WsMethodMap['chat.stop']['result'];
type ChatSubscribeParams = WsMethodMap['chat.subscribe']['params'];

/** Run events kept in memory for subscribers that reconnect mid-stream. */
const RUN_BUFFER_CAPACITY = 10_000;

/**
 * What a claimed run is launched with; the rest of its state is created at
 * launch.
 */
type RunSeed = Omit<
  ActiveRun,
  'userMessage' | 'controller' | 'buffer' | 'projection'
>;

interface TrackedRun {
  readonly run: ActiveRun;
  /** Settles once the run's outcome is recorded. It never rejects. */
  readonly done: Promise<void>;
  /** For group runs, message count settled before this run started. */
  readonly groupBaselineCount?: number;
}

export interface SessionOrchestratorOptions {
  repository: BotsRepository;
  sessionStore: BotsSessionStore;
  runner: InferenceRunner;
  registry: WsConnectionRegistry;
  model: string;
  logger: FastifyBaseLogger;
  /** Identity of this process, recorded as the owner of each run. */
  instanceId?: string;
  leaseTtlMs: number;
  heartbeatIntervalMs: number;
  staleThresholdMs: number;
  sweepIntervalMs: number;
  bufferRetentionMs: number;
  cloudSandboxManager?: CloudSandboxManager;
  executionTargetRouter?: ExecutionTargetRouter;
  approvalCoordinator?: ApprovalCoordinator;
  machineRegistry?: MachineRegistry;
  connectorEncryptionKey?: Buffer;
  connectorOAuthService?: ConnectorOAuthService;
  memoryProvider?: MemoryProvider;
  groupResponderRouter?: GroupResponderRouter;
}

/**
 * Runs the turns of every Session. A turn's lifecycle is decoupled from the
 * connection that asked for it: it keeps running, and keeps being buffered,
 * whether or not anyone is watching.
 */
export class SessionOrchestrator {
  private readonly instanceId: string;
  private readonly runLog = new RunEventLog(RUN_BUFFER_CAPACITY);
  private readonly activeRuns = new Map<string, TrackedRun>();
  private readonly leases: SessionLeaseManager;
  private readonly sweeper: ChatRunSweeper;
  private readonly runDeps: RunTurnDeps;
  private readonly runSource: RunSubscriptionSource;
  constructor(private readonly deps: SessionOrchestratorOptions) {
    const options = this.deps;
    this.instanceId = options.instanceId ?? randomUUID();
    this.leases = new SessionLeaseManager(options.leaseTtlMs);
    this.runDeps = {
      repository: options.repository,
      sessionStore: options.sessionStore,
      runner: options.runner,
      registry: options.registry,
      model: options.model,
      leases: this.leases,
      cloudSandboxManager: options.cloudSandboxManager,
      executionTargetRouter: options.executionTargetRouter,
      approvalCoordinator: options.approvalCoordinator,
      machineRegistry: options.machineRegistry,
      connectorEncryptionKey: options.connectorEncryptionKey,
      connectorOAuthService: options.connectorOAuthService,
      memoryProvider: options.memoryProvider,
    };
    this.runSource = {
      repository: options.repository,
      logOf: (sessionId) => this.runLog.get(sessionId),
      activeRunOf: (sessionId) => this.activeRuns.get(sessionId)?.run ?? null,
    };
    this.sweeper = new ChatRunSweeper(
      {
        repository: options.repository,
        heartbeatIntervalMs: options.heartbeatIntervalMs,
        staleThresholdMs: options.staleThresholdMs,
        sweepIntervalMs: options.sweepIntervalMs,
        logger: options.logger,
      },
      {
        activeRunIds: () => this.activeRunIds(),
        onStaleRunFailed: (record) => this.announceStaleRun(record),
        afterSweep: () =>
          this.runLog.prune(Date.now(), options.bufferRetentionMs),
      },
    );
  }

  /** Recovers the runs left by a previous process before serving traffic. */
  async start(): Promise<void> {
    await this.sweeper.start();
  }

  getActiveLeaseCount(): number {
    return this.leases.count;
  }

  hasActiveLease(sessionId: string): boolean {
    return this.leases.has(sessionId);
  }

  /**
   * Reads a Session's messages and hands them to `deliver`, or reports the
   * Session gone. A run still going is left out, as it is final only once ended.
   * Delivered in the same synchronous step as it is checked, so a list that
   * leaves a run out always goes out before that run's last event.
   */
  async deliverSessionMessages(
    sessionId: string,
    userId: string,
    deliver: (messages: ChatMessageDto[]) => void,
  ): Promise<boolean> {
    const scope = await this.resolveScope(sessionId, userId);
    if (!scope) {
      return false;
    }
    await deliverSettledSessionMessages(
      {
        repository: this.deps.repository,
        sessionStore: this.deps.sessionStore,
        runLog: this.runLog,
        activeRunOf: (id) => this.activeRuns.get(id),
      },
      sessionId,
      scope,
      deliver,
    );
    return true;
  }

  /**
   * Starts the Session's next turn. A Session runs one turn at a time: a second
   * turn is refused with `SessionBusyError` instead of being queued, unless it
   * resends the `clientMessageId` of the running turn, which is idempotent.
   */
  async startChatTurn(input: ChatSendInput): Promise<ChatSendResult> {
    const { sessionId, userId } = input;
    const scope = await this.resolveScope(sessionId, userId);
    if (!scope) {
      throw new SessionNotFoundError(sessionId);
    }

    if (scope.kind === 'group') {
      return this.startGroupChatTurn(scope, input);
    }

    const claimed = await this.claimRun(
      sessionId,
      scope.bot.id,
      userId,
      input.clientMessageId,
    );
    if (claimed.deduplicated) {
      return claimed;
    }

    this.launchRun({
      runId: claimed.runId,
      sessionId,
      userId,
      botId: scope.bot.id,
      bot: scope.bot,
      systemPrompt: buildBotSystemPrompt(scope.bot),
      prompt: input.content,
      sdkSessionId: scope.botRecord.sdkSessionId,
    });
    return claimed;
  }

  private async startGroupChatTurn(
    scope: Extract<SessionScope, { kind: 'group' }>,
    input: ChatSendInput,
  ): Promise<ChatSendResult> {
    const { sessionId, userId } = input;
    const prepared = await prepareGroupRelay({
      repository: this.deps.repository,
      group: scope.group,
      members: scope.members,
      userContent: input.content,
      mentionBotIds: input.mentionBotIds,
      mentionAll: input.mentionAll,
      router: this.deps.groupResponderRouter,
      logger: this.deps.logger,
    });
    if (!prepared) {
      throw new SessionNotFoundError(sessionId);
    }

    const claimed = await this.claimRun(
      sessionId,
      prepared.firstBot.id,
      userId,
      input.clientMessageId,
    );
    if (claimed.deduplicated) {
      return claimed;
    }

    const buffer = this.runLog.begin(sessionId, claimed.runId);
    const run = createInitialGroupRun({
      runId: claimed.runId,
      sessionId,
      userId,
      group: scope.group,
      members: scope.members,
      firstBot: prepared.firstBot,
      history: prepared.history,
      userContent: input.content,
      buffer,
    });
    const done = executeGroupRelayRun({
      group: scope.group,
      members: scope.members,
      responders: prepared.responders,
      initialHistory: prepared.history,
      initialRun: run,
      runDeps: this.runDeps,
      host: this.groupRelayHost(),
    }).catch((err: unknown) => {
      this.deps.logger.error({ err, runId: run.runId }, 'Group chat run crashed');
    });
    this.activeRuns.set(sessionId, {
      run,
      done,
      groupBaselineCount: prepared.history.length,
    });
    this.publishRunStarted(run);
    return claimed;
  }

  private async claimRun(
    sessionId: string,
    botId: string,
    userId: string,
    clientMessageId?: string,
  ): Promise<ChatSendResult> {
    const runId = randomUUID();
    const claim = await this.deps.repository.claimChatRun({
      runId,
      sessionId,
      botId,
      userId,
      clientMessageId: clientMessageId ?? null,
      ownerInstanceId: this.instanceId,
      now: new Date(),
    });
    if (claim.outcome === 'not_found') {
      throw new SessionNotFoundError(sessionId);
    }
    if (claim.outcome === 'duplicate') {
      return { runId: claim.run.id, sessionId, deduplicated: true };
    }
    if (claim.outcome === 'busy') {
      throw new SessionBusyError(sessionId, claim.run.id);
    }
    return { runId, sessionId };
  }

  /** Stops the Session's active run and resolves once its outcome is settled. */
  async stopChatRun(input: {
    userId: string;
    sessionId: string;
    runId?: string;
  }): Promise<ChatStopResult> {
    const { sessionId, userId } = input;
    const scope = await this.resolveScope(sessionId, userId);
    if (!scope) {
      throw new SessionNotFoundError(sessionId);
    }

    const tracked = this.activeRuns.get(sessionId);
    if (
      !tracked ||
      (input.runId !== undefined && input.runId !== tracked.run.runId)
    ) {
      return { sessionId, runId: null, stopped: false };
    }
    const { run, done } = tracked;
    run.controller.abort();
    await done;
    const latest = this.runLog.get(sessionId)?.latest;
    return {
      sessionId,
      runId: run.runId,
      stopped: latest?.runId === run.runId && latest.status === 'cancelled',
    };
  }

  /**
   * Attaches a connection to a Session's run stream; see
   * `deliverRunSubscription`.
   */
  async subscribeSession(
    params: ChatSubscribeParams & { readonly userId: string },
    deliver: RunDelivery,
  ): Promise<void> {
    const { sessionId } = params;
    const scope = await this.resolveScope(sessionId, params.userId);
    if (!scope) {
      throw new SessionNotFoundError(sessionId);
    }
    await deliverRunSubscription(
      this.runSource,
      sessionId,
      { runId: params.runId, afterSeq: params.afterSeq },
      deliver,
    );
  }

  /** Drops the Session's lease, stopping a run that is still going first. */
  async releaseLease(sessionId: string): Promise<void> {
    const tracked = this.activeRuns.get(sessionId);
    if (tracked) {
      tracked.run.controller.abort();
      await tracked.done;
      return;
    }
    await this.leases.drop(sessionId);
  }

  async releaseLeasesForBot(botId: string): Promise<void> {
    await this.leases.dropByBotId(botId);
  }

  async dispose(): Promise<void> {
    this.sweeper.stop();
    const tracked = [...this.activeRuns.values()];
    for (const { run } of tracked) {
      run.controller.abort();
    }
    await Promise.allSettled(tracked.map(({ done }) => done));
    await this.leases.dropAll();
  }

  private launchRun(seed: RunSeed): void {
    const buffer = this.runLog.begin(seed.sessionId, seed.runId);
    const run: ActiveRun = {
      ...seed,
      userMessage: {
        id: randomUUID(),
        role: 'user',
        content: seed.prompt,
        createdAt: new Date().toISOString(),
      },
      controller: new AbortController(),
      buffer,
      projection: EMPTY_RUN_PROJECTION,
    };
    const done = this.executeRun(run).catch((err: unknown) => {
      this.deps.logger.error({ err, runId: run.runId }, 'Chat run crashed');
    });
    // Tracked before anything is published, so a stop can reach it at once.
    this.activeRuns.set(run.sessionId, { run, done });
    this.publishRunStarted(run);
  }

  private publishRunStarted(run: ActiveRun): void {
    this.publish(run, {
      event: 'chat.run.started',
      payload: {
        sessionId: run.sessionId,
        runId: run.runId,
        botId: run.botId,
        userMessage: run.userMessage,
      },
    });
  }

  private groupRelayHost() {
    return {
      ...this.settlementHost(),
      track: (run: ActiveRun) => this.track(run),
      publish: (run: ActiveRun, envelope: ChatRunEnvelope) =>
        this.publish(run, envelope),
      publishRunEvent: (run: OpenedRun, event: InferenceStreamEvent) =>
        this.publishRunEvent(run, event),
    };
  }

  private async executeRun(run: ActiveRun): Promise<void> {
    const host = this.settlementHost();
    try {
      const result = await streamRunTurn(run, this.runDeps, {
        // Tracked as soon as it opens: from then on the transcript grows.
        onOpen: (opened) => this.track(opened),
        onEvent: (streamed, event) => this.publishRunEvent(streamed, event),
      });
      if (result.kind === 'completed') {
        await settleCompletedRun(
          host,
          result.run,
          result.message,
          result.mutatedBotIds,
        );
      } else if (result.kind === 'cancelled') {
        await settleCancelledRun(host, result.run);
      } else {
        await settleFailedRun(
          host,
          result.run,
          result.error,
          result.mutatedBotIds,
        );
      }
    } catch (err) {
      await settleFailedRun(host, run, err, new Set());
    }
  }

  private settlementHost(): RunSettlementHost {
    return {
      repository: this.deps.repository,
      sessionStore: this.deps.sessionStore,
      registry: this.deps.registry,
      logger: this.deps.logger,
      leases: this.leases,
      runLog: this.runLog,
      runDeps: this.runDeps,
      publishOutcome: (run, status, envelope) =>
        this.publishOutcome(run, status, envelope),
      finish: (run, status, failure) => this.finish(run, status, failure),
    };
  }

  private publishRunEvent(
    run: OpenedRun,
    event: InferenceStreamEvent,
  ): OpenedRun {
    const next: OpenedRun = {
      ...run,
      projection: applyRunEvent(run.projection, event),
    };
    this.track(next);
    const envelope = toRunEnvelope(event, run);
    if (envelope) {
      this.publish(next, envelope);
    }
    return next;
  }

  /** Tracks the run in its latest state, for as long as it is the Session's. */
  private track(run: ActiveRun): void {
    const tracked = this.activeRuns.get(run.sessionId);
    if (tracked?.run.runId === run.runId) {
      this.activeRuns.set(run.sessionId, {
        ...tracked,
        run,
      });
    }
  }

  /**
   * Publishes a run's terminal event and closes its log without yielding in
   * between, so a subscriber never finds a finished run still marked as live.
   */
  private publishOutcome(
    run: ActiveRun,
    status: TerminalRunStatus,
    envelope: ChatRunEnvelope,
  ): void {
    this.publish(run, envelope);
    this.runLog.finish(run.sessionId, run.runId, status, Date.now());
    // Untracked at once: from here the run's entries are history to readers,
    // and a stop finds nothing left to stop. Its record is settled next.
    this.untrack(run);
  }

  private publish(run: ActiveRun, envelope: ChatRunEnvelope): void {
    const { seq } = run.buffer.push(envelope);
    this.deps.registry.broadcastFrame(run.userId, {
      type: 'event',
      event: envelope.event,
      seq,
      payload: envelope.payload,
    });
  }

  /**
   * Records the run's end, which releases the Session's lock. It is the last
   * step of a run, so the terminal event is always out before a next run can
   * be claimed.
   */
  private async finish(
    run: ActiveRun,
    status: TerminalRunStatus,
    failure?: RunFailure,
  ): Promise<void> {
    try {
      await this.deps.repository.finishChatRun(run.runId, {
        status,
        ...failure,
      });
    } catch (err) {
      this.deps.logger.error(
        { err, runId: run.runId },
        'Failed to record the end of a chat run; ' +
          'the stale-run sweeper will close it',
      );
    } finally {
      this.untrack(run);
    }
  }

  private untrack(run: ActiveRun): void {
    if (this.activeRuns.get(run.sessionId)?.run.runId === run.runId) {
      this.activeRuns.delete(run.sessionId);
    }
  }

  private resolveScope(
    sessionId: string,
    userId: string,
  ): Promise<SessionScope | null> {
    return resolveSessionScope(this.deps.repository, sessionId, userId);
  }

  private activeRunIds(): string[] {
    return [...this.activeRuns.values()].map(({ run }) => run.runId);
  }

  private announceStaleRun(record: ChatRunRecord): void {
    this.deps.registry.broadcastToUser(record.userId, 'chat.run.failed', {
      sessionId: record.sessionId,
      runId: record.id,
      error: {
        code: 'INTERNAL_ERROR',
        message: record.errorMessage ?? 'The reply was interrupted.',
        details: { reason: record.errorCode },
      },
    });
  }
}
