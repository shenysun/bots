import {
  isApprovalSessionExemptible,
  type ExecutionApprovalCategory,
  type ExecutionApprovalDecision,
  type ExecutionApprovalOutcome,
  type TaintSource,
} from '@bots/protocol';

const CALLBACK_DATA_RE = /^ap:(1|s|d):(.+)$/;

export const EMPTY_INLINE_KEYBOARD = { inline_keyboard: [] };

const DECISION_TO_CODE: Record<ExecutionApprovalDecision, '1' | 's' | 'd'> = {
  allow_once: '1',
  allow_for_session: 's',
  deny: 'd',
};

const CODE_TO_DECISION: Record<'1' | 's' | 'd', ExecutionApprovalDecision> = {
  '1': 'allow_once',
  s: 'allow_for_session',
  d: 'deny',
};

export const OUTCOME_LABEL: Record<ExecutionApprovalOutcome, string> = {
  allow_once: 'Approved once',
  allow_for_session: 'Approved for thread',
  deny: 'Denied',
  timed_out: 'Timed out',
  cancelled: 'Cancelled',
};

export const ALREADY_SETTLED_LABEL: Record<ExecutionApprovalOutcome, string> = {
  allow_once: 'Already approved',
  allow_for_session: 'Already approved',
  deny: 'Already denied',
  timed_out: 'Approval timed out',
  cancelled: 'Approval cancelled',
};

const TAINT_SOURCE_EN_LABEL: Record<TaintSource, string> = {
  webhook: 'Webhook payload',
  browser: 'Browser page',
  web: 'Web search/fetch',
  external_mcp: 'External MCP output',
};

export interface ApprovalCardTextInput {
  readonly category?: ExecutionApprovalCategory;
  readonly machineLabel: string;
  readonly toolName: string;
  readonly summary: string;
  readonly expiresAt: string;
  readonly taintSource?: TaintSource;
  readonly secretNames?: readonly string[];
}

export function encodeApprovalCallbackData(
  approvalId: string,
  decision: ExecutionApprovalDecision,
): string {
  const payload = `ap:${DECISION_TO_CODE[decision]}:${approvalId}`;
  if (Buffer.byteLength(payload, 'utf8') > 64) {
    throw new Error(
      `Approval callback_data exceeds Telegram 64-byte limit: ${payload.length}`,
    );
  }
  return payload;
}

export function parseApprovalCallbackData(
  data: string,
): { decision: ExecutionApprovalDecision; approvalId: string } | null {
  const match = CALLBACK_DATA_RE.exec(data);
  if (!match?.[2]) return null;
  return {
    decision: CODE_TO_DECISION[match[1] as '1' | 's' | 'd'],
    approvalId: match[2],
  };
}

export function buildApprovalKeyboard(
  approvalId: string,
  category: ExecutionApprovalCategory,
  taintSource?: TaintSource,
  secretNames?: readonly string[],
) {
  const isRunBudget = category === 'run_budget';
  const allowOnce = {
    text: isRunBudget ? 'Continue' : 'Allow once',
    callback_data: encodeApprovalCallbackData(approvalId, 'allow_once'),
  };
  const allowRow = isApprovalSessionExemptible(
    category,
    taintSource,
    secretNames,
  )
    ? [
        allowOnce,
        {
          text: 'Allow for thread',
          callback_data: encodeApprovalCallbackData(
            approvalId,
            'allow_for_session',
          ),
        },
      ]
    : [allowOnce];
  return {
    inline_keyboard: [
      allowRow,
      [
        {
          text: isRunBudget ? 'Stop run' : 'Deny',
          callback_data: encodeApprovalCallbackData(approvalId, 'deny'),
        },
      ],
    ],
  };
}

function formatExpiry(expiresAt: string): string {
  const ms = Date.parse(expiresAt);
  return Number.isFinite(ms)
    ? new Date(ms).toISOString().replace('T', ' ').replace(/\.\d+Z$/, ' UTC')
    : expiresAt;
}

export function formatApprovalCardText(
  tracked: ApprovalCardTextInput,
  statusLine?: string,
): string {
  const header =
    tracked.category === 'run_budget'
      ? statusLine
        ? `Run Budget Pause — ${statusLine}`
        : 'Run Budget Pause'
      : statusLine
        ? `Execution Approval — ${statusLine}`
        : 'Execution Approval Required';
  const lines = [
    header,
    `Machine: ${tracked.machineLabel}`,
    `Tool: ${tracked.toolName}`,
    `Action: ${tracked.summary}`,
  ];
  if (tracked.secretNames && tracked.secretNames.length > 0) {
    lines.push(
      `Secrets: ${tracked.secretNames.join(', ')} (single-use approval only)`,
    );
  }
  if (tracked.taintSource) {
    lines.push(
      `Reason: External content read (${TAINT_SOURCE_EN_LABEL[tracked.taintSource]}) — session auto-approval paused`,
    );
  }
  if (!statusLine) lines.push(`Expires: ${formatExpiry(tracked.expiresAt)}`);
  return lines.join('\n');
}
