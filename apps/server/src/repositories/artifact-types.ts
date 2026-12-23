import {
  ARTIFACT_MAX_CONTENT_BYTES,
  getArtifactContentByteLength,
  type ArtifactDetailDto,
  type ArtifactKind,
  type ArtifactShareDto,
  type ArtifactStateDto,
  type ArtifactSummaryDto,
  type JsonObject,
} from '@bots/protocol';

export class ArtifactContentTooLargeError extends Error {
  readonly byteLength: number;
  readonly maxBytes: number;

  constructor(byteLength: number, maxBytes = ARTIFACT_MAX_CONTENT_BYTES) {
    super(
      `Artifact content size (${byteLength} bytes) exceeds ${maxBytes} bytes limit`,
    );
    this.name = 'ArtifactContentTooLargeError';
    this.byteLength = byteLength;
    this.maxBytes = maxBytes;
  }
}

export function assertArtifactContentWithinLimit(content: string): void {
  const bytes = getArtifactContentByteLength(content);
  if (bytes > ARTIFACT_MAX_CONTENT_BYTES) {
    throw new ArtifactContentTooLargeError(bytes, ARTIFACT_MAX_CONTENT_BYTES);
  }
}

export interface CreateArtifactInput {
  userId: string;
  title: string;
  kind: ArtifactKind;
  content: string;
  summary?: string | null;
  pinned?: boolean;
  sourceSessionId?: string | null;
  authorBotId: string;
}

export interface UpdateArtifactInput {
  userId: string;
  artifactId: string;
  content: string;
  title?: string;
  summary?: string | null;
  authorBotId: string;
}

export interface ListArtifactsOptions {
  pinnedOnly?: boolean;
  limit?: number;
}

export type GetArtifactResult =
  | { status: 'ok'; detail: ArtifactDetailDto }
  | { status: 'not_found' }
  | {
      status: 'version_not_found';
      artifact: ArtifactSummaryDto;
      availableVersions: number[];
    };

export interface PatchArtifactStateInput {
  userId: string;
  artifactId: string;
  patch: JsonObject;
  expectedVersion?: number;
  updatedBy: string;
}

export type PatchArtifactStateResult =
  | { status: 'ok'; state: ArtifactStateDto }
  | { status: 'not_found' }
  | { status: 'conflict'; current: ArtifactStateDto }
  | { status: 'invalid'; message: string }
  | { status: 'too_large'; message: string };

export interface ResolvedArtifactShare {
  id: string;
  artifactId: string;
  userId: string;
  tokenHash: string;
  tokenPrefix: string;
  snapshotVersion: number;
  snapshotContent: string;
  snapshotStateJson: string;
  createdAt: string;
}

export interface CreateOrReplaceShareInput {
  userId: string;
  artifactId: string;
  tokenHash: string;
  tokenPrefix: string;
}

export type GetShareResult =
  | { status: 'ok'; share: ArtifactShareDto | null }
  | { status: 'not_found' };

export type CreateOrReplaceShareResult =
  | { status: 'ok'; share: ArtifactShareDto }
  | { status: 'not_found' }
  | { status: 'unsupported_kind'; kind: ArtifactKind };

export type RevokeShareResult =
  | { status: 'ok' }
  | { status: 'not_found' }
  | { status: 'share_not_found' };

export interface ArtifactStore {
  createArtifact(input: CreateArtifactInput): Promise<ArtifactDetailDto>;
  updateArtifact(input: UpdateArtifactInput): Promise<ArtifactDetailDto | null>;
  listArtifactsByUserId(
    userId: string,
    options?: ListArtifactsOptions,
  ): Promise<ArtifactSummaryDto[]>;
  getArtifactForUser(
    userId: string,
    artifactId: string,
    version?: number,
  ): Promise<GetArtifactResult>;
  setArtifactPinned(
    userId: string,
    artifactId: string,
    pinned: boolean,
  ): Promise<ArtifactSummaryDto | null>;
  deleteArtifactForUser(userId: string, artifactId: string): Promise<boolean>;
  getArtifactState(
    userId: string,
    artifactId: string,
  ): Promise<ArtifactStateDto | null>;
  patchArtifactState(
    input: PatchArtifactStateInput,
  ): Promise<PatchArtifactStateResult>;
  getShare(userId: string, artifactId: string): Promise<GetShareResult>;
  createOrReplaceShare(
    input: CreateOrReplaceShareInput,
  ): Promise<CreateOrReplaceShareResult>;
  revokeShare(userId: string, artifactId: string): Promise<RevokeShareResult>;
  resolveShareByTokenHash(
    tokenHash: string,
  ): Promise<ResolvedArtifactShare | null>;
}
