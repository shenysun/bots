import type {
  ActiveSessionRun,
  FetchAttachmentBlobResult,
  TranscribeAudioOptions,
  UploadAttachmentOptions,
  WsConnectionStatus,
} from '@bots/client-core';
import type {
  AttachmentDto,
  BotDto,
  ChatMessageDto,
  GroupDto,
  PendingChatMessage,
  ToolCallProjection,
  VoiceTranscribeResult,
} from '@bots/protocol';
import type { ComposerArtifactAnnotation } from './artifactAnnotations.js';
import { extractArtifactToolCards } from './artifactCards.js';
import type { BotVisualState } from './botVisualState.js';
import type { ComposerSlashContext } from './slashCommands.js';

export interface ChatActionError {
  readonly message: string;
  readonly retryLabel?: string;
}

export interface ChatStageProps {
  bot: BotDto | null;
  group?: GroupDto | null;
  groupMembers?: readonly BotDto[];
  allBots?: readonly BotDto[];
  allGroups?: readonly GroupDto[];
  messages: ChatMessageDto[];
  activeRun?: ActiveSessionRun;
  pendingMessage?: PendingChatMessage | null;
  visualState?: BotVisualState;
  chatError?: string | null;
  actionError?: ChatActionError | null;
  wsStatus: WsConnectionStatus;
  pendingApprovalIds?: Readonly<Record<string, boolean>>;
  approvalErrors?: Readonly<Record<string, string | undefined>>;
  uploadAttachment?: (
    file: Blob,
    options?: UploadAttachmentOptions,
  ) => Promise<AttachmentDto>;
  fetchAttachmentBlob?: (
    urlOrId: string,
    options?: { signal?: AbortSignal },
  ) => Promise<FetchAttachmentBlobResult>;
  voiceSttEnabled?: boolean;
  transcribeAudio?: (
    audio: Blob,
    options?: TranscribeAudioOptions,
  ) => Promise<VoiceTranscribeResult>;
  slashContext?: ComposerSlashContext;
  annotations?: readonly ComposerArtifactAnnotation[];
  focusSignal?: number;
  activeArtifactId?: string | null;
  activeArtifactVersion?: number | null;
  highlightMessageId?: string | null;
}

export function filterVisibleChatMessages(
  messages: readonly ChatMessageDto[],
): ChatMessageDto[] {
  return messages.filter(
    (msg) =>
      msg.role === 'user' ||
      msg.content.trim().length > 0 ||
      extractArtifactToolCards(msg).length > 0 ||
      (msg.toolCalls?.length ?? 0) > 0 ||
      Boolean(msg.runTrace?.budgetStop),
  );
}

export function getAwaitingApprovalTools(
  activeRun: ActiveSessionRun | undefined,
): ToolCallProjection[] {
  return (activeRun?.toolCalls ?? []).filter(
    (tc) => tc.status === 'awaiting_approval' && tc.approval !== undefined,
  );
}
