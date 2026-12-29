import {
  ExportPreviewResultSchema,
  ImportApplyResultSchema,
  ImportPreviewResultSchema,
  PORTABILITY_MAX_BUNDLE_BYTES,
  PORTABILITY_ROUTES,
  PortabilityExportQuerySchema,
  PortabilityImportRequestSchema,
  type ExportPreviewResult,
  type ImportApplyResult,
  type ImportPreviewResult,
  type PortabilityErrorDetails,
  type PortabilityExportQuery,
  type PortabilityImportRequest,
} from '@bots/protocol';
import { ClientApiError } from './auth-client.js';
import { buildRequestAuth, parseHttpErrorResponse } from './bots-client-http.js';
import type { PlatformBridge } from './platform-bridge.js';

export interface PortabilityRequestOptions {
  signal?: AbortSignal;
}

export interface DownloadExportBundleResult {
  blob: Blob;
  text: string;
  filename: string;
  contentType: string;
}

function buildExportQueryString(query: PortabilityExportQuery): string {
  const parsed = PortabilityExportQuerySchema.parse(query);
  const params = new URLSearchParams({ scope: parsed.scope });
  if (parsed.botId) {
    params.set('botId', parsed.botId);
  }
  return params.toString();
}

function parseFilenameFromContentDisposition(
  header: string | null,
  fallback: string,
): string {
  if (!header) return fallback;
  const starMatch = /filename\*\s*=\s*(?:UTF-8''|utf-8'')([^;\s]+)/i.exec(header);
  if (starMatch?.[1]) {
    try {
      const decoded = decodeURIComponent(starMatch[1].replace(/^["']|["']$/g, ''));
      if (decoded.trim()) return decoded.trim();
    } catch {
      // Fall back to plain filename parameter if percent-encoding is malformed.
    }
  }
  const plainMatch = /filename\s*=\s*(?:"([^"]+)"|([^;\s]+))/i.exec(header);
  const candidate = (plainMatch?.[1] ?? plainMatch?.[2] ?? '').trim();
  return candidate || fallback;
}

export async function previewExport(
  baseUrl: string,
  bridge: PlatformBridge,
  query: PortabilityExportQuery,
  options: PortabilityRequestOptions = {},
): Promise<ExportPreviewResult> {
  const qs = buildExportQueryString(query);
  const auth = await buildRequestAuth(bridge);
  const response = await bridge.fetch(
    `${baseUrl}${PORTABILITY_ROUTES.exportPreview}?${qs}`,
    {
      method: 'GET',
      credentials: auth.credentials,
      headers: auth.headers,
      signal: options.signal,
    },
  );
  if (!response.ok) {
    throw await parseHttpErrorResponse(response);
  }
  const data: unknown = await response.json();
  return ExportPreviewResultSchema.parse(data);
}

export async function downloadExport(
  baseUrl: string,
  bridge: PlatformBridge,
  query: PortabilityExportQuery,
  options: PortabilityRequestOptions = {},
): Promise<DownloadExportBundleResult> {
  const parsed = PortabilityExportQuerySchema.parse(query);
  const qs = buildExportQueryString(parsed);
  const auth = await buildRequestAuth(bridge);
  const response = await bridge.fetch(
    `${baseUrl}${PORTABILITY_ROUTES.exportDownload}?${qs}`,
    {
      method: 'GET',
      credentials: auth.credentials,
      headers: auth.headers,
      signal: options.signal,
    },
  );
  if (!response.ok) {
    throw await parseHttpErrorResponse(response);
  }
  const contentType =
    response.headers.get('content-type') ?? 'application/yaml; charset=utf-8';
  const fallback =
    parsed.scope === 'bot' ? 'bot-bundle.yaml' : 'workspace-bundle.yaml';
  const filename = parseFilenameFromContentDisposition(
    response.headers.get('content-disposition'),
    fallback,
  );
  const text = await response.text();
  const blob = new Blob([text], { type: contentType });
  return { blob, text, filename, contentType };
}

async function postImportJson(
  url: string,
  bridge: PlatformBridge,
  request: PortabilityImportRequest,
  options: PortabilityRequestOptions,
): Promise<unknown> {
  if (typeof request.content === 'string') {
    const byteLength = new TextEncoder().encode(request.content).byteLength;
    if (byteLength > PORTABILITY_MAX_BUNDLE_BYTES) {
      const message = `Bundle size (${byteLength} bytes) exceeds the ${PORTABILITY_MAX_BUNDLE_BYTES}-byte (6 MiB) limit.`;
      const details: PortabilityErrorDetails = {
        limitErrors: [
          {
            code: 'bundle_too_large',
            message,
            actual: byteLength,
            limit: PORTABILITY_MAX_BUNDLE_BYTES,
            unit: 'bytes',
          },
        ],
      };
      throw new ClientApiError('PAYLOAD_TOO_LARGE', message, 413, details);
    }
  }
  const parsed = PortabilityImportRequestSchema.parse(request);
  const auth = await buildRequestAuth(bridge);
  const response = await bridge.fetch(url, {
    method: 'POST',
    credentials: auth.credentials,
    headers: {
      ...auth.headers,
      'content-type': 'application/json',
    },
    body: JSON.stringify(parsed),
    signal: options.signal,
  });
  if (!response.ok) {
    throw await parseHttpErrorResponse(response);
  }
  return response.json();
}

export async function previewImport(
  baseUrl: string,
  bridge: PlatformBridge,
  request: PortabilityImportRequest,
  options: PortabilityRequestOptions = {},
): Promise<ImportPreviewResult> {
  const data = await postImportJson(
    `${baseUrl}${PORTABILITY_ROUTES.importPreview}`,
    bridge,
    request,
    options,
  );
  return ImportPreviewResultSchema.parse(data);
}

export async function applyImport(
  baseUrl: string,
  bridge: PlatformBridge,
  request: PortabilityImportRequest,
  options: PortabilityRequestOptions = {},
): Promise<ImportApplyResult> {
  const data = await postImportJson(
    `${baseUrl}${PORTABILITY_ROUTES.importApply}`,
    bridge,
    request,
    options,
  );
  return ImportApplyResultSchema.parse(data);
}
