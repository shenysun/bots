import { homedir } from 'node:os';
import type { MachineToolCallHandler } from '@bots/client-core';
import {
  MachineToolArgsSchemas,
  type MachineToolName,
} from '@bots/protocol';
import { executeEditFile, executeWriteFile } from './atomic-write.js';
import { BrowserController } from './browser-controller.js';
import { executeDeletePath, executePreviewDelete } from './delete-runner.js';
import {
  executeFindFiles,
  executeListDirectory,
  executeReadFile,
  executeSearchContent,
} from './read-search.js';
import { executeShell } from './shell-runner.js';
import { DesktopToolError, type DesktopExecutorOptions } from './types.js';

export { BrowserController } from './browser-controller.js';
export {
  DesktopToolError,
  type DesktopExecutorOptions,
  type DesktopTrashItemFn,
} from './types.js';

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
  const browserController = options.browserController ?? new BrowserController();

  return async (tool, rawArgs, context) => {
    switch (tool) {
      case 'shell':
        return executeShell(
          parseToolArgs(tool, rawArgs),
          defaultCwd,
          context.signal,
          context.secretEnv,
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
      case 'browser_navigate':
        return browserController.navigate(
          parseToolArgs(tool, rawArgs),
          context.signal,
        );
      case 'browser_snapshot':
        return browserController.snapshot(
          parseToolArgs(tool, rawArgs),
          context.signal,
        );
      case 'browser_screenshot':
        return browserController.screenshot(
          parseToolArgs(tool, rawArgs),
          context.signal,
        );
      case 'browser_act':
        return browserController.act(
          parseToolArgs(tool, rawArgs),
          context.signal,
        );
      case 'preview_delete':
        return executePreviewDelete(
          parseToolArgs(tool, rawArgs),
          defaultCwd,
          context.signal,
        );
      case 'delete_path':
        return executeDeletePath(
          parseToolArgs(tool, rawArgs),
          defaultCwd,
          context.signal,
          { trashItem: options.trashItem },
        );
    }
  };
}
