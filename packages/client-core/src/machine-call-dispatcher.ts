import {
  MACHINE_CALL_ARGS_MAX_BYTES,
  MACHINE_CALL_RESULT_MAX_BYTES,
  MachineToolErrorCodeSchema,
  scrubErrorMessage,
  scrubMachineToolResult,
  utf8ByteLength,
  type MachineCallFrame,
  type MachineCallResultFrame,
  type MachineCancelFrame,
  type MachineToolErrorCode,
  type MachineToolName,
  type SecretScrubEntry,
} from '@bots/protocol';

const DEFAULT_TOMBSTONE_MAX_ENTRIES = 1024;
const DEFAULT_TOMBSTONE_MAX_BYTES = 16 * 1024 * 1024;
const DEFAULT_TOMBSTONE_TTL_MS = 5 * 60_000;
const SHELL_OUTER_TIMEOUT_BUFFER_MS = 1_500;
const CANCEL_CLEANUP_GRACE_MS = 2_000;

export class MachineToolExecutionError extends Error {
  constructor(
    public readonly code: MachineToolErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'MachineToolExecutionError';
  }
}

export interface MachineToolCallContext {
  readonly callId: string;
  readonly signal: AbortSignal;
  readonly secretEnv?: Readonly<Record<string, string>>;
}

export type MachineToolCallHandler = (
  tool: MachineToolName,
  args: Record<string, unknown>,
  context: MachineToolCallContext,
) => Promise<unknown>;

export interface MachineCallDispatcherOptions {
  readonly toolHandler?: MachineToolCallHandler;
  readonly sendResult: (frame: MachineCallResultFrame) => void;
  readonly tombstoneMaxEntries?: number;
  readonly tombstoneMaxBytes?: number;
  readonly tombstoneTtlMs?: number;
  readonly clock?: () => number;
}

interface InFlightCall {
  readonly generation: number;
  readonly controller: AbortController;
  readonly timer: ReturnType<typeof setTimeout> | null;
  readonly cancelTimer: ReturnType<typeof setTimeout> | null;
}

interface TombstoneEntry {
  readonly settledAt: number;
  readonly bytes: number;
  readonly frame: MachineCallResultFrame;
}

function toToolErrorPayload(
  err: unknown,
): { code: MachineToolErrorCode; message: string } {
  if (err instanceof MachineToolExecutionError) {
    return { code: err.code, message: err.message };
  }
  if (err && typeof err === 'object' && 'code' in err && 'message' in err) {
    const parsedCode = MachineToolErrorCodeSchema.safeParse(err.code);
    if (parsedCode.success && typeof err.message === 'string') {
      return { code: parsedCode.data, message: err.message };
    }
  }
  if (err instanceof Error) {
    return { code: 'EXECUTION_ERROR', message: err.message };
  }
  return { code: 'EXECUTION_ERROR', message: String(err) };
}

function toSecretScrubEntries(
  secretEnv?: Readonly<Record<string, string>>,
): SecretScrubEntry[] {
  if (!secretEnv) {
    return [];
  }
  return Object.entries(secretEnv).map(([name, value]) => ({ name, value }));
}

function buildErrorResultFrame(
  callId: string,
  generation: number,
  code: MachineToolErrorCode,
  message: string,
): MachineCallResultFrame {
  return {
    type: 'machine.call.result',
    callId,
    generation,
    ok: false,
    error: { code, message },
  };
}

function validateInboundArgsBudget(
  frame: MachineCallFrame,
): MachineCallResultFrame | null {
  let serializedArgs: string;
  let serializedSecretEnv = '';
  try {
    serializedArgs = JSON.stringify(frame.args);
    if (frame.secretEnv !== undefined) {
      serializedSecretEnv = JSON.stringify(frame.secretEnv);
    }
  } catch {
    return buildErrorResultFrame(
      frame.callId,
      frame.generation,
      'VALIDATION_ERROR',
      'Tool arguments must be JSON-serializable.',
    );
  }
  const bytes =
    utf8ByteLength(serializedArgs) +
    (serializedSecretEnv ? utf8ByteLength(serializedSecretEnv) : 0);
  if (bytes > MACHINE_CALL_ARGS_MAX_BYTES) {
    return buildErrorResultFrame(
      frame.callId,
      frame.generation,
      'PAYLOAD_TOO_LARGE',
      `Tool arguments exceed maximum budget of ${MACHINE_CALL_ARGS_MAX_BYTES} bytes (received ${bytes} bytes).`,
    );
  }
  return null;
}

