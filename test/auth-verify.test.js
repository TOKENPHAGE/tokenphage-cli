import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'events';
import { mkdtempSync, rmSync } from 'fs';
import { createServer } from 'http';
import { registerHooks } from 'module';
import { tmpdir } from 'os';
import { join } from 'path';
import { PassThrough } from 'stream';

// 테스트 목록
// 1. verify실패_message있음_서버이유표시
// 2. verify실패_JSON아님_원문표시
// 3. verify실패_이유없음_unknown표시
// 4. verify실패_빈본문_unknown표시

// ── 준비 ──

// 임시 HOME (auth.js import 전에 설정)
const home = mkdtempSync(join(tmpdir(), 'tp-verify-'));
process.env.HOME = home;
process.env.USERPROFILE = home;
after(() => rmSync(home, { recursive: true, force: true }));

// 브라우저 열기 차단
registerHooks({
  resolve: (specifier, context, next) => specifier === 'open'
    ? { url: 'data:text/javascript,export default async () => {}', shortCircuit: true }
    : next(specifier, context),
});
// 안내문 출력 차단
console.log = () => {};
const { gistLogin } = await import('../src/auth.js');

/**
 * 로컬 가짜 서버를 띄우고 주소를 반환한다.
 * @param {object} t 테스트 컨텍스트
 * @param {number} status /auth/verify 응답 상태 코드
 * @param {string} body /auth/verify 응답 본문
 */
async function startServer(t, status, body) {
  const server = createServer((req, res) => {
    if (req.url === '/auth/challenge') res.end('{"challenge":"tokenphage-test","expiresAt":"2026-12-24T00:00:00Z"}');
    else res.writeHead(status).end(body);
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });
  return `http://127.0.0.1:${server.address().port}`;
}

/** 표준입력에 Gist ID를 넣는다. */
function typeGistId(t) {
  const stdin = new PassThrough();
  stdin.end('abc123def456\n');
  t.mock.getter(process, 'stdin', () => stdin);
}

// ── 테스트 ──

test('verify실패_message있음_서버이유표시', async (t) => {
  // Given: message가 있는 응답
  const apiBase = await startServer(t, 401, '{"code":"AUTH_006","message":"Gist is not public."}');
  typeGistId(t);

  // When
  const login = gistLogin(apiBase, 'octocat');

  // Then: message 표시
  await assert.rejects(login, { message: 'Verification failed (401): Gist is not public.' });
});

test('verify실패_JSON아님_원문표시', async (t) => {
  // Given: JSON이 아닌 응답
  const apiBase = await startServer(t, 502, 'Bad Gateway');
  typeGistId(t);

  // When
  const login = gistLogin(apiBase, 'octocat');

  // Then: 원문 표시
  await assert.rejects(login, { message: 'Verification failed (502): Bad Gateway' });
});

test('verify실패_이유없음_unknown표시', async (t) => {
  // Given: 이유가 없는 JSON 응답
  const apiBase = await startServer(t, 500, '{}');
  typeGistId(t);

  // When
  const login = gistLogin(apiBase, 'octocat');

  // Then: unknown 표시
  await assert.rejects(login, { message: 'Verification failed (500): unknown' });
});

test('verify실패_빈본문_unknown표시', async (t) => {
  // Given: 빈 본문
  const apiBase = await startServer(t, 500, '');
  typeGistId(t);

  // When
  const login = gistLogin(apiBase, 'octocat');

  // Then: unknown 표시
  await assert.rejects(login, { message: 'Verification failed (500): unknown' });
});
