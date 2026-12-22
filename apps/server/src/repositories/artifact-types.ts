import {
  ARTIFACT_MAX_CONTENT_BYTES,
  getArtifactContentByteLength,
  type ArtifactDetailDto,
  type ArtifactKind,
  type ArtifactSummaryDto,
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
}
