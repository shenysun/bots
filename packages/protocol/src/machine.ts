import { z } from 'zod';
import { BrowserChallengeSignalsSchema } from './browser-challenge.js';
import {
  DesktopHostDtoSchema,
  DesktopPlatformSchema,
  DestructiveActionPreviewSchema,
  DestructiveDeleteModeSchema,
  DestructivePreviewTargetKindSchema,
  ExecutionApprovalCategorySchema,
} from './domain.js';
import {
  EXECUTION_RESULT_MAX_BYTES,
  EXECUTION_TOOL_ARGS_MAX_BYTES,
  EXECUTION_WS_MAX_PAYLOAD_BYTES,
  ExecutionErrorCodeSchema,
  MAX_DELETE_PATHS,
  type ExecutionErrorCode,
} from './execution.js';
import { SecretNamesArraySchema } from './secrets.js';

export const MACHINE_CALL_ARGS_MAX_BYTES = EXECUTION_TOOL_ARGS_MAX_BYTES;
export const MACHINE_CALL_RESULT_MAX_BYTES = EXECUTION_RESULT_MAX_BYTES;
export const MACHINE_WS_MAX_PAYLOAD_BYTES = EXECUTION_WS_MAX_PAYLOAD_BYTES;

export const DesktopHostModeSchema = z.enum(['desktop_host', 'remote_only']);
export type DesktopHostMode = z.infer<typeof DesktopHostModeSchema>;

export const SetDesktopHostModeInputSchema = z
  .object({
    hostMode: DesktopHostModeSchema,
  })
  .strict();
export type SetDesktopHostModeInput = z.infer<
  typeof SetDesktopHostModeInputSchema
>;

export const MachineToolNameSchema = z.enum([
  'shell',
  'read_file',
  'write_file',
  'edit_file',
  'list_directory',
  'find_files',
  'search_content',
  'browser_navigate',
  'browser_snapshot',
  'browser_screenshot',
  'browser_act',
  'preview_delete',
  'delete_path',
]);

export type MachineToolName = z.infer<typeof MachineToolNameSchema>;

export const MachineToolErrorCodeSchema = ExecutionErrorCodeSchema;
export type MachineToolErrorCode = ExecutionErrorCode;

export const MachineShellArgsSchema = z.object({
  command: z.string(),
  cwd: z.string().optional(),
  timeoutMs: z.number().optional(),
  secrets: SecretNamesArraySchema.optional(),
});

export const MachineReadFileArgsSchema = z.object({
  path: z.string(),
  offset: z.number().int().positive().optional(),
  limit: z.number().int().positive().optional(),
});

export const MachineWriteFileArgsSchema = z.object({
  path: z.string(),
  content: z.string(),
});

export const MachineEditFileArgsSchema = z.object({
  path: z.string(),
  oldText: z.string(),
  newText: z.string(),
  replaceAll: z.boolean().optional(),
});

export const MachineListDirectoryArgsSchema = z.object({
  path: z.string().optional(),
});

export const MachineFindFilesArgsSchema = z.object({
  pattern: z.string(),
  path: z.string().optional(),
});

export const MachineSearchContentArgsSchema = z.object({
  query: z.string(),
  path: z.string().optional(),
  isRegex: z.boolean().optional(),
  caseSensitive: z.boolean().optional(),
});

export const BrowserNavigateActionSchema = z.enum([
  'goto',
  'back',
  'forward',
  'reload',
  'new_tab',
  'switch_tab',
  'close_tab',
  'list_tabs',
]);
export type BrowserNavigateAction = z.infer<typeof BrowserNavigateActionSchema>;

export const MachineBrowserNavigateArgsSchema = z.object({
  action: BrowserNavigateActionSchema.optional(),
  url: z.string().optional(),
  tabId: z.string().min(1).optional(),
  threadId: z.string().min(1).optional(),
});

export const MachineBrowserSnapshotArgsSchema = z.object({
  tabId: z.string().min(1).optional(),
  threadId: z.string().min(1).optional(),
  clearChallengeCache: z.boolean().optional(),
});

export const MachineBrowserScreenshotArgsSchema = z.object({
  tabId: z.string().min(1).optional(),
  threadId: z.string().min(1).optional(),
  fullPage: z.boolean().optional(),
});

export const BrowserActActionSchema = z.enum([
  'click',
  'fill',
  'type',
  'press',
  'select',
  'hover',
  'scroll',
  'wait',
]);
export type BrowserActAction = z.infer<typeof BrowserActActionSchema>;

