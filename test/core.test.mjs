import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import zlib from 'node:zlib';

import { decodeFrames, frameSizeAt, splitFrames } from '../lib/core/zstd.js';
import { classifySession, buildCatalog, lastEventTime, readHeader, readProjectedTitle, readSessionWindow } from '../lib/core/sessions.js';
import { buildWorkspaceIndex, readArchivedSessionIds, readWorkspaces } from '../lib/core/workspaces.js';
import { collectCommits, discoverRepos } from '../lib/core/git.js';
import { endpointFile, normalizeOrigin, readEndpoint, writeEndpoint } from '../lib/core/origin.js';
import { TOKEN_HEADER, ensureToken, headerValue, readToken, reportsPolicy, tokenFile, tokenMatches } from '../lib/core/token.js';

const DAY = 24 * 60 * 60 * 1000;

function at(day, hour = 9, minute = 0) {
  const pad = (value) => String(value).padStart(2, '0');
  return Date.parse('2026-10-' + pad(day) + 'T' + pad(hour) + ':' + pad(minute) + ':00+08:00');
}

function writeSession(filePath, lines, frameSize = 3) {
  const frames = [];
  for (let i = 0; i < lines.length; i += frameSize) {
    const chunk = lines.slice(i, i + frameSize).join('\n') + '\n';
    frames.push(zlib.zstdCompressSync(Buffer.from(chunk, 'utf8')));
  }
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, Buffer.concat(frames));
}

function sessionHeader(id, cwd, extra = {}) {
  return JSON.stringify({ type: 'session', version: 4, id, createdAt: at(1), cwd, delegationDepth: 0, agentPreset: 'ptc', ...extra });
}

function userMessage(id, ms, text) {
  return JSON.stringify({ type: 'user/message', seq: 1, time: ms, data: { id, content: [{ type: 'text', text }], source: { kind: 'user' }, role: 'user' } });
}

function assistantMessage(id, ms, text, tools = []) {
  const content = [{ type: 'text', text }, ...tools.map((name, index) => ({ type: 'tool-call', id: 'c' + index, name, arguments: '{}' }))];
  return JSON.stringify({ type: 'assistant/message', seq: 2, time: ms, data: { turn: 1, step: 1, message: { id, role: 'assistant', content } } });
}

function turnStart(ms, turn) {
  return JSON.stringify({ type: 'turn/start', seq: 0, time: ms, data: { turn } });
}

function tempHome() {
  const root = mkdtempSync(join(tmpdir(), 'dsh-weekly-report-'));
  const home = join(root, 'home');
  const workspacePath = join(root, 'demo-workspace');
  mkdirSync(join(home, 'sessions'), { recursive: true });
  mkdirSync(join(home, 'storages'), { recursive: true });
  mkdirSync(workspacePath, { recursive: true });
  writeFileSync(join(home, 'storages', 'workspace.json'), JSON.stringify({
    unit: { name: 'workspace', version: 2 },
    global: { initialized: true, workspaceIds: ['ws-1'], archivedSessionIds: [] },
    tables: {
      workspaces: {
        'ws-1': { path: workspacePath, title: 'Demo 工作区', sessionIds: [], createdAt: '2026-10-01T00:00:00.000Z', updatedAt: '2026-10-01T00:00:00.000Z' }
      }
    }
  }));
  return { root, home, workspacePath };
}

