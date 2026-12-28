import { randomUUID } from 'node:crypto';
import type { ChatMessageDto, ModelTier, RoutineTriggerMeta, TaintSource, WsMethodMap } from '@bots/protocol';
import { toAttachmentDto, type AttachmentRecord } from '../repositories/attachment-types.js';
import { AutoContinuationCoordinator, dispatchScopeContinuationTurn } from './auto-continuation.js';
import { launchGroupChatTurn, prepareGroupRelay } from './group-relay.js';
import {
  PendingMessageCoordinator,
  type ChatSendInput,
  type RoutineBudgetOverride,
} from './pending-messages.js';
import { RunEventLog, type ChatRunEnvelope } from './run-buffer.js';
import {
  announceStaleChatRun, executeAndSettleThreadRun,
  type RunFailure, type RunSettlementHost, type TerminalRunStatus,
} from './run-settlement.js';
import {
  applyRunEvent, createActiveRun, enrichRunEvent, toRunEnvelope,
  type ActiveRun, type OpenedRun,
} from './run-state.js';
import { deliverRunSubscription, type RunDelivery, type RunSubscriptionSource } from './run-subscription.js';
import type { RunTurnDeps } from './run-turn.js';
import { InvalidAttachmentError, InvalidTurnOverrideError, SessionBusyError, SessionNotFoundError } from './session-errors.js';
import { SessionLeaseManager } from './session-leases.js';
import { deliverSettledSessionMessages } from './session-messages.js';
import type { RunSeed, SessionOrchestratorOptions, TrackedRun } from './session-orchestrator-types.js';
import { resolveSessionScope, type SessionScope } from './session-scope.js';
import { unarchiveSessionIfArchived } from './session-unarchive.js';
import { resolveEffectiveTimezone } from './system-prompt.js';
import { bindTurnAttachments, prepareTurnAttachments } from './turn-attachments.js';
import { buildOrchestratorRunTurnDeps, buildThreadLaunchSeed } from './orchestrator-deps.js';
import { validateTurnOverridesForScope } from './turn-overrides.js';
import type { InferenceStreamEvent } from './types.js';
import { ChatRunSweeper } from './zombie-sweeper.js';

export { InvalidAttachmentError, InvalidTurnOverrideError, SessionBusyError, SessionNotFoundError };
export type { SessionOrchestratorOptions };

type ChatSendResult = WsMethodMap['chat.send']['result'];
type ChatStopResult = WsMethodMap['chat.stop']['result'];
type ChatPendingInterruptResult =
  WsMethodMap['chat.pending.interrupt']['result'];
type ChatSubscribeParams = WsMethodMap['chat.subscribe']['params'];

export interface StartedRoutineTurn {
  readonly runId: string;
  readonly sessionId: string;
  readonly done: Promise<void>;
}

/** Run events kept in memory for subscribers that reconnect mid-stream. */
const RUN_BUFFER_CAPACITY = 10_000;

/**
 * Runs the turns of every Session. A turn's lifecycle is decoupled from the
 * connection that asked for it: it keeps running, and keeps being buffered,
 * whether or not anyone is watching.
 */
