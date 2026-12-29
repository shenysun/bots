import { z } from 'zod';
import {
  McpConnectorAuthTypeSchema,
  McpConnectorTransportSchema,
  RoutineTriggerKindSchema,
} from './domain.js';
import {
  PORTABILITY_MAX_BUNDLE_BYTES,
  PORTABILITY_SCHEMA_VERSION,
  PortabilityScopeSchema,
  PortableEntityKeySchema,
} from './portability-bundle.js';
import { RoutineTargetTypeSchema } from './routines.js';
import {
  EXECUTION_SECRET_DESCRIPTION_MAX_CHARS,
  ExecutionSecretNameSchema,
  ExecutionSecretTargetScopeSchema,
} from './secrets.js';
import {
  SKILL_NAME_MAX_LENGTH,
  SkillSafetyKindSchema,
  SkillSlugSchema,
  getUtf8ByteLength,
} from './skills.js';

export * from './portability-bundle.js';

export const PORTABILITY_ROUTES = {
  exportPreview: '/api/portability/export/preview',
  exportDownload: '/api/portability/export',
  importPreview: '/api/portability/import/preview',
  importApply: '/api/portability/import/apply',
} as const;

export const ImportModeSchema = z.enum(['clone', 'merge']);
export type ImportMode = z.infer<typeof ImportModeSchema>;

export const PortabilityExportQuerySchema = z
  .object({
    scope: PortabilityScopeSchema,
    botId: z.string().trim().min(1).optional(),
  })
  .superRefine((value, ctx) => {
    if (value.scope === 'bot' && !value.botId) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['botId'],
        message: 'botId is required when scope is "bot"',
      });
    }
    if (value.scope === 'workspace' && value.botId !== undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['botId'],
        message: 'botId must not be set when scope is "workspace"',
      });
    }
  });
export type PortabilityExportQuery = z.infer<
  typeof PortabilityExportQuerySchema
>;

export const PortabilityImportRequestSchema = z.object({
  content: z
    .string()
    .min(1, 'Bundle content must not be empty')
    .refine((value) => getUtf8ByteLength(value) <= PORTABILITY_MAX_BUNDLE_BYTES, {
      message: `Bundle content must not exceed ${PORTABILITY_MAX_BUNDLE_BYTES} bytes (UTF-8)`,
    }),
  mode: ImportModeSchema.optional(),
});
export type PortabilityImportRequest = z.infer<
  typeof PortabilityImportRequestSchema
>;

export const PortabilitySafetyEntityTypeSchema = z.enum([
  'bot',
  'skill',
  'group',
  'routine',
]);
export type PortabilitySafetyEntityType = z.infer<
  typeof PortabilitySafetyEntityTypeSchema
>;

export const PortabilitySafetySeveritySchema = z.enum(['block', 'warn']);
export type PortabilitySafetySeverity = z.infer<
  typeof PortabilitySafetySeveritySchema
>;

export const PortabilitySafetyFindingSchema = z.object({
  kind: SkillSafetyKindSchema,
  severity: PortabilitySafetySeveritySchema,
  entityType: PortabilitySafetyEntityTypeSchema,
  entityKey: z.string().trim().min(1).max(120),
  entityName: z.string().trim().min(1).max(120),
  field: z.string().trim().min(1).max(64),
  count: z.number().int().positive(),
  hint: z.string().trim().min(1).max(200),
});
export type PortabilitySafetyFinding = z.infer<
  typeof PortabilitySafetyFindingSchema
>;

export const PortabilityLimitErrorCodeSchema = z.enum([
  'bundle_too_large',
  'bot_system_prompt_too_long',
  'routine_prompt_too_long',
  'skill_content_too_large',
  'max_skills_per_user',
  'max_skills_per_bot',
  'group_members_exceeded',
  'routine_mentions_exceeded',
]);
export type PortabilityLimitErrorCode = z.infer<
  typeof PortabilityLimitErrorCodeSchema
>;

