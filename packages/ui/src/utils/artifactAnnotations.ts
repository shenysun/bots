import {
  ARTIFACT_SELECTION_MAX_CHARS,
  type ArtifactKind,
} from '@bots/protocol';

export const MAX_ANNOTATIONS_PER_SESSION = 5;
export const MAX_ANNOTATION_QUOTE_CHARS = ARTIFACT_SELECTION_MAX_CHARS;
export const MAX_ANNOTATION_NOTE_CHARS = 1000;
// Mirrors `ChatSendParamsSchema` content `.max(32_000)` in `@bots/protocol`.
export const MAX_CHAT_SEND_CONTENT_CHARS = 32_000;

export interface ComposerArtifactAnnotation {
  readonly id: string;
  readonly artifactId: string;
  readonly title: string;
  readonly kind: ArtifactKind;
  readonly version: number;
  readonly quote?: string;
  readonly note?: string;
}

export type ComposerArtifactAnnotationInput = Omit<
  ComposerArtifactAnnotation,
  'id'
> & {
  readonly id?: string;
};

export function sanitizeAnnotationTitle(title: string): string {
  const cleaned = title.replace(/[\r\n]+/g, ' ').replace(/\s+/g, ' ').trim();
  return cleaned.length > 0 ? cleaned : 'Artifact';
}

export function normalizeAnnotationText(
  value: string | undefined,
  maxChars: number,
): string | undefined {
  if (value === undefined) return undefined;
  const normalized = value.replace(/\r\n?/g, '\n').trim();
  if (normalized.length === 0) return undefined;
  return normalized.length > maxChars
    ? normalized.slice(0, maxChars)
    : normalized;
}

export function normalizeComposerArtifactAnnotation(
  input: ComposerArtifactAnnotationInput,
  id: string,
): ComposerArtifactAnnotation {
  const quote = normalizeAnnotationText(input.quote, MAX_ANNOTATION_QUOTE_CHARS);
  const note = normalizeAnnotationText(input.note, MAX_ANNOTATION_NOTE_CHARS);
  return {
    id,
    artifactId: input.artifactId.replace(/[\r\n]+/g, '').trim(),
    title: sanitizeAnnotationTitle(input.title),
    kind: input.kind,
    version: input.version,
    ...(quote !== undefined ? { quote } : {}),
    ...(note !== undefined ? { note } : {}),
  };
}

function formatSingleAnnotationBlock(
  annotation: ComposerArtifactAnnotation,
): string {
  const sanitizedTitle = sanitizeAnnotationTitle(annotation.title);
  const sanitizedArtifactId = annotation.artifactId.replace(/[\r\n]+/g, '').trim();
  const lines: string[] = [
    `[Artifact: ${sanitizedTitle} | id=${sanitizedArtifactId} | v${annotation.version} | ${annotation.kind}]`,
  ];

  const quote = normalizeAnnotationText(
    annotation.quote,
    MAX_ANNOTATION_QUOTE_CHARS,
  );
  if (quote !== undefined) {
    for (const line of quote.split('\n')) {
      lines.push(line.length > 0 ? `> ${line}` : '>');
    }
  }

  const note = normalizeAnnotationText(
    annotation.note,
    MAX_ANNOTATION_NOTE_CHARS,
  );
  if (note !== undefined) {
    lines.push(`批注：${note}`);
  }

  return lines.join('\n');
}

export function formatComposerAnnotationsMessage(
  annotations: readonly ComposerArtifactAnnotation[],
  draftText: string,
): string {
  const trimmedDraft = draftText.trim();
  if (annotations.length === 0) {
    return trimmedDraft;
  }

  const blocks = annotations.map(formatSingleAnnotationBlock);
  if (trimmedDraft.length > 0) {
    blocks.push(trimmedDraft);
  }
  return blocks.join('\n\n');
}

export function canSubmitComposerAnnotations(
  annotations: readonly ComposerArtifactAnnotation[],
  draftText: string,
): boolean {
  const hasDraft = draftText.trim().length > 0;
  const hasNote = annotations.some(
    (annotation) => (annotation.note?.trim().length ?? 0) > 0,
  );
  if (!hasDraft && !hasNote) {
    return false;
  }
  const serialized = formatComposerAnnotationsMessage(annotations, draftText);
  return serialized.length <= MAX_CHAT_SEND_CONTENT_CHARS;
}
