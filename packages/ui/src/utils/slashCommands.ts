import type { ClientState } from '@bots/client-core';
import type {
  BotDto,
  DesktopHostDto,
  ModelTier,
  ModelTierStatuses,
  SkillDto,
  TurnModelTierOverride,
  TurnOverrides,
  TurnTargetOverride,
} from '@bots/protocol';
import {
  formatModelTier,
  formatModelTierWarningSummary,
  resolveModelTierWarnings,
} from './formatModelTier.js';
import { formatTargetPreference } from './formatTargetPreference.js';
import type { MentionCandidate } from './groupMentions.js';

export type SlashCommandName = 'skill' | 'target' | 'tier' | 'help';
export type SlashOptionCommand = 'skill' | 'target' | 'tier';
export type SlashBadgeTone = 'neutral' | 'success' | 'warning';

export interface SlashAutocompleteCandidate {
  readonly kind: 'slash-command' | 'slash-option';
  readonly key: string;
  readonly label: string;
  readonly description: string;
  readonly badge?: string;
  readonly badgeTone?: SlashBadgeTone;
  readonly command: SlashCommandName;
  readonly insertText?: string;
  readonly skillSlug?: string;
  readonly target?: TurnTargetOverride;
  readonly modelTier?: TurnModelTierOverride;
}

export type AutocompleteCandidate = MentionCandidate | SlashAutocompleteCandidate;

export interface ComposerSlashContext {
  readonly mountedSkills: readonly SkillDto[];
  readonly machines: readonly DesktopHostDto[];
  readonly modelTierStatuses: ModelTierStatuses | null;
  readonly executionDisabledHint: boolean;
}

export const EMPTY_COMPOSER_SLASH_CONTEXT: ComposerSlashContext = {
  mountedSkills: [],
  machines: [],
  modelTierStatuses: null,
  executionDisabledHint: false,
};

export type SlashQuery =
  | {
      readonly stage: 'command';
      readonly start: number;
      readonly end: number;
      readonly query: string;
    }
  | {
      readonly stage: 'option';
      readonly command: SlashOptionCommand;
      readonly start: number;
      readonly end: number;
      readonly query: string;
    };

export interface ExtractedSlashDirectives {
  readonly remainingText: string;
  readonly skillSlug?: string;
  readonly target?: TurnTargetOverride;
  readonly modelTier?: TurnModelTierOverride;
  readonly isHelpOnly: boolean;
  readonly matchedCount: number;
}

export interface TurnOverrideTag {
  readonly kind: 'skill' | 'target' | 'tier';
  readonly label: string;
}

const SLASH_OPTION_COMMANDS = new Set<string>(['skill', 'target', 'tier']);

const TIER_OPTIONS: ReadonlyArray<{
  readonly keyword: string;
  readonly modelTier: TurnModelTierOverride;
  readonly description: string;
}> = [
  { keyword: 'fast', modelTier: 'fast', description: 'Fast · 快速响应' },
  { keyword: 'balanced', modelTier: 'balanced', description: 'Balanced · 均衡能力' },
  { keyword: 'deep', modelTier: 'deep', description: 'Deep · 深度推理' },
  { keyword: 'default', modelTier: null, description: 'Default · 使用全局默认模型' },
];

const TIER_BY_KEYWORD: Readonly<Record<string, TurnModelTierOverride>> = {
  fast: 'fast',
  balanced: 'balanced',
  deep: 'deep',
  default: null,
};

const STATIC_TARGET_BY_KEYWORD: Readonly<Record<string, TurnTargetOverride>> = {
  auto: { targetPreference: 'auto' },
  cloud: { targetPreference: 'cloud_only' },
  cloud_only: { targetPreference: 'cloud_only' },
  desktop: { targetPreference: 'prefer_desktop' },
  prefer_desktop: { targetPreference: 'prefer_desktop' },
};

export function buildComposerSlashContext(
  state: Pick<ClientState, 'skills' | 'machines' | 'modelTierStatuses'>,
  activeBot: BotDto | null,
  groupMembers: readonly BotDto[],
): ComposerSlashContext {
  const skillIds = new Set<string>();
  if (activeBot) {
    for (const id of activeBot.skillIds ?? []) {
      skillIds.add(id);
    }
  } else {
    for (const member of groupMembers) {
      for (const id of member.skillIds ?? []) {
        skillIds.add(id);
      }
    }
  }

  return {
    mountedSkills: state.skills.filter((s) => skillIds.has(s.id)),
    machines: state.machines,
    modelTierStatuses: state.modelTierStatuses,
    executionDisabledHint: activeBot !== null && !activeBot.executionEnabled,
  };
}

