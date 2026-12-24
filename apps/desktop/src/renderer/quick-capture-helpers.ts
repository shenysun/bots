import type {
  BotDto,
  DesktopClipboardImageErrorReason,
  DesktopScreenCaptureErrorReason,
  GroupDto,
} from '@bots/protocol';

const LAST_TARGET_STORAGE_PREFIX = 'bots:quick-capture:last-target:';

export type CaptureTarget =
  | {
      readonly kind: 'bot';
      readonly id: string;
      readonly name: string;
      readonly bot: BotDto;
    }
  | {
      readonly kind: 'group';
      readonly id: string;
      readonly name: string;
      readonly group: GroupDto;
      readonly members: readonly BotDto[];
    };

export function readPersistedTarget(userId: string): string | null {
  try {
    return window.localStorage.getItem(`${LAST_TARGET_STORAGE_PREFIX}${userId}`);
  } catch {
    return null;
  }
}

export function writePersistedTarget(userId: string, targetId: string): void {
  try {
    window.localStorage.setItem(`${LAST_TARGET_STORAGE_PREFIX}${userId}`, targetId);
  } catch {
    // Ignore storage quota or restricted context errors.
  }
}

export function base64ToPngFile(base64: string, filename: string): File {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new File([bytes], filename, { type: 'image/png' });
}

export function createPreviewUrl(file: File, base64Fallback?: string): string | null {
  if (typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function') {
    return URL.createObjectURL(file);
  }
  return base64Fallback ? `data:image/png;base64,${base64Fallback}` : null;
}

export function revokePreviewUrl(url: string | null): void {
  if (
    url?.startsWith('blob:') &&
    typeof URL !== 'undefined' &&
    typeof URL.revokeObjectURL === 'function'
  ) {
    URL.revokeObjectURL(url);
  }
}

export function buildCaptureTargets(
  bots: readonly BotDto[],
  groups: readonly GroupDto[],
): CaptureTarget[] {
  const botById = new Map(bots.map((bot) => [bot.id, bot]));
  const botTargets: CaptureTarget[] = bots.map((bot) => ({
    kind: 'bot',
    id: bot.id,
    name: bot.name,
    bot,
  }));
  const groupTargets: CaptureTarget[] = groups.map((group) => ({
    kind: 'group',
    id: group.id,
    name: group.name,
    group,
    members: group.memberBotIds
      .map((id) => botById.get(id))
      .filter((b): b is BotDto => Boolean(b)),
  }));
  return [...botTargets, ...groupTargets];
}

export function formatClipboardError(reason: DesktopClipboardImageErrorReason): string {
  if (reason === 'empty') return '剪贴板中没有图片';
  if (reason === 'too-large') return '剪贴板图片过大，无法附加';
  return '暂时无法读取剪贴板图片';
}

export function formatScreenCaptureError(reason: DesktopScreenCaptureErrorReason): string {
  if (reason === 'permission-denied') return '缺少屏幕录制权限，请在系统设置中授权';
  if (reason === 'too-large') return '截图体积过大，无法附加';
  return '暂时无法截取屏幕';
}
