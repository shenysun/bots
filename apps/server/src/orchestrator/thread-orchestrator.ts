import { randomUUID } from 'node:crypto';
import type {
  BotDto,
  ThreadMessageDto,
  WsMethodMap,
} from '@bots/protocol';
import type { SessionStoreEntry } from '@anthropic-ai/claude-agent-sdk';
import type { FastifyBaseLogger } from 'fastify';
import type { ApprovalCoordinator } from '../execution/approval-coordinator.js';
import type { CloudSandboxManager } from '../execution/cloud-sandbox-manager.js';
import type { ExecutionTargetRouter } from '../execution/execution-target-router.js';
import type { MachineRegistry } from '../ws/machine-registry.js';
import type { ChatRunRecord } from '../repositories/chat-runs-store.js';
import type { BotsRepository, ThreadRecord } from '../repositories/types.js';
import { projectTranscriptToMessages } from '../transcript/projection.js';
import type { BotsSessionStore } from '../transcript/session-store.js';
import type { WsConnectionRegistry } from '../ws/connection.js';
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
  isOpenedRun,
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
import { buildBotSystemPrompt, firstTurnTitle } from './system-prompt.js';
import { ThreadBusyError, ThreadNotFoundError } from './thread-errors.js';
import { ThreadLeaseManager } from './thread-leases.js';
import type { InferenceRunner, InferenceStreamEvent } from './types.js';
import { ChatRunSweeper } from './zombie-sweeper.js';

export { ThreadBusyError, ThreadNotFoundError };

type ChatSendResult = WsMethodMap['chat.send']['result'];
type ChatStopResult = WsMethodMap['chat.stop']['result'];
type ThreadsSubscribeParams = WsMethodMap['threads.subscribe']['params'];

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
}

interface ThreadScope {
  readonly thread: ThreadRecord;
  readonly bot: BotDto;
}

export interface ThreadOrchestratorOptions {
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
}

/**
 * Runs the turns of every Thread. A turn's lifecycle is decoupled from the
 * connection that asked for it: it keeps running, and keeps being buffered,
 * whether or not anyone is watching.
 */
export class ThreadOrchestrator {
  private readonly instanceId: string;
  private readonly runLog = new RunEventLog(RUN_BUFFER_CAPACITY);
  private readonly activeRuns = new Map<string, TrackedRun>();
  private readonly leases: ThreadLeaseManager;
  private readonly sweeper: ChatRunSweeper;
  private readonly runDeps: RunTurnDeps;
  private readonly runSource: RunSubscriptionSource;

