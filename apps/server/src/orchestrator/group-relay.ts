import { randomUUID } from 'node:crypto';
import type {
  AttachmentDto,
  BotDto,
  ChatMessageDto,
  GroupDto,
  ModelTier,
  RoutineTriggerMeta,
  RunBudgetStopInfo,
  TaintSource,
  TurnOverrides,
} from '@bots/protocol';
import type { FastifyBaseLogger } from 'fastify';
import {
  resolveInitialTaintSource,
  TurnTaintTracker,
} from '../execution/turn-taint.js';
import {
  toAttachmentDto,
  type AttachmentRecord,
} from '../repositories/attachment-types.js';
import type { BotsRepository } from '../repositories/types.js';
import { buildTurnRunTrace } from '../transcript/tool-target.js';
import {
  appendGroupMessage,
  buildGroupSystemPromptAddon,
  buildGroupTurnPrompt,
  loadGroupMessages,
} from './group-history.js';
import {
  resolveExplicitAddressedGroupMembers,
  resolveGroupResponders,
  type GroupResponderRouter,
} from './group-router.js';
import type { RoutineBudgetOverride } from './pending-messages.js';
import type { ChatRunEnvelope, RunBuffer } from './run-buffer.js';
import {
  buildBudgetStopInfo,
  resolveEffectiveGroupRunBudget,
  RunBudgetGuard,
  type RunBudgetApprovalDecision,
  type RunBudgetApprovalRequest,
} from './run-budget-guard.js';
import {
  budgetStopToRunFailure,
  settleFailedRun,
  type RunSettlementHost,
} from './run-settlement.js';
import {
  EMPTY_RUN_PROJECTION,
  mergeProjectionToolCalls,
  stopRunningToolCalls,
  toAssistantMessage,
  type ActiveRun,
  type OpenedRun,
} from './run-state.js';
import {
  buildRunBudgetApprovalGate,
  stripSyntheticBudgetApprovalToolCalls,
} from './run-turn-approvals.js';
import { streamRunTurn, type RunTurnDeps } from './run-turn.js';
import { buildBotSystemPrompt } from './system-prompt.js';
import type { TrackedRun } from './session-orchestrator-types.js';
import { bindTurnAttachments } from './turn-attachments.js';
import { buildTurnOverrideRuntimeLines } from './turn-overrides.js';
import type { InferenceStreamEvent } from './types.js';

export interface GroupRelayHost extends RunSettlementHost {
  track(run: ActiveRun): void;
  publish(run: ActiveRun, envelope: ChatRunEnvelope): void;
  publishRunEvent(run: OpenedRun, event: InferenceStreamEvent): OpenedRun;
}

export interface GroupRelayInput {
  readonly group: GroupDto;
  readonly members: readonly BotDto[];
  readonly responders: readonly BotDto[];
  readonly initialHistory: readonly ChatMessageDto[];
  readonly initialRun: ActiveRun;
  readonly runDeps: RunTurnDeps;
  readonly host: GroupRelayHost;
}

export interface PreparedGroupRelay {
  readonly history: readonly ChatMessageDto[];
  readonly responders: readonly BotDto[];
  readonly firstBot: BotDto;
}

