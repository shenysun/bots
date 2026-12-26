/** A Session no longer exists, or is not the caller's. */
export class SessionNotFoundError extends Error {
  constructor(sessionId: string) {
    super(`Session not found: ${sessionId}`);
    this.name = 'SessionNotFoundError';
  }
}

/** A second turn was asked for on a Session whose last run is still going. */
export class SessionBusyError extends Error {
  constructor(
    readonly sessionId: string,
    readonly activeRunId: string,
  ) {
    super(`Session is busy: ${sessionId}`);
    this.name = 'SessionBusyError';
  }
}

/** One or more attachmentIds on `chat.send` are invalid, unauthorized, over-limit, or already bound. */
export class InvalidAttachmentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidAttachmentError';
  }
}

/** One or more per-turn overrides on `chat.send` are invalid or unauthorized for the target scope. */
export class InvalidTurnOverrideError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidTurnOverrideError';
  }
}
