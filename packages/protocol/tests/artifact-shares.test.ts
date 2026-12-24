import { describe, expect, it } from 'vitest';
import {
  ArtifactShareDtoSchema,
  ArtifactsShareCreateParamsSchema,
  ArtifactsShareCreateResultSchema,
  ArtifactsShareGetParamsSchema,
  ArtifactsShareGetResultSchema,
  ArtifactsShareRevokeParamsSchema,
  ArtifactsShareRevokeResultSchema,
  ErrorCodeSchema,
} from '../src/index.js';

describe('artifact-shares protocol contracts', () => {
  it('registers ARTIFACT_SHARE_NOT_FOUND and ARTIFACT_SHARE_UNSUPPORTED_KIND error codes', () => {
    expect(ErrorCodeSchema.safeParse('ARTIFACT_SHARE_NOT_FOUND').success).toBe(true);
    expect(
      ErrorCodeSchema.safeParse('ARTIFACT_SHARE_UNSUPPORTED_KIND').success,
    ).toBe(true);
  });

  it('validates share DTO and WS RPC schemas', () => {
    const share = {
      artifactId: 'art-1',
      tokenPrefix: 'shr_AbCdEf12',
      snapshotVersion: 3,
      createdAt: '2026-12-23T00:00:00.000Z',
    };
    expect(ArtifactShareDtoSchema.parse(share)).toEqual(share);
    expect(ArtifactsShareGetParamsSchema.parse({ artifactId: 'art-1' })).toEqual({
      artifactId: 'art-1',
    });
    expect(ArtifactsShareGetResultSchema.parse({ share: null })).toEqual({
      share: null,
    });
    expect(ArtifactsShareGetResultSchema.parse({ share })).toEqual({ share });
    expect(
      ArtifactsShareCreateParamsSchema.parse({ artifactId: 'art-1' }),
    ).toEqual({ artifactId: 'art-1' });
    expect(
      ArtifactsShareCreateResultSchema.parse({
        share,
        url: 'http://127.0.0.1:3001/api/shared/artifacts/shr_token',
      }),
    ).toEqual({
      share,
      url: 'http://127.0.0.1:3001/api/shared/artifacts/shr_token',
    });
    expect(
      ArtifactsShareRevokeParamsSchema.parse({ artifactId: 'art-1' }),
    ).toEqual({ artifactId: 'art-1' });
    expect(
      ArtifactsShareRevokeResultSchema.parse({
        revoked: true,
        artifactId: 'art-1',
      }),
    ).toEqual({
      revoked: true,
      artifactId: 'art-1',
    });
  });

  it('rejects invalid snapshotVersion and empty artifactId', () => {
    expect(
      ArtifactsShareCreateParamsSchema.safeParse({ artifactId: '' }).success,
    ).toBe(false);
    expect(
      ArtifactShareDtoSchema.safeParse({
        artifactId: 'art-1',
        tokenPrefix: 'shr_1234',
        snapshotVersion: 0,
        createdAt: '2026-12-23T00:00:00.000Z',
      }).success,
    ).toBe(false);
  });
});
