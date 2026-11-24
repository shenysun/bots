<script setup lang="ts">
import { ref } from 'vue';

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
    class="min-h-dvh w-full bg-zinc-950 text-zinc-100 flex items-center justify-center px-4 py-8 pt-[max(2rem,env(safe-area-inset-top))] pb-[max(2rem,env(safe-area-inset-bottom))]"
  >
    <div class="w-full max-w-sm space-y-8">
      <!-- Brand Header -->
      <div class="text-center space-y-2">
        <div
          class="mx-auto w-11 h-11 rounded-2xl bg-zinc-900 border border-white/10 flex items-center justify-center shadow-lg shadow-black/40"
        >
          <span class="text-lg font-semibold tracking-tight text-white">B</span>
        </div>
        <h1 class="text-2xl font-semibold tracking-tight text-white">Bots</h1>
        <p class="text-sm text-zinc-400">
          Your personal cloud Bots &amp; persistent workspace
        </p>
      </div>

      <!-- Card -->
      <div
        class="rounded-2xl bg-zinc-900/70 border border-white/10 p-6 shadow-2xl shadow-black/50 backdrop-blur-sm space-y-5"
      >
        <!-- Mode Switcher -->
        <div
          class="grid grid-cols-2 rounded-xl bg-zinc-950/80 p-1 border border-white/5"
        >
          <button
            type="button"
            data-testid="mode-login-btn"
            class="rounded-lg py-1.5 text-sm font-medium transition-colors"
            :class="
              mode === 'login'
                ? 'bg-zinc-800 text-white shadow-sm'
                : 'text-zinc-400 hover:text-zinc-200'
            "
            @click="switchMode('login')"
          >
            Sign In
          </button>
          <button
            type="button"
            data-testid="mode-register-btn"
            class="rounded-lg py-1.5 text-sm font-medium transition-colors"
            :class="
              mode === 'register'
                ? 'bg-zinc-800 text-white shadow-sm'
                : 'text-zinc-400 hover:text-zinc-200'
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
          class="rounded-xl border border-red-500/30 bg-red-500/10 px-3.5 py-2.5 text-xs text-red-300"
        >
          {{ localError || props.error }}
        </div>

        <!-- Form -->
        <form class="space-y-4" @submit.prevent="handleSubmit">
          <div v-if="mode === 'register'" class="space-y-1.5">
            <label
              for="auth-display-name"
              class="block text-xs font-medium text-zinc-400"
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
              class="w-full rounded-xl bg-zinc-950/80 border border-white/10 px-3.5 py-2.5 text-sm text-white placeholder-zinc-500 focus:outline-none focus:border-zinc-400 transition-colors"
            />
          </div>

          <div class="space-y-1.5">
            <label
              for="auth-email"
              class="block text-xs font-medium text-zinc-400"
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
              class="w-full rounded-xl bg-zinc-950/80 border border-white/10 px-3.5 py-2.5 text-sm text-white placeholder-zinc-500 focus:outline-none focus:border-zinc-400 transition-colors"
            />
          </div>

          <div class="space-y-1.5">
            <label
              for="auth-password"
              class="block text-xs font-medium text-zinc-400"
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
              class="w-full rounded-xl bg-zinc-950/80 border border-white/10 px-3.5 py-2.5 text-sm text-white placeholder-zinc-500 focus:outline-none focus:border-zinc-400 transition-colors"
            />
          </div>

          <button
            type="submit"
            data-testid="auth-submit-btn"
            :disabled="props.isLoading"
            class="w-full rounded-xl bg-white text-zinc-950 font-medium text-sm py-2.5 hover:bg-zinc-200 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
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
        <div v-if="props.devLoginEnabled" class="pt-2 border-t border-white/10">
          <button
            type="button"
            data-testid="dev-login-btn"
            :disabled="props.isLoading"
            class="w-full rounded-xl border border-white/10 bg-zinc-950/60 py-2 text-xs font-medium text-zinc-300 hover:bg-zinc-800/80 hover:text-white disabled:opacity-50 transition-colors"
            @click="emit('devLogin')"
          >
            Quick Dev Login (dev@bots.local)
          </button>
        </div>
      </div>
    </div>
  </div>
</template>
