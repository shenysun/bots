<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import {
  MAX_SKILLS_PER_BOT,
  SkillSecretBlockedDetailsSchema,
  type BotDto,
  type SkillDto,
  type SkillSafetyFinding,
  type SkillsCreateParams,
  type SkillsDraftFromSessionParams,
  type SkillsDraftFromSessionResult,
} from '@bots/protocol';
import { useDialogFocusTrap } from '../composables/useDialogFocusTrap.js';
import MarkdownContent from './MarkdownContent.vue';

const props = withDefaults(
  defineProps<{
    open: boolean;
    sessionId: string;
    bots: readonly BotDto[];
    /** Thread: `[activeBot.id]`; Group: its member Bots. Archived Bots are dropped. */
    defaultMountBotIds: readonly string[];
    draft: (params: SkillsDraftFromSessionParams) => Promise<SkillsDraftFromSessionResult>;
    create: (params: SkillsCreateParams) => Promise<SkillDto>;
  }>(),
  {},
);

const emit = defineEmits<{
  close: [];
  created: [skill: SkillDto];
}>();

const dialogRef = ref<HTMLElement | null>(null);
const isLoading = ref(false);
const isSaving = ref(false);
const loadError = ref<string | null>(null);
const saveError = ref<string | null>(null);
const saveFindings = ref<readonly SkillSafetyFinding[]>([]);
const focusHint = ref('');
const name = ref('');
const slug = ref('');
const description = ref('');
const content = ref('');
const mode = ref<'edit' | 'preview'>('edit');
const redactions = ref<readonly SkillSafetyFinding[]>([]);
const warnings = ref<readonly SkillSafetyFinding[]>([]);
const hasDraft = ref(false);
const selectedBotIds = ref<string[]>([]);
let requestSeq = 0;

const isOpen = computed(() => props.open);
const closeDisabled = computed(() => isSaving.value);

useDialogFocusTrap({
  containerRef: dialogRef,
  isOpen,
  onClose: () => emit('close'),
  closeDisabled,
});

const mountableBots = computed(() => props.bots.filter((b) => !b.archivedAt));

function isFull(bot: BotDto): boolean {
  return (bot.skillIds?.length ?? 0) >= MAX_SKILLS_PER_BOT;
}

const canSave = computed(
  () =>
    hasDraft.value &&
    !isLoading.value &&
    !isSaving.value &&
    name.value.trim().length > 0 &&
    content.value.trim().length > 0,
);

