export interface NormalizeValueOptions {
  readonly ignoreKeys?: readonly string[];
  readonly normalizeIsoTimestamps?: boolean;
  readonly normalizeUuids?: boolean;
  readonly collapseWhitespace?: boolean;
}

export interface ApprovedDifferenceContext<
  TInput = unknown,
  TNormalized = unknown,
> {
  readonly input: TInput;
  readonly path: string;
  readonly baseline: unknown;
  readonly candidate: unknown;
  readonly normalizedBaseline: TNormalized;
  readonly normalizedCandidate: TNormalized;
}

export interface ApprovedDifference<TInput = unknown, TNormalized = unknown> {
  readonly reason: string;
  readonly path?: string | RegExp;
  readonly match?: (
    context: ApprovedDifferenceContext<TInput, TNormalized>,
  ) => boolean;
}

export interface DifferentialDiffEntry {
  readonly path: string;
  readonly baseline: unknown;
  readonly candidate: unknown;
  readonly approvedBy?: string;
}

export interface DifferentialCaseResult<TInput, TNormalized> {
  readonly index: number;
  readonly input: TInput;
  readonly normalizedBaseline: TNormalized;
  readonly normalizedCandidate: TNormalized;
  readonly status: 'match' | 'approved-diff' | 'unexpected-diff';
  readonly diffs: readonly DifferentialDiffEntry[];
  readonly approvedDiffs: readonly DifferentialDiffEntry[];
  readonly unexpectedDiffs: readonly DifferentialDiffEntry[];
}

export interface DifferentialReport<TInput, TNormalized> {
  readonly total: number;
  readonly matched: number;
  readonly approved: number;
  readonly unexpected: number;
  readonly passed: boolean;
  readonly cases: readonly DifferentialCaseResult<TInput, TNormalized>[];
}

export interface RunDifferentialOptions<
  TInput,
  TOutput,
  TNormalized = TOutput,
> {
  readonly inputs: readonly TInput[];
  readonly baseline: (input: TInput) => TOutput | Promise<TOutput>;
  readonly candidate: (input: TInput) => TOutput | Promise<TOutput>;
  readonly normalize?: (output: TOutput, input: TInput) => TNormalized;
  readonly approvedDifferences?: readonly ApprovedDifference<
    TInput,
    TNormalized
  >[];
}

const ISO_TIMESTAMP_RE =
  /\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})\b/g;

const UUID_RE =
  /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value) as unknown;
  return proto === Object.prototype || proto === null;
}

function normalizeString(
  value: string,
  options: NormalizeValueOptions,
): string {
  let result = value;
  if (options.normalizeIsoTimestamps) {
    result = result.replace(ISO_TIMESTAMP_RE, '<iso-timestamp>');
  }
  if (options.normalizeUuids) {
    result = result.replace(UUID_RE, '<uuid>');
  }
  if (options.collapseWhitespace) {
    result = result.trim().replace(/\s+/g, ' ');
  }
  return result;
}

/**
 * Produces a normalized deep copy of `value` for deterministic differential
 * comparisons without mutating the original output.
 */
export function normalizeValue(
  value: unknown,
  options: NormalizeValueOptions = {},
): unknown {
  const ignoreSet = options.ignoreKeys
    ? new Set(options.ignoreKeys)
    : undefined;
  return normalizeRec(value, options, ignoreSet);
}

function normalizeRec(
  value: unknown,
  options: NormalizeValueOptions,
  ignoreSet: ReadonlySet<string> | undefined,
): unknown {
  if (typeof value === 'string') {
    return normalizeString(value, options);
  }
  if (value instanceof Date) {
    return options.normalizeIsoTimestamps
      ? '<iso-timestamp>'
      : value.toISOString();
  }
  if (Array.isArray(value)) {
    return value.map((item) => normalizeRec(item, options, ignoreSet));
  }
  if (isPlainRecord(value)) {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) {
      if (ignoreSet?.has(key)) {
        continue;
      }
      out[key] = normalizeRec(value[key], options, ignoreSet);
    }
    return out;
  }
  return value;
}

function formatKeySegment(path: string, key: string): string {
  return /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(key)
    ? `${path}.${key}`
    : `${path}[${JSON.stringify(key)}]`;
}

export function computeStructuredDiffs(
  baseline: unknown,
  candidate: unknown,
  path = '$',
): readonly DifferentialDiffEntry[] {
  if (Object.is(baseline, candidate)) {
    return [];
  }

  if (Array.isArray(baseline) && Array.isArray(candidate)) {
    const diffs: DifferentialDiffEntry[] = [];
    const maxLen = Math.max(baseline.length, candidate.length);
    for (let i = 0; i < maxLen; i += 1) {
      const itemPath = `${path}[${i}]`;
      if (i >= baseline.length) {
        diffs.push({
          path: itemPath,
          baseline: undefined,
          candidate: candidate[i],
        });
      } else if (i >= candidate.length) {
        diffs.push({
          path: itemPath,
          baseline: baseline[i],
          candidate: undefined,
        });
      } else {
        diffs.push(
          ...computeStructuredDiffs(baseline[i], candidate[i], itemPath),
        );
      }
    }
    return diffs;
  }

  if (isPlainRecord(baseline) && isPlainRecord(candidate)) {
    const diffs: DifferentialDiffEntry[] = [];
    const keys = new Set([
      ...Object.keys(baseline),
      ...Object.keys(candidate),
    ]);
    for (const key of [...keys].sort()) {
      const hasBase = Object.prototype.hasOwnProperty.call(baseline, key);
      const hasCand = Object.prototype.hasOwnProperty.call(candidate, key);
      const nextPath = formatKeySegment(path, key);
      if (!hasBase) {
        diffs.push({
          path: nextPath,
          baseline: undefined,
          candidate: candidate[key],
        });
      } else if (!hasCand) {
        diffs.push({
          path: nextPath,
          baseline: baseline[key],
          candidate: undefined,
        });
      } else {
        diffs.push(
          ...computeStructuredDiffs(baseline[key], candidate[key], nextPath),
        );
      }
    }
    return diffs;
  }

  return [{ path, baseline, candidate }];
}

