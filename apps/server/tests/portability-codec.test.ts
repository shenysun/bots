import {
  PORTABILITY_MAX_BUNDLE_BYTES,
  PORTABILITY_SCHEMA_VERSION,
  getUtf8ByteLength,
  type PortableBundleV1,
} from '@bots/protocol';
import { describe, expect, it } from 'vitest';
import {
  PortabilityBundleTooLargeError,
  PortabilityCodecError,
  parsePortableBundleText,
  serializePortableBundleYaml,
} from '../src/portability/bundle-codec.js';

function makeSampleBundle(): PortableBundleV1 {
  return {
    schemaVersion: PORTABILITY_SCHEMA_VERSION,
    scope: 'workspace',
    bots: [
      {
        key: 'default',
        name: 'Bots',
        description: 'Main workspace bot',
        avatar: 'bot',
        systemPrompt: 'Line one.\nLine two.\nLine three.',
        isDefault: true,
        executionEnabled: true,
        webSearchEnabled: false,
        targetPreference: 'auto',
        modelTier: 'balanced',
        maxSteps: 30,
        maxSpendUsd: 1.5,
        skillSlugs: ['playbook'],
        connectorSlugs: ['github'],
        secretNames: ['API_TOKEN'],
      },
    ],
    skills: [
      {
        slug: 'playbook',
        name: 'Playbook',
        description: 'Operational playbook',
        content: '# Heading\n\n- Step 1\n- Step 2',
      },
    ],
    groups: [
      {
        key: 'ops',
        name: 'Ops',
        description: 'Operations group',
        memberBots: ['default'],
      },
    ],
    routines: [
      {
        name: 'Daily Check',
        prompt: 'Check status.\nReport summary.',
        target: {
          type: 'group',
          key: 'ops',
          mentionBotKeys: ['default'],
        },
        trigger: {
          kind: 'schedule',
          scheduleKind: 'cron',
          cron: '0 9 * * *',
          timezone: 'UTC',
        },
      },
    ],
    connectors: [
      {
        slug: 'github',
        name: 'GitHub',
        transport: 'http',
        authType: 'oauth2',
        url: 'https://api.github.com/mcp',
        approvalMode: 'write_only',
      },
    ],
    secrets: [
      {
        name: 'API_TOKEN',
        description: 'Token for CI',
        targetScope: 'both',
      },
    ],
  };
}

