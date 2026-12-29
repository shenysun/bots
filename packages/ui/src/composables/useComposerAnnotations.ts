import { ref, type Ref } from 'vue';
import {
  MAX_ANNOTATIONS_PER_SESSION,
  normalizeComposerArtifactAnnotation,
  type ComposerArtifactAnnotation,
  type ComposerArtifactAnnotationInput,
} from '../utils/artifactAnnotations.js';

export type AddComposerAnnotationResult =
  | {
      readonly ok: true;
      readonly annotation: ComposerArtifactAnnotation;
    }
  | {
      readonly ok: false;
      readonly reason: 'invalid_session' | 'limit_reached';
    };

export interface ComposerAnnotationsController {
  readonly annotationsBySessionId: Readonly<
    Ref<Readonly<Record<string, readonly ComposerArtifactAnnotation[]>>>
  >;
  readonly focusSignal: Readonly<Ref<number>>;
  getAnnotationsForSession(
    sessionId: string | null | undefined,
  ): readonly ComposerArtifactAnnotation[];
  addAnnotation(
    sessionId: string,
    input: ComposerArtifactAnnotationInput,
  ): AddComposerAnnotationResult;
  removeAnnotation(sessionId: string, annotationId: string): void;
  clearAnnotationsForSession(sessionId: string | null | undefined): void;
  pruneDeletedArtifacts(
    liveArtifactIds: ReadonlySet<string> | readonly string[],
  ): void;
}

const EMPTY_ANNOTATIONS: readonly ComposerArtifactAnnotation[] = Object.freeze(
  [],
);

export function useComposerAnnotations(): ComposerAnnotationsController {
  const annotationsBySessionId = ref<
    Readonly<Record<string, readonly ComposerArtifactAnnotation[]>>
  >({});
  const focusSignal = ref(0);
  let nextIdSeq = 0;

  function getAnnotationsForSession(
    sessionId: string | null | undefined,
  ): readonly ComposerArtifactAnnotation[] {
    if (!sessionId) return EMPTY_ANNOTATIONS;
    return annotationsBySessionId.value[sessionId] ?? EMPTY_ANNOTATIONS;
  }

  function addAnnotation(
    sessionId: string,
    input: ComposerArtifactAnnotationInput,
  ): AddComposerAnnotationResult {
    const normalizedSessionId = sessionId.trim();
    if (normalizedSessionId.length === 0) {
      return { ok: false, reason: 'invalid_session' };
    }

    const current = annotationsBySessionId.value[normalizedSessionId] ?? [];
    if (current.length >= MAX_ANNOTATIONS_PER_SESSION) {
      return { ok: false, reason: 'limit_reached' };
    }

    const id = input.id?.trim() || `ann-${++nextIdSeq}`;
    const annotation = normalizeComposerArtifactAnnotation(input, id);
    annotationsBySessionId.value = {
      ...annotationsBySessionId.value,
      [normalizedSessionId]: [...current, annotation],
    };
    focusSignal.value += 1;
    return { ok: true, annotation };
  }

  function removeAnnotation(sessionId: string, annotationId: string): void {
    const current = annotationsBySessionId.value[sessionId];
    if (!current || current.length === 0) return;

    const next = current.filter((item) => item.id !== annotationId);
    if (next.length === current.length) return;

    if (next.length === 0) {
      const { [sessionId]: _removed, ...rest } = annotationsBySessionId.value;
      annotationsBySessionId.value = rest;
      return;
    }

    annotationsBySessionId.value = {
      ...annotationsBySessionId.value,
      [sessionId]: next,
    };
  }

  function clearAnnotationsForSession(
    sessionId: string | null | undefined,
  ): void {
    if (!sessionId || !(sessionId in annotationsBySessionId.value)) return;
    const { [sessionId]: _removed, ...rest } = annotationsBySessionId.value;
    annotationsBySessionId.value = rest;
  }

  function pruneDeletedArtifacts(
    liveArtifactIds: ReadonlySet<string> | readonly string[],
  ): void {
    const liveSet =
      liveArtifactIds instanceof Set
        ? liveArtifactIds
        : new Set(liveArtifactIds);

    const currentMap = annotationsBySessionId.value;
    let changed = false;
    const nextMap: Record<string, readonly ComposerArtifactAnnotation[]> = {};

    for (const [sessionId, list] of Object.entries(currentMap)) {
      const surviving = list.filter((item) => liveSet.has(item.artifactId));
      if (surviving.length !== list.length) {
        changed = true;
      }
      if (surviving.length > 0) {
        nextMap[sessionId] = surviving.length === list.length ? list : surviving;
      }
    }

    if (changed) {
      annotationsBySessionId.value = nextMap;
    }
  }

  return {
    annotationsBySessionId,
    focusSignal,
    getAnnotationsForSession,
    addAnnotation,
    removeAnnotation,
    clearAnnotationsForSession,
    pruneDeletedArtifacts,
  };
}
