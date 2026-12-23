import {
  closeSync,
  existsSync,
  fchmodSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { extname, join } from 'node:path';
import type { FullResult, Reporter } from '@playwright/test/reporter';

export interface SecretFinding {
  readonly rule: string;
  readonly source: string;
  readonly redactedPreview: string;
}

export interface EvidenceScanOptions {
  readonly forbiddenValues?: readonly string[];
}

export interface TestAttachmentLike {
  readonly name: string;
  readonly contentType?: string;
  readonly path?: string;
  readonly body?: Buffer | string;
}

interface SecretRule {
  readonly name: string;
  readonly pattern: RegExp;
}

const TEXT_EXTENSIONS = new Set([
  '.json',
  '.html',
  '.txt',
  '.log',
  '.md',
  '.aria',
  '.xml',
  '.har',
  '.yaml',
  '.yml',
  '.csv',
]);

const MAX_SCAN_FILE_BYTES = 5 * 1024 * 1024;

// Build provider key prefix regexes dynamically so static secret scanners never match this definition.
const PROVIDER_KEY_PATTERN = new RegExp(
  [
    '\\b(?:sk' + '-ant-[a-zA-Z0-9_-]{16,}',
    'sk' + '-proj-[a-zA-Z0-9_-]{16,}',
    'e2b' + '_[a-zA-Z0-9]{20,}',
    'AK' + 'IA[0-9A-Z]{16}',
    'ghp' + '_[a-zA-Z0-9]{30,})\\b',
  ].join('|'),
  'g',
);

const SECRET_RULES: readonly SecretRule[] = [
  {
    name: 'session-cookie',
    pattern: /\bbots_session\s*=\s*[^\s;,'"]+/gi,
  },
  {
    name: 'bearer-token',
    pattern: /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}/g,
  },
  {
    name: 'routine-webhook-token',
    pattern: /\brtk_[A-Za-z0-9_-]{12,}\b/g,
  },
  {
    name: 'sensitive-json-field',
    pattern:
      /"(?:sessionToken|webhookToken|apiKey|password|accessToken|refreshToken|SESSION_SECRET)"\s*:\s*"[^"\s][^"]*"/g,
  },
  {
    name: 'provider-api-key',
    pattern: PROVIDER_KEY_PATTERN,
  },
];

function redactValue(raw: string): string {
  if (raw.length <= 8) {
    return '<redacted>';
  }
  return `${raw.slice(0, 3)}***${raw.slice(-2)}`;
}

export function scanTextForSecrets(
  text: string,
  source: string,
  options: EvidenceScanOptions = {},
): readonly SecretFinding[] {
  const findings: SecretFinding[] = [];

  for (const rule of SECRET_RULES) {
    rule.pattern.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = rule.pattern.exec(text)) !== null) {
      findings.push({
        rule: rule.name,
        source,
        redactedPreview: redactValue(match[0]),
      });
    }
  }

  for (const value of options.forbiddenValues ?? []) {
    if (value.length >= 6 && text.includes(value)) {
      findings.push({
        rule: 'forbidden-value',
        source,
        redactedPreview: redactValue(value),
      });
    }
  }

  return findings;
}

function isScannableFile(filePath: string): boolean {
  return TEXT_EXTENSIONS.has(extname(filePath).toLowerCase());
}

export function scanFileForSecrets(
  filePath: string,
  options: EvidenceScanOptions = {},
): readonly SecretFinding[] {
  if (!existsSync(filePath) || !isScannableFile(filePath)) {
    return [];
  }
  const stats = statSync(filePath);
  if (!stats.isFile() || stats.size > MAX_SCAN_FILE_BYTES) {
    return [];
  }
  const content = readFileSync(filePath, 'utf8');
  return scanTextForSecrets(content, filePath, options);
}

export function scanDirectoryForSecrets(
  dirPath: string,
  options: EvidenceScanOptions = {},
): readonly SecretFinding[] {
  if (!existsSync(dirPath)) {
    return [];
  }
  const findings: SecretFinding[] = [];
  const entries = readdirSync(dirPath, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = join(dirPath, entry.name);
    if (entry.isDirectory()) {
      findings.push(...scanDirectoryForSecrets(fullPath, options));
    } else if (entry.isFile()) {
      findings.push(...scanFileForSecrets(fullPath, options));
    }
  }
  return findings;
}

function isTextContentType(contentType: string | undefined): boolean {
  if (!contentType) {
    return true;
  }
  const lower = contentType.toLowerCase();
  return (
    lower.startsWith('text/') ||
    lower.includes('json') ||
    lower.includes('xml') ||
    lower.includes('yaml')
  );
}

