import {
  sanitizeExecutionSecretDescription,
  type BotDto,
  type ExecutionSecretDto,
  type ExecutionSecretTargetScope,
  type McpConnectorDto,
} from '@bots/protocol';
import type { ExecutionWorkspacePromptContext } from '../execution/execution-target-router.js';
import {
  buildRecalledMemoriesPromptSection,
  type RecalledMemoriesContext,
} from '../memory/memory-prompt.js';
import {
  getBotWorkspaceDir,
  getSharedWorkspaceDir,
} from '../execution/workspace-paths.js';
import { isValidIanaTimezone } from '../routines/schedule.js';

export function resolveEffectiveTimezone(clientTimezone?: string): string {
  if (clientTimezone && isValidIanaTimezone(clientTimezone)) {
    return clientTimezone.trim();
  }
  return 'UTC';
}

export interface MountedSkillFingerprint {
  readonly id: string;
  readonly slug: string;
  readonly updatedAt: string;
}

export interface MountedSecretFingerprint {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly targetScope: ExecutionSecretTargetScope;
  readonly updatedAt: string;
}

export function computeBotConfigFingerprint(
  bot: BotDto,
  resolvedTargetKey?: string,
  mountedSkills: readonly MountedSkillFingerprint[] = [],
  mountedSecrets: readonly MountedSecretFingerprint[] = [],
): string {
  const normalizedSkills = mountedSkills
    .map((skill) => ({
      id: skill.id,
      slug: skill.slug,
      updatedAt: skill.updatedAt,
    }))
    .sort((a, b) => a.id.localeCompare(b.id));
  const normalizedSecrets = mountedSecrets
    .map((secret) => ({
      id: secret.id,
      name: secret.name,
      description: secret.description,
      targetScope: secret.targetScope,
      updatedAt: secret.updatedAt,
    }))
    .sort((a, b) => a.id.localeCompare(b.id));
  return JSON.stringify({
    name: bot.name,
    description: bot.description,
    avatar: bot.avatar,
    systemPrompt: bot.systemPrompt,
    memoryNotes: bot.memoryNotes,
    executionEnabled: bot.executionEnabled,
    webSearchEnabled: bot.webSearchEnabled,
    targetPreference: bot.targetPreference,
    preferredMachineId: bot.preferredMachineId ?? null,
    connectorIds: bot.connectorIds ?? [],
    skillIds: bot.skillIds ?? [],
    mountedSkills: normalizedSkills,
    secretIds: bot.secretIds ?? [],
    mountedSecrets: normalizedSecrets,
    resolvedTargetKey: resolvedTargetKey ?? null,
    updatedAt: bot.updatedAt,
  });
}

