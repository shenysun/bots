import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { checkJavaRuntime, runModelSuite } from './lib.mjs';
import { GAP_LEDGER_REL_PATH, MODELS, TLC_TOOL } from './manifest.mjs';

const BREW_OPENJDK_CANDIDATES = [
  '/opt/homebrew/opt/openjdk@17/bin/java',
  '/usr/local/opt/openjdk@17/bin/java',
];

function checkJavaWithBrewFallback() {
  const primary = checkJavaRuntime();
  if (primary.ok || process.env.BOTS_JAVA_BIN) {
    return primary;
  }
  for (const candidate of BREW_OPENJDK_CANDIDATES) {
    if (existsSync(candidate)) {
      const probed = checkJavaRuntime({ javaBin: candidate });
      if (probed.ok) return probed;
    }
  }
  return primary;
}

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(THIS_DIR, '..', '..');

const runId = `models-${new Date().toISOString().replace(/[:.]/g, '-')}`;
const artifactDir = process.env.BOTS_MODELS_ARTIFACT_DIR
  ? resolve(process.env.BOTS_MODELS_ARTIFACT_DIR)
  : join(REPO_ROOT, 'tests', 'artifacts', runId, 'models');
const jarPath = process.env.BOTS_TLC_JAR
  ? resolve(process.env.BOTS_TLC_JAR)
  : resolve(REPO_ROOT, TLC_TOOL.jarRelPath);

const result = runModelSuite({
  repoRoot: REPO_ROOT,
  models: MODELS,
  jarPath,
  expectedSha256: TLC_TOOL.sha256,
  tlcUrl: TLC_TOOL.url,
  gapLedgerPath: resolve(REPO_ROOT, GAP_LEDGER_REL_PATH),
  artifactDir,
  runId,
  checkJavaFn: checkJavaWithBrewFallback,
});

const { summary, setupInstructions } = result;

if (!result.ok) {
  process.stderr.write(`TLA+/TLC model check FAILED (stage: ${summary.stage}).\n`);
  if (!summary.gapLedger.ok) {
    process.stderr.write(`  - Gap ledger: ${summary.gapLedger.error}\n`);
  }
  if (!summary.anchors.ok) {
    for (const failure of summary.anchors.failures) {
      process.stderr.write(`  - Anchor drift: ${failure.message}\n`);
    }
  }
  if (!summary.java.ok) {
    process.stderr.write(`  - Java runtime: ${summary.java.message}\n`);
  }
  if (!summary.jar.ok) {
    process.stderr.write(`  - TLC JAR: ${summary.jar.message}\n`);
  }
  for (const cfg of summary.configs.filter((c) => !c.ok)) {
    process.stderr.write(`  - ${cfg.name}: ${cfg.message}\n`);
  }
  if (setupInstructions) {
    process.stderr.write(`\n${setupInstructions}\n`);
  }
  process.stderr.write(
    `\nOpen model gaps: ${summary.openGaps}\nArtifacts: ${summary.artifactDir}\n`,
  );
  process.exit(1);
}

process.stdout.write(
  `TLA+/TLC model check PASSED (${summary.configs.length} configs, ${summary.anchors.total} source anchors, ${summary.openGaps} open model gaps).\n` +
    `Artifacts: ${summary.artifactDir}\n`,
);
