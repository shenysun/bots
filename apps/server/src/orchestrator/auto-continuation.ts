import type { ModelTier, RoutineTriggerMeta, TaintSource } from '@bots/protocol';
import type { FastifyBaseLogger } from 'fastify';
import type { BotsRepository } from '../repositories/types.js';
import { launchGroupChatTurn, prepareGroupRelay, type GroupRelayHost } from './group-relay.js';
import type { GroupResponderRouter } from './group-router.js';
import type { RoutineBudgetOverride } from './pending-messages.js';
import type { RunTurnDeps } from './run-turn.js';
import type {
  ConnectorSetupPromptInfo,
  RunSeed,
  SettledRunContinuation,
  SettledRunSecurity,
  TrackedRun,
} from './session-orchestrator-types.js';
import type { SessionScope } from './session-scope.js';
import { buildBotSystemPrompt } from './system-prompt.js';

export const AUTO_CONTINUATION_PROMPT_PREFIX = '[bots:auto-continue]';
export const MAX_AUTO_CONTINUATION_DEPTH = 1;

export function buildSelfConfigContinuationPrompt(): string {
  return (
    `${AUTO_CONTINUATION_PROMPT_PREFIX} Your Self-Configuration changes have been ` +
    'persisted and are now active. Continue completing the user’s original request.'
  );
}

export function buildConnectorSetupContinuationPrompt(
  connectorName?: string,
): string {
  const label = connectorName?.trim()
    ? ` "${connectorName.trim()}"`
    : '';
  return (
    `${AUTO_CONTINUATION_PROMPT_PREFIX} The external MCP connector${label} has been ` +
    'authorized and mounted. Continue completing the user’s original request.'
  );
}

export function isAutoContinuationPrompt(text: string): boolean {
  return text.startsWith(AUTO_CONTINUATION_PROMPT_PREFIX);
}

export interface AutoContinuationDispatchInput {
  readonly userId: string;
  readonly sessionId: string;
  readonly prompt: string;
  readonly depth: number;
  readonly preferredBotId?: string;
  readonly routineModelTier?: ModelTier | null;
  readonly routineBudget?: RoutineBudgetOverride;
  readonly routineMeta?: RoutineTriggerMeta;
  readonly taintSource?: TaintSource;
  readonly memoryExtractionSuppressed?: boolean;
}

export interface AutoContinuationHost {
  readonly logger: FastifyBaseLogger;
  hasActiveRun(sessionId: string): boolean;
  hasPendingMessage(sessionId: string): boolean;
  dispatchContinuationTurn(
    input: AutoContinuationDispatchInput,
  ): Promise<boolean>;
}

interface RecordedSetupPrompt {
  readonly userId: string;
  readonly botId: string;
  readonly userMessageSeq: number;
  readonly routineMeta?: RoutineTriggerMeta;
  readonly routineModelTier?: ModelTier | null;
  readonly routineBudget?: RoutineBudgetOverride;
  readonly taintSource?: TaintSource;
  readonly memoryExtractionSuppressed?: boolean;
}

/**
 * Coordinates bounded (max 1 follow-up turn) automatic continuation after
 * Agent-signaled Self-Configuration mutations or inline OAuth/credential setup.
 * Zero natural-language intent analysis: strictly driven by explicit signals.
 */
export class AutoContinuationCoordinator {
  private readonly userMessageSeqBySession = new Map<string, number>();
  private readonly pendingSetupBySession = new Map<
    string,
    RecordedSetupPrompt
  >();
  private disposing = false;

  constructor(private readonly host: AutoContinuationHost) {}

  recordUserMessage(sessionId: string): number {
    const next = (this.userMessageSeqBySession.get(sessionId) ?? 0) + 1;
    this.userMessageSeqBySession.set(sessionId, next);
    return next;
  }

  getUserMessageSeq(sessionId: string): number {
    return this.userMessageSeqBySession.get(sessionId) ?? 0;
  }

  recordConnectorSetupPrompt(info: ConnectorSetupPromptInfo): void {
    this.pendingSetupBySession.set(info.sessionId, {
      userId: info.userId,
      botId: info.botId,
      userMessageSeq: this.getUserMessageSeq(info.sessionId),
      ...(info.routineMeta ? { routineMeta: info.routineMeta } : {}),
      ...(info.routineModelTier !== undefined
        ? { routineModelTier: info.routineModelTier }
        : {}),
      ...(info.routineBudget ? { routineBudget: info.routineBudget } : {}),
      ...(info.taintSource ? { taintSource: info.taintSource } : {}),
      ...(info.memoryExtractionSuppressed
        ? { memoryExtractionSuppressed: true }
        : {}),
    });
  }