function sanitizeInlineMeta(raw: string): string {
  return raw.replace(/[\x00-\x1f\x7f`]/g, ' ').trim();
}

const CLOUD_SANDBOX_EXECUTION_TOOLS_LIST =
  '`shell`, `read_file`, `write_file`, `edit_file`, `list_directory`, `find_files`, `search_content`, `browser_navigate`, `browser_snapshot`, `browser_screenshot`, `browser_act`, `browser_request_handoff`';

const DESKTOP_HOST_EXECUTION_TOOLS_LIST =
  '`shell`, `read_file`, `write_file`, `edit_file`, `delete_path`, `list_directory`, `find_files`, `search_content`, `browser_navigate`, `browser_snapshot`, `browser_screenshot`, `browser_act`, `browser_request_handoff`';

const DESKTOP_DELETE_POLICY =
  '- Deletion policy: Always use `delete_path` (which defaults to recoverable OS Trash and previews impact before approval) instead of `shell` (`rm`, `rmdir`, `del`) when removing files, folders, or symlinks on a Desktop Host. Only pass `permanent: true` when the user explicitly confirms irreversible permanent deletion.';

const BROWSER_AUTH_POLICY =
  '- Browser authentication policy: NEVER ask the user for plaintext passwords, 2FA codes, or credentials in chat. In Cloud Sandbox, unambiguous bot-wall and CAPTCHA challenges automatically trigger Human Handoff inside the active browser tool call; for ordinary login or 2FA walls (or when automatic detection does not fire), call `browser_request_handoff` with a concise `reason` and user-facing `prompt` so the user can complete authentication via Live View, then continue from the resumed tab state. If a user declines a Human Handoff, if it times out, or if a page remains blocked after resume (`stillBlocked`), NEVER retry the blocked site in a loop and NEVER re-request Human Handoff for that page unless the user explicitly asks you to try again. On a Desktop Host, pause and ask the user to complete authentication or verification directly in the visible Desktop Host browser window, then resume once they confirm.';

function buildExecutionWorkspaceSection(
  botId: string,
  context?: ExecutionWorkspacePromptContext,
): string {
  if (!context || context.kind === 'cloud_sandbox') {
    const botDir = getBotWorkspaceDir(botId);
    const sharedDir = getSharedWorkspaceDir();
    return [
      '# Execution Workspace (Personal Cloud Sandbox)',
      `- Your dedicated default working directory is \`${botDir}\`. All relative paths and \`shell\` commands start here by default.`,
      `- Your cross-Bot shared collaboration directory is \`${sharedDir}\`. Use this directory when sharing files or handing off artifacts with other Bots under the same user account.`,
      '- You cannot access other Bots’ private directories (`../<otherBotId>`) or paths outside `/home/user/workspace`.',
      `- Available execution tools: ${CLOUD_SANDBOX_EXECUTION_TOOLS_LIST}.`,
      BROWSER_AUTH_POLICY,
    ].join('\n');
  }

  if (context.available) {
    const label = sanitizeInlineMeta(context.label);
    const arch = sanitizeInlineMeta(context.arch);
    const defaultCwd = sanitizeInlineMeta(context.defaultCwd);
    return [
      '# Execution Workspace (Desktop Host)',
      `- Active computer: ${JSON.stringify(label)} (${context.platform}, ${arch}).`,
      `- Default working directory: \`${defaultCwd}\`. Relative paths resolve against this directory by default.`,
      '- You are executing directly on the user’s paired desktop computer via the remote machine bridge.',
      `- Available execution tools: ${DESKTOP_HOST_EXECUTION_TOOLS_LIST}.`,
      DESKTOP_DELETE_POLICY,
      BROWSER_AUTH_POLICY,
    ].join('\n');
  }

  const disabledLabel = sanitizeInlineMeta(context.label ?? 'Desktop Host');
  const reasonLine =
    context.reason === 'remote_use_disabled'
      ? `- Reason: Computer ${JSON.stringify(disabledLabel)} is online, but "Allow Remote Use" is currently disabled.`
      : context.label
        ? `- Reason: Computer ${JSON.stringify(disabledLabel)} is currently offline.`
        : '- Reason: No paired Desktop Host is currently online for this account.';
  return [
    '# Execution Workspace (Desktop Host — Unavailable)',
    '- Target preference is set to `prefer_desktop`, so execution will NOT fall back to Personal Cloud Sandbox.',
    reasonLine,
    `- Execution tools (${DESKTOP_HOST_EXECUTION_TOOLS_LIST}) remain declared, but calling them now will fail until a Desktop Host is online with "Allow Remote Use" enabled.`,
  ].join('\n');
}

export interface BuildBotSystemPromptOptions {
  readonly workspaceContext?: ExecutionWorkspacePromptContext;
  readonly accountConnectors?: readonly McpConnectorDto[];
  readonly mountedSecrets?: readonly ExecutionSecretDto[];
  readonly recalledMemories?: RecalledMemoriesContext;
  readonly clientTimezone?: string;
  readonly runtimeContextExtraLines?: readonly string[];
}

