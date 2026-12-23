<script setup lang="ts">
import { computed, ref, toRef, watch } from 'vue';
import type { InstallListingResult } from '@bots/client-core';
import type {
  BotListingConnectorDeclaration,
  BotListingDetailDto,
  BotListingSummaryDto,
  TargetPreference,
} from '@bots/protocol';
import { useDialogFocusTrap } from '../composables/useDialogFocusTrap.js';

const props = defineProps<{
  open: boolean;
  currentUserId: string;
  listListings?: () => Promise<BotListingSummaryDto[]>;
  getListing?: (listingId: string) => Promise<BotListingDetailDto>;
  installListing?: (listingId: string) => Promise<InstallListingResult>;
  unpublishListing?: (listingId: string) => Promise<void>;
}>();

const emit = defineEmits<{
  close: [];
  openConnectors: [];
}>();

type CatalogTab = 'all' | 'mine';

const dialogRef = ref<HTMLElement | null>(null);
const listings = ref<BotListingSummaryDto[]>([]);
const selectedDetail = ref<BotListingDetailDto | null>(null);
const activeTab = ref<CatalogTab>('all');
const searchQuery = ref('');
const loadingList = ref(false);
const loadingDetail = ref(false);
const installing = ref(false);
const unpublishing = ref(false);
const confirmUnpublish = ref(false);
const error = ref<string | null>(null);
const installedHint = ref<{
  botName: string;
  clonedSkillCount: number;
  connectors: readonly BotListingConnectorDeclaration[];
} | null>(null);

let listSeq = 0;
let detailSeq = 0;

useDialogFocusTrap({
  containerRef: dialogRef,
  isOpen: toRef(props, 'open'),
  onClose: () => {
    if (!installing.value && !unpublishing.value) emit('close');
  },
});

async function fetchCatalog(): Promise<void> {
  if (!props.listListings) return;
  const seq = ++listSeq;
  loadingList.value = true;
  error.value = null;
  try {
    const result = await props.listListings();
    if (seq !== listSeq) return;
    listings.value = result;
  } catch (err) {
    if (seq !== listSeq) return;
    error.value =
      err instanceof Error && err.message ? err.message : '加载市场列表失败，请重试';
  } finally {
    if (seq === listSeq) loadingList.value = false;
  }
}

watch(
  () => props.open,
  (open) => {
    if (open) {
      selectedDetail.value = null;
      confirmUnpublish.value = false;
      installedHint.value = null;
      searchQuery.value = '';
      activeTab.value = 'all';
      void fetchCatalog();
    } else {
      listSeq += 1;
      detailSeq += 1;
    }
  },
  { immediate: true },
);

const filteredListings = computed(() => {
  const q = searchQuery.value.trim().toLowerCase();
  return listings.value.filter((item) => {
    if (activeTab.value === 'mine' && item.authorUserId !== props.currentUserId) {
      return false;
    }
    if (!q) return true;
    return (
      item.name.toLowerCase().includes(q) ||
      item.description.toLowerCase().includes(q) ||
      item.authorDisplayName.toLowerCase().includes(q)
    );
  });
});

const isAuthor = computed(
  () =>
    selectedDetail.value !== null &&
    selectedDetail.value.authorUserId === props.currentUserId,
);

async function openDetail(listingId: string): Promise<void> {
  if (!props.getListing) return;
  const seq = ++detailSeq;
  loadingDetail.value = true;
  confirmUnpublish.value = false;
  installedHint.value = null;
  error.value = null;
  try {
    const detail = await props.getListing(listingId);
    if (seq !== detailSeq) return;
    selectedDetail.value = detail;
  } catch (err) {
    if (seq !== detailSeq) return;
    error.value =
      err instanceof Error && err.message ? err.message : '加载模板详情失败，请重试';
  } finally {
    if (seq === detailSeq) loadingDetail.value = false;
  }
}

