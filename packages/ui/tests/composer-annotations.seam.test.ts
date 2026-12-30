import { computed, defineComponent, ref } from 'vue';
import { flushPromises, mount } from '@vue/test-utils';
import { afterEach, describe, expect, it } from 'vitest';
import type { BotDto, GroupDto } from '@bots/protocol';
import ChatComposer, {
  type ComposerSendPayload,
} from '../src/components/ChatComposer.vue';
import ChatStage from '../src/components/ChatStage.vue';
import { useComposerAnnotations } from '../src/composables/useComposerAnnotations.js';
import {
  MAX_ANNOTATIONS_PER_SESSION,
  MAX_ANNOTATION_NOTE_CHARS,
  MAX_ANNOTATION_QUOTE_CHARS,
  MAX_CHAT_SEND_CONTENT_CHARS,
  canSubmitComposerAnnotations,
  formatComposerAnnotationsMessage,
  type ComposerArtifactAnnotation,
} from '../src/utils/artifactAnnotations.js';

function makeAnnotation(
  overrides: Partial<ComposerArtifactAnnotation> = {},
): ComposerArtifactAnnotation {
  return {
    id: 'ann-1',
    artifactId: 'art-1',
    title: 'Quarterly Report',
    kind: 'markdown',
    version: 2,
    ...overrides,
  };
}

describe('artifactAnnotations model & serializer', () => {
  it('enforces documented bounds constants', () => {
    expect(MAX_ANNOTATIONS_PER_SESSION).toBe(5);
    expect(MAX_ANNOTATION_QUOTE_CHARS).toBe(1000);
    expect(MAX_ANNOTATION_NOTE_CHARS).toBe(1000);
    expect(MAX_CHAT_SEND_CONTENT_CHARS).toBe(32_000);
  });

  it('formats header with sanitized title, multi-line > quote, 批注 note, and trailing draft text', () => {
    const formatted = formatComposerAnnotationsMessage(
      [
        makeAnnotation({
          id: 'ann-1',
          artifactId: 'art-9',
          title: 'Q4\nRevenue\r\nDashboard',
          kind: 'html',
          version: 3,
          quote: 'Total ARR: $1.2M\n\nNet retention: 118%',
          note: '把柱状图改成折线图',
        }),
      ],
      '顺便统一配色',
    );

    expect(formatted).toBe(
      [
        '[Artifact: Q4 Revenue Dashboard | id=art-9 | v3 | html]',
        '> Total ARR: $1.2M',
        '>',
        '> Net retention: 118%',
        '批注：把柱状图改成折线图',
        '',
        '顺便统一配色',
      ].join('\n'),
    );
  });

  it('formats multiple annotations and omits empty quote, note, or draft sections', () => {
    const formatted = formatComposerAnnotationsMessage(
      [
        makeAnnotation({
          id: 'ann-1',
          artifactId: 'art-1',
          title: 'Hero Banner',
          kind: 'svg',
          version: 1,
          note: '增大字号',
        }),
        makeAnnotation({
          id: 'ann-2',
          artifactId: 'art-2',
          title: 'Architecture Flow',
          kind: 'mermaid',
          version: 4,
          quote: 'Client -> Server',
        }),
      ],
      '   ',
    );

    expect(formatted).toBe(
      [
        '[Artifact: Hero Banner | id=art-1 | v1 | svg]',
        '批注：增大字号',
        '',
        '[Artifact: Architecture Flow | id=art-2 | v4 | mermaid]',
        '> Client -> Server',
      ].join('\n'),
    );
  });

  it('caps quote and note at 1,000 characters during serialization', () => {
    const longQuote = 'q'.repeat(1250);
    const longNote = 'n'.repeat(1300);
    const formatted = formatComposerAnnotationsMessage(
      [makeAnnotation({ quote: longQuote, note: longNote })],
      '',
    );

    expect(formatted).toContain(`> ${'q'.repeat(1000)}`);
    expect(formatted).not.toContain('q'.repeat(1001));
    expect(formatted).toContain(`批注：${'n'.repeat(1000)}`);
    expect(formatted).not.toContain('n'.repeat(1001));
  });

  it('gates submission on non-empty draft or note and enforces 32,000-char limit', () => {
    const bareQuote = [makeAnnotation({ quote: 'Only selected text' })];
    const withNote = [makeAnnotation({ quote: 'Selected', note: '改这里' })];
    const blankNote = [makeAnnotation({ quote: 'Selected', note: '   \n\t  ' })];

    expect(canSubmitComposerAnnotations([], '')).toBe(false);
    expect(canSubmitComposerAnnotations([], '   ')).toBe(false);
    expect(canSubmitComposerAnnotations(bareQuote, '')).toBe(false);
    expect(canSubmitComposerAnnotations(blankNote, '')).toBe(false);
    expect(canSubmitComposerAnnotations(bareQuote, '请帮我修改这段')).toBe(true);
    expect(canSubmitComposerAnnotations(withNote, '')).toBe(true);

    const exactLimitDraft = 'x'.repeat(MAX_CHAT_SEND_CONTENT_CHARS);
    expect(canSubmitComposerAnnotations([], exactLimitDraft)).toBe(true);
    expect(canSubmitComposerAnnotations([], `${exactLimitDraft}x`)).toBe(false);
    expect(canSubmitComposerAnnotations(withNote, exactLimitDraft)).toBe(false);
  });
});

