import {
  createSdkMcpServer,
  tool,
  type McpSdkServerConfigWithInstance,
} from '@anthropic-ai/claude-agent-sdk';
import {
  BrowserRequestHandoffInputSchema,
  COMPUTER_MCP_SERVER_NAME,
  MachineBrowserActArgsSchema,
  MachineBrowserNavigateArgsSchema,
  MachineBrowserScreenshotArgsSchema,
  MachineBrowserSnapshotArgsSchema,
  type BrowserRequestHandoffResult,
  type DesktopHostDto,
  type TargetPreference,
} from '@bots/protocol';
import { z } from 'zod';
import {
  assertBrowserHttpUrl,
  assertToolArgsBudget,
} from '../execution/guards.js';
import type { AutoHandoffSuppressionHooks } from '../execution/handoff-registry.js';
import {
  ExecutionTargetError,
  type ExecutionTarget,
} from '../execution/types.js';

export { COMPUTER_MCP_SERVER_NAME };

export const COMPUTER_READONLY_TOOL_NAMES = ['list_machines'] as const;

export const BROWSER_TOOL_NAMES = [
  'browser_navigate',
  'browser_snapshot',
  'browser_screenshot',
  'browser_act',
  'browser_request_handoff',
] as const;

export type BrowserToolName = (typeof BROWSER_TOOL_NAMES)[number];

const BROWSER_TOOL_NAME_SET: ReadonlySet<string> = new Set(BROWSER_TOOL_NAMES);

export function isBrowserToolName(name: string): name is BrowserToolName {
  return BROWSER_TOOL_NAME_SET.has(name);
}

export const COMPUTER_EXECUTION_TOOL_NAMES = [
  'shell',
  'read_file',
  'write_file',
  'edit_file',
  'list_directory',
  'find_files',
  'search_content',
  ...BROWSER_TOOL_NAMES,
] as const;

export const COMPUTER_TOOL_NAMES = [
  ...COMPUTER_READONLY_TOOL_NAMES,
  ...COMPUTER_EXECUTION_TOOL_NAMES,
] as const;

export type ComputerReadonlyToolName =
  (typeof COMPUTER_READONLY_TOOL_NAMES)[number];
export type ComputerExecutionToolName =
  (typeof COMPUTER_EXECUTION_TOOL_NAMES)[number];
export type ComputerToolName = (typeof COMPUTER_TOOL_NAMES)[number];

export const COMPUTER_READONLY_ALLOWED_MCP_TOOLS =
  COMPUTER_READONLY_TOOL_NAMES.map(
    (name) => `mcp__${COMPUTER_MCP_SERVER_NAME}__${name}`,
  );

export const COMPUTER_EXECUTION_ALLOWED_MCP_TOOLS =
  COMPUTER_EXECUTION_TOOL_NAMES.map(
    (name) => `mcp__${COMPUTER_MCP_SERVER_NAME}__${name}`,
  );

export const COMPUTER_ALLOWED_MCP_TOOLS = [
  ...COMPUTER_READONLY_ALLOWED_MCP_TOOLS,
  ...COMPUTER_EXECUTION_ALLOWED_MCP_TOOLS,
] as const;

export const ListMachinesShape = {};
export const ShellShape = {
  command: z.string().min(1),
  cwd: z.string().min(1).optional(),
  timeoutMs: z.number().finite().optional(),
};
export const ReadFileShape = {
  path: z.string().min(1),
  offset: z.number().int().positive().optional(),
  limit: z.number().int().positive().optional(),
};
export const WriteFileShape = { path: z.string().min(1), content: z.string() };
export const EditFileShape = {
  path: z.string().min(1),
  oldText: z.string().min(1),
  newText: z.string(),
  replaceAll: z.boolean().optional(),
};
export const ListDirectoryShape = { path: z.string().min(1).optional() };
export const FindFilesShape = {
  pattern: z.string().min(1),
  path: z.string().min(1).optional(),
};
export const SearchContentShape = {
  query: z.string().min(1),
  path: z.string().min(1).optional(),
  isRegex: z.boolean().optional(),
  caseSensitive: z.boolean().optional(),
};
export const BrowserNavigateShape = MachineBrowserNavigateArgsSchema.shape;
export const BrowserSnapshotShape = MachineBrowserSnapshotArgsSchema.shape;
export const BrowserScreenshotShape = MachineBrowserScreenshotArgsSchema.shape;

