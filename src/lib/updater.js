/**
 * 1-클릭 업데이트: 전역(npm i -g) 설치인지 감지해, 전역이면 최신버전을 설치하고,
 * 그 외(npx/로컬 의존성/git clone)면 정확한 수동 명령을, 전역 폴더에 쓸 권한이 없으면(sudo로 설치) sudo 명령을 안내한다.
 *
 * 현재 프로세스는 설치 직후에도 여전히 "구버전 코드"이므로(핫스왑 불가),
 * 성공하면 호출부(index.js)가 재실행을 안내하고 종료한다.
 */
import { spawn, execFileSync } from 'child_process';
import { realpathSync, accessSync, constants } from 'fs';
import { delimiter, dirname, join, resolve } from 'path';
import chalk from 'chalk';
import { accent } from '../gradient.js';
import { PACKAGE_NAME } from './update-check.js';

const isWin = process.platform === 'win32';
// Windows는 spawn('npm')이 ENOENT → npm.cmd를 쓴다. 또 최신 Node는 보안 패치(CVE-2024-27980) 이후
// .cmd 실행에 shell:true를 요구한다. 고정 리터럴이 아닌 인자는 버전뿐이고 checkLatestVersion이 형식을 확인한다.
const npmCmd = isWin ? 'npm.cmd' : 'npm';
const MANUAL_CMD = `npm install -g ${PACKAGE_NAME}@latest`;
const ROOT_TIMEOUT_MS = 10_000;            // npm이 멈춰도 대시보드가 함께 멈추지 않게 한다
const INSTALL_TIMEOUT_MS = 5 * 60 * 1000;
const NPM_CONFIG = {
  // 새 버전이 지금 node에서 돌지 않으면 파일을 건드리기 전에 실패한다. npm 기본값은 경고만 하고 설치한다
  npm_config_engine_strict: 'true',
  // 응답이 멈추면 npm이 스스로 설치를 되돌리고 끝난다. 내려받다 멈춘 npm은 SIGTERM을 받아도 끝나지 않는다
  npm_config_fetch_timeout: '60000',
};

/** Windows의 npm 전역 설치 루트(`npm root -g`)를 반환한다. 실패·시간 초과면 null. */
function globalRoot() {
  try {
    return execFileSync(npmCmd, ['root', '-g'], { encoding: 'utf8', shell: true, timeout: ROOT_TIMEOUT_MS }).trim();
  } catch {
    return null;
  }
}

/**
 * 현재 실행 중인 CLI가 전역 npm 설치면 전역 node_modules(realpath)를, 아니면 null을 반환한다.
 * macOS·Linux는 npm에 묻지 않고 스크립트 경로로 판정한다. 야간 실행의 PATH에 잡히는 npm이
 * 설치할 때 쓴 npm과 달라 다른 전역 폴더를 답할 수 있기 때문이다.
 */
function globalInstallRoot() {
  try {
    const script = realpathSync(process.argv[1]);
    if (isWin) {
      const root = globalRoot();
      if (!root) return null;
      const realRoot = realpathSync(root);
      return script.startsWith(realRoot) ? realRoot : null;
    }
    const root = resolve(script, '../../..'); // <prefix>/lib/node_modules/tokenphage/src/index.js
    const prefix = resolve(root, '../..');
    const expected = join(prefix, 'lib', 'node_modules', PACKAGE_NAME, 'src', 'index.js');
    return script === expected && realpathSync(join(prefix, 'bin', PACKAGE_NAME)) === script ? root : null;
  } catch {
    return null; // 불확실하면 전역 아님으로 간주 → 수동 안내(잘못된 npm i -g 방지)
  }
}

/** 현재 계정에 dir 쓰기 권한이 없어(EACCES) sudo가 필요한지. 읽기 전용 FS(EROFS) 등은 sudo로도 안 풀려 false. */
function needsSudo(dir) {
  try {
    accessSync(dir, constants.W_OK);
    return false;
  } catch (err) {
    return err.code === 'EACCES';
  }
}

/** 전역 설치 위치와 자동 설치가 막힌 이유(null이면 설치 가능)를 함께 구한다. */
function installTarget() {
  const root = globalInstallRoot();
  if (!root) return { root, blocked: 'not-global' };
  // 쓸 수 없는 전역 폴더면 npm은 EACCES로 실패하고 같은 명령의 재시도도 실패한다(Windows는 access가 ACL을 안 봐 제외).
  return { root, blocked: !isWin && needsSudo(root) ? 'sudo' : null };
}

/**
 * 지금 설치본을 자동으로 설치할 수 없는 이유를 반환한다.
 * @returns {null | 'not-global' | 'sudo'} null이면 설치 가능
 */
export function updateBlocker() {
  return installTarget().blocked;
}

/** 실행 중인 설치본의 전역 폴더에 안전하게 설치하도록 npm에 넘길 환경 변수를 만든다. */
function npmEnv(root, execPath) {
  const env = { ...process.env, ...NPM_CONFIG };
  if (isWin) return env; // 전역 폴더를 같은 npm에 물어봤고 야간 래퍼가 PATH에 node 폴더를 넣는다
  return {
    ...env,
    npm_config_prefix: resolve(root, '../..'),
    // npm도 지금 실행 중인 node로 돌린다. 다른 node로 지원 여부를 검사하면 이 node에서 못 도는 버전이 설치된다
    PATH: [dirname(execPath), process.env.PATH].filter(Boolean).join(delimiter),
  };
}

