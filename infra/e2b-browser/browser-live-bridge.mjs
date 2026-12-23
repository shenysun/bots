#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const SOCKET_PATH =
  process.env.BOTS_BROWSER_SOCKET?.trim() || '/tmp/bots-browser-daemon.sock';
const DAEMON_PATH =
  process.env.BOTS_BROWSER_DAEMON_PATH?.trim() ||
  path.join(SCRIPT_DIR, 'browser-daemon.mjs');
const START_TIMEOUT_MS = 10_000;
const MAX_LINE_BYTES = 4 * 1024 * 1024;

function emitEvent(event) {
  process.stdout.write(`${JSON.stringify(event)}\n`);
}

function checkHealth() {
  return new Promise((resolve) => {
    const req = http.request(
      { socketPath: SOCKET_PATH, path: '/health', method: 'GET' },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          try {
            const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            resolve(res.statusCode === 200 && parsed?.ok === true);
          } catch {
            resolve(false);
          }
        });
      },
    );
    req.setTimeout(1500, () => {
      req.destroy();
      resolve(false);
    });
    req.on('error', () => resolve(false));
    req.end();
  });
}

async function ensureDaemonRunning() {
  if (await checkHealth()) return;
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
    if (await checkHealth()) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw Object.assign(
    new Error('Timed out waiting for Cloud Sandbox browser daemon to start.'),
    { code: 'BROWSER_UNAVAILABLE' },
  );
}

async function main() {
  try {
    await ensureDaemonRunning();
  } catch (err) {
    const code =
      err && typeof err === 'object' && 'code' in err && typeof err.code === 'string'
        ? err.code
        : 'BROWSER_UNAVAILABLE';
    emitEvent({
      type: 'error',
      code,
      message: err instanceof Error ? err.message : String(err),
      fatal: true,
    });
    process.exit(1);
  }

  const req = http.request(
    {
      socketPath: SOCKET_PATH,
      path: '/live',
      method: 'POST',
      headers: { 'content-type': 'application/x-ndjson' },
    },
    (res) => {
      let buf = '';
      const decoder = new StringDecoder('utf8');
      res.on('data', (chunk) => {
        buf += decoder.write(chunk);
        const lines = buf.split('\n');
        buf = lines.pop() ?? '';
        if (Buffer.byteLength(buf, 'utf8') > MAX_LINE_BYTES) {
          buf = '';
          emitEvent({
            type: 'error',
            code: 'PAYLOAD_TOO_LARGE',
            message: 'Daemon event line exceeds limit.',
            fatal: true,
          });
          req.destroy();
          process.exit(1);
        }
        for (const line of lines) {
          if (line.trim()) {
            process.stdout.write(`${line}\n`);
          }
        }
      });
      res.on('end', () => {
        buf += decoder.end();
        if (buf.trim()) {
          process.stdout.write(`${buf}\n`);
        }
        process.exit(0);
      });
      res.on('error', (err) => {
        emitEvent({
          type: 'error',
          code: 'EXECUTION_ERROR',
          message: err instanceof Error ? err.message : String(err),
          fatal: true,
        });
        process.exit(1);
      });
    },
  );

  req.on('error', (err) => {
    emitEvent({
      type: 'error',
      code: 'BROWSER_UNAVAILABLE',
      message: err instanceof Error ? err.message : String(err),
      fatal: true,
    });
    process.exit(1);
  });

  let stdinBuf = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    stdinBuf += chunk;
    const lines = stdinBuf.split('\n');
    stdinBuf = lines.pop() ?? '';
    for (const line of lines) {
      if (!line.trim()) continue;
      req.write(`${line}\n`);
    }
  });
  process.stdin.on('end', () => {
    if (stdinBuf.trim()) {
      req.write(`${stdinBuf}\n`);
    }
    req.end();
  });

  const onSignal = () => {
    try {
      req.write(`${JSON.stringify({ type: 'stop', reason: 'signal' })}\n`);
      req.end();
    } catch {
      process.exit(0);
    }
  };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);
}

void main();
