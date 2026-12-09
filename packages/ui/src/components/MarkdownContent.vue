<script setup lang="ts">
import { computed, onBeforeUnmount } from 'vue';
import { renderMarkdown } from '../utils/renderMarkdown.js';

const props = withDefaults(
  defineProps<{
    content: string;
    streaming?: boolean;
  }>(),
  {
    streaming: false,
  },
);

const renderedHtml = computed(() =>
  renderMarkdown(props.content, { streaming: props.streaming }),
);

const resetTimers = new Map<HTMLElement, ReturnType<typeof setTimeout>>();

async function copyText(text: string): Promise<boolean> {
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fall through to execCommand fallback
    }
  }
  if (typeof document === 'undefined') {
    return false;
  }
  const textarea = document.createElement('textarea');
  textarea.value = text;
  textarea.setAttribute('readonly', '');
  textarea.style.position = 'fixed';
  textarea.style.opacity = '0';
  document.body.appendChild(textarea);
  textarea.select();
  const ok = document.execCommand('copy');
  document.body.removeChild(textarea);
  return ok;
}

function markCopied(button: HTMLElement): void {
  const existing = resetTimers.get(button);
  if (existing) {
    clearTimeout(existing);
  }

  const label = button.querySelector('.md-copy-label');
  button.setAttribute('data-copied', 'true');
  button.setAttribute('aria-label', '已复制代码');
  if (label) {
    label.textContent = '已复制';
  }

  const timer = setTimeout(() => {
    button.removeAttribute('data-copied');
    button.setAttribute('aria-label', '复制代码');
    if (label) {
      label.textContent = '复制';
    }
    resetTimers.delete(button);
  }, 1800);

  resetTimers.set(button, timer);
}

async function handleClick(event: MouseEvent): Promise<void> {
  const target = event.target as HTMLElement | null;
  const button = target?.closest<HTMLElement>('[data-copy-code]');
  if (!button) return;

  const block = button.closest('.md-code-block');
  const codeEl = block?.querySelector('pre code');
  const code = codeEl?.textContent ?? '';
  if (!code) return;

  const copied = await copyText(code);
  if (copied) {
    markCopied(button);
  }
}

onBeforeUnmount(() => {
  for (const timer of resetTimers.values()) {
    clearTimeout(timer);
  }
  resetTimers.clear();
});
</script>

<template>
  <div
    class="md-prose"
    :class="{ 'md-prose--streaming': props.streaming }"
    @click="handleClick"
    v-html="renderedHtml"
  />
</template>