function seedSessions(home, workspacePath) {
  const root = join(home, 'sessions', '--tmp-demo--');
  // aaa: last conversation 10-09 (in window), one older turn on 10-01
  writeSession(join(root, 'session-aaa', 'session.v4.jsonl.zstd'), [
    sessionHeader('session-aaa', workspacePath),
    turnStart(at(1), 1),
    userMessage('u1', at(1), '十月一号的旧对话'),
    assistantMessage('a1', at(1, 10), '旧回答'),
    turnStart(at(9), 2),
    userMessage('u2', at(9), '窗口内的提问'),
    assistantMessage('a2', at(9, 10), '窗口内的回答', ['run_code', 'run_code', 'bash'])
  ], 3);
  // bbb: last conversation 10-20 -> outside the window even though it has old turns
  writeSession(join(root, 'session-bbb', 'session.v4.jsonl.zstd'), [
    sessionHeader('session-bbb', workspacePath),
    turnStart(at(2), 1),
    userMessage('u10', at(2), '更早的对话'),
    assistantMessage('a10', at(2, 10), '更早的回答'),
    turnStart(at(20), 2),
    userMessage('u11', at(20), '窗口之后的对话'),
    assistantMessage('a11', at(20, 10), '窗口之后的回答')
  ], 2);
  // subagent: excluded by default
  writeSession(join(root, 'session-sub', 'session.v4.jsonl.zstd'), [
    sessionHeader('session-sub', workspacePath, { origin: 'subagent', delegationDepth: 1, parentSession: 'session-aaa' }),
    turnStart(at(10), 1),
    userMessage('u20', at(10), '子代理提问'),
    assistantMessage('a20', at(10, 10), '子代理回答')
  ], 2);
  // blank: opened and abandoned. Only the header and the seeding events, but
  // `session/end-seed` is stamped in the window, so it must be dropped instead
  // of being listed under its bare session id.
  writeSession(join(root, 'session-blank', 'session.v4.jsonl.zstd'), [
    sessionHeader('session-blank', workspacePath),
    JSON.stringify({ type: 'sandbox/mode', seq: 1, time: at(9), data: { mode: 'workspace-write' } }),
    JSON.stringify({ type: 'session/end-seed', seq: 3, time: at(9, 12) })
  ], 2);
  // closed: its only conversation is on 10-01, but `session/end-seed` lands on
  // 10-09, inside the window. It has a title but nothing to report, so it was
  // being listed with "0 messages in window".
  writeSession(join(root, 'session-closed', 'session.v4.jsonl.zstd'), [
    sessionHeader('session-closed', workspacePath),
    turnStart(at(1), 1),
    userMessage('u30', at(1), '早就结束的对话'),
    assistantMessage('a30', at(1, 10), '早就结束的回答'),
    JSON.stringify({ type: 'session/end-seed', seq: 4, time: at(9, 12) })
  ], 2);
  // fork: seeded copy of u2 plus its own in-window turn; must merge into aaa
  writeSession(join(root, 'session-fork', 'session.v4.jsonl.zstd'), [
    sessionHeader('session-fork', workspacePath, { parentSession: 'session-aaa', isSeeded: true }),
    turnStart(at(9), 2),
    userMessage('u2', at(9), '窗口内的提问'),
    assistantMessage('a2', at(9, 10), '窗口内的回答', ['run_code', 'run_code', 'bash']),
    turnStart(at(12), 3),
    userMessage('u4', at(12), '分叉之后的新提问'),
    assistantMessage('a4', at(12, 10), '分叉之后的新回答')
  ], 3);
}