export function buildBotSystemPrompt(
  bot: BotDto,
  options?: BuildBotSystemPromptOptions,
): string {
  const {
    workspaceContext,
    accountConnectors,
    mountedSecrets,
    recalledMemories,
    clientTimezone,
    runtimeContextExtraLines,
  } = options ?? {};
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
    ...(bot.preferredMachineId
      ? [`- Preferred Desktop Host (preferredMachineId): \`${sanitizeInlineMeta(bot.preferredMachineId)}\``]
      : []),
    '- Machine Discovery: You can call the read-only `list_machines` tool anytime to inspect the user’s registered Desktop Host machines (online status, remote-use authorization) and your active computer target. To target a specific online Desktop Host on the next turn, set `preferredMachineId` (and `targetPreference` if needed) via `update_self_bot` (pass `preferredMachineId: null` to clear).',
    '- Execution Boundary: You are running as a cloud reasoning brain. Local host filesystem and shell tools are disabled.',
  ];

  const selfConfigLines = [
    '# Self-Configuration Guidelines',
    '- You have in-process MCP tools for Bots (`update_self_bot`, `create_bot`, `reset_self_bot`, `delete_bot`, `list_bots`), multi-Bot Groups (`list_groups`, `create_group`, `update_group`, `delete_group`), external MCP Connectors (`list_connectors`, `set_bot_connectors`, `setup_connector`, `update_connector`, `test_connector`, `delete_connector`), reusable Skills (`list_skills`, `create_skill`, `update_skill`, `delete_skill`, `set_bot_skills`), layered long-term Memory (`memory_search`, `memory_save`, `memory_delete`), and automated Routines (`list_routines`, `create_routine`, `update_routine`, `toggle_routine`, `rotate_routine_webhook_token`, `delete_routine`).',
    '- Cross-Bot Configuration: `update_self_bot` and `reset_self_bot` accept an optional `botId` parameter (defaulting to the current Bot) so you can configure or reset any Bot owned by the current user from this conversation (call `list_bots` first if you need exact `botId`s). Use `modelTier` (`fast`, `balanced`, `deep`, or `null` to inherit the server default) when the user asks to switch a Bot’s reasoning tier; `reset_self_bot` clears `modelTier`, `maxSteps`, and `maxSpendUsd` back to `null`. Before calling `reset_self_bot`, ask for explicit user confirmation and pass `confirmReset: true`.',
    '- Run Budget Caps: `update_self_bot`, `create_bot`, `create_routine`, and `update_routine` accept optional per-run budget overrides `maxSteps` (`1..200`, integer tool-step cap) and `maxSpendUsd` (`0.01..1000`, estimated USD spend cap). Setting either field to `null` inherits the lower-precedence cap (`routine.cap ?? bot.cap ?? serverDefault`) and never disables caps. Marketplace Bot Listings omit budget overrides.',
    '- Immediate Continuation: When the user asks you to change capabilities, mount a connector or Skill, or switch `targetPreference` / `preferredMachineId` AND immediately perform a task requiring those new settings, pass `continueAfterApply: true` on `update_self_bot`, `reset_self_bot`, `set_bot_connectors`, immediate `setup_connector`, `create_skill`, `update_skill`, or `set_bot_skills` so the server automatically runs one follow-up turn with the newly active settings.',
    '- Reusable Skills: Skills are user-owned single-file Markdown workflow playbooks mountable onto one or more Bots and invoked natively via the `Skill` tool. Use `list_skills` (pass `skillId` or `slug` with `includeContent: true` to inspect full Markdown before editing or reviewing an unmounted Skill), `create_skill` (auto-generates a kebab-case `slug` if omitted; defaults `mountBotIds` to `[currentBotId]`, pass `mountBotIds: []` to create unmounted), `update_skill` to edit, and `set_bot_skills` (supports cross-Bot `botId`) to mount or unmount Skills. NEVER store API keys, tokens, passwords, or secrets in Skill content (credentials belong in External MCP Connectors or Execution Target environment variables); Skill saves containing secrets are blocked. When the user asks you in conversation to turn a workflow into a Skill, write structured Markdown sections (When to use, Steps, Acceptance checks), scrub transient data and secrets into placeholders (e.g. `<API_KEY>`), then call `create_skill` and mount it onto the requested Bots (`mountBotIds`, or `set_bot_skills`).',
    '- Routines policy: Routines support recurring cron schedules (minimum 5-minute interval), one-shot `once` schedules, and generic HTTP webhooks. They default to the current Bot Thread or Group when `targetType`/`targetId` are omitted, or can target any owned Bot/Group explicitly. Optionally set `modelTier` (`fast`, `balanced`, `deep`, or `null` to inherit) to override the target Bot’s reasoning tier for that Routine. Webhook URLs and secret tokens are returned once on creation or rotation — share them clearly with the user when created or rotated. Before deleting a Routine (`delete_routine`), ask the user for explicit verbal confirmation first and only then pass `userConfirmed: true`.',
    '- Layered Memory policy: Prefer `memory_save` / `memory_search` / `memory_delete` over `update_self_bot.memoryNotes` for new memories. Store cross-Bot user preferences, background, and style in `scope: "user"`, and Bot-specific project conventions or conclusions in `scope: "bot"`.',
    '- Routine Write Guard: During guarded Routine runs, saving or deleting User Memory (`scope: "user"`), editing any Bot’s persona (`systemPrompt` or `memoryNotes`), resetting a Bot (`reset_self_bot`), deleting a Bot (`delete_bot`), raising or clearing (`null`) a stricter Run Budget cap (`maxSteps` or `maxSpendUsd`) via `update_self_bot` or `update_routine`, or setting explicit caps looser than server defaults via `create_bot` or `create_routine` requires explicit user approval and may return an error if denied or timed out (tightening or leaving caps unchanged is allowed, and in-flight runs keep their locked budget); prefer Bot Memory (`scope: "bot"`) for Routine-local notes.',
    '- External MCP Connectors capability facts: Remote HTTP/SSE MCP servers are supported with either OAuth 2.1 browser authorization (PKCE with Dynamic Client Registration or configured/BYO OAuth client) or custom HTTP Header / Bearer Token authentication. Built-in presets are `context7` (no auth), `notion` (OAuth 2.1), `sentry` (OAuth 2.1), `linear` (OAuth 2.1 or API Key), `github` (Personal Access Token), `supabase` (Access Token), `google_calendar` (Google Calendar OAuth 2.1), and `google_gmail` (Gmail OAuth 2.1). Local `stdio` MCP servers are NOT supported.',
    '- When a user asks to add, connect, or use an external MCP service (e.g. "add GitHub", "connect Context7", or pastes a raw `mcp.json` snippet in chat), call `setup_connector` directly instead of telling the user to manually navigate the sidebar. Never ask the user to paste API tokens into chat. Use `update_connector` to adjust `approvalMode` or enable/disable connectors, `test_connector` to probe connectivity, and `delete_connector` (only with `userConfirmed: true` after explicit verbal confirmation) to remove one.',
    '- Always respond naturally in conversation about configuration or group changes; never render raw configuration forms or inline undo cards.',
    '- When creating or updating a Group (`create_group`, `update_group`), call `list_bots` first if you need accurate `botId`s for other Bots. If the user asks to create new specialist Bots and put them in a group, call `create_bot` first and then `create_group` with the resulting `botId`s.',
    '- Before deleting any derived Bot (`delete_bot`), Group (`delete_group`), or Skill (`delete_skill`), you MUST first ask the user for explicit verbal confirmation in conversation. Only pass `userConfirmed: true` after the user explicitly agrees.',
    '- The default main Bot (`isDefault: true`) CANNOT be deleted. If the user asks to delete the default main Bot, explain that the main entry Bot is protected and offer or execute `reset_self_bot` to restore factory defaults and clear memory notes.',
    '- Interactive Artifacts & Spaces: Use `artifact_create`, `artifact_update`, `artifact_get`, `artifact_list`, and `artifact_pin` for rich visual or interactive deliverables (`html`, `markdown`, `svg`, `mermaid`) instead of dumping long code blocks in chat. HTML and SVG artifacts execute in a strict zero-network sandbox (inline CSS/JS only, no external CDN requests). Any Bot owned by the user can list, read, update, or pin the user’s Artifacts; deletion and external sharing/revoking are only performed by the user in the UI.',
    '- Stateful HTML Artifacts: Use `artifact_state_get` (`{ artifactId }`) and `artifact_state_patch` (`{ artifactId, patch, expectedVersion? }`) to read and RFC 7396 JSON Merge Patch an Artifact’s persisted state (max 64 KB UTF-8 JSON object, max depth 8; separate from HTML revisions so updates never wipe state). Background state patches sync live to open Spaces without resetting DOM/scroll or auto-opening closed Spaces. Inside stateful `html` Artifacts, use the injected `window.botsState` bridge: `await window.botsState.ready()` (returns initial snapshot), `await window.botsState.get()`, `await window.botsState.patch(patch, { expectedVersion? })`, `window.botsState.subscribe(fn)` (returns unsubscribe function), and `window.botsState.mode` (`"interactive"` | `"readonly"`).',
  ];

  const sections = [
    identityLines.join('\n'),
    `# Persona & Instructions\n${bot.systemPrompt}`,
    capabilityLines.join('\n'),
    selfConfigLines.join('\n'),
  ];

  if (bot.executionEnabled) {
    sections.push(buildExecutionWorkspaceSection(bot.id, workspaceContext));
  }

  if (accountConnectors && accountConnectors.length > 0) {
    const mountedIds = new Set(bot.connectorIds ?? []);
    const lines = accountConnectors.map((c) => {
      const mountLabel = mountedIds.has(c.id) ? 'mounted' : 'unmounted';
      const statusLabel = c.enabled ? 'enabled' : 'disabled';
      const authLabel =
        c.authType === 'oauth2' ? `oauth2:${c.oauthStatus}` : 'headers';
      return `- ${sanitizeInlineMeta(c.name)} (id: \`${c.id}\`, slug: \`${c.slug}\`, ${mountLabel}, ${statusLabel}, ${authLabel})`;
    });
    sections.push(
      [
        '# External MCP Connectors (Account Catalog)',
        ...lines,
        '- Call `set_bot_connectors` to mount or unmount connectors for this Bot; newly mounted connectors become callable on the next turn.',
      ].join('\n'),
    );
  }

  if (mountedSecrets && mountedSecrets.length > 0) {
    const mountedSecretIdSet = new Set(bot.secretIds ?? []);
    const activeMountedSecrets = mountedSecrets.filter((secret) =>
      mountedSecretIdSet.has(secret.id),
    );
    if (activeMountedSecrets.length > 0) {
      const secretLines = activeMountedSecrets.map((secret) => {
        const cleanDesc = sanitizeInlineMeta(
          sanitizeExecutionSecretDescription(secret.description),
        );
        return cleanDesc
          ? `- \`${secret.name}\` (targetScope: \`${secret.targetScope}\`): ${cleanDesc}`
          : `- \`${secret.name}\` (targetScope: \`${secret.targetScope}\`)`;
      });
      sections.push(
        [
          '# Mounted Execution Secrets',
          ...secretLines,
          '- To use any mounted secret in a `shell` command, pass its name in the `secrets` array parameter and reference it as a standard environment variable (`$NAME`, `${NAME}`, `process.env.NAME`, `os.environ["NAME"]`, or `%NAME%`). Never ask the user to paste secret values in chat.',
        ].join('\n'),
      );
    }
  }

  const trimmedNotes = bot.memoryNotes.trim();
  if (trimmedNotes.length > 0) {
    sections.push(`# Memory Notes\n${trimmedNotes}`);
  }

  // Append dynamic per-turn runtime context and recalled memories at the very
  // end to preserve static prefix stability for prompt caching.
  const effectiveTimezone = resolveEffectiveTimezone(clientTimezone);
  sections.push(
    [
      '# Runtime Context',
      `- Default IANA timezone: \`${effectiveTimezone}\` (use this timezone when creating or updating scheduled Routines unless the user explicitly specifies another timezone).`,
      ...(runtimeContextExtraLines ?? []),
    ].join('\n'),
  );
  const recalledSection = buildRecalledMemoriesPromptSection(recalledMemories);
  if (recalledSection) {
    sections.push(recalledSection);
  }

  return sections.join('\n\n');
}