/**
 * Detects an active leading `/command` or `/command arg` query ending at `caretIndex`,
 * ignoring leading spaces. Returns null once the user moves past the command argument
 * into regular message prose.
 */
export function findActiveSlashQuery(
  text: string,
  caretIndex: number,
  machines: readonly DesktopHostDto[] = [],
): SlashQuery | null {
  const safeCaret = Math.max(0, Math.min(caretIndex, text.length));
  const beforeCaret = text.slice(0, safeCaret);
  if (/[\r\n]/.test(beforeCaret)) return null;

  const match = /^([ \t]*)\/(.*)$/.exec(beforeCaret);
  if (!match) return null;

  const start = match[1]!.length;
  const rest = match[2]!;
  const spaceIdx = rest.search(/[ \t]/);
  if (spaceIdx === -1) {
    return { stage: 'command', start, end: safeCaret, query: rest };
  }

  const cmd = rest.slice(0, spaceIdx).toLowerCase();
  if (!SLASH_OPTION_COMMANDS.has(cmd)) return null;

  const argPart = rest.slice(spaceIdx).replace(/^[ \t]+/, '');
  if (cmd !== 'target' && /[ \t]/.test(argPart)) {
    return null;
  }
  if (cmd === 'target' && /[ \t]/.test(argPart)) {
    const needle = argPart.toLowerCase();
    const matchesHost = machines.some(
      (m) =>
        m.label.toLowerCase().includes(needle) ||
        m.machineId.toLowerCase().includes(needle),
    );
    if (!matchesHost) return null;
  }

  return {
    stage: 'option',
    command: cmd as SlashOptionCommand,
    start,
    end: safeCaret,
    query: argPart,
  };
}

function buildStage1Candidates(
  query: string,
  context: ComposerSlashContext,
): SlashAutocompleteCandidate[] {
  const needle = query.trim().toLowerCase();
  const disabled = context.executionDisabledHint
    ? { badge: '执行已关闭', badgeTone: 'warning' as const }
    : {};
  const all: SlashAutocompleteCandidate[] = [
    { kind: 'slash-command', key: 'slash:skill', label: 'skill', description: '本次对话调用已挂载 Skill', command: 'skill', insertText: '/skill ' },
    { kind: 'slash-command', key: 'slash:target', label: 'target', description: '指定本次执行环境', ...disabled, command: 'target', insertText: '/target ' },
    { kind: 'slash-command', key: 'slash:tier', label: 'tier', description: '覆盖本次模型档位', command: 'tier', insertText: '/tier ' },
    { kind: 'slash-command', key: 'slash:help', label: 'help', description: '查看快捷指令说明', command: 'help' },
  ];
  return all.filter((c) => needle.length === 0 || c.label.startsWith(needle));
}

function buildSkillCandidates(
  query: string,
  context: ComposerSlashContext,
): SlashAutocompleteCandidate[] {
  const needle = query.trim().toLowerCase();
  return context.mountedSkills
    .filter(
      (s) =>
        needle.length === 0 ||
        s.slug.toLowerCase().includes(needle) ||
        s.name.toLowerCase().includes(needle),
    )
    .map((s) => ({
      kind: 'slash-option',
      key: `slash:skill:${s.slug}`,
      label: s.slug,
      description: s.description || s.name,
      command: 'skill',
      skillSlug: s.slug,
    }));
}