export const BrowserActShape = MachineBrowserActArgsSchema.shape;

export const BrowserRequestHandoffShape =
  BrowserRequestHandoffInputSchema.shape;

const ListMachinesSchema = z.object(ListMachinesShape).strict();
const ShellSchema = z.object(ShellShape);
const ReadFileSchema = z.object(ReadFileShape);
const WriteFileSchema = z.object(WriteFileShape);
const EditFileSchema = z.object(EditFileShape);
const ListDirectorySchema = z.object(ListDirectoryShape);
const FindFilesSchema = z.object(FindFilesShape);
const SearchContentSchema = z.object(SearchContentShape);
const BrowserNavigateSchema = MachineBrowserNavigateArgsSchema;
const BrowserSnapshotSchema = MachineBrowserSnapshotArgsSchema;
const BrowserScreenshotSchema = MachineBrowserScreenshotArgsSchema;
const BrowserActSchema = MachineBrowserActArgsSchema;

export type ActiveComputerTargetSummary =
  | {
      readonly kind: 'cloud_sandbox';
      readonly available: true;
    }
  | {
      readonly kind: 'desktop_host';
      readonly available: boolean;
      readonly machineId?: string;
      readonly label?: string;
      readonly reason?: 'remote_use_disabled' | 'offline';
    }
  | {
      readonly kind: 'none';
      readonly available: false;
      readonly reason: 'execution_disabled';
    };

export interface ComputerMachinesSnapshot {
  readonly executionEnabled: boolean;
  readonly targetPreference: TargetPreference;
  readonly activeTarget: ActiveComputerTargetSummary;
  readonly machines: readonly DesktopHostDto[];
}

export interface HumanHandoffRequest {
  readonly reason: string;
  readonly prompt: string;
  readonly tabId: string;
  readonly url: string;
  readonly title?: string;
  readonly sourceTool?: BrowserToolName;
  readonly toolCallId?: string;
  readonly origin?: string;
}

export interface ComputerToolContext {
  readonly executionEnabled: boolean;
  readonly target?: ExecutionTarget;
  readonly threadId?: string;
  readonly listMachines?: () => Promise<ComputerMachinesSnapshot>;
  readonly requestHumanHandoff?: (req: HumanHandoffRequest) => Promise<void>;
  readonly autoHandoffSuppression?: AutoHandoffSuppressionHooks;
}

export interface ComputerToolImageBlock {
  readonly data: string;
  readonly mimeType: string;
}

export interface ComputerToolResult {
  readonly ok: boolean;
  readonly code: string;
  readonly message: string;
  readonly data?: unknown;
  readonly images?: readonly ComputerToolImageBlock[];
}

export interface ComputerToolDispatcher {
  invoke(
    name: ComputerToolName,
    rawArgs?: unknown,
  ): Promise<ComputerToolResult>;
}

export function toComputerMcpResult(result: ComputerToolResult) {
  const { images, ...jsonPayload } = result;
  const content: Array<
    | { type: 'text'; text: string }
    | { type: 'image'; data: string; mimeType: string }
  > = [{ type: 'text', text: JSON.stringify(jsonPayload) }];
  if (images) {
    for (const img of images) {
      content.push({ type: 'image', data: img.data, mimeType: img.mimeType });
    }
  }
  return {
    content,
    isError: !result.ok,
  };
}

function formatErrorResult(err: unknown): ComputerToolResult {
  if (err instanceof ExecutionTargetError) {
    return {
      ok: false,
      code: err.code,
      message: err.message,
    };
  }
  return {
    ok: false,
    code: 'EXECUTION_ERROR',
    message: err instanceof Error ? err.message : 'Execution failed',
  };
}

