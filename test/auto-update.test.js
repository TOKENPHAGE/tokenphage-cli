import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { runAutoUpdate, reconcileUpdateSchedule } from '../src/auto-update.js';

// 테스트 목록 — config·레지스트리·npm·OS 스케줄러를 전부 대역으로 넣는다(실제 설정·설치본·예약을 건드리지 않음)
// [runAutoUpdate] 00:00 예약이 부르는 본체
//  1. auto_설정없음_설치                             (정책: 기본 켜짐)
//  2. auto_off토큰없음프리릴리스_조회설치없음        (경계: 토큰이 없으면 껐는지 알 수 없다)
//  3. auto_조회실패나같은버전_설치없음               (실패 입력·경계)
//  4. auto_latest가더낮음_낮은버전설치               (정책: 배포를 되돌리면 사용자도 따라 내려간다)
//  5. auto_node불일치_config에기록                   (실패 입력: 대시보드가 이 값을 보여준다)
//  6. auto_설치중바뀐설정_보존                       (경계: 설치하는 동안 사용자가 자동 업데이트를 끔)
//  7. auto_설치뒤토큰없음_쓰기없음                   (경계: 읽기 실패가 토큰을 지우지 않음)
//  8. auto_node문제해결_옛기록제거                   (성공)
//  9. auto_깨어난직후조회실패_다시조회해설치         (경계: 놓친 예약은 네트워크가 연결되기 전에 실행될 수 있음)
// 10. auto_환경변수_조회없이끝                       (경계: 조회가 늘 실패하므로 기다리지 않음)
// 11. auto_조회는잠금밖_설치는잠금안                 (경계: 네트워크를 기다리는 동안 sync를 막지 않음)
//     auto_기다리는동안끔_설치없음                   (경계: 조회 재시도나 sync를 기다리는 동안 사용자가 끔)
// [reconcileUpdateSchedule] 대시보드 진입과 켜기/끄기 뒤에 예약을 설정에 맞춘다
// 12. schedule_켜짐미등록_등록                       (성공)
// 13. schedule_등록됨확인불가_재등록없음             (경계: 살아 있는 예약을 내리지 않음)
// 14. schedule_끔_등록된예약만제거                   (성공·경계)
// 15. schedule_끔인데제거실패_꺼짐                   (실패 입력: 예약이 남아도 본체가 설치하지 않음)
// 16. schedule_설치불가환경변수프리릴리스_등록없이이유 (경계: npx·개발 실행이 실제 예약을 만들지 않음)
// 17. schedule_등록실패_첫줄만이유로                 (실패 입력)
// 18. schedule_토큰없음_아무것도안함                 (경계)
// 19. schedule_다른설치본을가리킴_래퍼만다시씀       (경계: nvm으로 Node를 올리면 설치 폴더가 바뀜)
// 20. schedule_등록된뒤설치불가_이유                 (경계: sudo로 다시 설치함)
// 21. schedule_확인불가인데등록한적없음_등록시도     (실패 입력: crontab이 없는 Linux에 설치 안내가 나옴)
// 22. schedule_windows등록됨_환경변수만막음          (경계: 예약이 사용자 환경 변수를 받음)
// 23. schedule_cron멈춤_초록아님                     (경계)
// 24. schedule_crontab읽기실패_매번이유             (실패 입력: 실패한 등록을 등록한 흔적으로 보지 않음)
// 25. schedule_실제배선_sync예약은그대로             (성공: 가짜 launchctl·crontab으로 등록·이동·제거)

const CONFIG = { token: 'a.b.c', deviceId: 'device-1' };

/** 메모리 config와 호출 기록을 갖춘 runAutoUpdate 대역. overrides로 필요한 것만 바꾼다. */
function harness(config = CONFIG, overrides = {}) {
  const h = { config, calls: [], installed: [], logs: [] };
  h.deps = {
    readConfig: () => ({ ...h.config }),
    writeConfig: (cfg) => { h.calls.push('write'); h.config = cfg; },
    version: '2026.12.4',
    checkLatest: async () => { h.calls.push('check'); return '2026.12.5'; },
    install: async (version) => { h.calls.push('install'); h.installed.push(version); return { updated: true }; },
    log: (line) => h.logs.push(line),
    env: {},
    retryMs: 1,
    exclusive: (fn) => fn(),
    ...overrides,
  };
  return h;
}

