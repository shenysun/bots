import { afterEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import {
  ClientApiError,
  previewImport as clientPreviewImport,
  type DownloadExportBundleResult,
  type PlatformBridge,
} from '@bots/client-core';
import {
  PORTABILITY_MAX_BUNDLE_BYTES,
  type BotDto,
  type ExportPreviewResult,
  type ImportApplyResult,
  type ImportPreviewResult,
  type UserDto,
} from '@bots/protocol';
import AccountSettingsDrawer from '../src/components/AccountSettingsDrawer.vue';
import AppShell from '../src/components/AppShell.vue';
import ExportBundleDialog from '../src/components/ExportBundleDialog.vue';
import ImportBundleDialog from '../src/components/ImportBundleDialog.vue';
import ProfileDrawer from '../src/components/ProfileDrawer.vue';
import {
  usePortability,
  type PortabilityActions,
} from '../src/composables/usePortability.js';
import { createTestClientState } from './support/test-client-state.js';

const NOW = '2026-12-29T00:00:00.000Z';
const READY_TARGET = { kind: 'cloud_sandbox', status: 'ready', label: 'Cloud Sandbox' } as const;
const TEST_USER: UserDto = { id: 'u1', email: 'dev@example.com', displayName: 'Dev User', createdAt: NOW };

function makeBot(overrides: Partial<BotDto> = {}): BotDto {
  return {
    id: 'bot-1', userId: 'u1', name: 'Prime', description: 'Default Bot', avatar: 'sparkles',
    systemPrompt: 'You are Prime.', memoryNotes: '', executionEnabled: true, webSearchEnabled: true,
    targetPreference: 'auto', connectorIds: [], skillIds: [], secretIds: [], isDefault: true,
    archivedAt: null, createdAt: NOW, updatedAt: NOW, ...overrides,
  };
}

function makeExportPreview(overrides: Partial<ExportPreviewResult> = {}): ExportPreviewResult {
  return {
    schemaVersion: 1, scope: 'workspace', filename: 'workspace-bundle.yaml',
    byteSize: 2048, maxBytes: PORTABILITY_MAX_BUNDLE_BYTES, blocked: false,
    counts: { bots: 2, skills: 3, groups: 1, routines: 2, connectors: 1, secrets: 1 },
    omitted: { archivedBots: 1, archivedGroups: 1, archivedGroupMembers: 1, emptyGroups: 0, emptyGroupRoutines: 0 },
    safetyFindings: [], limitErrors: [], warnings: [], ...overrides,
  };
}

function makeImportPreview(overrides: Partial<ImportPreviewResult> = {}): ImportPreviewResult {
  return {
    schemaVersion: 1, scope: 'workspace', mode: 'merge', recommendedMode: 'merge',
    byteSize: 1024, blocked: false,
    counts: {
      botsCreated: 1, botsUpdated: 1, skillsCreated: 1, skillsUpdated: 1,
      groupsCreated: 0, groupsUpdated: 1, routinesCreated: 1, routinesUpdated: 1,
    },
    skills: [
      { action: 'update', sourceSlug: 'pr-review', targetSlug: 'pr-review', name: 'PR Review', existingSkillId: 'skill-1', renamed: false },
      { action: 'create', sourceSlug: 'release-notes', targetSlug: 'release-notes-2', name: 'Release Notes', renamed: true },
    ],
    bots: [
      {
        action: 'update', bundleKey: 'prime', sourceName: 'Prime', targetName: 'Prime', existingBotId: 'bot-1',
        isDefault: true, renamed: false, ambiguousFallback: false,
        addedSkills: ['release-notes-2'], unmountedSkills: ['legacy-skill'], keptSkills: ['pr-review'],
        preservedConnectorsCount: 1, preservedSecretsCount: 2,
      },
      {
        action: 'create', bundleKey: 'helper', sourceName: 'Helper', targetName: 'Helper (Copy)',
        isDefault: false, renamed: true, ambiguousFallback: true,
        addedSkills: [], unmountedSkills: [], keptSkills: [],
        preservedConnectorsCount: 0, preservedSecretsCount: 0,
      },
    ],
    groups: [
      {
        action: 'update', bundleKey: 'eng-team', sourceName: 'Eng Team', targetName: 'Eng Team',
        existingGroupId: 'grp-1', renamed: false, ambiguousFallback: false,
        addedMembers: ['Helper (Copy)'], removedMembers: ['Old Bot'],
      },
    ],
    routines: [
      {
        action: 'create', name: 'Nightly Digest', targetType: 'group', targetName: 'Eng Team',
        triggerKind: 'schedule', resultingEnabled: false, ambiguousFallback: false,
        disabledReason: 'new_routine', requiresWebhookRotation: false,
      },
      {
        action: 'update', name: 'Deploy Hook', existingRoutineId: 'rt-1', targetType: 'bot',
        targetName: 'Prime', triggerKind: 'webhook', resultingEnabled: false, ambiguousFallback: false,
        disabledReason: 'schedule_to_webhook', requiresWebhookRotation: true,
      },
    ],
    connectors: [
      { slug: 'github', name: 'GitHub MCP', transport: 'http', authType: 'oauth2', url: 'https://mcp.github.com', status: 'existing', referencedByBots: ['Prime'] },
      { slug: 'linear', name: 'Linear MCP', transport: 'http', authType: 'headers', url: 'https://mcp.linear.app', status: 'missing', referencedByBots: ['Helper (Copy)'] },
    ],
    secrets: [
      { name: 'GITHUB_TOKEN', description: 'GitHub PAT', targetScope: 'both', status: 'existing', referencedByBots: ['Prime'] },
      { name: 'LINEAR_API_KEY', description: 'Linear key', targetScope: 'cloud_sandbox', status: 'missing', referencedByBots: ['Helper (Copy)'] },
    ],
    webhookChecklist: [
      { routineName: 'Deploy Hook', routineId: 'rt-1', targetName: 'Prime', reason: 'schedule_to_webhook' },
    ],
    safetyFindings: [], limitErrors: [], validationErrors: [], warnings: [],
    ...overrides,
  };
}

function makeImportApply(overrides: Partial<ImportApplyResult> = {}): ImportApplyResult {
  const base = makeImportPreview();
  return {
    schemaVersion: 1, scope: base.scope, mode: base.mode, counts: base.counts,
    skills: base.skills, bots: base.bots, groups: base.groups, routines: base.routines,
    connectors: base.connectors, secrets: base.secrets,
    webhookChecklist: base.webhookChecklist, warnings: base.warnings, ...overrides,
  };
}

function makePortabilityActions(overrides: Partial<PortabilityActions> = {}): PortabilityActions {
  return {
    previewExport: vi.fn(async () => makeExportPreview()),
    downloadExport: vi.fn(async () => ({
      blob: new Blob(['schemaVersion: 1\n'], { type: 'application/yaml' }),
      text: 'schemaVersion: 1\n',
      filename: 'workspace-bundle.yaml',
      contentType: 'application/yaml',
    })),
    previewImport: vi.fn(async () => makeImportPreview()),
    applyImport: vi.fn(async () => makeImportApply()),
    ...overrides,
  };
}

describe('Portability UI Seam', () => {
  const wrappers: Array<ReturnType<typeof mount>> = [];
  const originalCreateObjectURL = URL.createObjectURL;
  const originalRevokeObjectURL = URL.revokeObjectURL;

  afterEach(() => {
    for (const w of wrappers) w.unmount();
    wrappers.length = 0;
    document.body.innerHTML = '';
    URL.createObjectURL = originalCreateObjectURL;
    URL.revokeObjectURL = originalRevokeObjectURL;
    vi.restoreAllMocks();
  });

  it('ProfileDrawer shows ProfileExportAction for active bots and hides it for archived bots', async () => {
    const activeWrapper = mount(ProfileDrawer, {
      props: { bot: makeBot({ id: 'bot-active', isDefault: false, archivedAt: null }), open: true, executionTargetStatus: READY_TARGET },
      attachTo: document.body,
    });
    wrappers.push(activeWrapper);

    const exportBtn = activeWrapper.find('[data-testid="profile-export-btn"]');
    expect(exportBtn.exists()).toBe(true);
    await exportBtn.trigger('click');
    expect(activeWrapper.emitted('exportBot')).toEqual([['bot-active']]);

    const archivedWrapper = mount(ProfileDrawer, {
      props: { bot: makeBot({ id: 'bot-archived', isDefault: false, archivedAt: NOW }), open: true, executionTargetStatus: READY_TARGET },
      attachTo: document.body,
    });
    wrappers.push(archivedWrapper);
    expect(archivedWrapper.find('[data-testid="profile-export-btn"]').exists()).toBe(false);
  });

  it('AccountSettingsDrawer renders PortabilitySection and emits workspace export/import events', async () => {
    const state = createTestClientState({ user: TEST_USER });
    const wrapper = mount(AccountSettingsDrawer, {
      props: { open: true, user: state.user, wsStatus: state.wsStatus },
      attachTo: document.body,
    });
    wrappers.push(wrapper);

    expect(wrapper.find('[data-testid="portability-section"]').exists()).toBe(true);
    await wrapper.get('[data-testid="workspace-export-btn"]').trigger('click');
    await wrapper.get('[data-testid="workspace-import-btn"]').trigger('click');
    expect(wrapper.emitted('exportWorkspace')).toHaveLength(1);
    expect(wrapper.emitted('importBundle')).toHaveLength(1);
  });

  it('ExportBundleDialog renders counts, omitted archived summary, byte budget, warnings, and triggers .yaml download', async () => {
    const createObjectURL = vi.fn(() => 'blob:mock-yaml');
    const revokeObjectURL = vi.fn();
    URL.createObjectURL = createObjectURL;
    URL.revokeObjectURL = revokeObjectURL;
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);

    const actions = makePortabilityActions({
      previewExport: vi.fn(async () =>
        makeExportPreview({
          safetyFindings: [{
            kind: 'email', severity: 'warn', entityType: 'bot', entityKey: 'prime',
            entityName: 'Prime', field: 'systemPrompt', count: 1, hint: 'Detected email address',
          }],
          warnings: [{
            code: 'private_connector_url_blanked',
            message: 'Private connector URL was blanked for safe export',
            entityType: 'connector', entityKey: 'local-mcp', entityName: 'Local MCP',
          }],
        }),
      ),
    });

    const wrapper = mount(ExportBundleDialog, {
      props: { open: true, scope: 'workspace', portability: actions },
      attachTo: document.body,
    });
    wrappers.push(wrapper);
    await flushPromises();

    const dialog = document.body.querySelector('[data-testid="export-bundle-dialog"]')!;
    expect(dialog.querySelector('[data-testid="export-count-bots"]')?.textContent).toContain('2');
    expect(dialog.querySelector('[data-testid="export-count-skills"]')?.textContent).toContain('3');
    expect(dialog.querySelector('[data-testid="export-bundle-omitted"]')?.textContent).toContain('1');
    expect(dialog.querySelector('[data-testid="export-bundle-size"]')?.textContent).toContain('6');
    expect(dialog.querySelectorAll('[data-testid="export-warning-item"]').length).toBe(2);

    const downloadBtn = dialog.querySelector('[data-testid="export-bundle-download-btn"]') as HTMLButtonElement;
    expect(downloadBtn.disabled).toBe(false);
    downloadBtn.click();
    await flushPromises();

    expect(actions.downloadExport).toHaveBeenCalledWith({ scope: 'workspace' });
    expect(createObjectURL).toHaveBeenCalledTimes(1);
    expect(clickSpy).toHaveBeenCalledTimes(1);
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:mock-yaml');
  });

  it('ExportBundleDialog blocks download on secret/limit findings and surfaces download 422 details', async () => {
    const actions = makePortabilityActions({
      previewExport: vi.fn(async () =>
        makeExportPreview({
          blocked: true,
          byteSize: PORTABILITY_MAX_BUNDLE_BYTES + 128,
          safetyFindings: [{
            kind: 'api_key', severity: 'block', entityType: 'bot', entityKey: 'prime',
            entityName: 'Prime', field: 'systemPrompt', count: 1, hint: 'Detected OpenAI API key',
          }],
          limitErrors: [{
            code: 'bundle_too_large', message: 'Bundle exceeds 6 MiB limit',
            actual: PORTABILITY_MAX_BUNDLE_BYTES + 128, limit: PORTABILITY_MAX_BUNDLE_BYTES,
            unit: 'bytes', guidance: 'Export individual bots instead.',
          }],
        }),
      ),
    });

    const wrapper = mount(ExportBundleDialog, {
      props: { open: true, scope: 'bot', botId: 'bot-1', botName: 'Prime', portability: actions },
      attachTo: document.body,
    });
    wrappers.push(wrapper);
    await flushPromises();

    const dialog = document.body.querySelector('[data-testid="export-bundle-dialog"]')!;
    expect(dialog.querySelectorAll('[data-testid="export-blocker-item"]').length).toBe(2);
    expect(dialog.textContent).toContain('Export individual bots instead.');
    expect((dialog.querySelector('[data-testid="export-bundle-download-btn"]') as HTMLButtonElement).disabled).toBe(true);

    // TOCTOU 422 on download when preview originally passed
    const toctouActions = makePortabilityActions({
      downloadExport: vi.fn(async () => {
        throw new ClientApiError('VALIDATION_ERROR', '检测到高风险凭据，已阻止导出', 422, {
          findings: [{
            kind: 'bearer_token', severity: 'block', entityType: 'skill', entityKey: 'deploy',
            entityName: 'Deploy', field: 'content', count: 1, hint: 'Detected Bearer token',
          }],
        });
      }),
    });
    const wrapper2 = mount(ExportBundleDialog, {
      props: { open: true, scope: 'workspace', portability: toctouActions },
      attachTo: document.body,
    });
    wrappers.push(wrapper2);
    await flushPromises();

    const secondDialog = document.body.querySelectorAll('[data-testid="export-bundle-dialog"]')[1]!;
    (secondDialog.querySelector('[data-testid="export-bundle-download-btn"]') as HTMLButtonElement).click();
    await flushPromises();

    expect(secondDialog.querySelector('[data-testid="export-bundle-error"]')?.textContent).toContain('检测到高风险凭据');
    expect(secondDialog.querySelector('[data-testid="export-bundle-blockers"]')?.textContent).toContain('Deploy');
  });

  it('ImportBundleDialog auto-defaults mode by scope (bot -> clone, workspace -> merge) and re-previews on toggle', async () => {
    const previewImport = vi.fn<PortabilityActions['previewImport']>()
      .mockResolvedValueOnce(makeImportPreview({ scope: 'bot', mode: 'clone', recommendedMode: 'clone' }))
      .mockResolvedValueOnce(makeImportPreview({ scope: 'bot', mode: 'merge', recommendedMode: 'clone' }));
    const wrapper = mount(ImportBundleDialog, {
      props: { open: true, portability: makePortabilityActions({ previewImport }) },
      attachTo: document.body,
    });
    wrappers.push(wrapper);
    await flushPromises();

    const dialog = document.body.querySelector('[data-testid="import-bundle-dialog"]')!;
    const textarea = dialog.querySelector('[data-testid="import-content-textarea"]') as HTMLTextAreaElement;
    textarea.value = 'schemaVersion: 1\nscope: bot\nbots: []\n';
    textarea.dispatchEvent(new Event('input'));
    await flushPromises();

    (dialog.querySelector('[data-testid="import-preview-btn"]') as HTMLButtonElement).click();
    await flushPromises();

    expect(previewImport).toHaveBeenNthCalledWith(1, { content: 'schemaVersion: 1\nscope: bot\nbots: []\n' });
    const cloneBtn = dialog.querySelector('[data-testid="import-mode-clone-btn"]') as HTMLButtonElement;
    const mergeBtn = dialog.querySelector('[data-testid="import-mode-merge-btn"]') as HTMLButtonElement;
    expect(cloneBtn.getAttribute('aria-pressed')).toBe('true');
    expect(mergeBtn.getAttribute('aria-pressed')).toBe('false');

    mergeBtn.click();
    await flushPromises();
    expect(previewImport).toHaveBeenNthCalledWith(2, { content: 'schemaVersion: 1\nscope: bot\nbots: []\n', mode: 'merge' });
    expect(mergeBtn.getAttribute('aria-pressed')).toBe('true');
  });

  it('ImportBundleDialog handles file upload, renders diff, gates blockers, applies, shows checklist, and surfaces 429 errors', async () => {
    const previewImport = vi.fn<PortabilityActions['previewImport']>()
      .mockResolvedValueOnce(makeImportPreview())
      .mockResolvedValueOnce(makeImportPreview({
        blocked: true,
        safetyFindings: [{
          kind: 'private_key', severity: 'block', entityType: 'skill', entityKey: 'ssh-helper',
          entityName: 'SSH Helper', field: 'content', count: 1, hint: 'Detected PEM private key',
        }],
        limitErrors: [{
          code: 'max_skills_per_user', message: 'Skill quota exceeded (101 / 100)',
          actual: 101, limit: 100, unit: 'count',
        }],
      }));
    const applyImport = vi.fn<PortabilityActions['applyImport']>()
      .mockRejectedValueOnce(new ClientApiError('RATE_LIMITED', '已有导入任务正在执行', 429))
      .mockResolvedValueOnce(makeImportApply());

    const wrapper = mount(ImportBundleDialog, {
      props: { open: true, portability: makePortabilityActions({ previewImport, applyImport }) },
      attachTo: document.body,
    });
    wrappers.push(wrapper);
    await flushPromises();

    const dialog = document.body.querySelector('[data-testid="import-bundle-dialog"]')!;
    const fileInput = dialog.querySelector('[data-testid="import-file-input"]') as HTMLInputElement;
    const bundleText = '{"schemaVersion":1,"scope":"workspace","bots":[]}';
    const file = new File([bundleText], 'workspace-backup.json', { type: 'application/json' });
    Object.defineProperty(file, 'text', { value: async () => bundleText });
    Object.defineProperty(fileInput, 'files', { value: [file], configurable: true });
    fileInput.dispatchEvent(new Event('change'));
    await flushPromises();

    expect(dialog.querySelector('[data-testid="import-file-name"]')?.textContent).toContain('workspace-backup.json');
    expect(dialog.querySelector('[data-testid="import-mode-merge-btn"]')?.getAttribute('aria-pressed')).toBe('true');

    const diffSummary = dialog.querySelector('[data-testid="import-diff-summary"]')!;
    expect(diffSummary.querySelector('[data-testid="import-bot-unmounted-skills"]')?.textContent).toContain('legacy-skill');
    expect(diffSummary.querySelector('[data-testid="import-group-member-diff"]')?.textContent).toContain('Helper (Copy)');
    expect(diffSummary.querySelector('[data-testid="import-group-member-diff"]')?.textContent).toContain('Old Bot');
    expect(diffSummary.querySelector('[data-testid="import-diff-bots"]')?.textContent).toContain('重名歧义');
    expect(diffSummary.querySelector('[data-testid="import-diff-routines"]')?.textContent).toContain('Deploy Hook');

    // First apply hits 429 RATE_LIMITED -> shows alert, keeps preview interactive
    const applyBtn = dialog.querySelector('[data-testid="import-apply-btn"]') as HTMLButtonElement;
    applyBtn.click();
    await flushPromises();
    expect(dialog.querySelector('[data-testid="import-bundle-error"]')?.textContent).toContain('已有导入任务正在执行');

    // Retry apply succeeds -> shows post-import checklist
    applyBtn.click();
    await flushPromises();
    expect(applyImport).toHaveBeenCalledWith({ content: bundleText, mode: 'merge' });
    const resultPanel = dialog.querySelector('[data-testid="import-result-panel"]')!;
    expect(resultPanel.querySelector('[data-testid="import-checklist-connectors"]')?.textContent).toContain('GitHub MCP');
    expect(resultPanel.querySelector('[data-testid="import-checklist-connectors"]')?.textContent).toContain('Linear MCP');
    expect(resultPanel.querySelector('[data-testid="import-checklist-secrets"]')?.textContent).toContain('GITHUB_TOKEN');
    expect(resultPanel.querySelector('[data-testid="import-checklist-secrets"]')?.textContent).toContain('LINEAR_API_KEY');
    expect(resultPanel.querySelector('[data-testid="import-checklist-webhooks"]')?.textContent).toContain('Deploy Hook');

    // Blocker gating test
    const blockedWrapper = mount(ImportBundleDialog, {
      props: { open: true, portability: makePortabilityActions({ previewImport }) },
      attachTo: document.body,
    });
    wrappers.push(blockedWrapper);
    await flushPromises();

    const blockedDialog = document.body.querySelectorAll('[data-testid="import-bundle-dialog"]')[1]!;
    const blockedTextarea = blockedDialog.querySelector('[data-testid="import-content-textarea"]') as HTMLTextAreaElement;
    blockedTextarea.value = 'schemaVersion: 1\nscope: workspace\n';
    blockedTextarea.dispatchEvent(new Event('input'));
    await flushPromises();
    (blockedDialog.querySelector('[data-testid="import-preview-btn"]') as HTMLButtonElement).click();
    await flushPromises();

    expect(blockedDialog.querySelectorAll('[data-testid="import-blocker-item"]').length).toBe(2);
    expect((blockedDialog.querySelector('[data-testid="import-apply-btn"]') as HTMLButtonElement).disabled).toBe(true);
  });

  it('fences stale export download and import apply settlements after reset or content change', async () => {
    const createObjectURL = vi.fn(() => 'blob:stale');
    const revokeObjectURL = vi.fn();
    URL.createObjectURL = createObjectURL;
    URL.revokeObjectURL = revokeObjectURL;
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);

    let resolveDownload1!: (value: DownloadExportBundleResult) => void;
    let rejectDownload2!: (err: unknown) => void;
    let downloadCall = 0;

    let resolveApply1!: (value: ImportApplyResult) => void;
    let resolveApply2!: (value: ImportApplyResult) => void;
    let applyCall = 0;

    const actions = makePortabilityActions({
      downloadExport: vi.fn<PortabilityActions['downloadExport']>(
        () =>
          new Promise<DownloadExportBundleResult>((resolve, reject) => {
            downloadCall += 1;
            if (downloadCall === 1) resolveDownload1 = resolve;
            else rejectDownload2 = reject;
          }),
      ),
      applyImport: vi.fn<PortabilityActions['applyImport']>(
        () =>
          new Promise<ImportApplyResult>((resolve) => {
            applyCall += 1;
            if (applyCall === 1) resolveApply1 = resolve;
            else resolveApply2 = resolve;
          }),
      ),
    });

    const state = usePortability(() => actions);

    // 1. Export download fenced against resetExport + newer download
    await state.loadExportPreview({ scope: 'workspace' });
    const firstDownload = state.runExportDownload({ scope: 'workspace' });
    expect(state.exportDownloading.value).toBe(true);

    // Reset while download #1 is in flight, then start download #2
    state.resetExport();
    expect(state.exportDownloading.value).toBe(false);
    await state.loadExportPreview({ scope: 'workspace' });
    const secondDownload = state.runExportDownload({ scope: 'workspace' });
    expect(state.exportDownloading.value).toBe(true);

    // Stale download #1 settles: must not trigger blob download or clear download #2's loading flag
    resolveDownload1({
      blob: new Blob(['stale'], { type: 'application/yaml' }),
      text: 'stale',
      filename: 'stale.yaml',
      contentType: 'application/yaml',
    });
    expect(await firstDownload).toBe(false);
    expect(createObjectURL).not.toHaveBeenCalled();
    expect(clickSpy).not.toHaveBeenCalled();
    expect(state.exportDownloading.value).toBe(true);

    // Reset while download #2 is in flight, then reject download #2: must not set error
    state.resetExport();
    rejectDownload2(new ClientApiError('VALIDATION_ERROR', 'stale error', 422));
    expect(await secondDownload).toBe(false);
    expect(state.exportError.value).toBeNull();
    expect(state.exportDownloading.value).toBe(false);

    // 2. Import apply fenced against setImportContent and resetImport
    state.setImportContent('schemaVersion: 1\nscope: workspace\n');
    await state.runImportPreview();
    const firstApply = state.runImportApply();
    expect(state.importApplying.value).toBe(true);

    // Replacing content while apply #1 is in flight fences apply #1
    state.setImportContent('schemaVersion: 1\nscope: bot\n');
    expect(state.importApplying.value).toBe(false);
    await state.runImportPreview();
    const secondApply = state.runImportApply();
    expect(state.importApplying.value).toBe(true);

    // Stale apply #1 settles: must not write importResult or clear apply #2's flag
    resolveApply1(makeImportApply({ mode: 'merge' }));
    expect(await firstApply).toBeNull();
    expect(state.importResult.value).toBeNull();
    expect(state.importApplying.value).toBe(true);

    // Reset while apply #2 is in flight: stale apply #2 must also be ignored
    state.resetImport();
    resolveApply2(makeImportApply({ mode: 'clone' }));
    expect(await secondApply).toBeNull();
    expect(state.importResult.value).toBeNull();
    expect(state.importApplying.value).toBe(false);
  });

  it('ImportBundleDialog surfaces > 6 MiB client-side PAYLOAD_TOO_LARGE as a structured blocker without raw Zod JSON', async () => {
    const fetchMock = vi.fn<typeof fetch>();
    const bridge: PlatformBridge = {
      fetch: fetchMock,
      createWebSocket: () => {
        throw new Error('not used');
      },
      storage: {
        getItem: () => null,
        setItem: () => undefined,
        removeItem: () => undefined,
      },
      randomUUID: () => 'uuid-ui',
    };
    const actions = makePortabilityActions({
      previewImport: (request, options) =>
        clientPreviewImport('https://api.example.com', bridge, request, options),
    });

    const wrapper = mount(ImportBundleDialog, {
      props: { open: true, portability: actions },
      attachTo: document.body,
    });
    wrappers.push(wrapper);
    await flushPromises();

    const dialog = document.body.querySelector('[data-testid="import-bundle-dialog"]')!;
    const fileInput = dialog.querySelector('[data-testid="import-file-input"]') as HTMLInputElement;
    const oversizedText = 'x'.repeat(PORTABILITY_MAX_BUNDLE_BYTES + 64);
    const file = new File(['placeholder'], 'huge-bundle.yaml', { type: 'application/yaml' });
    Object.defineProperty(file, 'text', { value: async () => oversizedText });
    Object.defineProperty(fileInput, 'files', { value: [file], configurable: true });
    fileInput.dispatchEvent(new Event('change'));
    await flushPromises();

    expect(fetchMock).not.toHaveBeenCalled();
    const errorText = dialog.querySelector('[data-testid="import-bundle-error"]')?.textContent ?? '';
    expect(errorText).toContain('6 MiB');
    expect(errorText).not.toContain('"code"');
    const blockers = dialog.querySelectorAll('[data-testid="import-blocker-item"]');
    expect(blockers.length).toBe(1);
    expect(blockers[0]?.textContent).toContain('6 MiB');
    expect((dialog.querySelector('[data-testid="import-apply-btn"]') as HTMLButtonElement).disabled).toBe(true);
  });

  it('AppShell wires ProfileDrawer export and AccountSettingsDrawer export/import overlays end-to-end', async () => {
    const state = createTestClientState({
      user: TEST_USER,
      bots: [makeBot({ id: 'bot-1', name: 'Prime', archivedAt: null })],
      selectedSessionId: 'bot-1',
    });
    const actions = makePortabilityActions();

    const wrapper = mount(AppShell, {
      props: { state, portabilityUi: actions },
      attachTo: document.body,
    });
    wrappers.push(wrapper);
    await flushPromises();

    await wrapper.get('[data-testid="open-profile-drawer-btn"]').trigger('click');
    await flushPromises();
    await wrapper.get('[data-testid="profile-export-btn"]').trigger('click');
    await flushPromises();
    expect(document.body.querySelector('[data-testid="export-bundle-dialog"]')).not.toBeNull();
    expect(actions.previewExport).toHaveBeenCalledWith({ scope: 'bot', botId: 'bot-1' });

    (document.body.querySelector('[data-testid="export-bundle-close-btn"]') as HTMLButtonElement).click();
    await flushPromises();

    await wrapper.get('[data-testid="open-settings-drawer-btn"]').trigger('click');
    await flushPromises();
    await wrapper.get('[data-testid="workspace-export-btn"]').trigger('click');
    await flushPromises();
    expect(actions.previewExport).toHaveBeenCalledWith({ scope: 'workspace' });

    (document.body.querySelector('[data-testid="export-bundle-close-btn"]') as HTMLButtonElement).click();
    await flushPromises();

    await wrapper.get('[data-testid="open-settings-drawer-btn"]').trigger('click');
    await flushPromises();
    await wrapper.get('[data-testid="workspace-import-btn"]').trigger('click');
    await flushPromises();
    expect(document.body.querySelector('[data-testid="import-bundle-dialog"]')).not.toBeNull();
  });
});