describe('Portable bundle YAML/JSON codec', () => {
  it('serializes byte-for-byte deterministic YAML with literal block scalars for multiline strings', () => {
    const bundleA = makeSampleBundle();
    // Construct identical bundle with reversed object property insertion order
    const bundleB: PortableBundleV1 = {
      secrets: [...bundleA.secrets],
      connectors: [...bundleA.connectors],
      routines: [...bundleA.routines],
      groups: [...bundleA.groups],
      skills: [...bundleA.skills],
      bots: [...bundleA.bots],
      scope: bundleA.scope,
      schemaVersion: bundleA.schemaVersion,
    };

    const yamlA = serializePortableBundleYaml(bundleA);
    const yamlB = serializePortableBundleYaml(bundleB);

    expect(yamlA).toBe(yamlB);
    expect(yamlA.endsWith('\n')).toBe(true);
    // Multiline prompts/content use YAML literal block scalars
    expect(yamlA).toContain('systemPrompt: |-');
    expect(yamlA).toContain('content: |-');
    expect(yamlA).toContain('prompt: |-');

    // Round-trip back via parsePortableBundleText
    const parsed = parsePortableBundleText(yamlA);
    expect(parsed.bundle).toEqual(bundleA);
    expect(parsed.byteSize).toBe(getUtf8ByteLength(yamlA));
  });

  it('parses valid JSON bundles through the same YAML 1.2 parser', () => {
    const bundle = makeSampleBundle();
    const jsonText = JSON.stringify(bundle, null, 2);
    const parsed = parsePortableBundleText(jsonText);

    expect(parsed.bundle).toEqual(bundle);
    expect(parsed.byteSize).toBe(getUtf8ByteLength(jsonText));
  });

  it('rejects YAML aliases / alias bombs with yaml_alias_forbidden', () => {
    const aliasBombYaml = [
      'schemaVersion: 1',
      'scope: workspace',
      'bots:',
      '  - &b',
      '    key: default',
      '    name: Bots',
      '    description: ""',
      '    avatar: bot',
      '    systemPrompt: hello',
      '    isDefault: true',
      '    executionEnabled: false',
      '    webSearchEnabled: false',
      '    targetPreference: auto',
      '    skillSlugs: []',
      '    connectorSlugs: []',
      '    secretNames: []',
      '  - *b',
      'skills: []',
      'groups: []',
      'routines: []',
      'connectors: []',
      'secrets: []',
    ].join('\n');

    let caught: unknown;
    try {
      parsePortableBundleText(aliasBombYaml);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(PortabilityCodecError);
    expect((caught as PortabilityCodecError).code).toBe('yaml_alias_forbidden');
  });

  it('rejects duplicate keys in YAML and JSON with yaml_duplicate_key', () => {
    const dupYaml = [
      'schemaVersion: 1',
      'scope: workspace',
      'scope: bot',
      'bots: []',
    ].join('\n');

    let caughtYaml: unknown;
    try {
      parsePortableBundleText(dupYaml);
    } catch (err) {
      caughtYaml = err;
    }
    expect(caughtYaml).toBeInstanceOf(PortabilityCodecError);
    expect((caughtYaml as PortabilityCodecError).code).toBe('yaml_duplicate_key');

    const dupJson = '{"schemaVersion":1,"scope":"workspace","scope":"bot","bots":[]}';
    let caughtJson: unknown;
    try {
      parsePortableBundleText(dupJson);
    } catch (err) {
      caughtJson = err;
    }
    expect(caughtJson).toBeInstanceOf(PortabilityCodecError);
    expect((caughtJson as PortabilityCodecError).code).toBe('yaml_duplicate_key');
  });

  it('accepts payloads up to exact 6 MiB and rejects 6 MiB + 1 byte', () => {
    const baseBundle = makeSampleBundle();
    const baseYaml = serializePortableBundleYaml(baseBundle);
    const baseBytes = getUtf8ByteLength(baseYaml);
    const paddingNeeded = PORTABILITY_MAX_BUNDLE_BYTES - baseBytes;
    // Pad with trailing YAML comment lines (valid YAML 1.2) to hit exact 6 MiB
    const exactComment = '# ' + 'x'.repeat(paddingNeeded - 2);
    const exactSixMiB = baseYaml + exactComment;
    expect(getUtf8ByteLength(exactSixMiB)).toBe(PORTABILITY_MAX_BUNDLE_BYTES);

    const ok = parsePortableBundleText(exactSixMiB);
    expect(ok.byteSize).toBe(PORTABILITY_MAX_BUNDLE_BYTES);
    expect(ok.bundle).toEqual(baseBundle);

    const overByOne = exactSixMiB + 'x';
    expect(getUtf8ByteLength(overByOne)).toBe(PORTABILITY_MAX_BUNDLE_BYTES + 1);

    let caught: unknown;
    try {
      parsePortableBundleText(overByOne);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(PortabilityBundleTooLargeError);
    expect((caught as PortabilityBundleTooLargeError).actualBytes).toBe(
      PORTABILITY_MAX_BUNDLE_BYTES + 1,
    );
    expect((caught as PortabilityBundleTooLargeError).maxBytes).toBe(
      PORTABILITY_MAX_BUNDLE_BYTES,
    );
  });

  it('rejects schema-invalid YAML with schema_validation_error', () => {
    const badYaml = 'schemaVersion: 99\nscope: workspace\nbots: []\n';
    let caught: unknown;
    try {
      parsePortableBundleText(badYaml);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(PortabilityCodecError);
    expect((caught as PortabilityCodecError).code).toBe(
      'schema_validation_error',
    );
  });
});
