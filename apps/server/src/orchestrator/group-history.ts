import {
  ChatMessageDtoSchema,
  type AttachmentDto,
  type BotDto,
  type ChatMessageDto,
  type GroupDto,
} from '@bots/protocol';
import { formatAttachmentSize } from '../attachments/multimodal-prompt.js';
import type { BotsRepository } from '../repositories/types.js';

const GROUP_PROJECT_KEY = 'group-chat';
const GROUP_MESSAGES_SUBPATH = 'group-messages';
const MAX_HISTORY_MESSAGES_IN_PROMPT = 16;

export async function loadGroupMessages(
  repository: BotsRepository,
  groupId: string,
): Promise<ChatMessageDto[]> {
  const rawLines = await repository.loadTranscriptEntries({
    sessionId: groupId,
    subpath: GROUP_MESSAGES_SUBPATH,
  });
  if (!rawLines || rawLines.length === 0) {
    return [];
  }
  const messages: ChatMessageDto[] = [];
  for (const line of rawLines) {
    try {
      const parsed = ChatMessageDtoSchema.safeParse(JSON.parse(line));
      if (parsed.success) {
        messages.push(parsed.data);
      }
    } catch {
      // Skip malformed entry rather than breaking group history load.
    }
  }
  return messages;
}

export async function appendGroupMessage(
  repository: BotsRepository,
  groupId: string,
  message: ChatMessageDto,
): Promise<void> {
  await repository.appendTranscriptEntries({
    projectKey: GROUP_PROJECT_KEY,
    sessionId: groupId,
    subpath: GROUP_MESSAGES_SUBPATH,
    entries: [
      {
        entryType: message.role,
        entryKey: message.id,
        entryJson: JSON.stringify(message),
      },
    ],
  });
}

export async function deleteGroupMessages(
  repository: BotsRepository,
  groupId: string,
): Promise<void> {
  await repository.deleteTranscriptEntries({
    sessionId: groupId,
    subpath: GROUP_MESSAGES_SUBPATH,
  });
}

export function buildGroupSystemPromptAddon(
  group: GroupDto,
  members: readonly BotDto[],
  currentBot: BotDto,
): string {
  const roster = members
    .map(
      (b) =>
        `- ${b.name}${b.id === currentBot.id ? ' (you)' : ''}: ${b.description || 'Specialist Bot'}`,
    )
    .join('\n');

  return [
    `# Group Chat Context`,
    `You are participating in a multi-Bot group named "${group.name}"${group.description ? ` (${group.description})` : ''}.`,
    'Group members:',
    roster,
    '- Speak only as yourself. Do not impersonate other Bots or repeat what another Bot already answered in this round.',
    '- Keep your reply focused on your specialty and complement teammates concisely.',
  ].join('\n');
}

function formatHistoryAttachments(
  attachments: readonly AttachmentDto[] | undefined,
): string {
  if (!attachments || attachments.length === 0) {
    return '';
  }
  const items = attachments.map(
    (a) => `${a.filename} (${a.mimeType}, ${formatAttachmentSize(a.sizeBytes)})`,
  );
  return `[Attachments: ${items.join(', ')}]`;
}

export function buildGroupTurnPrompt(input: {
  members: readonly BotDto[];
  history: readonly ChatMessageDto[];
  userContent: string;
}): string {
  const nameById = new Map(input.members.map((b) => [b.id, b.name]));
  const recent = input.history.slice(-MAX_HISTORY_MESSAGES_IN_PROMPT);
  if (recent.length === 0) {
    return input.userContent;
  }
  const transcriptLines = recent.map((msg) => {
    const speaker =
      msg.role === 'user'
        ? 'User'
        : (nameById.get(msg.senderBotId ?? '') ?? 'Teammate');
    const attSummary = formatHistoryAttachments(msg.attachments);
    const body = [msg.content.trim(), attSummary].filter(Boolean).join(' ');
    return `[${speaker}]: ${body}`;
  });
  const latest = input.userContent.trim();
  return [
    'Recent group conversation (for shared context):',
    ...transcriptLines,
    '',
    'Respond to the latest user message above as yourself:',
    ...(latest.length > 0 ? [latest] : []),
  ].join('\n');
}