function backToCatalog(): void {
  detailSeq += 1;
  selectedDetail.value = null;
  confirmUnpublish.value = false;
  installedHint.value = null;
  error.value = null;
}

async function handleInstall(): Promise<void> {
  if (!selectedDetail.value || !props.installListing || installing.value) return;
  installing.value = true;
  error.value = null;
  try {
    const result = await props.installListing(selectedDetail.value.id);
    if (result.recommendedConnectors.length > 0) {
      installedHint.value = {
        botName: result.bot.name,
        clonedSkillCount: result.clonedSkills.length,
        connectors: result.recommendedConnectors,
      };
    } else {
      emit('close');
    }
  } catch (err) {
    error.value =
      err instanceof Error && err.message ? err.message : '安装模板失败，请重试';
  } finally {
    installing.value = false;
  }
}

async function handleConfirmUnpublish(): Promise<void> {
  if (!selectedDetail.value || !props.unpublishListing || unpublishing.value) return;
  const targetId = selectedDetail.value.id;
  unpublishing.value = true;
  error.value = null;
  try {
    await props.unpublishListing(targetId);
    listings.value = listings.value.filter((item) => item.id !== targetId);
    selectedDetail.value = null;
    confirmUnpublish.value = false;
  } catch (err) {
    error.value =
      err instanceof Error && err.message ? err.message : '下架模板失败，请重试';
  } finally {
    unpublishing.value = false;
  }
}

function formatTargetPreference(pref: TargetPreference): string {
  switch (pref) {
    case 'auto':
      return '自动选择';
    case 'cloud_only':
      return '仅云端';
    case 'prefer_desktop':
      return '优先桌面';
  }
}
</script>

