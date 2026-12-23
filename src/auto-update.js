/**
 * 매일 00:00 자동 업데이트. auto sync처럼 OS 스케줄러에 등록하고, 예약이 auto-update 명령을 실행해 새 버전을 설치한다.
 * 등록과 삭제는 대시보드를 열 때 설정(autoUpdate)을 보고 한다.
 * lib/가 아닌 이유는 auth.js에 의존해 순수 로직 계층 규약에 맞지 않기 때문이다.
 */
import { loadConfig, saveConfig } from './auth.js';
import { CLI_VERSION } from './sync.js';
import {
  installHook, isSchedulerRunning, probeHookRegistration, uninstallHook, UPDATE_JOB, wrapperState, writeWrapper,
} from './scheduler.js';
import { checkLatestVersion, getUpdateInfo, isUpdateNotifierDisabled } from './lib/update-check.js';
import { runUpdate, updateBlocker } from './lib/updater.js';
import { withRunLock } from './lib/run-lock.js';

const CHECK_RETRIES = 10;

/** 자동 업데이트가 켜져 있는지. 고른 적이 없으면 켜짐이다. */
export function isAutoUpdateOn(cfg) {
  return cfg.autoUpdate !== 'off';
}

/**
 * npm latest가 지금 버전과 다르면 설치한다. 배포를 되돌려 latest가 낮아졌으면 낮은 버전으로 내려간다.
 * 의존성은 전부 기본값으로 실제 구현이 배선돼 있다. 테스트만 대체한다.
 * @param {object} [deps]
 * @param {Function} [deps.readConfig] config 읽기
 * @param {Function} [deps.writeConfig] config 저장
 * @param {string} [deps.version] 지금 설치본의 버전
 * @param {Function} [deps.checkLatest] 최신 버전 조회
 * @param {Function} [deps.install] 설치 실행
 * @param {Function} [deps.log] 한 줄 출력. 예약 실행에서는 update.log에 남는다
 * @param {object} [deps.env] 환경 변수
 * @param {number} [deps.retryMs] 조회에 실패했을 때 다시 조회하기까지 기다리는 시간(ms)
 * @param {Function} [deps.exclusive] sync와 겹치지 않게 실행하는 함수
 */
export async function runAutoUpdate({
  readConfig = loadConfig,
  writeConfig = saveConfig,
  version = CLI_VERSION,
  checkLatest = checkLatestVersion,
  install = runUpdate,
  log = console.log,
  env = process.env,
  retryMs = 30_000,
  exclusive = withRunLock,
} = {}) {
  const cfg = readConfig();
  // 읽기에 실패한 config는 빈 객체로 온다. 사용자가 껐는지 알 수 없으므로 설치하지 않는다
  if (!cfg.token || !isAutoUpdateOn(cfg)) return log('Auto-update is off or your settings could not be read.');
  if (version.includes('-')) return log(`Auto-update skipped: v${version} is a pre-release.`); // 프리릴리스를 고른 사용자는 직접 업데이트한다

  if (isUpdateNotifierDisabled(env)) return log('Auto-update skipped: TOKENPHAGE_NO_UPDATE_NOTIFIER or TOKENPHAGE_API is set.');

  // 자는 동안 놓친 예약은 깨어난 직후 실행돼 아직 네트워크가 없을 수 있다. 그날을 건너뛰지 않게 5분 동안 다시 조회한다
  let latest = await checkLatest();
  for (let i = 0; !latest && i < CHECK_RETRIES; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, retryMs));
    latest = await checkLatest();
  }
  if (!latest) return log('Could not check the latest version.');
  if (!getUpdateInfo(version, latest).hasUpdate) return log(`Already up to date (v${version}).`);

  await exclusive(async () => {
    if (!isAutoUpdateOn(readConfig())) return log('Auto-update was turned off while waiting.');
    const { nodeMismatch } = await install(latest);

    // 설치하는 동안 사용자가 바꾼 설정을 되돌리지 않게 다시 읽는다
    const { updateNodeMismatch: previous, ...rest } = readConfig();
    if (!rest.token) return;
    if (nodeMismatch) writeConfig({ ...rest, updateNodeMismatch: { version: latest, ...nodeMismatch } });
    else if (previous) writeConfig(rest);
  });
}