test('auto_설정없음_설치', async () => {
  // Given: autoUpdate를 고른 적 없는 사용자
  const h = harness();

  // When
  await runAutoUpdate(h.deps);

  // Then: 조회한 그 버전을 설치하고 config는 건드리지 않는다
  assert.deepEqual(h.installed, ['2026.12.5']);
  assert.deepEqual(h.calls, ['check', 'install']);
});

test('auto_off토큰없음프리릴리스_조회설치없음', async () => {
  const cases = [
    [{ ...CONFIG, autoUpdate: 'off' }, {}],
    [{}, {}], // loadConfig는 읽기에 실패해도 빈 객체를 돌려준다
    [CONFIG, { version: '2026.12.4-BETA' }],
  ];
  for (const [config, overrides] of cases) {
    // Given
    const h = harness(config, overrides);

    // When
    await runAutoUpdate(h.deps);

    // Then
    assert.deepEqual(h.calls, [], JSON.stringify([config, overrides]));
  }
});

test('auto_조회실패나같은버전_설치없음', async () => {
  for (const latest of [null, '2026.12.4']) {
    // Given
    const h = harness(CONFIG, { checkLatest: async () => latest });

    // When
    await runAutoUpdate(h.deps);

    // Then
    assert.deepEqual(h.calls, [], String(latest));
    assert.equal(h.logs.length, 1); // 예약 실행의 로그에 이유를 남긴다
  }
});

test('auto_latest가더낮음_낮은버전설치', async () => {
  // Given: 2026.12.4에 문제가 있어 npm latest를 2026.12.3으로 되돌렸다
  const h = harness(CONFIG, { checkLatest: async () => '2026.12.3' });

  // When
  await runAutoUpdate(h.deps);

  // Then
  assert.deepEqual(h.installed, ['2026.12.3']);
});

test('auto_node불일치_config에기록', async () => {
  // Given: 새 버전이 지금 node를 지원하지 않는다
  const nodeMismatch = { required: '>=24', actual: 'v22.17.1' };
  const h = harness(CONFIG, { install: async () => ({ updated: false, nodeMismatch }) });

  // When
  await runAutoUpdate(h.deps);

  // Then
  assert.deepEqual(h.config, { ...CONFIG, updateNodeMismatch: { version: '2026.12.5', required: '>=24', actual: 'v22.17.1' } });
});

test('auto_설치중바뀐설정_보존', async () => {
  // Given
  const h = harness();
  h.deps.install = async () => {
    h.config = { ...h.config, autoUpdate: 'off' };
    return { updated: false, nodeMismatch: { required: '>=24', actual: 'v22.17.1' } };
  };

  // When
  await runAutoUpdate(h.deps);

  // Then
  assert.equal(h.config.autoUpdate, 'off');
});

test('auto_설치뒤토큰없음_쓰기없음', async () => {
  // Given: 첫 읽기는 성공하고 기록 직전 읽기는 실패해 빈 객체가 온다
  const reads = [CONFIG, CONFIG, {}];
  const h = harness(CONFIG, {
    readConfig: () => reads.shift(),
    install: async () => ({ updated: false, nodeMismatch: { required: '>=24', actual: 'v22.17.1' } }),
  });

  // When
  await runAutoUpdate(h.deps);

  // Then
  assert.equal(h.calls.includes('write'), false);
});

test('auto_node문제해결_옛기록제거', async () => {
  // Given: 지난번에는 node 때문에 설치하지 못했다
  const h = harness({ ...CONFIG, updateNodeMismatch: { version: '2026.12.5', required: '>=24', actual: 'v22.17.1' } });

  // When: 이번에는 설치된다
  await runAutoUpdate(h.deps);

  // Then
  assert.deepEqual(h.config, CONFIG);
});

test('auto_깨어난직후조회실패_다시조회해설치', async () => {
  // Given: 세 번째 조회부터 네트워크가 된다
  const answers = [null, null, '2026.12.5'];
  const h = harness(CONFIG, { checkLatest: async () => answers.shift() });

  // When
  await runAutoUpdate(h.deps);

  // Then
  assert.deepEqual(h.installed, ['2026.12.5']);
});

test('auto_환경변수_조회없이끝', async () => {
  // Given
  const h = harness(CONFIG, { env: { TOKENPHAGE_NO_UPDATE_NOTIFIER: '1' } });

  // When
  await runAutoUpdate(h.deps);

  // Then
  assert.deepEqual(h.calls, []);
});

