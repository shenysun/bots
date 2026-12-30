import type {
  BotListingSnapshot,
  ListingSafetyFinding,
  ListingSafetySkillField,
  SkillSafetyFinding,
  SkillSafetyKind,
  SkillSafetyTarget,
} from '@bots/protocol';
import { isPrivateOrLoopbackHost } from '../connectors/validation.js';

export const BLOCKING_SAFETY_KINDS: ReadonlySet<SkillSafetyKind> = new Set([
  'private_key',
  'api_key',
  'bearer_token',
  'url_credentials',
  'credential_assignment',
]);

export const WARNING_SAFETY_KINDS: ReadonlySet<SkillSafetyKind> = new Set([
  'email',
  'phone',
  'private_url',
]);

export function isBlockingSafetyKind(kind: SkillSafetyKind): boolean {
  return BLOCKING_SAFETY_KINDS.has(kind);
}

const FINDING_HINTS: Record<SkillSafetyKind, string> = {
  private_key: 'PEM private key block',
  api_key: 'Provider API key or token',
  bearer_token: 'Bearer authorization token',
  url_credentials: 'URL with embedded credentials',
  credential_assignment: 'Hardcoded secret or password assignment',
  email: 'Email address',
  phone: 'Phone number',
  private_url: 'Private network or loopback URL',
};

const PLACEHOLDERS: Record<SkillSafetyKind, string> = {
  private_key: '[REDACTED_PRIVATE_KEY]',
  api_key: '[REDACTED_API_KEY]',
  bearer_token: '[REDACTED_BEARER_TOKEN]',
  url_credentials: '[REDACTED_URL_CREDENTIALS]',
  credential_assignment: '[REDACTED_CREDENTIAL]',
  email: '[REDACTED_EMAIL]',
  phone: '[REDACTED_PHONE]',
  private_url: '[REDACTED_PRIVATE_URL]',
};