/**
 * 자동 업데이트 설정에 맞춰 00:00 예약을 등록하거나 지우고, 예약이 지금 실행 중인 설치본을 가리키게 한다.
 * 예약이 부른 프로세스에서 부르지 않는다. macOS에서는 등록이 기존 예약부터 내리므로 자기 자신이 종료된다.
 * @param {object} [deps]
 * @param {Function} [deps.readConfig] config 읽기
 * @param {string} [deps.version] 지금 설치본의 버전
 * @param {object} [deps.env] 환경 변수
 * @param {string} [deps.platform] OS 이름
 * @param {Function} [deps.probe] 예약 등록 여부 조회
 * @param {Function} [deps.wrapper] 예약이 실행하는 래퍼 파일의 상태 조회
 * @param {Function} [deps.refresh] 래퍼 파일만 다시 쓰기
 * @param {Function} [deps.schedulerRunning] OS 스케줄러가 돌고 있는지 조회
 * @param {Function} [deps.blocker] 설치할 수 없는 이유 조회
 * @param {Function} [deps.install] 예약 등록
 * @param {Function} [deps.uninstall] 예약 제거
 * @returns {Promise<{state: 'on'|'off'|'unverified'|'failed'|'no-cron'|'env'|'prerelease'|'not-global'|'sudo', detail?: string}>}
 */
export async function reconcileUpdateSchedule({
  readConfig = loadConfig,
  version = CLI_VERSION,
  env = process.env,
  platform = process.platform,
  probe = () => probeHookRegistration({ job: UPDATE_JOB }),
  blocker = updateBlocker,
  install = () => installHook(UPDATE_JOB),
  uninstall = () => uninstallHook(UPDATE_JOB),
  wrapper = () => wrapperState(UPDATE_JOB),
  refresh = () => writeWrapper(UPDATE_JOB),
  schedulerRunning = isSchedulerRunning,
} = {}) {
  const cfg = readConfig();
  if (!cfg.token) return { state: 'unverified' }; // 읽기 실패. 사용자가 껐는지 알 수 없다

  const registration = probe();
  const registered = registration === 'registered';
  if (!isAutoUpdateOn(cfg)) {
    if (registered) {
      try { await uninstall(); } catch { /* 예약이 남아도 runAutoUpdate가 설정을 보고 설치하지 않는다 */ }
    }
    return { state: 'off' };
  }

  if (version.includes('-')) return { state: 'prerelease' };
  // Windows 예약은 사용자 환경 변수를 받는다. macOS·Linux에 이미 등록된 예약에는 셸의 값이 전달되지 않는다
  if (isUpdateNotifierDisabled(env) && (!registered || platform === 'win32')) return { state: 'env' };

  const target = wrapper();
  // npx·개발 실행의 경로로 예약하지 않는다. Windows는 npm을 실행해 확인하므로 이미 맞게 등록돼 있으면 생략한다
  const blocked = platform === 'win32' && registered && target === 'current' ? null : blocker();
  if (blocked) return { state: blocked };

  try {
    // 등록 여부를 모를 때는 등록한 흔적(래퍼)이 없을 때만 등록한다. 다시 등록하면 살아 있는 예약을 내릴 수 있다
    if (registration === 'missing' || (registration === 'unknown' && target === 'missing')) await install();
    else {
      if (target !== 'current') refresh(); // Node.js를 올려 설치 폴더가 바뀌면 예약이 옛 설치본만 업데이트한다
      if (!registered) return { state: 'unverified' };
    }
    return { state: schedulerRunning() ? 'on' : 'no-cron' };
  } catch (err) {
    return { state: 'failed', detail: err.message.split('\n')[0] };
  }
}
