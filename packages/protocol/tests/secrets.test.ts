import { describe, expect, it } from 'vitest';
import {
  AttentionItemSchema,
  BotDtoSchema,
  BotsSetSecretsParamsSchema,
  BotsSetSecretsResultSchema,
  ChatToolApprovalRequestedPayloadSchema,
  EXECUTION_SECRET_DESCRIPTION_MAX_CHARS,
  EXECUTION_SECRET_VALUE_MAX_BYTES,
  EXECUTION_SECRET_VALUE_MIN_CHARS,
  ExecutionSecretDtoSchema,
  ExecutionSecretNameSchema,
  ExecutionSecretTargetScopeSchema,
  ExecutionSecretValueSchema,
  MAX_SHELL_SECRETS_PER_CALL,
  MachineCallFrameSchema,
  MachineHelloFrameSchema,
  MachineShellArgsSchema,
  SecretNamesArraySchema,
  SecretsCreateParamsSchema,
  SecretsCreateResultSchema,
  SecretsDeleteParamsSchema,
  SecretsDeleteResultSchema,
  SecretsListParamsSchema,
  SecretsListResultSchema,
  SecretsUpdatedPayloadSchema,
  SecretsUpdateParamsSchema,
  SecretsUpdateResultSchema,
  ToolApprovalMetadataSchema,
  isApprovalSessionExemptible,
  isReservedExecutionSecretName,
  isSessionExemptibleApprovalCategory,
  sanitizeExecutionSecretDescription,
  scrubBrowserActResult,
  scrubBrowserNavigateResult,
  scrubBrowserScreenshotResult,
  scrubBrowserSnapshotResult,
  scrubErrorMessage,
  scrubMachineToolResult,
  scrubReadFileResult,
  scrubSearchContentResult,
  scrubSecrets,
  scrubShellResult,
  type ExecutionApprovalCategory,
  type WsEventMap,
  type WsMethodMap,
} from '../src/index.js';

const NOW = '2026-12-26T09:00:00.000Z';

