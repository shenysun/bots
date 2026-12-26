import type { AttachmentRecord } from '../repositories/attachment-types.js';
import {
  DEFAULT_RUN_BUDGET_DEFAULTS,
  type RunBudgetDefaults,
} from '../config/env.js';
import { evaluateModelTierPreflight } from './model-tiers.js';
import type { ChatSendInput } from './pending-messages.js';
import type { RunTurnDeps } from './run-turn.js';
import type { SessionLeaseManager } from './session-leases.js';
import type {
  RunSeed,
  SessionOrchestratorOptions,
} from './session-orchestrator-types.js';
import type { SessionScope } from './session-scope.js';
import {
  buildBotSystemPrompt,
  resolveEffectiveTimezone,
} from './system-prompt.js';
import { buildTurnOverrideRuntimeLines } from './turn-overrides.js';

function normalizeRunBudgetDefaults(
  defaults?: Partial<RunBudgetDefaults>,
): RunBudgetDefaults | undefined {
  if (!defaults) {
    return undefined;
  }
  return {
    interactiveMaxSteps:
      defaults.interactiveMaxSteps ??
      DEFAULT_RUN_BUDGET_DEFAULTS.interactiveMaxSteps,
    interactiveMaxSpendUsd:
      defaults.interactiveMaxSpendUsd !== undefined
        ? defaults.interactiveMaxSpendUsd
        : DEFAULT_RUN_BUDGET_DEFAULTS.interactiveMaxSpendUsd,
    routineMaxSteps:
      defaults.routineMaxSteps ?? DEFAULT_RUN_BUDGET_DEFAULTS.routineMaxSteps,
    routineMaxSpendUsd:
      defaults.routineMaxSpendUsd !== undefined
        ? defaults.routineMaxSpendUsd
        : DEFAULT_RUN_BUDGET_DEFAULTS.routineMaxSpendUsd,
  };
}

export function buildOrchestratorRunTurnDeps(
  options: SessionOrchestratorOptions,
  leases: SessionLeaseManager,
  onConnectorSetupPrompted: RunTurnDeps['onConnectorSetupPrompted'],
): RunTurnDeps {
  const modelTiers =
    options.modelTiers ?? options.modelTierPreflight?.tiers ?? {};
  const modelTierPreflight =
    options.modelTierPreflight ??
    evaluateModelTierPreflight(options.model, modelTiers);
  return {
    repository: options.repository,
    sessionStore: options.sessionStore,
    runner: options.runner,
    registry: options.registry,
    model: options.model,
    modelTiers,
    modelTierPreflight,
    runBudgetDefaults: normalizeRunBudgetDefaults(options.runBudgetDefaults),
    leases,
    cloudSandboxManager: options.cloudSandboxManager,
    executionTargetRouter: options.executionTargetRouter,
    approvalCoordinator: options.approvalCoordinator,
    handoffRegistry: options.handoffRegistry,
    machineRegistry: options.machineRegistry,
    connectorEncryptionKey: options.connectorEncryptionKey,
    connectorOAuthService: options.connectorOAuthService,
    memoryProvider: options.memoryProvider,
    attachmentStorage: options.attachmentStorage,
    attachmentSignedUrlTtlSec: options.attachmentSignedUrlTtlSec,
    routineRuntime: options.routineRuntime,
    loopThresholds: options.loopThresholds,
    logger: options.logger,
    onApprovalRequested: options.onApprovalRequested,
    onConnectorSetupPrompted,
  };
}

export function buildThreadLaunchSeed(input: {
  readonly runId: string;
  readonly sessionId: string;
  readonly userId: string;
  readonly scope: Extract<SessionScope, { kind: 'dm' }>;
  readonly sendInput: ChatSendInput;
  readonly userMessageId: string;
  readonly boundAttachments: readonly AttachmentRecord[];
}): RunSeed {
  const {
    runId,
    sessionId,
    userId,
    scope,
    sendInput,
    userMessageId,
    boundAttachments,
  } = input;
  const clientTimezone = resolveEffectiveTimezone(sendInput.clientTimezone);
  const runtimeContextExtraLines = buildTurnOverrideRuntimeLines({
    turnOverrides: sendInput.turnOverrides,
    bot: scope.bot,
  });
  return {
    runId,
    sessionId,
    userId,
    botId: scope.bot.id,
    bot: scope.bot,
    clientTimezone,
    systemPrompt: buildBotSystemPrompt(scope.bot, {
      clientTimezone,
      runtimeContextExtraLines,
    }),
    prompt: sendInput.content,
    userMessageId,
    routineMeta: sendInput.routineMeta,
    ...(sendInput.routineModelTier !== undefined
      ? { routineModelTier: sendInput.routineModelTier }
      : {}),
    ...(sendInput.routineBudget
      ? { routineBudget: sendInput.routineBudget }
      : {}),
    ...(sendInput.turnOverrides
      ? { turnOverrides: sendInput.turnOverrides }
      : {}),
    ...(boundAttachments.length > 0 ? { attachments: boundAttachments } : {}),
    sdkSessionId: scope.botRecord.sdkSessionId,
  };
}
