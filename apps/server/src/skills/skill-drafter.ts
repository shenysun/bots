import {
  SKILL_CONTENT_MAX_BYTES,
  SKILL_DESCRIPTION_MAX_LENGTH,
  SKILL_NAME_MAX_LENGTH,
  SKILL_SLUG_MAX_LENGTH,
  SkillDraftDtoSchema,
  getUtf8ByteLength,
  type ChatMessageDto,
  type SkillDraftDto,
  type SkillSafetyFinding,
} from '@bots/protocol';
import {
  ANTHROPIC_API_VERSION,
  extractAnthropicText,
  resolveMessagesEndpoint,
} from '../orchestrator/group-router.js';
import {
  mergeSkillSafetyFindings,
  scanSkillFields,
  scrubSkillDraftFields,
  scrubTranscriptText,
} from './skill-secret-guard.js';

export const TRANSCRIPT_EXCERPT_MAX_CHARS = 24_000;
export const TOOL_SUMMARY_MAX_CHARS = 120;
export const SKILL_DRAFT_TIMEOUT_MS = 40_000;
const HEAD_BLOCK_MAX_CHARS = 4_000;
const OMITTED_MARKER = '[... earlier messages omitted ...]';

export interface SkillDraftGeneratorInput {
  readonly transcript: string;
  readonly focusHint?: string;
  readonly signal: AbortSignal;
}

export interface RawSkillDraft {
  readonly name: string;
  readonly slug?: string;
  readonly description: string;
  readonly content: string;
}

export interface SkillDraftGenerator {
  generate(input: SkillDraftGeneratorInput): Promise<RawSkillDraft>;
}

/** No LLM credentials: the feature is unavailable rather than broken. */
export class SkillDraftUnavailableError extends Error {
  constructor() {
    super('Skill drafting is unavailable: no Anthropic credentials configured');
    this.name = 'SkillDraftUnavailableError';
  }
}

export class SkillDraftMalformedError extends Error {
  constructor(reason: string) {
    super(`Skill draft output was malformed: ${reason}`);
    this.name = 'SkillDraftMalformedError';
  }
}

// ---------------------------------------------------------------------------
// Transcript excerpt (explicit allowlist: role, speaker name, content, tool
// name/summary/status only; never thinking, attachments, routineMeta,
// runTrace, or raw tool input/output).
// ---------------------------------------------------------------------------

export interface TranscriptExcerpt {
  readonly text: string;
  readonly redactions: SkillSafetyFinding[];
  readonly sourceMessageCount: number;
  readonly truncated: boolean;
}

interface Block {
  readonly text: string;
  readonly findings: SkillSafetyFinding[];
}

function speakerLabel(
  message: ChatMessageDto,
  botNames: ReadonlyMap<string, string>,
): string {
  if (message.role === 'user') return 'User';
  return (
    (message.senderBotId ? botNames.get(message.senderBotId) : undefined) ??
    'Assistant'
  );
}

function buildBlock(
  message: ChatMessageDto,
  botNames: ReadonlyMap<string, string>,
): Block {
  const findings: SkillSafetyFinding[] = [];
  const scrub = (value: string): string => {
    const result = scrubTranscriptText(value);
    findings.push(...result.findings);
    return result.text;
  };
  const lines = [
    `[${scrub(speakerLabel(message, botNames))}] ${scrub(message.content)}`,
  ];
  for (const call of message.toolCalls ?? []) {
    // Scrub before truncating so a cut can never leave half a secret behind.
    const summary = scrub(call.summary).slice(0, TOOL_SUMMARY_MAX_CHARS);
    lines.push(`  (tool ${scrub(call.name)} [${call.status}]: ${summary})`);
  }
  return { text: lines.join('\n'), findings };
}

