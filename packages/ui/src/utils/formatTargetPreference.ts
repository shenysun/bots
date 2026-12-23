import type { TargetPreference } from '@bots/protocol';

export function formatTargetPreference(pref: TargetPreference): string {
  switch (pref) {
    case 'auto':
      return '自动选择';
    case 'cloud_only':
      return '仅云端';
    case 'prefer_desktop':
      return '优先桌面';
  }
}
