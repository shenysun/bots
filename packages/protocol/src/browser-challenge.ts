import { z } from 'zod';

export const BROWSER_CHALLENGE_MAX_SIGNAL_ITEMS = 16;
export const BROWSER_CHALLENGE_REASON_MAX_LENGTH = 200;

export const BrowserChallengeWafHeaderSchema = z.enum([
  'cf-mitigated:challenge',
  'server:cloudflare',
  'server:ddos-guard',
  'server:akamaighost',
  'x-amzn-waf-action:captcha',
  'x-amzn-waf-action:challenge',
  'x-datadome:protected',
  'x-px-blocked',
  'x-sucuri-block',
]);
export type BrowserChallengeWafHeader = z.infer<
  typeof BrowserChallengeWafHeaderSchema
>;

export const BrowserChallengeFrameSchema = z.enum([
  'cloudflare_turnstile',
  'recaptcha_bframe',
  'hcaptcha_challenge',
  'datadome',
  'arkose',
  'aws_waf',
  'incapsula',
]);
export type BrowserChallengeFrame = z.infer<typeof BrowserChallengeFrameSchema>;

export const BrowserChallengeDomMarkerSchema = z.enum([
  'cf_challenge_running',
  'cf_challenge_form',
  'cf_turnstile',
  'recaptcha_widget',
  'hcaptcha_widget',
  'datadome_captcha',
  'px_captcha',
  'aws_waf_captcha',
  'arkose_enforcement',
  'incapsula_incident',
]);
export type BrowserChallengeDomMarker = z.infer<
  typeof BrowserChallengeDomMarkerSchema
>;

export const BrowserChallengeSignalsSchema = z
  .object({
    httpStatus: z.number().int().min(100).max(599).optional(),
    wafHeaders: z
      .array(BrowserChallengeWafHeaderSchema)
      .max(BROWSER_CHALLENGE_MAX_SIGNAL_ITEMS)
      .optional(),
    challengeFrames: z
      .array(BrowserChallengeFrameSchema)
      .max(BROWSER_CHALLENGE_MAX_SIGNAL_ITEMS)
      .optional(),
    domMarkers: z
      .array(BrowserChallengeDomMarkerSchema)
      .max(BROWSER_CHALLENGE_MAX_SIGNAL_ITEMS)
      .optional(),
  })
  .strict();
export type BrowserChallengeSignals = z.infer<
  typeof BrowserChallengeSignalsSchema
>;

export const BrowserChallengeTierSchema = z.enum(['tier1', 'tier2']);
export type BrowserChallengeTier = z.infer<typeof BrowserChallengeTierSchema>;

export const BrowserChallengeProviderSchema = z.enum([
  'cloudflare',
  'aws_waf',
  'datadome',
  'perimeterx',
  'imperva',
  'google_sorry',
  'recaptcha',
  'hcaptcha',
  'arkose',
  'ddos_guard',
  'akamai',
  'sucuri',
]);
export type BrowserChallengeProvider = z.infer<
  typeof BrowserChallengeProviderSchema
>;

export const BrowserChallengeDetectionSchema = z
  .object({
    tier: BrowserChallengeTierSchema,
    provider: BrowserChallengeProviderSchema,
    providerLabel: z.string().min(1).max(64),
    origin: z.string().min(1).max(320),
    host: z.string().min(1).max(300),
    reason: z.string().min(1).max(BROWSER_CHALLENGE_REASON_MAX_LENGTH),
    matchedSignals: z
      .array(z.string().min(1).max(128))
      .min(1)
      .max(BROWSER_CHALLENGE_MAX_SIGNAL_ITEMS),
  })
  .strict();
export type BrowserChallengeDetection = z.infer<
  typeof BrowserChallengeDetectionSchema
>;