export function buildTranscriptExcerpt(
  messages: readonly ChatMessageDto[],
  botNames: ReadonlyMap<string, string>,
): TranscriptExcerpt {
  const blocks = messages.map((m) => buildBlock(m, botNames));
  const total = blocks.reduce((n, b) => n + b.text.length + 2, 0);
  let selected: Block[] = blocks;
  let truncated = false;

  if (total > TRANSCRIPT_EXCERPT_MAX_CHARS && blocks.length > 0) {
    truncated = true;
    const first = blocks[0]!;
    if (blocks.length === 1) {
      selected = [{ ...first, text: first.text.slice(0, TRANSCRIPT_EXCERPT_MAX_CHARS) }];
    } else {
      const head: Block =
        first.text.length > HEAD_BLOCK_MAX_CHARS
          ? { ...first, text: first.text.slice(0, HEAD_BLOCK_MAX_CHARS) }
          : first;
      let budget =
        TRANSCRIPT_EXCERPT_MAX_CHARS -
        head.text.length -
        OMITTED_MARKER.length -
        4;
      const tail: Block[] = [];
      for (let i = blocks.length - 1; i >= 1; i -= 1) {
        const block = blocks[i]!;
        const cost = block.text.length + 2;
        if (cost > budget) {
          if (tail.length === 0 && budget > 200) {
            // Most recent message alone is too big: keep its tail end.
            tail.unshift({ ...block, text: block.text.slice(-(budget - 2)) });
          }
          break;
        }
        budget -= cost;
        tail.unshift(block);
      }
      selected = [head, { text: OMITTED_MARKER, findings: [] }, ...tail];
    }
  }

  return {
    text: selected.map((b) => b.text).join('\n\n'),
    redactions: mergeSkillSafetyFindings(selected.flatMap((b) => b.findings)),
    sourceMessageCount: messages.length,
    truncated,
  };
}

// ---------------------------------------------------------------------------
// Output normalization
// ---------------------------------------------------------------------------

function clampChars(value: string, max: number): string {
  const chars = Array.from(value.trim());
  return chars.length <= max ? chars.join('') : chars.slice(0, max).join('').trim();
}

function clampUtf8Bytes(value: string, maxBytes: number): string {
  if (getUtf8ByteLength(value) <= maxBytes) return value;
  let out = '';
  let bytes = 0;
  for (const ch of value) {
    const size = getUtf8ByteLength(ch);
    if (bytes + size > maxBytes) break;
    out += ch;
    bytes += size;
  }
  return out;
}

export function deriveUniqueSlug(
  source: string,
  taken: ReadonlySet<string>,
): string {
  const base =
    source
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, SKILL_SLUG_MAX_LENGTH)
      .replace(/-+$/g, '') || 'skill';
  if (!taken.has(base)) return base;
  for (let n = 2; ; n += 1) {
    const suffix = `-${n}`;
    const candidate = `${base.slice(0, SKILL_SLUG_MAX_LENGTH - suffix.length).replace(/-+$/g, '')}${suffix}`;
    if (!taken.has(candidate)) return candidate;
  }
}

export interface NormalizedDraft {
  readonly draft: SkillDraftDto;
  readonly redactions: SkillSafetyFinding[];
  readonly warnings: SkillSafetyFinding[];
}

export function normalizeDraft(
  raw: RawSkillDraft,
  activeSlugs: ReadonlySet<string>,
): NormalizedDraft {
  const content = clampUtf8Bytes(raw.content ?? '', SKILL_CONTENT_MAX_BYTES);
  if (content.trim().length === 0) {
    throw new SkillDraftMalformedError('empty content');
  }
  const scrubbed = scrubSkillDraftFields({
    name: clampChars(raw.name ?? '', SKILL_NAME_MAX_LENGTH),
    description: clampChars(
      raw.description ?? '',
      SKILL_DESCRIPTION_MAX_LENGTH,
    ),
    content,
  });
  const name = clampChars(scrubbed.draft.name, SKILL_NAME_MAX_LENGTH);
  const parsed = SkillDraftDtoSchema.safeParse({
    name,
    slug: deriveUniqueSlug(raw.slug?.trim() || name, activeSlugs),
    description: clampChars(
      scrubbed.draft.description,
      SKILL_DESCRIPTION_MAX_LENGTH,
    ),
    // Placeholders can be longer than what they replace, so clamp again.
    content: clampUtf8Bytes(scrubbed.draft.content, SKILL_CONTENT_MAX_BYTES),
  });
  if (!parsed.success) {
    throw new SkillDraftMalformedError('schema validation failed');
  }
  // Re-scan the final text: anything left is soft PII (blocking kinds are gone).
  const rescan = scanSkillFields(parsed.data);
  return {
    draft: parsed.data,
    redactions: mergeSkillSafetyFindings(scrubbed.redactions),
    warnings: mergeSkillSafetyFindings(rescan.warnings),
  };
}

