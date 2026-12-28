import { mount } from '@vue/test-utils';
import { describe, expect, it, vi } from 'vitest';
import { nextTick } from 'vue';
import type {
  AttentionItem,
  BotDto,
  DestructiveActionPreview,
  TaintSource,
  ToolCallProjection,
  UserDto,
} from '@bots/protocol';
import AppShell from '../src/components/AppShell.vue';
import AttentionApprovalCard from '../src/components/AttentionApprovalCard.vue';
import ExecutionApprovalCard from '../src/components/ExecutionApprovalCard.vue';
import {
  DESTRUCTIVE_MODE_LABELS,
  DESTRUCTIVE_PERMANENT_BANNER,
  DESTRUCTIVE_TARGET_KIND_LABELS,
  DESTRUCTIVE_TRUNCATED_WARNING,
  formatByteSize,
  formatDestructiveApproveLabel,
  formatDestructiveImpactSummary,
} from '../src/utils/activityFormat.js';
import { createTestClientState } from './support/test-client-state.js';

describe('Destructive Action Preview Formatting', () => {
  it('formats byte sizes with human-readable units and handles edge cases', () => {
    expect(formatByteSize(0)).toBe('0 B');
    expect(formatByteSize(-10)).toBe('0 B');
    expect(formatByteSize(Number.NaN)).toBe('0 B');
    expect(formatByteSize(512)).toBe('512 B');
    expect(formatByteSize(1024)).toBe('1 KB');
    expect(formatByteSize(1536)).toBe('1.5 KB');
    expect(formatByteSize(2 * 1024 * 1024)).toBe('2 MB');
    expect(formatByteSize(2.5 * 1024 * 1024)).toBe('2.5 MB');
    expect(formatByteSize(3 * 1024 * 1024 * 1024)).toBe('3 GB');
  });

  it('provides mode labels, button labels, target kind labels, and warning copy', () => {
    expect(DESTRUCTIVE_MODE_LABELS.trash).toBe('移至废纸篓 · 可恢复');
    expect(DESTRUCTIVE_MODE_LABELS.permanent).toBe('永久删除 · 不可恢复');
    expect(DESTRUCTIVE_PERMANENT_BANNER).toBe(
      '永久删除 · 不可恢复：文件将直接删除，无法从废纸篓恢复',
    );
    expect(DESTRUCTIVE_TRUNCATED_WARNING).toBe(
      '扫描已达上限，实际影响范围更大',
    );
    expect(formatDestructiveApproveLabel('trash')).toBe('移至废纸篓');
    expect(formatDestructiveApproveLabel('permanent')).toBe('确认永久删除');
    expect(DESTRUCTIVE_TARGET_KIND_LABELS).toEqual({
      file: '文件',
      dir: '目录',
      symlink: '符号链接',
    });
  });

  it('formats exact and truncated lower-bound impact summaries', () => {
    const exactPreview: DestructiveActionPreview = {
      mode: 'trash',
      targets: [{ path: '/Users/dev/tmp', kind: 'dir' }],
      fileCount: 12,
      dirCount: 2,
      symlinkCount: 0,
      totalBytes: 1536,
      samplePaths: ['/Users/dev/tmp/a.txt'],
      missingPaths: [],
      truncated: false,
    };
    expect(formatDestructiveImpactSummary(exactPreview)).toBe(
      '12 个文件 · 2 个目录 · 1.5 KB',
    );

    const truncatedWithSymlinks: DestructiveActionPreview = {
      ...exactPreview,
      fileCount: 4200,
      dirCount: 800,
      symlinkCount: 3,
      totalBytes: 2 * 1024 * 1024,
      truncated: true,
    };
    expect(formatDestructiveImpactSummary(truncatedWithSymlinks)).toBe(
      '至少 4200 个文件 · 至少 800 个目录 · 至少 3 个符号链接 · 至少 2 MB',
    );
  });
});

