import {
  MachineToolResultSchemas,
  type MachineToolName,
} from '@bots/protocol';
import type { z } from 'zod';
import type { MachineCallCoordinator } from '../ws/machine-call-coordinator.js';
import {
  assertCommandLength,
  assertPathLength,
  assertToolArgsBudget,
  assertWriteContentBudget,
  resolveShellTimeoutMs,
} from './guards.js';
import {
  ExecutionTargetError,
  type EditFileInput,
  type EditFileResult,
  type ExecutionTarget,
  type FindFilesInput,
  type FindFilesResult,
  type ListDirectoryInput,
  type ListDirectoryResult,
  type ReadFileInput,
  type ReadFileResult,
  type SearchContentInput,
  type SearchContentResult,
  type ShellExecInput,
  type ShellExecResult,
  type WriteFileInput,
  type WriteFileResult,
} from './types.js';

export interface DesktopHostExecutionTargetOptions {
  readonly userId: string;
  readonly machineId: string;
  readonly expectedGeneration?: number;
  readonly coordinator: MachineCallCoordinator;
  readonly signal?: AbortSignal;
  readonly approvalGate?: (input: {
    readonly tool: MachineToolName;
    readonly args: Record<string, unknown>;
    readonly signal?: AbortSignal;
  }) => Promise<void>;
}

function combineSignals(
  baseSignal?: AbortSignal,
  callSignal?: AbortSignal,
): AbortSignal | undefined {
  if (!baseSignal) return callSignal;
  if (!callSignal) return baseSignal;
  return AbortSignal.any([baseSignal, callSignal]);
}

async function invokeMachineTool<T>(
  options: DesktopHostExecutionTargetOptions,
  tool: MachineToolName,
  args: Record<string, unknown>,
  resultSchema: z.ZodType<T>,
  opts?: { timeoutMs?: number; signal?: AbortSignal },
): Promise<T> {
  assertToolArgsBudget(args);
  const combinedSignal = combineSignals(options.signal, opts?.signal);
  await options.approvalGate?.({ tool, args, signal: combinedSignal });
  const rawResult = await options.coordinator.call({
    userId: options.userId,
    machineId: options.machineId,
    expectedGeneration: options.expectedGeneration,
    tool,
    args,
    timeoutMs: opts?.timeoutMs,
    signal: combinedSignal,
  });

  const parsed = resultSchema.safeParse(rawResult);
  if (!parsed.success) {
    throw new ExecutionTargetError(
      'EXECUTION_ERROR',
      `Invalid result payload returned by desktop host for tool "${tool}".`,
    );
  }
  return parsed.data;
}

function buildEditToolArgs(input: EditFileInput): Record<string, unknown> {
  assertPathLength(input.path);
  if (input.oldText.length === 0) {
    throw new ExecutionTargetError(
      'VALIDATION_ERROR',
      'oldText must not be empty.',
    );
  }
  assertWriteContentBudget(input.newText);
  return {
    path: input.path,
    oldText: input.oldText,
    newText: input.newText,
    ...(input.replaceAll !== undefined ? { replaceAll: input.replaceAll } : {}),
  };
}

function buildSearchToolArgs(input: SearchContentInput): Record<string, unknown> {
  if (!input.query) {
    throw new ExecutionTargetError(
      'VALIDATION_ERROR',
      'Search query must not be empty.',
    );
  }
  if (input.path !== undefined) {
    assertPathLength(input.path);
  }
  return {
    query: input.query,
    ...(input.path !== undefined ? { path: input.path } : {}),
    ...(input.isRegex !== undefined ? { isRegex: input.isRegex } : {}),
    ...(input.caseSensitive !== undefined
      ? { caseSensitive: input.caseSensitive }
      : {}),
  };
}

function buildShellToolArgs(input: ShellExecInput): {
  args: Record<string, unknown>;
  timeoutMs: number;
} {
  assertCommandLength(input.command);
  if (input.cwd !== undefined) assertPathLength(input.cwd);
  const timeoutMs = resolveShellTimeoutMs(input.timeoutMs);
  return {
    timeoutMs,
    args: {
      command: input.command,
      ...(input.cwd !== undefined ? { cwd: input.cwd } : {}),
      timeoutMs,
    },
  };
}

function buildReadToolArgs(input: ReadFileInput): Record<string, unknown> {
  assertPathLength(input.path);
  return {
    path: input.path,
    ...(input.offset !== undefined ? { offset: input.offset } : {}),
    ...(input.limit !== undefined ? { limit: input.limit } : {}),
  };
}

function buildWriteToolArgs(input: WriteFileInput): Record<string, unknown> {
  assertPathLength(input.path);
  assertWriteContentBudget(input.content);
  return { path: input.path, content: input.content };
}

function buildListDirectoryArgs(input: ListDirectoryInput): Record<string, unknown> {
  if (input.path !== undefined) assertPathLength(input.path);
  return { ...(input.path !== undefined ? { path: input.path } : {}) };
}

function buildFindFilesArgs(input: FindFilesInput): Record<string, unknown> {
  if (input.path !== undefined) assertPathLength(input.path);
  return {
    pattern: input.pattern,
    ...(input.path !== undefined ? { path: input.path } : {}),
  };
}

export function createDesktopHostExecutionTarget(
  options: DesktopHostExecutionTargetOptions,
): ExecutionTarget {
  return {
    shell(input: ShellExecInput): Promise<ShellExecResult> {
      const { args, timeoutMs } = buildShellToolArgs(input);
      return invokeMachineTool(options, 'shell', args, MachineToolResultSchemas.shell, {
        timeoutMs,
        signal: input.signal,
      });
    },
    readFile: (input: ReadFileInput): Promise<ReadFileResult> =>
      invokeMachineTool(options, 'read_file', buildReadToolArgs(input), MachineToolResultSchemas.read_file),
    writeFile: (input: WriteFileInput): Promise<WriteFileResult> =>
      invokeMachineTool(options, 'write_file', buildWriteToolArgs(input), MachineToolResultSchemas.write_file),
    editFile: (input: EditFileInput): Promise<EditFileResult> =>
      invokeMachineTool(options, 'edit_file', buildEditToolArgs(input), MachineToolResultSchemas.edit_file),
    listDirectory: (input: ListDirectoryInput): Promise<ListDirectoryResult> =>
      invokeMachineTool(options, 'list_directory', buildListDirectoryArgs(input), MachineToolResultSchemas.list_directory),
    findFiles: (input: FindFilesInput): Promise<FindFilesResult> =>
      invokeMachineTool(options, 'find_files', buildFindFilesArgs(input), MachineToolResultSchemas.find_files),
    searchContent: (input: SearchContentInput): Promise<SearchContentResult> =>
      invokeMachineTool(options, 'search_content', buildSearchToolArgs(input), MachineToolResultSchemas.search_content),
  };
}