describe('Execution Secret validation and schemas', () => {
  it('validates POSIX uppercase secret names and rejects malformed names', () => {
    const valid = ['AB', 'STRIPE_API_KEY', 'GITHUB_TOKEN_2', `A${'B'.repeat(63)}`];
    for (const name of valid) {
      expect(ExecutionSecretNameSchema.parse(name)).toBe(name);
    }

    const invalid = [
      '',
      'A',
      'a',
      'stripe_key',
      'Stripe_Key',
      '1API_KEY',
      '_API_KEY',
      'API-KEY',
      'API KEY',
      'API.KEY',
      `A${'B'.repeat(64)}`,
      'API_KEY\n',
    ];
    for (const name of invalid) {
      expect(ExecutionSecretNameSchema.safeParse(name).success).toBe(false);
    }
  });

  it('rejects reserved OS, runtime, proxy env names, lowercase proxy variants, and blocked prefixes', () => {
    const reservedExact = [
      'PATH',
      'HOME',
      'USER',
      'LOGNAME',
      'SHELL',
      'PWD',
      'OLDPWD',
      'TMPDIR',
      'TEMP',
      'TMP',
      'IFS',
      'ENV',
      'BASH_ENV',
      'CDPATH',
      'GLOBIGNORE',
      'PS1',
      'PS4',
      'PROMPT_COMMAND',
      'NODE_OPTIONS',
      'NODE_PATH',
      'NODE_EXTRA_CA_CERTS',
      'PYTHONSTARTUP',
      'PYTHONPATH',
      'PERL5OPT',
      'RUBYOPT',
      'JAVA_TOOL_OPTIONS',
      'HTTP_PROXY',
      'HTTPS_PROXY',
      'ALL_PROXY',
      'NO_PROXY',
      'http_proxy',
      'https_proxy',
      'all_proxy',
      'no_proxy',
    ];

    for (const name of reservedExact) {
      expect(isReservedExecutionSecretName(name)).toBe(true);
      expect(ExecutionSecretNameSchema.safeParse(name).success).toBe(false);
    }

    const reservedPrefixed = [
      'LD_PRELOAD',
      'LD_LIBRARY_PATH',
      'DYLD_INSERT_LIBRARIES',
      'BASH_FUNC_MYFN',
      'BOTS_SESSION_SECRET',
      'CLAUDE_API_KEY',
      'ANTHROPIC_API_KEY',
      'E2B_API_KEY',
    ];

    for (const name of reservedPrefixed) {
      expect(isReservedExecutionSecretName(name)).toBe(true);
      expect(ExecutionSecretNameSchema.safeParse(name).success).toBe(false);
    }

    // Non-reserved names that merely contain a prefix token later are allowed
    expect(isReservedExecutionSecretName('MY_CLAUDE_TOKEN')).toBe(false);
    expect(ExecutionSecretNameSchema.parse('MY_CLAUDE_TOKEN')).toBe(
      'MY_CLAUDE_TOKEN',
    );
  });

  it('validates secret value bounds, rejects NUL bytes, and accepts multiline PEM text', () => {
    expect(EXECUTION_SECRET_VALUE_MIN_CHARS).toBe(4);
    expect(EXECUTION_SECRET_VALUE_MAX_BYTES).toBe(4096);

    expect(ExecutionSecretValueSchema.safeParse('abc').success).toBe(false);
    expect(ExecutionSecretValueSchema.parse('abcd')).toBe('abcd');

    // Reject NUL byte anywhere in value
    expect(
      ExecutionSecretValueSchema.safeParse('sec_test_\x00_value').success,
    ).toBe(false);

    // Accept multiline PEM key preserving newlines without trimming
    const pemKey = [
      '-----BEGIN PRIVATE KEY-----',
      'MIIEvQIBADANBgkqhkiG9w0BAQEFAASC',
      'sec_test_multiline_body_line_two',
      '-----END PRIVATE KEY-----\n',
    ].join('\n');
    expect(ExecutionSecretValueSchema.parse(pemKey)).toBe(pemKey);

    // Enforce 4096 UTF-8 byte ceiling (multi-byte UTF-8 chars count by bytes)
    const exactAscii = 'x'.repeat(4096);
    expect(ExecutionSecretValueSchema.safeParse(exactAscii).success).toBe(true);
    expect(
      ExecutionSecretValueSchema.safeParse(`${exactAscii}x`).success,
    ).toBe(false);

    // 1365 * 3 = 4095 bytes <= 4096; 1366 * 3 = 4098 bytes > 4096
    expect(
      ExecutionSecretValueSchema.safeParse('中'.repeat(1365)).success,
    ).toBe(true);
    expect(
      ExecutionSecretValueSchema.safeParse('中'.repeat(1366)).success,
    ).toBe(false);
  });

  it('sanitizes secret descriptions by stripping control characters and capping length at 200 chars', () => {
    expect(EXECUTION_SECRET_DESCRIPTION_MAX_CHARS).toBe(200);
    expect(
      sanitizeExecutionSecretDescription('  Stripe\x00 billing\r\n\t\x1f key\x7f  '),
    ).toBe('Stripe billing key');
    const longInput = `a${'b'.repeat(250)}`;
    expect(sanitizeExecutionSecretDescription(longInput)).toHaveLength(200);
  });

  it('validates ExecutionSecretTargetScope, write-only ExecutionSecretDto, and SecretNamesArray', () => {
    for (const scope of ['both', 'cloud_sandbox', 'desktop_host'] as const) {
      expect(ExecutionSecretTargetScopeSchema.parse(scope)).toBe(scope);
    }
    expect(ExecutionSecretTargetScopeSchema.safeParse('local').success).toBe(
      false,
    );

    const dto = ExecutionSecretDtoSchema.parse({
      id: 'sec-1',
      name: 'STRIPE_API_KEY',
      description: 'Billing API token',
      targetScope: 'both',
      createdAt: NOW,
      updatedAt: NOW,
    });
    expect(dto.name).toBe('STRIPE_API_KEY');
    expect('valueHint' in ExecutionSecretDtoSchema.shape).toBe(false);
    expect('value' in ExecutionSecretDtoSchema.shape).toBe(false);

    // SecretNamesArray: up to 20 unique valid names
    expect(MAX_SHELL_SECRETS_PER_CALL).toBe(20);
    const twenty = Array.from({ length: 20 }, (_, i) => `SECRET_${i + 1}`);
    expect(SecretNamesArraySchema.parse(twenty)).toEqual(twenty);
    expect(
      SecretNamesArraySchema.safeParse([...twenty, 'SECRET_21']).success,
    ).toBe(false);
    expect(
      SecretNamesArraySchema.safeParse(['API_KEY', 'API_KEY']).success,
    ).toBe(false);
    expect(SecretNamesArraySchema.safeParse(['PATH']).success).toBe(false);
  });
});

