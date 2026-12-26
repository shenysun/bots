import { randomBytes } from 'node:crypto';
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from 'node:http';

export const FIXTURE_USERNAME = 'fixture-user';
export const FIXTURE_PASSCODE = 'fixture-passcode-117';
export const FIXTURE_COOKIE_NAME = 'fixture_auth_session';
export const FIXTURE_STORAGE_KEY = 'fixture_profile_marker';
export const FIXTURE_STORAGE_VALUE = 'profile-persisted-117';

const MAX_BODY_BYTES = 4096;

export interface BrowserFixtureServer {
  readonly url: string;
  close(): Promise<void>;
}

const LOGIN_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>Fixture Sign In</title>
</head>
<body>
  <main>
    <h1>Fixture Sign In</h1>
    <form id="login-form" method="POST" action="/login">
      <div>
        <label for="fixture-username">Username</label>
        <input id="fixture-username" name="username" type="text" autocomplete="off" required />
      </div>
      <div>
        <label for="fixture-passcode">Passcode</label>
        <input id="fixture-passcode" name="passcode" type="text" autocomplete="off" required />
      </div>
      <button type="submit">Sign In</button>
    </form>
  </main>
  <script>
    document.getElementById('login-form').addEventListener('submit', function () {
      window.localStorage.setItem('${FIXTURE_STORAGE_KEY}', '${FIXTURE_STORAGE_VALUE}');
    });
  </script>
</body>
</html>
`;

const INVALID_LOGIN_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>Fixture Sign In</title>
</head>
<body>
  <main>
    <h1>Fixture Sign In</h1>
    <p role="alert">Invalid credentials</p>
  </main>
</body>
</html>
`;

const DASHBOARD_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>Fixture Dashboard</title>
</head>
<body>
  <main>
    <h1>Fixture Dashboard</h1>
    <p>Signed in as ${FIXTURE_USERNAME}</p>
    <p>Profile marker: <span id="profile-marker">missing</span></p>
  </main>
  <script>
    var marker = window.localStorage.getItem('${FIXTURE_STORAGE_KEY}');
    document.getElementById('profile-marker').textContent = marker || 'missing';
  </script>
</body>
</html>
`;

function parseCookies(cookieHeader: string | undefined): Map<string, string> {
  const cookies = new Map<string, string>();
  if (!cookieHeader) {
    return cookies;
  }
  for (const part of cookieHeader.split(';')) {
    const trimmed = part.trim();
    const eqIndex = trimmed.indexOf('=');
    if (eqIndex <= 0) {
      continue;
    }
    cookies.set(
      trimmed.slice(0, eqIndex).trim(),
      trimmed.slice(eqIndex + 1).trim(),
    );
  }
  return cookies;
}

function readRequestBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;

    req.on('data', (chunk: Buffer) => {
      if (settled) {
        return;
      }
      totalBytes += chunk.length;
      if (totalBytes > MAX_BODY_BYTES) {
        settled = true;
        reject(new Error('Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled) {
        return;
      }
      settled = true;
      resolve(Buffer.concat(chunks).toString('utf8'));
    });
    req.on('error', (err) => {
      if (settled) {
        return;
      }
      settled = true;
      reject(err);
    });
  });
}

async function handleRequest(
  req: IncomingMessage,
  res: ServerResponse,
  sessionToken: string,
): Promise<void> {
  const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;

  if (req.method === 'GET' && pathname === '/login') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(LOGIN_HTML);
    return;
  }

  if (req.method === 'POST' && pathname === '/login') {
    let rawBody: string;
    try {
      rawBody = await readRequestBody(req);
    } catch {
      res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Bad Request');
      return;
    }
    const params = new URLSearchParams(rawBody);
    const username = params.get('username') ?? '';
    const passcode = params.get('passcode') ?? '';
    if (username !== FIXTURE_USERNAME || passcode !== FIXTURE_PASSCODE) {
      res.writeHead(401, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(INVALID_LOGIN_HTML);
      return;
    }
    // Include Max-Age so Chromium persists the cookie across clean browser restarts.
    res.writeHead(303, {
      Location: '/dashboard',
      'Set-Cookie': `${FIXTURE_COOKIE_NAME}=${sessionToken}; HttpOnly; Path=/; SameSite=Lax; Max-Age=3600`,
    });
    res.end();
    return;
  }

  if (req.method === 'GET' && pathname === '/dashboard') {
    const cookies = parseCookies(req.headers.cookie);
    if (cookies.get(FIXTURE_COOKIE_NAME) !== sessionToken) {
      res.writeHead(302, { Location: '/login' });
      res.end();
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(DASHBOARD_HTML);
    return;
  }

  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('Not Found');
}

export async function startBrowserFixtureServer(): Promise<BrowserFixtureServer> {
  const sessionToken = `fixture-${randomBytes(8).toString('hex')}`;
  const server = createServer((req, res) => {
    void handleRequest(req, res, sessionToken).catch(() => {
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      }
      if (!res.writableEnded) {
        res.end('Internal Server Error');
      }
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });

  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('Failed to resolve loopback fixture server address.');
  }

  let closed = false;
  return {
    url: `http://127.0.0.1:${address.port}`,
    close: async () => {
      if (closed) {
        return;
      }
      closed = true;
      await new Promise<void>((resolve, reject) => {
        server.close((err) => {
          if (err) {
            reject(err);
            return;
          }
          resolve();
        });
        server.closeAllConnections();
      });
    },
  };
}
