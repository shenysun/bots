import path from 'node:path';
import type { ExecutionTargetStatus } from '@bots/protocol';
import type { BotsRepository, CloudSandboxStatus } from '../repositories/types.js';
import type { WsConnectionRegistry } from '../ws/gateway.js';
import {
  assertCommandLength,
  assertWriteContentBudget,
  IGNORED_WALK_DIRS,
  MAX_FIND_FILES,
  MAX_LIST_ENTRIES,
  MAX_READ_FILE_BYTES,
  MAX_SEARCH_LINE_LENGTH,
  MAX_SEARCH_MATCHES,
  MAX_SHELL_OUTPUT_BYTES,
  resolveShellTimeoutMs,
  truncateUtf8WithMarker,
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
  type SandboxDriver,
  type SandboxInstance,
  type SearchContentInput,
  type SearchContentResult,
  type SearchMatch,
  type ShellExecInput,
  type ShellExecResult,
  type WriteFileInput,
  type WriteFileResult,
} from './types.js';
import {
  getBotWorkspaceDir,
  getSharedWorkspaceDir,
  resolveWorkspacePath,
  WORKSPACE_ROOT,
} from './workspace-paths.js';

export interface CloudSandboxManagerOptions {
  repository: BotsRepository;
  driver: SandboxDriver;
  registry: WsConnectionRegistry;
  sandboxTemplate?: string;
  sandboxTimeoutMs?: number;
}

const SANDBOX_LABEL = 'Personal Cloud Sandbox';

function mapStatusToDto(status: CloudSandboxStatus): ExecutionTargetStatus {
  return {
    kind: 'cloud_sandbox',
    status,
    label: SANDBOX_LABEL,
  };
}

function globToRegExp(pattern: string): RegExp {
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*/g, '___GLOBSTAR___')
    .replace(/\*/g, '[^/]*')
    .replace(/___GLOBSTAR___/g, '.*')
    .replace(/\?/g, '.');
  return new RegExp(`^${escaped}$`);
}

export class CloudSandboxManager {
  private readonly creationLocks = new Map<string, Promise<SandboxInstance>>();
  private readonly activeInstances = new Map<string, SandboxInstance>();
  private readonly initializedDirs = new Set<string>();

  constructor(private readonly deps: CloudSandboxManagerOptions) {}

  async getExecutionTargetStatus(userId: string): Promise<ExecutionTargetStatus> {
    const record = await this.deps.repository.findCloudSandboxByUserId(userId);
    if (!record) {
      return {
        kind: 'cloud_sandbox',
        status: 'uninitialized',
        label: SANDBOX_LABEL,
      };
    }
    return mapStatusToDto(record.status);
  }