function findApproval<TInput, TNormalized>(
  diff: DifferentialDiffEntry,
  context: Omit<
    ApprovedDifferenceContext<TInput, TNormalized>,
    'path' | 'baseline' | 'candidate'
  >,
  allowlist: readonly ApprovedDifference<TInput, TNormalized>[],
): string | undefined {
  for (const rule of allowlist) {
    if (rule.path !== undefined) {
      const pathMatches =
        typeof rule.path === 'string'
          ? diff.path === rule.path
          : rule.path.test(diff.path);
      if (!pathMatches) {
        continue;
      }
    }
    if (rule.match) {
      const predicateMatches = rule.match({
        ...context,
        path: diff.path,
        baseline: diff.baseline,
        candidate: diff.candidate,
      });
      if (!predicateMatches) {
        continue;
      }
    }
    if (rule.path !== undefined || rule.match !== undefined) {
      return rule.reason;
    }
  }
  return undefined;
}

export async function runDifferential<TInput, TOutput, TNormalized = TOutput>(
  options: RunDifferentialOptions<TInput, TOutput, TNormalized>,
): Promise<DifferentialReport<TInput, TNormalized>> {
  const allowlist = options.approvedDifferences ?? [];
  const normalize =
    options.normalize ??
    ((output: TOutput) => output as unknown as TNormalized);

  const cases: DifferentialCaseResult<TInput, TNormalized>[] = [];
  let matched = 0;
  let approved = 0;
  let unexpected = 0;

  for (let index = 0; index < options.inputs.length; index += 1) {
    const input = options.inputs[index]!;
    const [baselineOutput, candidateOutput] = await Promise.all([
      options.baseline(input),
      options.candidate(input),
    ]);
    const normalizedBaseline = normalize(baselineOutput, input);
    const normalizedCandidate = normalize(candidateOutput, input);
    const rawDiffs = computeStructuredDiffs(
      normalizedBaseline,
      normalizedCandidate,
    );

    const annotated: DifferentialDiffEntry[] = [];
    const approvedDiffs: DifferentialDiffEntry[] = [];
    const unexpectedDiffs: DifferentialDiffEntry[] = [];

    for (const diff of rawDiffs) {
      const reason = findApproval(
        diff,
        { input, normalizedBaseline, normalizedCandidate },
        allowlist,
      );
      if (reason !== undefined) {
        const entry: DifferentialDiffEntry = { ...diff, approvedBy: reason };
        annotated.push(entry);
        approvedDiffs.push(entry);
      } else {
        annotated.push(diff);
        unexpectedDiffs.push(diff);
      }
    }

    let status: DifferentialCaseResult<TInput, TNormalized>['status'];
    if (rawDiffs.length === 0) {
      status = 'match';
      matched += 1;
    } else if (unexpectedDiffs.length === 0) {
      status = 'approved-diff';
      approved += 1;
    } else {
      status = 'unexpected-diff';
      unexpected += 1;
    }

    cases.push({
      index,
      input,
      normalizedBaseline,
      normalizedCandidate,
      status,
      diffs: annotated,
      approvedDiffs,
      unexpectedDiffs,
    });
  }

  return {
    total: options.inputs.length,
    matched,
    approved,
    unexpected,
    passed: unexpected === 0,
    cases,
  };
}

function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

export function formatDifferentialFailure<TInput, TNormalized>(
  report: DifferentialReport<TInput, TNormalized>,
): string {
  const lines: string[] = [
    `Differential check failed: ${report.unexpected}/${report.total} case(s) had unexpected differences.`,
  ];
  for (const item of report.cases) {
    if (item.unexpectedDiffs.length === 0) {
      continue;
    }
    lines.push(`Case #${item.index} (input=${safeJson(item.input)}):`);
    for (const diff of item.unexpectedDiffs) {
      lines.push(
        `  - ${diff.path}: baseline=${safeJson(diff.baseline)} vs candidate=${safeJson(diff.candidate)}`,
      );
    }
  }
  return lines.join('\n');
}

export async function assertDifferential<
  TInput,
  TOutput,
  TNormalized = TOutput,
>(
  options: RunDifferentialOptions<TInput, TOutput, TNormalized>,
): Promise<DifferentialReport<TInput, TNormalized>> {
  const report = await runDifferential(options);
  if (!report.passed) {
    throw new Error(formatDifferentialFailure(report));
  }
  return report;
}