describe('scrubSecrets redaction engine', () => {
  it('returns input unchanged when text or secrets list is empty', () => {
    expect(scrubSecrets('', [{ name: 'API_KEY', value: 'sec_test_1234' }])).toBe(
      '',
    );
    expect(scrubSecrets('plain output', [])).toBe('plain output');
  });

  it('redacts raw, URL-encoded, padded/unpadded base64 (len >= 6), and JSON-escaped variants', () => {
    const rawValue = 'sec_test_a/b+c=d&q="hi"\nline2';
    const urlEncoded = encodeURIComponent(rawValue);
    const paddedB64 = Buffer.from(rawValue, 'utf8').toString('base64');
    const unpaddedB64 = paddedB64.replace(/=+$/, '');
    const jsonEscaped = JSON.stringify(rawValue).slice(1, -1);

    const secrets = [{ name: 'API_TOKEN', value: rawValue }];
    const text = [
      `raw=${rawValue}`,
      `url=${urlEncoded}`,
      `b64_pad=${paddedB64}`,
      `b64_unpad=${unpaddedB64}`,
      `json="${jsonEscaped}"`,
    ].join(' | ');

    const scrubbed = scrubSecrets(text, secrets);
    expect(scrubbed).toBe(
      [
        'raw=[REDACTED:API_TOKEN]',
        'url=[REDACTED:API_TOKEN]',
        'b64_pad=[REDACTED:API_TOKEN]',
        'b64_unpad=[REDACTED:API_TOKEN]',
        'json="[REDACTED:API_TOKEN]"',
      ].join(' | '),
    );
  });

  it('skips base64 redaction for short values (length < 6) while still scrubbing raw and encoded forms', () => {
    const shortVal = 'p@ss!'; // length 5
    const shortB64 = Buffer.from(shortVal, 'utf8')
      .toString('base64')
      .replace(/=+$/, '');
    const shortUrl = encodeURIComponent(shortVal);

    const scrubbed = scrubSecrets(
      `raw=${shortVal} url=${shortUrl} b64=${shortB64}`,
      [{ name: 'SHORT_KEY', value: shortVal }],
    );
    expect(scrubbed).toBe(
      `raw=[REDACTED:SHORT_KEY] url=[REDACTED:SHORT_KEY] b64=${shortB64}`,
    );
  });

  it('redacts non-ASCII UTF-8 base64 variants and regex metacharacters safely', () => {
    const utf8Secret = '密钥_sec_test_$1+(a|b)*[0]?\\';
    const unpaddedB64 = Buffer.from(utf8Secret, 'utf8')
      .toString('base64')
      .replace(/=+$/, '');

    const scrubbed = scrubSecrets(`val=${utf8Secret} b64=${unpaddedB64}`, [
      { name: 'UTF8_SECRET', value: utf8Secret },
    ]);
    expect(scrubbed).toBe('val=[REDACTED:UTF8_SECRET] b64=[REDACTED:UTF8_SECRET]');
  });

  it('matches longest-first across overlapping secrets and never re-scans replacement markers', () => {
    const secrets = [
      { name: 'SHORT_TOK', value: 'sec_test_1234' },
      { name: 'LONG_TOK', value: 'prefix_sec_test_1234_suffix' },
      { name: 'WORD_TOK', value: 'REDACTED' },
    ];

    const input =
      'long=prefix_sec_test_1234_suffix short=sec_test_1234 literal=REDACTED';
    expect(scrubSecrets(input, secrets)).toBe(
      'long=[REDACTED:LONG_TOK] short=[REDACTED:SHORT_TOK] literal=[REDACTED:WORD_TOK]',
    );
  });
});