test('auto_조회는잠금밖_설치는잠금안', async () => {
  // Given
  const h = harness();
  h.deps.exclusive = async (fn) => { h.calls.push('lock'); await fn(); h.calls.push('unlock'); };

  // When
  await runAutoUpdate(h.deps);

  // Then
  assert.deepEqual(h.calls, ['check', 'lock', 'install', 'unlock']);
});

test('auto_기다리는동안끔_설치없음', async () => {
  // Given: 잠금을 기다리는 동안 대시보드에서 껐다
  const h = harness();
  h.deps.exclusive = async (fn) => { h.config = { ...h.config, autoUpdate: 'off' }; await fn(); };

  // When
  await runAutoUpdate(h.deps);

  // Then
  assert.deepEqual(h.installed, []);
});

/** 예약 대역. 등록·제거·래퍼 다시 쓰기 횟수를 센다. */
function scheduleDeps({ config = CONFIG, probe = 'missing', ...overrides } = {}) {
  const seen = { install: 0, uninstall: 0, refresh: 0 };
  const deps = {
    readConfig: () => ({ ...config }),
    version: '2026.12.4',
    env: {},
    platform: 'darwin',
    probe: () => probe,
    wrapper: () => (probe === 'missing' ? 'missing' : 'current'),
    refresh: () => { seen.refresh += 1; },
    schedulerRunning: () => true,
    blocker: () => null,
    install: async () => { seen.install += 1; },
    uninstall: async () => { seen.uninstall += 1; },
    ...overrides,
  };
  return { deps, seen };
}

test('schedule_켜짐미등록_등록', async () => {
  // Given: autoUpdate를 고른 적 없는 사용자
  const { deps, seen } = scheduleDeps();

  // When / Then
  assert.deepEqual(await reconcileUpdateSchedule(deps), { state: 'on' });
  assert.deepEqual(seen, { install: 1, uninstall: 0, refresh: 0 });
});

test('schedule_등록됨확인불가_재등록없음', async () => {
  for (const [probe, state] of [['registered', 'on'], ['unknown', 'unverified']]) {
    // Given
    const { deps, seen } = scheduleDeps({ probe });

    // When / Then
    assert.deepEqual(await reconcileUpdateSchedule(deps), { state });
    assert.deepEqual(seen, { install: 0, uninstall: 0, refresh: 0 }, probe);
  }
});

test('schedule_끔_등록된예약만제거', async () => {
  for (const [probe, removed] of [['registered', 1], ['missing', 0], ['unknown', 0]]) {
    // Given
    const { deps, seen } = scheduleDeps({ config: { ...CONFIG, autoUpdate: 'off' }, probe });

    // When / Then
    assert.deepEqual(await reconcileUpdateSchedule(deps), { state: 'off' });
    assert.deepEqual(seen, { install: 0, uninstall: removed, refresh: 0 }, probe);
  }
});

test('schedule_끔인데제거실패_꺼짐', async () => {
  // Given
  const { deps } = scheduleDeps({
    config: { ...CONFIG, autoUpdate: 'off' },
    probe: 'registered',
    uninstall: async () => { throw new Error('denied'); },
  });

  // When / Then
  assert.deepEqual(await reconcileUpdateSchedule(deps), { state: 'off' });
});

test('schedule_설치불가환경변수프리릴리스_등록없이이유', async () => {
  const cases = [
    [{ blocker: () => 'not-global' }, 'not-global'],
    [{ blocker: () => 'sudo' }, 'sudo'],
    [{ env: { TOKENPHAGE_API: 'http://localhost:8080' } }, 'env'],
    [{ env: { TOKENPHAGE_NO_UPDATE_NOTIFIER: '1' } }, 'env'],
    [{ version: '2026.12.4-BETA' }, 'prerelease'],
  ];
  for (const [overrides, state] of cases) {
    // Given
    const { deps, seen } = scheduleDeps(overrides);

    // When / Then
    assert.deepEqual(await reconcileUpdateSchedule(deps), { state });
    assert.equal(seen.install, 0, state);
  }
});

test('schedule_등록실패_첫줄만이유로', async () => {
  // Given: 스케줄러 에러는 해결 방법까지 여러 줄로 온다
  const { deps } = scheduleDeps({ install: async () => { throw new Error('crontab not found\n  sudo apt install cron'); } });

  // When / Then: 대시보드의 상태 줄은 한 줄이다
  assert.deepEqual(await reconcileUpdateSchedule(deps), { state: 'failed', detail: 'crontab not found' });
});