export class SessionOrchestrator {
  private readonly instanceId: string;
  private readonly runLog = new RunEventLog(RUN_BUFFER_CAPACITY);
  private readonly activeRuns = new Map<string, TrackedRun>();
  private readonly pending: PendingMessageCoordinator;
  private readonly continuation: AutoContinuationCoordinator;
  private readonly leases: SessionLeaseManager;
  private readonly sweeper: ChatRunSweeper;
  private readonly runDeps: RunTurnDeps;
  private readonly runSource: RunSubscriptionSource;
  constructor(private readonly deps: SessionOrchestratorOptions) {
    const options = this.deps;
    this.instanceId = options.instanceId ?? randomUUID();
    this.leases = new SessionLeaseManager(options.leaseTtlMs);
    this.runDeps = buildOrchestratorRunTurnDeps(options, this.leases, (info) =>
      this.continuation.recordConnectorSetupPrompt(
        info.userId, info.sessionId, info.botId, info.routineMeta, info.routineModelTier, info.routineBudget, info.taintSource,
      ),
    );
    this.pending = new PendingMessageCoordinator({
      registry: options.registry,
      logger: options.logger,
      hasActiveRun: (sessionId) => this.activeRuns.has(sessionId),
      activeRunOf: (sessionId) => this.activeRuns.get(sessionId),
      validatePending: async (pending) => {
        const scope = await this.resolveScope(pending.sessionId, pending.userId);
        if (!scope) throw new SessionNotFoundError(pending.sessionId);
        await this.validateTurnInputs(scope, pending);
      },
      dispatchTurn: (input) => this.startChatTurn(input),
    });
    this.continuation = new AutoContinuationCoordinator({
      logger: options.logger,
      hasActiveRun: (sessionId) => this.activeRuns.has(sessionId),
      hasPendingMessage: (sessionId) => this.pending.has(sessionId),
      dispatchContinuationTurn: (input) =>
        dispatchScopeContinuationTurn(input, {
          repository: this.deps.repository, logger: this.deps.logger,
          groupResponderRouter: this.deps.groupResponderRouter, runDeps: this.runDeps,
          resolveScope: (sid, uid) => this.resolveScope(sid, uid),
          hasActiveRun: (sid) => this.activeRuns.has(sid),
          claimRun: (sid, bid, uid) => this.claimRun(sid, bid, uid),
          launchThreadRun: (seed) => this.launchRun(seed),
          groupRelayHost: () => this.groupRelayHost(),
          trackAndPublishGroupRun: (sid, tracked) => {
            this.activeRuns.set(sid, tracked);
            this.publishRunStarted(tracked.run);
          },
          onSettled: (sid, rid, uid, cont, taint) => this.onRunSettled(sid, rid, uid, cont, taint),
        }),
    });
    this.runSource = {
      repository: options.repository,
      logOf: (sessionId) => this.runLog.get(sessionId),
      activeRunOf: (sessionId) => this.activeRuns.get(sessionId)?.run ?? null,
      pendingMessageOf: (sessionId) => this.pending.getDto(sessionId),
    };
    this.sweeper = new ChatRunSweeper(
      {
        repository: options.repository, heartbeatIntervalMs: options.heartbeatIntervalMs,
        staleThresholdMs: options.staleThresholdMs, sweepIntervalMs: options.sweepIntervalMs,
        logger: options.logger,
      },
      {
        activeRunIds: () => this.activeRunIds(),
        onStaleRunFailed: (record) => announceStaleChatRun(this.deps.registry, record),
        afterSweep: () => this.runLog.prune(Date.now(), options.bufferRetentionMs),
      },
    );
  }

  /** Recovers the runs left by a previous process before serving traffic. */
  async start(): Promise<void> { await this.sweeper.start(); }
  getActiveLeaseCount(): number { return this.leases.count; }
  hasActiveLease(sessionId: string): boolean { return this.leases.has(sessionId); }
  hasPendingMessage(sessionId: string): boolean { return this.pending.has(sessionId); }
  resolveSetupUserMessageSeq(userId: string, sessionId: string): number {
    return this.continuation.resolveSetupUserMessageSeq(userId, sessionId);
  }
  triggerConnectorSetupContinuation(input: {
    readonly userId: string;
    readonly sessionId: string;
    readonly botId: string;
    readonly connectorName?: string;
    readonly expectedUserMessageSeq?: number;
  }): Promise<boolean> {
    return this.continuation.triggerConnectorSetupContinuation(input);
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
    if (!scope) return false;
    await deliverSettledSessionMessages(
      {
        repository: this.deps.repository, sessionStore: this.deps.sessionStore,
        runLog: this.runLog, activeRunOf: (id) => this.activeRuns.get(id),
      },
      sessionId, scope, deliver,
    );
    return true;
  }