describe('Typed execution result scrubbers', () => {
  const secretVal = 'sec_test_super_secret_99';
  const secrets = [{ name: 'SERVICE_TOKEN', value: secretVal }];

  it('scrubs shell stdout and stderr immutably without altering other fields', () => {
    const input = {
      exitCode: 0,
      stdout: `token=${secretVal}`,
      stderr: `err=${encodeURIComponent(secretVal)}`,
      stdoutTruncated: false,
      stderrTruncated: true,
      cwd: '/workspace',
    };
    const out = scrubShellResult(input, secrets);
    expect(out).toEqual({
      ...input,
      stdout: 'token=[REDACTED:SERVICE_TOKEN]',
      stderr: 'err=[REDACTED:SERVICE_TOKEN]',
    });
    expect(input.stdout).toContain(secretVal);
  });

  it('scrubs read_file content and search_content matches[].text', () => {
    const readOut = scrubReadFileResult(
      {
        path: '/workspace/.env',
        content: `KEY=${secretVal}\n`,
        totalLines: 1,
        startLine: 1,
        endLine: 1,
        truncated: false,
      },
      secrets,
    );
    expect(readOut.content).toBe('KEY=[REDACTED:SERVICE_TOKEN]\n');

    const searchOut = scrubSearchContentResult(
      {
        basePath: '/workspace',
        matches: [{ path: '/workspace/a.txt', line: 3, text: `auth: ${secretVal}` }],
        truncated: false,
      },
      secrets,
    );
    expect(searchOut.matches[0]?.text).toBe('auth: [REDACTED:SERVICE_TOKEN]');
  });

  it('scrubs browser_navigate, browser_snapshot, browser_act, and preserves browser_screenshot JPEG base64', () => {
    const navOut = scrubBrowserNavigateResult(
      {
        url: `https://example.com/?t=${secretVal}`,
        title: `Dashboard ${secretVal}`,
        activeTabId: 't1',
        tabs: [
          {
            tabId: 't1',
            url: `https://example.com/?t=${secretVal}`,
            title: `Tab ${secretVal}`,
            active: true,
          },
        ],
      },
      secrets,
    );
    expect(navOut.url).toBe('https://example.com/?t=[REDACTED:SERVICE_TOKEN]');
    expect(navOut.title).toBe('Dashboard [REDACTED:SERVICE_TOKEN]');
    expect(navOut.tabs[0]?.url).toBe(
      'https://example.com/?t=[REDACTED:SERVICE_TOKEN]',
    );
    expect(navOut.tabs[0]?.title).toBe('Tab [REDACTED:SERVICE_TOKEN]');

    const snapOut = scrubBrowserSnapshotResult(
      {
        url: `https://example.com/?t=${secretVal}`,
        title: `Title ${secretVal}`,
        activeTabId: 't1',
        tabs: [
          {
            tabId: 't1',
            url: `https://example.com/?t=${secretVal}`,
            title: `Title ${secretVal}`,
            active: true,
          },
        ],
        snapshot: `heading "Bearer ${secretVal}"`,
        truncated: false,
      },
      secrets,
    );
    expect(snapOut.snapshot).toBe('heading "Bearer [REDACTED:SERVICE_TOKEN]"');
    expect(snapOut.url).toBe('https://example.com/?t=[REDACTED:SERVICE_TOKEN]');

    // Even if JPEG base64 coincidentally contains a substring matching the secret, base64 MUST be preserved untouched
    const fakeJpegBase64 = `/9j/4AAQSkZJRg${secretVal}AAA==`;
    const shotOut = scrubBrowserScreenshotResult(
      {
        url: `https://example.com/?t=${secretVal}`,
        title: `Shot ${secretVal}`,
        mimeType: 'image/jpeg' as const,
        base64: fakeJpegBase64,
        width: 800,
        height: 600,
      },
      secrets,
    );
    expect(shotOut.url).toBe('https://example.com/?t=[REDACTED:SERVICE_TOKEN]');
    expect(shotOut.title).toBe('Shot [REDACTED:SERVICE_TOKEN]');
    expect(shotOut.base64).toBe(fakeJpegBase64);

    const actOut = scrubBrowserActResult(
      {
        action: 'click' as const,
        url: `https://example.com/?t=${secretVal}`,
        title: `Act ${secretVal}`,
        activeTabId: 't1',
      },
      secrets,
    );
    expect(actOut.url).toBe('https://example.com/?t=[REDACTED:SERVICE_TOKEN]');
    expect(actOut.title).toBe('Act [REDACTED:SERVICE_TOKEN]');
  });

  it('dispatches typed scrubbing via scrubMachineToolResult and scrubs error messages', () => {
    const shellRes = scrubMachineToolResult(
      'shell',
      {
        exitCode: 1,
        stdout: secretVal,
        stderr: secretVal,
        stdoutTruncated: false,
        stderrTruncated: false,
        cwd: '/tmp',
      },
      secrets,
    );
    expect(shellRes).toMatchObject({
      stdout: '[REDACTED:SERVICE_TOKEN]',
      stderr: '[REDACTED:SERVICE_TOKEN]',
    });

    const writeRes = { path: '/tmp/a.txt', bytesWritten: 10 };
    expect(scrubMachineToolResult('write_file', writeRes, secrets)).toEqual(
      writeRes,
    );

    expect(
      scrubErrorMessage(`curl failed with header ${secretVal}`, secrets),
    ).toBe('curl failed with header [REDACTED:SERVICE_TOKEN]');
  });
});

