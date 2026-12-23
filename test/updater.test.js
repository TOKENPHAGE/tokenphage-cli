import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, chmodSync, symlinkSync, existsSync, realpathSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { runUpdate, updateBlocker } from '../src/lib/updater.js';

// 테스트 목록 — 실제 npm 대신 PATH의 가짜 npm과 임시 전역 폴더로 runUpdate를 돌린다
// 1. update_전역폴더쓰기불가_npm실행없이sudo안내   (실패 입력: #33 재현)
// 2. update_전역폴더쓰기가능_npm설치후updated       (성공: 자동 설치 유지)
// 3. update_전역설치아님_npm실행없이수동안내         (경계: 전역 아님 판정 유지)
// 4. update_PATH에npm없음_node폴더의npm으로설치       (성공: nvm처럼 npm이 node 옆에만 있는 야간 실행)
// 5. update_npm이끝나지않음_SIGTERM으로끝내고시간초과안내 (실패 입력: 멈춘 npm. SIGKILL이면 npm이 설치를 되돌리지 못함)
// 6. update_PATH의npm이다른전역폴더_실행중인설치본에설치 (경계: launchd PATH의 npm이 다른 prefix를 답함)
// 7. update_npm없음_안내후타이머가남지않음           (실패 입력: 남은 타이머는 할 일이 끝난 자동 업데이트를 제한 시간까지 붙잡음)
// 8. update_npm설정_node불일치와멈춘연결을npm이거부    (npm 설정 이름과 값: 틀리면 npm이 조용히 무시함)
// 9. blocker_설치가능전역아님쓰기불가_이유구분          (자동 업데이트와 수동 메뉴가 함께 쓰는 판정)
// 10. update_node버전불일치_필요한버전안내하고수동명령없음 (실패 입력: 수동 명령은 엔진 검사 없이 설치해 CLI가 켜지지 않게 된다)
// 11. update_PATH에다른npm이먼저있음_실행중인node옆의npm사용 (경계: 다른 node로 검사하면 사용자의 node에서 못 도는 버전이 설치된다)

const SKIP_WIN = process.platform === 'win32' ? 'Windows는 sh 가짜 npm을 실행할 수 없다' : false;
const SKIP_ROOT = process.getuid?.() === 0 ? 'root는 쓰기 권한 검사를 항상 통과한다' : false;

const cleanupDirs = [];
after(() => { for (const d of cleanupDirs) rmSync(d, { recursive: true, force: true }); });

/** npm 전역 설치 모양(<root>/tokenphage, <base>/bin의 bin 링크)과 `root -g`·`install -g`에만 답하는 가짜 npm을 만든다. */
function fakeGlobalInstall() {
  const base = mkdtempSync(join(tmpdir(), 'tp-updater-'));
  cleanupDirs.push(base);
  const root = join(base, 'lib', 'node_modules');
  const entry = join(root, 'tokenphage', 'src', 'index.js');
  const bin = join(base, 'bin');
  const marker = join(base, 'npm-install-ran');
  mkdirSync(join(root, 'tokenphage', 'src'), { recursive: true });
  writeFileSync(entry, '');
  mkdirSync(bin);
  symlinkSync(entry, join(bin, 'tokenphage'));
  // PATH가 bin 하나뿐이라 sh 내장 명령만 쓴다
  writeFileSync(join(bin, 'npm'), [
    '#!/bin/sh',
    'case "$*" in',
    `  'root -g') echo '${root}' ;;`,
    `  'install -g tokenphage@9.9.9') : > '${marker}' ;;`,
    '  *) exit 1 ;;',
    'esac',
  ].join('\n') + '\n', { mode: 0o755 });
  return { base, root, bin, marker, script: join(bin, 'tokenphage') };
}

/**
 * PATH·argv[1]·console.log를 바꿔 runUpdate를 부르고 결과와 출력을 돌려준다.
 * options는 runUpdate의 주입값이다. execPath 기본값도 bin으로 돌려 node 옆의 실제 npm을 찾을 수 없게 한다.
 */
async function runWith(bin, script, options) {
  const saved = { path: process.env.PATH, argv1: process.argv[1], log: console.log };
  const lines = [];
  process.env.PATH = bin; // 실제 npm을 찾을 수 없게 한다
  process.argv[1] = script;
  console.log = (...args) => lines.push(args.join(' '));
  try {
    return { result: await runUpdate('9.9.9', { execPath: join(bin, 'node'), ...options }), out: lines.join('\n') };
  } finally {
    process.env.PATH = saved.path;
    process.argv[1] = saved.argv1;
    console.log = saved.log;
  }
}

