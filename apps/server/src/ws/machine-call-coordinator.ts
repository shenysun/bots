import { randomUUID } from 'node:crypto';
import {
  MACHINE_CALL_ARGS_MAX_BYTES,
  MACHINE_CALL_RESULT_MAX_BYTES,
  utf8ByteLength,
  type MachineCallResultFrame,
  type MachineToolName,
} from '@bots/protocol';
import { ExecutionTargetError } from '../execution/types.js';
import type { BotsRepository } from '../repositories/types.js';
import {
  sendMachineFrame,
  type MachineRegistry,
  type RegisteredMachineConnection,
} from './machine-registry.js';

const DEFAULT_CALL_TIMEOUT_MS = 125_000;

export interface MachineCallInput {
  readonly userId: string;
  readonly machineId: string;
  readonly tool: MachineToolName;
  readonly args: Record<string, unknown>;
  readonly expectedGeneration?: number;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

export interface MachineCallCoordinatorDeps {
  readonly repository: BotsRepository;
  readonly machineRegistry: MachineRegistry;
  readonly defaultCallTimeoutMs?: number;
}

interface PendingCall {
  readonly callId: string;
  readonly userId: string;
  readonly machineId: string;
  readonly machineKey: string;
  readonly generation: number;
  readonly timer: ReturnType<typeof setTimeout>;
  readonly cleanupSignal: () => void;
  readonly resolve: (value: unknown) => void;
  readonly reject: (err: Error) => void;
}

function keyOf(userId: string, machineId: string): string {
  return `${userId}:${machineId}`;
}

function assertArgsBudget(args: Record<string, unknown>): void {
  let serializedArgs: string;
  try {
    serializedArgs = JSON.stringify(args);
  } catch {
    throw new ExecutionTargetError(
      'VALIDATION_ERROR',
      'Tool arguments must be JSON-serializable.',
    );
  }
  const argBytes = utf8ByteLength(serializedArgs);
  if (argBytes > MACHINE_CALL_ARGS_MAX_BYTES) {
    throw new ExecutionTargetError(
      'PAYLOAD_TOO_LARGE',
      `Tool arguments exceed maximum budget of ${MACHINE_CALL_ARGS_MAX_BYTES} bytes (received ${argBytes} bytes).`,
    );
  }
}

export class MachineCallCoordinator {
  private readonly repository: BotsRepository;
  private readonly machineRegistry: MachineRegistry;
  private readonly defaultCallTimeoutMs: number;
  private readonly pendingCalls = new Map<string, PendingCall>();
  private readonly callsByMachine = new Map<string, Set<string>>();

  constructor(deps: MachineCallCoordinatorDeps) {
    this.repository = deps.repository;
    this.machineRegistry = deps.machineRegistry;
    this.defaultCallTimeoutMs =
      deps.defaultCallTimeoutMs ?? DEFAULT_CALL_TIMEOUT_MS;
  }

  get pendingCount(): number {
    return this.pendingCalls.size;
  }

  async call(input: MachineCallInput): Promise<unknown> {
    assertArgsBudget(input.args);
    const conn = await this.verifyCallableConnection(input);
    return this.dispatchPendingCall(input, conn);
  }

  handleCallResult(
    connection: RegisteredMachineConnection,
    frame: MachineCallResultFrame,
  ): void {
    const pending = this.pendingCalls.get(frame.callId);
    if (!pending) return;
    if (
      pending.userId !== connection.userId ||
      pending.machineId !== connection.machineId ||
      pending.generation !== connection.generation ||
      frame.generation !== connection.generation
    ) {
      return;
    }

    this.removePending(frame.callId);
    if (!frame.ok) {
      pending.reject(
        new ExecutionTargetError(frame.error.code, frame.error.message),
      );
      return;
    }

    const resultBytes = utf8ByteLength(JSON.stringify(frame.result ?? null));
    if (resultBytes > MACHINE_CALL_RESULT_MAX_BYTES) {
      pending.reject(
        new ExecutionTargetError(
          'PAYLOAD_TOO_LARGE',
          `Tool result exceeds maximum budget of ${MACHINE_CALL_RESULT_MAX_BYTES} bytes.`,
        ),
      );
      return;
    }
    pending.resolve(frame.result);
  }

  abortMachineCalls(
    userId: string,
    machineId: string,
    options: { reason: string; sendCancel: boolean; generation?: number },
  ): void {
    const machineKey = keyOf(userId, machineId);
    const callIds = this.callsByMachine.get(machineKey);
    if (!callIds || callIds.size === 0) return;

    for (const callId of [...callIds]) {
      const pending = this.pendingCalls.get(callId);
      if (!pending) continue;
      if (
        options.generation !== undefined &&
        pending.generation !== options.generation
      ) {
        continue;
      }
      this.removePending(callId);
      if (options.sendCancel) {
        this.sendCancelIfAlive(
          userId,
          machineId,
          pending.generation,
          callId,
          options.reason,
        );
      }
      pending.reject(
        new ExecutionTargetError('SANDBOX_UNAVAILABLE', options.reason),
      );
    }
  }

