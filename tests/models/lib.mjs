import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

export const TLC_INVARIANT_VIOLATION_EXIT_CODE = 12;

export function computeFileSha256(filePath) {
  const bytes = readFileSync(filePath);
  return createHash('sha256').update(bytes).digest('hex');
}

export function verifyJarIntegrity({ jarPath, expectedSha256 }) {
  const normalizedExpected = expectedSha256.trim().toLowerCase();
  if (!existsSync(jarPath)) {
    return {
      ok: false,
      reason: 'missing',
      expectedSha256: normalizedExpected,
      message: `TLC JAR not found at ${jarPath}`,
    };
  }
  const actualSha256 = computeFileSha256(jarPath);
  if (actualSha256 !== normalizedExpected) {
    return {
      ok: false,
      reason: 'mismatch',
      actualSha256,
      expectedSha256: normalizedExpected,
      message:
        `TLC JAR SHA-256 mismatch at ${jarPath}: ` +
        `expected ${normalizedExpected}, got ${actualSha256}`,
    };
  }
  return {
    ok: true,
    sha256: actualSha256,
  };
}

export function checkJavaRuntime(options = {}) {
  const javaBin = options.javaBin ?? process.env.BOTS_JAVA_BIN ?? 'java';
  const execFn =
    options.execFileSyncFn ??
    ((bin, args) =>
      spawnSync(bin, args, {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      }));

  const result = execFn(javaBin, ['-version']);
  const combined = [result.stderr ?? '', result.stdout ?? '']
    .map((part) => part.trim())
    .filter(Boolean)
    .join('\n');

  if (result.error || result.status !== 0) {
    const detail =
      combined ||
      (result.error ? result.error.message : `exit code ${result.status}`);
    return {
      ok: false,
      javaBin,
      status: result.status ?? null,
      message: `Java runtime not available (${javaBin} -version failed): ${detail}`,
    };
  }

  const versionLine =
    combined
      .split('\n')
      .map((line) => line.trim())
      .find(Boolean) ?? 'unknown';

  return {
    ok: true,
    javaBin,
    versionLine,
  };
}

export function checkSourceAnchors(repoRoot, models) {
  const checked = [];
  const failures = [];
  const fileCache = new Map();

  for (const model of models) {
    for (const anchor of model.anchors) {
      const absPath = resolve(repoRoot, anchor.file);
      let content = fileCache.get(absPath);
      if (content === undefined) {
        if (!existsSync(absPath)) {
          const failure = {
            modelId: model.id,
            file: anchor.file,
            description: anchor.description,
            message: `Missing production source file ${anchor.file} for anchor "${anchor.description}"`,
          };
          failures.push(failure);
          checked.push({ ...failure, ok: false });
          continue;
        }
        content = readFileSync(absPath, 'utf8');
        fileCache.set(absPath, content);
      }

      const matched =
        anchor.pattern instanceof RegExp
          ? anchor.pattern.test(content)
          : content.includes(anchor.pattern);

      if (!matched) {
        const failure = {
          modelId: model.id,
          file: anchor.file,
          description: anchor.description,
          message: `Anchor drift in ${anchor.file}: missing guard "${anchor.description}"`,
        };
        failures.push(failure);
        checked.push({ ...failure, ok: false });
      } else {
        checked.push({
          modelId: model.id,
          file: anchor.file,
          description: anchor.description,
          ok: true,
        });
      }
    }
  }

  return {
    ok: failures.length === 0,
    total: checked.length,
    checked,
    failures,
  };
}

