import {
  parseArtifactToolResult,
  type ArtifactKind,
  type ArtifactToolCardRef,
  type ArtifactsUpdatedPayload,
  type BotDto,
  type ChatMessageDto,
  type GroupDto,
} from '@bots/protocol';
import type { ActiveSessionRun } from '@bots/client-core';

export const ARTIFACT_KIND_LABELS: Readonly<Record<ArtifactKind, string>> = {
  html: 'HTML',
  markdown: 'Markdown',
  svg: 'SVG',
  mermaid: 'Mermaid',
};

/**
 * Extracts completed `artifact_create` / `artifact_update` inline card refs
 * directly from projected `ChatMessageDto.toolCalls` without any join table.
 */
export function extractArtifactToolCards(
  message: ChatMessageDto,
): ArtifactToolCardRef[] {
  if (message.role !== 'assistant' || !message.toolCalls?.length) {
    return [];
  }
  const seen = new Set<string>();
  const cards: ArtifactToolCardRef[] = [];

  for (const tc of message.toolCalls) {
    if (tc.status !== 'completed' || tc.isError) continue;
    const parsed = parseArtifactToolResult(tc.name, tc.output);
    if (!parsed) continue;
    const key = `${parsed.artifactId}:${parsed.version}`;
    if (seen.has(key)) continue;
    seen.add(key);
    cards.push(parsed);
  }
  return cards;
}

/**
 * Auto-open/focus policy for incoming `artifacts.updated` events:
 * - Desktop (`md+`) only; never auto-pops on Mobile (`< md`).
 * - Only when the update belongs to the currently selected session's active run
 *   (so background Routine runs and inactive sessions never hijack the view).
 */
export function shouldAutoOpenArtifactUpdate(params: {
  readonly event: ArtifactsUpdatedPayload | null;
  readonly selectedSessionId: string | null;
  readonly activeRun: ActiveSessionRun | undefined;
  readonly isDesktop: boolean;
}): boolean {
  const { event, selectedSessionId, activeRun, isDesktop } = params;
  if (!isDesktop || !event || !selectedSessionId || !activeRun) {
    return false;
  }
  if (!event.sourceSessionId || event.sourceSessionId !== selectedSessionId) {
    return false;
  }
  if (!event.runId || event.runId !== activeRun.runId) {
    return false;
  }
  return true;
}

export function isDesktopViewport(): boolean {
  if (typeof window === 'undefined') {
    return true;
  }
  if (typeof window.matchMedia === 'function') {
    return window.matchMedia('(min-width: 768px)').matches;
  }
  return window.innerWidth >= 768;
}

export function formatArtifactUpdatedAt(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return iso;
  }
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function resolveEditInChatSessionId(params: {
  readonly sourceSessionId: string | null;
  readonly bots: readonly BotDto[];
  readonly groups: readonly GroupDto[];
}): { readonly sessionId: string | null; readonly isFallback: boolean } {
  const { sourceSessionId, bots, groups } = params;
  if (
    sourceSessionId &&
    (bots.some((b) => b.id === sourceSessionId) ||
      groups.some((g) => g.id === sourceSessionId))
  ) {
    return { sessionId: sourceSessionId, isFallback: false };
  }
  const fallbackBot = bots.find((b) => b.isDefault) ?? bots[0] ?? null;
  return { sessionId: fallbackBot?.id ?? null, isFallback: true };
}