  getTargetForBot(userId: string, botId: string): ExecutionTarget {
    const manager = this;
    const botDir = getBotWorkspaceDir(botId);

    async function ensureBotWorkspace(): Promise<SandboxInstance> {
      const instance = await manager.ensureSandboxReady(userId);
      await manager.ensureWorkspaceDirs(userId, instance, botId);
      return instance;
    }

    return {
      async shell(input: ShellExecInput): Promise<ShellExecResult> {
        assertCommandLength(input.command);
        const timeoutMs = resolveShellTimeoutMs(input.timeoutMs);
        const cwd = input.cwd
          ? resolveWorkspacePath(input.cwd, botId)
          : botDir;

        const instance = await ensureBotWorkspace();
        const raw = await instance.runCommand(input.command, {
          cwd,
          timeoutMs,
          signal: input.signal,
        });
        await manager.deps.repository
          .touchCloudSandboxActivity(userId)
          .catch(() => undefined);

        const stdoutTruncated = truncateUtf8WithMarker(
          raw.stdout,
          MAX_SHELL_OUTPUT_BYTES,
        );
        const stderrTruncated = truncateUtf8WithMarker(
          raw.stderr,
          MAX_SHELL_OUTPUT_BYTES,
        );

        return {
          exitCode: raw.exitCode,
          stdout: stdoutTruncated.text,
          stderr: stderrTruncated.text,
          stdoutTruncated: stdoutTruncated.truncated,
          stderrTruncated: stderrTruncated.truncated,
          cwd,
        };
      },

      async readFile(input: ReadFileInput): Promise<ReadFileResult> {
        const targetPath = resolveWorkspacePath(input.path, botId);
        const instance = await ensureBotWorkspace();
        const rawContent = await instance.readFileText(targetPath);
        await manager.deps.repository
          .touchCloudSandboxActivity(userId)
          .catch(() => undefined);

        const lines = rawContent.split('\n');
        const totalLines = lines.length;
        const startLine = Math.max(1, input.offset ?? 1);
        const maxLines = input.limit ?? totalLines;
        const slice = lines.slice(startLine - 1, startLine - 1 + maxLines);
        const slicedText = slice.join('\n');
        const truncatedResult = truncateUtf8WithMarker(
          slicedText,
          MAX_READ_FILE_BYTES,
        );
        const endLine =
          slice.length > 0 ? startLine + slice.length - 1 : startLine - 1;

        return {
          path: targetPath,
          content: truncatedResult.text,
          totalLines,
          startLine,
          endLine,
          truncated:
            truncatedResult.truncated ||
            startLine - 1 + slice.length < totalLines,
        };
      },

      async writeFile(input: WriteFileInput): Promise<WriteFileResult> {
        const targetPath = resolveWorkspacePath(input.path, botId);
        const bytesWritten = assertWriteContentBudget(input.content);
        const instance = await ensureBotWorkspace();
        await instance.makeDir(path.posix.dirname(targetPath));
        await instance.writeFileText(targetPath, input.content);
        await manager.deps.repository
          .touchCloudSandboxActivity(userId)
          .catch(() => undefined);
        return { path: targetPath, bytesWritten };
      },

      async editFile(input: EditFileInput): Promise<EditFileResult> {
        const targetPath = resolveWorkspacePath(input.path, botId);
        if (input.oldText.length === 0) {
          throw new ExecutionTargetError(
            'VALIDATION_ERROR',
            'oldText must not be empty.',
          );
        }

        const instance = await ensureBotWorkspace();
        const existing = await instance.readFileText(targetPath);
        const occurrences = existing.split(input.oldText).length - 1;

        if (occurrences === 0) {
          throw new ExecutionTargetError(
            'EDIT_CONFLICT',
            `oldText not found in "${targetPath}".`,
          );
        }
        if (!input.replaceAll && occurrences > 1) {
          throw new ExecutionTargetError(
            'EDIT_CONFLICT',
            `oldText matched ${occurrences} times in "${targetPath}". Provide more context or set replaceAll=true.`,
          );
        }

        const updated = input.replaceAll
          ? existing.split(input.oldText).join(input.newText)
          : existing.replace(input.oldText, input.newText);

        assertWriteContentBudget(updated);
        await instance.writeFileText(targetPath, updated);
        await manager.deps.repository
          .touchCloudSandboxActivity(userId)
          .catch(() => undefined);

        return {
          path: targetPath,
          replacements: input.replaceAll ? occurrences : 1,
        };
      },

      async listDirectory(
        input: ListDirectoryInput,
      ): Promise<ListDirectoryResult> {
        const targetPath = input.path
          ? resolveWorkspacePath(input.path, botId)
          : botDir;
        const instance = await ensureBotWorkspace();
        const entries = await instance.listEntries(targetPath);
        await manager.deps.repository
          .touchCloudSandboxActivity(userId)
          .catch(() => undefined);

        const truncated = entries.length > MAX_LIST_ENTRIES;
        return {
          path: targetPath,
          entries: entries.slice(0, MAX_LIST_ENTRIES),
          truncated,
        };
      },

      async findFiles(input: FindFilesInput): Promise<FindFilesResult> {
        const basePath = input.path
          ? resolveWorkspacePath(input.path, botId)
          : botDir;
        const instance = await ensureBotWorkspace();
        const matcher = globToRegExp(input.pattern);
        const matches: string[] = [];
        let truncated = false;

        async function walk(dir: string): Promise<void> {
          if (matches.length >= MAX_FIND_FILES) {
            truncated = true;
            return;
          }
          const entries = await instance.listEntries(dir);
          for (const entry of entries) {
            if (matches.length >= MAX_FIND_FILES) {
              truncated = true;
              return;
            }
            if (entry.type === 'dir') {
              if (IGNORED_WALK_DIRS.has(entry.name)) continue;
              // Do not walk into other Bots' private directories when starting from WORKSPACE_ROOT
              if (
                dir === `${WORKSPACE_ROOT}/bots` &&
                entry.name !== botId
              ) {
                continue;
              }
              await walk(entry.path);
            } else {
              const rel = path.posix.relative(basePath, entry.path);
              if (matcher.test(rel) || matcher.test(entry.name)) {
                matches.push(entry.path);
              }
            }
          }
        }

        await walk(basePath);
        await manager.deps.repository
          .touchCloudSandboxActivity(userId)
          .catch(() => undefined);

        return { basePath, files: matches, truncated };
      },

      async searchContent(
        input: SearchContentInput,
      ): Promise<SearchContentResult> {
        if (!input.query) {
          throw new ExecutionTargetError(
            'VALIDATION_ERROR',
            'Search query must not be empty.',
          );
        }
        const basePath = input.path
          ? resolveWorkspacePath(input.path, botId)
          : botDir;
        const instance = await ensureBotWorkspace();

        let regex: RegExp | null = null;
        if (input.isRegex) {
          try {
            regex = new RegExp(input.query, input.caseSensitive ? '' : 'i');
          } catch (err) {
            throw new ExecutionTargetError(
              'VALIDATION_ERROR',
              `Invalid search regex: ${err instanceof Error ? err.message : String(err)}`,
            );
          }
        }

        const needle = input.caseSensitive
          ? input.query
          : input.query.toLowerCase();
        const matches: SearchMatch[] = [];
        let truncated = false;

        async function walk(dir: string): Promise<void> {
          if (matches.length >= MAX_SEARCH_MATCHES) {
            truncated = true;
            return;
          }
          const entries = await instance.listEntries(dir);
          for (const entry of entries) {
            if (matches.length >= MAX_SEARCH_MATCHES) {
              truncated = true;
              return;
            }
            if (entry.type === 'dir') {
              if (IGNORED_WALK_DIRS.has(entry.name)) continue;
              if (
                dir === `${WORKSPACE_ROOT}/bots` &&
                entry.name !== botId
              ) {
                continue;
              }
              await walk(entry.path);
            } else {
              const content = await instance.readFileText(entry.path);
              const lines = content.split('\n');
              for (let idx = 0; idx < lines.length; idx += 1) {
                const lineText = lines[idx] ?? '';
                const matched = regex
                  ? regex.test(lineText)
                  : (input.caseSensitive
                      ? lineText
                      : lineText.toLowerCase()
                    ).includes(needle);
                if (matched) {
                  matches.push({
                    path: entry.path,
                    line: idx + 1,
                    text:
                      lineText.length > MAX_SEARCH_LINE_LENGTH
                        ? `${lineText.slice(0, MAX_SEARCH_LINE_LENGTH)}…`
                        : lineText,
                  });
                  if (matches.length >= MAX_SEARCH_MATCHES) {
                    truncated = true;
                    return;
                  }
                }
              }
            }
          }
        }

        await walk(basePath);
        await manager.deps.repository
          .touchCloudSandboxActivity(userId)
          .catch(() => undefined);

        return { basePath, matches, truncated };
      },
    };
  }