function parseOrThrow<T>(schema: z.ZodType<T>, rawArgs: unknown): T {
  const parsed = schema.safeParse(rawArgs);
  if (!parsed.success) {
    throw new ExecutionTargetError(
      'VALIDATION_ERROR',
      parsed.error.issues
        .map((i) => `${i.path.join('.') || 'args'}: ${i.message}`)
        .join('; '),
    );
  }
  return parsed.data;
}

async function handleListMachines(
  rawArgs: unknown,
  ctx: ComputerToolContext,
): Promise<ComputerToolResult> {
  parseOrThrow(ListMachinesSchema, rawArgs ?? {});
  if (!ctx.listMachines) {
    return {
      ok: false,
      code: 'MACHINES_UNAVAILABLE',
      message: 'Machine directory is not available in this runtime.',
    };
  }
  const snapshot = await ctx.listMachines();
  const onlineCount = snapshot.machines.filter((m) => m.online).length;
  return {
    ok: true,
    code: 'MACHINES_LISTED',
    message: `Found ${snapshot.machines.length} registered desktop machine(s) (${onlineCount} online).`,
    data: snapshot,
  };
}

async function dispatchBrowserTool(
  name: BrowserToolName,
  rawArgs: unknown,
  ctx: ComputerToolContext,
): Promise<ComputerToolResult> {
  const target = ctx.target!;
  const defaultThreadId = ctx.threadId;
  const withThread = <T extends { threadId?: string }>(args: T): T =>
    args.threadId === undefined && defaultThreadId !== undefined
      ? { ...args, threadId: defaultThreadId }
      : args;

  switch (name) {
    case 'browser_navigate': {
      const args = withThread(parseOrThrow(BrowserNavigateSchema, rawArgs ?? {}));
      if (args.url !== undefined) {
        assertBrowserHttpUrl(args.url);
      }
      const data = await target.browserNavigate(args);
      return {
        ok: true,
        code: 'BROWSER_NAVIGATED',
        message: `Browser on ${data.url || 'about:blank'} (${data.tabs.length} open tab(s)).`,
        data,
      };
    }
    case 'browser_snapshot': {
      const args = withThread(parseOrThrow(BrowserSnapshotSchema, rawArgs ?? {}));
      const data = await target.browserSnapshot(args);
      return {
        ok: true,
        code: 'BROWSER_SNAPSHOT',
        message: `Captured ARIA snapshot for ${data.url || 'about:blank'}.`,
        data,
      };
    }
    case 'browser_screenshot': {
      const args = withThread(
        parseOrThrow(BrowserScreenshotSchema, rawArgs ?? {}),
      );
      const { base64, ...meta } = await target.browserScreenshot(args);
      return {
        ok: true,
        code: 'BROWSER_SCREENSHOT',
        message: `Captured ${meta.width}x${meta.height} screenshot of ${meta.url || 'about:blank'}.`,
        data: meta,
        images: [{ data: base64, mimeType: meta.mimeType }],
      };
    }
    case 'browser_act': {
      const args = withThread(parseOrThrow(BrowserActSchema, rawArgs));
      const data = await target.browserAct(args);
      return {
        ok: true,
        code: 'BROWSER_ACTED',
        message: `Executed browser action "${data.action}" on ${data.url || 'about:blank'}.`,
        data,
      };
    }
    case 'browser_request_handoff': {
      const args = parseOrThrow(BrowserRequestHandoffInputSchema, rawArgs);
      if (!ctx.requestHumanHandoff) {
        return {
          ok: false,
          code: 'BROWSER_UNAVAILABLE',
          message:
            'Human Handoff live takeover is only available in Cloud Sandbox. On Desktop Host, ask the user to authenticate directly in the visible browser window.',
        };
      }
      const before = await target.browserSnapshot(
        defaultThreadId !== undefined ? { threadId: defaultThreadId } : {},
      );
      await ctx.requestHumanHandoff({
        reason: args.reason,
        prompt: args.prompt,
        tabId: before.activeTabId,
        url: before.url,
        title: before.title,
      });
      const after = await target.browserSnapshot({
        ...(defaultThreadId !== undefined ? { threadId: defaultThreadId } : {}),
        tabId: before.activeTabId,
      });
      const result: BrowserRequestHandoffResult = {
        resumed: true,
        url: after.url,
        title: after.title,
      };
      return {
        ok: true,
        code: 'HANDOFF_RESUMED',
        message: `Human Handoff completed. Browser tab is now at ${after.url || 'about:blank'} (${after.title || 'untitled'}).`,
        data: result,
      };
    }
  }
}

