/**
 * maoqiyu-bridge — Lightweight local DSH Desktop Cordis bundle for MaoQiYu (猫骑鱼).
 *
 * Emits DSH's `webserver/entry-url` event on load to obtain the active loopback
 * launch link (with the current session token) and writes it with owner-only
 * permissions to `~/.maoqiyu/host.json`.
 *
 * Security:
 * - Local same-user loopback discovery only; never transmits the token over the network.
 * - Cleans up `host.json` on unload only when it still belongs to this Host PID.
 */

import { chmodSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

export const name = 'maoqiyu-bridge';
export const inject = ['webServer', 'webApp'];

export function resolveHostFile(env = process.env) {
  if (env.MAOQIYU_HOST_FILE) return env.MAOQIYU_HOST_FILE;
  const home = env.MAOQIYU_HOME || join(homedir(), '.maoqiyu');
  return join(home, 'host.json');
}

function extractTokenizedUrl(entries) {
  if (!Array.isArray(entries)) return undefined;
  for (const entry of entries) {
    if (!entry || typeof entry.url !== 'string') continue;
    try {
      const parsed = new URL(entry.url);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') continue;
      const tokens = parsed.searchParams.getAll('token').filter(Boolean);
      if (tokens.length === 1) return parsed.href;
    } catch {
      // Ignore malformed candidate URLs.
    }
  }
  return undefined;
}

function writeHostFileAtomic(hostFile, url) {
  const payload = JSON.stringify(
    {
      url,
      pid: process.pid,
      profile: process.env.DSH_PROFILE ?? null,
      bridge: name,
      updatedAt: new Date().toISOString(),
    },
    null,
    2,
  ) + '\n';

  const tmpFile = `${hostFile}.${process.pid}.tmp`;
  mkdirSync(dirname(hostFile), { recursive: true, mode: 0o700 });
  writeFileSync(tmpFile, payload, { encoding: 'utf-8', mode: 0o600 });
  try {
    chmodSync(tmpFile, 0o600);
  } catch {
    // Windows relies on user profile ACLs rather than POSIX chmod bits.
  }
  try {
    renameSync(tmpFile, hostFile);
  } catch {
    writeFileSync(hostFile, payload, { encoding: 'utf-8', mode: 0o600 });
    try {
      unlinkSync(tmpFile);
    } catch {
      // Best-effort cleanup of temp file.
    }
  }
}

export function apply(ctx) {
  const hostFile = resolveHostFile();
  let stopped = false;
  let timer = null;
  let written = false;

  const tryCapture = (retriesLeft) => {
    if (stopped) return;
    try {
      const entries = [];
      const advertised = ctx.webApp?.getAdvertisedUrl?.();
      ctx.emit(ctx.webServer, 'webserver/entry-url', advertised, entries);
      const url = extractTokenizedUrl(entries);
      if (url) {
        writeHostFileAtomic(hostFile, url);
        written = true;
        return;
      }
    } catch {
      // Host webServer/webApp may still be initializing; retry below.
    }
    if (retriesLeft > 0) {
      timer = setTimeout(() => tryCapture(retriesLeft - 1), 250);
    }
  };

  ctx.effect(() => {
    tryCapture(40);
    return () => {
      stopped = true;
      if (timer) clearTimeout(timer);
      if (!written) return;
      try {
        const current = JSON.parse(readFileSync(hostFile, 'utf-8'));
        if (current && current.pid === process.pid) {
          unlinkSync(hostFile);
        }
      } catch {
        // File already removed or replaced by a newer DSH Host process.
      }
    };
  }, 'maoqiyu-bridge: publish local host link');
}