export const BrowserScrollDirectionSchema = z.enum([
  'up',
  'down',
  'left',
  'right',
]);
export type BrowserScrollDirection = z.infer<
  typeof BrowserScrollDirectionSchema
>;

export const MachineBrowserActArgsSchema = z.object({
  action: BrowserActActionSchema,
  ref: z.string().min(1).optional(),
  text: z.string().optional(),
  key: z.string().min(1).optional(),
  value: z.string().optional(),
  direction: BrowserScrollDirectionSchema.optional(),
  amount: z.number().finite().positive().optional(),
  timeoutMs: z.number().int().positive().max(60_000).optional(),
  tabId: z.string().min(1).optional(),
  threadId: z.string().min(1).optional(),
});

export const MachineDeleteTargetSchema = z.object({
  path: z.string().min(1),
  kind: DestructivePreviewTargetKindSchema,
});
export type MachineDeleteTarget = z.infer<typeof MachineDeleteTargetSchema>;

export const MachinePreviewDeleteArgsSchema = z.object({
  paths: z.array(z.string().min(1)).min(1).max(MAX_DELETE_PATHS),
  permanent: z.boolean().optional(),
});
export type MachinePreviewDeleteArgs = z.infer<
  typeof MachinePreviewDeleteArgsSchema
>;

export const MachineDeletePathArgsSchema = z.object({
  paths: z.array(z.string().min(1)).min(1).max(MAX_DELETE_PATHS),
  permanent: z.boolean().optional(),
  expectedTargets: z
    .array(MachineDeleteTargetSchema)
    .max(MAX_DELETE_PATHS)
    .optional(),
  expectedDigest: z.string().min(1).optional(),
});
export type MachineDeletePathArgs = z.infer<typeof MachineDeletePathArgsSchema>;

export const MachineToolArgsSchemas = {
  shell: MachineShellArgsSchema,
  read_file: MachineReadFileArgsSchema,
  write_file: MachineWriteFileArgsSchema,
  edit_file: MachineEditFileArgsSchema,
  list_directory: MachineListDirectoryArgsSchema,
  find_files: MachineFindFilesArgsSchema,
  search_content: MachineSearchContentArgsSchema,
  browser_navigate: MachineBrowserNavigateArgsSchema,
  browser_snapshot: MachineBrowserSnapshotArgsSchema,
  browser_screenshot: MachineBrowserScreenshotArgsSchema,
  browser_act: MachineBrowserActArgsSchema,
  preview_delete: MachinePreviewDeleteArgsSchema,
  delete_path: MachineDeletePathArgsSchema,
} as const;

export const MachineShellResultSchema = z.object({
  exitCode: z.number().int(),
  stdout: z.string(),
  stderr: z.string(),
  stdoutTruncated: z.boolean(),
  stderrTruncated: z.boolean(),
  cwd: z.string(),
});

export const MachineReadFileResultSchema = z.object({
  path: z.string(),
  content: z.string(),
  totalLines: z.number().int().nonnegative(),
  startLine: z.number().int().nonnegative(),
  endLine: z.number().int().nonnegative(),
  truncated: z.boolean(),
});

export const MachineWriteFileResultSchema = z.object({
  path: z.string(),
  bytesWritten: z.number().int().nonnegative(),
});

export const MachineEditFileResultSchema = z.object({
  path: z.string(),
  replacements: z.number().int().nonnegative(),
});

export const MachineDirectoryEntrySchema = z.object({
  name: z.string(),
  path: z.string(),
  type: z.enum(['file', 'dir']),
  size: z.number().int().nonnegative().optional(),
});

export const MachineListDirectoryResultSchema = z.object({
  path: z.string(),
  entries: z.array(MachineDirectoryEntrySchema),
  truncated: z.boolean(),
});

export const MachineFindFilesResultSchema = z.object({
  basePath: z.string(),
  files: z.array(z.string()),
  truncated: z.boolean(),
});

export const MachineSearchMatchSchema = z.object({
  path: z.string(),
  line: z.number().int().positive(),
  text: z.string(),
});

export const MachineSearchContentResultSchema = z.object({
  basePath: z.string(),
  matches: z.array(MachineSearchMatchSchema),
  truncated: z.boolean(),
});

export const BrowserTabSummarySchema = z.object({
  tabId: z.string().min(1),
  url: z.string(),
  title: z.string(),
  active: z.boolean(),
});
export type BrowserTabSummary = z.infer<typeof BrowserTabSummarySchema>;