export function parseGapLedger(markdown) {
  const lines = markdown.split('\n');
  let headerIdx = -1;
  let statusCol = -1;
  let idCol = -1;
  let areaCol = -1;
  let gapCol = -1;

  for (let i = 0; i < lines.length - 1; i++) {
    const line = lines[i].trim();
    const sep = lines[i + 1].trim();
    if (!line.startsWith('|') || !sep.startsWith('|')) continue;
    const cols = splitMarkdownRow(line).map((c) => c.toLowerCase());
    const sepCols = splitMarkdownRow(sep);
    if (
      sepCols.length !== cols.length ||
      !sepCols.every((c) => /^:?-{3,}:?$/.test(c))
    ) {
      continue;
    }
    statusCol = cols.findIndex((c) => c === 'status');
    idCol = cols.findIndex((c) => c === 'id');
    areaCol = cols.findIndex((c) => c.includes('model') || c.includes('area'));
    gapCol = cols.findIndex((c) => c === 'gap');
    if (statusCol !== -1 && idCol !== -1) {
      headerIdx = i + 2;
      break;
    }
  }

  if (headerIdx === -1) {
    return {
      ok: false,
      entries: [],
      openCount: 0,
      resolvedCount: 0,
      error: 'Gap ledger table with ID and Status columns not found.',
    };
  }

  const entries = [];
  for (let i = headerIdx; i < lines.length; i++) {
    const raw = lines[i].trim();
    if (!raw.startsWith('|')) break;
    const cells = splitMarkdownRow(raw);
    if (cells.length <= Math.max(idCol, statusCol)) continue;
    const id = cells[idCol];
    const status = cells[statusCol].toLowerCase();
    if (!id || (status !== 'open' && status !== 'resolved')) {
      return {
        ok: false,
        entries: [],
        openCount: 0,
        resolvedCount: 0,
        error: `Invalid gap ledger row "${raw}": Status must be "open" or "resolved".`,
      };
    }
    entries.push({
      id,
      area: areaCol >= 0 ? (cells[areaCol] ?? '') : '',
      gap: gapCol >= 0 ? (cells[gapCol] ?? '') : '',
      status,
    });
  }

  const openCount = entries.filter((e) => e.status === 'open').length;
  const resolvedCount = entries.filter((e) => e.status === 'resolved').length;
  return {
    ok: true,
    entries,
    openCount,
    resolvedCount,
  };
}

function splitMarkdownRow(line) {
  return line
    .replace(/^\|/, '')
    .replace(/\|$/, '')
    .split('|')
    .map((cell) => cell.trim());
}

export function evaluateTlcResult({ mode, exitCode, output, expectedInvariant }) {
  const violatedMatch = output.match(/Invariant\s+([A-Za-z0-9_]+)\s+is violated/);
  const violatedInvariant = violatedMatch ? violatedMatch[1] : null;

  if (mode === 'positive') {
    if (exitCode === 0) {
      return { ok: true, exitCode, violatedInvariant: null };
    }
    return {
      ok: false,
      exitCode,
      violatedInvariant,
      message:
        violatedInvariant
          ? `Positive contract violated invariant ${violatedInvariant} (exit ${exitCode}).`
          : `Positive contract failed with TLC exit code ${exitCode}.`,
    };
  }

  if (exitCode !== TLC_INVARIANT_VIOLATION_EXIT_CODE) {
    return {
      ok: false,
      exitCode,
      violatedInvariant,
      message: `Negative counterexample expected TLC exit code ${TLC_INVARIANT_VIOLATION_EXIT_CODE}, got ${exitCode}.`,
    };
  }
  if (violatedInvariant !== expectedInvariant) {
    return {
      ok: false,
      exitCode,
      violatedInvariant,
      message: `Negative counterexample expected invariant "${expectedInvariant}" violation, got "${violatedInvariant ?? 'none'}".`,
    };
  }
  return {
    ok: true,
    exitCode,
    violatedInvariant,
  };
}

