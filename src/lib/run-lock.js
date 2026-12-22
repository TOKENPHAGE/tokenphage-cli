/**
 * sync, 업데이트 설치, 전체 초기화(reset)를 한 번에 하나만 실행하는 잠금 파일. 나중에 시작한 작업은 앞의 작업이 끝날 때까지 기다린다.
 *
 * 예약 시각(00:00, 04:00)이 달라도 겹칠 수 있다. macOS는 자는 동안, Windows는 자거나 꺼져 있는 동안 놓친 예약을
 * 다시 켜진 직후 한꺼번에 실행한다. 설치 중인 폴더에서 sync가 돌면 파일을 찾지 못하고, 설치 둘이 겹치면 설치본이 사라진다.
 * sync 도중에 reset이 서버 기록을 지우면 과거 기록이 다시 올라가지 않는다.
 */
import { closeSync, mkdirSync, openSync, readFileSync, statSync, unlinkSync, utimesSync, writeSync } from 'fs';
import { homedir, hostname } from 'os';
import { dirname, join } from 'path';

const LOCK_PATH = join(homedir(), '.tokenphage', 'run.lock');
const SETTLE_MS = 100;
// 홈 폴더를 공유하는 다른 컴퓨터의 프로세스 번호로는 살아 있는지 알 수 없어 컴퓨터 이름도 적는다
const OWNER = `${process.pid}@${hostname()}`;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** 잠금 파일을 만든다. 이미 있으면 false. */
function tryLock(path) {
  let fd;
  try { fd = openSync(path, 'wx'); }
  catch (err) {
    if (err.code === 'EEXIST') return false;
    throw err;
  }
  try {
    writeSync(fd, OWNER);
    return true;
  } catch (err) {
    removeLock(path); // 디스크가 가득 차 주인을 적지 못한 잠금을 남기면 다음 실행이 5분을 기다린다
    throw err;
  } finally {
    closeSync(fd);
  }
}

/** 잠금의 주인과 마지막 갱신 시각을 읽는다. 그 사이 풀렸으면 빈 객체. */
function readLock(path) {
  try {
    return { owner: readFileSync(path, 'utf8'), mtime: statSync(path).mtimeMs };
  } catch (err) {
    if (err.code === 'ENOENT') return {};
    throw err;
  }
}

/** 잠금을 남긴 프로세스가 끝났는지. 다른 컴퓨터의 잠금이거나 주인을 읽지 못했으면 알 수 없으므로 false. */
function isDead(owner = '') {
  const [pid, host] = owner.split('@');
  if (host !== hostname()) return false;
  try {
    process.kill(Number(pid), 0); // 신호 0은 프로세스가 있는지만 확인한다
    return false;
  } catch (err) {
    return err.code === 'ESRCH';
  }
}

/** 잠금 파일을 지운다. 이미 없으면 넘어가고, 지울 수 없으면 끝없이 다시 시도하지 않게 throw한다. */
function removeLock(path) {
  try { unlinkSync(path); }
  catch (err) { if (err.code !== 'ENOENT') throw err; }
}

/** 잠금을 얻을 때까지 기다린다. 매개변수는 withRunLock과 같다. */
async function acquire({ path, pollMs, stalePolls, onWait }) {
  let tookOver = false;
  let waiting = false;
  let seen;
  let unchanged = 0;
  for (;;) {
    if (tryLock(path)) {
      if (!tookOver) return;
      // 버려진 잠금을 둘이 동시에 지웠으면 나중에 만든 쪽만 남는다
      await sleep(SETTLE_MS);
      if (readLock(path).owner === OWNER) return;
    }
    const { owner, mtime } = readLock(path);
    // 시계 대신 직접 확인한 횟수로 센다. 컴퓨터가 잠들면 시계만 흘러 살아 있는 주인의 잠금도 오래돼 보인다
    unchanged = mtime === seen ? unchanged + 1 : 0;
    seen = mtime;
    if (isDead(owner) || unchanged >= stalePolls) {
      removeLock(path);
      tookOver = true;
      unchanged = 0;
      continue;
    }
    if (!waiting) { waiting = true; onWait(); }
    await sleep(pollMs);
  }
}

/**
 * 다른 sync·설치가 끝나기를 기다렸다가 fn을 실행한다. 겹쳐 부르면 스스로를 기다리므로 fn 안에서 다시 부르지 않는다.
 * @param {Function} fn 실행할 작업
 * @param {object} [options]
 * @param {string} [options.path] 잠금 파일 경로
 * @param {number} [options.pollMs] 다시 확인하는 간격(ms)
 * @param {number} [options.stalePolls] 이 횟수만큼 확인해도 갱신되지 않은 잠금은 버려진 것으로 본다. 기본 5분은 Windows sync 제한 10분보다 짧다
 * @param {number} [options.beatMs] 실행하는 동안 잠금을 갱신하는 간격(ms)
 * @param {Function} [options.onWait] 기다리기 시작할 때 한 번 부른다
 * @returns {Promise<*>} fn의 결과
 */
export async function withRunLock(fn, {
  path = LOCK_PATH, pollMs = 1000, stalePolls = 300, beatMs = 10_000, onWait = () => {},
} = {}) {
  mkdirSync(dirname(path), { recursive: true });
  await acquire({ path, pollMs, stalePolls, onWait });
  const beat = setInterval(() => {
    try { utimesSync(path, new Date(), new Date()); } catch { /* 다음 갱신에서 다시 시도한다 */ }
  }, beatMs);
  try { return await fn(); }
  finally {
    clearInterval(beat);
    if (readLock(path).owner === OWNER) removeLock(path);
  }
}
