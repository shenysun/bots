import {
  AttachmentDtoSchema,
  HttpErrorResponseSchema,
  type AttachmentDto,
} from '@bots/protocol';
import { ClientApiError } from './auth-client.js';
import type { PlatformBridge } from './platform-bridge.js';

export interface UploadAttachmentProgress {
  loaded: number;
  total: number;
  percent: number;
}

export interface UploadAttachmentOptions {
  filename?: string;
  signal?: AbortSignal;
  onProgress?: (progress: UploadAttachmentProgress) => void;
}

export interface FetchAttachmentBlobResult {
  blob: Blob;
  contentType: string;
  contentDisposition: string | null;
}

async function buildRequestAuth(bridge: PlatformBridge): Promise<{
  headers: Record<string, string>;
  credentials: RequestCredentials;
}> {
  const tokenStore = bridge.sessionToken;
  const bearerToken = tokenStore ? await tokenStore.get() : null;
  return {
    headers: bearerToken ? { authorization: `Bearer ${bearerToken}` } : {},
    credentials: tokenStore ? 'omit' : 'include',
  };
}

async function parseErrorResponse(response: Response): Promise<ClientApiError> {
  const text = await response.text().catch(() => '');
  let parsed: unknown = null;
  if (text.length > 0) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = null;
    }
  }
  const errResult = HttpErrorResponseSchema.safeParse(parsed);
  if (errResult.success) {
    return new ClientApiError(
      errResult.data.error.code,
      errResult.data.error.message,
      response.status,
    );
  }
  return new ClientApiError(
    response.status === 401
      ? 'UNAUTHORIZED'
      : response.status === 413
        ? 'PAYLOAD_TOO_LARGE'
        : 'INTERNAL_ERROR',
    `HTTP ${response.status} error`,
    response.status,
  );
}

export async function uploadAttachmentViaBridge(
  baseUrl: string,
  bridge: PlatformBridge,
  file: Blob,
  options: UploadAttachmentOptions = {},
): Promise<AttachmentDto> {
  const total = file.size;
  const filename =
    options.filename ??
    ('name' in file && typeof (file as File).name === 'string'
      ? (file as File).name
      : 'attachment');

  options.onProgress?.({ loaded: 0, total, percent: 0 });

  const form = new FormData();
  form.append('file', file, filename);

  const auth = await buildRequestAuth(bridge);
  const response = await bridge.fetch(`${baseUrl}/api/attachments`, {
    method: 'POST',
    body: form,
    credentials: auth.credentials,
    headers: auth.headers,
    signal: options.signal,
  });

  if (!response.ok) {
    throw await parseErrorResponse(response);
  }

  options.onProgress?.({ loaded: total, total, percent: 100 });
  const data: unknown = await response.json();
  return AttachmentDtoSchema.parse(data);
}

export async function fetchAttachmentBlobViaBridge(
  baseUrl: string,
  bridge: PlatformBridge,
  urlOrId: string,
  options: { signal?: AbortSignal } = {},
): Promise<FetchAttachmentBlobResult> {
  const targetUrl = /^https?:\/\//i.test(urlOrId)
    ? urlOrId
    : urlOrId.startsWith('/')
      ? `${baseUrl}${urlOrId}`
      : `${baseUrl}/api/attachments/${encodeURIComponent(urlOrId)}`;

  const auth = await buildRequestAuth(bridge);
  const response = await bridge.fetch(targetUrl, {
    method: 'GET',
    credentials: auth.credentials,
    headers: auth.headers,
    signal: options.signal,
  });

  if (!response.ok) {
    throw await parseErrorResponse(response);
  }

  return {
    blob: await response.blob(),
    contentType: response.headers.get('content-type') ?? 'application/octet-stream',
    contentDisposition: response.headers.get('content-disposition'),
  };
}