describe('useComposerAnnotations composable', () => {
  it('isolates annotations per sessionId with immutable updates and monotonic focusSignal', () => {
    const store = useComposerAnnotations();
    expect(store.focusSignal.value).toBe(0);
    expect(store.getAnnotationsForSession('bot-1')).toEqual([]);

    const beforeMap = store.annotationsBySessionId.value;
    const first = store.addAnnotation('bot-1', {
      artifactId: 'art-1',
      title: 'Plan\nDoc',
      kind: 'markdown',
      version: 1,
      quote: 'a'.repeat(1200),
      note: 'b'.repeat(1200),
    });
    expect(first.ok).toBe(true);
    if (!first.ok) return;

    expect(first.annotation.title).toBe('Plan Doc');
    expect(first.annotation.quote).toHaveLength(MAX_ANNOTATION_QUOTE_CHARS);
    expect(first.annotation.note).toHaveLength(MAX_ANNOTATION_NOTE_CHARS);
    expect(store.focusSignal.value).toBe(1);
    expect(store.annotationsBySessionId.value).not.toBe(beforeMap);
    expect(store.getAnnotationsForSession('bot-1')).toHaveLength(1);
    expect(store.getAnnotationsForSession('group-1')).toEqual([]);

    const prevBotList = store.getAnnotationsForSession('bot-1');
    const second = store.addAnnotation('group-1', {
      artifactId: 'art-2',
      title: 'Diagram',
      kind: 'svg',
      version: 2,
      note: '调大字体',
    });
    expect(second.ok).toBe(true);
    expect(store.focusSignal.value).toBe(2);
    expect(store.getAnnotationsForSession('bot-1')).toBe(prevBotList);
    expect(store.getAnnotationsForSession('group-1')).toHaveLength(1);
  });

  it('enforces max 5 annotations per session and supports remove and clear', () => {
    const store = useComposerAnnotations();
    const addedIds: string[] = [];

    for (let i = 1; i <= MAX_ANNOTATIONS_PER_SESSION; i += 1) {
      const res = store.addAnnotation('bot-1', {
        artifactId: `art-${i}`,
        title: `Artifact ${i}`,
        kind: 'html',
        version: i,
        note: `Note ${i}`,
      });
      expect(res.ok).toBe(true);
      if (res.ok) addedIds.push(res.annotation.id);
    }

    const sixth = store.addAnnotation('bot-1', {
      artifactId: 'art-6',
      title: 'Artifact 6',
      kind: 'html',
      version: 1,
      note: 'Too many',
    });
    expect(sixth).toEqual({ ok: false, reason: 'limit_reached' });
    expect(store.getAnnotationsForSession('bot-1')).toHaveLength(5);
    expect(store.focusSignal.value).toBe(5);

    // Independent session can still accept annotations
    expect(
      store.addAnnotation('bot-2', {
        artifactId: 'art-6',
        title: 'Artifact 6',
        kind: 'html',
        version: 1,
        note: 'Allowed in other session',
      }).ok,
    ).toBe(true);

    // Removing one frees a slot in bot-1 without touching bot-2
    store.removeAnnotation('bot-1', addedIds[2]!);
    expect(store.getAnnotationsForSession('bot-1')).toHaveLength(4);
    expect(store.getAnnotationsForSession('bot-2')).toHaveLength(1);

    // Clearing bot-1 leaves bot-2 intact
    store.clearAnnotationsForSession('bot-1');
    expect(store.getAnnotationsForSession('bot-1')).toEqual([]);
    expect(store.getAnnotationsForSession('bot-2')).toHaveLength(1);
  });

  it('prunes chips referencing deleted artifacts across all sessions', () => {
    const store = useComposerAnnotations();
    store.addAnnotation('bot-1', {
      artifactId: 'art-keep',
      title: 'Keep',
      kind: 'html',
      version: 1,
      note: 'Keep me',
    });
    store.addAnnotation('bot-1', {
      artifactId: 'art-gone',
      title: 'Gone',
      kind: 'markdown',
      version: 1,
      note: 'Drop me',
    });
    store.addAnnotation('group-1', {
      artifactId: 'art-gone',
      title: 'Gone',
      kind: 'markdown',
      version: 1,
      quote: 'Deleted quote',
    });

    const snapshotBeforeNoop = store.annotationsBySessionId.value;
    store.pruneDeletedArtifacts(new Set(['art-keep', 'art-gone']));
    expect(store.annotationsBySessionId.value).toBe(snapshotBeforeNoop);

    store.pruneDeletedArtifacts(new Set(['art-keep']));
    expect(store.getAnnotationsForSession('bot-1').map((a) => a.artifactId)).toEqual([
      'art-keep',
    ]);
    expect(store.getAnnotationsForSession('group-1')).toEqual([]);
  });
});

