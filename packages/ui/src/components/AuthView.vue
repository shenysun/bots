<script setup lang="ts">
import { ref } from 'vue';
import { useTheme } from '../composables/useTheme.js';

const props = defineProps<{
  isLoading: boolean;
  error: string | null;
  devLoginEnabled: boolean;
}>();

const emit = defineEmits<{
  login: [payload: { email: string; password: string }];
  register: [payload: { email: string; password: string; displayName?: string }];
  devLogin: [];
  clearError: [];
}>();

useTheme();

const mode = ref<'login' | 'register'>('login');
const email = ref('');
const password = ref('');
const displayName = ref('');
const localError = ref<string | null>(null);

function switchMode(next: 'login' | 'register'): void {
  mode.value = next;
  localError.value = null;
  emit('clearError');
}

function handleSubmit(): void {
  localError.value = null;
  emit('clearError');

  const trimmedEmail = email.value.trim();
  if (!trimmedEmail || !trimmedEmail.includes('@')) {
    localError.value = 'Please enter a valid email address.';
    return;
  }
  if (mode.value === 'register' && password.value.length < 8) {
    localError.value = 'Password must be at least 8 characters.';
    return;
  }
  if (mode.value === 'login' && password.value.length === 0) {
    localError.value = 'Please enter your password.';
    return;
  }

  if (mode.value === 'login') {
    emit('login', { email: trimmedEmail, password: password.value });
  } else {
    const trimmedName = displayName.value.trim();
    emit('register', {
      email: trimmedEmail,
      password: password.value,
      ...(trimmedName ? { displayName: trimmedName } : {}),
    });
  }
}
</script>

<template>
  <div
    class="relative min-h-dvh w-full overflow-hidden bg-canvas text-ink flex items-center justify-center px-4 py-8 pt-[max(2rem,env(safe-area-inset-top))] pb-[max(2rem,env(safe-area-inset-bottom))]"
  >
    <!-- Ambient Warm Jade Orbs -->
    <div class="ambient-backdrop" aria-hidden="true">
      <div class="ambient-orb ambient-orb-1" />
      <div class="ambient-orb ambient-orb-2" />
      <div class="ambient-orb ambient-orb-3" />
    </div>

    <div class="relative z-10 w-full max-w-[400px] space-y-7">
      <!-- Editorial Brand Header -->
      <div class="text-center space-y-2.5">
        <div
          class="liquid-glass-strong mx-auto w-12 h-12 rounded-card flex items-center justify-center"
        >
          <span class="text-lg font-semibold tracking-tight text-accent">B</span>
        </div>
        <h1 class="font-editorial text-[32px] leading-tight tracking-tight text-ink">
          Bots
        </h1>
        <p class="text-sm text-ink-secondary">
          Your personal cloud Bots &amp; persistent workspace
        </p>
      </div>

      <!-- Liquid Glass Auth Card -->
      <div class="liquid-glass-strong rounded-modal p-6 space-y-5">
        <!-- Mode Switcher -->
        <div
          class="grid grid-cols-2 rounded-control bg-ink/[0.045] p-1 ring-1 ring-inset ring-hairline"
        >
          <button
            type="button"
            data-testid="mode-login-btn"
            class="rounded-lg py-1.5 text-sm font-medium transition-all duration-200 ease-liquid"
            :class="
              mode === 'login'
                ? 'bg-[image:var(--glass-item-active)] text-ink shadow-glass-sm'
                : 'text-ink-secondary hover:text-ink'
            "
            @click="switchMode('login')"
          >
            Sign In
          </button>
          <button
            type="button"
            data-testid="mode-register-btn"
            class="rounded-lg py-1.5 text-sm font-medium transition-all duration-200 ease-liquid"
            :class="
              mode === 'register'
                ? 'bg-[image:var(--glass-item-active)] text-ink shadow-glass-sm'
                : 'text-ink-secondary hover:text-ink'
            "
            @click="switchMode('register')"
          >
            Create Account
          </button>
        </div>

        <!-- Error Banner -->
        <div
          v-if="localError || props.error"
          data-testid="auth-error"
          role="alert"
          class="rounded-control bg-danger-soft px-3.5 py-2.5 text-xs text-danger-foreground ring-1 ring-inset ring-danger/25"
        >
          {{ localError || props.error }}
        </div>

        <!-- Form -->
        <form class="space-y-4" @submit.prevent="handleSubmit">
          <div v-if="mode === 'register'" class="space-y-1.5">
            <label
              for="auth-display-name"
              class="block text-xs font-medium text-ink-secondary"
            >
              Display Name (optional)
            </label>
            <input
              id="auth-display-name"
              v-model="displayName"
              data-testid="display-name-input"
              type="text"
              autocomplete="name"
              placeholder="Alice"
              class="w-full rounded-control bg-ink/[0.04] ring-1 ring-inset ring-hairline px-3.5 py-2.5 text-sm text-ink placeholder:text-ink-muted focus:outline-none focus:bg-[image:var(--glass-item-active)] focus:ring-accent/50 transition-all duration-200 ease-liquid"
            />
          </div>

          <div class="space-y-1.5">
            <label
              for="auth-email"
              class="block text-xs font-medium text-ink-secondary"
            >
              Email
            </label>
            <input
              id="auth-email"
              v-model="email"
              data-testid="email-input"
              type="email"
              autocomplete="email"
              required
              placeholder="you@example.com"
              class="w-full rounded-control bg-ink/[0.04] ring-1 ring-inset ring-hairline px-3.5 py-2.5 text-sm text-ink placeholder:text-ink-muted focus:outline-none focus:bg-[image:var(--glass-item-active)] focus:ring-accent/50 transition-all duration-200 ease-liquid"
            />
          </div>

          <div class="space-y-1.5">
            <label
              for="auth-password"
              class="block text-xs font-medium text-ink-secondary"
            >
              Password
            </label>
            <input
              id="auth-password"
              v-model="password"
              data-testid="password-input"
              type="password"
              :autocomplete="mode === 'login' ? 'current-password' : 'new-password'"
              required
              placeholder="••••••••"
              class="w-full rounded-control bg-ink/[0.04] ring-1 ring-inset ring-hairline px-3.5 py-2.5 text-sm text-ink placeholder:text-ink-muted focus:outline-none focus:bg-[image:var(--glass-item-active)] focus:ring-accent/50 transition-all duration-200 ease-liquid"
            />
          </div>

          <button
            type="submit"
            data-testid="auth-submit-btn"
            :disabled="props.isLoading"
            class="w-full rounded-pill bg-accent text-accent-foreground font-medium text-sm py-2.5 shadow-glass-sm hover:opacity-90 disabled:opacity-50 disabled:cursor-not-allowed transition-all duration-200 ease-liquid active:scale-[0.985]"
          >
            {{
              props.isLoading
                ? 'Connecting...'
                : mode === 'login'
                  ? 'Sign In'
                  : 'Create Account & Start'
            }}
          </button>
        </form>

        <!-- Dev Quick Login -->
        <div v-if="props.devLoginEnabled" class="pt-3 border-t border-hairline">
          <button
            type="button"
            data-testid="dev-login-btn"
            :disabled="props.isLoading"
            class="w-full rounded-pill border border-hairline bg-ink/[0.035] py-2 text-xs font-medium text-ink-secondary hover:bg-[var(--glass-item-hover)] hover:text-ink disabled:opacity-50 transition-colors duration-200 ease-liquid"
            @click="emit('devLogin')"
          >
            Quick Dev Login (dev@bots.local)
          </button>
        </div>
      </div>
    </div>
  </div>
</template>