/** npm 에러 출력에서 node 버전 불일치(EBADENGINE)를 찾아 필요한 버전과 npm을 실행한 버전을 돌려준다. 아니면 undefined. */
function findNodeMismatch(stderr) {
  if (!stderr.includes('EBADENGINE')) return undefined;
  const nodeIn = (label) => stderr.match(new RegExp(`${label}:.*"node":"([^"]+)"`))?.[1];
  const required = nodeIn('Required');
  const actual = nodeIn('Actual');
  return required && actual ? { required, actual } : undefined;
}

/**
 * `npm install -g <pkg>@<version>`을 출력 스트리밍으로 실행한다. {ok, timedOut?, err?, nodeMismatch?} 반환.
 * `@latest`를 쓰지 않는 이유: 사용자의 npm이 다른 레지스트리를 보면 옛 버전을 다시 설치하고도 성공으로 끝난다.
 */
function npmInstallGlobal(version, env, timeoutMs) {
  return new Promise((resolve) => {
    const child = spawn(npmCmd, ['install', '-g', `${PACKAGE_NAME}@${version}`], { stdio: ['inherit', 'inherit', 'pipe'], shell: isWin, env });
    let stderr = '';
    child.stderr.on('data', (chunk) => { stderr += chunk; process.stderr.write(chunk); });
    // 시간이 지나면 SIGTERM만 보낸다. npm은 SIGTERM에 설치를 되돌리지만 SIGKILL에는 설치본이 사라진 채 끝난다.
    // Windows는 셸만 끝나고 npm이 뒤에서 계속 파일을 바꾸므로 보내지 않고 기다린다(멈춘 연결은 fetch-timeout이 끝낸다).
    // spawn의 timeout 옵션은 실행 자체가 실패하면 타이머를 해제하지 않아 프로세스가 제한 시간까지 끝나지 않는다
    const timer = isWin ? undefined : setTimeout(() => child.kill(), timeoutMs);
    const done = (result) => { clearTimeout(timer); resolve(result); };
    child.on('error', (err) => done({ ok: false, err }));                          // ENOENT 등 실행 자체 실패
    child.on('close', (code) => done({                                             // 종료 코드로 성공 판정
      ok: code === 0, timedOut: child.killed, nodeMismatch: findNodeMismatch(stderr),
    }));
  });
}

/** 정확한 수동 업데이트 명령을 강조색으로 출력한다. */
function printManual() {
  console.log(accent(`  → ${MANUAL_CMD}`));
}

/**
 * 업데이트를 수행한다.
 * @param {string} latest 설치할 버전. checkLatestVersion()이 형식을 확인한 값이어야 한다
 * @param {object} [options] 테스트 주입용
 * @param {string} [options.execPath] 실행 중인 node 경로. 이 폴더에서도 npm을 찾는다
 * @param {number} [options.timeoutMs] npm에 SIGTERM을 보낼 시점(ms, Windows 제외). 종료 시각을 보장하지는 않는다
 * @returns {Promise<{updated: boolean, nodeMismatch?: {required: string, actual: string}}>}
 *   updated=true면 호출부가 재실행을 안내하고 프로세스를 끝내야 한다. nodeMismatch는 새 버전이 지금 node를 지원하지 않을 때만 있다
 */
export async function runUpdate(latest, { execPath = process.execPath, timeoutMs = INSTALL_TIMEOUT_MS } = {}) {
  const { root, blocked } = installTarget();
  // 전역 설치가 아니면 자동 업데이트가 위험/무의미 → 수동 명령만 안내.
  if (blocked === 'not-global') {
    console.log(chalk.gray('  Not a global npm install — update manually:'));
    printManual();
    return { updated: false };
  }

  if (blocked === 'sudo') {
    console.log(chalk.yellow(`  No write permission to the global npm folder (${root}) — update with sudo:`));
    console.log(accent(`  → sudo ${MANUAL_CMD}`));
    return { updated: false };
  }

  console.log(accent(`  Updating to v${latest}...`));
  const result = await npmInstallGlobal(latest, npmEnv(root, execPath), timeoutMs);

  if (result.ok) {
    console.log(accent(`  ✓ Updated to v${latest}.`));
    return { updated: true };
  }

  // 수동 명령은 안내하지 않는다. 그대로 실행하면 npm이 경고만 하고 설치해 CLI가 켜지지 않게 된다
  if (result.nodeMismatch) {
    const { required, actual } = result.nodeMismatch;
    console.log(chalk.yellow(`  Could not update: v${latest} needs Node.js ${required}, but this is ${actual}.`));
    console.log(chalk.yellow('  Update Node.js first, then try again.'));
    return { updated: false, nodeMismatch: result.nodeMismatch };
  }

  // 실행 실패(npm 없음)·시간 초과·종료코드 실패(권한 등)를 구분해 안내.
  if (result.err) {
    console.log(chalk.yellow('  npm was not found or failed to launch.'));
  } else if (result.timedOut) {
    console.log(chalk.yellow('  Update timed out. Try again later, or update manually:'));
  } else {
    console.log(chalk.yellow('  Update failed. Check the npm output above, or update manually:'));
  }
  printManual();
  return { updated: false };
}
