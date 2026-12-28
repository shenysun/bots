import { createHash } from 'node:crypto';
import type { ChatMessageDto } from '@bots/protocol';

const PAIR_COMMAND_RE = /^(?:@([A-Za-z0-9_]+)\s+)?\/pair(?:@([A-Za-z0-9_]+))?\s+([A-Za-z0-9]+)\s*$/i;
const EMPTY_TEXT_FALLBACK =
  'Completed with non-text output (tools or Artifacts). Open Bots Web or Desktop to view the full result.';

export function computeChannelClientMessageId(
  channelId: string,
  externalChatId: string,
  externalMessageId: string,
): string {
  const digest = createHash('sha256')
    .update(`${channelId}\0${externalChatId}\0${externalMessageId}`, 'utf8')
    .digest('hex')
    .slice(0, 32);
  return `ch:${digest}`;
}

export function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function hasBotMention(text: string, botUsername?: string): boolean {
  if (!botUsername) return false;
  const re = new RegExp(`(^|\\s)@${escapeRegExp(botUsername)}(?=\\b|\\s|$)`, 'i');
  return re.test(text);
}

export function stripBotMention(text: string, botUsername?: string): string {
  if (!botUsername) return text.trim();
  const re = new RegExp(`(^|\\s)@${escapeRegExp(botUsername)}(?=\\b|\\s|$)`, 'ig');
  return text.replace(re, ' ').replace(/\s+/g, ' ').trim();
}

export function extractPairingCode(text: string, botUsername?: string): string | null {
  const match = PAIR_COMMAND_RE.exec(text.trim());
  if (!match?.[3]) return null;
  const target = botUsername?.toLowerCase();
  if (target && match[1] && match[1].toLowerCase() !== target) return null;
  if (target && match[2] && match[2].toLowerCase() !== target) return null;
  return match[3].toUpperCase();
}

export function extractMessageText(message: ChatMessageDto): string {
  if (typeof message.content === 'string') {
    return message.content.trim();
  }
  return '';
}

export function buildEmptyTextFallback(publicBaseUrl?: string): string {
  const base = publicBaseUrl?.trim().replace(/\/+$/, '');
  return base ? `${EMPTY_TEXT_FALLBACK}\n${base}` : EMPTY_TEXT_FALLBACK;
}