function makeDeleteToolCall(
  preview: DestructiveActionPreview,
  options?: {
    approvalId?: string;
    taintSource?: TaintSource;
    summary?: string;
  },
): ToolCallProjection {
  const approvalId = options?.approvalId ?? 'appr-del-1';
  return {
    id: `tc-${approvalId}`,
    name: 'mcp__computer__delete_path',
    status: 'awaiting_approval',
    summary: options?.summary ?? 'delete_path (trash): 12 files, 2 dirs, 1.5 KB',
    input: {
      paths: preview.targets.map((t) => t.path),
      permanent: preview.mode === 'permanent',
      rawSentinel: 'RAW_TOOL_INPUT_SHOULD_BE_HIDDEN',
    },
    approval: {
      approvalId,
      category: 'file_delete',
      machineId: 'mac-1',
      machineLabel: 'MacBook Pro',
      toolName: 'delete_path',
      summary:
        options?.summary ?? 'delete_path (trash): 12 files, 2 dirs, 1.5 KB',
      expiresAt: '2026-12-25T12:05:00.000Z',
      ...(options?.taintSource ? { taintSource: options.taintSource } : {}),
      destructivePreview: preview,
    },
  };
}

describe('ExecutionApprovalCard Destructive Preview Seam', () => {
  it('renders Trash mode structured preview, hides raw tool.input <pre> and allow-session, and emits allow_once/deny', async () => {
    const trashPreview: DestructiveActionPreview = {
      mode: 'trash',
      targets: [
        { path: '/Users/dev/Downloads/old-cache', kind: 'dir' },
        { path: '/Users/dev/Downloads/report.log', kind: 'file' },
      ],
      fileCount: 12,
      dirCount: 2,
      symlinkCount: 0,
      totalBytes: 1536,
      samplePaths: [
        '/Users/dev/Downloads/old-cache/index.bin',
        '/Users/dev/Downloads/report.log',
      ],
      missingPaths: [],
      truncated: false,
    };

    const wrapper = mount(ExecutionApprovalCard, {
      props: {
        toolCalls: [makeDeleteToolCall(trashPreview, { approvalId: 'appr-trash' })],
      },
    });

    const card = wrapper.get('[data-testid="execution-approval-card"]');
    expect(card.text()).toContain('删除文件');
    expect(card.find('pre').exists()).toBe(false);
    expect(card.text()).not.toContain('RAW_TOOL_INPUT_SHOULD_BE_HIDDEN');
    expect(card.find('[data-testid="approval-allow-session"]').exists()).toBe(
      false,
    );

    const panel = card.get('[data-testid="destructive-preview-panel"]');
    expect(panel.attributes('data-mode')).toBe('trash');
    expect(
      panel.get('[data-testid="destructive-preview-mode-badge"]').text(),
    ).toContain('移至废纸篓 · 可恢复');
    expect(
      panel.find('[data-testid="destructive-preview-permanent-banner"]').exists(),
    ).toBe(false);
    expect(
      panel.find('[data-testid="destructive-preview-truncated-warning"]').exists(),
    ).toBe(false);
    expect(
      panel.find('[data-testid="destructive-preview-missing"]').exists(),
    ).toBe(false);

    const metrics = panel.get('[data-testid="destructive-preview-metrics"]');
    expect(metrics.text()).toContain('12');
    expect(metrics.text()).toContain('2');
    expect(metrics.text()).toContain('1.5 KB');
    expect(metrics.text()).not.toContain('符号链接');

    const targets = panel.get('[data-testid="destructive-preview-targets"]');
    expect(targets.text()).toContain('/Users/dev/Downloads/old-cache');
    expect(targets.text()).toContain('目录');
    expect(targets.text()).toContain('/Users/dev/Downloads/report.log');
    expect(targets.text()).toContain('文件');

    const samples = panel.get('[data-testid="destructive-preview-samples"]');
    expect(samples.text()).toContain('/Users/dev/Downloads/old-cache/index.bin');

    const allowBtn = card.get('[data-testid="approval-allow-once"]');
    expect(allowBtn.text()).toBe('移至废纸篓');
    expect(allowBtn.classes()).not.toContain('bg-danger');

    await allowBtn.trigger('click');
    await card.get('[data-testid="approval-deny"]').trigger('click');

    expect(wrapper.emitted('resolveApproval')).toEqual([
      [{ approvalId: 'appr-trash', decision: 'allow_once' }],
      [{ approvalId: 'appr-trash', decision: 'deny' }],
    ]);

    wrapper.unmount();
  });

  it('renders Permanent danger mode with danger ring, irreversible banner, and danger-styled CTA', async () => {
    const permanentPreview: DestructiveActionPreview = {
      mode: 'permanent',
      targets: [{ path: '/Users/dev/project/secrets.env', kind: 'file' }],
      fileCount: 1,
      dirCount: 0,
      symlinkCount: 0,
      totalBytes: 512,
      samplePaths: ['/Users/dev/project/secrets.env'],
      missingPaths: [],
      truncated: false,
    };

    const wrapper = mount(ExecutionApprovalCard, {
      props: {
        toolCalls: [
          makeDeleteToolCall(permanentPreview, {
            approvalId: 'appr-perm',
            summary: 'delete_path (permanent): 1 file, 512 B',
          }),
        ],
      },
    });

    const card = wrapper.get('[data-testid="execution-approval-card"]');
    expect(card.classes()).toContain('ring-danger/50');
    expect(card.find('pre').exists()).toBe(false);
    expect(card.find('[data-testid="approval-allow-session"]').exists()).toBe(
      false,
    );

    const panel = card.get('[data-testid="destructive-preview-panel"]');
    expect(panel.attributes('data-mode')).toBe('permanent');
    expect(
      panel.get('[data-testid="destructive-preview-mode-badge"]').text(),
    ).toContain('永久删除 · 不可恢复');

    const dangerBanner = panel.get(
      '[data-testid="destructive-preview-permanent-banner"]',
    );
    expect(dangerBanner.attributes('role')).toBe('alert');
    expect(dangerBanner.text()).toContain(
      '永久删除 · 不可恢复：文件将直接删除，无法从废纸篓恢复',
    );

    const allowBtn = card.get('[data-testid="approval-allow-once"]');
    expect(allowBtn.text()).toBe('确认永久删除');
    expect(allowBtn.classes()).toContain('bg-danger');

    await allowBtn.trigger('click');
    expect(wrapper.emitted('resolveApproval')).toEqual([
      [{ approvalId: 'appr-perm', decision: 'allow_once' }],
    ]);

    wrapper.unmount();
  });

  it('renders truncated lower-bound warning, symlink count, missing paths, and tainted turn banner together', () => {
    const truncatedPreview: DestructiveActionPreview = {
      mode: 'trash',
      targets: [
        { path: '/Users/dev/big-repo', kind: 'dir' },
        { path: '/Users/dev/link-to-dist', kind: 'symlink' },
      ],
      fileCount: 4200,
      dirCount: 800,
      symlinkCount: 3,
      totalBytes: 2 * 1024 * 1024,
      samplePaths: ['/Users/dev/big-repo/node_modules/a.js'],
      missingPaths: ['/Users/dev/already-gone.txt'],
      truncated: true,
    };

    const wrapper = mount(ExecutionApprovalCard, {
      props: {
        toolCalls: [
          makeDeleteToolCall(truncatedPreview, {
            approvalId: 'appr-trunc-taint',
            taintSource: 'web',
          }),
        ],
      },
    });

    const card = wrapper.get('[data-testid="execution-approval-card"]');
    expect(card.find('[data-testid="approval-allow-session"]').exists()).toBe(
      false,
    );
    expect(card.find('pre').exists()).toBe(false);

    const taintBanner = card.get('[data-testid="approval-taint-banner"]');
    expect(taintBanner.text()).toContain('网络搜索/网页抓取');

    const metrics = card.get('[data-testid="destructive-preview-metrics"]');
    expect(metrics.text()).toContain('至少 4200');
    expect(metrics.text()).toContain('至少 800');
    expect(metrics.text()).toContain('符号链接 至少 3');
    expect(metrics.text()).toContain('至少 2 MB');

    const truncWarn = card.get(
      '[data-testid="destructive-preview-truncated-warning"]',
    );
    expect(truncWarn.text()).toContain('扫描已达上限，实际影响范围更大');

    const targets = card.get('[data-testid="destructive-preview-targets"]');
    expect(targets.text()).toContain('符号链接');
    expect(targets.text()).toContain('/Users/dev/link-to-dist');

    const missing = card.get('[data-testid="destructive-preview-missing"]');
    expect(missing.text()).toContain('/Users/dev/already-gone.txt');

    wrapper.unmount();
  });

  it('renders duplicate truncated 256-char paths without Vue duplicate-key warnings', () => {
    const truncatedDisplay = `/Users/dev/${'a'.repeat(242)}...`;
    const dupPreview: DestructiveActionPreview = {
      mode: 'trash',
      targets: [
        { path: truncatedDisplay, kind: 'file' },
        { path: truncatedDisplay, kind: 'file' },
      ],
      fileCount: 2,
      dirCount: 0,
      symlinkCount: 0,
      totalBytes: 2048,
      samplePaths: [truncatedDisplay, truncatedDisplay],
      missingPaths: [truncatedDisplay, truncatedDisplay],
      truncated: false,
    };

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const execWrapper = mount(ExecutionApprovalCard, {
        props: {
          toolCalls: [makeDeleteToolCall(dupPreview, { approvalId: 'appr-dup' })],
        },
      });
      expect(
        execWrapper.findAll('[data-testid="destructive-preview-targets"] li'),
      ).toHaveLength(2);
      expect(
        execWrapper.findAll('[data-testid="destructive-preview-samples"] li'),
      ).toHaveLength(2);
      expect(
        execWrapper.findAll('[data-testid="destructive-preview-missing"] li'),
      ).toHaveLength(2);
      execWrapper.unmount();

      const attWrapper = mount(AttentionApprovalCard, {
        props: {
          item: makeDeleteAttentionItem(dupPreview, {
            approvalId: 'appr-att-dup',
          }),
          sessionLabel: 'Prime',
          nowMs: Date.parse(NOW_ISO),
          submitting: false,
        },
      });
      expect(
        attWrapper.findAll(
          '[data-testid="attention-destructive-targets-appr-att-dup"] li',
        ),
      ).toHaveLength(2);
      attWrapper.unmount();

      expect(warnSpy).not.toHaveBeenCalled();
    } finally {
      warnSpy.mockRestore();
    }
  });
});

