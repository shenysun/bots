import type {
  ExecutionErrorCode,
  MachineBrowserActArgsSchema,
  MachineBrowserActResultSchema,
  MachineBrowserNavigateArgsSchema,
  MachineBrowserNavigateResultSchema,
  MachineBrowserScreenshotArgsSchema,
  MachineBrowserScreenshotResultSchema,
  MachineBrowserSnapshotArgsSchema,
  MachineBrowserSnapshotResultSchema,
  MachineDeletePathResult,
  MachinePreviewDeleteArgs,
  SecretScrubEntry,
} from '@bots/protocol';
import type { z } from 'zod';

export type { ExecutionErrorCode };

export class ExecutionTargetError extends Error {
  constructor(
    public readonly code: ExecutionErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'ExecutionTargetError';
  }
}

export interface ShellExecInput {
  command: string;
  cwd?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  secrets?: readonly string[];
  /** Internal per-command resolved secret environment variables injected by SecretExecutionBoundary. */
  envs?: Readonly<Record<string, string>>;
  /** Internal secret entries scrubbed from raw output before 64 KiB truncation. */
  scrubValues?: readonly SecretScrubEntry[];
  /** Internal lazy post-approval secret resolver hook for Desktop Host dispatch. */
  resolveSecretEnv?: () => Promise<Record<string, string> | undefined>;
}

export interface ShellExecResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  stdoutTruncated: boolean;
  stderrTruncated: boolean;
  cwd: string;
}

export interface ReadFileInput {
  path: string;
  offset?: number;
  limit?: number;
}

export interface ReadFileResult {
  path: string;
  content: string;
  totalLines: number;
  startLine: number;
  endLine: number;
  truncated: boolean;
}

export interface WriteFileInput {
  path: string;
  content: string;
}

export interface WriteFileResult {
  path: string;
  bytesWritten: number;
}

export interface EditFileInput {
  path: string;
  oldText: string;
  newText: string;
  replaceAll?: boolean;
}

export interface EditFileResult {
  path: string;
  replacements: number;
}

export interface ListDirectoryInput {
  path?: string;
}

export interface DirectoryEntry {
  name: string;
  path: string;
  type: 'file' | 'dir';
  size?: number;
}

export interface ListDirectoryResult {
  path: string;
  entries: DirectoryEntry[];
  truncated: boolean;
}

export interface FindFilesInput {
  pattern: string;
  path?: string;
}

export interface FindFilesResult {
  basePath: string;
  files: string[];
  truncated: boolean;
}

export interface SearchContentInput {
  query: string;
  path?: string;
  isRegex?: boolean;
  caseSensitive?: boolean;
}

export interface SearchMatch {
  path: string;
  line: number;
  text: string;
}

export interface SearchContentResult {
  basePath: string;
  matches: SearchMatch[];
  truncated: boolean;
}

export type BrowserNavigateInput = z.infer<
  typeof MachineBrowserNavigateArgsSchema
>;
export type BrowserNavigateResult = z.infer<
  typeof MachineBrowserNavigateResultSchema
>;
export type BrowserSnapshotInput = z.infer<
  typeof MachineBrowserSnapshotArgsSchema
>;
export type BrowserSnapshotResult = z.infer<
  typeof MachineBrowserSnapshotResultSchema
>;
export type BrowserScreenshotInput = z.infer<
  typeof MachineBrowserScreenshotArgsSchema
>;
export type BrowserScreenshotResult = z.infer<
  typeof MachineBrowserScreenshotResultSchema
>;
export type BrowserActInput = z.infer<typeof MachineBrowserActArgsSchema>;
export type BrowserActResult = z.infer<typeof MachineBrowserActResultSchema>;

export type DeletePathInput = MachinePreviewDeleteArgs;

export type DeletePathResult = MachineDeletePathResult;

export interface BrowserActHooks {
  readonly onDispatched?: () => void;
}

/**
 * Host-agnostic Execution Target domain port.
 * Both personal E2B Cloud Sandbox and future Desktop Host implement this interface.
 */
export interface ExecutionTarget {
  shell(input: ShellExecInput): Promise<ShellExecResult>;
  readFile(input: ReadFileInput): Promise<ReadFileResult>;
  writeFile(input: WriteFileInput): Promise<WriteFileResult>;
  editFile(input: EditFileInput): Promise<EditFileResult>;
  listDirectory(input: ListDirectoryInput): Promise<ListDirectoryResult>;
  findFiles(input: FindFilesInput): Promise<FindFilesResult>;
  searchContent(input: SearchContentInput): Promise<SearchContentResult>;
  browserNavigate(input: BrowserNavigateInput): Promise<BrowserNavigateResult>;
  browserSnapshot(input: BrowserSnapshotInput): Promise<BrowserSnapshotResult>;
  browserScreenshot(
    input: BrowserScreenshotInput,
  ): Promise<BrowserScreenshotResult>;
  browserAct(
    input: BrowserActInput,
    hooks?: BrowserActHooks,
  ): Promise<BrowserActResult>;
  deletePath(input: DeletePathInput): Promise<DeletePathResult>;
}

export interface SandboxCommandOptions {
  cwd: string;
  timeoutMs: number;
  signal?: AbortSignal;
  envs?: Readonly<Record<string, string>>;
}

export interface SandboxCommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export interface SandboxFileEntry {
  name: string;
  path: string;
  type: 'file' | 'dir';
  size?: number;
}

export interface SandboxStreamingCommandOptions {
  cwd: string;
  timeoutMs: number;
  onStdout?: (chunk: string) => void | Promise<void>;
  onStderr?: (chunk: string) => void | Promise<void>;
}

export interface SandboxStreamingCommandHandle {
  readonly pid: number;
  sendInput(data: string): Promise<void>;
  closeInput(): Promise<void>;
  kill(): Promise<void>;
  wait(): Promise<{ exitCode: number; error?: string }>;
}

export interface SandboxInstance {
  readonly sandboxId: string;
  runCommand(
    command: string,
    options: SandboxCommandOptions,
  ): Promise<SandboxCommandResult>;
  startStreamingCommand?(
    command: string,
    options: SandboxStreamingCommandOptions,
  ): Promise<SandboxStreamingCommandHandle>;
  readFileText(path: string): Promise<string>;
  writeFileText(path: string, content: string): Promise<void>;
  makeDir(path: string): Promise<void>;
  listEntries(path: string): Promise<SandboxFileEntry[]>;
  exists(path: string): Promise<boolean>;
  pause(): Promise<void>;
  kill(): Promise<void>;
}

export interface SandboxDriver {
  createSandbox(options?: {
    template?: string;
    timeoutMs?: number;
  }): Promise<SandboxInstance>;
  connectSandbox(
    sandboxId: string,
    options?: { timeoutMs?: number },
  ): Promise<SandboxInstance>;
}