  updatePendingSetupPromptSecurity(
    sessionId: string,
    security: SettledRunSecurity,
  ): void {
    const recorded = this.pendingSetupBySession.get(sessionId);
    if (!recorded) return;
    const nextTaint = recorded.taintSource ?? security.taintSource;
    const nextSuppressed =
      recorded.memoryExtractionSuppressed === true ||
      security.memoryExtractionSuppressed === true;
    if (
      nextTaint !== recorded.taintSource ||
      nextSuppressed !== Boolean(recorded.memoryExtractionSuppressed)
    ) {
      this.pendingSetupBySession.set(sessionId, {
        ...recorded,
        ...(nextTaint ? { taintSource: nextTaint } : {}),
        ...(nextSuppressed ? { memoryExtractionSuppressed: true } : {}),
      });
    }
  }

  /**
   * Returns the user-message sequence baseline for an OAuth flow starting on
   * `sessionId`: preserves the earlier `setup_connector` baseline if present.
   */
  resolveSetupUserMessageSeq(userId: string, sessionId: string): number {
    const recorded = this.pendingSetupBySession.get(sessionId);
    if (recorded && recorded.userId === userId) {
      return recorded.userMessageSeq;
    }
    return this.getUserMessageSeq(sessionId);
  }

  scheduleSelfConfigContinuation(input: {
    readonly userId: string;
    readonly sessionId: string;
    readonly depth: number;
    readonly preferredBotId?: string;
    readonly routineModelTier?: ModelTier | null;
    readonly routineBudget?: RoutineBudgetOverride;
    readonly routineMeta?: RoutineTriggerMeta;
    readonly taintSource?: TaintSource;
    readonly memoryExtractionSuppressed?: boolean;
  }): void {
    if (this.disposing || input.depth >= MAX_AUTO_CONTINUATION_DEPTH) {
      return;
    }
    if (this.host.hasPendingMessage(input.sessionId)) {
      return;
    }
    queueMicrotask(() => {
      if (
        this.disposing ||
        this.host.hasActiveRun(input.sessionId) ||
        this.host.hasPendingMessage(input.sessionId)
      ) {
        return;
      }
      void this.host
        .dispatchContinuationTurn({
          userId: input.userId,
          sessionId: input.sessionId,
          prompt: buildSelfConfigContinuationPrompt(),
          depth: input.depth + 1,
          preferredBotId: input.preferredBotId,
          ...(input.routineModelTier !== undefined
            ? { routineModelTier: input.routineModelTier }
            : {}),
          ...(input.routineBudget ? { routineBudget: input.routineBudget } : {}),
          ...(input.routineMeta ? { routineMeta: input.routineMeta } : {}),
          ...(input.taintSource ? { taintSource: input.taintSource } : {}),
          ...(input.memoryExtractionSuppressed
            ? { memoryExtractionSuppressed: true }
            : {}),
        })
        .catch((err: unknown) => {
          this.host.logger.error(
            { err, sessionId: input.sessionId },
            'Failed to dispatch self-config continuation turn',
          );
        });
    });
  }

  async triggerConnectorSetupContinuation(input: {
    readonly userId: string;
    readonly sessionId: string;
    readonly botId: string;
    readonly connectorName?: string;
    readonly expectedUserMessageSeq?: number;
  }): Promise<boolean> {
    if (this.disposing) {
      return false;
    }
    const { userId, sessionId, botId } = input;
    const recorded = this.pendingSetupBySession.get(sessionId);
    const baselineSeq =
      input.expectedUserMessageSeq ??
      (recorded && recorded.userId === userId
        ? recorded.userMessageSeq
        : this.getUserMessageSeq(sessionId));

    if (recorded && recorded.userId === userId) {
      this.pendingSetupBySession.delete(sessionId);
    }

    if (this.getUserMessageSeq(sessionId) !== baselineSeq) {
      return false;
    }
    if (
      this.host.hasActiveRun(sessionId) ||
      this.host.hasPendingMessage(sessionId)
    ) {
      return false;
    }

    const recordedRoutineMeta =
      recorded && recorded.userId === userId ? recorded.routineMeta : undefined;
    const recordedRoutineModelTier =
      recorded && recorded.userId === userId
        ? recorded.routineModelTier
        : undefined;
    const recordedRoutineBudget =
      recorded && recorded.userId === userId
        ? recorded.routineBudget
        : undefined;
    const recordedTaintSource =
      recorded && recorded.userId === userId ? recorded.taintSource : undefined;
    const recordedMemorySuppressed =
      recorded && recorded.userId === userId
        ? recorded.memoryExtractionSuppressed
        : undefined;
    try {
      return await this.host.dispatchContinuationTurn({
        userId,
        sessionId,
        prompt: buildConnectorSetupContinuationPrompt(input.connectorName),
        depth: MAX_AUTO_CONTINUATION_DEPTH,
        preferredBotId: botId,
        ...(recordedRoutineModelTier !== undefined
          ? { routineModelTier: recordedRoutineModelTier }
          : {}),
        ...(recordedRoutineBudget
          ? { routineBudget: recordedRoutineBudget }
          : {}),
        ...(recordedRoutineMeta ? { routineMeta: recordedRoutineMeta } : {}),
        ...(recordedTaintSource ? { taintSource: recordedTaintSource } : {}),
        ...(recordedMemorySuppressed
          ? { memoryExtractionSuppressed: true }
          : {}),
      });
    } catch (err) {
      this.host.logger.error(
        { err, sessionId },
        'Failed to dispatch connector setup continuation turn',
      );
      return false;
    }
  }

