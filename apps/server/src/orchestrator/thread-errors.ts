/** A Thread no longer exists, or is not the caller's. */
export class ThreadNotFoundError extends Error {
  constructor(threadId: string) {
    super(`Thread not found: ${threadId}`);
    this.name = 'ThreadNotFoundError';
  }
}

/** A second turn was asked for on a Thread whose last run is still going. */
export class ThreadBusyError extends Error {
  constructor(
    readonly threadId: string,
    readonly activeRunId: string,
  ) {
    super(`Thread is busy: ${threadId}`);
    this.name = 'ThreadBusyError';
  }
}
