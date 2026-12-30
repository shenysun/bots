/**
 * Run-scoped mutable guard owned by an active run alongside `TurnTaintTracker`.
 * Latches monotonically once an official Google Workspace MCP tool call is
 * allowed so post-turn automatic memory extraction is skipped for the run
 * (including immutable `OpenedRun` copies, Group relay steps, and
 * auto-continuation hops).
 */
export class TurnMemorySuppressionGuard {
  private suppressed: boolean;

  constructor(initialSuppressed = false) {
    this.suppressed = initialSuppressed;
  }

  isSuppressed(): boolean {
    return this.suppressed;
  }

  suppress(): void {
    this.suppressed = true;
  }
}