  /**
   * Starts the Session's next turn, or stores it in the single-slot pending
   * buffer if a run is already active on this instance.
   */
  async startChatTurn(input: ChatSendInput): Promise<ChatSendResult> {
    const { sessionId, userId } = input;
    const scope = await this.resolveScope(sessionId, userId);
    if (!scope) throw new SessionNotFoundError(sessionId);

    if (input.clientMessageId) {
      const existing = await this.deps.repository.findChatRunByClientMessageId(
        sessionId, input.clientMessageId,
      );
      if (existing) return { runId: existing.id, sessionId, deduplicated: true };
      const dupPending = this.pending.findDuplicate(sessionId, input.clientMessageId);
      if (dupPending) return dupPending;
    }

    const { uniqueIds, pendingRecords } = await this.validateTurnInputs(scope, input);

    if (input.autoUnarchive === true) {
      await unarchiveSessionIfArchived(
        this.deps.repository, this.deps.registry, userId, scope,
      );
    }

    if (input.routineMeta) {
      const active = this.activeRuns.get(sessionId);
      if (active) throw new SessionBusyError(sessionId, active.run.runId);
      if (this.pending.has(sessionId)) throw new SessionBusyError(sessionId, 'pending');
    } else {
      this.continuation.recordUserMessage(sessionId);
      if (this.activeRuns.has(sessionId)) {
        if (input.rejectIfPending && this.pending.has(sessionId)) {
          throw new SessionBusyError(sessionId, 'pending');
        }
        return this.pending.enqueue({
          sessionId, userId, content: input.content, attachmentIds: uniqueIds,
          attachments: pendingRecords.map(toAttachmentDto),
          mentionBotIds: input.mentionBotIds, mentionAll: input.mentionAll,
          clientMessageId: input.clientMessageId,
          clientTimezone: input.clientTimezone,
          ...(input.turnOverrides ? { turnOverrides: input.turnOverrides } : {}),
          onRunClaimed: input.onRunClaimed,
        });
      }
    }

    if (scope.kind === 'group') {
      return this.startGroupChatTurn(scope, input, uniqueIds, pendingRecords);
    }

    const claimed = await this.claimRun(
      sessionId, scope.bot.id, userId, input.clientMessageId,
    );
    if (claimed.deduplicated || !claimed.runId) return claimed;

    const userMessageId = randomUUID();
    const boundAttachments = await bindTurnAttachments(this.deps.repository, {
      runId: claimed.runId, userId, scopeType: 'thread',
      sessionId, messageId: userMessageId, attachmentIds: uniqueIds,
    });

    this.launchRun(
      buildThreadLaunchSeed({
        runId: claimed.runId, sessionId, userId, scope,
        sendInput: input, userMessageId, boundAttachments,
      }),
      input.onRunClaimed,
    );
    return claimed;
  }

  private async validateTurnInputs(
    scope: SessionScope,
    input: Pick<ChatSendInput, 'userId' | 'content' | 'mentionAll' | 'turnOverrides'> & {
      readonly attachmentIds?: readonly string[];
      readonly mentionBotIds?: readonly string[];
    },
  ) {
    const attachments = await prepareTurnAttachments(
      this.deps.repository, input.userId, input.attachmentIds, this.deps.attachmentMaxPerMessage,
    );
    await validateTurnOverridesForScope({
      repository: this.deps.repository, userId: input.userId, scope,
      turnOverrides: input.turnOverrides, content: input.content,
      mentionBotIds: input.mentionBotIds, mentionAll: input.mentionAll,
    });
    return attachments;
  }

  /** Starts a Routine-triggered turn and returns its settlement promise. */
  async startRoutineTurn(
    input: ChatSendInput & { readonly routineMeta: RoutineTriggerMeta },
  ): Promise<StartedRoutineTurn> {
    const result = await this.startChatTurn(input);
    if (!result.runId) {
      throw new SessionBusyError(result.sessionId, 'pending');
    }
    const tracked = this.activeRuns.get(result.sessionId);
    const done =
      tracked?.run.runId === result.runId ? tracked.done : Promise.resolve();
    return { runId: result.runId, sessionId: result.sessionId, done };
  }

  private async startGroupChatTurn(
    scope: Extract<SessionScope, { kind: 'group' }>,
    input: ChatSendInput,
    uniqueAttIds: readonly string[],
    pendingAttachments: readonly AttachmentRecord[],
  ): Promise<ChatSendResult> {
    const { sessionId, userId } = input;
    const prepared = await prepareGroupRelay({
      repository: this.deps.repository, group: scope.group, members: scope.members,
      userContent: input.content,
      ...(pendingAttachments.length > 0
        ? { attachments: pendingAttachments.map(toAttachmentDto) }
        : {}),
      mentionBotIds: input.mentionBotIds, mentionAll: input.mentionAll,
      ...(input.turnOverrides ? { turnOverrides: input.turnOverrides } : {}),
      router: this.deps.groupResponderRouter, logger: this.deps.logger,
    });
    if (!prepared) throw new SessionNotFoundError(sessionId);

    const claimed = await this.claimRun(
      sessionId, prepared.firstBot.id, userId, input.clientMessageId,
    );
    if (claimed.deduplicated || !claimed.runId) return claimed;
    const tracked = await launchGroupChatTurn({
      runId: claimed.runId, sessionId, userId,
      group: scope.group, members: scope.members,
      prepared, content: input.content, uniqueAttIds,
      routineMeta: input.routineMeta,
      ...(input.routineModelTier !== undefined ? { routineModelTier: input.routineModelTier } : {}),
      ...(input.routineBudget ? { routineBudget: input.routineBudget } : {}),
      ...(input.turnOverrides ? { turnOverrides: input.turnOverrides } : {}),
      clientTimezone: resolveEffectiveTimezone(input.clientTimezone),
      runDeps: this.runDeps, host: this.groupRelayHost(),
      onSettled: (sid, rid, cont, taint) => this.onRunSettled(sid, rid, userId, cont, taint),
    });
    this.activeRuns.set(sessionId, tracked);
    input.onRunClaimed?.(claimed.runId);
    this.publishRunStarted(tracked.run);
    return claimed;
  }