test('schedule_토큰없음_아무것도안함', async () => {
  // Given: loadConfig는 읽기에 실패해도 빈 객체를 돌려준다. 사용자가 껐는지 알 수 없다
  const { deps, seen } = scheduleDeps({ config: {} });

  // When / Then
  assert.deepEqual(await reconcileUpdateSchedule(deps), { state: 'unverified' });
  assert.deepEqual(seen, { install: 0, uninstall: 0, refresh: 0 });
});

test('schedule_다른설치본을가리킴_래퍼만다시씀', async () => {
  for (const wrapper of ['stale', 'missing']) {
    // Given
    const { deps, seen } = scheduleDeps({ probe: 'registered', wrapper: () => wrapper });

    // When / Then: 다시 등록하면 실행 중인 업데이트를 끊을 수 있다
    assert.deepEqual(await reconcileUpdateSchedule(deps), { state: 'on' });
    assert.deepEqual(seen, { install: 0, uninstall: 0, refresh: 1 }, wrapper);
  }
});

test('schedule_등록된뒤설치불가_이유', async () => {
  for (const blocked of ['sudo', 'not-global']) {
    // Given
    const { deps, seen } = scheduleDeps({ probe: 'registered', wrapper: () => 'stale', blocker: () => blocked });

    // When / Then: npx·개발 실행이 전역 설치본의 예약을 자기 경로로 바꾸지 않는다
    assert.deepEqual(await reconcileUpdateSchedule(deps), { state: blocked });
    assert.equal(seen.refresh, 0, blocked);
  }
});

test('schedule_확인불가인데등록한적없음_등록시도', async () => {
  // Given
  const { deps } = scheduleDeps({
    probe: 'unknown',
    wrapper: () => 'missing',
    install: async () => { throw new Error('crontab not found'); },
  });

  // When / Then
  assert.deepEqual(await reconcileUpdateSchedule(deps), { state: 'failed', detail: 'crontab not found' });
});

test('schedule_windows등록됨_환경변수만막음', async () => {
  // Given
  const env = { TOKENPHAGE_NO_UPDATE_NOTIFIER: '1' };
  const { deps } = scheduleDeps({ probe: 'registered', env });

  // When / Then
  assert.deepEqual(await reconcileUpdateSchedule({ ...deps, platform: 'win32' }), { state: 'env' });
  assert.deepEqual(await reconcileUpdateSchedule(deps), { state: 'on' });

  // Given / When / Then: 설치 가능 여부는 npm을 실행해 확인하므로 이미 맞게 등록돼 있으면 묻지 않는다
  const blocker = () => { throw new Error('npm을 실행하면 대시보드가 늦게 열린다'); };
  assert.deepEqual(await reconcileUpdateSchedule({ ...deps, env: {}, platform: 'win32', blocker }), { state: 'on' });
});

test('schedule_cron멈춤_초록아님', async () => {
  for (const probe of ['missing', 'registered']) {
    // Given
    const { deps } = scheduleDeps({ probe, schedulerRunning: () => false });

    // When / Then
    assert.deepEqual(await reconcileUpdateSchedule(deps), { state: 'no-cron' }, probe);
  }
});

const dirs = [];
after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

test('schedule_crontab읽기실패_매번이유', { skip: process.platform === 'win32' ? 'sh 대역을 실행할 수 없다' : false }, async (t) => {
  // Given: cron.deny로 막힌 사용자
  const base = mkdtempSync(join(tmpdir(), 'tp-cron-'));
  dirs.push(base);
  writeFileSync(join(base, 'crontab'), '#!/bin/sh\necho "you are not allowed to use this program" >&2\nexit 1\n', { mode: 0o755 });
  const saved = { HOME: process.env.HOME, PATH: process.env.PATH };
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  t.after(() => { Object.assign(process.env, saved); Object.defineProperty(process, 'platform', platform); });
  Object.defineProperty(process, 'platform', { ...platform, value: 'linux' });
  process.env.HOME = base;
  process.env.PATH = `${base}:/usr/bin:/bin`;
  const deps = { readConfig: () => CONFIG, version: '2026.12.4', env: {}, blocker: () => null };

  // When / Then
  for (const attempt of [1, 2]) assert.equal((await reconcileUpdateSchedule(deps)).state, 'failed', String(attempt));
});