describe('Execution Secret WS RPC and event contracts', () => {
  const sampleSecret = {
    id: 'sec-1',
    name: 'STRIPE_API_KEY',
    description: 'Stripe billing key',
    targetScope: 'both' as const,
    createdAt: NOW,
    updatedAt: NOW,
  };

  it('validates CRUD, mount, and update event schemas and registers WsMethodMap/WsEventMap entries', () => {
    expect(SecretsListParamsSchema.parse({})).toEqual({});
    expect(SecretsListResultSchema.parse({ secrets: [sampleSecret] })).toEqual({
      secrets: [sampleSecret],
    });

    const createParams = SecretsCreateParamsSchema.parse({
      name: 'STRIPE_API_KEY',
      value: 'sec_test_live_123456',
      description: 'Stripe key',
      targetScope: 'cloud_sandbox',
    });
    expect(createParams.targetScope).toBe('cloud_sandbox');
    expect(
      SecretsCreateParamsSchema.safeParse({
        name: 'PATH',
        value: 'sec_test_live_123456',
      }).success,
    ).toBe(false);
    expect(SecretsCreateResultSchema.parse({ secret: sampleSecret })).toEqual({
      secret: sampleSecret,
    });

    expect(
      SecretsUpdateParamsSchema.parse({
        secretId: 'sec-1',
        value: 'sec_test_rotated_987654',
        targetScope: 'desktop_host',
      }),
    ).toMatchObject({ secretId: 'sec-1', targetScope: 'desktop_host' });
    expect(SecretsUpdateResultSchema.parse({ secret: sampleSecret })).toEqual({
      secret: sampleSecret,
    });

    expect(SecretsDeleteParamsSchema.parse({ secretId: 'sec-1' })).toEqual({
      secretId: 'sec-1',
    });
    expect(
      SecretsDeleteResultSchema.parse({ deleted: true, secretId: 'sec-1' }),
    ).toEqual({ deleted: true, secretId: 'sec-1' });

    expect(
      BotsSetSecretsParamsSchema.parse({
        botId: 'bot-1',
        secretIds: ['sec-1'],
      }),
    ).toEqual({ botId: 'bot-1', secretIds: ['sec-1'] });
    expect(
      BotsSetSecretsResultSchema.parse({
        bot: {
          id: 'bot-1',
          userId: 'u-1',
          name: 'Bot',
          description: '',
          avatar: 'bot',
          systemPrompt: '',
          memoryNotes: '',
          executionEnabled: true,
          webSearchEnabled: false,
          targetPreference: 'auto',
          skillIds: [],
          secretIds: ['sec-1'],
          isDefault: true,
          createdAt: NOW,
          updatedAt: NOW,
        },
      }).bot.id,
    ).toBe('bot-1');

    expect(
      SecretsUpdatedPayloadSchema.parse({ secrets: [sampleSecret] }),
    ).toEqual({ secrets: [sampleSecret] });

    // Compile-time contract checks for WsMethodMap and WsEventMap
    const listMethodCheck: WsMethodMap['secrets.list']['result'] = {
      secrets: [sampleSecret],
    };
    const createMethodCheck: WsMethodMap['secrets.create']['params'] =
      createParams;
    const updateMethodCheck: WsMethodMap['secrets.update']['params'] = {
      secretId: 'sec-1',
    };
    const deleteMethodCheck: WsMethodMap['secrets.delete']['result'] = {
      deleted: true,
      secretId: 'sec-1',
    };
    const setSecretsMethodCheck: WsMethodMap['bots.setSecrets']['params'] = {
      botId: 'bot-1',
      secretIds: ['sec-1'],
    };
    const updatedEventCheck: WsEventMap['secrets.updated'] = {
      secrets: [sampleSecret],
    };

    expect(listMethodCheck.secrets).toHaveLength(1);
    expect(createMethodCheck.name).toBe('STRIPE_API_KEY');
    expect(updateMethodCheck.secretId).toBe('sec-1');
    expect(deleteMethodCheck.deleted).toBe(true);
    expect(setSecretsMethodCheck.botId).toBe('bot-1');
    expect(updatedEventCheck.secrets).toHaveLength(1);
  });
});

