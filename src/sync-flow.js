/**
 * sync 흐름: 원장 조회 → 도구별 시작 날짜 → 파싱 → 전송 → 설정 저장.
 * index.js는 불러오면 CLI가 시동되므로 테스트할 수 있게 흐름만 따로 둔다.
 */
import { loadConfig, saveConfig } from './auth.js';
import { fetchSyncSources, syncRecords, printWarning, CLI_VERSION } from './sync.js';
import { localDateOf } from './lib/dates.js';
import { isYmdDate } from './lib/config-schema.js';
import { createChecklist } from './checklist.js';

/** YYYY-MM-DD에 days일을 더한다. */
function shiftDays(date, days) {
  const [y, m, d] = date.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}

/**
 * 원장 날짜로 도구의 시작 날짜를 정한다.
 * @param {string|undefined} date 원장의 lastSyncDate
 * @param {string} today YYYY-MM-DD
 * @returns {string|null} 시작 날짜(포함). null이면 전체 기간
 */
function startDateOf(date, today) {
  if (!isYmdDate(date)) return null; // 행 없음·형식 위반·없는 날짜
  if (date <= today) return date;
  // 시간대 이동·시계 오차로 생긴 미래 날짜. 같은 순간의 달력 날짜는 최대 2일 차이라 2일 앞당기면 빠지는 날짜가 없다
  return date <= shiftDays(today, 2) ? shiftDays(date, -2) : null;
}

const TOOL_NAMES = { claude: 'Claude', codex: 'Codex', opencode: 'opencode', agy: 'Antigravity' };

/** 도구별 로그 파일 수를 파싱 단계 메모로 만든다. 예: "Claude 1,204 · Codex 88 files" */
function filesNote(counts) {
  const found = Object.entries(counts).filter(([, n]) => n > 0).map(([tool, n]) => `${TOOL_NAMES[tool]} ${n.toLocaleString('en-US')}`);
  return found.length ? `${found.join(' · ')} files` : 'no log files';
}

/**
 * 서버 원장의 도구별 시작 날짜로 로그를 파싱해 보내고, 끝나면 설정을 한 번 저장한다.
 * 실행시간은 lastSyncVersion이 지금 버전과 다르면 전체 기간. 설정의 lastSyncDate는 표시용으로만 기록한다.
 * @param {{apiBase: string, token: string, deviceId: string, parseLogs: Function,
 *          readConfig?: Function, writeConfig?: Function, fetchImpl?: Function, version?: string,
 *          today?: string, log?: Function, interactive?: boolean, checklist?: Function}} deps
 *   checklist는 조회·파싱·전송 단계 표시를 만드는 함수(테스트 주입용, createChecklist와 같은 모양)
 * @throws {Error} 원장 조회·파싱·첫 전송 실패 시(설정은 바꾸지 않는다)
 */
export async function runSyncFlow({
  apiBase,
  token,
  deviceId,
  parseLogs,
  readConfig = loadConfig,
  writeConfig = saveConfig,
  fetchImpl = globalThis.fetch,
  version = CLI_VERSION,
  today = localDateOf(new Date()), // 시작 시 1회 계산: 자정을 넘겨도 시작일을 저장한다
  log = console.log,
  interactive = Boolean(process.stdin.isTTY),
  checklist = createChecklist,
}) {
  const steps = checklist(['Checking server', `Parsing local logs (~ ${today})`, 'Uploading to server'], { log });
  const say = steps.log; // 단계 표시 중에는 블록 아래에 모았다가 end에서 찍는다
  const warn = (msg) => printWarning(msg, { interactive, log: say });
  let noticed = false; // 조회와 전송 묶음이 모두 지원 종료 헤더를 보내도 안내는 1줄
  const onNotice = (msg) => { if (!noticed) warn(msg); noticed = true; };

  try {
    const ledger = await steps.run(0, () => fetchSyncSources(apiBase, token, deviceId, { fetchImpl, onNotice }));
    const starts = Object.fromEntries(Object.entries(ledger).map(([source, date]) => [source, startDateOf(date, today)]));
    const fromOf = (source) => starts[source] ?? null; // 원장에 없는 도구는 전체 기간
    const runtimeFull = readConfig().lastSyncVersion !== version;

    const onFound = (counts) => steps.note(1, filesNote(counts));
    const { records, runtimes, allSourcesRead, failedSources = [], readSources = [] } = await steps.run(1, () => parseLogs({ fromOf, runtimeFull, onFound }));
    say(`${records.length} records aggregated (date×model)`);
    say(`${runtimes.length} runtime records aggregated (date×source×model)`);
    if (!allSourcesRead) warn(`Could not read ${failedSources.join(', ') || 'some'} logs. They were skipped in this sync.`);

    const hasData = records.length > 0 || runtimes.length > 0;
    let runtimesOk = true;
    if (hasData) {
      // 읽은 도구만 원장을 전진시켜 읽기 실패·미설치 도구는 다음 sync가 같은 구간을 다시 읽는다.
      // 실패 도구 시작 날짜보다 이른 구간을 보낸 도구도 보류: 그 키가 실패 도구 몫 없이 덮였기 때문
      const failedFroms = failedSources.map(fromOf).filter(Boolean); // 원장 행이 없는 실패 도구는 다음에 전체를 다시 보냄
      const sources = readSources
        .filter((source) => failedFroms.every((from) => (fromOf(source) ?? '') >= from))
        .map((source) => ({ source, lastSyncDate: today }));
      const result = await steps.run(2, () => syncRecords(apiBase, token, deviceId, records, runtimes, sources, { fetchImpl, onNotice }));
      if (result.rejected > 0) warn(`${result.rejected} runtime record(s) were rejected by the server.`);
      if (result.failure) warn(`Runtime upload incomplete, it will be resent on the next sync: ${result.failure}`);
      else if (!result.runtimesOk) warn('The server did not confirm runtime records. They will be resent on the next sync.'); // API 롤백으로 실행시간을 모르는 옛 서버를 만난 경우
      runtimesOk = result.runtimesOk;
    } else {
      steps.skip(2);
      say('Nothing to sync.');
    }

    // 모든 묶음 뒤 1회 저장. 전송이 성공하면 버전을 남긴다(못 읽은 도구로 지우면 매일 전체 재전송)
    const { lastSyncVersion: _previous, ...rest } = readConfig();
    writeConfig(runtimesOk
      ? { ...rest, lastSyncDate: today, lastSyncVersion: version }
      : { ...rest, lastSyncDate: today });
    if (hasData) say('Done! Badge will update shortly.');
  } finally {
    steps.end(); // 실패해도 타이머를 멈추고 모아 둔 줄을 찍는다(타이머가 남으면 프로세스가 끝나지 않음)
  }
}
