import { computed, ref } from 'vue';

export type ThemeMode = 'light' | 'dark' | 'system';
export type ResolvedTheme = 'light' | 'dark';
export type GlassVariant = 'warm-jade' | 'crystal' | 'mercury';

const MODE_STORAGE_KEY = 'bots.ui.theme-mode';
const VARIANT_STORAGE_KEY = 'bots.ui.glass-variant';

const VALID_MODES: readonly ThemeMode[] = ['light', 'dark', 'system'];
const VALID_VARIANTS: readonly GlassVariant[] = ['warm-jade', 'crystal', 'mercury'];

const modeState = ref<ThemeMode>('light');
const variantState = ref<GlassVariant>('warm-jade');
const systemPrefersDark = ref(false);
let initialized = false;

function isValidMode(value: unknown): value is ThemeMode {
  return typeof value === 'string' && (VALID_MODES as readonly string[]).includes(value);
}

function isValidVariant(value: unknown): value is GlassVariant {
  return typeof value === 'string' && (VALID_VARIANTS as readonly string[]).includes(value);
}

function readStorage(key: string): string | null {
  if (typeof window === 'undefined') return null;
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeStorage(key: string, value: string): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(key, value);
  } catch {
    // Ignore storage quota or private-mode restrictions
  }
}

function resolveTheme(mode: ThemeMode, prefersDark: boolean): ResolvedTheme {
  if (mode === 'system') return prefersDark ? 'dark' : 'light';
  return mode;
}

function applyToDocument(resolved: ResolvedTheme, variant: GlassVariant): void {
  if (typeof document === 'undefined') return;
  const root = document.documentElement;
  root.classList.toggle('dark', resolved === 'dark');
  root.dataset.theme = resolved;
  root.dataset.variant = variant;
}

function ensureInitialized(): void {
  if (initialized) return;
  initialized = true;

  const storedMode = readStorage(MODE_STORAGE_KEY);
  const storedVariant = readStorage(VARIANT_STORAGE_KEY);

  if (isValidMode(storedMode)) {
    modeState.value = storedMode;
  }
  if (isValidVariant(storedVariant)) {
    variantState.value = storedVariant;
  }

  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    const media = window.matchMedia('(prefers-color-scheme: dark)');
    systemPrefersDark.value = media.matches;
    media.addEventListener?.('change', (event) => {
      systemPrefersDark.value = event.matches;
      applyToDocument(resolveTheme(modeState.value, systemPrefersDark.value), variantState.value);
    });
  }

  applyToDocument(resolveTheme(modeState.value, systemPrefersDark.value), variantState.value);
}

export function useTheme() {
  ensureInitialized();

  const resolvedTheme = computed<ResolvedTheme>(() =>
    resolveTheme(modeState.value, systemPrefersDark.value)
  );

  function setMode(nextMode: ThemeMode): void {
    if (!isValidMode(nextMode)) return;
    modeState.value = nextMode;
    writeStorage(MODE_STORAGE_KEY, nextMode);
    applyToDocument(resolveTheme(nextMode, systemPrefersDark.value), variantState.value);
  }

  function setVariant(nextVariant: GlassVariant): void {
    if (!isValidVariant(nextVariant)) return;
    variantState.value = nextVariant;
    writeStorage(VARIANT_STORAGE_KEY, nextVariant);
    applyToDocument(resolveTheme(modeState.value, systemPrefersDark.value), nextVariant);
  }

  function toggleTheme(): void {
    setMode(resolvedTheme.value === 'dark' ? 'light' : 'dark');
  }

  return {
    mode: computed(() => modeState.value),
    variant: computed(() => variantState.value),
    resolvedTheme,
    setMode,
    setVariant,
    toggleTheme,
  };
}
