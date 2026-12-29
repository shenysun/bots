import { ARTIFACT_SELECTION_MAX_CHARS } from '@bots/protocol';

export interface ArtifactSelectionCapture {
  readonly artifactId: string;
  readonly text: string;
  readonly origin: 'bridge' | 'dom';
}

export function normalizeArtifactSelectionText(raw: string): string {
  return raw.trim().slice(0, ARTIFACT_SELECTION_MAX_CHARS);
}

/**
 * Reads the current DOM selection only when both anchor and focus nodes are
 * inside `container`. Returns `undefined` when selection lies outside the
 * container so callers ignore external selections.
 */
export function readContainedDomSelection(
  container: HTMLElement,
  selection: Selection | null,
): string | undefined {
  if (!selection) return undefined;
  const { anchorNode, focusNode } = selection;
  if (!anchorNode && !focusNode) {
    return '';
  }
  if (!anchorNode || !focusNode) {
    return undefined;
  }
  if (!container.contains(anchorNode) || !container.contains(focusNode)) {
    return undefined;
  }
  if (selection.isCollapsed) {
    return '';
  }
  return normalizeArtifactSelectionText(selection.toString());
}
