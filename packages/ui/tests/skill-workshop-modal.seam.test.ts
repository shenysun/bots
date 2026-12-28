import { afterEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import type {
  BotDto,
  SkillDto,
  SkillsCreateParams,
  SkillsDraftFromSessionResult,
} from '@bots/protocol';
import SkillWorkshopModal from '../src/components/SkillWorkshopModal.vue';

const NOW = '2026-12-22T00:00:00.000Z';

function bot(id: string, overrides: Partial<BotDto> = {}): BotDto {
  return {
    id,
    userId: 'u1',
    name: id,
    description: '',
    avatar: 'sparkles',
    systemPrompt: '',
    memoryNotes: '',
    executionEnabled: true,
    webSearchEnabled: false,
    targetPreference: 'auto',
    skillIds: [],
    secretIds: [],
    isDefault: false,
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

function draftResult(overrides: Partial<SkillsDraftFromSessionResult> = {}): SkillsDraftFromSessionResult {
  return {
    draft: { name: 'Deploy', slug: 'deploy', description: 'How to deploy', content: '# Steps\n\n- one' },
    redactions: [],
    warnings: [],
    sourceMessageCount: 4,
    truncated: false,
    ...overrides,
  };
}

const SAVED: SkillDto = {
  id: 'skill-1',
  name: 'Deploy',
  slug: 'deploy',
  description: '',
  content: '',
  mountedBotIds: [],
  createdAt: NOW,
  updatedAt: NOW,
};

let wrapper: VueWrapper | null = null;

function mountModal(opts: {
  draft?: ReturnType<typeof vi.fn>;
  create?: ReturnType<typeof vi.fn>;
  bots?: BotDto[];
  defaults?: string[];
} = {}) {
  const draft = opts.draft ?? vi.fn().mockResolvedValue(draftResult());
  const create = opts.create ?? vi.fn().mockResolvedValue(SAVED);
  wrapper = mount(SkillWorkshopModal, {
    props: {
      open: true,
      sessionId: 'bot-a',
      bots: opts.bots ?? [bot('bot-a'), bot('bot-b')],
      defaultMountBotIds: opts.defaults ?? ['bot-a'],
      draft,
      create,
    },
    attachTo: document.body,
  });
  return { draft, create, wrapper };
}

const q = (id: string) => document.body.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const el = <T extends HTMLElement>(id: string) => q(id) as T;

afterEach(() => {
  wrapper?.unmount();
  wrapper = null;
  document.body.innerHTML = '';
});

describe('SkillWorkshopModal', () => {
  it('drafts on open, shows loading, then fills the editable fields', async () => {
    let resolve!: (r: SkillsDraftFromSessionResult) => void;
    const draft = vi.fn().mockReturnValue(new Promise((r) => (resolve = r)));
    mountModal({ draft });
    await flushPromises();
    expect(draft).toHaveBeenCalledWith({ sessionId: 'bot-a' });
    expect(q('skill-workshop-loading')).not.toBeNull();
    resolve(draftResult());
    await flushPromises();
    expect(q('skill-workshop-loading')).toBeNull();
    expect(el<HTMLInputElement>('skill-workshop-name').value).toBe('Deploy');
    expect(el<HTMLInputElement>('skill-workshop-slug').value).toBe('deploy');
    expect(el<HTMLTextAreaElement>('skill-workshop-content').value).toContain('# Steps');
  });

  it('shows an error with Retry that re-drafts', async () => {
    const draft = vi.fn().mockRejectedValueOnce(new Error('boom')).mockResolvedValue(draftResult());
    mountModal({ draft });
    await flushPromises();
    expect(q('skill-workshop-load-error')?.textContent).toContain('boom');
    el('skill-workshop-retry').click();
    await flushPromises();
    expect(draft).toHaveBeenCalledTimes(2);
    expect(q('skill-workshop-load-error')).toBeNull();
    expect(el<HTMLInputElement>('skill-workshop-name').value).toBe('Deploy');
  });

  it('regenerates with the focus hint and ignores a stale earlier response', async () => {
    let first!: (r: SkillsDraftFromSessionResult) => void;
    const draft = vi
      .fn()
      .mockReturnValueOnce(new Promise((r) => (first = r)))
      .mockResolvedValueOnce(
        draftResult({ draft: { name: 'Fresh', slug: 'fresh', description: '', content: '# F' } }),
      );
    mountModal({ draft });
    await flushPromises();
    const hint = el<HTMLInputElement>('skill-workshop-focus-hint');
    hint.value = ' tests ';
    hint.dispatchEvent(new Event('input'));
    el('skill-workshop-regenerate').click();
    await flushPromises();
    expect(draft).toHaveBeenLastCalledWith({ sessionId: 'bot-a', focusHint: 'tests' });
    first(draftResult());
    await flushPromises();
    expect(el<HTMLInputElement>('skill-workshop-name').value).toBe('Fresh');
  });

  it('shows redaction and soft-PII callouts', async () => {
    const draft = vi.fn().mockResolvedValue(
      draftResult({
        redactions: [{ kind: 'api_key', target: 'transcript', count: 2, hint: 'API key' }],
        warnings: [{ kind: 'email', target: 'content', count: 1, hint: 'Email' }],
      }),
    );
    mountModal({ draft });
    await flushPromises();
    expect(q('skill-workshop-redactions')?.textContent).toContain('API key ×2');
    expect(q('skill-workshop-warnings')?.textContent).toContain('Email ×1');
  });

  it('toggles Markdown Edit / Preview', async () => {
    mountModal();
    await flushPromises();
    el('skill-workshop-tab-preview').click();
    await flushPromises();
    expect(q('skill-workshop-content')).toBeNull();
    expect(q('skill-workshop-preview')?.querySelector('h1')?.textContent).toBe('Steps');
    el('skill-workshop-tab-edit').click();
    await flushPromises();
    expect(q('skill-workshop-content')).not.toBeNull();
  });

  it('hides archived Bots, disables Bots at the 20-skill cap, and counts selection', async () => {
    const full = bot('bot-full', { skillIds: Array.from({ length: 20 }, (_, i) => `s${i}`) });
    mountModal({
      bots: [bot('bot-a'), bot('bot-b'), bot('bot-old', { archivedAt: NOW }), full],
      defaults: ['bot-a', 'bot-old', 'bot-full'],
    });
    await flushPromises();
    expect(q('skill-workshop-bot-bot-old')).toBeNull();
    expect(el<HTMLInputElement>('skill-workshop-bot-bot-full').disabled).toBe(true);
    expect(q('skill-workshop-selected-count')?.textContent).toContain('已选 1 个 Bot');
    el<HTMLInputElement>('skill-workshop-bot-bot-b').click();
    await flushPromises();
    expect(q('skill-workshop-selected-count')?.textContent).toContain('已选 2 个 Bot');
  });

  it('keeps the modal open and shows the error (with findings) when save fails', async () => {
    const err = Object.assign(new Error('Secrets found'), {
      code: 'VALIDATION_ERROR',
      details: { findings: [{ kind: 'api_key', target: 'content', count: 1, hint: 'API key in content' }] },
    });
    const create = vi.fn().mockRejectedValue(err);
    const { wrapper: w } = mountModal({ create });
    await flushPromises();
    el('skill-workshop-save').click();
    await flushPromises();
    expect(q('skill-workshop-save-error')?.textContent).toContain('Secrets found');
    expect(q('skill-workshop-save-error')?.textContent).toContain('API key in content');
    expect(q('skill-workshop-modal')).not.toBeNull();
    expect(w.emitted('close')).toBeUndefined();
  });

  it('saves with explicit mountBotIds and closes on success', async () => {
    const create = vi.fn<(p: SkillsCreateParams) => Promise<SkillDto>>().mockResolvedValue(SAVED);
    const { wrapper: w } = mountModal({ create });
    await flushPromises();
    el('skill-workshop-save').click();
    await flushPromises();
    expect(create).toHaveBeenCalledWith({
      name: 'Deploy',
      slug: 'deploy',
      description: 'How to deploy',
      content: '# Steps\n\n- one',
      mountBotIds: ['bot-a'],
    });
    expect(w.emitted('created')?.[0]).toEqual([SAVED]);
    expect(w.emitted('close')).toHaveLength(1);
  });

  it('disables close while saving', async () => {
    const create = vi.fn().mockReturnValue(new Promise(() => undefined));
    mountModal({ create });
    await flushPromises();
    el('skill-workshop-save').click();
    await flushPromises();
    expect(el<HTMLButtonElement>('skill-workshop-close').disabled).toBe(true);
  });
});