export async function prepareGroupRelay(input: {
  readonly repository: BotsRepository;
  readonly group: GroupDto;
  readonly members: readonly BotDto[];
  readonly userContent: string;
  readonly attachments?: readonly AttachmentDto[];
  readonly mentionBotIds?: string[];
  readonly mentionAll?: boolean;
  readonly turnOverrides?: TurnOverrides;
  readonly router?: GroupResponderRouter;
  readonly logger?: FastifyBaseLogger;
}): Promise<PreparedGroupRelay | null> {
  if (input.members.length === 0) return null;
  let routingMembers = input.members;
  if (
    input.turnOverrides?.skillSlug &&
    resolveExplicitAddressedGroupMembers(
      input.members, input.userContent, input.mentionBotIds, input.mentionAll,
    ) === null
  ) {
    const skill = await input.repository.findSkillBySlugForUser(
      input.turnOverrides.skillSlug, input.group.userId,
    );
    routingMembers = skill
      ? input.members.filter((bot) => bot.skillIds.includes(skill.id))
      : [];
    if (routingMembers.length === 0) return null;
  }
  const history = await loadGroupMessages(input.repository, input.group.id);
  const needsConnectorNames =
    !input.mentionAll &&
    (!input.mentionBotIds || input.mentionBotIds.length === 0) &&
    routingMembers.length > 1 &&
    routingMembers.some((bot) => (bot.connectorIds?.length ?? 0) > 0);
  const connectorNamesById = needsConnectorNames
    ? Object.fromEntries(
        (await input.repository.listConnectorsByUserId(input.group.userId)).map((c) => [c.id, c.name]),
      )
    : undefined;
  const responders = await resolveGroupResponders({
    group: input.group, members: routingMembers, recentMessages: history,
    userMessage: input.userContent, attachments: input.attachments,
    ...(connectorNamesById ? { connectorNamesById } : {}),
    mentionBotIds: input.mentionBotIds, mentionAll: input.mentionAll,
    router: input.router, logger: input.logger,
  });
  const firstBot = responders[0];
  return firstBot ? { history, responders, firstBot } : null;
}

export interface CreateInitialGroupRunInput {
  readonly runId: string;
  readonly sessionId: string;
  readonly userId: string;
  readonly group: GroupDto;
  readonly members: readonly BotDto[];
  readonly firstBot: BotDto;
  readonly history: readonly ChatMessageDto[];
  readonly userContent: string;
  readonly userMessageId?: string;
  readonly continuationDepth?: number;
  readonly attachments?: readonly AttachmentRecord[];
  readonly routineMeta?: RoutineTriggerMeta;
  readonly routineModelTier?: ModelTier | null;
  readonly routineBudget?: RoutineBudgetOverride;
  readonly turnOverrides?: TurnOverrides;
  readonly clientTimezone?: string;
  readonly initialTaintSource?: TaintSource;
  readonly buffer: RunBuffer;
}

export function createInitialGroupRun(
  input: CreateInitialGroupRunInput,
): ActiveRun {
  const isContinuation = (input.continuationDepth ?? 0) > 0;
  const attachmentDtos = input.attachments?.map(toAttachmentDto);
  const userMessage: ChatMessageDto = {
    id: input.userMessageId ?? randomUUID(),
    role: 'user',
    content: isContinuation ? '' : input.userContent,
    ...(attachmentDtos && attachmentDtos.length > 0
      ? { attachments: attachmentDtos }
      : {}),
    ...(!isContinuation && input.routineMeta
      ? { routineMeta: input.routineMeta }
      : {}),
    createdAt: new Date().toISOString(),
  };
  return {
    runId: input.runId,
    sessionId: input.sessionId,
    userId: input.userId,
    botId: input.firstBot.id,
    bot: input.firstBot,
    groupId: input.group.id,
    ...(input.clientTimezone ? { clientTimezone: input.clientTimezone } : {}),
    systemPrompt: buildBotSystemPrompt(input.firstBot, {
      clientTimezone: input.clientTimezone,
      runtimeContextExtraLines: buildTurnOverrideRuntimeLines({
        turnOverrides: input.turnOverrides,
        bot: input.firstBot,
      }),
    }),
    systemPromptSuffix: buildGroupSystemPromptAddon(
      input.group,
      input.members,
      input.firstBot,
    ),
    persistBotSdkSession: false,
    prompt: buildGroupTurnPrompt({
      members: input.members,
      history: input.history,
      userContent: input.userContent,
    }),
    ...(input.continuationDepth !== undefined
      ? { continuationDepth: input.continuationDepth }
      : {}),
    ...(input.routineModelTier !== undefined
      ? { routineModelTier: input.routineModelTier }
      : {}),
    ...(input.routineBudget ? { routineBudget: input.routineBudget } : {}),
    ...(input.turnOverrides ? { turnOverrides: input.turnOverrides } : {}),
    ...(input.routineMeta ? { routineMeta: input.routineMeta } : {}),
    ...(input.attachments && input.attachments.length > 0
      ? { attachments: input.attachments }
      : {}),
    sdkSessionId: null,
    userMessage,
    controller: new AbortController(),
    taintTracker: new TurnTaintTracker(
      resolveInitialTaintSource(input.routineMeta, input.initialTaintSource),
    ),
    buffer: input.buffer,
    projection: EMPTY_RUN_PROJECTION,
  };
}

