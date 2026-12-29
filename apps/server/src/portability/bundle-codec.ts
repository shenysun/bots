import {
  PORTABILITY_MAX_BUNDLE_BYTES,
  PortableBundleV1Schema,
  getUtf8ByteLength,
  type PortableBot,
  type PortableBundleV1,
  type PortableConnectorDeclaration,
  type PortableGroup,
  type PortableRoutine,
  type PortableSecretDeclaration,
  type PortableSkill,
} from '@bots/protocol';
import { Document, Scalar, isScalar, parseDocument, visit } from 'yaml';
import type { ZodIssue } from 'zod';

export type PortabilityCodecErrorCode =
  | 'yaml_parse_error'
  | 'yaml_alias_forbidden'
  | 'yaml_duplicate_key'
  | 'schema_validation_error';

export class PortabilityBundleTooLargeError extends Error {
  readonly actualBytes: number;
  readonly maxBytes: number;

  constructor(actualBytes: number, maxBytes = PORTABILITY_MAX_BUNDLE_BYTES) {
    super(
      `Bundle size (${actualBytes} bytes) exceeds the ${maxBytes}-byte limit`,
    );
    this.name = 'PortabilityBundleTooLargeError';
    this.actualBytes = actualBytes;
    this.maxBytes = maxBytes;
  }
}

export class PortabilityCodecError extends Error {
  readonly code: PortabilityCodecErrorCode;
  readonly issues?: readonly ZodIssue[];

  constructor(
    code: PortabilityCodecErrorCode,
    message: string,
    issues?: readonly ZodIssue[],
  ) {
    super(message);
    this.name = 'PortabilityCodecError';
    this.code = code;
    if (issues) {
      this.issues = issues;
    }
  }
}

// Control chars other than \t and \n cannot be represented cleanly in block literals.
const BLOCK_LITERAL_DISALLOWED_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/;

function canonicalizeBot(bot: PortableBot): PortableBot {
  const out: PortableBot = {
    key: bot.key,
    name: bot.name,
    description: bot.description,
    avatar: bot.avatar,
    systemPrompt: bot.systemPrompt,
    isDefault: bot.isDefault,
    executionEnabled: bot.executionEnabled,
    webSearchEnabled: bot.webSearchEnabled,
    targetPreference: bot.targetPreference,
    ...(bot.modelTier !== undefined ? { modelTier: bot.modelTier } : {}),
    ...(bot.maxSteps !== undefined ? { maxSteps: bot.maxSteps } : {}),
    ...(bot.maxSpendUsd !== undefined ? { maxSpendUsd: bot.maxSpendUsd } : {}),
    skillSlugs: [...bot.skillSlugs],
    connectorSlugs: [...bot.connectorSlugs],
    secretNames: [...bot.secretNames],
  };
  return out;
}

function canonicalizeSkill(skill: PortableSkill): PortableSkill {
  return {
    slug: skill.slug,
    name: skill.name,
    description: skill.description,
    content: skill.content,
  };
}

function canonicalizeGroup(group: PortableGroup): PortableGroup {
  return {
    key: group.key,
    name: group.name,
    description: group.description,
    memberBots: [...group.memberBots],
  };
}

function canonicalizeRoutine(routine: PortableRoutine): PortableRoutine {
  const target =
    routine.target.type === 'bot'
      ? { type: 'bot' as const, key: routine.target.key }
      : {
          type: 'group' as const,
          key: routine.target.key,
          ...(routine.target.mentionBotKeys !== undefined
            ? { mentionBotKeys: [...routine.target.mentionBotKeys] }
            : {}),
        };
  const trigger =
    routine.trigger.kind === 'webhook'
      ? { kind: 'webhook' as const }
      : routine.trigger.scheduleKind === 'cron'
        ? {
            kind: 'schedule' as const,
            scheduleKind: 'cron' as const,
            cron: routine.trigger.cron,
            timezone: routine.trigger.timezone,
          }
        : {
            kind: 'schedule' as const,
            scheduleKind: 'once' as const,
            runAt: routine.trigger.runAt,
            timezone: routine.trigger.timezone,
          };

  return {
    name: routine.name,
    prompt: routine.prompt,
    target,
    trigger,
    ...(routine.modelTier !== undefined
      ? { modelTier: routine.modelTier }
      : {}),
    ...(routine.maxSteps !== undefined ? { maxSteps: routine.maxSteps } : {}),
    ...(routine.maxSpendUsd !== undefined
      ? { maxSpendUsd: routine.maxSpendUsd }
      : {}),
  };
}

