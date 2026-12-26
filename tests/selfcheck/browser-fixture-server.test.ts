import { afterEach, describe, expect, it } from 'vitest';
import {
  startBrowserFixtureServer,
  type BrowserFixtureServer,
} from '../kit/browser-fixture-server.js';
import { scanTextForSecrets } from '../kit/evidence-guard.js';

describe('browser-fixture-server', () => {
  const servers: BrowserFixtureServer[] = [];

  afterEach(async () => {
    while (servers.length > 0) {
      await servers.pop()!.close();
    }
  });

  async function startFixture(): Promise<BrowserFixtureServer> {
    const server = await startBrowserFixtureServer();
    servers.push(server);
    return server;
  }

  it('redirects unauthenticated GET /dashboard to /login and serves the accessible login form', async () => {
    const fixture = await startFixture();
    expect(fixture.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);

    const dashRes = await fetch(`${fixture.url}/dashboard`, {
      redirect: 'manual',
    });
    expect(dashRes.status).toBe(302);
    expect(dashRes.headers.get('location')).toBe('/login');

    const loginRes = await fetch(`${fixture.url}/login`);
    expect(loginRes.status).toBe(200);
    expect(loginRes.headers.get('content-type')).toContain('text/html');
    const html = await loginRes.text();
    expect(html).toContain('Username');
    expect(html).toContain('Passcode');
    expect(html).toContain('Sign In');
    expect(html).toContain('fixture_profile_marker');
    expect(html).toContain('localStorage.setItem');
    expect(scanTextForSecrets(html, 'GET /login')).toEqual([]);

    const rootRes = await fetch(`${fixture.url}/`, { redirect: 'manual' });
    expect(rootRes.status).toBe(404);
    const noteRes = await fetch(`${fixture.url}/note`, {
      method: 'POST',
      redirect: 'manual',
    });
    expect(noteRes.status).toBe(404);
  });

  it('rejects invalid POST /login credentials without setting a session cookie', async () => {
    const fixture = await startFixture();

    const res = await fetch(`${fixture.url}/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        username: 'fixture-user',
        passcode: 'wrong-passcode',
      }).toString(),
      redirect: 'manual',
    });

    expect(res.status).toBe(401);
    expect(res.headers.get('set-cookie')).toBeNull();
    const html = await res.text();
    expect(html).toContain('Invalid credentials');
    expect(scanTextForSecrets(html, 'POST /login 401')).toEqual([]);
  });

  it('issues HttpOnly cookie on valid POST /login and serves authenticated GET /dashboard', async () => {
    const fixture = await startFixture();

    const loginRes = await fetch(`${fixture.url}/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        username: 'fixture-user',
        passcode: 'fixture-passcode-117',
      }).toString(),
      redirect: 'manual',
    });

    expect(loginRes.status).toBe(303);
    expect(loginRes.headers.get('location')).toBe('/dashboard');
    const setCookie = loginRes.headers.get('set-cookie');
    expect(setCookie).toBeTruthy();
    expect(setCookie).toMatch(/^fixture_auth_session=[A-Za-z0-9_-]+;/);
    expect(setCookie).toContain('HttpOnly');
    expect(setCookie).toContain('Path=/');
    expect(setCookie).toContain('Max-Age=3600');
    expect(scanTextForSecrets(setCookie!, 'Set-Cookie')).toEqual([]);

    const cookiePair = setCookie!.split(';')[0]!;

    const badCookieRes = await fetch(`${fixture.url}/dashboard`, {
      headers: { Cookie: 'fixture_auth_session=invalid-token' },
      redirect: 'manual',
    });
    expect(badCookieRes.status).toBe(302);
    expect(badCookieRes.headers.get('location')).toBe('/login');

    const dashRes = await fetch(`${fixture.url}/dashboard`, {
      headers: { Cookie: cookiePair },
      redirect: 'manual',
    });
    expect(dashRes.status).toBe(200);
    expect(dashRes.headers.get('content-type')).toContain('text/html');
    const html = await dashRes.text();
    expect(html).toContain('fixture-user');
    expect(html).toContain('fixture_profile_marker');
    expect(html).toContain('localStorage.getItem');
    expect(scanTextForSecrets(html, 'GET /dashboard 200')).toEqual([]);
  });
});