function buildStepRun(
  baseRun: ActiveRun,
  group: GroupDto,
  members: readonly BotDto[],
  bot: BotDto,
  history: readonly ChatMessageDto[],
): ActiveRun {
  return {
    ...baseRun,
    botId: bot.id,
    bot,
    systemPrompt: buildBotSystemPrompt(bot, {
      clientTimezone: baseRun.clientTimezone,
      runtimeContextExtraLines: buildTurnOverrideRuntimeLines({
        turnOverrides: baseRun.turnOverrides,
        bot,
      }),
    }),
    systemPromptSuffix: buildGroupSystemPromptAddon(group, members, bot),
    persistBotSdkSession: false,
    prompt: buildGroupTurnPrompt({
      members,
      history,
      userContent: baseRun.userMessage.content,
    }),
    sdkSessionId: null,
    isGroupRelayStep: true,
    projection: EMPTY_RUN_PROJECTION,
  };
}

async function dropRelayLeases(
  host: GroupRelayHost,
  sessionId: string,
  mutatedBotIds: ReadonlySet<string>,
): Promise<void> {
  await host.leases.drop(sessionId);
  if (mutatedBotIds.size > 0) {
    await Promise.all([...mutatedBotIds].map((id) => host.leases.dropByBotId(id, sessionId)));
  }
}

async function finishCancelledGroupRelay(input: {
  readonly host: GroupRelayHost;
  readonly run: OpenedRun;
  readonly message: ChatMessageDto;
  readonly budgetStop?: RunBudgetStopInfo;
  readonly mutatedBotIds: ReadonlySet<string>;
}): Promise<void> {
  const { host, run, message, budgetStop, mutatedBotIds } = input;
  await dropRelayLeases(host, run.sessionId, mutatedBotIds);
  const failure = budgetStop ? budgetStopToRunFailure(budgetStop) : undefined;
  await host.finish(run, 'cancelled', failure);
  host.publishOutcome(run, 'cancelled', {
    event: 'chat.run.cancelled',
    payload: { sessionId: run.sessionId, runId: run.runId, message, ...(budgetStop ? { budgetStop } : {}) },
  });
}

/**
 * Executes a multi-Bot serial relay within one group run. Each responder sees
 * the shared group history including earlier responders' replies from this same
 * turn, and emits `chat.relay.step` before handing off to the next Bot.
 */