function parseHttpUrl(rawUrl: string | null | undefined): URL | null {
  if (typeof rawUrl !== 'string') {
    return null;
  }
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return null;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    if (!parsed.hostname || parsed.origin === 'null') {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export function normalizeChallengeOrigin(
  rawUrl: string | null | undefined,
): string | null {
  const parsed = parseHttpUrl(rawUrl);
  return parsed ? parsed.origin : null;
}

export interface BrowserChallengeDetectInput {
  readonly url: string;
  readonly title?: string | null;
  readonly challengeSignals?: BrowserChallengeSignals | null;
}

const PROVIDER_LABELS: Readonly<Record<BrowserChallengeProvider, string>> = {
  cloudflare: 'Cloudflare',
  aws_waf: 'AWS WAF',
  datadome: 'DataDome',
  perimeterx: 'PerimeterX/HUMAN',
  imperva: 'Imperva/Incapsula',
  google_sorry: 'Google Sorry',
  recaptcha: 'reCAPTCHA',
  hcaptcha: 'hCaptcha',
  arkose: 'Arkose FunCaptcha',
  ddos_guard: 'DDoS-Guard',
  akamai: 'Akamai',
  sucuri: 'Sucuri',
};

const TIER1_WAF_HEADER_PROVIDERS: Readonly<
  Partial<Record<BrowserChallengeWafHeader, BrowserChallengeProvider>>
> = {
  'cf-mitigated:challenge': 'cloudflare',
  'x-amzn-waf-action:captcha': 'aws_waf',
  'x-amzn-waf-action:challenge': 'aws_waf',
  'x-datadome:protected': 'datadome',
  'x-px-blocked': 'perimeterx',
};

const TIER1_DOM_MARKER_PROVIDERS: Readonly<
  Partial<Record<BrowserChallengeDomMarker, BrowserChallengeProvider>>
> = {
  cf_challenge_running: 'cloudflare',
  cf_challenge_form: 'cloudflare',
  px_captcha: 'perimeterx',
  datadome_captcha: 'datadome',
  aws_waf_captcha: 'aws_waf',
  incapsula_incident: 'imperva',
};

const TIER1_FRAME_PROVIDERS: Readonly<
  Partial<Record<BrowserChallengeFrame, BrowserChallengeProvider>>
> = {
  cloudflare_turnstile: 'cloudflare',
  datadome: 'datadome',
  aws_waf: 'aws_waf',
  incapsula: 'imperva',
};

const TIER2_BLOCK_HTTP_STATUSES = new Set<number>([403, 429, 503]);

const TIER2_WAF_SERVER_HEADER_PROVIDERS: Readonly<
  Partial<Record<BrowserChallengeWafHeader, BrowserChallengeProvider>>
> = {
  'server:cloudflare': 'cloudflare',
  'server:ddos-guard': 'ddos_guard',
  'server:akamaighost': 'akamai',
  'x-sucuri-block': 'sucuri',
};

const TIER2_FRAME_PROVIDERS: Readonly<
  Partial<Record<BrowserChallengeFrame, BrowserChallengeProvider>>
> = {
  recaptcha_bframe: 'recaptcha',
  hcaptcha_challenge: 'hcaptcha',
  arkose: 'arkose',
};

const TIER2_WIDGET_MARKER_PROVIDERS: Readonly<
  Partial<Record<BrowserChallengeDomMarker, BrowserChallengeProvider>>
> = {
  cf_turnstile: 'cloudflare',
  hcaptcha_widget: 'hcaptcha',
  recaptcha_widget: 'recaptcha',
  arkose_enforcement: 'arkose',
};

const TIER2_ANCHORED_TITLE_PATTERNS: ReadonlyArray<{
  readonly token: string;
  readonly regex: RegExp;
}> = [
  { token: 'title:just_a_moment', regex: /^just a moment\.{0,3}$/i },
  {
    token: 'title:attention_required_cloudflare',
    regex: /^attention required!\s*\|\s*cloudflare$/i,
  },
  {
    token: 'title:access_denied',
    regex: /^access to this page has been denied\.?$/i,
  },
  { token: 'title:verify_human', regex: /^verify you are human\.?$/i },
  { token: 'title:human_verification', regex: /^human verification\.?$/i },
  { token: 'title:security_check', regex: /^security check\.?$/i },
  { token: 'title:one_more_step', regex: /^one more step\.?$/i },
  {
    token: 'title:checking_your_browser',
    regex: /^checking your browser\.{0,3}$/i,
  },
];

function matchAnchoredChallengeTitle(
  rawTitle: string | null | undefined,
): string | null {
  if (typeof rawTitle !== 'string') {
    return null;
  }
  const normalized = rawTitle
    .trim()
    .replace(/\s+/g, ' ')
    .replace(/\u2026/g, '...');
  if (!normalized) {
    return null;
  }
  for (const pattern of TIER2_ANCHORED_TITLE_PATTERNS) {
    if (pattern.regex.test(normalized)) {
      return pattern.token;
    }
  }
  return null;
}

const GOOGLE_HOST_REGEX =
  /(^|\.)google\.(?:com|co\.[a-z]{2}|com\.[a-z]{2}|[a-z]{2})$/i;

function matchTier1UrlPath(
  parsedUrl: URL,
): { provider: BrowserChallengeProvider; signal: string } | null {
  const pathnameLower = parsedUrl.pathname.toLowerCase();
  if (
    pathnameLower === '/cdn-cgi/challenge-platform' ||
    pathnameLower.startsWith('/cdn-cgi/challenge-platform/')
  ) {
    return {
      provider: 'cloudflare',
      signal: 'urlPath:/cdn-cgi/challenge-platform/',
    };
  }
  if (
    pathnameLower === '/_incapsula_resource' ||
    pathnameLower.startsWith('/_incapsula_resource/')
  ) {
    return {
      provider: 'imperva',
      signal: 'urlPath:/_Incapsula_Resource',
    };
  }
  if (
    GOOGLE_HOST_REGEX.test(parsedUrl.hostname) &&
    (pathnameLower === '/sorry/index' ||
      pathnameLower.startsWith('/sorry/index/'))
  ) {
    return {
      provider: 'google_sorry',
      signal: 'urlPath:/sorry/index',
    };
  }
  return null;
}

function buildSanitizedReason(providerLabel: string, host: string): string {
  const prefix = `${providerLabel} verification required on `;
  const maxHostLen = Math.max(
    1,
    BROWSER_CHALLENGE_REASON_MAX_LENGTH - prefix.length,
  );
  const safeHost =
    host.length > maxHostLen
      ? `${host.slice(0, Math.max(1, maxHostLen - 1))}…`
      : host;
  return `${prefix}${safeHost}`;
}

function buildDetection(
  tier: BrowserChallengeTier,
  provider: BrowserChallengeProvider,
  parsedUrl: URL,
  matchedSignals: readonly string[],
): BrowserChallengeDetection {
  const providerLabel = PROVIDER_LABELS[provider];
  const host = parsedUrl.host;
  const dedupedSignals = Array.from(new Set(matchedSignals)).slice(
    0,
    BROWSER_CHALLENGE_MAX_SIGNAL_ITEMS,
  );
  return {
    tier,
    provider,
    providerLabel,
    origin: parsedUrl.origin,
    host,
    reason: buildSanitizedReason(providerLabel, host),
    matchedSignals: dedupedSignals,
  };
}

export function detectBrowserChallenge(
  input: BrowserChallengeDetectInput,
): BrowserChallengeDetection | null {
  const parsedUrl = parseHttpUrl(input.url);
  if (!parsedUrl) {
    return null;
  }

  const signals = input.challengeSignals ?? undefined;
  const wafHeaders = signals?.wafHeaders ?? [];
  const domMarkers = signals?.domMarkers ?? [];
  const challengeFrames = signals?.challengeFrames ?? [];

  let tier1Provider: BrowserChallengeProvider | null = null;
  const tier1Signals: string[] = [];

  for (const header of wafHeaders) {
    const provider = TIER1_WAF_HEADER_PROVIDERS[header];
    if (provider) {
      tier1Provider ??= provider;
      tier1Signals.push(`wafHeader:${header}`);
    }
  }

  for (const marker of domMarkers) {
    const provider = TIER1_DOM_MARKER_PROVIDERS[marker];
    if (provider) {
      tier1Provider ??= provider;
      tier1Signals.push(`domMarker:${marker}`);
    }
  }

  const urlMatch = matchTier1UrlPath(parsedUrl);
  if (urlMatch) {
    tier1Provider ??= urlMatch.provider;
    tier1Signals.push(urlMatch.signal);
  }

  for (const frame of challengeFrames) {
    const provider = TIER1_FRAME_PROVIDERS[frame];
    if (provider) {
      tier1Provider ??= provider;
      tier1Signals.push(`challengeFrame:${frame}`);
    }
  }

  if (tier1Provider && tier1Signals.length > 0) {
    return buildDetection('tier1', tier1Provider, parsedUrl, tier1Signals);
  }

  const httpStatus = signals?.httpStatus;
  if (httpStatus === undefined || !TIER2_BLOCK_HTTP_STATUSES.has(httpStatus)) {
    return null;
  }

  const tier2Signals: string[] = [];
  let tier2Provider: BrowserChallengeProvider | null = null;

  for (const frame of challengeFrames) {
    const provider = TIER2_FRAME_PROVIDERS[frame];
    if (provider) {
      tier2Provider ??= provider;
      tier2Signals.push(`challengeFrame:${frame}`);
    }
  }

  for (const marker of domMarkers) {
    const provider = TIER2_WIDGET_MARKER_PROVIDERS[marker];
    if (provider) {
      tier2Provider ??= provider;
      tier2Signals.push(`domMarker:${marker}`);
    }
  }

  const titleToken = matchAnchoredChallengeTitle(input.title);
  if (titleToken) {
    for (const header of wafHeaders) {
      const provider = TIER2_WAF_SERVER_HEADER_PROVIDERS[header];
      if (provider) {
        tier2Provider ??= provider;
        tier2Signals.push(`wafHeader:${header}`);
      }
    }
    if (tier2Signals.some((s) => s.startsWith('wafHeader:'))) {
      tier2Signals.push(titleToken);
    }
  }

  if (tier2Provider && tier2Signals.length > 0) {
    return buildDetection('tier2', tier2Provider, parsedUrl, [
      `httpStatus:${httpStatus}`,
      ...tier2Signals,
    ]);
  }

  return null;
}
