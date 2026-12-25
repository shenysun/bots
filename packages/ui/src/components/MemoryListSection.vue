<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue';
import type { MemoryDto } from '@bots/protocol';

const props = withDefaults(
  defineProps<{
    title: string;
    emptyText: string;
    memories?: readonly MemoryDto[];
    deletingIds?: Readonly<Record<string, boolean>>;
    updateMemory?: (memoryId: string, content: string) => Promise<boolean>;
    error?: string | null;
    testIdPrefix: string;
  }>(),
  {
    memories: () => [],
    deletingIds: () => ({}),
    error: null,
  },
);

const emit = defineEmits<{
  deleteMemory: [memoryId: string];
}>();

const LOADED_MEMORY_WINDOW_LIMIT = 100;
const MAX_MEMORY_CONTENT_LENGTH = 2_000;

const searchQuery = ref('');
const editingId = ref<string | null>(null);
const draftContent = ref('');
const savingId = ref<string | null>(null);

const sectionRef = ref<HTMLElement | null>(null);
const searchInputRef = ref<HTMLInputElement | null>(null);
const editTextareaEl = ref<HTMLTextAreaElement | null>(null);
const editButtonEls = new Map<string, HTMLButtonElement>();

const isEditing = computed(() => editingId.value !== null);
defineExpose({ isEditing });

const normalizedQuery = computed(() => searchQuery.value.trim().toLowerCase());
const hasActiveSearch = computed(() => normalizedQuery.value.length > 0);
const showLoadedWindowHint = computed(
  () => hasActiveSearch.value && props.memories.length >= LOADED_MEMORY_WINDOW_LIMIT,
);

// shortcut: client-side search only filters the server's 100-item default loaded window, upgrade to server-side search/pagination when users routinely store >100 memories per scope
const filteredMemories = computed(() => {
  const q = normalizedQuery.value;
  if (!q) return props.memories;
  return props.memories.filter(
    (item) =>
      item.content.toLowerCase().includes(q) ||
      (item.categories?.some((cat) => cat.toLowerCase().includes(q)) ?? false),
  );
});

const trimmedDraft = computed(() => draftContent.value.trim());
const draftValidationHint = computed(() => {
  if (trimmedDraft.value.length === 0) return '记忆内容不能为空';
  if (trimmedDraft.value.length > MAX_MEMORY_CONTENT_LENGTH) {
    return `记忆内容不能超过 2,000 字（当前 ${trimmedDraft.value.length} 字）`;
  }
  return null;
});

function setEditButtonRef(id: string, el: unknown): void {
  if (el instanceof HTMLButtonElement) {
    editButtonEls.set(id, el);
  } else {
    editButtonEls.delete(id);
  }
}

function setEditTextareaRef(el: unknown): void {
  editTextareaEl.value = el instanceof HTMLTextAreaElement ? el : null;
}

function focusSectionFallback(): void {
  if (searchInputRef.value?.isConnected) {
    searchInputRef.value.focus();
  } else if (sectionRef.value?.isConnected) {
    sectionRef.value.focus();
  }
}

function focusEditButton(memoryId: string): void {
  const btn = editButtonEls.get(memoryId);
  if (btn?.isConnected) {
    btn.focus();
    return;
  }
  focusSectionFallback();
}

function startEdit(item: MemoryDto): void {
  if (!props.updateMemory || savingId.value !== null || props.deletingIds[item.id]) return;
  editingId.value = item.id;
  draftContent.value = item.content;
  void nextTick(() => {
    editTextareaEl.value?.focus();
  });
}

function cancelEdit(): void {
  if (savingId.value !== null) return;
  const targetId = editingId.value;
  editingId.value = null;
  draftContent.value = '';
  if (targetId) {
    void nextTick(() => focusEditButton(targetId));
  }
}

async function submitEdit(item: MemoryDto): Promise<void> {
  if (!props.updateMemory || savingId.value !== null || editingId.value !== item.id) return;
  const trimmed = trimmedDraft.value;
  if (trimmed.length === 0 || trimmed.length > MAX_MEMORY_CONTENT_LENGTH) return;
  if (trimmed === item.content.trim()) {
    editingId.value = null;
    draftContent.value = '';
    void nextTick(() => focusEditButton(item.id));
    return;
  }

  savingId.value = item.id;
  try {
    const ok = await props.updateMemory(item.id, trimmed);
    if (ok && editingId.value === item.id) {
      editingId.value = null;
      draftContent.value = '';
      void nextTick(() => focusEditButton(item.id));
    }
  } catch {
    // Keep editor open with user's draft preserved when host callback rejects.
  } finally {
    if (savingId.value === item.id) {
      savingId.value = null;
    }
  }
}