function canonicalizeConnector(
  connector: PortableConnectorDeclaration,
): PortableConnectorDeclaration {
  return {
    slug: connector.slug,
    name: connector.name,
    transport: connector.transport,
    authType: connector.authType,
    url: connector.url,
    ...(connector.approvalMode !== undefined
      ? { approvalMode: connector.approvalMode }
      : {}),
  };
}

function canonicalizeSecret(
  secret: PortableSecretDeclaration,
): PortableSecretDeclaration {
  return {
    name: secret.name,
    description: secret.description,
    targetScope: secret.targetScope,
  };
}

function canonicalizeBundle(bundle: PortableBundleV1): PortableBundleV1 {
  return {
    schemaVersion: bundle.schemaVersion,
    scope: bundle.scope,
    bots: bundle.bots.map(canonicalizeBot),
    skills: bundle.skills.map(canonicalizeSkill),
    groups: bundle.groups.map(canonicalizeGroup),
    routines: bundle.routines.map(canonicalizeRoutine),
    connectors: bundle.connectors.map(canonicalizeConnector),
    secrets: bundle.secrets.map(canonicalizeSecret),
  };
}

export function serializePortableBundleYaml(bundle: PortableBundleV1): string {
  const canonical = canonicalizeBundle(bundle);
  const doc = new Document(canonical);

  visit(doc, {
    Scalar(_key, node) {
      if (
        isScalar(node) &&
        typeof node.value === 'string' &&
        node.value.includes('\n') &&
        !BLOCK_LITERAL_DISALLOWED_RE.test(node.value)
      ) {
        node.type = Scalar.BLOCK_LITERAL;
      }
    },
  });

  const yamlText = doc.toString({
    indent: 2,
    lineWidth: 0,
    minContentWidth: 0,
  });
  return yamlText.endsWith('\n') ? yamlText : `${yamlText}\n`;
}

export interface ParsedPortableBundle {
  readonly bundle: PortableBundleV1;
  readonly byteSize: number;
}

export function parsePortableBundleText(rawText: string): ParsedPortableBundle {
  const byteSize = getUtf8ByteLength(rawText);
  if (byteSize > PORTABILITY_MAX_BUNDLE_BYTES) {
    throw new PortabilityBundleTooLargeError(
      byteSize,
      PORTABILITY_MAX_BUNDLE_BYTES,
    );
  }
  if (rawText.trim().length === 0) {
    throw new PortabilityCodecError(
      'yaml_parse_error',
      'Bundle content is empty',
    );
  }

  const doc = parseDocument(rawText, {
    uniqueKeys: true,
    strict: true,
  });

  if (doc.errors.length > 0) {
    const dupError = doc.errors.find(
      (err) =>
        err.code === 'DUPLICATE_KEY' ||
        /unique|duplicate/i.test(err.message),
    );
    if (dupError) {
      throw new PortabilityCodecError(
        'yaml_duplicate_key',
        `Duplicate keys are not allowed: ${dupError.message}`,
      );
    }
    const first = doc.errors[0]!;
    throw new PortabilityCodecError(
      'yaml_parse_error',
      `Failed to parse bundle YAML/JSON: ${first.message}`,
    );
  }

  let hasAlias = false;
  visit(doc, {
    Alias() {
      hasAlias = true;
      return visit.BREAK;
    },
  });
  if (hasAlias) {
    throw new PortabilityCodecError(
      'yaml_alias_forbidden',
      'YAML aliases are forbidden in Workspace Bundles',
    );
  }

  let jsValue: unknown;
  try {
    jsValue = doc.toJS({ maxAliasCount: 0 });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (/alias/i.test(message)) {
      throw new PortabilityCodecError(
        'yaml_alias_forbidden',
        `YAML aliases are forbidden: ${message}`,
      );
    }
    throw new PortabilityCodecError(
      'yaml_parse_error',
      `Failed to decode bundle document: ${message}`,
    );
  }

  const parsed = PortableBundleV1Schema.safeParse(jsValue);
  if (!parsed.success) {
    const summary = parsed.error.issues
      .slice(0, 3)
      .map((issue) => `${issue.path.join('.') || 'bundle'}: ${issue.message}`)
      .join('; ');
    throw new PortabilityCodecError(
      'schema_validation_error',
      `Invalid Workspace Bundle schema: ${summary}`,
      parsed.error.issues,
    );
  }

  return {
    bundle: parsed.data,
    byteSize,
  };
}
