import type {
  BotDto,
  TargetPreference,
  TurnOverrides,
  TurnTargetOverride,
} from '@bots/protocol';
import type { ResolvedExecutionTarget } from '../execution/execution-target-router.js';
import type { AttachmentRecord } from '../repositories/attachment-types.js';
import type { BotsRepository } from '../repositories/types.js';
import { extractInlineMentionBotIds } from './group-router.js';
import { evaluateModelTierPreflight } from './model-tiers.js';
import type { ChatSendInput } from './pending-messages.js';
import type { RunTurnDeps } from './run-turn.js';
import { InvalidTurnOverrideError } from './session-errors.js';
import type { SessionLeaseManager } from './session-leases.js';
import type { RunSeed, SessionOrchestratorOptions } from './session-orchestrator-types.js';
import type { SessionScope } from './session-scope.js';
import {
  buildBotSystemPrompt,
  resolveEffectiveTimezone,
} from './system-prompt.js';

export interface EffectiveTargetPrefs {
  readonly targetPreference: TargetPreference;
  readonly preferredMachineId: string | null;
  readonly strictPreferredMachine: boolean;
}

export function resolveEffectiveTargetPrefs(
  bot: Pick<BotDto, 'targetPreference' | 'preferredMachineId'>,
  targetOverride?: TurnTargetOverride,
): EffectiveTargetPrefs {
  if (!targetOverride) {
    return {
      targetPreference: bot.targetPreference,
      preferredMachineId: bot.preferredMachineId ?? null,
      strictPreferredMachine: false,
    };
  }
  const { targetPreference } = targetOverride;
  let preferredMachineId: string | null;
  if (targetPreference === 'cloud_only') {
    preferredMachineId = null;
  } else if (targetOverride.preferredMachineId === undefined) {
    preferredMachineId = bot.preferredMachineId ?? null;
  } else {
    preferredMachineId = targetOverride.preferredMachineId;
  }
  return {
    targetPreference,
    preferredMachineId,
    strictPreferredMachine:
      typeof targetOverride.preferredMachineId === 'string' &&
      targetPreference === 'prefer_desktop',
  };
}

function dedupeMembersByIds(
  candidateIds: readonly string[],
  members: readonly BotDto[],
): BotDto[] {
  const byId = new Map(members.map((bot) => [bot.id, bot]));
  const seen = new Set<string>();
  const resolved: BotDto[] = [];
  for (const id of candidateIds) {
    if (seen.has(id)) continue;
    const bot = byId.get(id);
    if (!bot) continue;
    seen.add(id);
    resolved.push(bot);
  }
  return resolved;
}

/**
 * Returns the explicitly addressed members for a Group message (`@all`,
 * `mentionBotIds`, or inline `@BotName`), or `null` when auto-routing applies.
 */
export function resolveExplicitAddressedGroupMembers(
  members: readonly BotDto[],
  content?: string,
  mentionBotIds?: readonly string[],
  mentionAll?: boolean,
): BotDto[] | null {
  if (mentionAll) {
    return [...members];
  }
  if (mentionBotIds && mentionBotIds.length > 0) {
    const explicit = dedupeMembersByIds(mentionBotIds, members);
    if (explicit.length > 0) {
      return explicit;
    }
  }
  if (content) {
    const inlineIds = extractInlineMentionBotIds(content, members);
    if (inlineIds.length > 0) {
      const explicit = dedupeMembersByIds(inlineIds, members);
      if (explicit.length > 0) {
        return explicit;
      }
    }
  }
  return null;
}

export interface ValidateTurnOverridesInput {
  readonly repository: BotsRepository;
  readonly userId: string;
  readonly scope: SessionScope;
  readonly turnOverrides?: TurnOverrides;
  readonly content?: string;
  readonly mentionBotIds?: readonly string[];
  readonly mentionAll?: boolean;
}

/**
 * Validates per-turn overrides against the authenticated user and target scope
 * (both 1v1 Bot Thread and multi-Bot Group) before unarchive or run claim.
 */