test('schedule_실제배선_sync예약은그대로', { skip: process.platform === 'win32' ? 'sh 대역을 실행할 수 없다' : false }, async (t) => {
  // Given: 자동 sync가 등록된 임시 HOME과 가짜 launchctl·crontab
  const base = mkdtempSync(join(tmpdir(), 'tp-schedule-'));
  dirs.push(base);
  const fake = join(base, 'fake');
  const calls = join(base, 'calls.log');
  const crontab = join(base, 'crontab.txt');
  const registered = join(base, 'registered');
  const syncBlock = '# BEGIN dev.tokenphage.sync (managed by tokenphage-cli — do not edit)\n0 4 * * * x\n# END dev.tokenphage.sync\n';
  mkdirSync(fake);
  mkdirSync(join(base, '.tokenphage'));
  writeFileSync(calls, '');
  writeFileSync(crontab, syncBlock);
  writeFileSync(join(base, '.tokenphage', 'run-sync.sh'), 'sync wrapper');
  writeFileSync(join(fake, 'launchctl'), `#!/bin/sh
echo "$*" >> '${calls}'
case "$1" in
  print) [ -f '${registered}' ] || exit 113 ;;
  bootstrap) : > '${registered}' ;;
  bootout) /bin/rm -f '${registered}' ;;
esac
`);
  writeFileSync(join(fake, 'crontab'), `#!/bin/sh\nif [ "$1" = -l ]; then /bin/cat '${crontab}'; else /bin/cat > '${crontab}'; fi\n`);
  for (const name of ['launchctl', 'crontab']) chmodSync(join(fake, name), 0o755);

  const saved = { HOME: process.env.HOME, PATH: process.env.PATH, argv1: process.argv[1], log: console.log };
  t.after(() => {
    process.env.HOME = saved.HOME; process.env.PATH = saved.PATH;
    process.argv[1] = saved.argv1; console.log = saved.log;
  });
  process.env.HOME = base;
  // macOS에서는 실제 launchctl에 닿지 않게 가짜 폴더만 둔다. Linux는 sh와 pgrep이 필요하다
  process.env.PATH = process.platform === 'darwin' ? fake : `${fake}:/usr/bin:/bin`;
  console.log = () => {}; // cron 데몬이 없는 CI의 안내
  const [oldEntry, newEntry] = ['old.js', 'new.js'].map((name) => { const p = join(base, name); writeFileSync(p, ''); return p; });
  const wrapper = join(base, '.tokenphage', 'run-update.sh');
  const deps = { version: '2026.12.4', env: {}, blocker: () => null, schedulerRunning: () => true };
  const on = { ...deps, readConfig: () => CONFIG };
  const off = { ...deps, readConfig: () => ({ ...CONFIG, autoUpdate: 'off' }) };

  // When: 처음 등록
  process.argv[1] = oldEntry;
  assert.deepEqual(await reconcileUpdateSchedule(on), { state: 'on' });

  // Then
  assert.match(readFileSync(wrapper, 'utf8'), /old\.js'[\s\S]*"\$SCRIPT" auto-update\n$/);
  if (process.platform === 'linux') assert.match(readFileSync(crontab, 'utf8'), /^0 0 \* \* \* .*run-update\.sh/m);

  // When: 다른 폴더의 설치본에서 대시보드를 연다
  writeFileSync(calls, '');
  process.argv[1] = newEntry;
  assert.deepEqual(await reconcileUpdateSchedule(on), { state: 'on' });

  // Then: 예약은 두고 래퍼만 바꾼다
  assert.match(readFileSync(wrapper, 'utf8'), /new\.js'/);
  assert.doesNotMatch(readFileSync(calls, 'utf8'), /boot/);

  // When: 끈다
  assert.deepEqual(await reconcileUpdateSchedule(off), { state: 'off' });

  // Then: 업데이트 예약만 사라진다
  assert.equal(existsSync(wrapper), false);
  assert.equal(readFileSync(join(base, '.tokenphage', 'run-sync.sh'), 'utf8'), 'sync wrapper');
  assert.equal(readFileSync(crontab, 'utf8'), syncBlock);
  assert.doesNotMatch(readFileSync(calls, 'utf8'), /dev\.tokenphage\.sync/);
});
