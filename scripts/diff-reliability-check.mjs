import { execFileSync } from 'node:child_process';

const DEFAULT_BASE_REF = 'origin/main';
const REVIEW_DOC_PATH = 'REVIEW.md';
const CHECKLIST_PATH = 'docs/verification/reliability-checklist.json';

function parseArgs(argv) {
  const opts = {
    baseRef: process.env.BOTS_REVIEW_BASE_REF || DEFAULT_BASE_REF,
    json: false,
    committedOnly: false,
    requireBaseRules: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--base') {
      const next = argv[i + 1];
      if (!next || next.startsWith('--')) {
        throw new Error('Missing value for --base <ref>');
      }
      opts.baseRef = next;
      i += 1;
    } else if (arg === '--json') {
      opts.json = true;
    } else if (arg === '--committed-only') {
      opts.committedOnly = true;
    } else if (arg === '--require-base-rules') {
      opts.requireBaseRules = true;
    } else if (arg === '--help' || arg === '-h') {
      opts.help = true;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return opts;
}

function runGit(args) {
  return execFileSync('git', args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function resolveCommit(ref) {
  try {
    return runGit(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]).trim();
  } catch {
    return null;
  }
}

function readGitObject(ref, relPath) {
  try {
    return {
      found: true,
      content: runGit(['show', `${ref}:${relPath}`]),
    };
  } catch {
    return { found: false, content: null };
  }
}

function collectChangedFiles(baseRef, committedOnly) {
  const files = new Set();
  const addLines = (raw) => {
    for (const line of raw.split('\n')) {
      const trimmed = line.trim();
      if (trimmed.length > 0) files.add(trimmed);
    }
  };

  addLines(runGit(['diff', '--name-only', `${baseRef}...HEAD`]));
  if (!committedOnly) {
    addLines(runGit(['diff', '--name-only', '--cached']));
    addLines(runGit(['diff', '--name-only']));
    addLines(runGit(['ls-files', '--others', '--exclude-standard']));
  }

  return [...files].sort();
}

function globToRegExp(glob) {
  let out = '^';
  for (let i = 0; i < glob.length; i += 1) {
    const ch = glob[i];
    if (ch === '*') {
      if (glob[i + 1] === '*') {
        if (glob[i + 2] === '/') {
          out += '(?:.*/)?';
          i += 2;
        } else {
          out += '.*';
          i += 1;
        }
      } else {
        out += '[^/]*';
      }
    } else if (ch === '?') {
      out += '[^/]';
    } else if ('\\^$.|+()[]{}'.includes(ch)) {
      out += `\\${ch}`;
    } else {
      out += ch;
    }
  }
  out += '$';
  return new RegExp(out);
}

function matchChecklist(rules, changedFiles) {
  const matched = [];
  for (const rule of rules) {
    const matchers = rule.paths.map(globToRegExp);
    const matchedFiles = changedFiles.filter((file) =>
      matchers.some((re) => re.test(file)),
    );
    if (matchedFiles.length > 0) {
      matched.push({
        id: rule.id,
        title: rule.title,
        rationale: rule.rationale,
        matchedFiles,
        checks: rule.checks,
      });
    }
  }
  return matched;
}

function formatTextReport(report) {
  const lines = [
    `Diff reliability check (base: ${report.baseRef} @ ${report.baseCommit.slice(0, 8)})`,
    `Review guide loaded from ${report.baseRef}:${REVIEW_DOC_PATH} (tamper-resistant git object read).`,
    `Changed files inspected: ${report.changedFiles.length}`,
  ];

  if (report.matchedChecks.length === 0) {
    lines.push('No high-risk reliability checklist items triggered.');
    return `${lines.join('\n')}\n`;
  }

  lines.push(
    `Triggered reliability areas (${report.matchedChecks.length}):`,
    '',
  );

  for (const item of report.matchedChecks) {
    lines.push(`[${item.id}] ${item.title}`);
    lines.push(`  Why: ${item.rationale}`);
    lines.push(`  Files: ${item.matchedFiles.join(', ')}`);
    for (const check of item.checks) {
      lines.push(`  - [ ] ${check}`);
    }
    lines.push('');
  }

  return `${lines.join('\n')}`;
}

function emit(opts, payload, text) {
  if (opts.json) {
    process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
  } else {
    process.stdout.write(text);
  }
}

function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`Error: ${err.message}\n`);
    process.exit(1);
  }

  if (opts.help) {
    process.stdout.write(
      'Usage: node scripts/diff-reliability-check.mjs [--base <ref>] [--committed-only] [--json] [--require-base-rules]\n',
    );
    return;
  }

  const baseCommit = resolveCommit(opts.baseRef);
  if (!baseCommit) {
    const message = `Base ref "${opts.baseRef}" not found. Fetch origin/main or pass --base <ref>.`;
    if (opts.json) {
      process.stdout.write(
        `${JSON.stringify({ status: 'error', baseRef: opts.baseRef, error: message }, null, 2)}\n`,
      );
    } else {
      process.stderr.write(`Error: ${message}\n`);
    }
    process.exit(1);
  }

  const reviewObj = readGitObject(opts.baseRef, REVIEW_DOC_PATH);
  const checklistObj = readGitObject(opts.baseRef, CHECKLIST_PATH);

  if (!reviewObj.found && !checklistObj.found) {
    const message =
      `Bootstrap: "${opts.baseRef}" (${baseCommit.slice(0, 8)}) does not yet contain ` +
      `${REVIEW_DOC_PATH} or ${CHECKLIST_PATH}. Refusing to load rules from the checked-out ` +
      `working tree to preserve tamper resistance. Pass --base <ref> pointing to a commit ` +
      `containing baseline rules to evaluate before initial merge to main.`;
    const payload = {
      status: 'bootstrap',
      baseRef: opts.baseRef,
      baseCommit,
      reviewDocLoaded: false,
      changedFiles: collectChangedFiles(opts.baseRef, opts.committedOnly),
      matchedChecks: [],
      message,
    };
    emit(opts, payload, `${message}\n`);
    if (opts.requireBaseRules) {
      process.exit(1);
    }
    return;
  }

  if (!reviewObj.found || !checklistObj.found) {
    const missing = [!reviewObj.found && REVIEW_DOC_PATH, !checklistObj.found && CHECKLIST_PATH]
      .filter(Boolean)
      .join(', ');
    process.stderr.write(
      `Error: Base ref "${opts.baseRef}" has incomplete review baseline (missing: ${missing}).\n`,
    );
    process.exit(1);
  }

  let checklist;
  try {
    checklist = JSON.parse(checklistObj.content);
  } catch (err) {
    process.stderr.write(
      `Error: Failed to parse ${opts.baseRef}:${CHECKLIST_PATH}: ${err.message}\n`,
    );
    process.exit(1);
  }

  if (!Array.isArray(checklist.rules)) {
    process.stderr.write(
      `Error: Invalid checklist format in ${opts.baseRef}:${CHECKLIST_PATH}: expected "rules" array.\n`,
    );
    process.exit(1);
  }

  const changedFiles = collectChangedFiles(opts.baseRef, opts.committedOnly);
  const matchedChecks = matchChecklist(checklist.rules, changedFiles);

  const report = {
    status: 'ok',
    baseRef: opts.baseRef,
    baseCommit,
    reviewDocLoaded: true,
    reviewDocPath: REVIEW_DOC_PATH,
    checklistPath: CHECKLIST_PATH,
    changedFiles,
    matchedChecks,
  };

  emit(opts, report, formatTextReport(report));
}

main();
