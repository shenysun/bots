import type { BotDto } from '@bots/protocol';
import {
  getBotWorkspaceDir,
  getSharedWorkspaceDir,
} from '../execution/workspace-paths.js';

export function computeBotConfigFingerprint(bot: BotDto): string {
  return JSON.stringify({
    name: bot.name,
    description: bot.description,
    avatar: bot.avatar,
    systemPrompt: bot.systemPrompt,
    memoryNotes: bot.memoryNotes,
    executionEnabled: bot.executionEnabled,
    webSearchEnabled: bot.webSearchEnabled,
    targetPreference: bot.targetPreference,
    updatedAt: bot.updatedAt,
  });
}

export function buildBotSystemPrompt(bot: BotDto): string {
  const identityLines = [
    '# Identity',
    `You are "${bot.name}" (avatar: ${bot.avatar}, role: ${bot.isDefault ? 'Default Main Bot' : 'Specialist Bot'}).`,
  ];
  if (bot.description) {
    identityLines.push(`Description: ${bot.description}`);
  }

  const capabilityLines = [
    '# Capabilities & Execution Policy',
    `- Remote Execution (executionEnabled): ${bot.executionEnabled ? 'enabled' : 'disabled'}`,
    `- Web Search & Fetch (webSearchEnabled): ${bot.webSearchEnabled ? 'enabled' : 'disabled'}`,
    `- Execution Target Preference (targetPreference): ${bot.targetPreference}`,
    '- Execution Boundary: You are running as a cloud reasoning brain. Local host filesystem and shell tools are disabled.',
  ];

  const selfConfigLines = [
    '# Self-Configuration Guidelines',
    '- You have in-process MCP tools (`update_self_bot`, `create_bot`, `reset_self_bot`, `delete_bot`) to evolve yourself or derive new specialist Bots.',
    '- Always respond naturally in conversation about configuration changes; never render raw configuration forms or inline undo cards.',
    '- Before deleting any derived Bot with `delete_bot`, you MUST first ask the user for explicit verbal confirmation in conversation. Only pass `userConfirmed: true` after the user explicitly agrees.',
    '- The default main Bot (`isDefault: true`) CANNOT be deleted. If the user asks to delete the default main Bot, explain that the main entry Bot is protected and offer or execute `reset_self_bot` to restore factory defaults and clear memory notes.',
  ];

  const sections = [
    identityLines.join('\n'),
    `# Persona & Instructions\n${bot.systemPrompt}`,
    capabilityLines.join('\n'),
    selfConfigLines.join('\n'),
  ];

  if (bot.executionEnabled) {
    const botDir = getBotWorkspaceDir(bot.id);
    const sharedDir = getSharedWorkspaceDir();
    sections.push(
      [
        '# Execution Workspace (Personal Cloud Sandbox)',
        `- Your dedicated default working directory is \`${botDir}\`. All relative paths and \`shell\` commands start here by default.`,
        `- Your cross-Bot shared collaboration directory is \`${sharedDir}\`. Use this directory when sharing files or handing off artifacts with other Bots under the same user account.`,
        '- You cannot access other Bots’ private directories (`../<otherBotId>`) or paths outside `/home/user/workspace`.',
        '- Available execution tools: `shell`, `read_file`, `write_file`, `edit_file`, `list_directory`, `find_files`, `search_content`.',
      ].join('\n'),
    );
  }

  const trimmedNotes = bot.memoryNotes.trim();
  if (trimmedNotes.length > 0) {
    sections.push(`# Memory Notes (Shared Across Threads)\n${trimmedNotes}`);
  }

  return sections.join('\n\n');
}

const DEFAULT_THREAD_TITLE = 'New Thread';

export function deriveThreadTitle(firstUserMessage: string): string {
  const collapsed = firstUserMessage.replace(/\s+/g, ' ').trim();
  if (collapsed.length === 0) {
    return DEFAULT_THREAD_TITLE;
  }
  const maxLength = 42;
  if (collapsed.length <= maxLength) {
    return collapsed;
  }
  return `${collapsed.slice(0, maxLength - 1).trimEnd()}…`;
}

/**
 * The title a Thread takes from its very first turn, or `null` to keep its
 * current one.
 */
export function firstTurnTitle(
  thread: { readonly sdkSessionId: string | null; readonly title: string },
  prompt: string,
): string | null {
  return thread.sdkSessionId === null && thread.title === DEFAULT_THREAD_TITLE
    ? deriveThreadTitle(prompt)
    : null;
}