  clearForSession(sessionId: string): void {
    this.pendingSetupBySession.delete(sessionId);
  }

  dispose(): void {
    this.disposing = true;
    this.pendingSetupBySession.clear();
  }
}

export async function dispatchScopeContinuationTurn(
  input: AutoContinuationDispatchInput,
  deps: {
    readonly repository: BotsRepository;
    readonly logger: FastifyBaseLogger;
    readonly groupResponderRouter?: GroupResponderRouter;
    readonly runDeps: RunTurnDeps;
    resolveScope(sessionId: string, userId: string): Promise<SessionScope | null>;
    hasActiveRun(sessionId: string): boolean;
    claimRun(sessionId: string, botId: string, userId: string): Promise<{ runId: string | null; deduplicated?: boolean }>;
    launchThreadRun(seed: RunSeed): void;
    groupRelayHost(): GroupRelayHost;
    trackAndPublishGroupRun(sessionId: string, tracked: TrackedRun): void;
    onSettled(
      sessionId: string,
      runId: string,
      userId: string,
      continuation?: SettledRunContinuation,
      security?: SettledRunSecurity,
    ): void;
  },
): Promise<boolean> {
  const scope = await deps.resolveScope(input.sessionId, input.userId);
  if (!scope || deps.hasActiveRun(input.sessionId)) return false;
  if (scope.kind === 'group') {
    const preferred =
      (input.preferredBotId
        ? scope.members.find((m) => m.id === input.preferredBotId)
        : undefined) ?? scope.members[0];
    if (!preferred) return false;
    const prepared = await prepareGroupRelay({
      repository: deps.repository,
      group: scope.group,
      members: scope.members,
      userContent: input.prompt,
      mentionBotIds: [preferred.id],
      router: deps.groupResponderRouter,
      logger: deps.logger,
    });
    if (!prepared) return false;
    const claimed = await deps.claimRun(input.sessionId, prepared.firstBot.id, input.userId);
    if (claimed.deduplicated || !claimed.runId) return false;
    const tracked = await launchGroupChatTurn({
      runId: claimed.runId,
      sessionId: input.sessionId,
      userId: input.userId,
      group: scope.group,
      members: scope.members,
      prepared,
      content: input.prompt,
      uniqueAttIds: [],
      continuationDepth: input.depth,
      ...(input.routineModelTier !== undefined
        ? { routineModelTier: input.routineModelTier }
        : {}),
      ...(input.routineBudget ? { routineBudget: input.routineBudget } : {}),
      ...(input.routineMeta ? { routineMeta: input.routineMeta } : {}),
      ...(input.taintSource ? { initialTaintSource: input.taintSource } : {}),
      ...(input.memoryExtractionSuppressed
        ? { initialMemoryExtractionSuppressed: true }
        : {}),
      runDeps: deps.runDeps,
      host: deps.groupRelayHost(),
      onSettled: (sid, rid, cont, security) =>
        deps.onSettled(sid, rid, input.userId, cont, security),
    });
    deps.trackAndPublishGroupRun(input.sessionId, tracked);
    return true;
  }
  const claimed = await deps.claimRun(input.sessionId, scope.bot.id, input.userId);
  if (claimed.deduplicated || !claimed.runId) return false;
  deps.launchThreadRun({
    runId: claimed.runId,
    sessionId: input.sessionId,
    userId: input.userId,
    botId: scope.bot.id,
    bot: scope.bot,
    systemPrompt: buildBotSystemPrompt(scope.bot),
    prompt: input.prompt,
    continuationDepth: input.depth,
    ...(input.routineModelTier !== undefined
      ? { routineModelTier: input.routineModelTier }
      : {}),
    ...(input.routineBudget ? { routineBudget: input.routineBudget } : {}),
    ...(input.routineMeta ? { routineMeta: input.routineMeta } : {}),
    ...(input.taintSource ? { initialTaintSource: input.taintSource } : {}),
    ...(input.memoryExtractionSuppressed
      ? { initialMemoryExtractionSuppressed: true }
      : {}),
    sdkSessionId: scope.botRecord.sdkSessionId,
  });
  return true;
}
