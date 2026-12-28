import {
  scrubBrowserActResult,
  scrubBrowserNavigateResult,
  scrubBrowserScreenshotResult,
  scrubBrowserSnapshotResult,
  scrubErrorMessage,
  scrubReadFileResult,
  scrubSearchContentResult,
  scrubShellResult,
  SecretNamesArraySchema,
  type ExecutionTargetKind,
  type SecretScrubEntry,
  type TaintSource,
} from '@bots/protocol';
import type { BotsRepository } from '../repositories/types.js';
import { decryptSecretValue } from '../secrets/crypto.js';
import {
  ExecutionTargetError,
  type BrowserActHooks,
  type BrowserActInput,
  type BrowserNavigateInput,
  type BrowserScreenshotInput,
  type BrowserSnapshotInput,
  type DeletePathInput,
  type EditFileInput,
  type ExecutionTarget,
  type FindFilesInput,
  type ListDirectoryInput,
  type ReadFileInput,
  type SearchContentInput,
  type ShellExecInput,
  type ShellExecResult,
  type WriteFileInput,
} from './types.js';

export interface CloudSecretApprovalRequest {
  readonly command: string;
  readonly cwd?: string;
  readonly secrets: readonly string[];
  readonly signal?: AbortSignal;
}

export interface SecretExecutionBoundaryOptions {
  readonly target: ExecutionTarget;
  readonly targetKind: ExecutionTargetKind;
  readonly userId: string;
  readonly botId: string;
  readonly repository: BotsRepository;
  readonly secretEncryptionKey?: Buffer;
  readonly getTaintSource: () => TaintSource | undefined;
  readonly cloudSecretApprovalGate?: (
    input: CloudSecretApprovalRequest,
  ) => Promise<void>;
}

function scrubThrownError(
  err: unknown,
  entries: readonly SecretScrubEntry[],
): unknown {
  if (entries.length === 0) {
    return err;
  }
  if (err instanceof ExecutionTargetError) {
    const scrubbed = scrubErrorMessage(err.message, entries);
    return scrubbed === err.message
      ? err
      : new ExecutionTargetError(err.code, scrubbed);
  }
  if (err instanceof Error) {
    const scrubbed = scrubErrorMessage(err.message, entries);
    if (scrubbed === err.message) {
      return err;
    }
    const sanitized = new Error(scrubbed);
    sanitized.name = err.name;
    return sanitized;
  }
  return err;
}

function parseRequestedSecretNames(
  rawSecrets: readonly string[],
): string[] {
  const parsed = SecretNamesArraySchema.safeParse(rawSecrets);
  if (!parsed.success) {
    throw new ExecutionTargetError(
      'VALIDATION_ERROR',
      parsed.error.issues
        .map((issue) => `${issue.path.join('.') || 'secrets'}: ${issue.message}`)
        .join('; '),
    );
  }
  return parsed.data;
}

/**
 * Wraps a resolved `ExecutionTarget` for a turn to enforce live secret mount
 * and target-scope validation, tainted Cloud Sandbox single-use approval,
 * per-command `envs` / lazy `resolveSecretEnv` injection, and defense-in-depth
 * output & error scrubbing (`ADR-0026`).
 */
