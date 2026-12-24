import { z } from 'zod';

export const ArtifactShareDtoSchema = z.object({
  artifactId: z.string().min(1),
  tokenPrefix: z.string().min(1),
  snapshotVersion: z.number().int().positive(),
  createdAt: z.string().min(1),
});

export type ArtifactShareDto = z.infer<typeof ArtifactShareDtoSchema>;

export const ArtifactsShareGetParamsSchema = z.object({
  artifactId: z.string().min(1).max(128),
});

export const ArtifactsShareGetResultSchema = z.object({
  share: ArtifactShareDtoSchema.nullable(),
});

export const ArtifactsShareCreateParamsSchema = z.object({
  artifactId: z.string().min(1).max(128),
});

export const ArtifactsShareCreateResultSchema = z.object({
  share: ArtifactShareDtoSchema,
  url: z.string().min(1),
});

export const ArtifactsShareRevokeParamsSchema = z.object({
  artifactId: z.string().min(1).max(128),
});

export const ArtifactsShareRevokeResultSchema = z.object({
  revoked: z.literal(true),
  artifactId: z.string().min(1),
});

export interface ArtifactSharesWsMethodMap {
  'artifacts.share.get': {
    params: z.infer<typeof ArtifactsShareGetParamsSchema>;
    result: z.infer<typeof ArtifactsShareGetResultSchema>;
  };
  'artifacts.share.create': {
    params: z.infer<typeof ArtifactsShareCreateParamsSchema>;
    result: z.infer<typeof ArtifactsShareCreateResultSchema>;
  };
  'artifacts.share.revoke': {
    params: z.infer<typeof ArtifactsShareRevokeParamsSchema>;
    result: z.infer<typeof ArtifactsShareRevokeResultSchema>;
  };
}