export function scanAttachmentsForSecrets(
  attachments: readonly TestAttachmentLike[],
  options: EvidenceScanOptions = {},
): readonly SecretFinding[] {
  const findings: SecretFinding[] = [];
  for (const attachment of attachments) {
    if (!isTextContentType(attachment.contentType)) {
      continue;
    }
    if (attachment.body !== undefined) {
      const text =
        typeof attachment.body === 'string'
          ? attachment.body
          : attachment.body.toString('utf8');
      findings.push(
        ...scanTextForSecrets(text, `attachment:${attachment.name}`, options),
      );
    } else if (attachment.path) {
      findings.push(...scanFileForSecrets(attachment.path, options));
    }
  }
  return findings;
}

function formatFindings(findings: readonly SecretFinding[]): string {
  return findings
    .map((f) => `- [${f.rule}] ${f.source} (${f.redactedPreview})`)
    .join('\n');
}

export function assertNoSecretsInAttachments(
  attachments: readonly TestAttachmentLike[],
  options: EvidenceScanOptions = {},
): void {
  const findings = scanAttachmentsForSecrets(attachments, options);
  if (findings.length > 0) {
    throw new Error(
      `Credential leak detected in E2E test attachments:\n${formatFindings(findings)}`,
    );
  }
}

export function assertNoSecretsInDirectory(
  dirPath: string,
  options: EvidenceScanOptions = {},
): void {
  const findings = scanDirectoryForSecrets(dirPath, options);
  if (findings.length > 0) {
    throw new Error(
      `Credential leak detected in E2E artifacts (${dirPath}):\n${formatFindings(findings)}`,
    );
  }
}

export function getRunSecretsFilePath(runId: string): string {
  const safeRunId = runId.replace(/[^A-Za-z0-9._-]/g, '_');
  return join(tmpdir(), `bots-e2e-secrets-${safeRunId}.ndjson`);
}

export function recordRunSecrets(
  runId: string,
  values: readonly string[],
): void {
  const lines = values
    .filter((v) => v.trim().length >= 6)
    .map((v) => `${JSON.stringify(v)}\n`);
  if (lines.length === 0) {
    return;
  }
  const filePath = getRunSecretsFilePath(runId);
  const fd = openSync(filePath, 'a', 0o600);
  try {
    fchmodSync(fd, 0o600);
    writeSync(fd, lines.join(''), undefined, 'utf8');
  } finally {
    closeSync(fd);
  }
}

function readRunSecretsFile(filePath: string): readonly string[] {
  if (!existsSync(filePath)) {
    return [];
  }
  const raw = readFileSync(filePath, 'utf8');
  const values: string[] = [];
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) {
      continue;
    }
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (typeof parsed === 'string' && parsed.trim().length >= 6) {
        values.push(parsed);
      }
    } catch {
      // Ignore malformed line
    }
  }
  return values;
}

export interface EvidenceGuardReporterOptions {
  readonly artifactsDir: string;
  readonly runId?: string;
  readonly forbiddenValues?: readonly string[];
}

export class EvidenceGuardReporter implements Reporter {
  private readonly artifactsDir: string;
  private readonly runId: string | undefined;
  private readonly forbiddenValues: readonly string[];

  constructor(options: EvidenceGuardReporterOptions) {
    this.artifactsDir = options.artifactsDir;
    this.runId = options.runId;
    this.forbiddenValues = options.forbiddenValues ?? [];
  }

  async onEnd(
    _result: FullResult,
  ): Promise<{ status?: FullResult['status'] } | undefined> {
    const runSecretsFile = this.runId
      ? getRunSecretsFilePath(this.runId)
      : null;
    try {
      const workerSecrets = runSecretsFile
        ? readRunSecretsFile(runSecretsFile)
        : [];
      const forbiddenValues = [
        ...new Set([...this.forbiddenValues, ...workerSecrets]),
      ];
      const findings = scanDirectoryForSecrets(this.artifactsDir, {
        forbiddenValues,
      });
      if (findings.length > 0) {
        process.stderr.write(
          `\n[evidence-guard] Credential leak detected in E2E artifacts:\n${formatFindings(findings)}\n`,
        );
        return { status: 'failed' };
      }
      return undefined;
    } finally {
      if (runSecretsFile) {
        rmSync(runSecretsFile, { force: true });
      }
    }
  }
}

export default EvidenceGuardReporter;