function enforceResultBudget(
  frame: MachineCallResultFrame,
): { frame: MachineCallResultFrame; bytes: number } {
  let serialized: string;
  try {
    serialized = JSON.stringify(frame);
  } catch {
    const fallback = buildErrorResultFrame(
      frame.callId,
      frame.generation,
      'EXECUTION_ERROR',
      'Tool result is not JSON-serializable.',
    );
    return { frame: fallback, bytes: utf8ByteLength(JSON.stringify(fallback)) };
  }
  const bytes = utf8ByteLength(serialized);
  if (bytes > MACHINE_CALL_RESULT_MAX_BYTES) {
    const fallback = buildErrorResultFrame(
      frame.callId,
      frame.generation,
      'PAYLOAD_TOO_LARGE',
      `Tool result exceeds maximum budget of ${MACHINE_CALL_RESULT_MAX_BYTES} bytes (produced ${bytes} bytes).`,
    );
    return { frame: fallback, bytes: utf8ByteLength(JSON.stringify(fallback)) };
  }
  return { frame, bytes };
}

/**
 * Platform-agnostic coordinator for inbound `machine.call` and `machine.cancel`
 * frames, managing in-flight AbortControllers, 256 KiB / 4 MiB byte budgets,
 * and bounded-capacity + byte-budget + TTL idempotency tombstones.
 */
export class MachineCallDispatcher {
  private readonly options: MachineCallDispatcherOptions;
  private readonly maxTombstones: number;
  private readonly maxTombstoneBytes: number;
  private readonly tombstoneTtlMs: number;
  private readonly clock: () => number;
  private readonly inFlight = new Map<string, InFlightCall>();
  private readonly tombstones = new Map<string, TombstoneEntry>();

  private tombstoneTotalBytes = 0;
  private currentGeneration = 0;
  private remoteUseEnabled = false;

  constructor(options: MachineCallDispatcherOptions) {
    this.options = options;
    this.maxTombstones =
      options.tombstoneMaxEntries ?? DEFAULT_TOMBSTONE_MAX_ENTRIES;
    this.maxTombstoneBytes =
      options.tombstoneMaxBytes ?? DEFAULT_TOMBSTONE_MAX_BYTES;
    this.tombstoneTtlMs = options.tombstoneTtlMs ?? DEFAULT_TOMBSTONE_TTL_MS;
    this.clock = options.clock ?? Date.now;
  }

  get inFlightCount(): number {
    return this.inFlight.size;
  }

  get tombstoneBytes(): number {
    return this.tombstoneTotalBytes;
  }

  setGeneration(generation: number): void {
    this.currentGeneration = generation;
  }

  setRemoteUseEnabled(enabled: boolean): void {
    this.remoteUseEnabled = enabled;
    if (!enabled) {
      this.abortAll('Remote use disabled');
    }
  }

  handleCall(frame: MachineCallFrame): void {
    if (frame.generation !== this.currentGeneration) {
      return;
    }
    this.pruneTombstones(this.clock());

    const existingTombstone = this.tombstones.get(frame.callId);
    if (existingTombstone) {
      this.options.sendResult({
        ...existingTombstone.frame,
        generation: frame.generation,
      });
      return;
    }
    if (this.inFlight.has(frame.callId)) {
      return;
    }

    const preflightError = this.preflightCallError(frame);
    if (preflightError) {
      this.options.sendResult(preflightError);
      return;
    }

    this.dispatchInFlightCall(frame);
  }

  handleCancel(frame: MachineCancelFrame): void {
    if (frame.generation !== this.currentGeneration) {
      return;
    }
    const active = this.inFlight.get(frame.callId);
    if (!active || active.generation !== frame.generation) {
      return;
    }
    if (active.timer !== null) {
      clearTimeout(active.timer);
    }
    active.controller.abort(
      new MachineToolExecutionError(
        'EXECUTION_ERROR',
        frame.reason ?? 'Tool call cancelled',
      ),
    );
    if (active.cancelTimer === null) {
      const cancelTimer = setTimeout(() => {
        this.clearInFlight(frame.callId, active.controller);
      }, CANCEL_CLEANUP_GRACE_MS);
      this.inFlight.set(frame.callId, {
        ...active,
        timer: null,
        cancelTimer,
      });
    }
  }

  abortAll(reason: string): void {
    for (const [, entry] of this.inFlight) {
      if (entry.timer !== null) {
        clearTimeout(entry.timer);
      }
      if (entry.cancelTimer !== null) {
        clearTimeout(entry.cancelTimer);
      }
      entry.controller.abort(
        new MachineToolExecutionError('SANDBOX_UNAVAILABLE', reason),
      );
    }
    this.inFlight.clear();
  }

  resetConnection(): void {
    this.currentGeneration = 0;
    this.abortAll('Machine bridge disconnected');
  }

  private preflightCallError(
    frame: MachineCallFrame,
  ): MachineCallResultFrame | null {
    if (!this.remoteUseEnabled || !this.options.toolHandler) {
      return buildErrorResultFrame(
        frame.callId,
        frame.generation,
        'SANDBOX_UNAVAILABLE',
        !this.remoteUseEnabled
          ? 'Remote use is disabled on this desktop host.'
          : 'No machine tool handler configured on this desktop host.',
      );
    }
    const budgetError = validateInboundArgsBudget(frame);
    if (budgetError) {
      const bytes = utf8ByteLength(JSON.stringify(budgetError));
      this.recordTombstone(frame.callId, budgetError, bytes);
      return budgetError;
    }
    return null;
  }

