import { z } from 'zod';
import { ModelTierSchema, TargetPreferenceSchema } from './domain.js';
import { SkillSlugSchema } from './skills.js';

export const TurnModelTierOverrideSchema = ModelTierSchema.nullable();
export type TurnModelTierOverride = z.infer<typeof TurnModelTierOverrideSchema>;

export const TurnTargetOverrideSchema = z
  .object({
    targetPreference: TargetPreferenceSchema,
    preferredMachineId: z.string().trim().min(1).max(64).nullable().optional(),
  })
  .refine(
    (val) =>
      val.targetPreference !== 'cloud_only' ||
      val.preferredMachineId === undefined ||
      val.preferredMachineId === null,
    {
      message:
        'preferredMachineId cannot be specified when targetPreference is cloud_only',
      path: ['preferredMachineId'],
    },
  );
export type TurnTargetOverride = z.infer<typeof TurnTargetOverrideSchema>;

export const TurnOverridesSchema = z
  .object({
    skillSlug: SkillSlugSchema.optional(),
    target: TurnTargetOverrideSchema.optional(),
    modelTier: TurnModelTierOverrideSchema.optional(),
  })
  .refine(
    (val) =>
      val.skillSlug !== undefined ||
      val.target !== undefined ||
      val.modelTier !== undefined,
    {
      message: 'At least one turn override field must be specified',
    },
  );
export type TurnOverrides = z.infer<typeof TurnOverridesSchema>;