async function dispatchFileOrSearchTool(
  name: Exclude<ComputerExecutionToolName, 'shell' | BrowserToolName>,
  rawArgs: unknown,
  target: ExecutionTarget,
): Promise<ComputerToolResult> {
  switch (name) {
    case 'read_file': {
      const args = parseOrThrow(ReadFileSchema, rawArgs);
      const data = await target.readFile(args);
      return {
        ok: true,
        code: 'FILE_READ',
        message: `Read ${data.endLine - data.startLine + 1} lines from ${data.path}.`,
        data,
      };
    }
    case 'write_file': {
      const args = parseOrThrow(WriteFileSchema, rawArgs);
      const data = await target.writeFile(args);
      return {
        ok: true,
        code: 'FILE_WRITTEN',
        message: `Wrote ${data.bytesWritten} bytes to ${data.path}.`,
        data,
      };
    }
    case 'edit_file': {
      const args = parseOrThrow(EditFileSchema, rawArgs);
      const data = await target.editFile(args);
      return {
        ok: true,
        code: 'FILE_EDITED',
        message: `Applied ${data.replacements} replacement(s) in ${data.path}.`,
        data,
      };
    }
    case 'list_directory': {
      const args = parseOrThrow(ListDirectorySchema, rawArgs ?? {});
      const data = await target.listDirectory(args);
      return {
        ok: true,
        code: 'DIRECTORY_LISTED',
        message: `Listed ${data.entries.length} entry(s) in ${data.path}.`,
        data,
      };
    }
    case 'find_files': {
      const args = parseOrThrow(FindFilesSchema, rawArgs);
      const data = await target.findFiles(args);
      return {
        ok: true,
        code: 'FILES_FOUND',
        message: `Found ${data.files.length} file(s) matching "${args.pattern}".`,
        data,
      };
    }
    case 'search_content': {
      const args = parseOrThrow(SearchContentSchema, rawArgs);
      const data = await target.searchContent(args);
      return {
        ok: true,
        code: 'CONTENT_SEARCHED',
        message: `Found ${data.matches.length} match(es) for "${args.query}".`,
        data,
      };
    }
  }
}

async function dispatchExecutionTool(
  name: ComputerExecutionToolName,
  rawArgs: unknown,
  ctx: ComputerToolContext,
): Promise<ComputerToolResult> {
  if (!ctx.executionEnabled || !ctx.target) {
    return {
      ok: false,
      code: 'EXECUTION_DISABLED',
      message:
        'Remote execution is disabled for this Bot. Computer execution tools cannot be invoked.',
    };
  }
  assertToolArgsBudget(rawArgs);
  if (name === 'shell') {
    const args = parseOrThrow(ShellSchema, rawArgs);
    const data = await ctx.target.shell(args);
    return {
      ok: data.exitCode === 0,
      code: data.exitCode === 0 ? 'SHELL_OK' : 'SHELL_NON_ZERO',
      message:
        data.exitCode === 0
          ? `Command exited with code 0 in ${data.cwd}.`
          : `Command exited with code ${data.exitCode} in ${data.cwd}.`,
      data,
    };
  }
  if (isBrowserToolName(name)) {
    return dispatchBrowserTool(name, rawArgs, ctx);
  }
  return dispatchFileOrSearchTool(name, rawArgs, ctx.target);
}

export function createComputerToolDispatcher(
  ctx: ComputerToolContext,
): ComputerToolDispatcher {
  return {
    async invoke(name, rawArgs): Promise<ComputerToolResult> {
      try {
        if (name === 'list_machines') {
          return await handleListMachines(rawArgs, ctx);
        }
        return await dispatchExecutionTool(name, rawArgs, ctx);
      } catch (err) {
        return formatErrorResult(err);
      }
    },
  };
}