export const MachineBrowserNavigateResultSchema = z.object({
  url: z.string(),
  title: z.string(),
  activeTabId: z.string(),
  tabs: z.array(BrowserTabSummarySchema),
  challengeSignals: BrowserChallengeSignalsSchema.optional(),
});

export const MachineBrowserSnapshotResultSchema = z.object({
  url: z.string(),
  title: z.string(),
  activeTabId: z.string(),
  tabs: z.array(BrowserTabSummarySchema),
  snapshot: z.string(),
  truncated: z.boolean(),
  challengeSignals: BrowserChallengeSignalsSchema.optional(),
});

export const MachineBrowserScreenshotResultSchema = z.object({
  url: z.string(),
  title: z.string(),
  mimeType: z.literal('image/jpeg'),
  base64: z.string(),
  width: z.number().int().nonnegative(),
  height: z.number().int().nonnegative(),
});

export const MachineBrowserActResultSchema = z.object({
  action: BrowserActActionSchema,
  url: z.string(),
  title: z.string(),
  activeTabId: z.string(),
  challengeSignals: BrowserChallengeSignalsSchema.optional(),
});

export const MachinePreviewDeleteResultSchema = z.object({
  mode: DestructiveDeleteModeSchema,
  resolvedTargets: z.array(MachineDeleteTargetSchema).max(MAX_DELETE_PATHS),
  missingPaths: z.array(z.string().min(1)).max(MAX_DELETE_PATHS),
  allMissing: z.boolean(),
  expectedDigest: z.string().min(1).optional(),
  destructivePreview: DestructiveActionPreviewSchema,
});
export type MachinePreviewDeleteResult = z.infer<
  typeof MachinePreviewDeleteResultSchema
>;

export const MachineDeletePathFailureSchema = z.object({
  path: z.string().min(1),
  code: ExecutionErrorCodeSchema,
  message: z.string(),
});
export type MachineDeletePathFailure = z.infer<
  typeof MachineDeletePathFailureSchema
>;

export const MachineDeletePathResultSchema = z.object({
  mode: DestructiveDeleteModeSchema,
  deleted: z.array(MachineDeleteTargetSchema).max(MAX_DELETE_PATHS),
  missing: z.array(z.string().min(1)).max(MAX_DELETE_PATHS),
  failed: z.array(MachineDeletePathFailureSchema).max(MAX_DELETE_PATHS),
});
export type MachineDeletePathResult = z.infer<
  typeof MachineDeletePathResultSchema
>;

export const MachineToolResultSchemas = {
  shell: MachineShellResultSchema,
  read_file: MachineReadFileResultSchema,
  write_file: MachineWriteFileResultSchema,
  edit_file: MachineEditFileResultSchema,
  list_directory: MachineListDirectoryResultSchema,
  find_files: MachineFindFilesResultSchema,
  search_content: MachineSearchContentResultSchema,
  browser_navigate: MachineBrowserNavigateResultSchema,
  browser_snapshot: MachineBrowserSnapshotResultSchema,
  browser_screenshot: MachineBrowserScreenshotResultSchema,
  browser_act: MachineBrowserActResultSchema,
  preview_delete: MachinePreviewDeleteResultSchema,
  delete_path: MachineDeletePathResultSchema,
} as const;

const NO_CONTROL_CHARS_REGEX = /^[^\x00-\x1f\x7f]+$/;

function singleLineMeta(maxLen: number) {
  return z
    .string()
    .trim()
    .min(1)
    .max(maxLen)
    .regex(NO_CONTROL_CHARS_REGEX, 'Control characters are not allowed');
}

export const MachineHelloFrameSchema = z.object({
  type: z.literal('machine.hello'),
  machineId: singleLineMeta(64),
  label: singleLineMeta(120),
  platform: DesktopPlatformSchema,
  arch: singleLineMeta(32),
  appVersion: singleLineMeta(64),
  defaultCwd: singleLineMeta(1024).optional(),
  supportsSecretInjection: z.boolean().optional(),
  capabilities: z.array(singleLineMeta(64)).max(32).optional(),
});

export type MachineHelloFrame = z.infer<typeof MachineHelloFrameSchema>;

export const MachinePingFrameSchema = z.object({
  type: z.literal('machine.ping'),
  ts: z.number(),
});

export type MachinePingFrame = z.infer<typeof MachinePingFrameSchema>;

export const MachinePongFrameSchema = z.object({
  type: z.literal('machine.pong'),
  ts: z.number(),
});

export type MachinePongFrame = z.infer<typeof MachinePongFrameSchema>;

export const MachineRemoteUseSetFrameSchema = z.object({
  type: z.literal('machine.remoteUse.set'),
  enabled: z.boolean(),
});