describe('ChatComposer annotation chips & serialization seam', () => {
  const wrappers: Array<{ unmount: () => void }> = [];

  afterEach(() => {
    while (wrappers.length > 0) {
      wrappers.pop()?.unmount();
    }
  });

  function mountComposer(propsOverrides: Record<string, unknown> = {}) {
    const wrapper = mount(ChatComposer, {
      props: {
        sessionId: 'bot-1',
        isGroupSession: false,
        wsStatus: 'connected',
        ...propsOverrides,
      },
      attachTo: document.body,
    });
    wrappers.push(wrapper);
    return wrapper;
  }

  it('renders annotation chips with kind badge, title, version, quote/note preview, and remove action', async () => {
    const annotations: ComposerArtifactAnnotation[] = [
      makeAnnotation({
        id: 'ann-html',
        artifactId: 'art-10',
        title: 'Landing Hero',
        kind: 'html',
        version: 3,
        quote: 'A very long quoted sentence that should still display cleanly inside the compact composer chip preview',
        note: '调整主按钮对比度',
      }),
    ];
    const wrapper = mountComposer({ annotations });

    const chip = wrapper.get('[data-testid="composer-annotation-chip"]');
    expect(chip.get('[data-testid="composer-annotation-kind"]').text()).toBe('HTML');
    expect(chip.get('[data-testid="composer-annotation-title"]').text()).toBe('Landing Hero');
    expect(chip.get('[data-testid="composer-annotation-version"]').text()).toBe('v3');
    expect(chip.get('[data-testid="composer-annotation-quote"]').text()).toContain('A very long quoted');
    expect(chip.get('[data-testid="composer-annotation-note"]').text()).toContain('调整主按钮对比度');

    await chip.get('[data-testid="composer-annotation-remove-btn"]').trigger('click');
    expect(wrapper.emitted('removeAnnotation')).toEqual([['ann-html']]);
  });

  it('keeps send disabled for bare quote without draft, enables for note-only and draft+quote, and clears on submit', async () => {
    const bareQuote = [
      makeAnnotation({
        id: 'ann-bare',
        artifactId: 'art-1',
        title: 'Spec Doc',
        kind: 'markdown',
        version: 2,
        quote: 'Section 2: Architecture',
      }),
    ];
    const wrapper = mountComposer({ annotations: bareQuote });
    const sendBtn = wrapper.get('[data-testid="chat-send-btn"]');
    expect((sendBtn.element as HTMLButtonElement).disabled).toBe(true);

    // Pressing Enter does not submit a bare quote with no draft
    await wrapper.get('[data-testid="chat-input"]').trigger('keydown', { key: 'Enter' });
    expect(wrapper.emitted('sendMessage')).toBeUndefined();

    // Adding draft text enables submit and prepends serialized quote
    await wrapper.get('[data-testid="chat-input"]').setValue('请重写这一节');
    expect((sendBtn.element as HTMLButtonElement).disabled).toBe(false);
    await wrapper.get('form').trigger('submit');

    expect(wrapper.emitted('sendMessage')).toEqual([
      [
        {
          content: [
            '[Artifact: Spec Doc | id=art-1 | v2 | markdown]',
            '> Section 2: Architecture',
            '',
            '请重写这一节',
          ].join('\n'),
        },
      ],
    ]);
    expect(wrapper.emitted('clearAnnotations')).toHaveLength(1);

    // Note-only annotation submits even with empty draft
    const noteOnlyWrapper = mountComposer({
      annotations: [
        makeAnnotation({
          id: 'ann-note',
          artifactId: 'art-2',
          title: 'Icon Set',
          kind: 'svg',
          version: 1,
          note: '把线条加粗到 2px',
        }),
      ],
    });
    const noteSendBtn = noteOnlyWrapper.get('[data-testid="chat-send-btn"]');
    expect((noteSendBtn.element as HTMLButtonElement).disabled).toBe(false);
    await noteOnlyWrapper.get('form').trigger('submit');

    expect(noteOnlyWrapper.emitted('sendMessage')).toEqual([
      [
        {
          content: [
            '[Artifact: Icon Set | id=art-2 | v1 | svg]',
            '批注：把线条加粗到 2px',
          ].join('\n'),
        },
      ],
    ]);
    expect(noteOnlyWrapper.emitted('clearAnnotations')).toHaveLength(1);
  });

  it('blocks submit and displays an inline notice when total serialized content exceeds 32,000 characters, omitting 批注 wording when no annotations are attached', async () => {
    const wrapper = mountComposer({
      annotations: [
        makeAnnotation({
          id: 'ann-big',
          artifactId: 'art-99',
          title: 'Big Doc',
          kind: 'markdown',
          version: 5,
          quote: 'Quoted snippet',
          note: '改这里',
        }),
      ],
    });

    await wrapper.get('[data-testid="chat-input"]').setValue('x'.repeat(MAX_CHAT_SEND_CONTENT_CHARS));
    await flushPromises();

    const notice = wrapper.get('[data-testid="composer-annotation-overflow-notice"]');
    expect(notice.text()).toContain('32,000');
    expect(notice.text()).toContain('批注');
    expect((wrapper.get('[data-testid="chat-send-btn"]').element as HTMLButtonElement).disabled).toBe(true);

    await wrapper.get('form').trigger('submit');
    expect(wrapper.emitted('sendMessage')).toBeUndefined();

    // Without annotations, overflow notice must NOT mention 批注
    const plainWrapper = mountComposer({ annotations: [] });
    await plainWrapper
      .get('[data-testid="chat-input"]')
      .setValue('y'.repeat(MAX_CHAT_SEND_CONTENT_CHARS + 1));
    await flushPromises();

    const plainNotice = plainWrapper.get('[data-testid="composer-annotation-overflow-notice"]');
    expect(plainNotice.text()).toContain('32,000');
    expect(plainNotice.text()).not.toContain('批注');
    expect((plainWrapper.get('[data-testid="chat-send-btn"]').element as HTMLButtonElement).disabled).toBe(true);
  });

  it('focuses the composer textarea when focusSignal increments or remounts with pending annotations', async () => {
    const wrapper = mountComposer({ focusSignal: 0 });
    const textarea = wrapper.get('[data-testid="chat-input"]').element as HTMLTextAreaElement;
    expect(document.activeElement).not.toBe(textarea);

    await wrapper.setProps({ focusSignal: 1 });
    await flushPromises();
    expect(document.activeElement).toBe(textarea);

    // Remounting with pending annotations and focusSignal > 0 (e.g. routing from Gallery/Space) focuses textarea
    const remounted = mountComposer({
      annotations: [makeAnnotation({ note: '从画廊附加' })],
      focusSignal: 2,
    });
    await flushPromises();
    expect(document.activeElement).toBe(
      remounted.get('[data-testid="chat-input"]').element,
    );
  });
});

