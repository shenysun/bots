import {
  ExecutionErrorCodeSchema,
  globToRegExp,
  MachineToolResultSchemas,
  scrubSecrets,
  type SecretScrubEntry,
} from '@bots/protocol';
import path from 'node:path';
import { z } from 'zod';
import {
  assertCommandLength,
  assertSafeBrowserUrl,
  assertToolArgsBudget,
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
  type BrowserActHooks,
  type BrowserActInput,
  type BrowserActResult,
  type BrowserNavigateInput,
  type BrowserNavigateResult,
  type BrowserScreenshotInput,
  type BrowserScreenshotResult,
  type BrowserSnapshotInput,
  type BrowserSnapshotResult,
  type DeletePathResult,
  type EditFileInput,
  type EditFileResult,
  type ExecutionErrorCode,
  type ExecutionTarget,
  type FindFilesInput,
  type FindFilesResult,
  type ListDirectoryInput,
  type ListDirectoryResult,
  type ReadFileInput,
  type ReadFileResult,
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
  resolveWorkspacePath,
  WORKSPACE_ROOT,
} from './workspace-paths.js';

export const SANDBOX_BROWSER_CLIENT_PATH =
  '/opt/bots-browser/browser-client.mjs';
export const SANDBOX_BROWSER_EGRESS_GUARD_PATH =
  '/opt/bots-browser/egress-guard.mjs';
const SANDBOX_BROWSER_COMMAND_TIMEOUT_MS = 65_000;

type SandboxBrowserMethod =
  | 'browser_navigate'
  | 'browser_snapshot'
  | 'browser_screenshot'
  | 'browser_act';

const SandboxBrowserDaemonResponseSchema = z.discriminatedUnion('ok', [
  z.object({
    ok: z.literal(true),
    result: z.unknown(),
  }),
  z.object({
    ok: z.literal(false),
    error: z
      .object({
        code: z.unknown().optional(),
        message: z.string().optional(),
      })
      .optional(),
  }),
]);

function parseDaemonErrorCode(rawCode: unknown): ExecutionErrorCode {
  const parsed = ExecutionErrorCodeSchema.safeParse(rawCode);
  return parsed.success ? parsed.data : 'EXECUTION_ERROR';
}

function parseBrowserDaemonStdout(
  stdout: string,
  stderr: string,
  exitCode: number,
): { ok: true; result: unknown } | { ok: false; code: ExecutionErrorCode; message: string } {
  const trimmed = stdout.trim();
  if (trimmed.length > 0) {
    try {
      const rawJson: unknown = JSON.parse(trimmed);
      const parsed = SandboxBrowserDaemonResponseSchema.safeParse(rawJson);
      if (parsed.success) {
        if (parsed.data.ok) {
          return { ok: true, result: parsed.data.result };
        }
        return {
          ok: false,
          code: parseDaemonErrorCode(parsed.data.error?.code),
          message:
            parsed.data.error?.message && parsed.data.error.message.length > 0
              ? parsed.data.error.message
              : 'Cloud Sandbox browser daemon returned an error.',
        };
      }
    } catch {
      // Fall through to non-JSON error handling below.
    }
  }
  const detail = stderr.trim() || trimmed || `exit code ${exitCode}`;
  if (
    exitCode === 127 ||
    /cannot find (module|package)|playwright|chromium|enoent/i.test(detail)
  ) {
    return {
      ok: false,
      code: 'BROWSER_UNAVAILABLE',
      message: `Cloud Sandbox browser runtime is unavailable: ${detail}`,
    };
  }
  return {
    ok: false,
    code: 'EXECUTION_ERROR',
    message: `Cloud Sandbox browser command failed: ${detail}`,
  };
}

export type SandboxOperationRunner = <T>(
  operation: (
    instance: SandboxInstance,
    context: { recreated: boolean },
  ) => Promise<T>,
) => Promise<{ result: T; recreated: boolean }>;

