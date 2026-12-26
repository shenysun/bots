import { describe, expect, it } from 'vitest';
import {
  formatSafetyBlockedErrorMessage,
  hasBlockingListingFindings,
  mergeSkillSafetyFindings,
  scanListingSnapshot,
  scanSkillFields,
  scrubSkillDraftFields,
  scrubTranscriptText,
} from '../src/skills/skill-secret-guard.js';

// Assemble synthetic test credentials dynamically so repo secret-scanning
// guardrails do not flag static literals in test source files.
const SYNTHETIC_ANTHROPIC_KEY = [
  'sk',
  'ant',
  'api03',
  'aBcDeFgHiJkLmNoPqRsTuVwXyZ1234',
].join('-');
const SYNTHETIC_OPENAI_KEY = [
  'sk',
  'proj',
  'zYxWvUtSrQpOnMlKjIhGfEdCbA9876',
].join('-');
const SYNTHETIC_CLASSIC_SK_KEY = ['sk', '9876543210abcdefghij123456'].join('-');
const SYNTHETIC_GHP_TOKEN = [
  'ghp',
  '1234567890abcdef1234567890abcdef1234',
].join('_');
const SYNTHETIC_GHO_TOKEN = ['gho', 'abcdef1234567890abcdef123456'].join('_');
const SYNTHETIC_GITHUB_PAT = [
  'github',
  'pat',
  '11ABCDEFG0123456789_xyz9876543210abcdef',
].join('_');
const SYNTHETIC_AWS_KEY = ['AKIA', '1234567890ABCDEF'].join('');
const SYNTHETIC_SLACK_TOKEN = [
  'xoxb',
  '123456789012',
  '123456789012',
  'aBcDeFgHiJkLmNoPqRsTuV',
].join('-');
const SYNTHETIC_ROUTINE_TOKEN = [
  'rtk',
  'AbCdEfGhIjKlMnOpQrStUvWxYz012345',
].join('_');
const SYNTHETIC_BEARER_JWT = [
  'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9',
  'eyJzdWIiOiJ1c2VyLTEyMyIsImV4cCI6OTk5OTk5OTk5OX0',
  'SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c',
].join('.');
const SYNTHETIC_PEM_KEY = [
  '-----BEGIN RSA PRIVATE KEY-----',
  'MIIEpAIBAAKCAQEA0Z3VS5JJcds3xfn/ygWyF8PbnGy0AHB7Mhgw',
  '-----END RSA PRIVATE KEY-----',
].join('\n');