function handleEditKeydown(event: KeyboardEvent, item: MemoryDto): void {
  if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
    event.preventDefault();
    void submitEdit(item);
  }
}

function handleEscape(event: KeyboardEvent): void {
  if (event.key !== 'Escape' || event.defaultPrevented || !isEditing.value) return;
  event.preventDefault();
  event.stopPropagation();
  if (savingId.value === null) {
    cancelEdit();
  }
}

let listeningForEscape = false;

function setEscapeListener(enabled: boolean): void {
  if (typeof document === 'undefined' || listeningForEscape === enabled) return;
  listeningForEscape = enabled;
  if (enabled) {
    document.addEventListener('keydown', handleEscape);
  } else {
    document.removeEventListener('keydown', handleEscape);
  }
}

watch(isEditing, (editing) => setEscapeListener(editing), { flush: 'sync' });
onBeforeUnmount(() => setEscapeListener(false));

watch(filteredMemories, (nextFiltered) => {
  const activeId = editingId.value;
  if (!activeId || nextFiltered.some((item) => item.id === activeId)) return;
  const stillInProps = props.memories.some((item) => item.id === activeId);
  const keepSearchFocus =
    stillInProps &&
    typeof document !== 'undefined' &&
    document.activeElement === searchInputRef.value;
  editingId.value = null;
  draftContent.value = '';
  if (!stillInProps) {
    savingId.value = null;
  }
  if (!keepSearchFocus) {
    void nextTick(() => focusSectionFallback());
  }
});
</script>

