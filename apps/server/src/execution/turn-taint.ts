import type { RoutineTriggerMeta, TaintSource } from '@bots/protocol';

/** Resolves initial turn taint: webhook routines always start tainted. */
export function resolveInitialTaintSource(
  routineMeta?: RoutineTriggerMeta,
  initialTaintSource?: TaintSource,
): TaintSource | undefined {
  return routineMeta?.triggerKind === 'webhook'
    ? 'webhook'
    : initialTaintSource;
}

/**
 * Run-scoped mutable taint handle owned by an active run alongside its
 * AbortController and RunBuffer. Records at most one first TaintSource.
 */
export class TurnTaintTracker {
  private source: TaintSource | null;

  constructor(initialSource?: TaintSource) {
    this.source = initialSource ?? null;
  }

  isTainted(): boolean {
    return this.source !== null;
  }

  getSource(): TaintSource | undefined {
    return this.source ?? undefined;
  }

  markTainted(source: TaintSource): void {
    if (this.source === null) {
      this.source = source;
    }
  }
}