describe('skill-secret-guard — blocking credentials', () => {
  it('blocks PEM private keys without echoing raw key material', () => {
    const result = scanSkillFields({
      name: 'Deploy Key',
      description: 'SSH setup',
      content: `# SSH\n\`\`\`\n${SYNTHETIC_PEM_KEY}\n\`\`\``,
    });

    expect(result.blocking).toEqual([
      {
        kind: 'private_key',
        target: 'content',
        count: 1,
        hint: expect.any(String),
      },
    ]);
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain('MIIEpAIBAAKCAQEA');
    expect(serialized).not.toContain('BEGIN RSA PRIVATE KEY');
  });

  it('blocks every supported provider API key prefix with realistic length and never echoes values', () => {
    const keys = [
      SYNTHETIC_ANTHROPIC_KEY,
      SYNTHETIC_OPENAI_KEY,
      SYNTHETIC_CLASSIC_SK_KEY,
      SYNTHETIC_GHP_TOKEN,
      SYNTHETIC_GHO_TOKEN,
      SYNTHETIC_GITHUB_PAT,
      SYNTHETIC_AWS_KEY,
      SYNTHETIC_SLACK_TOKEN,
      SYNTHETIC_ROUTINE_TOKEN,
    ];

    for (const key of keys) {
      const result = scanSkillFields({
        name: 'API Setup',
        description: 'Provider auth',
        content: `Use credential ${key} when calling the endpoint.`,
      });

      expect(result.blocking, `expected api_key block for ${key.slice(0, 6)}...`).toEqual([
        {
          kind: 'api_key',
          target: 'content',
          count: 1,
          hint: expect.any(String),
        },
      ]);
      const serialized = JSON.stringify(result);
      expect(serialized).not.toContain(key);
      expect(
        formatSafetyBlockedErrorMessage('Skill', result.blocking),
      ).not.toContain(key);
    }
  });

  it('blocks non-placeholder Bearer tokens without echoing token text', () => {
    const result = scanSkillFields({
      name: 'Auth Call',
      description: 'Calls API',
      content: `curl -H "Authorization: Bearer ${SYNTHETIC_BEARER_JWT}" https://api.service.io/v1`,
    });

    expect(result.blocking).toEqual([
      {
        kind: 'bearer_token',
        target: 'content',
        count: 1,
        hint: expect.any(String),
      },
    ]);
    expect(JSON.stringify(result)).not.toContain(SYNTHETIC_BEARER_JWT);
  });

  it('blocks URLs with embedded user:pass@ credentials without echoing credentials', () => {
    const secretPass = 'S3cr3tDbP@ss99';
    const result = scanSkillFields({
      name: 'DB Migration',
      description: `Connect to postgres://dbadmin:${secretPass}@db.prod.company.com:5432/app`,
      content: '# Steps\nRun migrations.',
    });

    expect(result.blocking).toEqual([
      {
        kind: 'url_credentials',
        target: 'description',
        count: 1,
        hint: expect.any(String),
      },
    ]);
    expect(result.warnings).toEqual([]);
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain(secretPass);
    expect(serialized).not.toContain('dbadmin');
  });

  it('blocks explicit credential assignments across env, JSON, YAML, and headers without echoing values', () => {
    const envSecret = 'MyProdSecret_987654321';
    const jsonSecret = 'cs_live_9f8e7d6c5b4a3210';
    const headerSecret = 'hdr_live_4a5b6c7d8e9f0123';
    const content = [
      `export DB_PASSWORD="${envSecret}"`,
      `{"client_secret": "${jsonSecret}"}`,
      `X-API-Key: ${headerSecret}`,
    ].join('\n');

    const result = scanSkillFields({
      name: 'Secrets Test',
      description: 'Checks assignments',
      content,
    });

    expect(result.blocking).toEqual([
      {
        kind: 'credential_assignment',
        target: 'content',
        count: 3,
        hint: expect.any(String),
      },
    ]);
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain(envSecret);
    expect(serialized).not.toContain(jsonSecret);
    expect(serialized).not.toContain(headerSecret);
  });

  it('blocks camelCase credential assignments in code snippets', () => {
    const secretVal = 'CamelLiveSecret_445566';
    const result = scanSkillFields({
      content: `const dbPassword = "${secretVal}";`,
    });

    expect(result.blocking).toEqual([
      {
        kind: 'credential_assignment',
        target: 'content',
        count: 1,
        hint: expect.any(String),
      },
    ]);
    expect(JSON.stringify(result)).not.toContain(secretVal);
  });

  it('does not double-count provider API key inside an assignment or Bearer header', () => {
    const content = [
      `OPENAI_API_KEY=${SYNTHETIC_OPENAI_KEY}`,
      `Authorization: Bearer ${SYNTHETIC_ANTHROPIC_KEY}`,
    ].join('\n');

    const result = scanSkillFields({ content });
    expect(result.blocking).toEqual([
      {
        kind: 'api_key',
        target: 'content',
        count: 2,
        hint: expect.any(String),
      },
    ]);
  });
});