describe('Additive protocol extensions and backward compatibility', () => {
  it('extends MachineShellArgs, MachineHelloFrame, and MachineCallFrame while staying backward-compatible', () => {
    // Legacy shell args without secrets
    expect(MachineShellArgsSchema.parse({ command: 'ls' })).toEqual({
      command: 'ls',
    });
    expect(
      MachineShellArgsSchema.parse({
        command: 'curl -H "Authorization: Bearer $API_KEY" https://example.com',
        secrets: ['API_KEY'],
      }),
    ).toEqual({
      command: 'curl -H "Authorization: Bearer $API_KEY" https://example.com',
      secrets: ['API_KEY'],
    });
    expect(
      MachineShellArgsSchema.safeParse({
        command: 'env',
        secrets: ['PATH'],
      }).success,
    ).toBe(false);
    expect(
      MachineShellArgsSchema.safeParse({
        command: 'env',
        secrets: ['API_KEY', 'API_KEY'],
      }).success,
    ).toBe(false);

    // Legacy machine.hello without supportsSecretInjection
    const legacyHello = {
      type: 'machine.hello' as const,
      machineId: 'mach-1',
      label: 'MacBook',
      platform: 'darwin' as const,
      arch: 'arm64',
      appVersion: '0.1.0',
    };
    expect(
      MachineHelloFrameSchema.parse(legacyHello).supportsSecretInjection,
    ).toBeUndefined();
    expect(
      MachineHelloFrameSchema.parse({
        ...legacyHello,
        supportsSecretInjection: true,
      }).supportsSecretInjection,
    ).toBe(true);
    expect(
      MachineHelloFrameSchema.safeParse({
        ...legacyHello,
        supportsSecretInjection: 'yes',
      }).success,
    ).toBe(false);

    // Legacy machine.call without secretEnv
    const legacyCall = {
      type: 'machine.call' as const,
      callId: 'call-1',
      generation: 1,
      tool: 'shell' as const,
      args: { command: 'echo hi' },
    };
    expect(MachineCallFrameSchema.parse(legacyCall).secretEnv).toBeUndefined();
    expect(
      MachineCallFrameSchema.parse({
        ...legacyCall,
        secretEnv: { API_KEY: 'sec_test_1234' },
      }).secretEnv,
    ).toEqual({ API_KEY: 'sec_test_1234' });
    expect(
      MachineCallFrameSchema.safeParse({
        ...legacyCall,
        secretEnv: { API_KEY: 123 },
      }).success,
    ).toBe(false);
  });

  it('defaults legacy BotDto.secretIds to [] and preserves explicit secretIds', () => {
    const legacyBot = {
      id: 'bot-1',
      userId: 'u-1',
      name: 'Bot',
      description: '',
      avatar: 'bot',
      systemPrompt: '',
      memoryNotes: '',
      executionEnabled: true,
      webSearchEnabled: false,
      targetPreference: 'auto' as const,
      isDefault: true,
      createdAt: NOW,
      updatedAt: NOW,
    };

    const parsedLegacy = BotDtoSchema.parse(legacyBot);
    expect(parsedLegacy.secretIds).toEqual([]);
    expect(
      BotDtoSchema.parse({ ...legacyBot, secretIds: ['sec-1', 'sec-2'] })
        .secretIds,
    ).toEqual(['sec-1', 'sec-2']);
    expect(
      BotDtoSchema.safeParse({ ...legacyBot, secretIds: [''] }).success,
    ).toBe(false);
  });

  it('extends ToolApprovalMetadata, AttentionItem, and ChatToolApprovalRequestedPayload with optional secretNames and tightens isApprovalSessionExemptible', () => {
    const baseMeta = {
      approvalId: 'apr-1',
      category: 'shell' as const,
      machineId: 'mach-1',
      machineLabel: 'MacBook',
      toolName: 'shell',
      summary: 'curl ...',
      expiresAt: NOW,
    };
    expect(ToolApprovalMetadataSchema.parse(baseMeta).secretNames).toBeUndefined();
    expect(
      ToolApprovalMetadataSchema.parse({
        ...baseMeta,
        secretNames: ['STRIPE_API_KEY'],
      }).secretNames,
    ).toEqual(['STRIPE_API_KEY']);
    expect(
      ToolApprovalMetadataSchema.safeParse({
        ...baseMeta,
        secretNames: [''],
      }).success,
    ).toBe(false);

    const baseAttention = {
      kind: 'execution_approval' as const,
      approvalId: 'apr-1',
      sessionId: 'sess-1',
      runId: 'run-1',
      machineId: 'mach-1',
      machineLabel: 'MacBook',
      toolName: 'shell',
      category: 'shell' as const,
      summary: 'curl ...',
      expiresAt: NOW,
      createdAt: NOW,
    };
    expect(AttentionItemSchema.parse(baseAttention).secretNames).toBeUndefined();
    expect(
      AttentionItemSchema.parse({
        ...baseAttention,
        secretNames: ['STRIPE_API_KEY'],
      }).secretNames,
    ).toEqual(['STRIPE_API_KEY']);

    const baseEvent = {
      sessionId: 'sess-1',
      runId: 'run-1',
      toolCallId: 'tc-1',
      approvalId: 'apr-1',
      category: 'shell' as const,
      machineId: 'mach-1',
      machineLabel: 'MacBook',
      toolName: 'shell',
      summary: 'curl ...',
      expiresAt: NOW,
    };
    expect(
      ChatToolApprovalRequestedPayloadSchema.parse(baseEvent).secretNames,
    ).toBeUndefined();
    expect(
      ChatToolApprovalRequestedPayloadSchema.parse({
        ...baseEvent,
        secretNames: ['STRIPE_API_KEY'],
      }).secretNames,
    ).toEqual(['STRIPE_API_KEY']);

    const exemptibleCategories: readonly ExecutionApprovalCategory[] = [
      'file_write',
      'shell',
      'external_mcp',
      'browser_action',
    ];
    for (const category of exemptibleCategories) {
      expect(isSessionExemptibleApprovalCategory(category)).toBe(true);
      expect(isApprovalSessionExemptible(category, undefined, undefined)).toBe(
        true,
      );
      expect(isApprovalSessionExemptible(category, undefined, [])).toBe(true);
      expect(
        isApprovalSessionExemptible(category, undefined, ['STRIPE_API_KEY']),
      ).toBe(false);
    }
  });
});