/** 새 임시 폴더에 body를 실행하는 가짜 npm을 만들고 그 폴더를 돌려준다. body가 없으면 빈 폴더다. */
function npmDir(body) {
  const dir = mkdtempSync(join(tmpdir(), 'tp-npm-'));
  cleanupDirs.push(dir);
  if (body) writeFileSync(join(dir, 'npm'), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  return dir;
}

/** argv[1]을 바꿔 막힌 이유를 묻는다. */
function blockerOf(script) {
  const saved = process.argv[1];
  process.argv[1] = script;
  try { return updateBlocker(); }
  finally { process.argv[1] = saved; }
}

test('update_전역폴더쓰기불가_npm실행없이sudo안내', { skip: SKIP_WIN || SKIP_ROOT }, async (t) => {
  // Given: sudo로 설치해 현재 계정이 쓸 수 없는 전역 폴더
  const g = fakeGlobalInstall();
  chmodSync(g.root, 0o555);
  t.after(() => chmodSync(g.root, 0o755)); // 단언이 실패해도 되돌려야 임시 폴더를 지울 수 있다

  // When
  const { result, out } = await runWith(g.bin, g.script);

  // Then
  assert.deepEqual(result, { updated: false }); // 수정 전에는 npm을 실행해 updated true
  assert.ok(out.includes('sudo npm install -g tokenphage@latest'), out); // 사용자가 그대로 복사해 실행하는 명령
  assert.equal(existsSync(g.marker), false); // 같은 계정으로 실패할 npm install은 돌리지 않는다
});

test('update_전역폴더쓰기가능_npm설치후updated', { skip: SKIP_WIN }, async () => {
  // Given: 사용자 소유 전역 폴더, 실행 경로는 npm이 만드는 bin 링크
  const g = fakeGlobalInstall();

  // When
  const { result, out } = await runWith(g.bin, g.script);

  // Then
  assert.deepEqual(result, { updated: true });
  assert.equal(existsSync(g.marker), true); // 가짜 npm이 install -g tokenphage@9.9.9 인자로 불렸다
  assert.ok(!out.includes('sudo'), out);
});

test('update_전역설치아님_npm실행없이수동안내', { skip: SKIP_WIN }, async () => {
  // Given: npx·git clone처럼 전역 폴더 밖에서 실행
  const g = fakeGlobalInstall();
  const outside = join(g.base, 'elsewhere.js');
  writeFileSync(outside, '');

  // When
  const { result, out } = await runWith(g.bin, outside);

  // Then
  assert.deepEqual(result, { updated: false });
  assert.equal(existsSync(g.marker), false); // 전역이 아니면 npm i -g를 돌리지 않는다
  assert.ok(out.includes('npm install -g tokenphage@latest'), out);
  assert.ok(!out.includes('sudo'), out);
});

test('update_PATH에npm없음_node폴더의npm으로설치', { skip: SKIP_WIN }, async () => {
  // Given: PATH에는 npm이 없고 실행 중인 node와 같은 폴더에만 있다
  const g = fakeGlobalInstall();

  // When
  const { result } = await runWith(npmDir(), g.script, { execPath: join(g.bin, 'node') });

  // Then
  assert.deepEqual(result, { updated: true });
  assert.equal(existsSync(g.marker), true); // 가짜 npm은 install -g tokenphage@9.9.9에만 표시를 남긴다
});

test('update_npm이끝나지않음_SIGTERM으로끝내고시간초과안내', { skip: SKIP_WIN, timeout: 10_000 }, async () => {
  // Given: SIGTERM을 받으면 되돌린 표시를 남기고 끝나는 npm. 제한 시간이 깨져도 스스로 끝나 테스트 실행을 붙잡지 않는다
  const g = fakeGlobalInstall();
  const rolledBack = join(g.base, 'npm-rolled-back');
  const hanging = npmDir(`trap ": > '${rolledBack}'; exit 1" TERM\n/bin/sleep 5 >/dev/null 2>&1 &\nwait`);

  // When
  const { result, out } = await runWith(hanging, g.script, { timeoutMs: 1000 });

  // Then
  assert.deepEqual(result, { updated: false });
  assert.ok(out.includes('Update timed out.'), out);
  assert.equal(existsSync(rolledBack), true);
});

test('update_PATH의npm이다른전역폴더_실행중인설치본에설치', { skip: SKIP_WIN }, async () => {
  // Given: PATH의 npm은 다른 전역 폴더를 쓰고, 받은 prefix를 파일로 남긴다
  const g = fakeGlobalInstall();
  const seen = join(g.base, 'seen-prefix');
  const other = npmDir(`[ "$1" = root ] && echo /somewhere/else && exit 0\necho "$npm_config_prefix" > '${seen}'`);

  // When
  const { result } = await runWith(other, g.script);

  // Then: npm 기본 폴더가 아니라 지금 실행 중인 설치본의 prefix로 설치한다
  assert.deepEqual(result, { updated: true });
  assert.equal(readFileSync(seen, 'utf8').trim(), realpathSync(g.base));
});

test('update_npm설정_node불일치와멈춘연결을npm이거부', { skip: SKIP_WIN }, async () => {
  // Given: 받은 설정을 파일로 남기는 npm
  const g = fakeGlobalInstall();
  const seen = join(g.base, 'seen-config');
  const npm = npmDir(`echo "$npm_config_engine_strict $npm_config_fetch_timeout" > '${seen}'`);

  // When
  await runWith(npm, g.script);

  // Then: engine-strict가 없으면 지금 node에서 못 도는 버전도 경고만 하고 설치된다
  assert.equal(readFileSync(seen, 'utf8').trim(), 'true 60000');
});

test('update_npm없음_안내후타이머가남지않음', { skip: SKIP_WIN }, async () => {
  // Given: PATH에도 node 폴더에도 npm이 없다
  const g = fakeGlobalInstall();
  const timers = () => process.getActiveResourcesInfo().filter((name) => name === 'Timeout').length;
  const before = timers();

  // When
  const { result, out } = await runWith(npmDir(), g.script, { timeoutMs: 2000 });

  // Then
  assert.deepEqual(result, { updated: false });
  assert.ok(out.includes('npm was not found'), out);
  assert.equal(timers(), before);
});

test('blocker_설치가능전역아님쓰기불가_이유구분', { skip: SKIP_WIN || SKIP_ROOT }, (t) => {
  // Given: 전역 설치본과, 같은 폴더 모양이지만 bin 링크가 없는 설치본
  const g = fakeGlobalInstall();
  const unlinked = fakeGlobalInstall();
  rmSync(unlinked.script);

  // When / Then
  assert.equal(blockerOf(g.script), null);
  assert.equal(blockerOf(join(unlinked.root, 'tokenphage', 'src', 'index.js')), 'not-global');

  // Given: 같은 전역 설치본인데 쓰기 권한이 없다
  chmodSync(g.root, 0o555);
  t.after(() => chmodSync(g.root, 0o755)); // 되돌려야 임시 폴더를 지울 수 있다

  // When / Then
  assert.equal(blockerOf(g.script), 'sudo');
});

test('update_node버전불일치_필요한버전안내하고수동명령없음', { skip: SKIP_WIN }, async () => {
  // Given: npm 10·11이 engine-strict에서 실제로 내는 출력. Actual의 키 순서는 둘이 다르다
  for (const actual of ['{"npm":"10.9.8","node":"v22.17.1"}', '{"node":"v22.17.1","npm":"11.12.1"}']) {
    const g = fakeGlobalInstall();
    const npm = npmDir([
      "echo 'npm error code EBADENGINE' >&2",
      "echo 'npm error notsup Not compatible with your version of node/npm: tokenphage@9.9.9' >&2",
      `echo 'npm error notsup Required: {"node":"^24.1.0 || >=25.6.0"}' >&2`,
      `echo 'npm error notsup Actual:   ${actual}' >&2`,
      'exit 1',
    ].join('\n'));

    // When
    const { result, out } = await runWith(npm, g.script);

    // Then
    assert.deepEqual(result, { updated: false, nodeMismatch: { required: '^24.1.0 || >=25.6.0', actual: 'v22.17.1' } });
    assert.ok(out.includes('^24.1.0 || >=25.6.0') && out.includes('v22.17.1'), out);
    assert.ok(!out.includes('npm install -g'), out);
  }
});

test('update_PATH에다른npm이먼저있음_실행중인node옆의npm사용', { skip: SKIP_WIN }, async () => {
  // Given: 실행 중인 node 옆에 npm이 있고, PATH에는 다른 node의 npm이 잡힌다
  const g = fakeGlobalInstall();
  const wrong = join(g.base, 'wrong-npm-ran');

  // When
  const { result } = await runWith(npmDir(`: > '${wrong}'`), g.script, { execPath: join(g.bin, 'node') });

  // Then
  assert.deepEqual(result, { updated: true });
  assert.equal(existsSync(g.marker), true);
  assert.equal(existsSync(wrong), false);
});