  dispose(): void {
    for (const callId of [...this.pendingCalls.keys()]) {
      const pending = this.removePending(callId);
      pending?.reject(
        new ExecutionTargetError('SANDBOX_UNAVAILABLE', 'Server shutting down'),
      );
    }
  }

  private async verifyCallableConnection(
    input: MachineCallInput,
  ): Promise<RegisteredMachineConnection> {
    if (input.signal?.aborted) {
      throw new ExecutionTargetError('EXECUTION_ERROR', 'Execution aborted');
    }
    const initialConn = this.machineRegistry.getConnection(
      input.userId,
      input.machineId,
    );
    if (!initialConn || initialConn.socket.readyState !== initialConn.socket.OPEN) {
      throw new ExecutionTargetError(
        'SANDBOX_UNAVAILABLE',
        `Desktop host "${input.machineId}" is offline.`,
      );
    }
    if (
      input.expectedGeneration !== undefined &&
      initialConn.generation !== input.expectedGeneration
    ) {
      throw new ExecutionTargetError(
        'SANDBOX_UNAVAILABLE',
        `Desktop host "${input.machineId}" connection changed during turn; locked target invalidated.`,
      );
    }
    const record = await this.repository.findDesktopHost(
      input.userId,
      input.machineId,
    );
    if (!record || !record.remoteUseEnabled) {
      throw new ExecutionTargetError(
        'SANDBOX_UNAVAILABLE',
        `Remote use is disabled for desktop host "${input.machineId}".`,
      );
    }
    if (input.signal?.aborted) {
      throw new ExecutionTargetError('EXECUTION_ERROR', 'Execution aborted');
    }
    const conn = this.machineRegistry.getConnection(
      input.userId,
      input.machineId,
    );
    if (
      !conn ||
      conn.generation !== initialConn.generation ||
      conn.socket.readyState !== conn.socket.OPEN
    ) {
      throw new ExecutionTargetError(
        'SANDBOX_UNAVAILABLE',
        `Desktop host "${input.machineId}" connection changed during dispatch.`,
      );
    }
    return conn;
  }

  private failPendingCall(
    callId: string,
    input: MachineCallInput,
    generation: number,
    cancelReason: string,
    err: ExecutionTargetError,
  ): void {
    const entry = this.removePending(callId);
    if (!entry) return;
    this.sendCancelIfAlive(
      input.userId,
      input.machineId,
      generation,
      callId,
      cancelReason,
    );
    entry.reject(err);
  }

  private dispatchPendingCall(
    input: MachineCallInput,
    conn: RegisteredMachineConnection,
  ): Promise<unknown> {
    const callId = randomUUID();
    const generation = conn.generation;
    const timeoutBudgetMs =
      input.timeoutMs !== undefined ? input.timeoutMs + 5_000 : this.defaultCallTimeoutMs;

    return new Promise((resolve, reject) => {
      const onAbort = () =>
        this.failPendingCall(
          callId,
          input,
          generation,
          'Caller aborted',
          new ExecutionTargetError('EXECUTION_ERROR', 'Execution aborted'),
        );
      input.signal?.addEventListener('abort', onAbort, { once: true });

      const timer = setTimeout(
        () =>
          this.failPendingCall(
            callId,
            input,
            generation,
            'Server call timeout',
            new ExecutionTargetError(
              'TIMEOUT',
              `Desktop host tool "${input.tool}" timed out after ${timeoutBudgetMs}ms`,
            ),
          ),
        timeoutBudgetMs,
      );

      this.registerPending({
        callId,
        userId: input.userId,
        machineId: input.machineId,
        machineKey: keyOf(input.userId, input.machineId),
        generation,
        timer,
        cleanupSignal: () => input.signal?.removeEventListener('abort', onAbort),
        resolve,
        reject,
      });
      sendMachineFrame(conn.socket, {
        type: 'machine.call',
        callId,
        generation,
        tool: input.tool,
        args: input.args,
        ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
      });
    });
  }

  private registerPending(pending: PendingCall): void {
    this.pendingCalls.set(pending.callId, pending);
    let machineSet = this.callsByMachine.get(pending.machineKey);
    if (!machineSet) {
      machineSet = new Set();
      this.callsByMachine.set(pending.machineKey, machineSet);
    }
    machineSet.add(pending.callId);
  }

  private removePending(callId: string): PendingCall | null {
    const pending = this.pendingCalls.get(callId);
    if (!pending) return null;
    this.pendingCalls.delete(callId);
    clearTimeout(pending.timer);
    pending.cleanupSignal();

    const machineSet = this.callsByMachine.get(pending.machineKey);
    if (machineSet) {
      machineSet.delete(callId);
      if (machineSet.size === 0) {
        this.callsByMachine.delete(pending.machineKey);
      }
    }
    return pending;
  }

  private sendCancelIfAlive(
    userId: string,
    machineId: string,
    generation: number,
    callId: string,
    reason: string,
  ): void {
    const conn = this.machineRegistry.getConnection(userId, machineId);
    if (
      !conn ||
      conn.generation !== generation ||
      conn.socket.readyState !== conn.socket.OPEN
    ) {
      return;
    }
    sendMachineFrame(conn.socket, {
      type: 'machine.cancel',
      callId,
      generation,
      reason,
    });
  }
}