async function withTempHome(run) {
  const fixture = tempHome();
  try {
    seedSessions(fixture.home, fixture.workspacePath);
    await run(fixture);
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
}

test('zstd: walks every frame of a concatenated log', () => {
  const text = 'a\nb\nc\nd\ne';
  const frames = [zlib.zstdCompressSync(Buffer.from('a\nb\n')), zlib.zstdCompressSync(Buffer.from('c\nd\n')), zlib.zstdCompressSync(Buffer.from('e'))];
  const buf = Buffer.concat(frames);
  assert.equal(splitFrames(buf).length, 3);
  assert.equal(frameSizeAt(buf, 0), frames[0].length);
  assert.equal(decodeFrames(buf), text);
});

test('catalog: filters by last conversation, slices turns, merges forks, drops subagents', async () => {
  await withTempHome(({ home, workspacePath }) => {
    const catalog = buildCatalog({
      homes: [home],
      home,
      from: at(8),
      to: at(15, 23, 59),
      withTurns: true
    });
    const ids = catalog.entries.map((entry) => entry.sessionId).sort();
    assert.deepEqual(ids, ['session-aaa'], 'bbb (last activity 10-20) must be excluded even though it has older turns');

    const entry = catalog.entries[0];
    assert.equal(entry.workspaceTitle, 'Demo 工作区');
    assert.equal(entry.cwd, workspacePath);
    assert.equal(entry.mergedFrom.length, 1);
    assert.equal(entry.mergedFrom[0], 'session-fork');
    assert.equal(entry.turns.length, 2, 'u2 (deduplicated) + u4');
    assert.equal(entry.windowMessages, 2);
    const texts = entry.turns.flatMap((turn) => turn.users.filter((user) => user.real).map((user) => user.text)).sort();
    assert.deepEqual(texts, ['分叉之后的新提问', '窗口内的提问']);
    assert.equal(entry.turns.some((turn) => turn.users.some((user) => user.text === '十月一号的旧对话')), false);
  });
});

test('catalog: --subagents includes subagent sessions', async () => {
  await withTempHome(({ home }) => {
    const catalog = buildCatalog({ homes: [home], home, from: at(8), to: at(15, 23, 59), includeSubagents: true, withTurns: false });
    const ids = catalog.entries.map((entry) => entry.sessionId);
    assert.ok(ids.includes('session-sub'));
    assert.ok(ids.includes('session-aaa'));
  });
});

test('sessions: fast header/tail reads agree with the full decode', async () => {
  await withTempHome(({ home }) => {
    const file = join(home, 'sessions', '--tmp-demo--', 'session-aaa', 'session.v4.jsonl.zstd');
    const header = readHeader(file);
    assert.equal(header.id, 'session-aaa');
    assert.equal(header.version, 4);
    assert.equal(lastEventTime(file), at(9, 10));
    const scanned = readSessionWindow(file, { from: at(8), to: at(15, 23, 59) });
    assert.equal(scanned.lastActivity, at(9, 10));
    assert.equal(scanned.window.turns.length, 1);
    assert.equal(scanned.window.firstMs, at(9));
    assert.equal(scanned.window.lastMs, at(9, 10));
  });
});

test('classify: root, fork and subagent', () => {
  assert.equal(classifySession({ id: 'x' }).kind, 'root');
  assert.equal(classifySession({ id: 'x', parentSession: 'y' }).kind, 'fork');
  assert.equal(classifySession({ id: 'x', origin: 'subagent', delegationDepth: 1 }).kind, 'subagent');
  assert.equal(classifySession({ id: 'x', delegationDepth: 2 }).kind, 'subagent');
});

test('workspaces: registry is read and sessions map back by cwd', async () => {
  await withTempHome(({ home, workspacePath }) => {
    const list = readWorkspaces(home);
    assert.equal(list.length, 1);
    const index = buildWorkspaceIndex(home);
    assert.equal(index.lookup(workspacePath, null).title, 'Demo 工作区');
    assert.equal(index.lookup(workspacePath + '/packages/app', null).title, 'Demo 工作区');
    assert.equal(index.lookup('/somewhere/else', null), null);
  });
});

test('workspaces: v3 registry resolves the default environment main directory', async () => {
  await withTempHome(({ home, workspacePath }) => {
    writeFileSync(join(home, 'storages', 'workspace.json'), JSON.stringify({
      unit: { name: 'workspace', version: 3 },
      global: { archivedSessionIds: [] },
      tables: {
        workspaces: {
          'ws-1': { title: 'Demo 工作区', defaultEnvironmentId: 'env-1', sessionIds: [] }
        },
        environments: {
          'env-1': { resources: [{ kind: 'dir', path: workspacePath }, { kind: 'dir', path: '/extra' }] }
        }
      }
    }));
    assert.equal(readWorkspaces(home)[0].path, workspacePath);
    assert.equal(buildWorkspaceIndex(home).lookup(workspacePath, null).title, 'Demo 工作区');

    writeFileSync(join(home, 'storages', 'workspace.json'), JSON.stringify({
      unit: { name: 'workspace', version: 3 },
      tables: { workspaces: { 'ws-1': { title: 'Empty', sessionIds: [] } }, environments: {} }
    }));
    assert.deepEqual(readWorkspaces(home), []);
  });
});

test('git: discovers repositories and filters by author and date', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-weekly-report-git-'));
  try {
    const workspace = join(root, 'ws');
    const repoA = join(workspace, 'repo-a');
    const repoB = join(workspace, 'repo-b');
    mkdirSync(repoA, { recursive: true });
    mkdirSync(repoB, { recursive: true });
    for (const repo of [repoA, repoB]) {
      execFileSync('git', ['init', '-q', repo]);
      writeFileSync(join(repo, 'a.txt'), 'x\n');
      execFileSync('git', ['-C', repo, 'add', '.']);
    }
    const commit = (repo, name, email, iso, message) => {
      writeFileSync(join(repo, 'a.txt'), message + '\n');
      execFileSync('git', ['-C', repo, 'add', '.']);
      execFileSync('git', ['-C', repo, '-c', 'user.name=' + name, '-c', 'user.email=' + email, 'commit', '-q', '-m', message], {
        env: { ...process.env, GIT_AUTHOR_DATE: iso, GIT_COMMITTER_DATE: iso }
      });
    };
    commit(repoA, 'Alice', 'alice@example.com', '2026-10-09T10:00:00+08:00', 'feat: 窗口内 A');
    commit(repoA, 'Bob', 'bob@example.com', '2026-10-10T10:00:00+08:00', 'feat: 窗口内 B');
    commit(repoA, 'Alice', 'alice@example.com', '2026-09-01T10:00:00+08:00', 'chore: 窗口外 A');
    commit(repoB, 'Alice', 'alice@example.com', '2026-10-11T10:00:00+08:00', 'fix: 另一个仓库');

    const repos = discoverRepos(workspace);
    assert.equal(repos.length, 2);

    // Regression: the newest commit (09-01) is older than the window, which used
    // to make git's --since prune the whole traversal and return nothing.
    const all = collectCommits(repoA, { from: at(8), to: at(15, 23, 59) });
    assert.equal(all.commits.length, 2);
    assert.equal(typeof all.branch, 'string');

    const alice = collectCommits(repoA, { from: at(8), to: at(15, 23, 59), authors: ['alice@example.com'] });
    assert.equal(alice.commits.length, 1);
    assert.equal(alice.commits[0].subject, 'feat: 窗口内 A');
    assert.equal(alice.commits[0].files.length, 1);
    assert.equal(alice.commits[0].insertions, 1);

    const byName = collectCommits(repoA, { from: at(8), to: at(15, 23, 59), authors: ['Bob'] });
    assert.equal(byName.commits.length, 1);
    assert.equal(byName.commits[0].subject, 'feat: 窗口内 B');

    const outOfRange = collectCommits(repoA, { from: at(20), to: at(25) });
    assert.equal(outOfRange.commits.length, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

function writeProjectedTitle(home, name, title) {
  const dir = join(home, 'storages', 'session_projcache', 'sessions');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, name + '.json'), JSON.stringify({
    unit: { version: 3 },
    record: { rows: { title: { ver: 1, seq: 3, val: title } } }
  }));
}

test('title: the projection cache is found under either file name', async () => {
  await withTempHome(({ home }) => {
    // DSH writes some sessions as session-<uuid>.json and others as <uuid>.json.
    writeProjectedTitle(home, 'session-aaa', '会话标题与归档开关优化');
    writeProjectedTitle(home, 'bbb', '标签文件下载OOMKilled排查');
    assert.equal(readProjectedTitle(home, 'session-aaa'), '会话标题与归档开关优化');
    assert.equal(readProjectedTitle(home, 'aaa'), '会话标题与归档开关优化');
    assert.equal(readProjectedTitle(home, 'session-bbb'), '标签文件下载OOMKilled排查');
    assert.equal(readProjectedTitle(home, 'session-missing'), null);
  });
});

test('catalog: the projected title wins over the truncated first prompt', async () => {
  await withTempHome(({ home }) => {
    writeProjectedTitle(home, 'session-aaa', '会话标题与归档开关优化');
    const catalog = buildCatalog({ homes: [home], home, from: at(8), to: at(15, 23, 59), withTurns: false });
    assert.equal(catalog.entries.length, 1);
    assert.equal(catalog.entries[0].title, '会话标题与归档开关优化');
    // The window still starts at the first real prompt, not at the title.
    assert.equal(catalog.entries[0].windowMessages, 2);
  });
});

test('catalog: archived sessions are hidden unless includeArchived', async () => {
  await withTempHome(({ home }) => {
    const registryPath = join(home, 'storages', 'workspace.json');
    const registry = JSON.parse(readFileSync(registryPath, 'utf8'));
    registry.global.archivedSessionIds = ['session-aaa'];
    writeFileSync(registryPath, JSON.stringify(registry));
    assert.deepEqual([...readArchivedSessionIds(home)], ['aaa']);

    const hidden = buildCatalog({ homes: [home], home, from: at(8), to: at(15, 23, 59), withTurns: false });
    assert.deepEqual(hidden.entries.map((entry) => entry.sessionId), []);

    const shown = buildCatalog({ homes: [home], home, from: at(8), to: at(15, 23, 59), includeArchived: true, withTurns: false });
    assert.deepEqual(shown.entries.map((entry) => entry.sessionId), ['session-aaa']);
    assert.equal(shown.entries[0].archived, true);
  });
});

test('catalog: sessions with nothing inside the window are not listed', async () => {
  await withTempHome(({ home }) => {
    // `session-blank` only holds the header and seeding events; `session-closed`
    // ended its conversation on 10-01 and only has its end-seed stamp in the
    // window. Both would otherwise appear with nothing to report — the blank one
    // under its bare id, the closed one with "0 messages in window".
    const catalog = buildCatalog({ homes: [home], home, from: at(8), to: at(15, 23, 59), withTurns: true });
    const ids = catalog.entries.map((entry) => entry.sessionId);
    assert.deepEqual(ids, ['session-aaa']);
  });
});

test('catalog: a registry without a global block keeps every session', async () => {
  await withTempHome(({ home }) => {
    const registryPath = join(home, 'storages', 'workspace.json');
    writeFileSync(registryPath, JSON.stringify({ tables: { workspaces: {} } }));
    assert.equal(readArchivedSessionIds(home).size, 0);
    const catalog = buildCatalog({ homes: [home], home, from: at(8), to: at(15, 23, 59), withTurns: false });
    assert.deepEqual(catalog.entries.map((entry) => entry.sessionId), ['session-aaa']);
    assert.equal(catalog.entries[0].archived, false);
  });
});
test('origin: only http(s) survives, the desktop page origin never does', () => {
  assert.equal(normalizeOrigin('http://127.0.0.1:52398'), 'http://127.0.0.1:52398');
  assert.equal(normalizeOrigin('https://example.com/dsh/'), 'https://example.com');
  // The desktop shell serves the panel from this scheme; node's fetch rejects it.
  assert.equal(normalizeOrigin('dsh-app://app'), '');
  assert.equal(normalizeOrigin('file:///tmp'), '');
  assert.equal(normalizeOrigin('127.0.0.1:52398'), '');
  assert.equal(normalizeOrigin(''), '');
  assert.equal(normalizeOrigin(null), '');
});

test('origin: the cached endpoint round-trips and ignores junk', () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-weekly-report-origin-'));
  try {
    const home = join(root, 'home');
    assert.equal(readEndpoint(home), '');
    assert.equal(writeEndpoint(home, 'dsh-app://app'), '');
    assert.equal(readEndpoint(home), '');
    assert.equal(writeEndpoint(home, 'http://127.0.0.1:52398'), 'http://127.0.0.1:52398');
    assert.equal(readEndpoint(home), 'http://127.0.0.1:52398');
    writeFileSync(endpointFile(home), 'not json');
    assert.equal(readEndpoint(home), '');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('save-report: an unfetchable origin is named, not swallowed', () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-weekly-report-save-'));
  try {
    const home = join(root, 'home');
    mkdirSync(join(home, 'sessions'), { recursive: true });
    const file = join(root, 'report.md');
    writeFileSync(file, '# 周报\n- 内容\n');
    const run = (args) => {
      try {
        execFileSync(process.execPath, [resolve('scripts/save-report.mjs'), '--name', 'x.md', '--file', file].concat(args), {
          env: Object.assign({}, process.env, { DSH_HOME: home, DSH_WEEKLY_REPORT_URL: '' }), encoding: 'utf8', stdio: 'pipe'
        });
      } catch (error) {
        return error;
      }
      return null;
    };

    // A page origin cannot be fetched by node: say which address was refused.
    const page = run(['--url', 'dsh-app://app']);
    assert.ok(page, 'save-report must fail on an unfetchable origin');
    assert.equal(page.status, 1);
    assert.match(page.stderr, /地址 dsh-app:\/\/app（来自 --url）不是 http\(s\) 地址/);
    assert.match(page.stderr, /http:\/\/127\.0\.0\.1:<port>/);

    // No --url and no cache: ask for a real host address, do not guess one.
    const missing = run([]);
    assert.ok(missing);
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, /找不到可用的宿主地址/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('save-report: a host that refuses the write is reported as 401 body', async () => {
  // Reproduce the original bug: the host answered plain text 'unauthorized'
  // and JSON.parse turned it into "Unexpected token 'u'". The stub host lives in
  // this process, so the script must run async — execFileSync would block the
  // event loop and the server could never answer.
  const root = mkdtempSync(join(tmpdir(), 'dsh-weekly-report-save401-'));
  const seen = [];
  const server = createServer((req, res) => {
    seen.push({ method: req.method, headers: req.headers });
    req.resume();
    res.writeHead(401, { 'content-type': 'text/plain' });
    res.end('unauthorized');
  });
  try {
    await new Promise((done) => server.listen(0, '127.0.0.1', done));
    const home = join(root, 'home');
    mkdirSync(join(home, 'sessions'), { recursive: true });
    const file = join(root, 'report.md');
    writeFileSync(file, '# 周报\n- 内容\n');
    const failure = await new Promise((done) => {
      execFile(process.execPath, [resolve('scripts/save-report.mjs'), '--name', 'x.md', '--file', file,
        '--url', 'http://127.0.0.1:' + server.address().port], {
        env: Object.assign({}, process.env, { DSH_HOME: home, DSH_WEEKLY_REPORT_URL: '' })
      }, (error, stdout, stderr) => done({ error, stdout, stderr }));
    });
    assert.ok(failure.error, 'a 401 must fail the save');
    assert.equal(failure.error.code, 1);
    assert.match(failure.stderr, /HTTP 401 unauthorized/);
    assert.match(failure.stderr, /令牌缺失或不匹配/);
    assert.doesNotMatch(failure.stderr, /Unexpected token/);
    // The script sends the token header; without one it is simply omitted.
    assert.equal(seen.length, 1);
    assert.equal(seen[0].method, 'POST');
    assert.equal(seen[0].headers['content-type'], 'application/json');
  } finally {
    await new Promise((done) => server.close(done));
    rmSync(root, { recursive: true, force: true });
  }
});

test('token: one per home, unguessable, and stable across calls', () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-weekly-report-token-'));
  try {
    const home = join(root, 'home');
    mkdirSync(home, { recursive: true });
    assert.equal(readToken(home), '');
    const first = ensureToken(home);
    assert.match(first, /^[A-Za-z0-9_-]{32,}$/);
    assert.equal(readToken(home), first);
    assert.equal(ensureToken(home), first);
    assert.equal(readFileSync(tokenFile(home), 'utf8').trim(), first);
    // 0600: only the owning user may read the credential.
    assert.equal(statSync(tokenFile(home)).mode & 0o777, 0o600);
    // A corrupt file is not a credential.
    writeFileSync(tokenFile(home), 'short');
    assert.equal(readToken(home), '');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('token: comparison rejects everything but the exact stored value', () => {
  const token = 'A'.repeat(43);
  assert.equal(tokenMatches(token, token), true);
  assert.equal(tokenMatches('A'.repeat(42) + 'B', token), false);
  assert.equal(tokenMatches('', token), false);
  assert.equal(tokenMatches(token, ''), false);
  assert.equal(tokenMatches(null, token), false);
  assert.equal(tokenMatches('short', 'short'), false);
});

test('token: header lookup works for node headers and Fetch Headers', () => {
  assert.equal(headerValue({ 'x-dsh-weekly-report-token': 'abc' }, TOKEN_HEADER), 'abc');
  assert.equal(headerValue({ 'X-Dsh-Weekly-Report-Token': 'abc' }, TOKEN_HEADER), 'abc');
  assert.equal(headerValue({ 'x-dsh-weekly-report-token': ['abc'] }, TOKEN_HEADER), 'abc');
  assert.equal(headerValue(new Headers({ 'x-dsh-weekly-report-token': 'abc' }), TOKEN_HEADER), 'abc');
  assert.equal(headerValue(undefined, TOKEN_HEADER), '');
  assert.equal(headerValue({}, TOKEN_HEADER), '');
});

test('token: only a writing request that presents the token is let through', () => {
  const token = 'B'.repeat(43);
  const policy = reportsPolicy(token);
  const signed = { method: 'POST', headers: { [TOKEN_HEADER]: token } };
  assert.equal(policy(signed), 'anonymous');
  // Reads stay on the browser cookie even with a valid token.
  assert.equal(policy({ method: 'GET', headers: { [TOKEN_HEADER]: token } }), 'required');
  assert.equal(policy({ method: 'POST', headers: { [TOKEN_HEADER]: 'B'.repeat(42) + 'C' } }), 'required');
  assert.equal(policy({ method: 'POST', headers: {} }), 'required');
  // No token on disk means no anonymous path at all.
  assert.equal(reportsPolicy('')(signed), 'required');
  assert.equal(reportsPolicy(undefined)(signed), 'required');
  assert.equal(policy(null), 'required');
});