export function createComputerMcpServer(
  ctx: ComputerToolContext,
): McpSdkServerConfigWithInstance {
  const dispatcher = createComputerToolDispatcher(ctx);

  return createSdkMcpServer({
    name: COMPUTER_MCP_SERVER_NAME,
    version: '1.0.0',
    alwaysLoad: true,
    tools: [
      tool(
        'list_machines',
        'List the current user’s registered Desktop Host machines (online status, remoteUseEnabled flag, platform, arch, lastSeenAt) and this Bot’s active computer target.',
        ListMachinesShape,
        async (args) =>
          toComputerMcpResult(await dispatcher.invoke('list_machines', args)),
      ),
      tool(
        'shell',
        'Run a shell command in the active computer workspace (default cwd is the Bot dedicated directory or Desktop Host home).',
        ShellShape,
        async (args) =>
          toComputerMcpResult(await dispatcher.invoke('shell', args)),
      ),
      tool(
        'read_file',
        'Read text content from a file in the active computer workspace.',
        ReadFileShape,
        async (args) =>
          toComputerMcpResult(await dispatcher.invoke('read_file', args)),
      ),
      tool(
        'write_file',
        'Write text content to a file in the active computer workspace (auto-creates parent directories).',
        WriteFileShape,
        async (args) =>
          toComputerMcpResult(await dispatcher.invoke('write_file', args)),
      ),
      tool(
        'edit_file',
        'Replace exact text in a file (unique match by default, or replaceAll=true).',
        EditFileShape,
        async (args) =>
          toComputerMcpResult(await dispatcher.invoke('edit_file', args)),
      ),
      tool(
        'list_directory',
        'List files and subdirectories in a workspace directory.',
        ListDirectoryShape,
        async (args) =>
          toComputerMcpResult(await dispatcher.invoke('list_directory', args)),
      ),
      tool(
        'find_files',
        'Recursively find files matching a glob or filename pattern.',
        FindFilesShape,
        async (args) =>
          toComputerMcpResult(await dispatcher.invoke('find_files', args)),
      ),
      tool(
        'search_content',
        'Search file contents by keyword or regular expression.',
        SearchContentShape,
        async (args) =>
          toComputerMcpResult(await dispatcher.invoke('search_content', args)),
      ),
      tool(
        'browser_navigate',
        'Navigate the persistent browser (http:/https: URLs only), go back/forward/reload, or list/open/switch/close tabs.',
        BrowserNavigateShape,
        async (args) =>
          toComputerMcpResult(
            await dispatcher.invoke('browser_navigate', args),
          ),
      ),
      tool(
        'browser_snapshot',
        'Capture the current page URL, title, open tabs, and ARIA accessibility snapshot with element refs for browser_act.',
        BrowserSnapshotShape,
        async (args) =>
          toComputerMcpResult(
            await dispatcher.invoke('browser_snapshot', args),
          ),
      ),
      tool(
        'browser_screenshot',
        'Capture a JPEG screenshot of the current browser page for visual inspection.',
        BrowserScreenshotShape,
        async (args) =>
          toComputerMcpResult(
            await dispatcher.invoke('browser_screenshot', args),
          ),
      ),
      tool(
        'browser_act',
        'Perform a structured DOM/ARIA interaction (click, fill, type, press, select, hover, scroll, wait) in the persistent browser.',
        BrowserActShape,
        async (args) =>
          toComputerMcpResult(await dispatcher.invoke('browser_act', args)),
      ),
      tool(
        'browser_request_handoff',
        'Pause browser automation and request a Human Handoff in Cloud Sandbox when hitting a login, 2FA, or CAPTCHA wall. Never ask the user for passwords or 2FA codes in chat.',
        BrowserRequestHandoffShape,
        async (args) =>
          toComputerMcpResult(
            await dispatcher.invoke('browser_request_handoff', args),
          ),
      ),
    ],
  });
}
