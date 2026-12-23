import { z } from 'zod';
import {
  BotDtoSchema,
  McpConnectorAuthTypeSchema,
  McpConnectorTransportSchema,
  TargetPreferenceSchema,
} from './domain.js';
import {
  SKILL_DESCRIPTION_MAX_LENGTH,
  SKILL_NAME_MAX_LENGTH,
  SkillContentSchema,
  SkillDtoSchema,
  SkillSlugSchema,
} from './skills.js';

export const MAX_LISTINGS_PER_USER = 50;

export const BotListingSkillSnapshotSchema = z.object({
  name: z.string().trim().min(1).max(SKILL_NAME_MAX_LENGTH),
  slug: SkillSlugSchema,
  description: z.string().max(SKILL_DESCRIPTION_MAX_LENGTH),
  content: SkillContentSchema,
});

export type BotListingSkillSnapshot = z.infer<
  typeof BotListingSkillSnapshotSchema
>;

export const BotListingConnectorDeclarationSchema = z.object({
  name: z.string().min(1).max(100),
  slug: z.string().min(1).max(64),
  transport: McpConnectorTransportSchema,
  authType: McpConnectorAuthTypeSchema,
  url: z.string().max(2048),
});

export type BotListingConnectorDeclaration = z.infer<
  typeof BotListingConnectorDeclarationSchema
>;

export const BotListingSnapshotSchema = z.object({
  name: z.string().trim().min(1).max(100),
  description: z.string().max(500),
  avatar: z.string().min(1).max(64),
  systemPrompt: z.string(),
  executionEnabled: z.boolean(),
  webSearchEnabled: z.boolean(),
  targetPreference: TargetPreferenceSchema,
  bundledSkills: z.array(BotListingSkillSnapshotSchema),
  connectorDeclarations: z.array(BotListingConnectorDeclarationSchema),
});

export type BotListingSnapshot = z.infer<typeof BotListingSnapshotSchema>;

export const BotListingSummaryDtoSchema = z.object({
  id: z.string().min(1),
  authorUserId: z.string().min(1),
  authorDisplayName: z.string().min(1).max(100),
  sourceBotId: z.string().min(1).nullable(),
  name: z.string().min(1).max(100),
  description: z.string().max(500),
  avatar: z.string().min(1).max(64),
  executionEnabled: z.boolean(),
  webSearchEnabled: z.boolean(),
  targetPreference: TargetPreferenceSchema,
  skillCount: z.number().int().nonnegative(),
  connectorCount: z.number().int().nonnegative(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export type BotListingSummaryDto = z.infer<typeof BotListingSummaryDtoSchema>;

export const BotListingDetailDtoSchema = BotListingSummaryDtoSchema.extend({
  systemPrompt: z.string(),
  bundledSkills: z.array(BotListingSkillSnapshotSchema),
  connectorDeclarations: z.array(BotListingConnectorDeclarationSchema),
});

export type BotListingDetailDto = z.infer<typeof BotListingDetailDtoSchema>;

export const ListingsListParamsSchema = z.object({}).optional();

export const ListingsListResultSchema = z.object({
  listings: z.array(BotListingSummaryDtoSchema),
});

export const ListingsGetParamsSchema = z.object({
  listingId: z.string().trim().min(1),
});

export const ListingsGetResultSchema = z.object({
  listing: BotListingDetailDtoSchema,
});

export const ListingsPreviewParamsSchema = z.object({
  botId: z.string().trim().min(1),
});

export const ListingsPreviewResultSchema = z.object({
  snapshot: BotListingSnapshotSchema,
});

export const ListingsPublishParamsSchema = z.object({
  botId: z.string().trim().min(1),
});

export const ListingsPublishResultSchema = z.object({
  listing: BotListingDetailDtoSchema,
});

export const ListingsUnpublishParamsSchema = z.object({
  listingId: z.string().trim().min(1),
});

export const ListingsUnpublishResultSchema = z.object({
  deleted: z.literal(true),
  listingId: z.string().min(1),
});

export const ListingsInstallParamsSchema = z.object({
  listingId: z.string().trim().min(1),
});

export const ListingsInstallResultSchema = z.object({
  bot: BotDtoSchema,
  clonedSkills: z.array(SkillDtoSchema),
  recommendedConnectors: z.array(BotListingConnectorDeclarationSchema),
});

export interface ListingsWsMethodMap {
  'listings.list': {
    params: Record<string, never>;
    result: z.infer<typeof ListingsListResultSchema>;
  };
  'listings.get': {
    params: z.infer<typeof ListingsGetParamsSchema>;
    result: z.infer<typeof ListingsGetResultSchema>;
  };
  'listings.preview': {
    params: z.infer<typeof ListingsPreviewParamsSchema>;
    result: z.infer<typeof ListingsPreviewResultSchema>;
  };
  'listings.publish': {
    params: z.infer<typeof ListingsPublishParamsSchema>;
    result: z.infer<typeof ListingsPublishResultSchema>;
  };
  'listings.unpublish': {
    params: z.infer<typeof ListingsUnpublishParamsSchema>;
    result: z.infer<typeof ListingsUnpublishResultSchema>;
  };
  'listings.install': {
    params: z.infer<typeof ListingsInstallParamsSchema>;
    result: z.infer<typeof ListingsInstallResultSchema>;
  };
}