export async function validateTurnOverridesForScope(
  input: ValidateTurnOverridesInput,
): Promise<void> {
  const { repository, userId, scope, turnOverrides } = input;
  if (!turnOverrides) {
    return;
  }

  const preferredMachineId = turnOverrides.target?.preferredMachineId;
  if (typeof preferredMachineId === 'string') {
    const hosts = await repository.listDesktopHostsByUserId(userId);
    if (!hosts.some((host) => host.machineId === preferredMachineId)) {
      throw new InvalidTurnOverrideError(
        `Desktop host "${preferredMachineId}" was not found for this account.`,
      );
    }
  }

  if (turnOverrides.skillSlug) {
    const { skillSlug } = turnOverrides;
    const skill = await repository.findSkillBySlugForUser(skillSlug, userId);
    if (!skill) {
      throw new InvalidTurnOverrideError(
        `Skill "${skillSlug}" was not found for this account.`,
      );
    }
    if (scope.kind === 'dm') {
      if (!scope.bot.skillIds.includes(skill.id)) {
        throw new InvalidTurnOverrideError(
          `Skill "${skillSlug}" is not mounted on Bot "${scope.bot.name}".`,
        );
      }
      return;
    }
    const explicitMembers = resolveExplicitAddressedGroupMembers(
      scope.members,
      input.content,
      input.mentionBotIds,
      input.mentionAll,
    );
    if (explicitMembers !== null) {
      if (explicitMembers.length === 0) {
        throw new InvalidTurnOverrideError(
          `Skill "${skillSlug}" is not mounted on any member of Group "${scope.group.name}".`,
        );
      }
      const missing = explicitMembers.filter(
        (member) => !member.skillIds.includes(skill.id),
      );
      if (missing.length > 0) {
        const names = missing.map((member) => member.name).join(', ');
        throw new InvalidTurnOverrideError(
          `Skill "${skillSlug}" is not mounted on addressed Bot(s): ${names}.`,
        );
      }
      return;
    }
    const eligible = scope.members.filter((member) =>
      member.skillIds.includes(skill.id),
    );
    if (eligible.length === 0) {
      throw new InvalidTurnOverrideError(
        `Skill "${skillSlug}" is not mounted on any member of Group "${scope.group.name}".`,
      );
    }
  }
}

function sanitizeInline(raw: string): string {
  return raw.replace(/[\x00-\x1f\x7f`]/g, ' ').trim();
}

export function buildTurnOverrideRuntimeLines(input: {
  readonly turnOverrides?: TurnOverrides;
  readonly bot: Pick<BotDto, 'executionEnabled'>;
  readonly resolvedExecutionTarget?: ResolvedExecutionTarget | null;
}): string[] {
  const { turnOverrides, bot, resolvedExecutionTarget } = input;
  if (!turnOverrides) {
    return [];
  }
  const lines: string[] = [];

  if (turnOverrides.target) {
    const pref = turnOverrides.target.targetPreference;
    if (!bot.executionEnabled) {
      lines.push(
        `- Per-turn Execution Target override (\`${pref}\`) was requested, but remote execution is disabled for this Bot (\`executionEnabled: false\`); execution tools remain disabled for this turn.`,
      );
    } else if (resolvedExecutionTarget?.kind === 'cloud_sandbox') {
      lines.push(
        `- Per-turn Execution Target override: \`${pref}\` (locked to Personal Cloud Sandbox for this turn only; persisted Bot settings are unchanged).`,
      );
    } else if (resolvedExecutionTarget?.kind === 'desktop_host') {
      if (resolvedExecutionTarget.available) {
        const label = sanitizeInline(
          resolvedExecutionTarget.machineLabel ??
            resolvedExecutionTarget.machineId ??
            'Desktop Host',
        );
        lines.push(
          `- Per-turn Execution Target override: \`${pref}\` (locked to Desktop Host ${JSON.stringify(label)} for this turn only; persisted Bot settings are unchanged).`,
        );
      } else {
        lines.push(
          `- Per-turn Execution Target override: \`${pref}\` (Desktop Host unavailable for this turn only; persisted Bot settings are unchanged).`,
        );
      }
    } else {
      lines.push(
        `- Per-turn Execution Target override: \`${pref}\` (applies to this turn only; persisted Bot settings are unchanged).`,
      );
    }
  }

  if (turnOverrides.skillSlug) {
    const slug = sanitizeInline(turnOverrides.skillSlug);
    lines.push(
      `- Per-turn Skill request: The user explicitly invoked \`/skill ${slug}\` for this turn. Use the native \`Skill\` tool to load \`${slug}\` and follow its instructions.`,
    );
  }

  return lines;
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
  const { runId, sessionId, userId, scope, sendInput, userMessageId, boundAttachments } = input;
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
    ...(sendInput.turnOverrides
      ? { turnOverrides: sendInput.turnOverrides }
      : {}),
    ...(boundAttachments.length > 0 ? { attachments: boundAttachments } : {}),
    sdkSessionId: scope.botRecord.sdkSessionId,
  };
}
