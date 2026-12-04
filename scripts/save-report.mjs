#!/usr/bin/env node
/**
 * Save one report into the plugin's report library over the host HTTP route.
 * The host writes it, so no session-workspace sandbox applies.
 *
 * The route lives on the host's own listener (http://127.0.0.1:<port>). A page
 * origin such as the desktop shell's dsh-app://app is NOT fetchable from node,
 * so anything that is not an http(s) URL is ignored and the endpoint the plugin
 * cached under <DSH home>/dsh-weekly-report/endpoint.json is used instead.
 *
 * The route needs credentials: DSH admits web routes only for a browser-session
 * cookie that this CLI never has. The plugin therefore writes a per-home token
 * to <DSH home>/dsh-weekly-report/token and the POST presents it in a header;
 * that token is the difference between saving and a `401 unauthorized`.
 */
import { readFileSync } from 'node:fs';
import { resolveDshHomes, primaryDshHome } from '../lib/core/dsh-home.js';
import { normalizeOrigin, readEndpoint } from '../lib/core/origin.js';
import { TOKEN_HEADER, readToken } from '../lib/core/token.js';

function parseArgs(argv) {
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token.startsWith('--')) continue;
    const key = token.slice(2);
    const value = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : 'true';
    flags[key] = value;
  }
  return flags;
}

/** Everything one save needs: where the host listens and which token it expects. */
function resolveTarget(flags) {
  const homes = resolveDshHomes();
  const home = primaryDshHome(homes);
  // An explicit address is a deliberate choice: honour it, or fail loudly when
  // it is not fetchable, instead of silently falling back to the cached one.
  const explicit = flags.url ? { raw: flags.url, source: '--url' }
    : (process.env.DSH_WEEKLY_REPORT_URL ? { raw: process.env.DSH_WEEKLY_REPORT_URL, source: 'DSH_WEEKLY_REPORT_URL' } : null);
  if (explicit) {
    const origin = normalizeOrigin(explicit.raw);
    if (!origin) {
      throw new Error('地址 ' + explicit.raw + '（来自 ' + explicit.source + '）不是 http(s) 地址，node 的 fetch 无法访问；' +
        '请改用 --url http://127.0.0.1:<port>');
    }
    return { origin, source: explicit.source, raw: explicit.raw, home };
  }
  // Only this home's cache: a token belongs to one home, so borrowing another
  // home's listener would pair the wrong credential with the wrong endpoint.
  const cached = readEndpoint(home);
  if (cached) return { origin: cached, source: 'endpoint.json (' + home + ')', raw: cached, home };
  throw new Error('找不到可用的宿主地址：请用 --url http://127.0.0.1:<port> 指定，或先打开一次周报面板以缓存地址');
}

/** What a refusal means, so the reader does not have to decode it again. */
function refusalHint(status) {
  if (status === 401) return '（宿主拒绝了这次写入：令牌缺失或不匹配，重新打开一次周报面板让它重建令牌）';
  if (status === 403) return '（宿主拒绝了这个来源的请求）';
  return '';
}

/** Read the response body once and turn it into the plugin's JSON payload. */
async function readPayload(response, origin) {
  const text = await response.text();
  let payload = null;
  try {
    payload = text.trim() ? JSON.parse(text) : null;
  } catch {
    // A non-JSON body is the host's own guard or an HTML error page. Say what
    // actually arrived: "Unexpected token 'u'" hides the real 401.
    const body = text.trim().replace(/\s+/g, ' ').slice(0, 200) || '(空响应)';
    throw new Error('HTTP ' + response.status + ' ' + body + refusalHint(response.status) + '（接口 ' + origin + '）');
  }
  if (payload && payload.ok === true) return payload;
  const error = payload && payload.error;
  throw new Error((typeof error === 'string' ? error : 'HTTP ' + response.status) +
    refusalHint(response.status) + '（接口 ' + origin + '）');
}

const flags = parseArgs(process.argv.slice(2));

let target;
try {
  target = resolveTarget(flags);
} catch (error) {
  console.error('save-report.mjs 失败：' + ((error && error.message) || error));
  process.exit(1);
}

try {
  const markdown = flags.file ? readFileSync(flags.file, 'utf8') : (flags.markdown || '');
  if (!markdown.trim()) throw new Error('报告内容为空：请检查 --file 路径');
  const token = readToken(target.home);
  const headers = { 'content-type': 'application/json' };
  if (token) headers[TOKEN_HEADER] = token;
  const response = await fetch(new URL('/dsh-weekly-report/reports', target.origin + '/'), {
    method: 'POST',
    headers,
    body: JSON.stringify({ name: flags.name || 'report.md', markdown })
  });
  const payload = await readPayload(response, target.origin);
  console.log('报告已保存：' + payload.data.path);
} catch (error) {
  const message = String((error && error.message) || error);
  const where = message.includes(target.origin) ? '' : '（接口 ' + target.origin + '，来源 ' + target.source + '）';
  console.error('save-report.mjs 失败：' + message + where);
  process.exit(1);
}