export function formatSetupInstructions({ jarPath, url, expectedSha256 }) {
  return [
    'TLA+/TLC model checking requires Java 17+ and the SHA-256-verified tla2tools.jar.',
    '',
    '1. Install Java 17+:',
    '   - macOS (Homebrew): brew install openjdk@17',
    '     and add to PATH: export PATH="/opt/homebrew/opt/openjdk@17/bin:$PATH"',
    '   - Ubuntu / Debian: sudo apt-get update && sudo apt-get install -y openjdk-17-jre-headless',
    '   - Verify: java -version',
    '',
    '2. Install verified tla2tools.jar:',
    '   pnpm test:models:install',
    `   (Downloads ${url}`,
    `    to ${jarPath} and verifies SHA-256 ${expectedSha256})`,
    '',
    '3. Re-run model checking:',
    '   pnpm test:models',
  ].join('\n');
}

export function writeArtifactFile(filePath, content) {
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, content, 'utf8');
}

export function runTlcProcess({ javaBin, jarPath, tlaPath, cfgPath, metaDir }) {
  mkdirSync(metaDir, { recursive: true });
  const proc = spawnSync(
    javaBin,
    [
      '-XX:+UseParallelGC',
      '-cp',
      jarPath,
      'tlc2.TLC',
      '-config',
      cfgPath,
      '-metadir',
      metaDir,
      '-workers',
      '1',
      '-cleanup',
      tlaPath,
    ],
    {
      cwd: metaDir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  const output = [proc.stdout ?? '', proc.stderr ?? ''].filter(Boolean).join('\n');
  return {
    exitCode: proc.status ?? (proc.error ? 1 : 1),
    output: proc.error ? `${output}\n${proc.error.message}`.trim() : output,
  };
}

function renderSummaryMarkdown(summary) {
  const lines = [
    '# TLA+/TLC Concurrency Model Run Summary',
    '',
    `- **Status**: ${summary.ok ? 'PASS' : 'FAIL'}`,
    `- **Stage**: ${summary.stage}`,
    `- **Run ID**: \`${summary.runId}\``,
    `- **Timestamp**: ${summary.timestamp}`,
    `- **Open Model Gaps**: ${summary.openGaps}`,
    `- **Java**: ${summary.java.ok ? summary.java.versionLine : `MISSING (${summary.java.message})`}`,
    `- **TLC JAR**: ${summary.jar.ok ? `verified (${summary.jar.sha256})` : `FAILED (${summary.jar.message})`}`,
    `- **Source Anchors**: ${summary.anchors.ok ? `PASS (${summary.anchors.total}/${summary.anchors.total})` : `FAIL (${summary.anchors.failures.length} drift issue(s))`}`,
    '',
  ];

  if (summary.anchors.failures.length > 0) {
    lines.push('## Source Anchor Failures', '');
    for (const f of summary.anchors.failures) {
      lines.push(`- \`${f.file}\`: ${f.message}`);
    }
    lines.push('');
  }

  if (summary.configs.length > 0) {
    lines.push(
      '## TLC Configurations',
      '',
      '| Config | Mode | Expected | Exit Code | Violated Invariant | Result |',
      '| --- | --- | --- | --- | --- | --- |',
    );
    for (const c of summary.configs) {
      const expected =
        c.mode === 'positive'
          ? 'exit 0'
          : `exit 12 (${c.expectedInvariant})`;
      lines.push(
        `| ${c.name} | ${c.mode} | ${expected} | ${c.exitCode} | ${c.violatedInvariant ?? '-'} | ${c.ok ? 'PASS' : 'FAIL'} |`,
      );
    }
    lines.push('');
  }

  return `${lines.join('\n')}\n`;
}

export function runModelSuite(options) {
  const {
    repoRoot,
    models,
    jarPath,
    expectedSha256,
    tlcUrl,
    gapLedgerPath,
    artifactDir,
    runId = new Date().toISOString().replace(/[:.]/g, '-'),
    checkJavaFn = () => checkJavaRuntime(),
    runTlcFn,
  } = options;

  const timestamp = new Date().toISOString();
  mkdirSync(artifactDir, { recursive: true });

  const gapLedger = existsSync(gapLedgerPath)
    ? parseGapLedger(readFileSync(gapLedgerPath, 'utf8'))
    : { ok: false, entries: [], openCount: 0, resolvedCount: 0, error: `Missing ${gapLedgerPath}` };

  const anchors = checkSourceAnchors(repoRoot, models);
  const java = checkJavaFn();
  const jar = verifyJarIntegrity({ jarPath, expectedSha256 });

  const summary = {
    ok: false,
    stage: 'preflight',
    runId,
    timestamp,
    artifactDir,
    openGaps: gapLedger.ok ? gapLedger.openCount : -1,
    gapLedger: {
      ok: gapLedger.ok,
      openCount: gapLedger.openCount,
      resolvedCount: gapLedger.resolvedCount,
      ...(gapLedger.error ? { error: gapLedger.error } : {}),
    },
    java,
    jar,
    anchors: {
      ok: anchors.ok,
      total: anchors.total,
      failures: anchors.failures,
    },
    configs: [],
  };

  const needsSetup = !java.ok || !jar.ok;
  const setupInstructions = needsSetup
    ? formatSetupInstructions({ jarPath, url: tlcUrl, expectedSha256 })
    : '';

  if (!gapLedger.ok || !anchors.ok || needsSetup) {
    writeArtifactFile(join(artifactDir, 'summary.json'), `${JSON.stringify(summary, null, 2)}\n`);
    writeArtifactFile(join(artifactDir, 'summary.md'), renderSummaryMarkdown(summary));
    return { ok: false, summary, setupInstructions };
  }

  summary.stage = 'tlc';
  const invokeTlc =
    runTlcFn ??
    (({ tlaPath, cfgPath, metaDir }) =>
      runTlcProcess({
        javaBin: java.javaBin ?? 'java',
        jarPath,
        tlaPath,
        cfgPath,
        metaDir,
      }));

  let allConfigsPassed = true;
  for (const model of models) {
    const tlaPath = resolve(repoRoot, model.tlaFile);
    const runs = [
      {
        name: model.positiveConfig.name,
        cfgFile: model.positiveConfig.cfgFile,
        mode: 'positive',
        expectedInvariant: null,
      },
      ...model.negativeConfigs.map((neg) => ({
        name: neg.name,
        cfgFile: neg.cfgFile,
        mode: 'negative',
        expectedInvariant: neg.expectedInvariant,
      })),
    ];

    for (const cfg of runs) {
      const cfgPath = resolve(repoRoot, cfg.cfgFile);
      const metaDir = join(artifactDir, 'tlc-meta', cfg.name);
      const raw = invokeTlc({
        modelId: model.id,
        cfgName: cfg.name,
        mode: cfg.mode,
        expectedInvariant: cfg.expectedInvariant,
        tlaPath,
        cfgPath,
        metaDir,
      });

      const logFile = `${cfg.name}.log`;
      writeArtifactFile(join(artifactDir, logFile), raw.output ?? '');

      const evaluation = evaluateTlcResult({
        mode: cfg.mode,
        exitCode: raw.exitCode,
        output: raw.output ?? '',
        expectedInvariant: cfg.expectedInvariant,
      });

      if (!evaluation.ok) {
        allConfigsPassed = false;
      }

      summary.configs.push({
        modelId: model.id,
        name: cfg.name,
        mode: cfg.mode,
        cfgFile: cfg.cfgFile,
        expectedInvariant: cfg.expectedInvariant,
        exitCode: evaluation.exitCode,
        violatedInvariant: evaluation.violatedInvariant,
        ok: evaluation.ok,
        ...(evaluation.message ? { message: evaluation.message } : {}),
        logFile,
      });
    }
  }

  summary.ok = allConfigsPassed;
  writeArtifactFile(join(artifactDir, 'summary.json'), `${JSON.stringify(summary, null, 2)}\n`);
  writeArtifactFile(join(artifactDir, 'summary.md'), renderSummaryMarkdown(summary));

  return { ok: summary.ok, summary, setupInstructions: '' };
}