  private async claimRun(
    sessionId: string, botId: string, userId: string, clientMessageId?: string,
  ): Promise<ChatSendResult> {
    const runId = randomUUID();
    const claim = await this.deps.repository.claimChatRun({
      runId, sessionId, botId, userId,
      clientMessageId: clientMessageId ?? null,
      ownerInstanceId: this.instanceId, now: new Date(),
    });
    if (claim.outcome === 'not_found') throw new SessionNotFoundError(sessionId);
    if (claim.outcome === 'duplicate') {
      return { runId: claim.run.id, sessionId, deduplicated: true };
    }
    if (claim.outcome === 'busy') throw new SessionBusyError(sessionId, claim.run.id);
    return { runId, sessionId };
  }

  /** Stops the Session's active run and resolves once its outcome is settled. */
  async stopChatRun(input: { userId: string; sessionId: string; runId?: string }): Promise<ChatStopResult> {
    const { sessionId, userId } = input;
    if (!(await this.resolveScope(sessionId, userId))) {
      throw new SessionNotFoundError(sessionId);
    }
    const tracked = this.activeRuns.get(sessionId);
    if (!tracked || (input.runId !== undefined && input.runId !== tracked.run.runId)) {
      return { sessionId, runId: null, stopped: false };
    }
    tracked.run.controller.abort();
    await tracked.done;
    const latest = this.runLog.get(sessionId)?.latest;
    return {
      sessionId,
      runId: tracked.run.runId,
      stopped: latest?.runId === tracked.run.runId && latest.status === 'cancelled',
    };
  }

  /** Attaches a connection to a Session's run stream; see `deliverRunSubscription`. */
  async subscribeSession(
    params: ChatSubscribeParams & { readonly userId: string },
    deliver: RunDelivery,
  ): Promise<void> {
    const { sessionId } = params;
    if (!(await this.resolveScope(sessionId, params.userId))) {
      throw new SessionNotFoundError(sessionId);
    }
    await deliverRunSubscription(
      this.runSource, sessionId,
      { runId: params.runId, afterSeq: params.afterSeq }, deliver,
    );
  }

  /** Aborts the active run (if any) and immediately dispatches the pending message. */
  async interruptAndSendPending(input: {
    userId: string;
    sessionId: string;
  }): Promise<ChatPendingInterruptResult> {
    if (!(await this.resolveScope(input.sessionId, input.userId))) {
      throw new SessionNotFoundError(input.sessionId);
    }
    return this.pending.interruptAndSend(input.sessionId);
  }

  /** Drops the Session's lease, stopping a run that is still going first. */
  async releaseLease(sessionId: string, userId?: string): Promise<void> {
    const tracked = this.activeRuns.get(sessionId);
    const effectiveUserId = userId ?? tracked?.run.userId;
    this.pending.clearForSession(sessionId, tracked?.run.runId);
    this.continuation.clearForSession(sessionId);
    if (tracked) {
      tracked.run.controller.abort();
      await tracked.done;
    } else {
      await this.leases.drop(sessionId);
    }
    if (effectiveUserId) {
      this.deps.approvalCoordinator?.invalidateSession(effectiveUserId, sessionId, 'Session invalidated');
      this.deps.handoffRegistry?.settleBySession(effectiveUserId, sessionId);
    }
  }

  async releaseLeasesForBot(botId: string): Promise<void> { await this.leases.dropByBotId(botId); }