<template>
  <Teleport to="body">
    <Transition name="bots-modal">
      <div
        v-if="props.open"
        data-testid="marketplace-modal-backdrop"
        class="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/40 backdrop-blur-xs"
        @click.self="!installing && !unpublishing && emit('close')"
      >
        <div
          ref="dialogRef"
          role="dialog"
          aria-modal="true"
          aria-label="Bot 市场"
          tabindex="-1"
          data-testid="marketplace-modal"
          class="bots-modal-panel liquid-glass-strong rounded-modal w-full max-w-[740px] max-h-[85dvh] flex flex-col overflow-hidden text-ink shadow-glass-lg focus:outline-none"
        >
          <!-- Header -->
          <div class="flex items-center justify-between gap-3 px-5 py-4 border-b border-hairline shrink-0">
            <div class="flex items-center gap-2.5 min-w-0">
              <button
                v-if="selectedDetail"
                type="button"
                data-testid="marketplace-back-btn"
                aria-label="返回市场列表"
                class="w-8 h-8 rounded-pill inline-flex items-center justify-center text-ink-secondary hover:bg-[var(--glass-item-hover)] hover:text-ink transition-colors shrink-0"
                @click="backToCatalog"
              >
                <svg class="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                  <path stroke-linecap="round" stroke-linejoin="round" d="M15 19l-7-7 7-7" />
                </svg>
              </button>
              <div class="min-w-0">
                <h2 class="font-editorial text-lg tracking-tight text-ink truncate">
                  {{ selectedDetail ? selectedDetail.name : 'Bot 市场' }}
                </h2>
                <p class="text-[11px] text-ink-muted truncate">
                  {{
                    selectedDetail
                      ? `作者：${selectedDetail.authorDisplayName}`
                      : '发现并安装只读 Bot 模板，克隆后独立运行'
                  }}
                </p>
              </div>
            </div>
            <button
              type="button"
              data-testid="close-marketplace-modal-btn"
              aria-label="关闭 Bot 市场"
              class="w-9 h-9 md:w-8 md:h-8 shrink-0 rounded-pill inline-flex items-center justify-center text-ink-secondary hover:bg-[var(--glass-item-hover)] hover:text-ink transition-colors"
              @click="emit('close')"
            >
              <svg class="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                <path stroke-linecap="round" stroke-linejoin="round" d="M6 18L18 6M6 6l12 12" />
              </svg>
            </button>
          </div>

          <!-- Error Banner -->
          <div
            v-if="error"
            role="alert"
            data-testid="marketplace-error"
            class="mx-5 mt-4 rounded-item bg-danger-soft px-3 py-2 text-xs text-danger-foreground ring-1 ring-inset ring-danger/25 shrink-0"
          >
            {{ error }}
          </div>

          <!-- Catalog View -->
          <template v-if="!selectedDetail">
            <div class="px-5 pt-4 pb-3 flex flex-wrap items-center gap-2 border-b border-hairline shrink-0">
              <div class="flex items-center gap-1.5">
                <button
                  type="button"
                  data-testid="marketplace-tab-all"
                  class="rounded-pill px-3 py-1 text-xs font-medium transition-colors"
                  :class="activeTab === 'all' ? 'bg-accent-soft text-accent' : 'text-ink-secondary hover:bg-[var(--glass-item-hover)] hover:text-ink'"
                  @click="activeTab = 'all'"
                >
                  全部
                </button>
                <button
                  type="button"
                  data-testid="marketplace-tab-mine"
                  class="rounded-pill px-3 py-1 text-xs font-medium transition-colors"
                  :class="activeTab === 'mine' ? 'bg-accent-soft text-accent' : 'text-ink-secondary hover:bg-[var(--glass-item-hover)] hover:text-ink'"
                  @click="activeTab = 'mine'"
                >
                  我的发布
                </button>
              </div>
              <input
                v-model="searchQuery"
                type="search"
                data-testid="marketplace-search-input"
                placeholder="搜索名称、简介或作者…"
                aria-label="搜索模板"
                class="flex-1 min-w-[180px] rounded-control bg-ink/[0.045] ring-1 ring-inset ring-hairline px-3 py-1.5 text-xs text-ink placeholder:text-ink-muted focus:outline-none focus:ring-accent/40"
              />
            </div>

            <div class="flex-1 min-h-0 overflow-y-auto px-5 py-4">
              <div
                v-if="loadingList"
                data-testid="marketplace-loading"
                class="py-10 text-center text-xs text-ink-muted"
              >
                正在加载模板目录…
              </div>
              <div
                v-else-if="filteredListings.length === 0"
                data-testid="marketplace-empty"
                class="py-10 text-center text-xs text-ink-muted"
              >
                {{ activeTab === 'mine' ? '你还没有发布过 Bot 模板' : '暂无匹配的模板' }}
              </div>
              <div v-else class="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <button
                  v-for="item in filteredListings"
                  :key="item.id"
                  type="button"
                  data-testid="marketplace-listing-card"
                  :disabled="loadingDetail"
                  class="text-left rounded-item border border-hairline bg-code p-3.5 hover:bg-[var(--glass-item-hover)] transition-colors space-y-2 disabled:opacity-60"
                  @click="openDetail(item.id)"
                >
                  <div class="flex items-start justify-between gap-2">
                    <span class="text-sm font-semibold text-ink truncate">
                      {{ item.name }}
                    </span>
                    <span class="text-[10px] text-ink-muted shrink-0">
                      {{ item.authorDisplayName }}
                    </span>
                  </div>
                  <p class="text-xs text-ink-secondary line-clamp-2 min-h-[2rem]">
                    {{ item.description || '暂无简介' }}
                  </p>
                  <div class="flex flex-wrap gap-1.5 text-[10px] text-ink-muted">
                    <span v-if="item.skillCount > 0" class="rounded-pill bg-ink/[0.06] px-2 py-0.5">
                      {{ item.skillCount }} 技能
                    </span>
                    <span v-if="item.connectorCount > 0" class="rounded-pill bg-ink/[0.06] px-2 py-0.5">
                      {{ item.connectorCount }} 连接器声明
                    </span>
                    <span v-if="item.executionEnabled" class="rounded-pill bg-ok-soft px-2 py-0.5 text-ok-foreground">
                      远程执行
                    </span>
                    <span v-if="item.webSearchEnabled" class="rounded-pill bg-accent-soft px-2 py-0.5 text-accent">
                      联网搜索
                    </span>
                  </div>
                </button>
              </div>
            </div>
          </template>

          <!-- Detail View -->
          <template v-else>
            <div class="flex-1 min-h-0 overflow-y-auto px-5 py-4 space-y-4">
              <!-- Post-install Read-only Connector Hint -->
              <div
                v-if="installedHint"
                data-testid="marketplace-connector-hint"
                class="rounded-item border border-accent/30 bg-accent-soft/50 p-3.5 space-y-2 text-xs"
              >
                <div class="font-medium text-ink">
                  已安装「{{ installedHint.botName }}」并克隆 {{ installedHint.clonedSkillCount }} 个技能。
                </div>
                <p class="text-ink-secondary">
                  该模板声明了 {{ installedHint.connectors.length }} 个外部连接器，未自动创建或挂载，请前往连接器设置自行配置凭据：
                </p>
                <ul class="space-y-1 text-[11px] font-mono text-ink-secondary">
                  <li v-for="c in installedHint.connectors" :key="c.slug">
                    {{ c.name }} ({{ c.transport }} · {{ c.authType }})
                  </li>
                </ul>
                <button
                  type="button"
                  data-testid="marketplace-open-connectors-btn"
                  class="rounded-pill bg-accent text-accent-foreground px-3.5 py-1.5 text-xs font-medium hover:opacity-92 transition-opacity"
                  @click="emit('openConnectors')"
                >
                  前往配置连接器
                </button>
              </div>

              <p v-if="selectedDetail.description" class="text-xs text-ink-secondary leading-relaxed">
                {{ selectedDetail.description }}
              </p>

              <div class="flex flex-wrap gap-1.5">
                <span
                  class="rounded-pill px-2.5 py-0.5 text-[11px] font-medium"
                  :class="selectedDetail.executionEnabled ? 'bg-ok-soft text-ok-foreground' : 'bg-ink/[0.05] text-ink-secondary'"
                >
                  远程执行：{{ selectedDetail.executionEnabled ? '开启' : '关闭' }}
                </span>
                <span
                  class="rounded-pill px-2.5 py-0.5 text-[11px] font-medium"
                  :class="selectedDetail.webSearchEnabled ? 'bg-accent-soft text-accent' : 'bg-ink/[0.05] text-ink-secondary'"
                >
                  联网搜索：{{ selectedDetail.webSearchEnabled ? '开启' : '关闭' }}
                </span>
                <span class="rounded-pill border border-hairline bg-ink/[0.03] px-2.5 py-0.5 text-[11px] font-medium text-ink-secondary">
                  运行环境：{{ formatTargetPreference(selectedDetail.targetPreference) }}
                </span>
              </div>

              <section class="space-y-1.5">
                <div class="text-[11px] font-medium uppercase tracking-wider text-ink-muted">
                  角色指令
                </div>
                <div class="rounded-item border border-hairline bg-code p-3 text-xs text-ink-secondary leading-relaxed whitespace-pre-wrap">
                  {{ selectedDetail.systemPrompt }}
                </div>
              </section>

              <section v-if="selectedDetail.bundledSkills.length > 0" class="space-y-1.5">
                <div class="text-[11px] font-medium uppercase tracking-wider text-ink-muted">
                  随附技能 ({{ selectedDetail.bundledSkills.length }})
                </div>
                <div class="space-y-1.5">
                  <div
                    v-for="skill in selectedDetail.bundledSkills"
                    :key="skill.slug"
                    class="rounded-item border border-hairline bg-code px-3 py-2 text-xs space-y-0.5"
                  >
                    <div class="flex items-center gap-2 flex-wrap">
                      <span class="font-medium text-ink">{{ skill.name }}</span>
                      <span class="font-mono text-[10px] text-ink-muted">{{ skill.slug }}</span>
                    </div>
                    <p v-if="skill.description" class="text-[11px] text-ink-secondary">
                      {{ skill.description }}
                    </p>
                  </div>
                </div>
              </section>

              <section v-if="selectedDetail.connectorDeclarations.length > 0" class="space-y-1.5">
                <div class="text-[11px] font-medium uppercase tracking-wider text-ink-muted">
                  声明的连接器（只读提示）
                </div>
                <div class="space-y-1.5">
                  <div
                    v-for="connector in selectedDetail.connectorDeclarations"
                    :key="connector.slug"
                    class="rounded-item border border-hairline bg-code px-3 py-2 text-xs space-y-0.5"
                  >
                    <div class="flex items-center gap-2 flex-wrap">
                      <span class="font-medium text-ink">{{ connector.name }}</span>
                      <span class="rounded-pill bg-ink/[0.06] px-1.5 py-0.5 text-[10px] text-ink-secondary">
                        {{ connector.transport }} · {{ connector.authType }}
                      </span>
                    </div>
                    <div class="font-mono text-[10px] text-ink-muted break-all">
                      {{ connector.url || '（已脱敏）' }}
                    </div>
                  </div>
                </div>
              </section>

              <!-- Unpublish Inline Confirmation -->
              <div
                v-if="confirmUnpublish"
                data-testid="marketplace-unpublish-confirm"
                class="rounded-item border border-danger/30 bg-danger-soft/70 p-3 flex flex-wrap items-center justify-between gap-2 text-xs text-danger-foreground"
              >
                <span>确认下架该模板？下架后将永久删除快照，不影响已安装克隆的 Bot。</span>
                <div class="flex items-center gap-2 shrink-0">
                  <button
                    type="button"
                    :disabled="unpublishing"
                    class="rounded-pill border border-hairline bg-canvas px-3 py-1 text-xs font-medium text-ink-secondary"
                    @click="confirmUnpublish = false"
                  >
                    取消
                  </button>
                  <button
                    type="button"
                    data-testid="marketplace-unpublish-confirm-btn"
                    :disabled="unpublishing"
                    class="rounded-pill bg-danger text-white px-3 py-1 text-xs font-medium disabled:opacity-50"
                    @click="handleConfirmUnpublish"
                  >
                    {{ unpublishing ? '下架中…' : '确认下架' }}
                  </button>
                </div>
              </div>
            </div>

            <!-- Detail Footer -->
            <div class="flex items-center justify-between gap-2 px-5 py-3.5 border-t border-hairline shrink-0">
              <div>
                <button
                  v-if="isAuthor && !confirmUnpublish"
                  type="button"
                  data-testid="marketplace-unpublish-btn"
                  :disabled="installing || unpublishing"
                  class="rounded-pill border border-danger/30 bg-danger-soft px-3.5 py-1.5 text-xs font-medium text-danger-foreground hover:opacity-90 transition-opacity disabled:opacity-50"
                  @click="confirmUnpublish = true"
                >
                  下架模板
                </button>
              </div>
              <div class="flex items-center gap-2">
                <button
                  type="button"
                  class="rounded-pill border border-hairline bg-ink/[0.03] px-4 py-1.5 text-xs font-medium text-ink-secondary hover:bg-[var(--glass-item-hover)] hover:text-ink transition-colors"
                  @click="backToCatalog"
                >
                  返回列表
                </button>
                <button
                  v-if="!installedHint"
                  type="button"
                  data-testid="marketplace-install-btn"
                  :disabled="installing || unpublishing"
                  class="rounded-pill bg-accent text-accent-foreground px-4 py-1.5 text-xs font-medium shadow-glass-sm hover:opacity-92 transition-all disabled:opacity-50"
                  @click="handleInstall"
                >
                  {{ installing ? '安装中…' : '安装 Bot' }}
                </button>
              </div>
            </div>
          </template>
        </div>
      </div>
    </Transition>
  </Teleport>
</template>