export type MachineRemoteUseSetFrame = z.infer<
  typeof MachineRemoteUseSetFrameSchema
>;

export const MachineCallErrorSchema = z.object({
  code: MachineToolErrorCodeSchema,
  message: z.string(),
});

export type MachineCallError = z.infer<typeof MachineCallErrorSchema>;

export const MachineCallResultFrameSchema = z.discriminatedUnion('ok', [
  z.object({
    type: z.literal('machine.call.result'),
    callId: z.string().min(1).max(128),
    generation: z.number().int().positive(),
    ok: z.literal(true),
    result: z.unknown(),
  }),
  z.object({
    type: z.literal('machine.call.result'),
    callId: z.string().min(1).max(128),
    generation: z.number().int().positive(),
    ok: z.literal(false),
    error: MachineCallErrorSchema,
  }),
]);

export type MachineCallResultFrame = z.infer<typeof MachineCallResultFrameSchema>;

export const MachineToServerFrameSchema = z.union([
  MachineHelloFrameSchema,
  MachinePongFrameSchema,
  MachineRemoteUseSetFrameSchema,
  MachineCallResultFrameSchema,
]);

export type MachineToServerFrame = z.infer<typeof MachineToServerFrameSchema>;

export const MachineHelloAckFrameSchema = z.object({
  type: z.literal('machine.hello.ack'),
  machine: DesktopHostDtoSchema,
  generation: z.number().int().positive(),
});

export type MachineHelloAckFrame = z.infer<typeof MachineHelloAckFrameSchema>;

export const MachineRemoteUseUpdatedFrameSchema = z.object({
  type: z.literal('machine.remoteUse.updated'),
  machineId: z.string().min(1).max(64),
  remoteUseEnabled: z.boolean(),
});

export type MachineRemoteUseUpdatedFrame = z.infer<
  typeof MachineRemoteUseUpdatedFrameSchema
>;

export const MachineCallFrameSchema = z.object({
  type: z.literal('machine.call'),
  callId: z.string().min(1).max(128),
  generation: z.number().int().positive(),
  tool: MachineToolNameSchema,
  args: z.record(z.unknown()),
  secretEnv: z.record(z.string(), z.string()).optional(),
  timeoutMs: z.number().int().positive().max(600_000).optional(),
});

export type MachineCallFrame = z.infer<typeof MachineCallFrameSchema>;

export const MachineCancelFrameSchema = z.object({
  type: z.literal('machine.cancel'),
  callId: z.string().min(1).max(128),
  generation: z.number().int().positive(),
  reason: z.string().max(256).optional(),
});

export type MachineCancelFrame = z.infer<typeof MachineCancelFrameSchema>;

export const MachineApprovalRequestedFrameSchema = z.object({
  type: z.literal('machine.approval.requested'),
  approvalId: z.string().min(1).max(128),
  sessionId: z.string().min(1).max(128),
  runId: z.string().min(1).max(128),
  toolName: z.string().min(1).max(64),
  category: ExecutionApprovalCategorySchema,
  summary: z.string().max(256),
  expiresAt: z.string().max(64),
});

export type MachineApprovalRequestedFrame = z.infer<
  typeof MachineApprovalRequestedFrameSchema
>;

export const MachineActivityNotifiedKindSchema = z.enum([
  'routine_failed',
  'routine_auto_paused',
]);
export type MachineActivityNotifiedKind = z.infer<
  typeof MachineActivityNotifiedKindSchema
>;

export const MachineActivityNotifiedFrameSchema = z.object({
  type: z.literal('machine.activity.notified'),
  eventId: z.string().min(1).max(128),
  kind: MachineActivityNotifiedKindSchema,
  routineId: z.string().min(1).max(128),
  routineName: z.string().min(1).max(120),
  sessionId: z.string().min(1).max(128).optional(),
  summary: z.string().max(256),
  occurredAt: z.string().max(64),
});

export type MachineActivityNotifiedFrame = z.infer<
  typeof MachineActivityNotifiedFrameSchema
>;

export const ServerToMachineFrameSchema = z.discriminatedUnion('type', [
  MachineHelloAckFrameSchema,
  MachinePingFrameSchema,
  MachineRemoteUseUpdatedFrameSchema,
  MachineCallFrameSchema,
  MachineCancelFrameSchema,
  MachineApprovalRequestedFrameSchema,
  MachineActivityNotifiedFrameSchema,
]);

export type ServerToMachineFrame = z.infer<typeof ServerToMachineFrameSchema>;