export function createSecretExecutionBoundary(
  options: SecretExecutionBoundaryOptions,
): ExecutionTarget {
  const {
    target,
    targetKind,
    userId,
    botId,
    repository,
    secretEncryptionKey,
    getTaintSource,
    cloudSecretApprovalGate,
  } = options;

  async function resolveRequestedSecrets(
    requestedNames: readonly string[],
  ): Promise<Record<string, string>> {
    if (!secretEncryptionKey) {
      throw new ExecutionTargetError(
        'EXECUTION_ERROR',
        'Execution secret encryption key is not configured on this server.',
      );
    }
    const bot = await repository.findBotByIdForUser(botId, userId);
    if (!bot) {
      throw new ExecutionTargetError(
        'VALIDATION_ERROR',
        'Bot is no longer accessible for secret injection.',
      );
    }
    const mountedIds = bot.secretIds ?? [];
    const records =
      mountedIds.length > 0
        ? await repository.listSecretRecordsByIds(userId, mountedIds)
        : [];
    const byName = new Map(records.map((record) => [record.name, record]));

    const resolved: Record<string, string> = {};
    for (const name of requestedNames) {
      const record = byName.get(name);
      if (!record) {
        throw new ExecutionTargetError(
          'VALIDATION_ERROR',
          `Execution secret "${name}" is not mounted on this Bot or no longer exists.`,
        );
      }
      if (record.targetScope !== 'both' && record.targetScope !== targetKind) {
        throw new ExecutionTargetError(
          'VALIDATION_ERROR',
          `Execution secret "${name}" is scoped to "${record.targetScope}" and cannot be used on "${targetKind}".`,
        );
      }
      resolved[name] = decryptSecretValue(
        record.encryptedValue,
        secretEncryptionKey,
      );
    }
    return resolved;
  }

  async function loadScrubEntries(
    extraEnvs?: Readonly<Record<string, string>>,
  ): Promise<SecretScrubEntry[]> {
    const entries: SecretScrubEntry[] = [];
    if (extraEnvs) {
      for (const [name, value] of Object.entries(extraEnvs)) {
        entries.push({ name, value });
      }
    }
    if (!secretEncryptionKey) {
      return entries;
    }
    const bot = await repository.findBotByIdForUser(botId, userId);
    const mountedIds = bot?.secretIds ?? [];
    if (mountedIds.length === 0) {
      return entries;
    }
    const records = await repository.listSecretRecordsByIds(userId, mountedIds);
    for (const record of records) {
      entries.push({
        name: record.name,
        value: decryptSecretValue(record.encryptedValue, secretEncryptionKey),
      });
    }
    return entries;
  }

  async function runAndScrub<T>(
    invoke: () => Promise<T>,
    scrubResult?: (result: T, entries: readonly SecretScrubEntry[]) => T,
    getExtraEnvs?: () => Readonly<Record<string, string>> | undefined,
  ): Promise<T> {
    try {
      const result = await invoke();
      if (!scrubResult) {
        return result;
      }
      const entries = await loadScrubEntries(getExtraEnvs?.());
      return scrubResult(result, entries);
    } catch (err) {
      const entries = await loadScrubEntries(getExtraEnvs?.());
      throw scrubThrownError(err, entries);
    }
  }

  return {
    async shell(input: ShellExecInput): Promise<ShellExecResult> {
      const {
        envs: _ignoredEnvs,
        scrubValues: _ignoredScrubValues,
        resolveSecretEnv: _ignoredResolver,
        secrets: rawSecrets,
        ...cleanInput
      } = input;

      if (!rawSecrets || rawSecrets.length === 0) {
        if (targetKind === 'cloud_sandbox') {
          const preScrub = await loadScrubEntries();
          return runAndScrub(
            () =>
              target.shell({
                ...cleanInput,
                ...(preScrub.length > 0 ? { scrubValues: preScrub } : {}),
              }),
            scrubShellResult,
          );
        }
        return runAndScrub(() => target.shell(cleanInput), scrubShellResult);
      }

      const requestedNames = parseRequestedSecretNames(rawSecrets);

      if (targetKind === 'cloud_sandbox') {
        if (getTaintSource()) {
          if (!cloudSecretApprovalGate) {
            throw new ExecutionTargetError(
              'APPROVAL_DENIED',
              'Tainted Cloud Sandbox secret command requires interactive approval, but approval coordination is unavailable.',
            );
          }
          await cloudSecretApprovalGate({
            command: cleanInput.command,
            cwd: cleanInput.cwd,
            secrets: requestedNames,
            signal: cleanInput.signal,
          });
        }
        const envs = await resolveRequestedSecrets(requestedNames);
        const preScrub = await loadScrubEntries(envs);
        return runAndScrub(
          () =>
            target.shell({
              ...cleanInput,
              secrets: requestedNames,
              envs,
              ...(preScrub.length > 0 ? { scrubValues: preScrub } : {}),
            }),
          scrubShellResult,
          () => envs,
        );
      }

      // desktop_host: keep secret resolution lazy so approvalGate and capability
      // checks complete before touching encrypted storage (#220).
      let resolvedEnvs: Record<string, string> | undefined;
      const resolveSecretEnv = async (): Promise<Record<string, string>> => {
        const envs = await resolveRequestedSecrets(requestedNames);
        resolvedEnvs = envs;
        return envs;
      };
      return runAndScrub(
        () =>
          target.shell({
            ...cleanInput,
            secrets: requestedNames,
            resolveSecretEnv,
          }),
        scrubShellResult,
        () => resolvedEnvs,
      );
    },

    readFile: (input: ReadFileInput) =>
      runAndScrub(() => target.readFile(input), scrubReadFileResult),

    writeFile: (input: WriteFileInput) =>
      runAndScrub(() => target.writeFile(input)),

    editFile: (input: EditFileInput) =>
      runAndScrub(() => target.editFile(input)),

    deletePath: (input: DeletePathInput) =>
      runAndScrub(() => target.deletePath(input)),

    listDirectory: (input: ListDirectoryInput) =>
      runAndScrub(() => target.listDirectory(input)),

    findFiles: (input: FindFilesInput) =>
      runAndScrub(() => target.findFiles(input)),

    searchContent: (input: SearchContentInput) =>
      runAndScrub(() => target.searchContent(input), scrubSearchContentResult),

    browserNavigate: (input: BrowserNavigateInput) =>
      runAndScrub(
        () => target.browserNavigate(input),
        scrubBrowserNavigateResult,
      ),

    browserSnapshot: (input: BrowserSnapshotInput) =>
      runAndScrub(
        () => target.browserSnapshot(input),
        scrubBrowserSnapshotResult,
      ),

    browserScreenshot: (input: BrowserScreenshotInput) =>
      runAndScrub(
        () => target.browserScreenshot(input),
        scrubBrowserScreenshotResult,
      ),

    browserAct: (input: BrowserActInput, hooks?: BrowserActHooks) =>
      runAndScrub(
        () => target.browserAct(input, hooks),
        scrubBrowserActResult,
      ),
  };
}