export const PortabilityLimitErrorSchema = z.object({
  code: PortabilityLimitErrorCodeSchema,
  message: z.string().trim().min(1).max(500),
  entityType: PortabilitySafetyEntityTypeSchema.optional(),
  entityKey: z.string().trim().min(1).max(120).optional(),
  entityName: z.string().trim().min(1).max(120).optional(),
  actual: z.number().int().nonnegative(),
  limit: z.number().int().positive(),
  unit: z.enum(['bytes', 'chars', 'count']),
  guidance: z.string().trim().min(1).max(500).optional(),
});
export type PortabilityLimitError = z.infer<typeof PortabilityLimitErrorSchema>;

export const PortabilityWarningCodeSchema = z.enum([
  'archived_bots_omitted',
  'archived_groups_omitted',
  'archived_group_members_filtered',
  'empty_group_omitted',
  'empty_group_routines_omitted',
  'private_connector_url_blanked',
  'ambiguous_match',
  'past_once_disabled',
  'schedule_to_webhook_disabled',
  'new_routine_disabled',
  'connector_not_auto_mounted',
  'secret_not_auto_mounted',
]);
export type PortabilityWarningCode = z.infer<
  typeof PortabilityWarningCodeSchema
>;

export const PortabilityWarningSchema = z.object({
  code: PortabilityWarningCodeSchema,
  message: z.string().trim().min(1).max(500),
  entityType: z
    .enum(['bot', 'skill', 'group', 'routine', 'connector', 'secret'])
    .optional(),
  entityKey: z.string().trim().min(1).max(120).optional(),
  entityName: z.string().trim().min(1).max(120).optional(),
});
export type PortabilityWarning = z.infer<typeof PortabilityWarningSchema>;

export const ExportPreviewCountsSchema = z.object({
  bots: z.number().int().nonnegative(),
  skills: z.number().int().nonnegative(),
  groups: z.number().int().nonnegative(),
  routines: z.number().int().nonnegative(),
  connectors: z.number().int().nonnegative(),
  secrets: z.number().int().nonnegative(),
});
export type ExportPreviewCounts = z.infer<typeof ExportPreviewCountsSchema>;

export const ExportPreviewOmittedSchema = z.object({
  archivedBots: z.number().int().nonnegative(),
  archivedGroups: z.number().int().nonnegative(),
  archivedGroupMembers: z.number().int().nonnegative(),
  emptyGroups: z.number().int().nonnegative(),
  emptyGroupRoutines: z.number().int().nonnegative(),
});
export type ExportPreviewOmitted = z.infer<typeof ExportPreviewOmittedSchema>;

export const ExportPreviewResultSchema = z.object({
  schemaVersion: z.literal(PORTABILITY_SCHEMA_VERSION),
  scope: PortabilityScopeSchema,
  filename: z.string().trim().min(1).max(160),
  byteSize: z.number().int().nonnegative(),
  maxBytes: z.number().int().positive(),
  blocked: z.boolean(),
  counts: ExportPreviewCountsSchema,
  omitted: ExportPreviewOmittedSchema,
  safetyFindings: z.array(PortabilitySafetyFindingSchema),
  limitErrors: z.array(PortabilityLimitErrorSchema),
  warnings: z.array(PortabilityWarningSchema),
});
export type ExportPreviewResult = z.infer<typeof ExportPreviewResultSchema>;

export const ImportActionSchema = z.enum(['create', 'update']);
export type ImportAction = z.infer<typeof ImportActionSchema>;

export const ImportSkillPlanItemSchema = z.object({
  action: ImportActionSchema,
  sourceSlug: SkillSlugSchema,
  targetSlug: SkillSlugSchema,
  name: z.string().min(1).max(SKILL_NAME_MAX_LENGTH),
  existingSkillId: z.string().min(1).optional(),
  resolvedSkillId: z.string().min(1).optional(),
  renamed: z.boolean(),
});
export type ImportSkillPlanItem = z.infer<typeof ImportSkillPlanItemSchema>;