  private async ensureSandboxReady(userId: string): Promise<SandboxInstance> {
    const cached = this.activeInstances.get(userId);
    if (cached) {
      return cached;
    }

    const inFlight = this.creationLocks.get(userId);
    if (inFlight) {
      return inFlight;
    }

    const lockPromise = this.provisionOrReconnect(userId).finally(() => {
      if (this.creationLocks.get(userId) === lockPromise) {
        this.creationLocks.delete(userId);
      }
    });

    this.creationLocks.set(userId, lockPromise);
    return lockPromise;
  }

  private async provisionOrReconnect(userId: string): Promise<SandboxInstance> {
    const existing = await this.deps.repository.findCloudSandboxByUserId(userId);
    if (existing) {
      try {
        const instance = await this.deps.driver.connectSandbox(
          existing.sandboxId,
          { timeoutMs: this.deps.sandboxTimeoutMs },
        );
        this.activeInstances.set(userId, instance);
        if (existing.status !== 'ready') {
          await this.deps.repository.updateCloudSandboxStatus(userId, 'ready');
          this.deps.registry.broadcastToUser(userId, 'execution.target.updated', {
            status: mapStatusToDto('ready'),
          });
        }
        return instance;
      } catch (err) {
        if (
          !(err instanceof ExecutionTargetError) ||
          err.code !== 'NOT_FOUND'
        ) {
          throw err;
        }
        // Sandbox expired on E2B side; recreate below
      }
    }

    const instance = await this.deps.driver.createSandbox({
      template: this.deps.sandboxTemplate,
      timeoutMs: this.deps.sandboxTimeoutMs,
    });
    await instance.makeDir(WORKSPACE_ROOT);
    await instance.makeDir(getSharedWorkspaceDir());

    await this.deps.repository.upsertCloudSandbox({
      userId,
      sandboxId: instance.sandboxId,
      workspaceRoot: WORKSPACE_ROOT,
      status: 'ready',
    });

    this.activeInstances.set(userId, instance);
    this.deps.registry.broadcastToUser(userId, 'execution.target.updated', {
      status: mapStatusToDto('ready'),
    });

    return instance;
  }

  private async ensureWorkspaceDirs(
    userId: string,
    instance: SandboxInstance,
    botId: string,
  ): Promise<void> {
    const key = `${userId}:${botId}`;
    if (this.initializedDirs.has(key)) {
      return;
    }
    await instance.makeDir(getSharedWorkspaceDir());
    await instance.makeDir(getBotWorkspaceDir(botId));
    this.initializedDirs.add(key);
  }
}
