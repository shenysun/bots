import type { BotDto } from '@bots/protocol';

export function buildBotSystemPrompt(
  bot: BotDto,
  memoryNotes: readonly string[] = [],
): string {
  const sections = [
    `# Identity\nYou are "${bot.name}".`,
    bot.description ? `Description: ${bot.description}` : '',
    `# Persona & Instructions\n${bot.systemPrompt}`,
    '# Execution Boundary\nYou are running as a cloud reasoning brain. Local host filesystem and shell tools are disabled.',
  ].filter((section) => section.length > 0);

  if (memoryNotes.length > 0) {
    const notesBlock = memoryNotes.map((note) => `- ${note}`).join('\n');
    sections.push(`# Memory Notes\n${notesBlock}`);
  }

  return sections.join('\n\n');
}

export function deriveThreadTitle(firstUserMessage: string): string {
  const collapsed = firstUserMessage.replace(/\s+/g, ' ').trim();
  if (collapsed.length === 0) {
    return 'New Thread';
  }
  const maxLength = 42;
  if (collapsed.length <= maxLength) {
    return collapsed;
  }
  return `${collapsed.slice(0, maxLength - 1).trimEnd()}…`;
}
