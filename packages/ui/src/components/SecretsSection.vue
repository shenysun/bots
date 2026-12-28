<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import {
  EXECUTION_SECRET_DESCRIPTION_MAX_CHARS,
  ExecutionSecretNameSchema,
  ExecutionSecretValueSchema,
  type BotDto,
  type ExecutionSecretDto,
  type ExecutionSecretTargetScope,
} from '@bots/protocol';
import type { SecretsUiControl } from '../composables/useSecretActions.js';
import {
  EXECUTION_SECRET_VISIBILITY_NOTICE,
  SECRET_TARGET_SCOPE_LABELS,
  formatSecretTargetScope,
} from '../utils/activityFormat.js';

const props = withDefaults(
  defineProps<{
    secrets?: readonly ExecutionSecretDto[];
    bots?: readonly BotDto[];
    secretsUi?: SecretsUiControl;
  }>(),
  {
    secrets: () => [],
    bots: () => [],
    secretsUi: undefined,
  },
);

const TARGET_SCOPE_OPTIONS: readonly {
  readonly value: ExecutionSecretTargetScope;
  readonly label: string;
}[] = [
  { value: 'both', label: SECRET_TARGET_SCOPE_LABELS.both },
  { value: 'cloud_sandbox', label: SECRET_TARGET_SCOPE_LABELS.cloud_sandbox },
  { value: 'desktop_host', label: SECRET_TARGET_SCOPE_LABELS.desktop_host },
];

const formMode = ref<'closed' | 'create' | 'edit'>('closed');
const editingSecretId = ref<string | null>(null);
const formName = ref('');
const formValue = ref('');
const formDescription = ref('');
const formTargetScope = ref<ExecutionSecretTargetScope>('both');
const formSubmitting = ref(false);
const localError = ref<string | null>(null);
const confirmingDeleteId = ref<string | null>(null);
const localBusyBotIds = ref<Readonly<Record<string, boolean>>>({});

const effectiveBusyBotIds = computed<Readonly<Record<string, boolean>>>(() => ({
  ...localBusyBotIds.value,
  ...(props.secretsUi?.busyBotIds ?? {}),
}));

const displayError = computed(
  () => localError.value || props.secretsUi?.error || null,
);

const mountedBotsBySecretId = computed(() => {
  const map = new Map<string, BotDto[]>();
  for (const secret of props.secrets) {
    map.set(
      secret.id,
      props.bots.filter((bot) => bot.secretIds.includes(secret.id)),
    );
  }
  return map;
});

watch(
  () => props.secrets,
  (secrets) => {
    if (
      confirmingDeleteId.value &&
      !secrets.some((s) => s.id === confirmingDeleteId.value)
    ) {
      confirmingDeleteId.value = null;
    }
    if (
      editingSecretId.value &&
      !secrets.some((s) => s.id === editingSecretId.value)
    ) {
      closeForm();
    }
  },
);

function closeForm(): void {
  formMode.value = 'closed';
  editingSecretId.value = null;
  formName.value = '';
  formValue.value = '';
  formDescription.value = '';
  formTargetScope.value = 'both';
  localError.value = null;
}

function openCreateForm(): void {
  confirmingDeleteId.value = null;
  localError.value = null;
  editingSecretId.value = null;
  formName.value = '';
  formValue.value = '';
  formDescription.value = '';
  formTargetScope.value = 'both';
  formMode.value = 'create';
}

function openEditForm(secret: ExecutionSecretDto): void {
  confirmingDeleteId.value = null;
  localError.value = null;
  editingSecretId.value = secret.id;
  formName.value = secret.name;
  formValue.value = '';
  formDescription.value = secret.description;
  formTargetScope.value = secret.targetScope;
  formMode.value = 'edit';
}

