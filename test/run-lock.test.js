import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'fs';
import { hostname, tmpdir } from 'os';
import { dirname, join } from 'path';
import { withRunLock } from '../src/lib/run-lock.js';

// 테스트 목록 — sync, 업데이트 설치, 전체 초기화(reset)는 한 번에 하나만 실행하고 나머지는 기다린다
// 1. lock_동시에둘_차례로실행                 (성공)
// 2. lock_작업이실패_잠금해제하고에러전달     (실패 입력)
// 3. lock_주인프로세스가죽음_바로이어받음     (경계: 강제 종료된 작업이 다음 날 sync를 막지 않음)
// 4. lock_갱신이멈춘잠금_이어받음             (경계: 재부팅 뒤 같은 번호를 다른 프로세스가 씀, 쓰다 만 빈 파일)
// 5. lock_갱신되는오래된잠금_기다림           (경계: 설치 도중 잠든 컴퓨터가 깨어남)
// 6. lock_남의잠금_지우지않음                 (경계)
// 7. lock_지울수없는잠금_에러                 (실패 입력: 끝없이 다시 시도하지 않음)
// 8. lock_기다릴때만안내                      (경계)
// 9. lock_다른컴퓨터의잠금_번호로죽었다고보지않음 (경계: HOME을 공유하는 서버 두 대가 같은 시각에 설치함)

const dirs = [];
after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

/** 아직 없는 폴더 안의 잠금 파일 경로. 첫 실행 사용자는 ~/.tokenphage가 없다. */
function lockPath() {
  const dir = mkdtempSync(join(tmpdir(), 'tp-lock-'));
  dirs.push(dir);
  return join(dir, 'home', 'run.lock');
}

/** 잠금 파일에 적히는 주인 표시. */
const owner = (pid, host = hostname()) => `${pid}@${host}`;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test('lock_동시에둘_차례로실행', async () => {
  // Given
  const path = lockPath();
  const events = [];
  const job = (name) => () => { events.push(`${name} start`); return sleep(30).then(() => { events.push(`${name} end`); return name; }); };

  // When
  const results = await Promise.all([
    withRunLock(job('a'), { path, pollMs: 5 }),
    withRunLock(job('b'), { path, pollMs: 5 }),
  ]);

  // Then
  assert.deepEqual(events, ['a start', 'a end', 'b start', 'b end']);
  assert.deepEqual(results, ['a', 'b']);
  assert.equal(existsSync(path), false);
});

test('lock_작업이실패_잠금해제하고에러전달', async () => {
  // Given
  const path = lockPath();

  // When / Then
  await assert.rejects(withRunLock(async () => { throw new Error('boom'); }, { path }), /boom/);
  assert.equal(existsSync(path), false);
});

test('lock_주인프로세스가죽음_바로이어받음', { timeout: 5000 }, async () => {
  // Given: 이미 끝난 프로세스가 남긴 잠금
  const path = lockPath();
  const { pid } = spawnSync(process.execPath, ['-e', '']);
  await withRunLock(async () => {}, { path }); // 폴더를 만든다
  writeFileSync(path, owner(pid));

  // When
  const content = await withRunLock(async () => readFileSync(path, 'utf8'), { path, pollMs: 5 });

  // Then
  assert.equal(content, owner(process.pid));
});

test('lock_갱신이멈춘잠금_이어받음', { timeout: 5000 }, async () => {
  for (const content of [owner(process.ppid), '']) {
    // Given: 살아 있는 다른 프로그램의 번호가 적혔거나 비어 있는 잠금. 아무도 갱신하지 않는다
    const path = lockPath();
    await withRunLock(async () => {}, { path });
    writeFileSync(path, content);

    // When / Then
    assert.equal(await withRunLock(async () => 'ran', { path, pollMs: 5, stalePolls: 5 }), 'ran', content);
  }
});

test('lock_갱신되는오래된잠금_기다림', { timeout: 5000 }, async () => {
  // Given: 아홉 시간 전에 만들었지만 주인이 다시 갱신하기 시작한 잠금
  const path = lockPath();
  const events = [];
  const first = withRunLock(async () => { await sleep(500); events.push('owner end'); }, { path, beatMs: 5 });
  const old = Date.now() / 1000 - 9 * 3600;
  utimesSync(path, old, old);

  // When
  await Promise.all([first, withRunLock(async () => events.push('next'), { path, pollMs: 10, stalePolls: 5 })]);

  // Then
  assert.deepEqual(events, ['owner end', 'next']);
});

test('lock_남의잠금_지우지않음', async () => {
  // Given / When: 실행하는 동안 다른 프로세스가 잠금을 이어받았다
  const path = lockPath();
  await withRunLock(async () => writeFileSync(path, owner(process.ppid)), { path });

  // Then
  assert.equal(readFileSync(path, 'utf8'), owner(process.ppid));
});

test('lock_지울수없는잠금_에러', { timeout: 5000, skip: process.platform === 'win32' || process.getuid?.() === 0 }, async (t) => {
  // Given: 죽은 프로세스의 잠금이 쓰기 권한 없는 폴더에 있다
  const path = lockPath();
  await withRunLock(async () => {}, { path });
  writeFileSync(path, owner(spawnSync(process.execPath, ['-e', '']).pid));
  chmodSync(dirname(path), 0o555);
  t.after(() => chmodSync(dirname(path), 0o755));

  // When / Then
  await assert.rejects(withRunLock(async () => {}, { path, pollMs: 5 }), { code: 'EACCES' });
});

test('lock_기다릴때만안내', async () => {
  // Given
  const path = lockPath();
  const waits = [];
  const run = (name) => withRunLock(() => sleep(30), { path, pollMs: 5, onWait: () => waits.push(name) });

  // When
  await Promise.all([run('a'), run('b')]);

  // Then: 여러 번 확인해도 안내는 한 번이다
  assert.deepEqual(waits, ['b']);
});

test('lock_다른컴퓨터의잠금_번호로죽었다고보지않음', { timeout: 5000 }, async () => {
  // Given: 이 컴퓨터에는 없는 프로세스 번호지만 다른 컴퓨터가 남긴 잠금
  const path = lockPath();
  await withRunLock(async () => {}, { path });
  writeFileSync(path, owner(spawnSync(process.execPath, ['-e', '']).pid, 'other-host'));
  let waited = false;

  // When: 갱신이 멈춘 뒤에야 이어받는다
  await withRunLock(async () => {}, { path, pollMs: 5, stalePolls: 5, onWait: () => { waited = true; } });

  // Then
  assert.equal(waited, true);
});