export function createBotExecutionTarget(
  botId: string,
  runWithRecovery: SandboxOperationRunner,
): ExecutionTarget {
  const botDir = getBotWorkspaceDir(botId);

  return {
    async shell(input: ShellExecInput): Promise<ShellExecResult> {
      assertCommandLength(input.command);
      const timeoutMs = resolveShellTimeoutMs(input.timeoutMs);
      const cwd = input.cwd ? resolveWorkspacePath(input.cwd, botId) : botDir;

      const hasEnvs = Boolean(input.envs && Object.keys(input.envs).length > 0);
      const { result: raw } = await runWithRecovery((instance) =>
        instance.runCommand(input.command, {
          cwd,
          timeoutMs,
          signal: input.signal,
          ...(hasEnvs ? { envs: input.envs } : {}),
        }),
      );

      const scrubEntries: SecretScrubEntry[] = [
        ...(hasEnvs
          ? Object.entries(input.envs!).map(([name, value]) => ({ name, value }))
          : []),
        ...(input.scrubValues ?? []),
      ];
      const scrubbedStdout =
        scrubEntries.length > 0
          ? scrubSecrets(raw.stdout, scrubEntries)
          : raw.stdout;
      const scrubbedStderr =
        scrubEntries.length > 0
          ? scrubSecrets(raw.stderr, scrubEntries)
          : raw.stderr;

      const stdoutTruncated = truncateUtf8WithMarker(
        scrubbedStdout,
        MAX_SHELL_OUTPUT_BYTES,
      );
      const stderrTruncated = truncateUtf8WithMarker(
        scrubbedStderr,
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
      const { result: rawContent } = await runWithRecovery(
        async (instance, ctx) => {
          try {
            return await instance.readFileText(targetPath);
          } catch (err) {
            if (
              ctx.recreated &&
              err instanceof ExecutionTargetError &&
              err.code === 'NOT_FOUND'
            ) {
              throw new ExecutionTargetError(
                'NOT_FOUND',
                `File not found: ${targetPath}. Note: previous Cloud Sandbox expired and was transparently recreated with a fresh workspace.`,
              );
            }
            throw err;
          }
        },
      );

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
      await runWithRecovery(async (instance) => {
        await instance.makeDir(path.posix.dirname(targetPath));
        await instance.writeFileText(targetPath, input.content);
      });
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

      const { result: replacements } = await runWithRecovery(
        async (instance) => {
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
            ? existing.replaceAll(input.oldText, () => input.newText)
            : existing.replace(input.oldText, () => input.newText);

          assertWriteContentBudget(updated);
          await instance.writeFileText(targetPath, updated);
          return input.replaceAll ? occurrences : 1;
        },
      );

      return { path: targetPath, replacements };
    },

    async listDirectory(
      input: ListDirectoryInput,
    ): Promise<ListDirectoryResult> {
      const targetPath = input.path
        ? resolveWorkspacePath(input.path, botId)
        : botDir;
      const { result: entries } = await runWithRecovery((instance) =>
        instance.listEntries(targetPath),
      );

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
      const matcher = globToRegExp(input.pattern);

      const { result } = await runWithRecovery(async (instance) => {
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
              if (dir === `${WORKSPACE_ROOT}/bots` && entry.name !== botId) {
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
        return { basePath, files: matches, truncated };
      });

      return result;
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

      const { result } = await runWithRecovery(async (instance) => {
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
              if (dir === `${WORKSPACE_ROOT}/bots` && entry.name !== botId) {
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
        return { basePath, matches, truncated };
      });

      return result;
    },

    async browserNavigate(
      input: BrowserNavigateInput,
    ): Promise<BrowserNavigateResult> {
      if (input.url !== undefined) {
        assertSafeBrowserUrl(input.url, 'cloud_sandbox');
      }
      return invokeSandboxBrowser(
        'browser_navigate',
        input,
        MachineToolResultSchemas.browser_navigate,
      );
    },

    async browserSnapshot(
      input: BrowserSnapshotInput,
    ): Promise<BrowserSnapshotResult> {
      return invokeSandboxBrowser(
        'browser_snapshot',
        input,
        MachineToolResultSchemas.browser_snapshot,
      );
    },

    async browserScreenshot(
      input: BrowserScreenshotInput,
    ): Promise<BrowserScreenshotResult> {
      return invokeSandboxBrowser(
        'browser_screenshot',
        input,
        MachineToolResultSchemas.browser_screenshot,
      );
    },

    async browserAct(
      input: BrowserActInput,
      hooks?: BrowserActHooks,
    ): Promise<BrowserActResult> {
      return invokeSandboxBrowser(
        'browser_act',
        input,
        MachineToolResultSchemas.browser_act,
        hooks?.onDispatched,
      );
    },

    async deletePath(): Promise<DeletePathResult> {
      throw new ExecutionTargetError(
        'VALIDATION_ERROR',
        'delete_path is only supported on Desktop Host; use shell to remove files in Cloud Sandbox.',
      );
    },
  };

  async function invokeSandboxBrowser<T>(
    method: SandboxBrowserMethod,
    args: Record<string, unknown>,
    resultSchema: z.ZodType<T>,
    onDispatched?: () => void,
  ): Promise<T> {
    assertToolArgsBudget(args);
    const payloadBase64 = Buffer.from(
      JSON.stringify({ method, args }),
      'utf8',
    ).toString('base64');
    const command = `node ${SANDBOX_BROWSER_CLIENT_PATH} '${payloadBase64}'`;

    const { result: raw } = await runWithRecovery(async (instance) => {
      const hasClient = await instance.exists(SANDBOX_BROWSER_CLIENT_PATH);
      if (!hasClient) {
        throw new ExecutionTargetError(
          'BROWSER_UNAVAILABLE',
          'Cloud Sandbox browser daemon is not installed in the active sandbox template. Configure sandbox.e2b.template using infra/e2b-browser/e2b.Dockerfile.',
        );
      }
      const hasEgressGuard = await instance.exists(
        SANDBOX_BROWSER_EGRESS_GUARD_PATH,
      );
      if (!hasEgressGuard) {
        throw new ExecutionTargetError(
          'BROWSER_UNAVAILABLE',
          'Cloud Sandbox browser template is missing /opt/bots-browser/egress-guard.mjs (SSRF egress guard). Rebuild sandbox.e2b.template from infra/e2b-browser/e2b.Dockerfile.',
        );
      }
      onDispatched?.();
      return instance.runCommand(command, {
        cwd: botDir,
        timeoutMs: SANDBOX_BROWSER_COMMAND_TIMEOUT_MS,
      });
    });

    const decoded = parseBrowserDaemonStdout(
      raw.stdout,
      raw.stderr,
      raw.exitCode,
    );
    if (!decoded.ok) {
      throw new ExecutionTargetError(decoded.code, decoded.message);
    }

    const validated = resultSchema.safeParse(decoded.result);
    if (!validated.success) {
      throw new ExecutionTargetError(
        'EXECUTION_ERROR',
        `Invalid result payload returned by Cloud Sandbox browser daemon for tool "${method}".`,
      );
    }
    return validated.data;
  }
}
