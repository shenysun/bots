<script setup lang="ts">
import { computed, inject, ref } from 'vue';
import { DESKTOP_HOST_MODE_KEY } from '../composables/useDesktopHostMode.js';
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

const desktopHostMode = inject(DESKTOP_HOST_MODE_KEY, null);
const isRemoteOnly = computed(() => desktopHostMode?.mode.value === 'remote_only');
const isHostModeBusy = computed(() => Boolean(desktopHostMode?.busy.value));
const isAuthActionDisabled = computed(() => props.isLoading || isHostModeBusy.value);
const displayError = computed(
  () => localError.value || desktopHostMode?.error.value || props.error,
);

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

function handleToggleRemoteOnly(): void {
  if (!desktopHostMode || desktopHostMode.busy.value) {
    return;
  }
  void desktopHostMode.setMode(
    isRemoteOnly.value ? 'desktop_host' : 'remote_only',
  );
}

function handleSubmit(): void {
  if (isAuthActionDisabled.value) {
    return;
  }
  localError.value = null;
  emit('clearError');

  const trimmedEmail = email.value.trim();
  if (!trimmedEmail || !trimmedEmail.includes('@')) {
    localError.value = '请输入有效的邮箱地址。';
    return;
  }
  if (mode.value === 'register' && password.value.length < 8) {
    localError.value = '密码长度至少需要 8 位字符。';
    return;
  }
  if (mode.value === 'login' && password.value.length === 0) {
    localError.value = '请输入密码。';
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
          你的个人云端 Bots 与持久协作工作台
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
            登录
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
            注册账号
          </button>
        </div>

        <!-- Error Banner -->
        <div
          v-if="displayError"
          data-testid="auth-error"
          role="alert"
          aria-live="assertive"
          class="rounded-control bg-danger-soft px-3.5 py-2.5 text-xs text-danger-foreground ring-1 ring-inset ring-danger/25"
        >
          {{ displayError }}
        </div>

        <!-- Form (novalidate unifies validation feedback in the glass alert banner) -->
        <form class="space-y-4" novalidate @submit.prevent="handleSubmit">
          <div v-if="mode === 'register'" class="space-y-1.5">
            <label
              for="auth-display-name"
              class="block text-xs font-medium text-ink-secondary"
            >
              昵称（可选）
            </label>
            <input
              id="auth-display-name"
              v-model="displayName"
              data-testid="display-name-input"
              type="text"
              autocomplete="name"
              placeholder="例如：林澈"
              class="w-full rounded-control bg-ink/[0.04] ring-1 ring-inset ring-hairline px-3.5 py-2.5 text-sm text-ink placeholder:text-ink-muted focus:outline-none focus:bg-[image:var(--glass-item-active)] focus:ring-accent/50 transition-all duration-200 ease-liquid"
            />
          </div>

          <div class="space-y-1.5">
            <label
              for="auth-email"
              class="block text-xs font-medium text-ink-secondary"
            >
              邮箱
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
              密码
            </label>
            <input
              id="auth-password"
              v-model="password"
              data-testid="password-input"
              type="password"
              :autocomplete="mode === 'login' ? 'current-password' : 'new-password'"
              required
              :placeholder="mode === 'register' ? '至少 8 位字符' : '请输入密码'"
              class="w-full rounded-control bg-ink/[0.04] ring-1 ring-inset ring-hairline px-3.5 py-2.5 text-sm text-ink placeholder:text-ink-muted focus:outline-none focus:bg-[image:var(--glass-item-active)] focus:ring-accent/50 transition-all duration-200 ease-liquid"
            />
          </div>

          <div
            v-if="desktopHostMode"
            data-testid="auth-remote-only-card"
            class="rounded-control border border-hairline bg-ink/[0.03] px-3.5 py-3 space-y-1.5"
          >
            <div class="flex items-center justify-between gap-3">
              <span class="text-xs font-medium text-ink">
                仅远程控制（不将本机注册为桌面宿主）
              </span>
              <button
                type="button"
                role="switch"
                :aria-checked="isRemoteOnly"
                aria-label="仅远程控制（不将本机注册为桌面宿主）"
                data-testid="auth-remote-only-toggle"
                :disabled="isHostModeBusy"
                class="relative inline-flex h-6 w-10 shrink-0 cursor-pointer rounded-pill border-2 border-transparent transition-colors duration-200 ease-liquid disabled:opacity-50 disabled:cursor-not-allowed"
                :class="isRemoteOnly ? 'bg-accent' : 'bg-ink/20'"
                @click="handleToggleRemoteOnly"
              >
                <span
                  class="pointer-events-none inline-block h-5 w-5 transform rounded-pill bg-white shadow-xs transition-transform duration-200 ease-out-expo"
                  :class="isRemoteOnly ? 'translate-x-4' : 'translate-x-0'"
                />
              </button>
            </div>
            <p class="text-[11px] leading-relaxed text-ink-secondary">
              {{
                isHostModeBusy
                  ? '正在保存本机运行模式…'
                  : '开启后仅访问云端与其他在线桌面宿主，不连接本机机器桥，也不暴露本地执行能力。'
              }}
            </p>
          </div>

          <button
            type="submit"
            data-testid="auth-submit-btn"
            :disabled="isAuthActionDisabled"
            class="w-full rounded-pill bg-accent text-accent-foreground font-medium text-sm py-2.5 shadow-glass-sm hover:opacity-90 disabled:opacity-50 disabled:cursor-not-allowed transition-all duration-200 ease-liquid active:scale-[0.985]"
          >
            {{
              props.isLoading
                ? '连接中…'
                : mode === 'login'
                  ? '登录'
                  : '创建账号并进入'
            }}
          </button>
        </form>

        <!-- Dev Quick Login -->
        <div v-if="props.devLoginEnabled" class="pt-3 border-t border-hairline">
          <button
            type="button"
            data-testid="dev-login-btn"
            :disabled="isAuthActionDisabled"
            class="w-full rounded-pill border border-hairline bg-ink/[0.035] py-2 text-xs font-medium text-ink-secondary hover:bg-[var(--glass-item-hover)] hover:text-ink disabled:opacity-50 disabled:cursor-not-allowed transition-colors duration-200 ease-liquid"
            @click="!isAuthActionDisabled && emit('devLogin')"
          >
            开发者快捷登录 (dev@bots.local)
          </button>
        </div>
      </div>
    </div>
  </div>
</template>