// ---------------------------------------------------------------------------
// Default generator: single Anthropic /v1/messages call
// ---------------------------------------------------------------------------

const DRAFT_SYSTEM_PROMPT = [
  'You turn a finished conversation into one reusable Skill: a Markdown playbook another assistant can follow.',
  'Output ONLY a JSON object: {"name": string, "description": string, "content": string}.',
  'name: short title. description: one sentence on when to use it. content: Markdown instructions (steps, checks, pitfalls).',
  'Generalize; do not copy personal data, credentials, or contact details. Placeholders like [REDACTED_*] must not appear in the output.',
].join('\n');

export function parseDraftJson(rawText: string): RawSkillDraft {
  const start = rawText.indexOf('{');
  const end = rawText.lastIndexOf('}');
  if (start < 0 || end <= start) throw new SkillDraftMalformedError('no JSON');
  let value: unknown;
  try {
    value = JSON.parse(rawText.slice(start, end + 1));
  } catch {
    throw new SkillDraftMalformedError('invalid JSON');
  }
  const obj = value as Record<string, unknown>;
  if (
    !obj ||
    typeof obj.name !== 'string' ||
    typeof obj.content !== 'string'
  ) {
    throw new SkillDraftMalformedError('missing fields');
  }
  return {
    name: obj.name,
    description: typeof obj.description === 'string' ? obj.description : '',
    content: obj.content,
    ...(typeof obj.slug === 'string' ? { slug: obj.slug } : {}),
  };
}

export interface AnthropicHttpSkillDraftGeneratorOptions {
  readonly model: string;
  readonly apiKey?: string;
  readonly authToken?: string;
  readonly baseUrl?: string;
  readonly fetchFn?: typeof globalThis.fetch;
}

export class AnthropicHttpSkillDraftGenerator implements SkillDraftGenerator {
  private readonly model: string;
  private readonly apiKey?: string;
  private readonly authToken?: string;
  private readonly endpoint: string;
  private readonly fetchFn: typeof globalThis.fetch;

  constructor(options: AnthropicHttpSkillDraftGeneratorOptions) {
    this.model = options.model;
    this.apiKey = options.apiKey?.trim() || undefined;
    this.authToken = options.authToken?.trim() || undefined;
    this.endpoint = resolveMessagesEndpoint(options.baseUrl);
    this.fetchFn = options.fetchFn ?? globalThis.fetch;
  }

  async generate(input: SkillDraftGeneratorInput): Promise<RawSkillDraft> {
    if (!this.apiKey && !this.authToken) {
      throw new SkillDraftUnavailableError();
    }
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      'anthropic-version': ANTHROPIC_API_VERSION,
    };
    if (this.apiKey) {
      headers['x-api-key'] = this.apiKey;
    } else if (this.authToken) {
      headers['authorization'] = this.authToken.startsWith('Bearer ')
        ? this.authToken
        : `Bearer ${this.authToken}`;
    }
    const prompt = [
      input.focusHint ? `Focus: ${input.focusHint}\n` : '',
      'Conversation transcript:',
      input.transcript,
    ].join('\n');
    const response = await this.fetchFn(this.endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model: this.model,
        max_tokens: 2048,
        temperature: 0.2,
        system: DRAFT_SYSTEM_PROMPT,
        messages: [{ role: 'user', content: prompt }],
      }),
      signal: input.signal,
    });
    if (!response.ok) {
      throw new Error(
        `Skill draft HTTP ${response.status} ${response.statusText}`.trim(),
      );
    }
    return parseDraftJson(extractAnthropicText(await response.json()));
  }
}
