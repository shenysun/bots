import {
  MachineToolResultSchemas,
  MAX_DELETE_PATHS,
  type DestructiveActionPreview,
  type MachineToolName,
} from '@bots/protocol';
import type { z } from 'zod';
import type { MachineCallCoordinator } from '../ws/machine-call-coordinator.js';
import {
  assertCommandLength,
  assertPathLength,
  assertSafeBrowserUrl,
  assertToolArgsBudget,
  assertWriteContentBudget,
  resolveShellTimeoutMs,
} from './guards.js';
import {
  ExecutionTargetError,
  type BrowserActHooks,
  type BrowserActInput,
  type BrowserActResult,
  type BrowserNavigateInput,
  type BrowserNavigateResult,
  type BrowserScreenshotInput,
  type BrowserScreenshotResult,
  type BrowserSnapshotInput,
  type BrowserSnapshotResult,
  type DeletePathInput,
  type DeletePathResult,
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
  readonly capabilities?: ReadonlySet<string>;
  readonly coordinator: MachineCallCoordinator;
  readonly signal?: AbortSignal;
  readonly approvalGate?: (input: {
    readonly tool: MachineToolName;
    readonly args: Record<string, unknown>;
    readonly signal?: AbortSignal;
    readonly destructivePreview?: DestructiveActionPreview;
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
  opts?: {
    timeoutMs?: number;
    signal?: AbortSignal;
    onDispatched?: () => void;
    resolveSecretEnv?: () => Promise<Record<string, string> | undefined>;
    destructivePreview?: DestructiveActionPreview;
  },
): Promise<T> {
  assertToolArgsBudget(args);
  const combinedSignal = combineSignals(options.signal, opts?.signal);
  await options.approvalGate?.({
    tool,
    args,
    signal: combinedSignal,
    ...(opts?.destructivePreview
      ? { destructivePreview: opts.destructivePreview }
      : {}),
  });
  const rawResult = await options.coordinator.call({
    userId: options.userId,
    machineId: options.machineId,
    expectedGeneration: options.expectedGeneration,
    tool,
    args,
    timeoutMs: opts?.timeoutMs,
    signal: combinedSignal,
    ...(opts?.onDispatched ? { onDispatched: opts.onDispatched } : {}),
    ...(opts?.resolveSecretEnv
      ? { resolveSecretEnv: opts.resolveSecretEnv }
      : {}),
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
      ...(input.secrets && input.secrets.length > 0
        ? { secrets: [...input.secrets] }
        : {}),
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

function buildBrowserNavigateArgs(
  input: BrowserNavigateInput,
): Record<string, unknown> {
  if (input.url !== undefined) {
    assertSafeBrowserUrl(input.url, 'desktop_metadata_only');
  }
  return {
    ...(input.action !== undefined ? { action: input.action } : {}),
    ...(input.url !== undefined ? { url: input.url } : {}),
    ...(input.tabId !== undefined ? { tabId: input.tabId } : {}),
    ...(input.threadId !== undefined ? { threadId: input.threadId } : {}),
  };
}

function buildBrowserTabScopeArgs(input: {
  tabId?: string;
  threadId?: string;
  fullPage?: boolean;
}): Record<string, unknown> {
  return {
    ...(input.tabId !== undefined ? { tabId: input.tabId } : {}),
    ...(input.threadId !== undefined ? { threadId: input.threadId } : {}),
    ...(input.fullPage !== undefined ? { fullPage: input.fullPage } : {}),
  };
}

function buildBrowserActArgs(input: BrowserActInput): Record<string, unknown> {
  return {
    action: input.action,
    ...(input.ref !== undefined ? { ref: input.ref } : {}),
    ...(input.text !== undefined ? { text: input.text } : {}),
    ...(input.key !== undefined ? { key: input.key } : {}),
    ...(input.value !== undefined ? { value: input.value } : {}),
    ...(input.direction !== undefined ? { direction: input.direction } : {}),
    ...(input.amount !== undefined ? { amount: input.amount } : {}),
    ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
    ...(input.tabId !== undefined ? { tabId: input.tabId } : {}),
    ...(input.threadId !== undefined ? { threadId: input.threadId } : {}),
  };
}

function buildPreviewDeleteArgs(
  input: DeletePathInput,
): Record<string, unknown> {
  if (!Array.isArray(input.paths) || input.paths.length === 0) {
    throw new ExecutionTargetError(
      'VALIDATION_ERROR',
      'paths must contain at least one path to delete.',
    );
  }
  if (input.paths.length > MAX_DELETE_PATHS) {
    throw new ExecutionTargetError(
      'VALIDATION_ERROR',
      `Cannot delete more than ${MAX_DELETE_PATHS} paths in a single call.`,
    );
  }
  for (const rawPath of input.paths) {
    if (typeof rawPath !== 'string' || rawPath.length === 0) {
      throw new ExecutionTargetError(
        'VALIDATION_ERROR',
        'Each path in paths must be a non-empty string.',
      );
    }
    assertPathLength(rawPath);
  }
  return {
    paths: [...input.paths],
    ...(input.permanent !== undefined ? { permanent: input.permanent } : {}),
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
        ...(input.resolveSecretEnv
          ? { resolveSecretEnv: input.resolveSecretEnv }
          : {}),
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
    browserNavigate: async (
      input: BrowserNavigateInput,
    ): Promise<BrowserNavigateResult> =>
      invokeMachineTool(
        options,
        'browser_navigate',
        buildBrowserNavigateArgs(input),
        MachineToolResultSchemas.browser_navigate,
      ),
    browserSnapshot: (
      input: BrowserSnapshotInput,
    ): Promise<BrowserSnapshotResult> =>
      invokeMachineTool(
        options,
        'browser_snapshot',
        buildBrowserTabScopeArgs(input),
        MachineToolResultSchemas.browser_snapshot,
      ),
    browserScreenshot: (
      input: BrowserScreenshotInput,
    ): Promise<BrowserScreenshotResult> =>
      invokeMachineTool(
        options,
        'browser_screenshot',
        buildBrowserTabScopeArgs(input),
        MachineToolResultSchemas.browser_screenshot,
      ),
    browserAct: (
      input: BrowserActInput,
      hooks?: BrowserActHooks,
    ): Promise<BrowserActResult> =>
      invokeMachineTool(
        options,
        'browser_act',
        buildBrowserActArgs(input),
        MachineToolResultSchemas.browser_act,
        hooks?.onDispatched ? { onDispatched: hooks.onDispatched } : undefined,
      ),
    deletePath: async (input: DeletePathInput): Promise<DeletePathResult> => {
      if (!options.capabilities?.has('delete_path')) {
        throw new ExecutionTargetError(
          'SANDBOX_UNAVAILABLE',
          `Desktop host "${options.machineId}" does not support delete_path; please update the desktop app.`,
        );
      }
      if (!options.approvalGate) {
        throw new ExecutionTargetError(
          'EXECUTION_ERROR',
          'delete_path requires an active execution approval gate.',
        );
      }
      const previewArgs = buildPreviewDeleteArgs(input);
      const preview = await invokeMachineTool(
        options,
        'preview_delete',
        previewArgs,
        MachineToolResultSchemas.preview_delete,
      );
      if (preview.allMissing || preview.resolvedTargets.length === 0) {
        throw new ExecutionTargetError(
          'NOT_FOUND',
          'None of the requested paths exist on the Desktop Host.',
        );
      }
      if (input.permanent === true) {
        if (preview.destructivePreview.truncated) {
          throw new ExecutionTargetError(
            'VALIDATION_ERROR',
            'Permanent deletion is refused when the preview scan is truncated; use OS Trash (permanent: false) or target smaller paths.',
          );
        }
        if (
          typeof preview.expectedDigest !== 'string' ||
          preview.expectedDigest.trim().length === 0
        ) {
          throw new ExecutionTargetError(
            'EXECUTION_ERROR',
            'Permanent deletion requires a non-empty expectedDigest from preview_delete.',
          );
        }
      }
      const deleteArgs: Record<string, unknown> = {
        ...previewArgs,
        expectedTargets: preview.resolvedTargets,
        ...(preview.expectedDigest !== undefined
          ? { expectedDigest: preview.expectedDigest }
          : {}),
      };
      return invokeMachineTool(
        options,
        'delete_path',
        deleteArgs,
        MachineToolResultSchemas.delete_path,
        { destructivePreview: preview.destructivePreview },
      );
    },
  };
}
