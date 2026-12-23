import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const VALID_MODES = new Set(['off', 'observe', 'enforce']);
const VERIFIED_MARKERS = new Set(['check', 'e2e-smoke', 'e2e', 'models']);
const ALL_MARKERS = new Set([...VERIFIED_MARKERS, 'none']);
const MAX_CONSECUTIVE_BLOCKS = 2;

const SCISSOR_RE = /^#\s*-+\s*>8\s*-+/;
const TRAILER_LINE_RE = /^[A-Za-z][A-Za-z0-9-]*:\s*.*/;
const VERIFIED_BY_RE = /^Verified-By\s*:(.*)$/i;
const JUSTIFICATION_RE = /^(?:Unverified-Reason|Verification-Override)\s*:(.*)$/i;

function parseArgs(argv) {
  const opts = {
    mode: null,
    commitMsgFile: null,
    message: null,
    stateFile: process.env.BOTS_VERIFICATION_GATE_STATE_FILE || null,
    sessionId: process.env.BOTS_VERIFICATION_SESSION_ID || 'default',
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--mode') {
      opts.mode = argv[i + 1] ?? '';
      i += 1;
    } else if (arg === '--commit-msg') {
      opts.commitMsgFile = argv[i + 1] ?? '';
      i += 1;
    } else if (arg === '--message') {
      opts.message = argv[i + 1] ?? '';
      i += 1;
    } else if (arg === '--state-file') {
      opts.stateFile = argv[i + 1] ?? '';
      i += 1;
    } else if (arg === '--session') {
      opts.sessionId = argv[i + 1] ?? 'default';
      i += 1;
    } else if (arg === '--help' || arg === '-h') {
      opts.help = true;
    } else if (!arg.startsWith('-') && !opts.commitMsgFile) {
      opts.commitMsgFile = arg;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return opts;
}

function resolveGitDir() {
  try {
    const raw = execFileSync('git', ['rev-parse', '--git-dir'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
    return raw ? resolve(process.cwd(), raw) : null;
  } catch {
    return null;
  }
}

function readHeadMessage() {
  return execFileSync('git', ['log', '-1', '--pretty=%B'], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function extractEffectiveLines(rawMessage) {
  const lines = [];
  for (const line of rawMessage.split(/\r?\n/)) {
    if (SCISSOR_RE.test(line)) break;
    if (line.startsWith('#')) continue;
    lines.push(line);
  }
  return lines;
}

function parseVerificationMetadata(rawMessage) {
  const lines = extractEffectiveLines(rawMessage);
  const markers = [];
  const invalidMarkers = [];
  let hasVerifiedByLine = false;
  let hasEmptyVerifiedBy = false;
  let justification = null;

  for (const line of lines) {
    const vbMatch = VERIFIED_BY_RE.exec(line.trim());
    if (vbMatch) {
      hasVerifiedByLine = true;
      const tokens = vbMatch[1]
        .split(/[,\s]+/)
        .map((t) => t.trim().toLowerCase())
        .filter(Boolean);
      if (tokens.length === 0) {
        hasEmptyVerifiedBy = true;
      }
      for (const token of tokens) {
        if (ALL_MARKERS.has(token)) {
          markers.push(token);
        } else {
          invalidMarkers.push(token);
        }
      }
      continue;
    }

    const justMatch = JUSTIFICATION_RE.exec(line.trim());
    if (justMatch) {
      const reason = justMatch[1].trim();
      if (reason.length >= 3) {
        justification = reason;
      }
    }
  }

  const hasNone = markers.includes('none');
  const realMarkers = markers.filter((m) => VERIFIED_MARKERS.has(m));
  const contradictory = hasNone && realMarkers.length > 0;
  const hasInvalid = invalidMarkers.length > 0 || hasEmptyVerifiedBy || contradictory;
  const isVerified = !hasInvalid && realMarkers.length > 0;

  return {
    hasVerifiedByLine,
    markers,
    realMarkers,
    invalidMarkers,
    hasEmptyVerifiedBy,
    contradictory,
    hasInvalid,
    isVerified,
    justification,
  };
}

function appendVerifiedByNone(rawMessage) {
  const lines = rawMessage.split(/\r?\n/);

  // Find start of trailing comment / scissor block
  let insertIdx = lines.length;
  for (let i = 0; i < lines.length; i += 1) {
    if (SCISSOR_RE.test(lines[i])) {
      insertIdx = i;
      break;
    }
  }
  // Walk back over any contiguous comment lines right before insertIdx
  let trailingCommentStart = insertIdx;
  while (trailingCommentStart > 0 && lines[trailingCommentStart - 1].startsWith('#')) {
    trailingCommentStart -= 1;
  }

  const before = lines.slice(0, trailingCommentStart);
  const after = lines.slice(trailingCommentStart);

  while (before.length > 0 && before[before.length - 1].trim() === '') {
    before.pop();
  }

  const lastNonEmpty = before.length > 0 ? before[before.length - 1] : '';
  const needsBlankLine = lastNonEmpty.length > 0 && !TRAILER_LINE_RE.test(lastNonEmpty.trim());

  const out = [...before];
  if (needsBlankLine) {
    out.push('');
  }
  out.push('Verified-By: none');

  if (after.length > 0) {
    out.push('');
    out.push(...after);
  }

  return `${out.join('\n').replace(/\n*$/, '\n')}`;
}

function loadState(stateFile) {
  if (!stateFile || !existsSync(stateFile)) {
    return { sessions: {} };
  }
  try {
    const parsed = JSON.parse(readFileSync(stateFile, 'utf8'));
    if (parsed && typeof parsed === 'object' && parsed.sessions && typeof parsed.sessions === 'object') {
      return parsed;
    }
  } catch {
    // Ignore corrupt state file and start clean
  }
  return { sessions: {} };
}

function saveState(stateFile, state) {
  if (!stateFile) return;
  writeFileSync(stateFile, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
}

function recordObserveEvent(gitDir, event) {
  if (!gitDir) return;
  try {
    appendFileSync(
      join(gitDir, 'bots-verification-gate.log'),
      `${JSON.stringify({ timestamp: new Date().toISOString(), ...event })}\n`,
      'utf8',
    );
  } catch {
    // Telemetry log must never break commits in observe mode
  }
}

function describeFailureReason(meta) {
  if (meta.invalidMarkers.length > 0) {
    return `invalid Verified-By marker(s): ${meta.invalidMarkers.join(', ')} (allowed: check, e2e-smoke, e2e, models, none)`;
  }
  if (meta.contradictory) {
    return 'Verified-By cannot combine "none" with verification markers';
  }
  if (meta.hasEmptyVerifiedBy) {
    return 'Verified-By trailer is empty';
  }
  return 'missing Verified-By marker (expected check, e2e-smoke, e2e, or models) and no Unverified-Reason';
}

function maybeStampNone(commitMsgFile, rawMessage, meta) {
  if (!commitMsgFile || meta.hasVerifiedByLine) return false;
  writeFileSync(commitMsgFile, appendVerifiedByNone(rawMessage), 'utf8');
  return true;
}

function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`[verification-gate] Error: ${err.message}\n`);
    process.exit(1);
  }

  if (opts.help) {
    process.stdout.write(
      'Usage: node scripts/verification-gate.mjs [--mode off|observe|enforce] [--commit-msg <file> | --message <text>] [--session <id>]\n',
    );
    return;
  }

  const mode = (opts.mode || process.env.BOTS_VERIFICATION_GATE_MODE || 'observe').trim().toLowerCase();
  if (!VALID_MODES.has(mode)) {
    process.stderr.write(
      `[verification-gate] Invalid mode "${mode}". Expected one of: off, observe, enforce.\n`,
    );
    process.exit(1);
  }

  if (mode === 'off') {
    return;
  }

  let rawMessage;
  try {
    if (opts.commitMsgFile) {
      rawMessage = readFileSync(opts.commitMsgFile, 'utf8');
    } else if (opts.message !== null) {
      rawMessage = opts.message;
    } else {
      rawMessage = readHeadMessage();
    }
  } catch (err) {
    process.stderr.write(`[verification-gate] Failed to read commit message: ${err.message}\n`);
    process.exit(1);
  }

  const meta = parseVerificationMetadata(rawMessage);
  const gitDir = resolveGitDir();
  const stateFile = opts.stateFile || (gitDir ? join(gitDir, 'bots-verification-gate-state.json') : null);

  if (mode === 'observe') {
    if (meta.isVerified) {
      return;
    }
    const stamped = maybeStampNone(opts.commitMsgFile, rawMessage, meta);
    if (meta.justification && !meta.hasInvalid) {
      process.stderr.write(
        `[verification-gate] observe: explicit justification recorded ("${meta.justification}"); would pass in enforce mode.\n`,
      );
      return;
    }
    const reason = describeFailureReason(meta);
    recordObserveEvent(gitDir, {
      mode: 'observe',
      wouldBlock: true,
      reason,
      sessionId: opts.sessionId,
    });
    const stampSuffix = stamped ? ' Stamped Verified-By: none.' : '';
    process.stderr.write(
      `[verification-gate] observe: would have blocked in enforce mode (${reason}).${stampSuffix}\n`,
    );
    return;
  }

  // mode === 'enforce'
  const state = loadState(stateFile);
  const prevBlocks = Number(state.sessions[opts.sessionId]?.consecutiveBlocks ?? 0);

  if (meta.isVerified) {
    state.sessions[opts.sessionId] = { consecutiveBlocks: 0, updatedAt: new Date().toISOString() };
    saveState(stateFile, state);
    return;
  }

  if (meta.justification && !meta.hasInvalid) {
    maybeStampNone(opts.commitMsgFile, rawMessage, meta);
    state.sessions[opts.sessionId] = { consecutiveBlocks: 0, updatedAt: new Date().toISOString() };
    saveState(stateFile, state);
    process.stderr.write(
      `[verification-gate] enforce: allowed via explicit justification ("${meta.justification}").\n`,
    );
    return;
  }

  const reason = describeFailureReason(meta);

  if (prevBlocks >= MAX_CONSECUTIVE_BLOCKS) {
    maybeStampNone(opts.commitMsgFile, rawMessage, meta);
    state.sessions[opts.sessionId] = { consecutiveBlocks: 0, updatedAt: new Date().toISOString() };
    saveState(stateFile, state);
    process.stderr.write(
      `[verification-gate] enforce: escape hatch triggered after ${prevBlocks} consecutive blocks in session "${opts.sessionId}" (${reason}). Allowing commit and resetting block counter.\n`,
    );
    return;
  }

  const nextBlocks = prevBlocks + 1;
  state.sessions[opts.sessionId] = {
    consecutiveBlocks: nextBlocks,
    updatedAt: new Date().toISOString(),
  };
  saveState(stateFile, state);

  const hint =
    nextBlocks >= MAX_CONSECUTIVE_BLOCKS
      ? 'Next consecutive attempt in this session will be allowed via the anti-deadlock escape hatch.'
      : 'Add "Verified-By: check|e2e-smoke|e2e|models" or "Unverified-Reason: <explanation>".';

  process.stderr.write(
    `[verification-gate] enforce: BLOCKED (${nextBlocks}/${MAX_CONSECUTIVE_BLOCKS}) — ${reason}. ${hint}\n`,
  );
  process.exit(1);
}

main();