function summarize(findings: readonly SkillSafetyFinding[]): string {
  return findings.map((f) => `${f.hint} ×${f.count}`).join('、');
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

async function load(): Promise<void> {
  const seq = ++requestSeq;
  isLoading.value = true;
  loadError.value = null;
  const hint = focusHint.value.trim();
  try {
    const result = await props.draft({
      sessionId: props.sessionId,
      ...(hint ? { focusHint: hint } : {}),
    });
    if (seq !== requestSeq) return;
    name.value = result.draft.name;
    slug.value = result.draft.slug;
    description.value = result.draft.description;
    content.value = result.draft.content;
    redactions.value = result.redactions;
    warnings.value = result.warnings;
    hasDraft.value = true;
  } catch (err) {
    if (seq !== requestSeq) return;
    loadError.value = errorMessage(err);
  } finally {
    if (seq === requestSeq) isLoading.value = false;
  }
}

function reset(): void {
  requestSeq += 1;
  isLoading.value = false;
  isSaving.value = false;
  loadError.value = null;
  saveError.value = null;
  saveFindings.value = [];
  focusHint.value = '';
  name.value = '';
  slug.value = '';
  description.value = '';
  content.value = '';
  mode.value = 'edit';
  redactions.value = [];
  warnings.value = [];
  hasDraft.value = false;
  const mountable = new Set(mountableBots.value.filter((b) => !isFull(b)).map((b) => b.id));
  selectedBotIds.value = props.defaultMountBotIds.filter((id) => mountable.has(id));
}

watch(
  () => props.open,
  (open) => {
    if (open) {
      reset();
      void load();
    } else {
      requestSeq += 1;
    }
  },
  { immediate: true },
);

async function save(): Promise<void> {
  if (!canSave.value) return;
  isSaving.value = true;
  saveError.value = null;
  saveFindings.value = [];
  try {
    const skill = await props.create({
      name: name.value.trim(),
      ...(slug.value.trim() ? { slug: slug.value.trim() } : {}),
      description: description.value,
      content: content.value,
      mountBotIds: [...selectedBotIds.value],
    });
    emit('created', skill);
    emit('close');
  } catch (err) {
    saveError.value = errorMessage(err);
    const parsed = SkillSecretBlockedDetailsSchema.safeParse(
      (err as { details?: unknown } | null)?.details,
    );
    saveFindings.value = parsed.success ? parsed.data.findings : [];
  } finally {
    isSaving.value = false;
  }
}

const inputClass =
  'w-full rounded-lg border border-hairline bg-transparent px-3 py-2 text-sm text-ink focus:outline-none focus:ring-2 focus:ring-accent/40';
</script>

<template>
  <Teleport to="body">
    <Transition name="bots-modal">
      <div
        v-if="props.open"
        data-testid="skill-workshop-backdrop"
        class="fixed inset-0 z-[60] flex items-center justify-center p-4 bg-black/40 backdrop-blur-xs"
        @click.self="!isSaving && emit('close')"
      >
        <div
          ref="dialogRef"
          role="dialog"
          aria-modal="true"
          aria-label="从对话生成技能"
          tabindex="-1"
          data-testid="skill-workshop-modal"
          class="bots-modal-panel liquid-glass-strong rounded-modal w-full max-w-[720px] max-h-[88dvh] flex flex-col overflow-hidden text-ink shadow-glass-lg focus:outline-none"
        >
          <div class="flex items-center justify-between gap-3 px-5 py-4 border-b border-hairline shrink-0">
            <h2 class="font-editorial text-lg tracking-tight">从对话生成技能</h2>
            <button
              type="button"
              data-testid="skill-workshop-close"
              aria-label="关闭"
              :disabled="isSaving"
              class="w-11 h-11 md:w-8 md:h-8 rounded-pill inline-flex items-center justify-center text-ink-secondary hover:bg-[var(--glass-item-hover)] disabled:opacity-40"
              @click="emit('close')"
            >
              ✕
            </button>
          </div>

          <div class="flex-1 min-h-0 overflow-y-auto px-5 py-4 space-y-4">
            <div class="flex items-center gap-2">
              <input
                v-model="focusHint"
                data-testid="skill-workshop-focus-hint"
                aria-label="关注点（可选）"
                placeholder="关注点（可选），例如：只提炼部署流程"
                maxlength="200"
                :disabled="isSaving"
                :class="inputClass"
              />
              <button
                type="button"
                data-testid="skill-workshop-regenerate"
                :disabled="isSaving"
                class="shrink-0 rounded-pill px-3 py-2 text-xs border border-hairline hover:bg-[var(--glass-item-hover)] disabled:opacity-40"
                @click="load"
              >
                重新生成
              </button>
            </div>

            <p
              v-if="isLoading"
              data-testid="skill-workshop-loading"
              role="status"
              class="text-sm text-ink-secondary"
            >
              正在根据对话生成技能草稿…
            </p>

            <div
              v-if="loadError"
              data-testid="skill-workshop-load-error"
              role="alert"
              class="rounded-lg bg-red-500/10 px-3 py-2 text-sm text-red-600 flex items-center justify-between gap-3"
            >
              <span>{{ loadError }}</span>
              <button
                type="button"
                data-testid="skill-workshop-retry"
                class="shrink-0 rounded-pill px-3 py-1 text-xs border border-red-500/40"
                @click="load"
              >
                重试
              </button>
            </div>

            <template v-if="hasDraft">
              <p
                v-if="redactions.length > 0"
                data-testid="skill-workshop-redactions"
                class="rounded-lg bg-accent-soft px-3 py-2 text-xs text-ink-secondary"
              >
                已自动脱敏敏感信息：{{ summarize(redactions) }}
              </p>
              <p
                v-if="warnings.length > 0"
                data-testid="skill-workshop-warnings"
                class="rounded-lg bg-amber-500/10 px-3 py-2 text-xs text-amber-700"
              >
                可能包含个人信息，请保存前检查：{{ summarize(warnings) }}
              </p>

              <div class="grid gap-3 md:grid-cols-2">
                <label class="space-y-1 text-xs text-ink-secondary">
                  名称
                  <input v-model="name" data-testid="skill-workshop-name" :class="inputClass" />
                </label>
                <label class="space-y-1 text-xs text-ink-secondary">
                  Slug
                  <input v-model="slug" data-testid="skill-workshop-slug" :class="[inputClass, 'font-mono']" />
                </label>
              </div>
              <label class="block space-y-1 text-xs text-ink-secondary">
                描述
                <input v-model="description" data-testid="skill-workshop-description" :class="inputClass" />
              </label>

              <div class="space-y-1">
                <div class="flex items-center justify-between">
                  <span class="text-xs text-ink-secondary">内容（Markdown）</span>
                  <div class="flex gap-1" role="group" aria-label="内容视图">
                    <button
                      type="button"
                      data-testid="skill-workshop-tab-edit"
                      :aria-pressed="mode === 'edit'"
                      class="rounded-pill px-3 py-1 text-xs"
                      :class="mode === 'edit' ? 'bg-accent-soft text-accent' : 'text-ink-secondary'"
                      @click="mode = 'edit'"
                    >
                      编辑
                    </button>
                    <button
                      type="button"
                      data-testid="skill-workshop-tab-preview"
                      :aria-pressed="mode === 'preview'"
                      class="rounded-pill px-3 py-1 text-xs"
                      :class="mode === 'preview' ? 'bg-accent-soft text-accent' : 'text-ink-secondary'"
                      @click="mode = 'preview'"
                    >
                      预览
                    </button>
                  </div>
                </div>
                <textarea
                  v-if="mode === 'edit'"
                  v-model="content"
                  data-testid="skill-workshop-content"
                  aria-label="技能内容"
                  rows="12"
                  :class="[inputClass, 'font-mono']"
                />
                <div
                  v-else
                  data-testid="skill-workshop-preview"
                  class="rounded-lg border border-hairline px-3 py-2 text-sm max-h-[320px] overflow-y-auto"
                >
                  <MarkdownContent :content="content" />
                </div>
              </div>

              <fieldset class="space-y-1.5">
                <legend class="text-xs text-ink-secondary">
                  挂载到 Bot
                  <span data-testid="skill-workshop-selected-count">已选 {{ selectedBotIds.length }} 个 Bot</span>
                </legend>
                <label
                  v-for="bot in mountableBots"
                  :key="bot.id"
                  class="flex items-center gap-2 text-sm"
                  :class="isFull(bot) ? 'opacity-50' : ''"
                >
                  <input
                    v-model="selectedBotIds"
                    type="checkbox"
                    :value="bot.id"
                    :data-testid="`skill-workshop-bot-${bot.id}`"
                    :disabled="isFull(bot) || isSaving"
                  />
                  <span>{{ bot.name }}</span>
                  <span class="text-[11px] text-ink-muted">
                    {{ bot.skillIds?.length ?? 0 }}/{{ MAX_SKILLS_PER_BOT }}
                  </span>
                </label>
              </fieldset>
            </template>

            <div
              v-if="saveError"
              data-testid="skill-workshop-save-error"
              role="alert"
              class="rounded-lg bg-red-500/10 px-3 py-2 text-sm text-red-600 space-y-1"
            >
              <p>{{ saveError }}</p>
              <ul v-if="saveFindings.length > 0" class="list-disc pl-4 text-xs">
                <li v-for="(f, i) in saveFindings" :key="i">{{ f.hint }} ×{{ f.count }}</li>
              </ul>
            </div>
          </div>

          <div class="flex justify-end gap-2 px-5 py-3 border-t border-hairline shrink-0">
            <button
              type="button"
              :disabled="isSaving"
              class="rounded-pill px-4 py-2 text-sm text-ink-secondary hover:bg-[var(--glass-item-hover)] disabled:opacity-40"
              @click="emit('close')"
            >
              取消
            </button>
            <button
              type="button"
              data-testid="skill-workshop-save"
              :disabled="!canSave"
              class="rounded-pill px-4 py-2 text-sm bg-accent text-white disabled:opacity-40"
              @click="save"
            >
              {{ isSaving ? '保存中…' : '保存技能' }}
            </button>
          </div>
        </div>
      </div>
    </Transition>
  </Teleport>
</template>