  async dispose(): Promise<void> {
    this.continuation.dispose();
    this.pending.dispose();
    this.sweeper.stop();
    const tracked = [...this.activeRuns.values()];
    for (const { run } of tracked) run.controller.abort();
    await Promise.allSettled(tracked.map(({ done }) => done));
    await this.leases.dropAll();
  }

  private launchRun(seed: RunSeed, onRunClaimed?: (runId: string) => void): void {
    const run = createActiveRun(seed, this.runLog.begin(seed.sessionId, seed.runId));
    let continuationRequested = false;
    const done = this.executeRun(run)
      .then((requested) => { continuationRequested = requested; })
      .catch((err: unknown) => {
        this.deps.logger.error({ err, runId: run.runId }, 'Chat run crashed');
      })
      .finally(() => {
        const taintSource = run.taintTracker.getSource();
        this.onRunSettled(
          run.sessionId, run.runId, run.userId,
          continuationRequested
            ? {
                depth: run.continuationDepth ?? 0, botId: run.botId,
                ...(run.routineModelTier !== undefined ? { routineModelTier: run.routineModelTier } : {}),
                ...(run.routineBudget ? { routineBudget: run.routineBudget } : {}),
                ...(run.routineMeta ? { routineMeta: run.routineMeta } : {}),
                ...(taintSource ? { taintSource } : {}),
              }
            : undefined,
          taintSource,
        );
      });
    // Tracked before anything is published, so a stop can reach it at once.
    this.activeRuns.set(run.sessionId, { run, done });
    onRunClaimed?.(run.runId);
    this.publishRunStarted(run);
  }

  private onRunSettled(
    sessionId: string,
    runId: string,
    userId: string,
    continuation?: {
      readonly depth: number;
      readonly botId: string;
      readonly routineModelTier?: ModelTier | null;
      readonly routineBudget?: RoutineBudgetOverride;
      readonly routineMeta?: RoutineTriggerMeta;
      readonly taintSource?: TaintSource;
    },
    taintSource?: TaintSource,
  ): void {
    if (taintSource) {
      this.continuation.updatePendingSetupPromptTaint(sessionId, taintSource);
    }
    if (this.pending.has(sessionId)) {
      this.pending.scheduleDrain(sessionId, runId);
      return;
    }
    if (continuation) {
      this.continuation.scheduleSelfConfigContinuation({
        userId, sessionId, depth: continuation.depth, preferredBotId: continuation.botId,
        ...(continuation.routineModelTier !== undefined ? { routineModelTier: continuation.routineModelTier } : {}),
        ...(continuation.routineBudget ? { routineBudget: continuation.routineBudget } : {}),
        ...(continuation.routineMeta ? { routineMeta: continuation.routineMeta } : {}),
        ...(continuation.taintSource ? { taintSource: continuation.taintSource } : {}),
      });
    }
  }

  private publishRunStarted(run: ActiveRun): void {
    this.publish(run, {
      event: 'chat.run.started',
      payload: { sessionId: run.sessionId, runId: run.runId, botId: run.botId, userMessage: run.userMessage },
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

  private executeRun(run: ActiveRun): Promise<boolean> {
    return executeAndSettleThreadRun(this.settlementHost(), run, {
      // Tracked as soon as it opens: from then on the transcript grows.
      onOpen: (opened) => this.track(opened),
      onEvent: (streamed, event) => this.publishRunEvent(streamed, event),
    });
  }

  private settlementHost(): RunSettlementHost {
    return {
      repository: this.deps.repository, sessionStore: this.deps.sessionStore,
      registry: this.deps.registry, logger: this.deps.logger,
      leases: this.leases, runLog: this.runLog, runDeps: this.runDeps,
      publishOutcome: (run, status, envelope) =>
        this.publishOutcome(run, status, envelope),
      finish: (run, status, failure) => this.finish(run, status, failure),
    };
  }

  private publishRunEvent(
    run: OpenedRun,
    event: InferenceStreamEvent,
  ): OpenedRun {
    const enriched = enrichRunEvent(run, event);
    const next: OpenedRun = {
      ...run,
      projection: applyRunEvent(run.projection, enriched),
    };
    this.track(next);
    const envelope = toRunEnvelope(enriched, run);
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
  private resolveScope(sessionId: string, userId: string): Promise<SessionScope | null> {
    return resolveSessionScope(this.deps.repository, sessionId, userId);
  }
  private activeRunIds(): string[] {
    return [...this.activeRuns.values()].map(({ run }) => run.runId);
  }
}