  private dispatchInFlightCall(frame: MachineCallFrame): void {
    const handler = this.options.toolHandler;
    if (!handler) return;

    const controller = new AbortController();
    const timer = this.createOuterTimeout(frame, controller);
    this.inFlight.set(frame.callId, {
      generation: frame.generation,
      controller,
      timer,
      cancelTimer: null,
    });

    void this.runToolCall(frame, controller, handler).catch(() => undefined);
  }

  private createOuterTimeout(
    frame: MachineCallFrame,
    controller: AbortController,
  ): ReturnType<typeof setTimeout> | null {
    if (frame.timeoutMs === undefined) {
      return null;
    }
    // Let shell-runner's own timeout fire first to preserve its exact timeout message
    const outerTimeoutMs =
      frame.tool === 'shell'
        ? frame.timeoutMs + SHELL_OUTER_TIMEOUT_BUFFER_MS
        : frame.timeoutMs;
    return setTimeout(() => {
      controller.abort(
        new MachineToolExecutionError(
          'TIMEOUT',
          `Tool call timed out after ${frame.timeoutMs}ms`,
        ),
      );
    }, outerTimeoutMs);
  }

  private async runToolCall(
    frame: MachineCallFrame,
    controller: AbortController,
    handler: MachineToolCallHandler,
  ): Promise<void> {
    const secrets = toSecretScrubEntries(frame.secretEnv);
    let budgeted: { frame: MachineCallResultFrame; bytes: number };
    try {
      const result = await handler(frame.tool, frame.args, {
        callId: frame.callId,
        signal: controller.signal,
        ...(frame.secretEnv ? { secretEnv: frame.secretEnv } : {}),
      });
      if (controller.signal.aborted) {
        throw controller.signal.reason instanceof Error
          ? controller.signal.reason
          : new MachineToolExecutionError('EXECUTION_ERROR', 'Execution aborted');
      }
      const scrubbedResult =
        secrets.length > 0
          ? scrubMachineToolResult(frame.tool, result, secrets)
          : result;
      budgeted = enforceResultBudget({
        type: 'machine.call.result',
        callId: frame.callId,
        generation: frame.generation,
        ok: true,
        result: scrubbedResult,
      });
    } catch (err) {
      const errorSource =
        controller.signal.aborted && controller.signal.reason instanceof Error
          ? controller.signal.reason
          : err;
      const errPayload = toToolErrorPayload(errorSource);
      const scrubbedMessage =
        secrets.length > 0
          ? scrubErrorMessage(errPayload.message, secrets)
          : errPayload.message;
      const errFrame = buildErrorResultFrame(
        frame.callId,
        frame.generation,
        errPayload.code,
        scrubbedMessage,
      );
      budgeted = enforceResultBudget(errFrame);
    } finally {
      this.clearInFlight(frame.callId, controller);
    }

    this.recordTombstone(frame.callId, budgeted.frame, budgeted.bytes);
    if (frame.generation === this.currentGeneration) {
      this.options.sendResult(budgeted.frame);
    }
  }

  private clearInFlight(callId: string, controller: AbortController): void {
    const current = this.inFlight.get(callId);
    if (!current || current.controller !== controller) {
      return;
    }
    if (current.timer !== null) {
      clearTimeout(current.timer);
    }
    if (current.cancelTimer !== null) {
      clearTimeout(current.cancelTimer);
    }
    this.inFlight.delete(callId);
  }

  private recordTombstone(
    callId: string,
    frame: MachineCallResultFrame,
    bytes: number,
  ): void {
    const now = this.clock();
    this.pruneTombstones(now);
    const existing = this.tombstones.get(callId);
    if (existing) {
      this.tombstones.delete(callId);
      this.tombstoneTotalBytes -= existing.bytes;
    }
    while (
      this.tombstones.size > 0 &&
      (this.tombstones.size >= this.maxTombstones ||
        this.tombstoneTotalBytes + bytes > this.maxTombstoneBytes)
    ) {
      const oldestKey = this.tombstones.keys().next().value;
      if (oldestKey === undefined) break;
      const removed = this.tombstones.get(oldestKey);
      this.tombstones.delete(oldestKey);
      if (removed) {
        this.tombstoneTotalBytes -= removed.bytes;
      }
    }
    this.tombstones.set(callId, { settledAt: now, bytes, frame });
    this.tombstoneTotalBytes += bytes;
  }

  private pruneTombstones(now: number): void {
    for (const [key, entry] of this.tombstones) {
      if (now - entry.settledAt >= this.tombstoneTtlMs) {
        this.tombstones.delete(key);
        this.tombstoneTotalBytes -= entry.bytes;
      } else {
        break;
      }
    }
  }
}