const PEM_PRIVATE_KEY_FULL_RE =
  /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?-----END (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----/g;

const PEM_PRIVATE_KEY_TRUNCATED_RE =
  /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----(?:\r?\n[A-Za-z0-9+/=]{16,})+/g;

const URL_CREDENTIALS_RE =
  /\b([a-zA-Z][a-zA-Z0-9+.-]{1,15}:\/\/)([^/\s:@"'`<>]*):([^/\s"'`<>]+)@([^/\s@"'`<>()[\]]+[^\s"'`<>()[\]]*)/g;

const PROVIDER_API_KEY_RE =
  /(?<![A-Za-z0-9_-])(?:sk-ant-[A-Za-z0-9_-]{20,}|sk-(?!ant-)[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{22,}|AKIA[0-9A-Z]{16}(?![A-Za-z0-9])|xox[baprs]-[A-Za-z0-9-]{16,}|rtk_[A-Za-z0-9_-]{16,}|e2b_[A-Za-z0-9]{20,})/g;

const BEARER_TOKEN_RE =
  /(?<![A-Za-z0-9_-])(Bearer)([ \t]+)([^\s"'`<>()[\]{},;]+)/gi;

const CREDENTIAL_KEY_PATTERN =
  '(?:[A-Za-z0-9_.-]{0,32}[_-])?(?:api[_-]?key|access[_-]?key|secret[_-]?key|private[_-]?key|client[_-]?secret|webhook[_-]?secret|signing[_-]?secret|jwt[_-]?secret|access[_-]?token|auth[_-]?token|refresh[_-]?token|api[_-]?token|bearer[_-]?token|bot[_-]?token|session[_-]?token|password|passwd|db[_-]?pass|secret|token)';

const CREDENTIAL_ASSIGNMENT_RE = new RegExp(
  `((?:["']?)${CREDENTIAL_KEY_PATTERN}(?:["']?)[ \\t]*([:=])[ \\t]*)(?:"([^"\\r\\n]{1,512})"|'([^'\\r\\n]{1,512})'|([^\\s"'\`\\r\\n,;)}{\\]]{1,512}))`,
  'gi',
);

const URL_CANDIDATE_RE =
  /\b[a-zA-Z][a-zA-Z0-9+.-]{1,15}:\/\/(?:\[REDACTED_URL_CREDENTIALS\]@)?(?:\[[0-9a-fA-F:]+\][^\s"'`<>()[\]{},;]*|[^\s"'`<>()[\]{},;]+)/g;

const EMAIL_RE =
  /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}(?![A-Za-z0-9._%+-])/g;

const PHONE_RE =
  /(?<![A-Za-z0-9+-])(?<!\d\.)(?:\+[1-9]\d{0,2}[\s.-]?(?:\(\d{1,4}\)|\d{1,4})(?:[\s.-]?\d{2,4}){2,3}|\(\d{3}\)[\s.-]?\d{3}[\s.-]\d{4}|\d{3}[\s.-]\d{3}[\s.-]\d{4}|1[3-9]\d[\s-]?\d{4}[\s-]?\d{4})(?![A-Za-z0-9-]|(?:\.\d))/g;

const NON_SECRET_LITERAL_WORDS = new Set([
  'string', 'number', 'boolean', 'object', 'array', 'undefined', 'required',
  'optional', 'nullable', 'readonly', 'unknown', 'default', 'enabled',
  'disabled', 'configured', 'provided', 'missing', 'invalid', 'expired',
  'plaintext', 'encrypted', 'password', 'secret', 'token', 'apikey',
  'none', 'null', 'true', 'false',
]);

const CODE_REF_RE =
  /^(?:process\.env\.|import\.meta\.env\.|os\.environ|os\.getenv\(|Deno\.env|env\.|config\.|ctx\.|this\.|req\.|args\.|params\.|options\.)/i;

const FUNCTION_CALL_START_RE = /^[A-Za-z_$][A-Za-z0-9_$.]*\(/;

function isRepeatedChar(value: string): boolean {
  const stripped = value.replace(/[-_]/g, '');
  return stripped.length >= 6 && /^(.)\1+$/.test(stripped);
}

function isStructuredKeyPlaceholder(matchedKey: string): boolean {
  if (/REDACTED|YOUR_|YOUR-|PLACEHOLDER|<[^>]+>|\$\{|\*{3,}/i.test(matchedKey)) {
    return true;
  }
  const suffix = matchedKey.replace(/^(?:sk-ant-|sk-|gh[pousr]_|github_pat_|AKIA|xox[baprs]-|rtk_|e2b_)/, '');
  return isRepeatedChar(suffix);
}

function isPlaceholderValue(raw: string): boolean {
  const trimmed = raw.trim().replace(/[.,;:!?]+$/, '');
  if (trimmed.length === 0) return true;
  if (/^<[^>\r\n]+>$/.test(trimmed)) return true;
  if (/^\$\{[^}\r\n]+\}$/.test(trimmed)) return true;
  if (/^\$[A-Za-z_][A-Za-z0-9_]*$/.test(trimmed)) return true;
  if (/^\{\{[^}\r\n]+\}\}$/.test(trimmed)) return true;
  if (/\*{3,}/.test(trimmed)) return true;
  if (/\byour[_-]/i.test(trimmed)) return true;
  if (/redacted|placeholder|changeme|change[_-]me|example/i.test(trimmed)) {
    return true;
  }
  if (isRepeatedChar(trimmed)) return true;
  return false;
}

function isTrailingProseOnLine(source: string, endOffset: number): boolean {
  const nextNewline = source.indexOf('\n', endOffset);
  const tail =
    nextNewline === -1
      ? source.slice(endOffset)
      : source.slice(endOffset, nextNewline);
  return /^[ \t]+[A-Za-z]/.test(tail);
}

interface TextProcessResult {
  readonly afterBlocking: string;
  readonly afterAll: string;
  readonly counts: Map<SkillSafetyKind, number>;
}

function incrementCount(
  counts: Map<SkillSafetyKind, number>,
  kind: SkillSafetyKind,
): void {
  counts.set(kind, (counts.get(kind) ?? 0) + 1);
}

function isPrivateUrlCandidate(rawUrl: string): boolean {
  const normalized = rawUrl.replace('[REDACTED_URL_CREDENTIALS]@', '');
  try {
    const parsed = new URL(normalized);
    return isPrivateOrLoopbackHost(parsed.hostname);
  } catch {
    return false;
  }
}

function processText(input: string): TextProcessResult {
  const counts = new Map<SkillSafetyKind, number>();
  let working = input;

  // 1. PEM private keys (complete blocks, then truncated blocks)
  working = working.replace(PEM_PRIVATE_KEY_FULL_RE, () => {
    incrementCount(counts, 'private_key');
    return PLACEHOLDERS.private_key;
  });
  working = working.replace(PEM_PRIVATE_KEY_TRUNCATED_RE, () => {
    incrementCount(counts, 'private_key');
    return PLACEHOLDERS.private_key;
  });

  // 2. URLs with embedded user:pass@ credentials
  working = working.replace(
    URL_CREDENTIALS_RE,
    (match, scheme: string, _user: string, pass: string, hostPart: string) => {
      if (isPlaceholderValue(pass)) {
        return match;
      }
      incrementCount(counts, 'url_credentials');
      return `${scheme}${PLACEHOLDERS.url_credentials}@${hostPart}`;
    },
  );

  // 3. Provider API keys
  working = working.replace(PROVIDER_API_KEY_RE, (match) => {
    if (isStructuredKeyPlaceholder(match)) {
      return match;
    }
    incrementCount(counts, 'api_key');
    return PLACEHOLDERS.api_key;
  });

  // 4. Non-placeholder Bearer tokens
  working = working.replace(
    BEARER_TOKEN_RE,
    (match, prefix: string, ws: string, token: string) => {
      if (token.length < 16 || isPlaceholderValue(token)) {
        return match;
      }
      incrementCount(counts, 'bearer_token');
      return `${prefix}${ws}${PLACEHOLDERS.bearer_token}`;
    },
  );

  // 5. Explicit credential assignments
  working = working.replace(
    CREDENTIAL_ASSIGNMENT_RE,
    (
      match,
      prefix: string,
      separator: string,
      dqVal: string | undefined,
      sqVal: string | undefined,
      rawVal: string | undefined,
      offset: number,
      source: string,
    ) => {
      const value = dqVal ?? sqVal ?? rawVal ?? '';
      const quote =
        dqVal !== undefined ? '"' : sqVal !== undefined ? "'" : '';

      if (value.length < 8 || isPlaceholderValue(value)) {
        return match;
      }
      if (!quote) {
        if (
          CODE_REF_RE.test(value) ||
          FUNCTION_CALL_START_RE.test(value) ||
          NON_SECRET_LITERAL_WORDS.has(value.toLowerCase())
        ) {
          return match;
        }
        if (
          separator === ':' &&
          isTrailingProseOnLine(source, offset + match.length)
        ) {
          return match;
        }
      } else if (value.trim().split(/\s+/).length >= 3) {
        return match;
      }

      incrementCount(counts, 'credential_assignment');
      return `${prefix}${quote}${PLACEHOLDERS.credential_assignment}${quote}`;
    },
  );

  const afterBlocking = working;

  // 6. Private IPv4 / loopback URLs (soft PII)
  working = working.replace(URL_CANDIDATE_RE, (match) => {
    const trailingPunct = /[.:!?]+$/.exec(match)?.[0] ?? '';
    const candidate =
      trailingPunct.length > 0 ? match.slice(0, -trailingPunct.length) : match;
    if (!isPrivateUrlCandidate(candidate)) {
      return match;
    }
    incrementCount(counts, 'private_url');
    return `${PLACEHOLDERS.private_url}${trailingPunct}`;
  });

  // 7. Email addresses (soft PII)
  working = working.replace(EMAIL_RE, () => {
    incrementCount(counts, 'email');
    return PLACEHOLDERS.email;
  });

  // 8. Phone numbers (soft PII)
  working = working.replace(PHONE_RE, (match) => {
    const digitCount = match.replace(/\D/g, '').length;
    if (digitCount < 8 || digitCount > 15) {
      return match;
    }
    incrementCount(counts, 'phone');
    return PLACEHOLDERS.phone;
  });

  return { afterBlocking, afterAll: working, counts };
}

function countsToFindings(
  counts: ReadonlyMap<SkillSafetyKind, number>,
  target: SkillSafetyTarget,
): { blocking: SkillSafetyFinding[]; warnings: SkillSafetyFinding[] } {
  const blocking: SkillSafetyFinding[] = [];
  const warnings: SkillSafetyFinding[] = [];

  for (const [kind, count] of counts) {
    if (count <= 0) continue;
    const finding: SkillSafetyFinding = {
      kind,
      target,
      count,
      hint: FINDING_HINTS[kind],
    };
    if (isBlockingSafetyKind(kind)) {
      blocking.push(finding);
    } else {
      warnings.push(finding);
    }
  }

  return { blocking, warnings };
}

export interface SkillFieldScanInput {
  readonly name?: string;
  readonly description?: string;
  readonly content?: string;
}

export interface SkillFieldScanResult {
  readonly blocking: SkillSafetyFinding[];
  readonly warnings: SkillSafetyFinding[];
}

export function scanSkillFields(
  fields: SkillFieldScanInput,
): SkillFieldScanResult {
  const blocking: SkillSafetyFinding[] = [];
  const warnings: SkillSafetyFinding[] = [];
  const entries: ReadonlyArray<readonly ['name' | 'description' | 'content', string | undefined]> = [
    ['name', fields.name],
    ['description', fields.description],
    ['content', fields.content],
  ];

  for (const [target, text] of entries) {
    if (typeof text !== 'string' || text.length === 0) continue;
    const { counts } = processText(text);
    const findings = countsToFindings(counts, target);
    blocking.push(...findings.blocking);
    warnings.push(...findings.warnings);
  }

  return { blocking, warnings };
}

export function mergeSkillSafetyFindings(
  findings: readonly SkillSafetyFinding[],
): SkillSafetyFinding[] {
  const merged = new Map<string, SkillSafetyFinding>();
  for (const finding of findings) {
    const key = `${finding.target}:${finding.kind}`;
    const existing = merged.get(key);
    if (existing) {
      merged.set(key, { ...existing, count: existing.count + finding.count });
    } else {
      merged.set(key, {
        kind: finding.kind,
        target: finding.target,
        count: finding.count,
        hint: FINDING_HINTS[finding.kind],
      });
    }
  }
  return [...merged.values()];
}

export interface ScrubTranscriptResult {
  readonly text: string;
  readonly findings: SkillSafetyFinding[];
}

export function scrubTranscriptText(text: string): ScrubTranscriptResult {
  if (text.length === 0) {
    return { text, findings: [] };
  }
  const { afterAll, counts } = processText(text);
  const { blocking, warnings } = countsToFindings(counts, 'transcript');
  return {
    text: afterAll,
    findings: [...blocking, ...warnings],
  };
}

export interface SkillDraftFields {
  readonly name: string;
  readonly description: string;
  readonly content: string;
}

export interface ScrubSkillDraftResult<T extends SkillDraftFields> {
  readonly draft: T;
  readonly redactions: SkillSafetyFinding[];
  readonly warnings: SkillSafetyFinding[];
}

export function scrubSkillDraftFields<T extends SkillDraftFields>(
  draft: T,
): ScrubSkillDraftResult<T> {
  const nameResult = processText(draft.name);
  const descResult = processText(draft.description);
  const contentResult = processText(draft.content);

  const nameFindings = countsToFindings(nameResult.counts, 'name');
  const descFindings = countsToFindings(descResult.counts, 'description');
  const contentFindings = countsToFindings(contentResult.counts, 'content');

  return {
    draft: {
      ...draft,
      name: nameResult.afterBlocking,
      description: descResult.afterBlocking,
      content: contentResult.afterBlocking,
    },
    redactions: [
      ...nameFindings.blocking,
      ...descFindings.blocking,
      ...contentFindings.blocking,
    ],
    warnings: [
      ...nameFindings.warnings,
      ...descFindings.warnings,
      ...contentFindings.warnings,
    ],
  };
}

export type ScannableListingSnapshot = Pick<
  BotListingSnapshot,
  'name' | 'description' | 'systemPrompt' | 'bundledSkills'
>;

function appendListingFindings(
  out: ListingSafetyFinding[],
  text: string,
  meta:
    | { readonly location: 'name' | 'description' | 'systemPrompt' }
    | {
        readonly location: 'bundledSkill';
        readonly skillSlug: string;
        readonly field: ListingSafetySkillField;
      },
): void {
  if (text.length === 0) return;
  const { counts } = processText(text);
  for (const [kind, count] of counts) {
    if (count <= 0) continue;
    const base = {
      kind,
      severity: isBlockingSafetyKind(kind) ? ('block' as const) : ('warn' as const),
      count,
      hint: FINDING_HINTS[kind],
    };
    if (meta.location === 'bundledSkill') {
      out.push({
        ...base,
        location: 'bundledSkill',
        skillSlug: meta.skillSlug,
        field: meta.field,
      });
    } else {
      out.push({
        ...base,
        location: meta.location,
      });
    }
  }
}

export function scanListingSnapshot(
  snapshot: ScannableListingSnapshot,
): ListingSafetyFinding[] {
  const findings: ListingSafetyFinding[] = [];

  appendListingFindings(findings, snapshot.name, { location: 'name' });
  appendListingFindings(findings, snapshot.description, {
    location: 'description',
  });
  appendListingFindings(findings, snapshot.systemPrompt, {
    location: 'systemPrompt',
  });

  for (const skill of snapshot.bundledSkills) {
    appendListingFindings(findings, skill.name, {
      location: 'bundledSkill',
      skillSlug: skill.slug,
      field: 'name',
    });
    appendListingFindings(findings, skill.description, {
      location: 'bundledSkill',
      skillSlug: skill.slug,
      field: 'description',
    });
    appendListingFindings(findings, skill.content, {
      location: 'bundledSkill',
      skillSlug: skill.slug,
      field: 'content',
    });
  }

  return findings;
}

export function hasBlockingListingFindings(
  findings: readonly ListingSafetyFinding[],
): boolean {
  return findings.some((finding) => finding.severity === 'block');
}

export function formatSafetyBlockedErrorMessage(
  subject: string,
  findings: readonly { readonly kind: SkillSafetyKind }[],
): string {
  const kinds = [...new Set(findings.map((f) => f.kind))].join(', ');
  return `${subject} contains blocked credentials (${kinds}). Remove sensitive secrets and use placeholders instead.`;
}

export interface TextSafetyFinding {
  readonly kind: SkillSafetyKind;
  readonly severity: 'block' | 'warn';
  readonly count: number;
  readonly hint: string;
}

export function scanTextForSafetyFindings(text: string): TextSafetyFinding[] {
  if (text.length === 0) return [];
  const { counts } = processText(text);
  const findings: TextSafetyFinding[] = [];
  for (const [kind, count] of counts) {
    if (count <= 0) continue;
    findings.push({
      kind,
      severity: isBlockingSafetyKind(kind) ? 'block' : 'warn',
      count,
      hint: FINDING_HINTS[kind],
    });
  }
  return findings;
}
