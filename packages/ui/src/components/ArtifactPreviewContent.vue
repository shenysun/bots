<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import type { ArtifactKind } from '@bots/protocol';
import {
  buildSandboxedHtmlSrcdoc,
  buildSandboxedSvgSrcdoc,
} from '../utils/artifactSandbox.js';
import { renderMermaidDiagram } from '../utils/renderMermaid.js';
import MarkdownContent from './MarkdownContent.vue';

const props = defineProps<{
  kind: ArtifactKind;
  content: string;
  viewMode: 'preview' | 'source';
  title?: string;
}>();

const mermaidSvg = ref<string | null>(null);
const mermaidError = ref<string | null>(null);
const mermaidRendering = ref(false);
let mermaidRequestId = 0;

const htmlSrcdoc = computed(() =>
  props.kind === 'html' ? buildSandboxedHtmlSrcdoc(props.content) : '',
);

const svgSrcdoc = computed(() =>
  props.kind === 'svg' ? buildSandboxedSvgSrcdoc(props.content) : '',
);

watch(
  () => [props.kind, props.content, props.viewMode] as const,
  async ([kind, content, viewMode]) => {
    if (kind !== 'mermaid' || viewMode !== 'preview') {
      return;
    }
    const reqId = ++mermaidRequestId;
    mermaidRendering.value = true;
    mermaidError.value = null;
    const result = await renderMermaidDiagram(content);
    if (reqId !== mermaidRequestId) return;
    mermaidRendering.value = false;
    if (result.ok) {
      mermaidSvg.value = result.svg;
      mermaidError.value = null;
    } else {
      mermaidSvg.value = null;
      mermaidError.value = result.error;
    }
  },
  { immediate: true },
);
</script>

<template>
  <!-- Raw Source Code View -->
  <div
    v-if="props.viewMode === 'source'"
    data-testid="artifact-source-view"
    class="flex-1 min-h-0 overflow-auto p-4 bg-code"
  >
    <pre
      class="text-xs leading-relaxed font-mono text-ink whitespace-pre-wrap break-words select-text"
    ><code>{{ props.content }}</code></pre>
  </div>

  <!-- HTML: Opaque-origin zero-network sandboxed iframe -->
  <iframe
    v-else-if="props.kind === 'html'"
    data-testid="artifact-html-iframe"
    :title="props.title ? `预览：${props.title}` : 'HTML Artifact 预览'"
    sandbox="allow-scripts"
    referrerpolicy="no-referrer"
    :srcdoc="htmlSrcdoc"
    class="flex-1 min-h-0 w-full h-full border-0 bg-white"
  />

  <!-- SVG: Zero-script sandboxed iframe + DOMPurify defense-in-depth -->
  <iframe
    v-else-if="props.kind === 'svg'"
    data-testid="artifact-svg-iframe"
    :title="props.title ? `预览：${props.title}` : 'SVG Artifact 预览'"
    sandbox=""
    referrerpolicy="no-referrer"
    :srcdoc="svgSrcdoc"
    class="flex-1 min-h-0 w-full h-full border-0 bg-transparent"
  />

  <!-- Markdown: Reuses existing sanitized MarkdownContent -->
  <div
    v-else-if="props.kind === 'markdown'"
    data-testid="artifact-markdown-view"
    class="flex-1 min-h-0 overflow-y-auto px-5 py-5"
  >
    <MarkdownContent :content="props.content" />
  </div>

  <!-- Mermaid: Locally bundled strict renderer with syntax-error fallback -->
  <div
    v-else-if="props.kind === 'mermaid'"
    class="flex-1 min-h-0 overflow-auto p-4 flex flex-col"
  >
    <div
      v-if="mermaidRendering"
      class="flex-1 flex items-center justify-center text-xs text-ink-secondary"
    >
      正在渲染 Mermaid 图表…
    </div>
    <div
      v-else-if="mermaidError"
      data-testid="artifact-mermaid-error"
      role="alert"
      class="rounded-item border border-danger/30 bg-danger-soft p-4 space-y-2 text-xs text-danger-foreground"
    >
      <div class="font-semibold">Mermaid 语法解析失败</div>
      <p class="font-mono break-words opacity-90">{{ mermaidError }}</p>
      <pre
        class="mt-2 rounded-item bg-code p-3 text-[11px] text-ink font-mono overflow-x-auto whitespace-pre-wrap"
      ><code>{{ props.content }}</code></pre>
    </div>
    <div
      v-else-if="mermaidSvg"
      data-testid="artifact-mermaid-view"
      class="flex-1 flex items-center justify-center [&_svg]:max-w-full [&_svg]:h-auto"
      v-html="mermaidSvg"
    />
  </div>
</template>
