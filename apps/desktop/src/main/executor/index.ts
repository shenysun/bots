import { homedir } from 'node:os';
import type { MachineToolCallHandler } from '@bots/client-core';
import {
  MachineToolArgsSchemas,
  type MachineToolName,
} from '@bots/protocol';
import { executeEditFile, executeWriteFile } from './atomic-write.js';
import {
  executeFindFiles,
  executeListDirectory,
  executeReadFile,
  executeSearchContent,
} from './read-search.js';
import { executeShell } from './shell-runner.js';
import { DesktopToolError, type DesktopExecutorOptions } from './types.js';

export { DesktopToolError, type DesktopExecutorOptions } from './types.js';

type MachineToolArgs<K extends MachineToolName> =
  (typeof MachineToolArgsSchemas)[K]['_output'];

function parseToolArgs<K extends MachineToolName>(
  tool: K,
  rawArgs: Record<string, unknown>,
): MachineToolArgs<K> {
  const schema = MachineToolArgsSchemas[tool];
  const parsed = schema.safeParse(rawArgs);
  if (!parsed.success) {
    throw new DesktopToolError(
      'VALIDATION_ERROR',
      `Invalid arguments for tool "${tool}": ${parsed.error.issues[0]?.message ?? 'schema mismatch'}`,
    );
  }
  return parsed.data;
}

export function createDesktopToolCallHandler(
  options: DesktopExecutorOptions = {},
): MachineToolCallHandler {
  const defaultCwd = options.defaultCwd ?? homedir();

  return async (tool, rawArgs, context) => {
    switch (tool) {
      case 'shell':
        return executeShell(
          parseToolArgs(tool, rawArgs),
          defaultCwd,
          context.signal,
        );
      case 'read_file':
        return executeReadFile(
          parseToolArgs(tool, rawArgs),
          defaultCwd,
          context.signal,
        );
      case 'write_file':
        return executeWriteFile(
          parseToolArgs(tool, rawArgs),
          defaultCwd,
          context.signal,
        );
      case 'edit_file':
        return executeEditFile(
          parseToolArgs(tool, rawArgs),
          defaultCwd,
          context.signal,
        );
      case 'list_directory':
        return executeListDirectory(
          parseToolArgs(tool, rawArgs),
          defaultCwd,
          context.signal,
        );
      case 'find_files':
        return executeFindFiles(
          parseToolArgs(tool, rawArgs),
          defaultCwd,
          context.signal,
        );
      case 'search_content':
        return executeSearchContent(
          parseToolArgs(tool, rawArgs),
          defaultCwd,
          context.signal,
        );
      // shortcut: temporary stub until Desktop Host BrowserController lands in #47.
      case 'browser_navigate':
      case 'browser_snapshot':
      case 'browser_screenshot':
      case 'browser_act':
        throw new DesktopToolError(
          'BROWSER_UNAVAILABLE',
          `Browser tool "${tool}" is not yet available on this Desktop Host.`,
        );
    }
  };
}