function buildTargetCandidates(
  query: string,
  context: ComposerSlashContext,
): SlashAutocompleteCandidate[] {
  const needle = query.trim().toLowerCase();
  const disabledBadge = context.executionDisabledHint
    ? { badge: '执行已关闭', badgeTone: 'warning' as const }
    : {};
  const disabledNote = context.executionDisabledHint
    ? ' · 当前 Bot 未开启执行工具'
    : '';

  const candidates: Array<{ matchText: string; candidate: SlashAutocompleteCandidate }> = [
    {
      matchText: 'auto 自动选择',
      candidate: { kind: 'slash-option', key: 'slash:target:auto', label: 'auto', description: `自动选择（优先桌面，否则云端）${disabledNote}`, ...disabledBadge, command: 'target', target: { targetPreference: 'auto' } },
    },
    {
      matchText: 'cloud cloud_only 仅云端',
      candidate: { kind: 'slash-option', key: 'slash:target:cloud', label: 'cloud', description: `仅云端沙箱${disabledNote}`, ...disabledBadge, command: 'target', target: { targetPreference: 'cloud_only' } },
    },
    {
      matchText: 'desktop prefer_desktop 优先桌面',
      candidate: { kind: 'slash-option', key: 'slash:target:desktop', label: 'desktop', description: `优先桌面宿主${disabledNote}`, ...disabledBadge, command: 'target', target: { targetPreference: 'prefer_desktop' } },
    },
  ];

  for (const host of context.machines) {
    const statusBadge = !host.online
      ? { badge: '离线', badgeTone: 'neutral' as const }
      : host.remoteUseEnabled
        ? { badge: '在线', badgeTone: 'success' as const }
        : { badge: '远程已关闭', badgeTone: 'warning' as const };
    candidates.push({
      matchText: `${host.label} ${host.machineId}`.toLowerCase(),
      candidate: {
        kind: 'slash-option',
        key: `slash:target:machine:${host.machineId}`,
        label: host.label,
        description: `桌面宿主 · ${host.machineId}${disabledNote}`,
        ...statusBadge,
        command: 'target',
        target: { targetPreference: 'prefer_desktop', preferredMachineId: host.machineId },
      },
    });
  }

  return candidates
    .filter((entry) => needle.length === 0 || entry.matchText.includes(needle))
    .map((entry) => entry.candidate);
}

function buildTierCandidates(
  query: string,
  context: ComposerSlashContext,
): SlashAutocompleteCandidate[] {
  const needle = query.trim().toLowerCase();
  return TIER_OPTIONS.filter(
    (opt) => needle.length === 0 || opt.keyword.includes(needle),
  ).map((opt) => {
    const warnings = resolveModelTierWarnings(
      opt.modelTier,
      context.modelTierStatuses,
    );
    const warningSummary = formatModelTierWarningSummary(warnings);
    let badge: string | undefined;
    let badgeTone: SlashBadgeTone | undefined;
    if (warnings.length > 0) {
      badge = warnings.includes('unmapped_tier') ? '未配置' : '需注意';
      badgeTone = 'warning';
    } else if (context.modelTierStatuses) {
      badge = opt.modelTier === null ? '默认' : '已配置';
      badgeTone = opt.modelTier === null ? 'neutral' : 'success';
    }
    return {
      kind: 'slash-option',
      key: `slash:tier:${opt.keyword}`,
      label: opt.keyword,
      description: warningSummary
        ? `${opt.description} · ${warningSummary}`
        : opt.description,
      ...(badge ? { badge, badgeTone } : {}),
      command: 'tier',
      modelTier: opt.modelTier,
    };
  });
}

export function buildSlashCandidates(
  query: SlashQuery,
  context: ComposerSlashContext,
): SlashAutocompleteCandidate[] {
  if (query.stage === 'command') {
    return buildStage1Candidates(query.query, context);
  }
  switch (query.command) {
    case 'skill':
      return buildSkillCandidates(query.query, context);
    case 'target':
      return buildTargetCandidates(query.query, context);
    case 'tier':
      return buildTierCandidates(query.query, context);
  }
}

function matchTargetArgument(
  afterCmd: string,
  machines: readonly DesktopHostDto[],
): { target: TurnTargetOverride; consumed: number } | null {
  const tokenMatch = /^(\S+)(?=\s|$)/.exec(afterCmd);
  if (tokenMatch) {
    const staticTarget = STATIC_TARGET_BY_KEYWORD[tokenMatch[1]!.toLowerCase()];
    if (staticTarget) {
      return { target: staticTarget, consumed: tokenMatch[1]!.length };
    }
  }

  // Match registered Desktop Host by label or machineId (longest match first)
  const hostMatchers = machines
    .flatMap((host) => [
      { key: host.label, host },
      { key: host.machineId, host },
    ])
    .sort((a, b) => b.key.length - a.key.length);

  const lower = afterCmd.toLowerCase();
  for (const { key, host } of hostMatchers) {
    const keyLower = key.toLowerCase();
    if (!lower.startsWith(keyLower)) continue;
    const nextChar = afterCmd[key.length];
    if (nextChar !== undefined && !/\s/.test(nextChar)) continue;
    return {
      target: {
        targetPreference: 'prefer_desktop',
        preferredMachineId: host.machineId,
      },
      consumed: key.length,
    };
  }
  return null;
}

