export type ExecutionErrorCode =
  | 'VALIDATION_ERROR'
  | 'PATH_ESCAPE'
  | 'PAYLOAD_TOO_LARGE'
  | 'TIMEOUT'
  | 'NOT_FOUND'
  | 'EDIT_CONFLICT'
  | 'SANDBOX_EXPIRED'
  | 'SANDBOX_UNAVAILABLE'
  | 'EXECUTION_ERROR';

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
}

export interface SandboxCommandOptions {
  cwd: string;
  timeoutMs: number;
  signal?: AbortSignal;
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

export interface SandboxInstance {
  readonly sandboxId: string;
  runCommand(
    command: string,
    options: SandboxCommandOptions,
  ): Promise<SandboxCommandResult>;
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