export const ImportBotPlanItemSchema = z.object({
  action: ImportActionSchema,
  bundleKey: PortableEntityKeySchema,
  sourceName: z.string().min(1).max(100),
  targetName: z.string().min(1).max(100),
  existingBotId: z.string().min(1).optional(),
  resolvedBotId: z.string().min(1).optional(),
  isDefault: z.boolean(),
  renamed: z.boolean(),
  ambiguousFallback: z.boolean(),
  addedSkills: z.array(SkillSlugSchema),
  unmountedSkills: z.array(SkillSlugSchema),
  keptSkills: z.array(SkillSlugSchema),
  preservedConnectorsCount: z.number().int().nonnegative(),
  preservedSecretsCount: z.number().int().nonnegative(),
});
export type ImportBotPlanItem = z.infer<typeof ImportBotPlanItemSchema>;

export const ImportGroupPlanItemSchema = z.object({
  action: ImportActionSchema,
  bundleKey: PortableEntityKeySchema,
  sourceName: z.string().min(1).max(100),
  targetName: z.string().min(1).max(100),
  existingGroupId: z.string().min(1).optional(),
  resolvedGroupId: z.string().min(1).optional(),
  renamed: z.boolean(),
  ambiguousFallback: z.boolean(),
  addedMembers: z.array(z.string().min(1)),
  removedMembers: z.array(z.string().min(1)),
});
export type ImportGroupPlanItem = z.infer<typeof ImportGroupPlanItemSchema>;

export const ImportRoutineDisabledReasonSchema = z.enum([
  'new_routine',
  'past_once',
  'schedule_to_webhook',
]);
export type ImportRoutineDisabledReason = z.infer<
  typeof ImportRoutineDisabledReasonSchema
>;

export const ImportRoutinePlanItemSchema = z.object({
  action: ImportActionSchema,
  name: z.string().min(1).max(120),
  existingRoutineId: z.string().min(1).optional(),
  resolvedRoutineId: z.string().min(1).optional(),
  targetType: RoutineTargetTypeSchema,
  targetName: z.string().min(1).max(100),
  triggerKind: RoutineTriggerKindSchema,
  resultingEnabled: z.boolean(),
  ambiguousFallback: z.boolean(),
  disabledReason: ImportRoutineDisabledReasonSchema.optional(),
  requiresWebhookRotation: z.boolean(),
});
export type ImportRoutinePlanItem = z.infer<typeof ImportRoutinePlanItemSchema>;

export const ImportDependencyStatusSchema = z.enum(['existing', 'missing']);
export type ImportDependencyStatus = z.infer<
  typeof ImportDependencyStatusSchema
>;

export const ImportConnectorChecklistItemSchema = z.object({
  slug: z.string().min(1).max(64),
  name: z.string().min(1).max(100),
  transport: McpConnectorTransportSchema,
  authType: McpConnectorAuthTypeSchema,
  url: z.string().max(2048),
  status: ImportDependencyStatusSchema,
  referencedByBots: z.array(z.string().min(1)),
});
export type ImportConnectorChecklistItem = z.infer<
  typeof ImportConnectorChecklistItemSchema
>;

export const ImportSecretChecklistItemSchema = z.object({
  name: ExecutionSecretNameSchema,
  description: z.string().max(EXECUTION_SECRET_DESCRIPTION_MAX_CHARS),
  targetScope: ExecutionSecretTargetScopeSchema,
  status: ImportDependencyStatusSchema,
  referencedByBots: z.array(z.string().min(1)),
});
export type ImportSecretChecklistItem = z.infer<
  typeof ImportSecretChecklistItemSchema
>;

export const ImportWebhookChecklistItemSchema = z.object({
  routineName: z.string().min(1).max(120),
  routineId: z.string().min(1).optional(),
  targetName: z.string().min(1).max(100),
  reason: z.enum(['new_webhook_routine', 'schedule_to_webhook']),
});
export type ImportWebhookChecklistItem = z.infer<
  typeof ImportWebhookChecklistItemSchema