  constructor(private readonly deps: ThreadOrchestratorOptions) {
    const options = this.deps;
    this.instanceId = options.instanceId ?? randomUUID();
    this.leases = new ThreadLeaseManager(options.leaseTtlMs);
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
    };
    this.runSource = {
      repository: options.repository,
      logOf: (threadId) => this.runLog.get(threadId),
      activeRunOf: (threadId) => this.activeRuns.get(threadId)?.run ?? null,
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

  hasActiveLease(threadId: string): boolean {
    return this.leases.has(threadId);
  }

  /**
   * Reads a Thread's messages and hands them to `deliver`, or reports the
   * Thread gone. A run still going is left out, as it is final only once ended.
   * Delivered in the same synchronous step as it is checked, so a list that
   * leaves a run out always goes out before that run's last event.
   */
  async deliverThreadMessages(
    threadId: string,
    userId: string,
    deliver: (messages: ThreadMessageDto[]) => void,
  ): Promise<boolean> {
    const thread = await this.deps.repository.findThreadByIdForUser(
      threadId,
      userId,
    );
    if (!thread) {
      return false;
    }
    const read = (entries: SessionStoreEntry[] | null) =>
      deliver(entries ? projectTranscriptToMessages(entries) : []);
    await this.withSettledTranscript(threadId, thread.sdkSessionId, read);
    return true;
  }

  /**
   * Starts the Thread's next turn. A Thread runs one turn at a time: a second
   * turn is refused with `ThreadBusyError` instead of being queued, unless it
   * resends the `clientMessageId` of the running turn, which is idempotent.
   */
  async startChatTurn(input: {
    userId: string;
    threadId: string;
    content: string;
    clientMessageId?: string;
  }): Promise<ChatSendResult> {
    const { threadId, userId } = input;
    const scope = await this.resolveScope(threadId, userId);
    if (!scope) {
      throw new ThreadNotFoundError(threadId);
    }

    const runId = randomUUID();
    const claim = await this.deps.repository.claimChatRun({
      runId,
      threadId,
      botId: scope.bot.id,
      userId,
      clientMessageId: input.clientMessageId ?? null,
      ownerInstanceId: this.instanceId,
      now: new Date(),
    });
    if (claim.outcome === 'not_found') {
      throw new ThreadNotFoundError(threadId);
    }
    if (claim.outcome === 'duplicate') {
      return { runId: claim.run.id, threadId, deduplicated: true };
    }
    if (claim.outcome === 'busy') {
      throw new ThreadBusyError(threadId, claim.run.id);
    }

    this.launchRun({
      runId,
      threadId,
      userId,
      botId: scope.bot.id,
      bot: scope.bot,
      systemPrompt: buildBotSystemPrompt(scope.bot),
      prompt: input.content,
      sdkSessionId: scope.thread.sdkSessionId,
      autoTitle: firstTurnTitle(scope.thread, input.content),
    });
    return { runId, threadId };
  }

  /** Stops the Thread's active run and resolves once its outcome is settled. */
  async stopChatRun(input: {
    userId: string;
    threadId: string;
    runId?: string;
  }): Promise<ChatStopResult> {
    const { threadId, userId } = input;
    const thread = await this.deps.repository.findThreadByIdForUser(
      threadId,
      userId,
    );
    if (!thread) {
      throw new ThreadNotFoundError(threadId);
    }

    const tracked = this.activeRuns.get(threadId);
    if (
      !tracked ||
      (input.runId !== undefined && input.runId !== tracked.run.runId)
    ) {
      return { threadId, runId: null, stopped: false };
    }
    const { run, done } = tracked;
    run.controller.abort();
    await done;
    const latest = this.runLog.get(threadId)?.latest;
    return {
      threadId,
      runId: run.runId,
      stopped: latest?.runId === run.runId && latest.status === 'cancelled',
    };
  }

  /**
   * Attaches a connection to a Thread's run stream; see
   * `deliverRunSubscription`.
   */
  async subscribeThread(
    params: ThreadsSubscribeParams & { readonly userId: string },
    deliver: RunDelivery,
  ): Promise<void> {
    const { threadId } = params;
    const thread = await this.deps.repository.findThreadByIdForUser(
      threadId,
      params.userId,
    );
    if (!thread) {
      throw new ThreadNotFoundError(threadId);
    }
    await deliverRunSubscription(
      this.runSource,
      threadId,
      { runId: params.runId, afterSeq: params.afterSeq },
      deliver,
    );
  }

  /** Drops the Thread's lease, stopping a run that is still going first. */
  async releaseLease(threadId: string): Promise<void> {
    const tracked = this.activeRuns.get(threadId);
    if (tracked) {
      tracked.run.controller.abort();
      await tracked.done;
      return;
    }
    await this.leases.drop(threadId);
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
    const buffer = this.runLog.begin(seed.threadId, seed.runId);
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
    this.activeRuns.set(run.threadId, { run, done });
    this.publish(run, {
      event: 'chat.run.started',
      payload: {
        threadId: run.threadId,
        runId: run.runId,
        botId: run.botId,
        userMessage: run.userMessage,
      },
    });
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

  /** Tracks the run in its latest state, for as long as it is the Thread's. */
  private track(run: ActiveRun): void {
    const tracked = this.activeRuns.get(run.threadId);
    if (tracked?.run.runId === run.runId) {
      this.activeRuns.set(run.threadId, { run, done: tracked.done });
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
    this.runLog.finish(run.threadId, run.runId, status, Date.now());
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
   * Records the run's end, which releases the Thread's lock. It is the last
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
    if (this.activeRuns.get(run.threadId)?.run.runId === run.runId) {
      this.activeRuns.delete(run.threadId);
    }
  }

  /** The Thread and its Bot, or `null` once either is gone. */
  private async resolveScope(
    threadId: string,
    userId: string,
  ): Promise<ThreadScope | null> {
    const thread = await this.deps.repository.findThreadByIdForUser(
      threadId,
      userId,
    );
    const bot = thread
      ? await this.deps.repository.findBotByIdForUser(thread.botId, userId)
      : null;
    return thread && bot ? { thread, bot } : null;
  }

  /**
   * Hands `read` the transcript with the entries of a run still going left out.
   * Checked and handed over in one synchronous step, and read again when a run
   * began or ended meanwhile, as such a reading may be behind.
   */
  private async withSettledTranscript(
    threadId: string,
    sdkSessionId: string | null,
    read: (entries: SessionStoreEntry[] | null) => void,
  ): Promise<void> {
    if (sdkSessionId === null) {
      read(null);
      return;
    }
    for (;;) {
      const runs = this.runLog.get(threadId)?.latest;
      const entries = await this.deps.sessionStore.loadMainTranscript(
        sdkSessionId,
      );
      if (this.runLog.get(threadId)?.latest !== runs) {
        continue;
      }
      const run = this.activeRuns.get(threadId)?.run;
      read(
        entries !== null && run !== undefined && isOpenedRun(run)
          ? entries.slice(0, run.baselineEntryCount)
          : entries,
      );
      return;
    }
  }

  private activeRunIds(): string[] {
    return [...this.activeRuns.values()].map(({ run }) => run.runId);
  }

  private announceStaleRun(record: ChatRunRecord): void {
    this.deps.registry.broadcastToUser(record.userId, 'chat.run.failed', {
      threadId: record.threadId,
      runId: record.id,
      error: {
        code: 'INTERNAL_ERROR',
        message: record.errorMessage ?? 'The reply was interrupted.',
        details: { reason: record.errorCode },
      },
    });
  }
}
