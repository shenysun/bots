import type { ActiveSessionRun, WsConnectionStatus } from '@bots/client-core';

export type BotVisualState =
  | 'idle'
  | 'thinking'
  | 'working'
  | 'awaiting_approval'
  | 'done'
  | 'error';

export type BotShape = 'orb' | 'squircle' | 'drop' | 'crystal' | 'pill';

export interface BotAppearance {
  readonly shape: BotShape;
  readonly colorA: string;
  readonly colorB: string;
  readonly glow: string;
}

const SHAPES: readonly BotShape[] = ['orb', 'squircle', 'drop', 'crystal', 'pill'];

/**
 * Curated Warm-Jade-harmonious orb palettes with crisp contrast in both light & dark modes.
 */
const PALETTES: readonly { readonly colorA: string; readonly colorB: string; readonly glow: string }[] = [
  { colorA: '#E89B73', colorB: '#B85D3B', glow: 'rgba(184, 93, 59, 0.38)' },   // Terracotta Amber
  { colorA: '#5EEAD4', colorB: '#0F766E', glow: 'rgba(15, 118, 110, 0.34)' },  // Celadon Jade
  { colorA: '#93C5FD', colorB: '#2563EB', glow: 'rgba(37, 99, 235, 0.34)' },   // Glacier Azure
  { colorA: '#FCD34D', colorB: '#D97706', glow: 'rgba(217, 119, 6, 0.36)' },   // Honey Citrine
  { colorA: '#C4B5FD', colorB: '#6D28D9', glow: 'rgba(109, 40, 217, 0.34)' },  // Wisteria Quartz
  { colorA: '#FDA4AF', colorB: '#BE123C', glow: 'rgba(190, 18, 60, 0.34)' },   // Camellia Rose
  { colorA: '#86EFAC', colorB: '#15803D', glow: 'rgba(21, 128, 61, 0.34)' },   // Bamboo Moss
  { colorA: '#CBD5E1', colorB: '#475569', glow: 'rgba(71, 85, 105, 0.32)' },   // Silver Slate
];

const STATE_PRIORITY: Readonly<Record<BotVisualState, number>> = {
  awaiting_approval: 5,
  working: 4,
  thinking: 3,
  error: 2,
  done: 1,
  idle: 0,
};

function hashString(input: string): number {
  let hash = 2166136261;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

export function resolveBotAppearance(botId: string): BotAppearance {
  const hash = hashString(botId || 'default');
  const shape = SHAPES[hash % SHAPES.length] ?? 'orb';
  const palette = PALETTES[(hash >>> 3) % PALETTES.length] ?? PALETTES[0]!;
  return {
    shape,
    colorA: palette.colorA,
    colorB: palette.colorB,
    glow: palette.glow,
  };
}

export function resolveRunVisualState(
  activeRun: ActiveSessionRun | undefined,
  chatError: string | null | undefined,
  recentlyCompleted = false,
): BotVisualState {
  if (activeRun) {
    if (activeRun.toolCalls.some((tc) => tc.status === 'awaiting_approval')) {
      return 'awaiting_approval';
    }
    if (
      activeRun.toolCalls.some((tc) => tc.status === 'running') ||
      activeRun.subagents.some((task) => task.status === 'running') ||
      activeRun.status === 'streaming'
    ) {
      return 'working';
    }
    return 'thinking';
  }
  if (chatError) {
    return 'error';
  }
  if (recentlyCompleted) {
    return 'done';
  }
  return 'idle';
}

export function resolveHighestVisualState(
  states: readonly BotVisualState[],
): BotVisualState {
  let highest: BotVisualState = 'idle';
  for (const candidate of states) {
    if (STATE_PRIORITY[candidate] > STATE_PRIORITY[highest]) {
      highest = candidate;
    }
  }
  return highest;
}

export function formatBotStateLabel(state: BotVisualState): string {
  switch (state) {
    case 'awaiting_approval':
      return '待审批';
    case 'working':
      return '执行中';
    case 'thinking':
      return '思考中';
    case 'done':
      return '已完成';
    case 'error':
      return '异常';
    default:
      return '在线待命';
  }
}

export function formatWsStatusLabel(status: WsConnectionStatus): string {
  switch (status) {
    case 'connected':
      return '已连接';
    case 'connecting':
      return '连接中';
    case 'reconnecting':
      return '重连中';
    default:
      return '未连接';
  }
}

export function buildSessionVisualStates(input: {
  sessionIds: readonly string[];
  activeRunBySessionId: Readonly<Record<string, ActiveSessionRun | undefined>>;
  chatErrorBySessionId: Readonly<Record<string, string | null | undefined>>;
  actionErrorBySessionId?: Readonly<Record<string, { readonly message: string } | undefined>>;
  doneBySessionId: Readonly<Record<string, boolean | undefined>>;
}): Readonly<Record<string, BotVisualState>> {
  const result: Record<string, BotVisualState> = {};
  for (const id of input.sessionIds) {
    result[id] = resolveRunVisualState(
      input.activeRunBySessionId[id],
      input.actionErrorBySessionId?.[id]?.message ?? input.chatErrorBySessionId[id],
      Boolean(input.doneBySessionId[id]),
    );
  }
  return result;
}

export function buildActiveBotIdBySessionId(
  activeRunBySessionId: Readonly<Record<string, ActiveSessionRun | undefined>>,
): Readonly<Record<string, string | undefined>> {
  const result: Record<string, string | undefined> = {};
  for (const [sessionId, run] of Object.entries(activeRunBySessionId)) {
    if (run) {
      result[sessionId] = run.botId;
    }
  }
  return result;
}