>;

export const ImportSummaryCountsSchema = z.object({
  botsCreated: z.number().int().nonnegative(),
  botsUpdated: z.number().int().nonnegative(),
  skillsCreated: z.number().int().nonnegative(),
  skillsUpdated: z.number().int().nonnegative(),
  groupsCreated: z.number().int().nonnegative(),
  groupsUpdated: z.number().int().nonnegative(),
  routinesCreated: z.number().int().nonnegative(),
  routinesUpdated: z.number().int().nonnegative(),
});
export type ImportSummaryCounts = z.infer<typeof ImportSummaryCountsSchema>;

export const ImportValidationErrorCodeSchema = z.enum([
  'invalid_cron',
  'invalid_timezone',
  'invalid_once_timestamp',
  'missing_target',
  'schema_error',
]);
export type ImportValidationErrorCode = z.infer<
  typeof ImportValidationErrorCodeSchema
>;

export const ImportValidationErrorSchema = z.object({
  code: ImportValidationErrorCodeSchema,
  message: z.string().trim().min(1).max(500),
  entityType: PortabilitySafetyEntityTypeSchema.optional(),
  entityKey: z.string().trim().min(1).max(120).optional(),
  entityName: z.string().trim().min(1).max(120).optional(),
});
export type ImportValidationError = z.infer<typeof ImportValidationErrorSchema>;

export const ImportPreviewResultSchema = z.object({
  schemaVersion: z.literal(PORTABILITY_SCHEMA_VERSION),
  scope: PortabilityScopeSchema,
  mode: ImportModeSchema,
  recommendedMode: ImportModeSchema,
  byteSize: z.number().int().nonnegative(),
  blocked: z.boolean(),
  counts: ImportSummaryCountsSchema,
  skills: z.array(ImportSkillPlanItemSchema),
  bots: z.array(ImportBotPlanItemSchema),
  groups: z.array(ImportGroupPlanItemSchema),
  routines: z.array(ImportRoutinePlanItemSchema),
  connectors: z.array(ImportConnectorChecklistItemSchema),
  secrets: z.array(ImportSecretChecklistItemSchema),
  webhookChecklist: z.array(ImportWebhookChecklistItemSchema),
  safetyFindings: z.array(PortabilitySafetyFindingSchema),
  limitErrors: z.array(PortabilityLimitErrorSchema),
  validationErrors: z.array(ImportValidationErrorSchema),
  warnings: z.array(PortabilityWarningSchema),
});
export type ImportPreviewResult = z.infer<typeof ImportPreviewResultSchema>;

export const ImportApplyResultSchema = z.object({
  schemaVersion: z.literal(PORTABILITY_SCHEMA_VERSION),
  scope: PortabilityScopeSchema,
  mode: ImportModeSchema,
  counts: ImportSummaryCountsSchema,
  skills: z.array(ImportSkillPlanItemSchema),
  bots: z.array(ImportBotPlanItemSchema),
  groups: z.array(ImportGroupPlanItemSchema),
  routines: z.array(ImportRoutinePlanItemSchema),
  connectors: z.array(ImportConnectorChecklistItemSchema),
  secrets: z.array(ImportSecretChecklistItemSchema),
  webhookChecklist: z.array(ImportWebhookChecklistItemSchema),
  warnings: z.array(PortabilityWarningSchema),
});
export type ImportApplyResult = z.infer<typeof ImportApplyResultSchema>;

export const PortabilityErrorDetailsSchema = z.object({
  findings: z.array(PortabilitySafetyFindingSchema).optional(),
  limitErrors: z.array(PortabilityLimitErrorSchema).optional(),
  validationErrors: z.array(ImportValidationErrorSchema).optional(),
});
export type PortabilityErrorDetails = z.infer<
  typeof PortabilityErrorDetailsSchema
>;
