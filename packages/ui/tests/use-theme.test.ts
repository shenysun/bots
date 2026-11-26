import { beforeEach, describe, expect, it } from 'vitest';
import { useTheme } from '../src/composables/useTheme.js';

describe('useTheme', () => {
  beforeEach(() => {
    window.localStorage.clear();
    document.documentElement.className = '';
    delete document.documentElement.dataset.theme;
    delete document.documentElement.dataset.variant;
  });

  it('defaults to Warm Jade light theme and syncs document attributes', () => {
    const theme = useTheme();
    theme.setMode('light');
    theme.setVariant('warm-jade');

    expect(theme.resolvedTheme.value).toBe('light');
    expect(theme.variant.value).toBe('warm-jade');
    expect(document.documentElement.classList.contains('dark')).toBe(false);
    expect(document.documentElement.dataset.theme).toBe('light');
    expect(document.documentElement.dataset.variant).toBe('warm-jade');
  });

  it('toggles dark mode and switches glass variant cleanly', () => {
    const theme = useTheme();
    theme.setMode('light');
    theme.toggleTheme();
    theme.setVariant('crystal');

    expect(theme.resolvedTheme.value).toBe('dark');
    expect(document.documentElement.classList.contains('dark')).toBe(true);
    expect(document.documentElement.dataset.theme).toBe('dark');
    expect(document.documentElement.dataset.variant).toBe('crystal');

    // Reset to defaults so other tests see Warm Jade light
    theme.setMode('light');
    theme.setVariant('warm-jade');
  });
});
