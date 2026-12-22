#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const SOCKET_PATH =
  process.env.BOTS_BROWSER_SOCKET?.trim() || '/tmp/bots-browser-daemon.sock';
const DAEMON_PATH =
  process.env.BOTS_BROWSER_DAEMON_PATH?.trim() ||
  path.join(SCRIPT_DIR, 'browser-daemon.mjs');
const START_TIMEOUT_MS = 10_000;
const RPC_TIMEOUT_MS = 60_000;

function writeJson(payload) {
  process.stdout.write(`${JSON.stringify(payload)}\n`);
}

function requestSocket(method, reqPath, body, timeoutMs) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        socketPath: SOCKET_PATH,
        path: reqPath,
        method,
        headers:
          body !== undefined
            ? {
                'content-type': 'application/json',
                'content-length': Buffer.byteLength(body, 'utf8'),
              }
            : undefined,
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          try {
            resolve({ statusCode: res.statusCode ?? 500, body: JSON.parse(text) });
          } catch {
            reject(new Error(`Invalid JSON from browser daemon: ${text.slice(0, 200)}`));
          }
        });
      },
    );
    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error(`Browser daemon request timed out after ${timeoutMs}ms`));
    });
    req.on('error', reject);
    if (body !== undefined) {
      req.write(body);
    }
    req.end();
  });
}

async function isDaemonHealthy() {
  try {
    const res = await requestSocket('GET', '/health', undefined, 1500);
    return res.statusCode === 200 && res.body?.ok === true;
  } catch {
    return false;
  }
}

async function ensureDaemonRunning() {
  if (await isDaemonHealthy()) return;

  if (!existsSync(DAEMON_PATH)) {
    throw Object.assign(
      new Error(`Browser daemon script not found at ${DAEMON_PATH}.`),
      { code: 'BROWSER_UNAVAILABLE' },
    );
  }

  const child = spawn(process.execPath, [DAEMON_PATH], {
    detached: true,
    stdio: 'ignore',
    env: process.env,
  });
  child.unref();

  const deadline = Date.now() + START_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (await isDaemonHealthy()) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }

  throw Object.assign(
    new Error('Timed out waiting for Cloud Sandbox browser daemon to start.'),
    { code: 'BROWSER_UNAVAILABLE' },
  );
}

async function main() {
  const encoded = process.argv[2];
  if (!encoded) {
    writeJson({
      ok: false,
      error: { code: 'VALIDATION_ERROR', message: 'Missing base64 RPC payload argument.' },
    });
    return;
  }

  let rawJson;
  try {
    rawJson = Buffer.from(encoded, 'base64').toString('utf8');
    JSON.parse(rawJson);
  } catch {
    writeJson({
      ok: false,
      error: { code: 'VALIDATION_ERROR', message: 'Invalid base64 JSON RPC payload.' },
    });
    return;
  }

  try {
    await ensureDaemonRunning();
    const response = await requestSocket('POST', '/rpc', rawJson, RPC_TIMEOUT_MS);
    writeJson(response.body);
  } catch (err) {
    const code =
      err && typeof err === 'object' && 'code' in err && typeof err.code === 'string'
        ? err.code
        : 'EXECUTION_ERROR';
    const message = err instanceof Error ? err.message : String(err);
    writeJson({ ok: false, error: { code, message } });
  }
}

void main();