/**
 * Extracts exact valid leading `/skill`, `/target`, `/tier` directives on submit.
 * Any unrecognized `/...` prefix or invalid option argument stops parsing and
 * passes through untouched as plain message text.
 */
export function extractLeadingSlashDirectives(
  rawText: string,
  context: ComposerSlashContext,
): ExtractedSlashDirectives {
  const trimmed = rawText.trim();
  if (trimmed.toLowerCase() === '/help') {
    return { remainingText: '', isHelpOnly: true, matchedCount: 1 };
  }

  const mountedSlugs = new Set(context.mountedSkills.map((s) => s.slug));
  let cursor = trimmed;
  let skillSlug: string | undefined;
  let target: TurnTargetOverride | undefined;
  let modelTier: TurnModelTierOverride | undefined;
  let matchedCount = 0;

  while (cursor.startsWith('/')) {
    const cmdMatch = /^\/(skill|target|tier)[ \t]+(.*)$/is.exec(cursor);
    if (!cmdMatch) break;

    const cmd = cmdMatch[1]!.toLowerCase() as SlashOptionCommand;
    const afterCmd = cmdMatch[2]!;

    if (cmd === 'tier') {
      const argMatch = /^(\S+)(?=\s|$)/.exec(afterCmd);
      if (!argMatch) break;
      const resolved = TIER_BY_KEYWORD[argMatch[1]!.toLowerCase()];
      if (resolved === undefined) break;
      modelTier = resolved;
      matchedCount += 1;
      cursor = afterCmd.slice(argMatch[1]!.length).trimStart();
    } else if (cmd === 'skill') {
      const argMatch = /^(\S+)(?=\s|$)/.exec(afterCmd);
      if (!argMatch) break;
      const slug = argMatch[1]!;
      if (!mountedSlugs.has(slug)) break;
      skillSlug = slug;
      matchedCount += 1;
      cursor = afterCmd.slice(slug.length).trimStart();
    } else {
      const targetMatch = matchTargetArgument(afterCmd, context.machines);
      if (!targetMatch) break;
      target = targetMatch.target;
      matchedCount += 1;
      cursor = afterCmd.slice(targetMatch.consumed).trimStart();
    }
  }

  return {
    remainingText: cursor,
    ...(skillSlug !== undefined ? { skillSlug } : {}),
    ...(target !== undefined ? { target } : {}),
    ...(modelTier !== undefined ? { modelTier } : {}),
    isHelpOnly: false,
    matchedCount,
  };
}

export function formatTurnTargetChip(
  target: TurnTargetOverride,
  machines?: readonly DesktopHostDto[],
): string {
  if (target.targetPreference === 'prefer_desktop' && target.preferredMachineId) {
    return (
      machines?.find((m) => m.machineId === target.preferredMachineId)?.label ??
      target.preferredMachineId
    );
  }
  return formatTargetPreference(target.targetPreference);
}

export function formatTurnModelTierChip(modelTier: TurnModelTierOverride): string {
  return formatModelTier(modelTier as ModelTier | null);
}

export function formatTurnOverrideTags(
  overrides: TurnOverrides,
  machines?: readonly DesktopHostDto[],
): TurnOverrideTag[] {
  const tags: TurnOverrideTag[] = [];
  if (overrides.skillSlug) {
    tags.push({ kind: 'skill', label: `/skill ${overrides.skillSlug}` });
  }
  if (overrides.target) {
    tags.push({
      kind: 'target',
      label: `/target ${formatTurnTargetChip(overrides.target, machines)}`,
    });
  }
  if (overrides.modelTier !== undefined) {
    tags.push({
      kind: 'tier',
      label: `/tier ${formatTurnModelTierChip(overrides.modelTier)}`,
    });
  }
  return tags;
}