<template>
  <section
    ref="sectionRef"
    tabindex="-1"
    class="space-y-2.5 focus:outline-none"
    :data-testid="`${props.testIdPrefix}-section`"
    @keydown="handleEscape"
  >
    <div class="flex items-center justify-between gap-2">
      <div class="text-[11px] font-medium uppercase tracking-wider text-ink-muted">
        {{ props.title }}
      </div>
      <span
        v-if="props.memories.length > 0"
        :data-testid="`${props.testIdPrefix}-count`"
        class="rounded-pill bg-ink/[0.05] px-2 py-0.5 text-[10px] font-medium text-ink-secondary tabular-nums"
      >
        {{ hasActiveSearch ? `${filteredMemories.length} / ${props.memories.length}` : props.memories.length }}
      </span>
    </div>

    <div
      v-if="props.error"
      :data-testid="`${props.testIdPrefix}-error`"
      role="alert"
      aria-live="assertive"
      class="rounded-item bg-danger-soft px-3 py-2 text-xs text-danger-foreground ring-1 ring-inset ring-danger/25"
    >
      {{ props.error }}
    </div>

    <input
      v-if="props.memories.length > 0"
      ref="searchInputRef"
      v-model="searchQuery"
      type="search"
      :data-testid="`${props.testIdPrefix}-search`"
      placeholder="搜索记忆内容或分类…"
      :aria-label="`搜索${props.title}`"
      class="w-full rounded-control bg-ink/[0.045] ring-1 ring-inset ring-hairline px-3 py-1.5 text-xs text-ink placeholder:text-ink-muted focus:outline-none focus:ring-accent/40"
    />

    <p
      v-if="showLoadedWindowHint"
      :data-testid="`${props.testIdPrefix}-search-window-hint`"
      class="text-[11px] text-ink-muted"
    >
      仅搜索已加载的 100 条记忆
    </p>

    <div
      v-if="props.memories.length === 0"
      :data-testid="`${props.testIdPrefix}-empty`"
      class="rounded-item border border-hairline bg-code p-3 text-xs text-ink-muted italic leading-relaxed"
    >
      {{ props.emptyText }}
    </div>

    <div
      v-else-if="filteredMemories.length === 0"
      :data-testid="`${props.testIdPrefix}-search-empty`"
      class="rounded-item border border-hairline bg-code p-3 text-xs text-ink-muted italic leading-relaxed"
    >
      未找到匹配的记忆
    </div>

    <ul v-else class="space-y-1.5" :data-testid="`${props.testIdPrefix}-list`">
      <li
        v-for="item in filteredMemories"
        :key="item.id"
        :data-testid="`${props.testIdPrefix}-item-${item.id}`"
        class="group rounded-item border border-hairline bg-code px-3 py-2.5 flex items-start justify-between gap-2 transition-colors duration-150 ease-liquid hover:border-ink/15"
      >
        <div class="min-w-0 flex-1 space-y-1.5">
          <div v-if="item.categories && item.categories.length > 0" class="flex flex-wrap gap-1">
            <span
              v-for="cat in item.categories.slice(0, 2)"
              :key="cat"
              class="rounded-pill bg-accent-soft px-1.5 py-0.5 text-[10px] font-medium text-accent"
            >
              {{ cat }}
            </span>
          </div>

          <template v-if="editingId === item.id">
            <textarea
              :ref="setEditTextareaRef"
              v-model="draftContent"
              rows="3"
              :disabled="savingId !== null"
              :data-testid="`${props.testIdPrefix}-edit-input-${item.id}`"
              aria-label="编辑记忆内容"
              class="w-full rounded-control bg-ink/[0.045] ring-1 ring-inset ring-hairline px-2.5 py-1.5 text-xs text-ink leading-relaxed focus:outline-none focus:ring-accent/50 resize-y disabled:opacity-50"
              @keydown="handleEditKeydown($event, item)"
            />
            <p
              v-if="draftValidationHint"
              :data-testid="`${props.testIdPrefix}-edit-hint-${item.id}`"
              role="status"
              aria-live="polite"
              class="text-[11px] text-danger-foreground"
            >
              {{ draftValidationHint }}
            </p>
            <div class="flex items-center justify-end gap-1.5">
              <button
                type="button"
                :disabled="savingId !== null"
                :data-testid="`${props.testIdPrefix}-edit-cancel-${item.id}`"
                class="min-h-[32px] md:min-h-0 rounded-pill px-2.5 py-1 text-[11px] text-ink-secondary hover:bg-ink/[0.06] transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
                @click="cancelEdit"
              >
                取消
              </button>
              <button
                type="button"
                :disabled="Boolean(draftValidationHint) || savingId !== null"
                :data-testid="`${props.testIdPrefix}-edit-save-${item.id}`"
                class="min-h-[32px] md:min-h-0 rounded-pill bg-accent text-accent-foreground px-2.5 py-1 text-[11px] font-medium hover:opacity-92 transition-opacity disabled:opacity-40 disabled:cursor-not-allowed"
                @click="void submitEdit(item)"
              >
                {{ savingId === item.id ? '保存中…' : '保存' }}
              </button>
            </div>
          </template>

          <p v-else class="text-xs text-ink-secondary leading-relaxed break-words">
            {{ item.content }}
          </p>
        </div>

        <div v-if="editingId !== item.id" class="shrink-0 flex items-center gap-0.5">
          <button
            v-if="props.updateMemory"
            :ref="(el) => setEditButtonRef(item.id, el)"
            type="button"
            :disabled="Boolean(props.deletingIds[item.id]) || savingId !== null"
            :data-testid="`${props.testIdPrefix}-edit-${item.id}`"
            aria-label="编辑该条记忆"
            title="编辑该条记忆"
            class="min-h-[32px] md:min-h-0 rounded-pill px-2 py-1 text-[11px] text-ink-muted opacity-85 md:opacity-0 md:group-hover:opacity-100 md:focus-visible:opacity-100 hover:bg-ink/[0.06] hover:text-ink transition-all duration-150 ease-liquid active:scale-[0.96] disabled:opacity-40 disabled:cursor-not-allowed"
            @click="startEdit(item)"
          >
            编辑
          </button>
          <button
            type="button"
            :disabled="Boolean(props.deletingIds[item.id]) || savingId === item.id"
            :data-testid="`${props.testIdPrefix}-delete-${item.id}`"
            aria-label="删除该条记忆"
            title="删除该条记忆"
            class="min-h-[32px] md:min-h-0 rounded-pill px-2 py-1 text-[11px] text-ink-muted opacity-85 md:opacity-0 md:group-hover:opacity-100 md:focus-visible:opacity-100 hover:bg-danger-soft hover:text-danger-foreground transition-all duration-150 ease-liquid active:scale-[0.96] disabled:opacity-40 disabled:cursor-not-allowed"
            @click="emit('deleteMemory', item.id)"
          >
            {{ props.deletingIds[item.id] ? '…' : '删除' }}
          </button>
        </div>
      </li>
    </ul>
  </section>
</template>
