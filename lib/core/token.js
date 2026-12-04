/**
 * A loopback-only credential for scripts/save-report.mjs.
 *
 * DSH's web routes default to `auth: 'required'`, which means a browser-session
 * cookie minted by the `?token=` entry URL. A `node` script that saves a report
 * never carries that cookie, so the POST used to fail with 401 and the plugin
 * could not store anything. Instead the host writes a random token to
 * `<DSH home>/dsh-weekly-report/token` (mode 0600) and admits a POST that
 * presents it in a header; every other request still needs the cookie.
 */
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { dataDir } from './dsh-home.js';

/** Header the save script presents; the report route reads it. */
export const TOKEN_HEADER = 'x-dsh-weekly-report-token';

/** <DSH home>/dsh-weekly-report/token — readable only by this user. */
export function tokenFile(home) {
  return join(dataDir(home), 'token');
}

/** A token is base64url and long enough to be unguessable. */
function validToken(value) {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{32,}$/.test(value);
}

/** The stored token for one home, or '' when there is none (or it is corrupt). */
export function readToken(home) {
  let raw;
  try {
    raw = readFileSync(tokenFile(home), 'utf8');
  } catch {
    return '';
  }
  const value = raw.trim();
  return validToken(value) ? value : '';
}

/** Create the token on first use and reuse it afterwards; never throws. */
export function ensureToken(home) {
  const existing = readToken(home);
  if (existing) return existing;
  const value = randomBytes(32).toString('base64url');
  try {
    const file = tokenFile(home);
    mkdirSync(join(file, '..'), { recursive: true, mode: 0o700 });
    const temp = file + '.tmp-' + process.pid;
    writeFileSync(temp, value + '\n', { encoding: 'utf8', mode: 0o600 });
    renameSync(temp, file);
    chmodSync(file, 0o600);
    return value;
  } catch {
    return '';
  }
}

/** Constant-time comparison; a missing or malformed value never matches. */
export function tokenMatches(actual, expected) {
  if (!validToken(actual) || !validToken(expected)) return false;
  const left = Buffer.from(actual);
  const right = Buffer.from(expected);
  return left.length === right.length && timingSafeEqual(left, right);
}

/** Read one header from node's raw headers or a Fetch Headers object. */
export function headerValue(headers, name) {
  if (!headers) return '';
  if (typeof headers.get === 'function') {
    const value = headers.get(name);
    return typeof value === 'string' ? value : '';
  }
  let raw = headers[name];
  if (raw === undefined) {
    // Node lowercases incoming header names, but a hand-built object may not.
    const wanted = name.toLowerCase();
    for (const key of Object.keys(headers)) {
      if (key.toLowerCase() === wanted) { raw = headers[key]; break; }
    }
  }
  if (Array.isArray(raw)) return typeof raw[0] === 'string' ? raw[0] : '';
  return typeof raw === 'string' ? raw : '';
}

/**
 * Route policy for the report library: a write that presents this home's token
 * is admitted anonymously, everything else (the UI's reads and writes) still
 * goes through the browser-session cookie.
 */
export function reportsPolicy(token) {
  return (request) => {
    if (!token || !request) return 'required';
    const method = String(request.method || '').toUpperCase();
    if (method !== 'POST') return 'required';
    const supplied = headerValue(request.headers, TOKEN_HEADER);
    return tokenMatches(supplied, token) ? 'anonymous' : 'required';
  };
}

/** Whether a token file exists; the script uses it to explain a missing setup. */
export function hasToken(home) {
  return existsSync(tokenFile(home));
}