describe('skill-secret-guard — placeholder exclusions & normal markdown', () => {
  it('allows all documented placeholder formats cleanly', () => {
    const content = [
      '# Configure Environment',
      '',
      '```bash',
      'export API_KEY=<your-api-key>',
      'export OPENAI_API_KEY=YOUR_OPENAI_API_KEY',
      'export AUTH_TOKEN=REDACTED',
      'export CLIENT_SECRET=example-secret-value',
      'export DB_PASSWORD=changeme',
      'export SIGNING_SECRET=********',
      'export WEBHOOK_SECRET=${WEBHOOK_SECRET}',
      'export GITHUB_TOKEN=$GITHUB_TOKEN',
      'curl -H "Authorization: Bearer <YOUR_TOKEN>" https://api.github.com/user',
      'curl -H "Authorization: Bearer ${API_TOKEN}" https://api.github.com/user',
      'curl -H "Authorization: Bearer example-bearer-token-value" https://api.github.com/user',
      'DATABASE_URL=postgres://${DB_USER}:${DB_PASS}@db.example.com:5432/app',
      'GIT_URL=https://<user>:<token>@github.com/org/repo.git',
      '```',
    ].join('\n');

    const result = scanSkillFields({
      name: 'Environment Setup Playbook',
      description: 'Documents safe env var templates without hardcoded secrets',
      content,
    });

    expect(result.blocking).toEqual([]);
    expect(result.warnings).toEqual([]);
  });

  it('allows normal code, TypeScript types, prose, short token prefixes, and hyphenated identifiers', () => {
    const content = [
      '# Deployment Playbook',
      '',
      '## Rules',
      '- Set your password: make sure MFA is enabled before rotating keys.',
      '- Check `tokenPrefix: "rtk_abc12345"` in the audit log.',
      '- Run job `task-1234567890abcdef1234567890` after verifying `pkg@1.2.3`.',
      '- Date check: 2026-04-20 and release v2.14.0.',
      '',
      '```ts',
      'interface AuthConfig {',
      '  apiKey: string;',
      '  password?: string;',
      '  max_tokens: 4096;',
      '}',
      'const apiKey = process.env.ANTHROPIC_API_KEY;',
      'const token = getAuthToken();',
      'const msg = { password: "enter your vault passphrase here" };',
      '```',
      '',
      'Public docs: https://docs.anthropic.com/en/docs and https://api.github.com/repos/org/app',
    ].join('\n');

    const result = scanSkillFields({
      name: 'Deployment Playbook',
      description: 'Standard deployment steps',
      content,
    });

    expect(result.blocking).toEqual([]);
    expect(result.warnings).toEqual([]);
  });
});

