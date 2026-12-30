import { OAUTH_CALLBACK_PATH } from '@bots/protocol';
import type { FastifyInstance } from 'fastify';
import type { ConnectorOAuthService } from '../connectors/oauth-service.js';

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function renderCallbackHtml(result: {
  ok: boolean;
  connectorName?: string;
  error?: string;
}): string {
  const title = result.ok ? '授权成功' : '授权未完成';
  const heading = result.ok
    ? `${escapeHtml(result.connectorName ?? 'MCP 连接器')} 已授权成功`
    : 'OAuth 授权失败';
  const detail = result.ok
    ? '凭据已加密保存，可以关闭此窗口并返回 Bots。'
    : escapeHtml(result.error ?? '请返回 Bots 重试。');
  const accent = result.ok ? '#16a34a' : '#dc2626';
  const autoCloseScript = result.ok
    ? '<script>setTimeout(function(){window.close();},1200);</script>'
    : '';

  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>${title} - Bots</title>
  <style>
    body{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;background:#f7f7f8;color:#111827;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;padding:20px;}
    .card{background:#fff;border:1px solid #e5e7eb;border-radius:16px;padding:28px 32px;max-width:420px;width:100%;box-shadow:0 8px 30px rgba(0,0,0,0.06);text-align:center;}
    .dot{width:12px;height:12px;border-radius:999px;background:${accent};display:inline-block;margin-bottom:12px;}
    h1{font-size:17px;margin:0 0 8px;font-weight:600;}
    p{font-size:13px;color:#4b5563;line-height:1.5;margin:0 0 18px;word-break:break-word;}
    button{background:#111827;color:#fff;border:0;border-radius:999px;padding:8px 18px;font-size:13px;cursor:pointer;}
  </style>
</head>
<body>
  <div class="card">
    <span class="dot"></span>
    <h1>${heading}</h1>
    <p>${detail}</p>
    <button type="button" onclick="window.close()">关闭窗口</button>
  </div>
  ${autoCloseScript}
</body>
</html>`;
}

export function registerConnectorOAuthRoutes(
  app: FastifyInstance,
  oauthService: ConnectorOAuthService,
): void {
  app.get<{
    Querystring: {
      state?: string;
      code?: string;
      error?: string;
      error_description?: string;
    };
  }>(OAUTH_CALLBACK_PATH, async (request, reply) => {
    const query = request.query ?? {};
    const result = await oauthService.handleCallback({
      state: typeof query.state === 'string' ? query.state : undefined,
      code: typeof query.code === 'string' ? query.code : undefined,
      error: typeof query.error === 'string' ? query.error : undefined,
      errorDescription:
        typeof query.error_description === 'string'
          ? query.error_description
          : undefined,
    });
    return reply
      .code(result.ok ? 200 : 400)
      .type('text/html; charset=utf-8')
      .send(renderCallbackHtml(result));
  });
}