export async function executeGroupRelayRun(
  input: GroupRelayInput,
): Promise<{ readonly continuationBotId?: string }> {
  const { group, members, responders, runDeps, host } = input;
  const history: ChatMessageDto[] = [...input.initialHistory];
  let stepApprovalGate: ((request: RunBudgetApprovalRequest) => Promise<RunBudgetApprovalDecision>) | undefined;
  const effectiveBudget = resolveEffectiveGroupRunBudget({
    isRoutine: input.initialRun.routineMeta !== undefined,
    responders: responders.map((bot) => ({ maxSteps: bot.maxSteps ?? null, maxSpendUsd: bot.maxSpendUsd ?? null })),
    routine: input.initialRun.routineBudget ?? null,
    defaults: runDeps.runBudgetDefaults,
  });
  const budgetGuard = new RunBudgetGuard({
    maxSteps: effectiveBudget.maxSteps,
    maxSpendUsd: effectiveBudget.maxSpendUsd,
    loopThresholds: runDeps.loopThresholds,
    requestApproval: runDeps.approvalCoordinator
      ? async (request) => (stepApprovalGate ? stepApprovalGate(request) : 'stop')
      : undefined,
  });
  let currentRun: ActiveRun = { ...input.initialRun, runBudgetGuard: budgetGuard };
  let continuationBotId: string | undefined;

  try {
    if (currentRun.userMessage.content.length > 0 || (currentRun.userMessage.attachments?.length ?? 0) > 0) {
      await appendGroupMessage(host.repository, group.id, currentRun.userMessage);
      history.push(currentRun.userMessage);
    }

    for (let i = 0; i < responders.length; i += 1) {
      const bot = responders[i]!;
      const stepStartedAt = new Date().toISOString();
      budgetGuard.resetLoopStreaks();
      currentRun = i === 0 ? currentRun : buildStepRun(currentRun, group, members, bot, history);
      host.track(currentRun);

      let result;
      try {
        result = await streamRunTurn(currentRun, runDeps, {
          onOpen: (opened, approvalSink) => {
            currentRun = opened;
            host.track(opened);
            stepApprovalGate = buildRunBudgetApprovalGate(
              opened,
              runDeps,
              approvalSink,
            );
          },
          onEvent: (streamed, event) => {
            const next = host.publishRunEvent(streamed, event);
            currentRun = next;
            return next;
          },
        });
      } finally {
        stepApprovalGate = undefined;
      }

      if (result.kind === 'cancelled') {
        if (result.estimatedCostUsd !== undefined) {
          budgetGuard.recordStepSpendUsd(result.estimatedCostUsd);
        }
        const budgetStop =
          result.budgetStop ?? budgetGuard.getBudgetStop() ?? undefined;
        const stoppedAt = new Date().toISOString();
        const toolCalls = stopRunningToolCalls(
          stripSyntheticBudgetApprovalToolCalls(result.run.projection.toolCalls),
          stoppedAt,
        );
        const runTrace = buildTurnRunTrace(
          toolCalls,
          stepStartedAt,
          stoppedAt,
          budgetStop,
        );
        const partialMessage: ChatMessageDto = {
          ...toAssistantMessage({ ...result.run.projection, toolCalls }, randomUUID()),
          senderBotId: bot.id,
          ...(runTrace ? { runTrace } : {}),
        };
        if (
          partialMessage.content.length > 0 ||
          (partialMessage.toolCalls && partialMessage.toolCalls.length > 0) ||
          budgetStop !== undefined
        ) {
          await appendGroupMessage(host.repository, group.id, partialMessage);
        }
        await finishCancelledGroupRelay({
          host,
          run: result.run,
          message: partialMessage,
          budgetStop,
          mutatedBotIds: result.mutatedBotIds,
        });
        return {};
      }

      if (result.kind === 'failed') {
        await settleFailedRun(
          host,
          result.run,
          result.error,
          result.mutatedBotIds,
        );
        return {};
      }

      if (result.estimatedCostUsd !== undefined) {
        budgetGuard.recordStepSpendUsd(result.estimatedCostUsd);
      }
      if (result.continuationRequested) {
        continuationBotId = bot.id;
      }

      const completedAt = result.message.createdAt || new Date().toISOString();
      const mergedMessage = mergeProjectionToolCalls(
        result.message,
        stripSyntheticBudgetApprovalToolCalls(result.run.projection.toolCalls),
      );
      const nextBot = responders[i + 1];
      const spendStop =
        nextBot !== undefined &&
        !currentRun.controller.signal.aborted &&
        budgetGuard.isSpendExhausted()
          ? budgetGuard.latchBudgetStop(
              buildBudgetStopInfo({
                reason: 'spend_cap',
                stepsUsed: budgetGuard.stepsUsed,
                stepCap: budgetGuard.effectiveMaxSteps,
                spendCapUsd: budgetGuard.maxSpendUsd,
                estimatedCostUsd: budgetGuard.getSpentUsd(),
              }),
            )
          : undefined;
      const runTrace = buildTurnRunTrace(
        mergedMessage.toolCalls ?? [],
        stepStartedAt,
        completedAt,
        spendStop,
      );
      const completedMessage: ChatMessageDto = {
        ...mergedMessage,
        senderBotId: bot.id,
        ...(runTrace ? { runTrace } : {}),
      };
      await appendGroupMessage(host.repository, group.id, completedMessage);
      history.push(completedMessage);

      if (spendStop) {
        await finishCancelledGroupRelay({
          host,
          run: result.run,
          message: completedMessage,
          budgetStop: spendStop,
          mutatedBotIds: result.mutatedBotIds,
        });
        return {};
      }

      // Drop this responder's temporary lease so the next responder starts clean.
      await dropRelayLeases(host, currentRun.sessionId, result.mutatedBotIds);

      if (nextBot && !currentRun.controller.signal.aborted) {
        currentRun = buildStepRun(currentRun, group, members, nextBot, history);
        host.track(currentRun);
        host.publish(currentRun, {
          event: 'chat.relay.step',
          payload: {
            sessionId: currentRun.sessionId,
            runId: currentRun.runId,
            completedMessage,
            nextBotId: nextBot.id,
          },
        });
        continue;
      }

      await host.sessionStore.settle();
      await host.finish(result.run, 'completed');
      host.publishOutcome(result.run, 'completed', {
        event: 'chat.run.completed',
        payload: {
          sessionId: currentRun.sessionId,
          runId: currentRun.runId,
          message: completedMessage,
        },
      });
      return { continuationBotId };
    }
    return { continuationBotId };
  } catch (err) {
    await settleFailedRun(host, currentRun, err, new Set());
    return {};
  }
}