describe('skill-secret-guard — soft PII warnings, scrubbing, and idempotency', () => {
  it('reports soft PII (email, phone, private/loopback URLs) as warnings without blocking', () => {
    const content = [
      'Contact ops-team@acme.io or backup@sub.company.org for escalation.',
      'On-call phone: +1-415-555-0199 or 138-0013-8000.',
      'Check http://localhost:3000/health, http://127.0.0.1:8080/metrics, https://10.0.2.15/internal, http://192.168.1.20/api, and http://[::1]:3001/status.',
      'Public URL https://status.acme.io/api stays clean.',
    ].join('\n');

    const result = scanSkillFields({
      name: 'Incident Escalation',
      description: 'Escalates alerts',
      content,
    });

    expect(result.blocking).toEqual([]);
    expect(result.warnings).toEqual(
      expect.arrayContaining([
        { kind: 'email', target: 'content', count: 2, hint: expect.any(String) },
        { kind: 'phone', target: 'content', count: 2, hint: expect.any(String) },
        {
          kind: 'private_url',
          target: 'content',
          count: 5,
          hint: expect.any(String),
        },
      ]),
    );
    expect(result.warnings).toHaveLength(3);

    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain('ops-team@acme.io');
    expect(serialized).not.toContain('415-555-0199');
    expect(serialized).not.toContain('192.168.1.20');
  });

  it('scrubTranscriptText redacts both blocking secrets and soft PII with typed placeholders and is idempotent', () => {
    const transcript = [
      `User: My Anthropic key is ${SYNTHETIC_ANTHROPIC_KEY} and JWT is Bearer ${SYNTHETIC_BEARER_JWT}.`,
      'User: Email me at alice@acme.io or call (415) 555-0199.',
      'User: Internal dashboard is at http://10.24.0.8:8080/admin and DB is postgres://root:MyDbPass99@10.24.0.9:5432/app.',
    ].join('\n');

    const first = scrubTranscriptText(transcript);

    expect(first.text).toContain('[REDACTED_API_KEY]');
    expect(first.text).toContain('Bearer [REDACTED_BEARER_TOKEN]');
    expect(first.text).toContain('[REDACTED_EMAIL]');
    expect(first.text).toContain('[REDACTED_PHONE]');
    expect(first.text).toContain('[REDACTED_PRIVATE_URL]');
    expect(first.text).not.toContain(SYNTHETIC_ANTHROPIC_KEY);
    expect(first.text).not.toContain(SYNTHETIC_BEARER_JWT);
    expect(first.text).not.toContain('alice@acme.io');
    expect(first.text).not.toContain('555-0199');
    expect(first.text).not.toContain('MyDbPass99');
    expect(first.text).not.toContain('10.24.0.8');
    expect(first.text).not.toContain('10.24.0.9');

    expect(first.findings.every((f) => f.target === 'transcript')).toBe(true);
    const findingKinds = new Set(first.findings.map((f) => f.kind));
    expect(findingKinds).toEqual(
      new Set([
        'api_key',
        'bearer_token',
        'url_credentials',
        'private_url',
        'email',
        'phone',
      ]),
    );

    // Idempotency: scrubbing already-scrubbed text yields identical text and zero findings
    const second = scrubTranscriptText(first.text);
    expect(second.text).toBe(first.text);
    expect(second.findings).toEqual([]);
  });

  it('mergeSkillSafetyFindings aggregates counts by (target, kind)', () => {
    const merged = mergeSkillSafetyFindings([
      { kind: 'api_key', target: 'transcript', count: 1, hint: 'Provider API key or token' },
      { kind: 'email', target: 'transcript', count: 2, hint: 'Email address' },
      { kind: 'api_key', target: 'transcript', count: 3, hint: 'Provider API key or token' },
      { kind: 'api_key', target: 'content', count: 1, hint: 'Provider API key or token' },
    ]);

    expect(merged).toEqual([
      { kind: 'api_key', target: 'transcript', count: 4, hint: 'Provider API key or token' },
      { kind: 'email', target: 'transcript', count: 2, hint: 'Email address' },
      { kind: 'api_key', target: 'content', count: 1, hint: 'Provider API key or token' },
    ]);
  });

  it('scrubSkillDraftFields scrubs blocking secrets, keeps soft PII as warnings, preserves slug, and is idempotent', () => {
    const original = {
      name: `Deploy with ${SYNTHETIC_AWS_KEY}`,
      slug: 'deploy-helper',
      description: 'Notify ops@acme.io when complete',
      content: `Run:\n\`\`\`\nexport SECRET_TOKEN="LiveDraftSecret_9988"\n\`\`\`\nCheck http://127.0.0.1:4000/status`,
    };

    const first = scrubSkillDraftFields(original);

    expect(first.draft.slug).toBe('deploy-helper');
    expect(first.draft.name).toContain('[REDACTED_API_KEY]');
    expect(first.draft.name).not.toContain(SYNTHETIC_AWS_KEY);
    expect(first.draft.content).toContain('[REDACTED_CREDENTIAL]');
    expect(first.draft.content).not.toContain('LiveDraftSecret_9988');
    // Soft PII stays in draft text and is surfaced as warnings
    expect(first.draft.description).toBe('Notify ops@acme.io when complete');
    expect(first.draft.content).toContain('http://127.0.0.1:4000/status');

    expect(first.redactions).toEqual([
      { kind: 'api_key', target: 'name', count: 1, hint: expect.any(String) },
      {
        kind: 'credential_assignment',
        target: 'content',
        count: 1,
        hint: expect.any(String),
      },
    ]);
    expect(first.warnings).toEqual([
      { kind: 'email', target: 'description', count: 1, hint: expect.any(String) },
      {
        kind: 'private_url',
        target: 'content',
        count: 1,
        hint: expect.any(String),
      },
    ]);

    // Idempotent on second pass: zero blocking redactions, identical text, same warnings
    const second = scrubSkillDraftFields(first.draft);
    expect(second.draft).toEqual(first.draft);
    expect(second.redactions).toEqual([]);
    expect(second.warnings).toEqual(first.warnings);
  });
});