const NOW_ISO = '2026-12-25T12:00:00.000Z';
const EXPIRES_ISO = '2026-12-25T12:05:00.000Z';

const USER: UserDto = {
  id: 'user-1',
  email: 'dev@bots.local',
  displayName: 'Dev User',
  createdAt: NOW_ISO,
};

const PRIME_BOT: BotDto = {
  id: 'bot-prime',
  userId: 'user-1',
  name: 'Prime',
  description: 'Default personal Bot',
  avatar: 'sparkles',
  systemPrompt: 'Helpful assistant.',
  memoryNotes: '',
  executionEnabled: true,
  webSearchEnabled: true,
  targetPreference: 'auto',
  secretIds: [],
  skillIds: [],
  isDefault: true,
  createdAt: NOW_ISO,
  updatedAt: NOW_ISO,
};

function makeDeleteAttentionItem(
  preview: DestructiveActionPreview,
  options?: {
    approvalId?: string;
    taintSource?: TaintSource;
    summary?: string;
  },
): AttentionItem {
  const approvalId = options?.approvalId ?? 'appr-att-del-1';
  return {
    kind: 'execution_approval',
    approvalId,
    sessionId: PRIME_BOT.id,
    runId: `run-${approvalId}`,
    machineId: 'mac-1',
    machineLabel: 'MacBook Pro',
    toolName: 'delete_path',
    category: 'file_delete',
    summary:
      options?.summary ??
      `delete_path (${preview.mode}): ${preview.fileCount} files`,
    expiresAt: EXPIRES_ISO,
    createdAt: NOW_ISO,
    ...(options?.taintSource ? { taintSource: options.taintSource } : {}),
    destructivePreview: preview,
  };
}

