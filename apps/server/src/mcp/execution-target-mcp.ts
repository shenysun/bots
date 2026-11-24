import {
  createSdkMcpServer,
  tool,
  type McpSdkServerConfigWithInstance,
} from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import { assertToolArgsBudget } from '../execution/guards.js';
import {
  ExecutionTargetError,
  type ExecutionTarget,
} from '../execution/types.js';

export const EXECUTION_TARGET_MCP_SERVER_NAME = 'execution_target';

export const EXECUTION_TARGET_TOOL_NAMES = [
  'shell',
  'read_file',
  'write_file',
  'edit_file',
  'list_directory',
  'find_files',
  'search_content',
] as const;

export type ExecutionTargetToolName =
  (typeof EXECUTION_TARGET_TOOL_NAMES)[number];

export const EXECUTION_TARGET_ALLOWED_MCP_TOOLS =
  EXECUTION_TARGET_TOOL_NAMES.map(
    (name) => `mcp__${EXECUTION_TARGET_MCP_SERVER_NAME}__${name}`,
  );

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

export const WriteFileShape = {
  path: z.string().min(1),
  content: z.string(),
};

export const EditFileShape = {
  path: z.string().min(1),
  oldText: z.string().min(1),
  newText: z.string(),
  replaceAll: z.boolean().optional(),
};

export const ListDirectoryShape = {
  path: z.string().min(1).optional(),
};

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

const ShellSchema = z.object(ShellShape);
const ReadFileSchema = z.object(ReadFileShape);
const WriteFileSchema = z.object(WriteFileShape);
const EditFileSchema = z.object(EditFileShape);
const ListDirectorySchema = z.object(ListDirectoryShape);
const FindFilesSchema = z.object(FindFilesShape);
const SearchContentSchema = z.object(SearchContentShape);

export interface ExecutionTargetToolContext {
  executionEnabled: boolean;
  target: ExecutionTarget;
}

export interface ExecutionTargetToolResult {
  ok: boolean;
  code: string;
  message: string;
  data?: unknown;
}

export interface ExecutionTargetToolDispatcher {
  invoke(
    name: ExecutionTargetToolName,
    rawArgs: unknown,
  ): Promise<ExecutionTargetToolResult>;
}

function toMcpResult(result: ExecutionTargetToolResult) {
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(result) }],
    isError: !result.ok,
  };
}

function formatErrorResult(err: unknown): ExecutionTargetToolResult {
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
      parsed.error.issues.map((i) => `${i.path.join('.') || 'args'}: ${i.message}`).join('; '),
    );
  }
  return parsed.data;
}

export function createExecutionTargetToolDispatcher(
  ctx: ExecutionTargetToolContext,
): ExecutionTargetToolDispatcher {
  return {
    async invoke(name, rawArgs): Promise<ExecutionTargetToolResult> {
      if (!ctx.executionEnabled) {
        return {
          ok: false,
          code: 'EXECUTION_DISABLED',
          message:
            'Remote execution is disabled for this Bot. Execution Target tools cannot be invoked.',
        };
      }

      try {
        assertToolArgsBudget(rawArgs);

        switch (name) {
          case 'shell': {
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
          case 'read_file': {
            const args = parseOrThrow(ReadFileSchema, rawArgs);
            const data = await ctx.target.readFile(args);
            return {
              ok: true,
              code: 'FILE_READ',
              message: `Read ${data.endLine - data.startLine + 1} lines from ${data.path}.`,
              data,
            };
          }
          case 'write_file': {
            const args = parseOrThrow(WriteFileSchema, rawArgs);
            const data = await ctx.target.writeFile(args);
            return {
              ok: true,
              code: 'FILE_WRITTEN',
              message: `Wrote ${data.bytesWritten} bytes to ${data.path}.`,
              data,
            };
          }
          case 'edit_file': {
            const args = parseOrThrow(EditFileSchema, rawArgs);
            const data = await ctx.target.editFile(args);
            return {
              ok: true,
              code: 'FILE_EDITED',
              message: `Applied ${data.replacements} replacement(s) in ${data.path}.`,
              data,
            };
          }
          case 'list_directory': {
            const args = parseOrThrow(ListDirectorySchema, rawArgs ?? {});
            const data = await ctx.target.listDirectory(args);
            return {
              ok: true,
              code: 'DIRECTORY_LISTED',
              message: `Listed ${data.entries.length} entry(s) in ${data.path}.`,
              data,
            };
          }
          case 'find_files': {
            const args = parseOrThrow(FindFilesSchema, rawArgs);
            const data = await ctx.target.findFiles(args);
            return {
              ok: true,
              code: 'FILES_FOUND',
              message: `Found ${data.files.length} file(s) matching "${args.pattern}".`,
              data,
            };
          }
          case 'search_content': {
            const args = parseOrThrow(SearchContentSchema, rawArgs);
            const data = await ctx.target.searchContent(args);
            return {
              ok: true,
              code: 'CONTENT_SEARCHED',
              message: `Found ${data.matches.length} match(es) for "${args.query}".`,
              data,
            };
          }
        }
      } catch (err) {
        return formatErrorResult(err);
      }
    },
  };
}

export function createExecutionTargetMcpServer(
  ctx: ExecutionTargetToolContext,
): McpSdkServerConfigWithInstance {
  const dispatcher = createExecutionTargetToolDispatcher(ctx);

  return createSdkMcpServer({
    name: EXECUTION_TARGET_MCP_SERVER_NAME,
    version: '1.0.0',
    alwaysLoad: true,
    tools: [
      tool(
        'shell',
        'Run a shell command in the Bot remote workspace (default cwd is the Bot dedicated directory).',
        ShellShape,
        async (args) => toMcpResult(await dispatcher.invoke('shell', args)),
      ),
      tool(
        'read_file',
        'Read text content from a file in the Bot workspace or shared directory.',
        ReadFileShape,
        async (args) => toMcpResult(await dispatcher.invoke('read_file', args)),
      ),
      tool(
        'write_file',
        'Write text content to a file in the Bot workspace or shared directory (auto-creates parent directories).',
        WriteFileShape,
        async (args) => toMcpResult(await dispatcher.invoke('write_file', args)),
      ),
      tool(
        'edit_file',
        'Replace exact text in a file (unique match by default, or replaceAll=true).',
        EditFileShape,
        async (args) => toMcpResult(await dispatcher.invoke('edit_file', args)),
      ),
      tool(
        'list_directory',
        'List files and subdirectories in a workspace directory.',
        ListDirectoryShape,
        async (args) =>
          toMcpResult(await dispatcher.invoke('list_directory', args)),
      ),
      tool(
        'find_files',
        'Recursively find files matching a glob or filename pattern.',
        FindFilesShape,
        async (args) => toMcpResult(await dispatcher.invoke('find_files', args)),
      ),
      tool(
        'search_content',
        'Search file contents by keyword or regular expression.',
        SearchContentShape,
        async (args) =>
          toMcpResult(await dispatcher.invoke('search_content', args)),
      ),
    ],
  });
}
