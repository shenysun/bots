import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const SELF_PATH = 'scripts/check-guardrails.mjs';
const MAX_PROD_LINES = 600;
const WARN_PROD_LINES = 520;
const MAX_OTHER_LINES = 800;

const CODE_FILE_RE = /\.(ts|vue|js|mjs)$/;
const PROD_SRC_RE = /^(apps|packages)\/[^/]+\/src\//;
const TEST_OR_SCRIPT_RE = /^((apps|packages)\/[^/]+\/tests\/|scripts\/)/;

const BANNED_CODE_PATTERNS = [
  { re: /\bas\s+any\b/, label: 'Banned "as any" type assertion' },
  { re: /@ts-ignore\b/, label: 'Banned "@ts-ignore" directive' },
  { re: /@ts-expect-error\b/, label: 'Banned "@ts-expect-error" directive' },
  { re: /\bignoreDeprecations\b/, label: 'Banned "ignoreDeprecations" compiler option' },
];

const PROD_ONLY_PATTERNS = [
  { re: /\bconsole\.log\s*\(/, label: 'Banned "console.log" in production source' },
];

const SECRET_PATTERNS = [
  { re: /\bsk-ant-[a-zA-Z0-9_-]{16,}\b/, label: 'Potential hardcoded Anthropic API key' },
  { re: /\bsk-proj-[a-zA-Z0-9_-]{16,}\b/, label: 'Potential hardcoded OpenAI API key' },
  { re: /\be2b_[a-zA-Z0-9]{20,}\b/, label: 'Potential hardcoded E2B API key' },
  { re: /\bAKIA[0-9A-Z]{16}\b/, label: 'Potential hardcoded AWS access key' },
  { re: /\bghp_[a-zA-Z0-9]{30,}\b/, label: 'Potential hardcoded GitHub token' },
];

function resolveRepoRoot() {
  return execFileSync('git', ['rev-parse', '--show-toplevel'], {
    encoding: 'utf8',
  }).trim();
}

function listCandidateFiles(repoRoot) {
  const raw = execFileSync(
    'git',
    ['-C', repoRoot, 'ls-files', '--cached', '--others', '--exclude-standard'],
    { encoding: 'utf8' },
  );
  return [
    ...new Set(
      raw
        .split('\n')
        .map((line) => line.trim())
        .filter((rel) => {
          if (rel.length === 0) return false;
          const abs = join(repoRoot, rel);
          return existsSync(abs) && lstatSync(abs).isFile();
        }),
    ),
  ];
}

function countLines(content) {
  if (content.length === 0) return 0;
  const parts = content.split('\n');
  return content.endsWith('\n') ? parts.length - 1 : parts.length;
}

function checkSingleFile(repoRoot, relPath) {
  if (relPath === SELF_PATH || /\.(png|jpg|jpeg|webp|ico|woff2?)$/.test(relPath)) {
    return [];
  }
  const content = readFileSync(join(repoRoot, relPath), 'utf8');
  const lines = content.split('\n');
  const lineTotal = countLines(content);
  const isProdSrc = PROD_SRC_RE.test(relPath) && CODE_FILE_RE.test(relPath);
  const isTestOrScript = TEST_OR_SCRIPT_RE.test(relPath) && CODE_FILE_RE.test(relPath);

  const sizeIssues =
    isProdSrc && lineTotal >= MAX_PROD_LINES
      ? [`${relPath}:1 — File has ${lineTotal} lines (must be < ${MAX_PROD_LINES})`]
      : isTestOrScript && lineTotal >= MAX_OTHER_LINES
        ? [`${relPath}:1 — File has ${lineTotal} lines (must be < ${MAX_OTHER_LINES})`]
        : [];

  const activeRules = [
    ...SECRET_PATTERNS,
    ...(CODE_FILE_RE.test(relPath) ? BANNED_CODE_PATTERNS : []),
    ...(isProdSrc ? PROD_ONLY_PATTERNS : []),
  ];

  const patternIssues = lines.flatMap((lineText, idx) =>
    activeRules
      .filter((rule) => rule.re.test(lineText))
      .map((rule) => `${relPath}:${idx + 1} — ${rule.label}`),
  );

  return [...sizeIssues, ...patternIssues];
}

function checkDrizzleJournal(repoRoot) {
  const journalRel = 'apps/server/drizzle/meta/_journal.json';
  const journalAbs = join(repoRoot, journalRel);
  if (!existsSync(journalAbs)) return [];

  const parsed = JSON.parse(readFileSync(journalAbs, 'utf8'));
  const entries = Array.isArray(parsed.entries) ? parsed.entries : [];
  const seenTags = new Set();

  return entries.flatMap((entry, expectedIdx) => {
    const issues = [];
    if (entry.idx !== expectedIdx) {
      issues.push(
        `${journalRel} — Entry "${entry.tag}" has idx=${entry.idx}, expected ${expectedIdx}`,
      );
    }
    if (seenTags.has(entry.tag)) {
      issues.push(`${journalRel} — Duplicate migration tag "${entry.tag}"`);
    }
    seenTags.add(entry.tag);
    const prev = expectedIdx > 0 ? entries[expectedIdx - 1] : null;
    if (prev && typeof entry.when === 'number' && entry.when <= prev.when) {
      issues.push(
        `${journalRel} — Entry "${entry.tag}" timestamp (${entry.when}) must exceed "${prev.tag}" (${prev.when})`,
      );
    }
    const sqlRel = `apps/server/drizzle/${entry.tag}.sql`;
    if (!existsSync(join(repoRoot, sqlRel))) {
      issues.push(`${journalRel} — Missing SQL file ${sqlRel}`);
    }
    return issues;
  });
}

function checkAdrNumbers(repoRoot) {
  const adrDir = join(repoRoot, 'docs/adr');
  if (!existsSync(adrDir)) return [];
  const seen = new Map();
  const issues = [];
  for (const name of readdirSync(adrDir).sort()) {
    const match = /^(\d{4})-.+\.md$/.exec(name);
    if (!match) continue;
    const num = match[1];
    const prev = seen.get(num);
    if (prev) {
      issues.push(
        `docs/adr/${name} — Duplicate ADR number ${num} (already used by docs/adr/${prev})`,
      );
    } else {
      seen.set(num, name);
    }
  }
  return issues;
}

function collectSoftSizeWarnings(repoRoot, files) {
  const warnings = [];
  for (const relPath of files) {
    if (relPath === SELF_PATH || !PROD_SRC_RE.test(relPath) || !CODE_FILE_RE.test(relPath)) {
      continue;
    }
    const lineTotal = countLines(readFileSync(join(repoRoot, relPath), 'utf8'));
    if (lineTotal >= WARN_PROD_LINES && lineTotal < MAX_PROD_LINES) {
      warnings.push(`${relPath} (${lineTotal}/${MAX_PROD_LINES} lines)`);
    }
  }
  return warnings;
}

function main() {
  const repoRoot = resolveRepoRoot();
  const files = listCandidateFiles(repoRoot);
  const violations = [
    ...files.flatMap((rel) => checkSingleFile(repoRoot, rel)),
    ...checkDrizzleJournal(repoRoot),
    ...checkAdrNumbers(repoRoot),
  ];

  if (violations.length > 0) {
    process.stderr.write(
      `Guardrail check failed (${violations.length} issue${violations.length === 1 ? '' : 's'}):\n` +
        violations.map((v) => `  - ${v}`).join('\n') +
        '\n',
    );
    process.exit(1);
  }

  const warnings = collectSoftSizeWarnings(repoRoot, files);
  if (warnings.length > 0) {
    process.stderr.write(
      `Guardrail size heads-up (>= ${WARN_PROD_LINES} lines, consider splitting before next merge):\n` +
        warnings.map((w) => `  - ${w}`).join('\n') +
        '\n',
    );
  }

  process.stdout.write(`Guardrails passed (${files.length} files verified).\n`);
}

main();