async function handleSubmit(): Promise<void> {
  if (formSubmitting.value || !props.secretsUi) return;
  localError.value = null;

  const trimmedName = formName.value.trim();
  const nameResult = ExecutionSecretNameSchema.safeParse(trimmedName);
  if (!nameResult.success) {
    localError.value =
      nameResult.error.issues[0]?.message ?? '密钥名称格式无效';
    return;
  }

  const trimmedDesc = formDescription.value.trim();
  if (trimmedDesc.length > EXECUTION_SECRET_DESCRIPTION_MAX_CHARS) {
    localError.value = `说明最多 ${EXECUTION_SECRET_DESCRIPTION_MAX_CHARS} 个字符`;
    return;
  }

  if (formMode.value === 'create') {
    const valResult = ExecutionSecretValueSchema.safeParse(formValue.value);
    if (!valResult.success) {
      localError.value =
        valResult.error.issues[0]?.message ?? '密钥值不符合要求';
      return;
    }
    formSubmitting.value = true;
    try {
      const ok = await props.secretsUi.createSecret({
        name: nameResult.data,
        value: valResult.data,
        ...(trimmedDesc ? { description: trimmedDesc } : {}),
        targetScope: formTargetScope.value,
      });
      if (ok) {
        closeForm();
      }
    } finally {
      formSubmitting.value = false;
    }
    return;
  }

  if (formMode.value === 'edit' && editingSecretId.value) {
    let rotatedValue: string | undefined;
    if (formValue.value.length > 0) {
      const valResult = ExecutionSecretValueSchema.safeParse(formValue.value);
      if (!valResult.success) {
        localError.value =
          valResult.error.issues[0]?.message ?? '新密钥值不符合要求';
        return;
      }
      rotatedValue = valResult.data;
    }
    formSubmitting.value = true;
    try {
      const ok = await props.secretsUi.updateSecret({
        secretId: editingSecretId.value,
        name: nameResult.data,
        ...(rotatedValue !== undefined ? { value: rotatedValue } : {}),
        description: trimmedDesc,
        targetScope: formTargetScope.value,
      });
      if (ok) {
        closeForm();
      }
    } finally {
      formSubmitting.value = false;
    }
  }
}

async function handleConfirmDelete(secretId: string): Promise<void> {
  if (!props.secretsUi) return;
  localError.value = null;
  confirmingDeleteId.value = null;
  await props.secretsUi.deleteSecret(secretId);
}

async function handleToggleBotMount(
  secretId: string,
  botId: string,
): Promise<void> {
  if (!props.secretsUi || effectiveBusyBotIds.value[botId]) return;
  const bot = props.bots.find((b) => b.id === botId);
  if (!bot) return;
  const nextSecretIds = bot.secretIds.includes(secretId)
    ? bot.secretIds.filter((id) => id !== secretId)
    : [...bot.secretIds, secretId];

  localError.value = null;
  localBusyBotIds.value = { ...localBusyBotIds.value, [botId]: true };
  try {
    await props.secretsUi.setBotSecrets(botId, nextSecretIds);
  } catch (err) {
    localError.value =
      err instanceof Error ? err.message : '更新 Bot 密钥挂载失败，请重试';
  } finally {
    const { [botId]: _removed, ...rest } = localBusyBotIds.value;
    localBusyBotIds.value = rest;
  }
}
</script>

