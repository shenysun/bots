import {
  RoutineTriggerMetaSchema,
  type RoutineTriggerMeta,
} from '@bots/protocol';

const ROUTINE_TAG_RE = /<bots_routine\s+meta="([^"]+)"\s*\/>\r?\n?/;

export interface StrippedRoutineMetaResult {
  readonly cleanText: string;
  readonly routineMeta?: RoutineTriggerMeta;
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
  if (!match || !match[1]) {
    return { cleanText: text };
  }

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

  const cleanText = text.replace(ROUTINE_TAG_RE, '').trim();
  return routineMeta ? { cleanText, routineMeta } : { cleanText };
}