describe('AttentionApprovalCard Destructive Preview Seam', () => {
  it('renders compact Trash preview, hides allow-session, and emits resolve allow_once/deny', async () => {
    const trashPreview: DestructiveActionPreview = {
      mode: 'trash',
      targets: [
        { path: '/Users/dev/Downloads/a.tmp', kind: 'file' },
        { path: '/Users/dev/Downloads/b.tmp', kind: 'file' },
        { path: '/Users/dev/Downloads/c.tmp', kind: 'file' },
        { path: '/Users/dev/Downloads/d.tmp', kind: 'file' },
      ],
      fileCount: 4,
      dirCount: 0,
      symlinkCount: 0,
      totalBytes: 4096,
      samplePaths: ['/Users/dev/Downloads/a.tmp'],
      missingPaths: ['/Users/dev/Downloads/gone.tmp'],
      truncated: false,
    };

    const item = makeDeleteAttentionItem(trashPreview, {
      approvalId: 'appr-att-trash',
    });

    const wrapper = mount(AttentionApprovalCard, {
      props: {
        item,
        sessionLabel: 'Prime',
        nowMs: Date.parse(NOW_ISO),
        submitting: false,
      },
    });

    const card = wrapper.get('[data-testid="attention-card-appr-att-trash"]');
    expect(card.text()).toContain('删除文件');
    expect(
      card.find('[data-testid="attention-allow-session-appr-att-trash"]').exists(),
    ).toBe(false);

    const previewEl = card.get(
      '[data-testid="attention-destructive-preview-appr-att-trash"]',
    );
    expect(previewEl.attributes('data-mode')).toBe('trash');
    expect(
      previewEl.get('[data-testid="attention-destructive-mode-appr-att-trash"]').text(),
    ).toContain('移至废纸篓 · 可恢复');
    expect(
      previewEl
        .find('[data-testid="attention-destructive-permanent-banner-appr-att-trash"]')
        .exists(),
    ).toBe(false);
    expect(
      previewEl
        .get('[data-testid="attention-destructive-summary-appr-att-trash"]')
        .text(),
    ).toContain('4 个文件 · 0 个目录 · 4 KB');

    const targetsEl = previewEl.get(
      '[data-testid="attention-destructive-targets-appr-att-trash"]',
    );
    expect(targetsEl.text()).toContain('/Users/dev/Downloads/a.tmp');
    expect(targetsEl.text()).toContain('其余 1 项');

    const missingEl = previewEl.get(
      '[data-testid="attention-destructive-missing-appr-att-trash"]',
    );
    expect(missingEl.text()).toContain('1');

    const allowBtn = card.get(
      '[data-testid="attention-allow-once-appr-att-trash"]',
    );
    expect(allowBtn.text()).toBe('移至废纸篓');
    expect(allowBtn.classes()).not.toContain('bg-danger');

    await allowBtn.trigger('click');
    await card.get('[data-testid="attention-deny-appr-att-trash"]').trigger('click');

    expect(wrapper.emitted('resolve')).toEqual([['allow_once'], ['deny']]);
    wrapper.unmount();
  });

  it('renders Permanent danger mode, truncated warning, and taint banner in AttentionApprovalCard and via AppShell', async () => {
    const permTruncPreview: DestructiveActionPreview = {
      mode: 'permanent',
      targets: [{ path: '/Users/dev/archive', kind: 'dir' }],
      fileCount: 500,
      dirCount: 12,
      symlinkCount: 2,
      totalBytes: 10 * 1024 * 1024,
      samplePaths: ['/Users/dev/archive/db.sqlite'],
      missingPaths: [],
      truncated: true,
    };

    const item = makeDeleteAttentionItem(permTruncPreview, {
      approvalId: 'appr-att-perm',
      taintSource: 'browser',
    });

    const state = createTestClientState({
      user: USER,
      bots: [PRIME_BOT],
      selectedSessionId: PRIME_BOT.id,
      attentionItems: [item],
    });

    const wrapper = mount(AppShell, {
      props: { state },
    });

    await wrapper.get('[data-testid="topbar-activity-btn"]').trigger('click');
    await nextTick();

    const card = wrapper.get('[data-testid="attention-card-appr-att-perm"]');
    expect(card.classes()).toContain('border-danger/50');
    expect(
      card.find('[data-testid="attention-allow-session-appr-att-perm"]').exists(),
    ).toBe(false);
    expect(
      card.get('[data-testid="attention-taint-banner-appr-att-perm"]').text(),
    ).toContain('网页浏览内容');

    const previewEl = card.get(
      '[data-testid="attention-destructive-preview-appr-att-perm"]',
    );
    expect(previewEl.attributes('data-mode')).toBe('permanent');
    expect(
      previewEl
        .get('[data-testid="attention-destructive-permanent-banner-appr-att-perm"]')
        .text(),
    ).toContain('永久删除 · 不可恢复：文件将直接删除，无法从废纸篓恢复');
    expect(
      previewEl
        .get('[data-testid="attention-destructive-summary-appr-att-perm"]')
        .text(),
    ).toContain('至少 500 个文件 · 至少 12 个目录 · 至少 2 个符号链接 · 至少 10 MB');
    expect(
      previewEl
        .get('[data-testid="attention-destructive-truncated-appr-att-perm"]')
        .text(),
    ).toContain('扫描已达上限，实际影响范围更大');

    const allowBtn = card.get(
      '[data-testid="attention-allow-once-appr-att-perm"]',
    );
    expect(allowBtn.text()).toBe('确认永久删除');
    expect(allowBtn.classes()).toContain('bg-danger');

    await allowBtn.trigger('click');
    expect(wrapper.emitted('resolveApproval')).toEqual([
      [
        {
          sessionId: PRIME_BOT.id,
          runId: 'run-appr-att-perm',
          approvalId: 'appr-att-perm',
          decision: 'allow_once',
        },
      ],
    ]);

    wrapper.unmount();
  });
});