<template>
  <section class="space-y-2.5" data-testid="account-secrets-section">
    <div class="flex items-center justify-between gap-2">
      <div class="flex items-center gap-1.5">
        <span class="text-[11px] font-medium uppercase tracking-wider text-ink-muted">
          执行密钥
        </span>
        <span
          v-if="props.secrets.length > 0"
          data-testid="account-secrets-count"
          class="rounded-pill bg-ink/[0.05] px-2 py-0.5 text-[10px] font-medium text-ink-secondary tabular-nums"
        >
          {{ props.secrets.length }}
        </span>
      </div>
      <button
        v-if="formMode === 'closed'"
        type="button"
        data-testid="secrets-add-btn"
        class="rounded-pill bg-accent-soft px-2.5 py-1 text-[11px] font-medium text-accent hover:opacity-90 transition-opacity"
        @click="openCreateForm"
      >
        + 添加密钥
      </button>
    </div>

    <div
      data-testid="secrets-visibility-notice"
      role="note"
      class="rounded-item border border-hairline bg-ink/[0.03] px-3 py-2 text-[11px] leading-relaxed text-ink-secondary"
    >
      {{ EXECUTION_SECRET_VISIBILITY_NOTICE }}
    </div>

    <div
      v-if="displayError"
      data-testid="account-secrets-error"
      role="alert"
      aria-live="assertive"
      class="rounded-item bg-danger-soft px-3 py-2 text-xs text-danger-foreground ring-1 ring-inset ring-danger/25"
    >
      {{ displayError }}
    </div>

    <form
      v-if="formMode !== 'closed'"
      data-testid="secret-form"
      class="rounded-item border border-accent/30 bg-code p-3 space-y-2.5"
      @submit.prevent="void handleSubmit()"
    >
      <div class="text-xs font-medium text-ink">
        {{ formMode === 'create' ? '新增执行密钥' : '编辑 / 轮换执行密钥' }}
      </div>

      <div class="space-y-1">
        <label class="block text-[11px] text-ink-secondary" for="secret-name-input">
          环境变量名称
        </label>
        <input
          id="secret-name-input"
          v-model="formName"
          type="text"
          data-testid="secret-form-name"
          placeholder="例如 GITHUB_TOKEN"
          autocomplete="off"
          spellcheck="false"
          class="w-full rounded-control border border-hairline bg-panel px-2.5 py-1.5 text-xs font-mono text-ink placeholder:text-ink-muted focus:border-accent focus:outline-none"
        />
      </div>

      <div class="space-y-1">
        <label class="block text-[11px] text-ink-secondary" for="secret-value-input">
          {{ formMode === 'create' ? '密钥值（仅写不回显）' : '新密钥值（留空保持不变）' }}
        </label>
        <input
          id="secret-value-input"
          v-model="formValue"
          type="password"
          data-testid="secret-form-value"
          :placeholder="
            formMode === 'create'
              ? '输入密钥值（至少 4 位，保存后不可查看）'
              : '留空则保持原值；填入新值将立即轮换'
          "
          autocomplete="new-password"
          class="w-full rounded-control border border-hairline bg-panel px-2.5 py-1.5 text-xs font-mono text-ink placeholder:text-ink-muted focus:border-accent focus:outline-none"
        />
      </div>

      <div class="space-y-1">
        <label class="block text-[11px] text-ink-secondary" for="secret-scope-select">
          允许运行环境
        </label>
        <select
          id="secret-scope-select"
          v-model="formTargetScope"
          data-testid="secret-form-scope"
          class="w-full rounded-control border border-hairline bg-panel px-2.5 py-1.5 text-xs text-ink focus:border-accent focus:outline-none"
        >
          <option
            v-for="opt in TARGET_SCOPE_OPTIONS"
            :key="opt.value"
            :value="opt.value"
          >
            {{ opt.label }}
          </option>
        </select>
      </div>

      <div class="space-y-1">
        <label class="block text-[11px] text-ink-secondary" for="secret-desc-input">
          用途说明（可选，对已挂载 Bot 可见）
        </label>
        <input
          id="secret-desc-input"
          v-model="formDescription"
          type="text"
          :maxlength="EXECUTION_SECRET_DESCRIPTION_MAX_CHARS"
          data-testid="secret-form-description"
          placeholder="例如 用于访问内部 API（勿填真实密钥）"
          class="w-full rounded-control border border-hairline bg-panel px-2.5 py-1.5 text-xs text-ink placeholder:text-ink-muted focus:border-accent focus:outline-none"
        />
      </div>

      <div class="flex items-center justify-end gap-1.5 pt-1">
        <button
          type="button"
          data-testid="secret-form-cancel"
          class="min-h-[32px] md:min-h-0 rounded-pill px-2.5 py-1 text-[11px] text-ink-secondary hover:bg-ink/[0.06] transition-colors"
          @click="closeForm"
        >
          取消
        </button>
        <button
          type="submit"
          :disabled="formSubmitting"
          data-testid="secret-form-submit"
          class="min-h-[32px] md:min-h-0 rounded-pill bg-accent px-3 py-1 text-[11px] font-medium text-accent-foreground hover:opacity-90 disabled:opacity-45 transition-opacity"
        >
          {{ formSubmitting ? '保存中…' : formMode === 'create' ? '保存密钥' : '保存更改' }}
        </button>
      </div>
    </form>

    <div
      v-if="props.secrets.length === 0 && formMode === 'closed'"
      data-testid="account-secrets-empty"
      class="rounded-item border border-hairline bg-code p-3 text-xs text-ink-muted italic leading-relaxed"
    >
      暂无执行密钥，点击上方「添加密钥」后可按 Bot 单独挂载。
    </div>

    <ul v-else-if="props.secrets.length > 0" class="space-y-2" data-testid="account-secrets-list">
      <li
        v-for="secret in props.secrets"
        :key="secret.id"
        :data-testid="`secret-card-${secret.id}`"
        class="rounded-item border border-hairline bg-code p-3 space-y-2"
      >
        <div class="flex items-start justify-between gap-2">
          <div class="min-w-0 space-y-1">
            <div class="flex items-center gap-1.5 flex-wrap">
              <span class="text-xs font-mono font-semibold text-ink truncate">
                {{ secret.name }}
              </span>
              <span
                :data-testid="`secret-scope-badge-${secret.id}`"
                class="rounded-pill border border-hairline bg-ink/[0.04] px-1.5 py-0.5 text-[10px] text-ink-secondary shrink-0"
              >
                {{ formatSecretTargetScope(secret.targetScope) }}
              </span>
            </div>
            <p
              v-if="secret.description"
              class="text-[11px] text-ink-secondary leading-relaxed break-words"
            >
              {{ secret.description }}
            </p>
          </div>
          <div class="flex items-center gap-1 shrink-0">
            <button
              type="button"
              :data-testid="`secret-edit-${secret.id}`"
              class="min-h-[30px] md:min-h-0 rounded-pill px-2 py-1 text-[11px] text-ink-secondary hover:bg-[var(--glass-item-hover)] hover:text-ink transition-colors"
              @click="openEditForm(secret)"
            >
              编辑/轮换
            </button>
            <button
              type="button"
              :disabled="Boolean(props.secretsUi?.deletingIds[secret.id])"
              :data-testid="`secret-delete-${secret.id}`"
              class="min-h-[30px] md:min-h-0 rounded-pill px-2 py-1 text-[11px] text-ink-secondary hover:bg-danger-soft hover:text-danger-foreground transition-colors disabled:opacity-40"
              @click="confirmingDeleteId = secret.id"
            >
              {{ props.secretsUi?.deletingIds[secret.id] ? '…' : '删除' }}
            </button>
          </div>
        </div>

        <div
          v-if="confirmingDeleteId === secret.id"
          :data-testid="`secret-delete-confirm-bar-${secret.id}`"
          role="alert"
          class="rounded-item bg-danger-soft/75 px-2.5 py-2 space-y-2 ring-1 ring-inset ring-danger/25"
        >
          <div class="text-[11px] text-danger-foreground leading-relaxed">
            {{
              (mountedBotsBySecretId.get(secret.id)?.length ?? 0) > 0
                ? `确认永久删除「${secret.name}」？密文将立即彻底清除，并从 ${mountedBotsBySecretId.get(secret.id)?.length} 个 Bot 卸载，此操作不可撤销。`
                : `确认永久删除「${secret.name}」？密文将立即彻底清除，此操作不可撤销。`
            }}
          </div>
          <div class="flex items-center justify-end gap-1.5">
            <button
              type="button"
              :data-testid="`secret-delete-cancel-${secret.id}`"
              class="min-h-[30px] md:min-h-0 rounded-pill px-2.5 py-1 text-[11px] text-ink-secondary hover:bg-ink/[0.06] transition-colors"
              @click="confirmingDeleteId = null"
            >
              取消
            </button>
            <button
              type="button"
              :disabled="Boolean(props.secretsUi?.deletingIds[secret.id])"
              :data-testid="`secret-delete-confirm-${secret.id}`"
              class="min-h-[30px] md:min-h-0 rounded-pill bg-danger px-2.5 py-1 text-[11px] font-medium text-white hover:opacity-90 transition-opacity disabled:opacity-40"
              @click="void handleConfirmDelete(secret.id)"
            >
              确认永久删除
            </button>
          </div>
        </div>

        <div
          v-if="props.bots.length > 0"
          :data-testid="`secret-bot-scope-${secret.id}`"
          class="pt-2 border-t border-hairline space-y-1.5"
        >
          <div class="flex items-center justify-between gap-2 text-[11px]">
            <span class="text-ink-muted shrink-0">挂载到 Bot</span>
            <span
              v-if="(mountedBotsBySecretId.get(secret.id)?.length ?? 0) === 0"
              class="text-ink-muted italic"
            >
              未挂载
            </span>
          </div>
          <div class="flex items-center gap-1.5 flex-wrap">
            <button
              v-for="bot in props.bots"
              :key="bot.id"
              type="button"
              :aria-pressed="bot.secretIds.includes(secret.id)"
              :disabled="Boolean(effectiveBusyBotIds[bot.id])"
              :data-testid="`secret-bot-toggle-${secret.id}-${bot.id}`"
              class="rounded-pill px-2 py-0.5 text-[11px] font-medium border transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
              :class="
                bot.secretIds.includes(secret.id)
                  ? 'border-accent/40 bg-accent-soft text-accent'
                  : 'border-hairline bg-panel text-ink-secondary hover:text-ink'
              "
              @click="void handleToggleBotMount(secret.id, bot.id)"
            >
              {{ bot.secretIds.includes(secret.id) ? '✓ ' : '+ ' }}{{ bot.name }}
            </button>
          </div>
        </div>
      </li>
    </ul>
  </section>
</template>