describe('skill-secret-guard — partial skill patches and BotListingSnapshot scanning', () => {
  it('scanSkillFields scans only fields present in a partial update_skill patch', () => {
    const patchOnlyName = scanSkillFields({
      name: `Bot ${SYNTHETIC_SLACK_TOKEN}`,
    });
    expect(patchOnlyName.blocking).toEqual([
      { kind: 'api_key', target: 'name', count: 1, hint: expect.any(String) },
    ]);
    expect(patchOnlyName.warnings).toEqual([]);

    const patchOnlyDescription = scanSkillFields({
      description: 'Reach me at owner@company.org',
    });
    expect(patchOnlyDescription.blocking).toEqual([]);
    expect(patchOnlyDescription.warnings).toEqual([
      {
        kind: 'email',
        target: 'description',
        count: 1,
        hint: expect.any(String),
      },
    ]);

    const emptyPatch = scanSkillFields({});
    expect(emptyPatch).toEqual({ blocking: [], warnings: [] });
  });

  it('scanListingSnapshot reports exact location, skillSlug, field, and severity without echoing secrets', () => {
    const promptSecret = SYNTHETIC_OPENAI_KEY;
    const skillNameSecret = SYNTHETIC_GHP_TOKEN;
    const skillContentSecret = 'ProdSkillPass_887766';

    const findings = scanListingSnapshot({
      name: 'Ops Helper (ops@acme.io)',
      description: 'Connects to http://192.168.10.4:9000/status',
      systemPrompt: `Always authenticate with ${promptSecret}.`,
      bundledSkills: [
        {
          name: `Release ${skillNameSecret}`,
          slug: 'release-ops',
          description: 'Ping +1-415-555-0199 on failure',
          content: `# Release\nDB_PASSWORD="${skillContentSecret}"`,
        },
        {
          name: 'Clean Skill',
          slug: 'clean-skill',
          description: 'Safe documentation',
          content: '# Clean\nUse `API_KEY=<YOUR_API_KEY>`.',
        },
      ],
    });

    expect(findings).toEqual([
      {
        kind: 'email',
        severity: 'warn',
        location: 'name',
        count: 1,
        hint: expect.any(String),
      },
      {
        kind: 'private_url',
        severity: 'warn',
        location: 'description',
        count: 1,
        hint: expect.any(String),
      },
      {
        kind: 'api_key',
        severity: 'block',
        location: 'systemPrompt',
        count: 1,
        hint: expect.any(String),
      },
      {
        kind: 'api_key',
        severity: 'block',
        location: 'bundledSkill',
        skillSlug: 'release-ops',
        field: 'name',
        count: 1,
        hint: expect.any(String),
      },
      {
        kind: 'phone',
        severity: 'warn',
        location: 'bundledSkill',
        skillSlug: 'release-ops',
        field: 'description',
        count: 1,
        hint: expect.any(String),
      },
      {
        kind: 'credential_assignment',
        severity: 'block',
        location: 'bundledSkill',
        skillSlug: 'release-ops',
        field: 'content',
        count: 1,
        hint: expect.any(String),
      },
    ]);

    expect(hasBlockingListingFindings(findings)).toBe(true);
    expect(
      hasBlockingListingFindings(findings.filter((f) => f.severity === 'warn')),
    ).toBe(false);

    const serialized = JSON.stringify(findings);
    expect(serialized).not.toContain(promptSecret);
    expect(serialized).not.toContain(skillNameSecret);
    expect(serialized).not.toContain(skillContentSecret);
    expect(serialized).not.toContain('ops@acme.io');
    expect(serialized).not.toContain('192.168.10.4');
    expect(serialized).not.toContain('415-555-0199');
  });

  it('scanListingSnapshot returns empty findings for a clean listing snapshot', () => {
    const findings = scanListingSnapshot({
      name: 'PR Reviewer',
      description: 'Reviews pull requests cleanly',
      systemPrompt: 'Review code carefully. Never hardcode API_KEY=<YOUR_KEY>.',
      bundledSkills: [
        {
          name: 'Checklist',
          slug: 'checklist',
          description: 'Standard checks',
          content: '# Checklist\nRun `pnpm check`.',
        },
      ],
    });

    expect(findings).toEqual([]);
    expect(hasBlockingListingFindings(findings)).toBe(false);
  });
});