export async function launchGroupChatTurn(input: {
  readonly runId: string;
  readonly sessionId: string;
  readonly userId: string;
  readonly group: GroupDto;
  readonly members: readonly BotDto[];
  readonly prepared: PreparedGroupRelay;
  readonly content: string;
  readonly uniqueAttIds: readonly string[];
  readonly continuationDepth?: number;
  readonly routineMeta?: RoutineTriggerMeta;
  readonly routineModelTier?: ModelTier | null;
  readonly routineBudget?: RoutineBudgetOverride;
  readonly turnOverrides?: TurnOverrides;
  readonly clientTimezone?: string;
  readonly initialTaintSource?: TaintSource;
  readonly runDeps: RunTurnDeps;
  readonly host: GroupRelayHost;
  readonly onSettled: (
    sessionId: string,
    runId: string,
    continuation?: {
      readonly depth: number;
      readonly botId: string;
      readonly routineModelTier?: ModelTier | null;
      readonly routineBudget?: RoutineBudgetOverride;
      readonly routineMeta?: RoutineTriggerMeta;
      readonly taintSource?: TaintSource;
    },
    taintSource?: TaintSource,
  ) => void;
}): Promise<TrackedRun> {
  const { firstBot, responders, history } = input.prepared;
  const userMessageId = randomUUID();
  const boundAttachments = await bindTurnAttachments(input.host.repository, {
    runId: input.runId,
    userId: input.userId,
    scopeType: 'group',
    sessionId: input.sessionId,
    messageId: userMessageId,
    attachmentIds: input.uniqueAttIds,
  });
  const buffer = input.host.runLog.begin(input.sessionId, input.runId);
  const run = createInitialGroupRun({
    runId: input.runId,
    sessionId: input.sessionId,
    userId: input.userId,
    group: input.group,
    members: input.members,
    firstBot,
    history,
    userContent: input.content,
    userMessageId,
    continuationDepth: input.continuationDepth,
    attachments: boundAttachments,
    routineMeta: input.routineMeta,
    routineModelTier: input.routineModelTier,
    routineBudget: input.routineBudget,
    turnOverrides: input.turnOverrides,
    clientTimezone: input.clientTimezone,
    initialTaintSource: input.initialTaintSource,
    buffer,
  });
  let continuationBotId: string | undefined;
  const done = executeGroupRelayRun({
    group: input.group,
    members: input.members,
    responders,
    initialHistory: history,
    initialRun: run,
    runDeps: input.runDeps,
    host: input.host,
  })
    .then((outcome) => {
      continuationBotId = outcome.continuationBotId;
    })
    .catch((err: unknown) => {
      input.host.logger.error({ err, runId: run.runId }, 'Group chat run crashed');
    })
    .finally(() => {
      const taintSource = run.taintTracker.getSource();
      input.onSettled(
        input.sessionId,
        run.runId,
        continuationBotId
          ? {
              depth: run.continuationDepth ?? 0,
              botId: continuationBotId,
              ...(run.routineModelTier !== undefined
                ? { routineModelTier: run.routineModelTier }
                : {}),
              ...(run.routineBudget ? { routineBudget: run.routineBudget } : {}),
              ...(run.routineMeta ? { routineMeta: run.routineMeta } : {}),
              ...(taintSource ? { taintSource } : {}),
            }
          : undefined,
        taintSource,
      );
    });
  return { run, done, groupBaselineCount: history.length };
}