describe('ChatStage + useComposerAnnotations cross-session & pruning seam', () => {
  const NOW = '2026-12-29T00:00:00.000Z';
  const BOT_A: BotDto = {
    id: 'bot-a',
    userId: 'user-1',
    name: 'Alpha',
    description: 'Alpha bot',
    avatar: 'sparkles',
    systemPrompt: 'You are Alpha.',
    memoryNotes: '',
    executionEnabled: false,
    webSearchEnabled: false,
    targetPreference: 'auto',
    skillIds: [],
    secretIds: [],
    isDefault: true,
    createdAt: NOW,
    updatedAt: NOW,
  };
  const GROUP_B: GroupDto = {
    id: 'group-b',
    userId: 'user-1',
    name: 'Design Crew',
    description: 'Group session',
    memberBotIds: ['bot-a'],
    createdAt: NOW,
    updatedAt: NOW,
  };

  const wrappers: Array<{ unmount: () => void }> = [];

  afterEach(() => {
    while (wrappers.length > 0) {
      wrappers.pop()?.unmount();
    }
  });

  function mountStageHarness() {
    const store = useComposerAnnotations();
    const activeSessionId = ref<'bot-a' | 'group-b'>('bot-a');
    const sent: Array<{ sessionId: string; payload: ComposerSendPayload }> = [];

    const Host = defineComponent({
      components: { ChatStage },
      setup() {
        const activeBot = computed(() =>
          activeSessionId.value === 'bot-a' ? BOT_A : null,
        );
        const activeGroup = computed(() =>
          activeSessionId.value === 'group-b' ? GROUP_B : null,
        );
        const activeAnnotations = computed(() =>
          store.getAnnotationsForSession(activeSessionId.value),
        );

        function onSendMessage(payload: ComposerSendPayload) {
          sent.push({ sessionId: activeSessionId.value, payload });
        }
        function onRemoveAnnotation(annotationId: string) {
          store.removeAnnotation(activeSessionId.value, annotationId);
        }
        function onClearAnnotations() {
          store.clearAnnotationsForSession(activeSessionId.value);
        }

        return {
          BOT_A,
          activeBot,
          activeGroup,
          activeAnnotations,
          focusSignal: store.focusSignal,
          onSendMessage,
          onRemoveAnnotation,
          onClearAnnotations,
        };
      },
      template: `
        <ChatStage
          :bot="activeBot"
          :group="activeGroup"
          :group-members="activeGroup ? [BOT_A] : []"
          :messages="[]"
          ws-status="connected"
          :annotations="activeAnnotations"
          :focus-signal="focusSignal"
          @send-message="onSendMessage"
          @remove-annotation="onRemoveAnnotation"
          @clear-annotations="onClearAnnotations"
        />
      `,
    });

    const wrapper = mount(Host, { attachTo: document.body });
    wrappers.push(wrapper);
    return { wrapper, store, activeSessionId, sent };
  }

  it('prevents cross-session leakage on switch, clears active session on submit, and focuses textarea on attach', async () => {
    const { wrapper, store, activeSessionId, sent } = mountStageHarness();

    store.addAnnotation('bot-a', {
      artifactId: 'art-alpha',
      title: 'Alpha Plan',
      kind: 'markdown',
      version: 2,
      quote: 'Milestone 1',
      note: '补充验收标准',
    });
    await flushPromises();

    // Focus moved to composer textarea on attach
    expect(document.activeElement).toBe(
      wrapper.get('[data-testid="chat-input"]').element,
    );
    expect(wrapper.findAll('[data-testid="composer-annotation-chip"]')).toHaveLength(1);
    expect(wrapper.get('[data-testid="composer-annotation-title"]').text()).toBe('Alpha Plan');

    // Switch to Group B: Alpha's chip must not appear or submit
    activeSessionId.value = 'group-b';
    await flushPromises();
    expect(wrapper.findAll('[data-testid="composer-annotation-chip"]')).toHaveLength(0);

    await wrapper.get('[data-testid="chat-input"]').setValue('群里同步一下');
    await wrapper.get('form').trigger('submit');
    await flushPromises();
    expect(sent).toEqual([
      { sessionId: 'group-b', payload: { content: '群里同步一下' } },
    ]);

    // Add a Group B annotation, then switch back to Bot A and submit Bot A's note-only annotation
    store.addAnnotation('group-b', {
      artifactId: 'art-group',
      title: 'Group Board',
      kind: 'html',
      version: 1,
      note: '群组批注',
    });
    activeSessionId.value = 'bot-a';
    await flushPromises();

    expect(wrapper.findAll('[data-testid="composer-annotation-chip"]')).toHaveLength(1);
    expect(wrapper.get('[data-testid="composer-annotation-title"]').text()).toBe('Alpha Plan');

    await wrapper.get('form').trigger('submit');
    await flushPromises();

    expect(sent).toHaveLength(2);
    expect(sent[1]).toEqual({
      sessionId: 'bot-a',
      payload: {
        content: [
          '[Artifact: Alpha Plan | id=art-alpha | v2 | markdown]',
          '> Milestone 1',
          '批注：补充验收标准',
        ].join('\n'),
      },
    });
    expect(wrapper.findAll('[data-testid="composer-annotation-chip"]')).toHaveLength(0);
    // Group B's chip remains untouched
    expect(store.getAnnotationsForSession('group-b')).toHaveLength(1);
  });

  it('prunes chips referencing deleted artifacts and removes chips via the × button through ChatStage', async () => {
    const { wrapper, store } = mountStageHarness();

    store.addAnnotation('bot-a', {
      artifactId: 'art-1',
      title: 'First Artifact',
      kind: 'html',
      version: 1,
      note: 'Note 1',
    });
    store.addAnnotation('bot-a', {
      artifactId: 'art-2',
      title: 'Deleted Artifact',
      kind: 'svg',
      version: 3,
      note: 'Note 2',
    });
    await flushPromises();
    expect(wrapper.findAll('[data-testid="composer-annotation-chip"]')).toHaveLength(2);

    // Deleting art-2 prunes its chip immediately
    store.pruneDeletedArtifacts(new Set(['art-1']));
    await flushPromises();
    const remaining = wrapper.findAll('[data-testid="composer-annotation-chip"]');
    expect(remaining).toHaveLength(1);
    expect(remaining[0]!.get('[data-testid="composer-annotation-title"]').text()).toBe('First Artifact');

    // Clicking × removes the remaining chip through ChatStage -> parent callback
    await remaining[0]!.get('[data-testid="composer-annotation-remove-btn"]').trigger('click');
    await flushPromises();
    expect(wrapper.findAll('[data-testid="composer-annotation-chip"]')).toHaveLength(0);
  });
});
