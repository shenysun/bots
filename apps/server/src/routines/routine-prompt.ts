import {
  RoutineTriggerMetaSchema,
  type RoutineTriggerMeta,
} from '@bots/protocol';

const ROUTINE_TAG_RE = /^<bots_routine\s+meta="([^"]+)"\s*\/>\r?\n?/;
// Zero-width space byte-stuffing keeps user-authored `<bots_routine ...>`
// prefixes distinguishable from server-injected routine metadata tags.
const ESCAPE_PREFIX = '\u200B';
const USER_TAG_ESCAPE_RE = /^(\s*)(\u200B*<bots_routine\b)/;
const USER_TAG_UNESCAPE_RE = /^(\s*)\u200B(\u200B*<bots_routine\b)/;

export interface StrippedRoutineMetaResult {
  readonly cleanText: string;
  readonly routineMeta?: RoutineTriggerMeta;
}

export function escapeUserRoutineTag(prompt: string): string {
  return prompt.replace(USER_TAG_ESCAPE_RE, `$1${ESCAPE_PREFIX}$2`);
}

export function wrapPromptWithRoutineMeta(
  prompt: string,
  meta: RoutineTriggerMeta,
): string {
  const encoded = encodeURIComponent(JSON.stringify(meta));
  return `<bots_routine meta="${encoded}" />\n${prompt}`;
}

export function stripRoutineMeta(text: string): StrippedRoutineMetaResult {
  const match = ROUTINE_TAG_RE.exec(text);
  if (match && match[1]) {
    let routineMeta: RoutineTriggerMeta | undefined;
    try {
      const decoded = decodeURIComponent(match[1]);
      const parsed = RoutineTriggerMetaSchema.safeParse(JSON.parse(decoded));
      if (parsed.success) {
        routineMeta = parsed.data;
      }
    } catch {
      // Ignore malformed routine metadata tag
    }
    if (routineMeta) {
      return { cleanText: text.slice(match[0].length).trim(), routineMeta };
    }
  }

  return { cleanText: text.replace(USER_TAG_UNESCAPE_RE, '$1$2') };
}
