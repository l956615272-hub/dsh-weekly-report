/**
 * Where the host HTTP listener lives.
 *
 * The browser half runs inside the desktop shell, whose page origin is
 * `dsh-app://app` — a custom scheme only Electron's main process can resolve.
 * A report-saving agent runs plain `node`, whose fetch() rejects that scheme
 * with "unknown scheme"/"fetch failed", so a prompt must never carry the page
 * origin. Instead the host reports the origin of its own listener
 * (ctx.webServer.getOrigin()) and caches it on disk, so
 * scripts/save-report.mjs can still find the route when no --url is given.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { dataDir } from './dsh-home.js';

/** <DSH home>/dsh-weekly-report/endpoint.json — the last known listener origin. */
export function endpointFile(home) {
  return join(dataDir(home), 'endpoint.json');
}

/**
 * Reduce anything to an absolute http(s) origin, or '' when it is unusable.
 * Only http/https work with node's fetch(), which is the whole point.
 */
export function normalizeOrigin(value) {
  if (typeof value !== 'string') return '';
  const text = value.trim();
  if (text === '') return '';
  let parsed;
  try {
    parsed = new URL(text);
  } catch {
    return '';
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
  if (!parsed.hostname) return '';
  return parsed.origin;
}

/** Remember the listener origin; best effort, never throws. */
export function writeEndpoint(home, origin) {
  const value = normalizeOrigin(origin);
  if (!value) return '';
  try {
    const file = endpointFile(home);
    mkdirSync(join(file, '..'), { recursive: true });
    const temp = file + '.tmp-' + process.pid;
    writeFileSync(temp, JSON.stringify({ origin: value, updatedAt: new Date().toISOString() }, null, 2) + '\n', 'utf8');
    renameSync(temp, file);
    return value;
  } catch {
    return '';
  }
}

/** The cached listener origin for one home, or ''. */
export function readEndpoint(home) {
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(endpointFile(home), 'utf8'));
  } catch {
    return '';
  }
  return normalizeOrigin(parsed && parsed.origin);
}
