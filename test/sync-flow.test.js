import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { stripVTControlCharacters } from 'node:util';
import chalk from 'chalk';
import { runSyncFlow, runDashboardSync } from '../src/sync-flow.js';
import { waitIgnoringKeys } from '../src/ui.js';
import { normalizeConfig } from '../src/lib/config-schema.js';
import { entriesInRange } from '../src/lib/token-range.js';
import { aggregateRecords } from '../src/parser.js';

// sync 흐름(원장 조회 → 도구별 시작 날짜 → 파싱 → 전송 → 설정 저장) 테스트.
// 설정 저장소·파서·fetch·출력을 대역으로 넣어 실제 ~/.tokenphage/config.json, 로그, 서버를 건드리지 않는다.
// 요청 본문 모양·나눠 보내기·이름표·헤더 해석·원장 응답 해석은 sync.test.js, 키 합집합은 token-range.test.js,
// 도구별 실행시간 필터와 readSources는 runtime-logs.test.js, lastSyncVersion 형식은 config-schema.test.js,
// reset의 두 값 삭제는 auth.test.js에서 본다.
//
// 테스트 목록:
//  [5. 원장 조회와 도구별 시작 날짜]
//   1. 조회_전송보다먼저1번                                              (성공)
//   2. 조회실패_전송0번_설정그대로_throw                                  (실패)
//   3. 범위_원장claude만있음_claude는그날부터_나머지전체                   (성공)
//   4. 범위_버전같으면실행시간도원장날짜부터_다르면실행시간전체            (엣지)
//   5. 범위_원장미래날짜_2일이내는2일앞당김_3일이상과형식위반은전체         (경계)
//   6. 범위_원장에모르는도구_오류없이무시                                 (엣지)
//   7. 범위_원장날짜당일포함_전날제외                                     (경계)
//  [6. 전송과 설정 저장]
//   8. 전송_sources는읽기성공도구와오늘날짜_없으면칸생략                    (성공)
//   9. 저장_실행시간완전성공_오늘날짜와지금버전기록_다른칸보존              (성공)
//  10. 저장_도구읽기실패_날짜와버전기록_경고1줄                           (실패)
//  11. 저장_첫요청실패_설정그대로                                         (실패)
//  12. 저장_파싱실패_전송없이설정그대로                                    (실패, 기준선: parseLogs 예외)
//  13. 저장_보낼것없음_조회1번전송0번_날짜와버전기록                       (엣지)
//  14. 저장_rejected있어도_버전기록                                       (엣지)
//  15. 오늘_시작시한번계산_자정을넘겨도설정과sources에시작일                (엣지)
//  16. 후속묶음실패_경고1줄_종료코드0_실행시간미완료                        (실패: 500·네트워크 오류)
//  17. 결과본문없는2xx_경고1줄_실행시간미완료                              (엣지)
//  18. rejected있음_경고1줄                                              (엣지)
//  19. 설정저장_모든묶음뒤1회                                             (엣지)
//  [7. 사용자 유형 흐름: 같은 임시 설정 파일과 원장을 가진 서버 대역으로 sync 2회]
//  20. 새사용자_1회차모든도구전체_2회차읽은도구는오늘부터                   (성공)
//  21. 기존사용자첫sync_1회차모든도구전체_2회차읽은도구는오늘부터           (엣지)
//  22. 1회차실행시간미완료_2회차원장날짜그대로_실행시간전체                 (실패)
//  [8. 지원 종료 안내]
//  23. Deprecation헤더_대화형_조회와전송을합쳐노란안내1줄                  (성공)
//  24. Deprecation헤더_헤드리스_sync.log용평문1줄                          (엣지)
//  25. Deprecation헤더_조회응답에만_전송유무와상관없이안내1줄               (엣지)
//  [9. 읽기 실패 도구가 있을 때 원장 보류]
//  26. 읽기실패도구있음_그시작날짜보다이른구간을보낸도구는원장보류           (경계: 실패 도구 원장 없음·같은 날짜·이른 날짜·전체 기간)
//  27. 새도구첫sync에같은모델쓰는도구읽기실패_다음sync에서그날짜합이복구됨   (실패)
//  [10. 단계 표시]
//  28. 단계표시_조회·파싱·전송을각단계로_보낼것없으면전송건너뜀_실패해도end      (성공·엣지·실패)
//  29. 파일수메모_파일있는도구만_천단위쉼표_없으면안내                          (성공·엣지)
//  [11. 대시보드 sync 완료 화면]
//  30. 완료화면_업로드성공_완료문구를5초보여주고메뉴로복귀                 (성공)
//  31. 완료화면_업로드실패_실패이유를5초보여주고메뉴로복귀                 (실패: 500·네트워크 오류)
//  32. 완료화면_일부만업로드_경고를5초보여주고메뉴로복귀                   (실패)
//  33. 완료화면_보낼기록없음_바로메뉴로복귀                                (엣지)
//  34. 완료화면_서버가일부기록거부_저장개수와거부개수표시                   (엣지)
//  35. 완료화면_일부도구로그읽기실패_완료문구만표시                         (엣지)
//  36. 키입력방지_5초동안Enter·Esc·CtrlD무시_CtrlC는종료                    (성공·경계)
//  37. 완료화면_대시보드의SyncNow에서만표시                                (회귀)

const API_BASE = 'https://api.example.test';
const TOKEN = 'jwt-abc';
const DEVICE_ID = '23189c5d-47db-4de3-b40b-1732c9af99a3';
const VERSION = '2026.10.0';
const LAST = '2026-10-08';    // 원장·설정에 있던 날짜
const TODAY = '2026-10-11';
const NEXT_DAY = '2026-10-12';
const TOOLS = ['claude', 'codex', 'opencode', 'agy'];
const ALL_FULL = { claude: null, codex: null, opencode: null, agy: null };
const RECORD = { date: TODAY, model: 'claude-opus-4-1', inputTok: 1, outputTok: 2, cacheReadTok: 3, cacheCreateTok: 4 };
const RUNTIME = { date: TODAY, source: 'claude', model: 'claude-opus-4-1', runtimeMs: 60_000 };
const RESULT_OK = { status: 200, body: JSON.stringify({ runtimes: { accepted: 1, rejected: 0 } }) };
const RESULT_REJECTED = { status: 200, body: JSON.stringify({ runtimes: { accepted: 0, rejected: 1 } }) };
const DEPRECATION = { Deprecation: '@1798761599' };

/** 실행시간 n개를 만든다(모델 이름으로 서로 구분). */
const runtimesOf = (n) => Array.from({ length: n }, (_, i) => ({ ...RUNTIME, model: `m-${i}` }));

/** 경고 줄만 고른다(헤드리스는 색 없는 "! " 접두). */
const warnings = (lines) => lines.filter((line) => line.startsWith('! '));

/** 메모리 설정 저장소: 쓰기마다 기록을 남긴다. */
function memoryConfig(initial = {}) {
  const store = { current: { ...initial }, writes: [] };
  store.readConfig = () => ({ ...store.current });
  store.writeConfig = (cfg) => { store.writes.push(cfg); store.current = { ...cfg }; };
  return store;
}

const tempDirs = [];
after(() => { for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true }); });

/** 임시 설정 파일 저장소: 읽을 때 loadConfig처럼 normalizeConfig를 거친다. */
function fileConfig(initial) {
  const dir = mkdtempSync(join(tmpdir(), 'tokenphage-sync-flow-'));
  tempDirs.push(dir);
  const path = join(dir, 'config.json');
  writeFileSync(path, JSON.stringify(initial));
  return {
    readConfig: () => normalizeConfig(JSON.parse(readFileSync(path, 'utf8')), NEXT_DAY),
    writeConfig: (cfg) => writeFileSync(path, JSON.stringify(cfg, null, 2)),
  };
}

/** 파서가 받은 범위를 { 도구: 시작 날짜, runtimeFull }로 펼친다. */
const rangeOf = ({ fromOf, runtimeFull }) => ({ ...Object.fromEntries(TOOLS.map((tool) => [tool, fromOf(tool)])), runtimeFull });

/** 파서 대역: 받은 범위를 기록하고 정한 결과를 돌려준다. */
function fakeParser({ records = [RECORD], runtimes = [RUNTIME], allSourcesRead = true, failedSources = [], readSources = ['claude'] } = {}) {
  const parseLogs = async (range) => {
    parseLogs.ranges.push(rangeOf(range));
    return { records, runtimes, allSourcesRead, failedSources, readSources };
  };
  parseLogs.ranges = [];
  return parseLogs;
}

/** 원장 조회 200 응답. */
const ledgerResponse = (ledger, headers = {}) => ({
  status: 200,
  headers,
  body: JSON.stringify({ sources: Object.entries(ledger).map(([source, lastSyncDate]) => ({ source, lastSyncDate })) }),
});

/**
 * 서버 대역: 원장을 들고 조회(GET)에 답하고, 2xx로 끝난 전송(POST)의 sources로 원장을 덮어쓴다.
 * lookup을 주면 조회에 그 응답을 돌려준다. posts는 전송 응답을 차례로 쓰고 마지막 응답은 반복한다(Error면 throw).
 */
function fakeServer({ ledger = {}, lookup = null, posts = [RESULT_OK] } = {}) {
  const fetchImpl = async (url, init) => {
    fetchImpl.requests.push(`${init.method} ${url}`);
    let response;
    if (init.method === 'GET') {
      response = lookup ?? ledgerResponse(fetchImpl.ledger);
    } else {
      const body = JSON.parse(init.body);
      fetchImpl.bodies.push(body);
      response = fetchImpl.posts.length > 1 ? fetchImpl.posts.shift() : fetchImpl.posts[0];
      if (!(response instanceof Error) && response.status < 300) {
        for (const { source, lastSyncDate } of body.sources ?? []) fetchImpl.ledger[source] = lastSyncDate;
        for (const record of body.records) fetchImpl.rows[`${record.date}|${record.model}`] = record.inputTok; // 토큰 줄은 통째로 덮어쓴다
      }
    }
    if (response instanceof Error) throw response;
    const { status, body = '', headers = {} } = response;
    return { ok: status >= 200 && status < 300, status, headers: new Headers(headers), text: async () => body };
  };
  Object.assign(fetchImpl, { ledger: { ...ledger }, rows: {}, posts: [...posts], requests: [], bodies: [] });
  return fetchImpl;
}

/** 기본 대역으로 sync 흐름을 한 번 돌리고 출력 줄을 돌려준다. */
async function sync(store, deps = {}) {
  const lines = [];
  await runSyncFlow({
    apiBase: API_BASE,
    token: TOKEN,
    deviceId: DEVICE_ID,
    parseLogs: fakeParser(),
    readConfig: store.readConfig,
    writeConfig: store.writeConfig,
    fetchImpl: fakeServer(),
    version: VERSION,
    today: TODAY,
    log: (line) => lines.push(line),
    interactive: false,
    ...deps,
  });
  return lines;
}

/** 색 출력을 켠다(테스트 프로세스는 TTY가 아니라 chalk가 꺼져 있다). 테스트가 끝나면 되돌린다. */
function forceColor(t) {
  const level = chalk.level;
  chalk.level = 1;
  t.after(() => { chalk.level = level; });
}

// ─── 5. 원장 조회와 도구별 시작 날짜 ─────────────────────────────────────────

test('조회_전송보다먼저1번', async () => {
  // Given
  const server = fakeServer();

  // When
  await sync(memoryConfig({}), { fetchImpl: server });

  // Then: 이 기기의 원장을 한 번 조회한 뒤 전송한다
  assert.deepEqual(server.requests, [
    `GET ${API_BASE}/api/sync/sources?deviceId=${DEVICE_ID}`,
    `POST ${API_BASE}/api/sync`,
  ]);
});

test('조회실패_전송0번_설정그대로_throw', async () => {
  const failures = [
    { status: 401 },
    { status: 404 }, // 옛 서버. 서버가 먼저 배포되므로 대비 경로 없이 중단
    { status: 500 },
    new TypeError('fetch failed'),
    { status: 200, body: '<html>proxy</html>' },
    { status: 200, body: '{"sources":{}}' },
  ];
  for (const failure of failures) {
    // Given: 조회가 실패하거나 본문이 기대 모양이 아님
    const store = memoryConfig({ lastSyncDate: LAST, lastSyncVersion: VERSION });
    const server = fakeServer({ lookup: failure });
    const parseLogs = fakeParser();
    const label = failure instanceof Error ? failure.message : `${failure.status} ${failure.body ?? ''}`;

    // When / Then: 빈 원장으로 읽으면 모든 도구가 전체 기간을 보내게 되므로 중단한다
    await assert.rejects(() => sync(store, { fetchImpl: server, parseLogs }), Error, label);
    assert.deepEqual(server.requests, [`GET ${API_BASE}/api/sync/sources?deviceId=${DEVICE_ID}`], label);
    assert.equal(parseLogs.ranges.length, 0, label);
    assert.equal(store.writes.length, 0, label);
  }
});

test('범위_원장claude만있음_claude는그날부터_나머지전체', async () => {
  // Given: 원장에 claude 행만 있고 codex 등은 행 없음(새 도구)
  const parseLogs = fakeParser();

  // When
  await sync(memoryConfig({ lastSyncDate: TODAY, lastSyncVersion: VERSION }), { parseLogs, fetchImpl: fakeServer({ ledger: { claude: LAST } }) });

  // Then: 설정의 lastSyncDate가 아니라 원장으로 정한다
  assert.deepEqual(parseLogs.ranges, [{ ...ALL_FULL, claude: LAST, runtimeFull: false }]);
});

test('범위_버전같으면실행시간도원장날짜부터_다르면실행시간전체', async () => {
  for (const lastSyncVersion of [VERSION, undefined, '2026.11.0', '2026.9.1']) {
    // Given: 버전 기록이 같거나, 없거나(지난 실행 미완료), 지금 버전과 다름(올림·내림)
    const config = lastSyncVersion ? { lastSyncDate: LAST, lastSyncVersion } : { lastSyncDate: LAST };
    const parseLogs = fakeParser();

    // When
    await sync(memoryConfig(config), { parseLogs, fetchImpl: fakeServer({ ledger: { claude: LAST } }) });

    // Then: 토큰 시작 날짜는 그대로, 실행시간만 버전에 따라 전체 기간
    assert.deepEqual(parseLogs.ranges, [{ ...ALL_FULL, claude: LAST, runtimeFull: lastSyncVersion !== VERSION }], `lastSyncVersion=${lastSyncVersion}`);
  }
});

test('범위_원장미래날짜_2일이내는2일앞당김_3일이상과형식위반은전체', async () => {
  // Given: 오늘(10-11)과 같은 날짜, 1일·2일·3일 뒤인 날짜, 형식 위반·없는 날짜
  const cases = [
    { ledger: { claude: TODAY }, today: TODAY, expected: { ...ALL_FULL, claude: TODAY } }, // 같은 날 다시 sync
    { ledger: { claude: '2026-10-12', codex: '2026-10-13', opencode: '2026-10-14', agy: '2026-02-30' }, today: TODAY,
      expected: { claude: '2026-10-10', codex: TODAY, opencode: null, agy: null } },
    { ledger: { claude: '2026/10/08', codex: '20261008', opencode: '2026-10-8', agy: '' }, today: TODAY, expected: ALL_FULL },
    // 달·해가 바뀌는 계산
    { ledger: { claude: '2027-01-01', codex: '2027-01-02', opencode: '2027-01-03' }, today: '2026-12-31',
      expected: { claude: '2026-12-30', codex: '2026-12-31', opencode: null, agy: null } },
  ];
  for (const { ledger, today, expected } of cases) {
    const parseLogs = fakeParser();

    // When
    await sync(memoryConfig({ lastSyncVersion: VERSION }), { parseLogs, today, fetchImpl: fakeServer({ ledger }) });

    // Then
    assert.deepEqual(parseLogs.ranges, [{ ...expected, runtimeFull: false }], JSON.stringify(ledger));
  }
});

test('범위_원장에모르는도구_오류없이무시', async () => {
  // Given: 서버 enum에만 있는 도구(cursor)가 원장에 있음
  const parseLogs = fakeParser({ readSources: ['claude'] });
  const server = fakeServer({ ledger: { cursor: LAST, claude: LAST } });

  // When
  await sync(memoryConfig({ lastSyncVersion: VERSION }), { parseLogs, fetchImpl: server });

  // Then: 아는 도구만 쓰고, 모르는 도구는 전송하지 않는다
  assert.deepEqual(parseLogs.ranges, [{ ...ALL_FULL, claude: LAST, runtimeFull: false }]);
  assert.deepEqual(server.bodies[0].sources, [{ source: 'claude', lastSyncDate: TODAY }]);
});

test('범위_원장날짜당일포함_전날제외', async () => {
  // Given: 원장 날짜 전날과 당일 기록. 파서 대역은 parseLogs 계약(시작 날짜 포함)대로 거른다
  const dayBefore = { record: { ...RECORD, date: '2026-10-07' }, runtime: { ...RUNTIME, date: '2026-10-07' } };
  const onDay = { record: { ...RECORD, date: LAST }, runtime: { ...RUNTIME, date: LAST } };
  const parseLogs = async ({ fromOf }) => ({
    records: [dayBefore.record, onDay.record].filter((r) => r.date >= fromOf('claude')),
    runtimes: [dayBefore.runtime, onDay.runtime].filter((r) => r.date >= fromOf(r.source)),
    allSourcesRead: true,
    readSources: ['claude'],
  });
  const server = fakeServer({ ledger: { claude: LAST } });

  // When
  await sync(memoryConfig({ lastSyncVersion: VERSION }), { parseLogs, fetchImpl: server });

  // Then: 당일은 다시 보내고 전날은 보내지 않는다
  assert.deepEqual(server.bodies[0].records, [onDay.record]);
  assert.deepEqual(server.bodies[0].runtimes, [onDay.runtime]);
});

// ─── 6. 전송과 설정 저장 ─────────────────────────────────────────────────────

test('전송_sources는읽기성공도구와오늘날짜_없으면칸생략', async () => {
  // Given: claude·agy는 읽었고 opencode는 읽기 실패, codex는 로그 없음
  const server = fakeServer();

  // When
  await sync(memoryConfig({}), {
    parseLogs: fakeParser({ readSources: ['claude', 'agy'], allSourcesRead: false, failedSources: ['opencode'] }),
    fetchImpl: server,
  });

  // Then
  assert.deepEqual(server.bodies[0].sources, [
    { source: 'claude', lastSyncDate: TODAY },
    { source: 'agy', lastSyncDate: TODAY },
  ]);

  // Given: 읽은 도구가 없음(모든 도구 읽기 실패)
  const none = fakeServer();

  // When
  await sync(memoryConfig({}), { parseLogs: fakeParser({ readSources: [] }), fetchImpl: none });

  // Then: sources 칸 자체가 없다
  assert.equal('sources' in none.bodies[0], false);
});

test('저장_실행시간완전성공_오늘날짜와지금버전기록_다른칸보존', async () => {
  // Given: 인증·기기 정보와 옛 버전 기록이 있는 설정, 서버가 실행시간 결과를 돌려줌
  const store = memoryConfig({ token: TOKEN, deviceId: DEVICE_ID, hookInstalled: true, lastSyncDate: LAST, lastSyncVersion: '2026.9.1' });

  // When
  await sync(store);

  // Then: 날짜는 오늘(표시용), 버전은 지금 버전으로 바꾸고 나머지 칸은 그대로 둔다
  assert.deepEqual(store.current, {
    token: TOKEN, deviceId: DEVICE_ID, hookInstalled: true, lastSyncDate: TODAY, lastSyncVersion: VERSION,
  });
});

test('저장_도구읽기실패_날짜와버전기록_경고1줄', async () => {
  // Given: 로그가 있는 도구 하나(opencode)를 읽지 못함
  const store = memoryConfig({ lastSyncDate: LAST, lastSyncVersion: VERSION });

  // When
  const lines = await sync(store, { parseLogs: fakeParser({ allSourcesRead: false, failedSources: ['opencode'] }) });

  // Then: 경고 1줄, 버전은 유지(지우면 매일 전체 재전송으로 옛 값을 작게 덮어씀)
  assert.equal(warnings(lines).length, 1);
  assert.match(warnings(lines)[0], /opencode/);
  assert.deepEqual(store.current, { lastSyncDate: TODAY, lastSyncVersion: VERSION });
});

test('저장_첫요청실패_설정그대로', async () => {
  // Given: 토큰을 담은 첫 전송이 500
  const store = memoryConfig({ lastSyncDate: LAST, lastSyncVersion: VERSION });

  // When / Then: 지금처럼 매핑된 메시지로 실패하고 설정은 쓰지 않는다
  await assert.rejects(() => sync(store, { fetchImpl: fakeServer({ posts: [{ status: 500 }] }) }), /Server temporarily unavailable/);
  assert.equal(store.writes.length, 0);
});

test('저장_파싱실패_전송없이설정그대로', async () => {
  // Given: Claude·Codex 로그 파일을 열 수 없어 parseLogs가 예외를 던짐(토큰 일부만 보내지 않기 위한 계약)
  const store = memoryConfig({ lastSyncDate: LAST, lastSyncVersion: VERSION });
  const server = fakeServer();
  const parseLogs = async () => { throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' }); };

  // When / Then: 예외를 그대로 올리고 전송·저장을 하지 않아 다음 실행이 같은 기간을 다시 읽는다
  await assert.rejects(() => sync(store, { parseLogs, fetchImpl: server }), /EACCES/);
  assert.equal(server.bodies.length, 0);
  assert.equal(store.writes.length, 0);
});

test('저장_보낼것없음_조회1번전송0번_날짜와버전기록', async () => {
  // Given: 새 기록이 없고 모든 도구를 읽음
  const store = memoryConfig({ lastSyncDate: LAST });
  const server = fakeServer({ ledger: { claude: LAST } });

  // When
  const lines = await sync(store, { parseLogs: fakeParser({ records: [], runtimes: [] }), fetchImpl: server });

  // Then: 전송 없이 날짜와 버전을 기록하고 원장은 그대로 둔다
  assert.deepEqual(server.requests, [`GET ${API_BASE}/api/sync/sources?deviceId=${DEVICE_ID}`]);
  assert.deepEqual(server.ledger, { claude: LAST });
  assert.ok(lines.includes('Nothing to sync.'));
  assert.deepEqual(store.current, { lastSyncDate: TODAY, lastSyncVersion: VERSION });
});

test('저장_rejected있어도_버전기록', async () => {
  // Given: 버전 기록이 없는 설정, 서버가 실행시간 일부를 거부(다시 보내도 다시 거부된다)
  const store = memoryConfig({ lastSyncDate: LAST });

  // When
  await sync(store, { fetchImpl: fakeServer({ posts: [RESULT_REJECTED] }) });

  // Then: 성공으로 보고 버전을 기록한다
  assert.equal(store.current.lastSyncVersion, VERSION);
});

test('오늘_시작시한번계산_자정을넘겨도설정과sources에시작일', async (t) => {
  // Given: 23:59:59에 시작해 파싱 중 자정을 넘긴다
  t.mock.timers.enable({ apis: ['Date'], now: new Date(2026, 9, 11, 23, 59, 59) });
  const parseLogs = async () => {
    t.mock.timers.setTime(new Date(2026, 9, 12, 0, 0, 5).getTime());
    return { records: [RECORD], runtimes: [], allSourcesRead: true, readSources: ['claude'] };
  };
  const store = memoryConfig({});
  const server = fakeServer();

  // When: 오늘을 넣지 않고 기본값을 쓴다
  await sync(store, { parseLogs, fetchImpl: server, today: undefined });

  // Then: 시작한 날로 저장해 다음 sync가 그날을 다시 채운다
  assert.equal(store.current.lastSyncDate, '2026-10-11');
  assert.deepEqual(server.bodies[0].sources, [{ source: 'claude', lastSyncDate: '2026-10-11' }]);
});

test('후속묶음실패_경고1줄_종료코드0_실행시간미완료', async () => {
  for (const failure of [{ status: 500 }, new TypeError('fetch failed')]) {
    // Given: 실행시간 10,001개 중 두 번째(실행시간만 담은) 요청이 서버 오류 또는 네트워크 오류
    const store = memoryConfig({ lastSyncDate: LAST, lastSyncVersion: VERSION });
    const parseLogs = fakeParser({ runtimes: runtimesOf(10_001) });

    // When: 예외 없이 끝난다(index.js는 예외가 없으면 종료 코드 0)
    const lines = await sync(store, { parseLogs, fetchImpl: fakeServer({ posts: [RESULT_OK, failure] }) });

    // Then: 경고 1줄, 날짜는 오늘, 버전은 삭제
    assert.equal(warnings(lines).length, 1, String(failure.status ?? failure));
    assert.match(warnings(lines)[0], /next sync/);
    assert.deepEqual(store.current, { lastSyncDate: TODAY });
  }
});

test('결과본문없는2xx_경고1줄_실행시간미완료', async () => {
  // Given: 실행시간 결과를 주지 않는 서버가 빈 본문으로 200
  const store = memoryConfig({ lastSyncDate: LAST, lastSyncVersion: VERSION });

  // When
  const lines = await sync(store, { fetchImpl: fakeServer({ posts: [{ status: 200 }] }) });

  // Then: 경고 1줄, 토큰은 성공(날짜 기록), 실행시간은 미완료(버전 삭제)
  assert.equal(warnings(lines).length, 1);
  assert.match(warnings(lines)[0], /did not confirm runtime records/);
  assert.deepEqual(store.current, { lastSyncDate: TODAY });
});

test('rejected있음_경고1줄', async () => {
  // Given: 서버가 실행시간 1개를 거부
  // When
  const lines = await sync(memoryConfig({}), { fetchImpl: fakeServer({ posts: [RESULT_REJECTED] }) });

  // Then: 재시도 없이 경고 1줄
  assert.equal(warnings(lines).length, 1);
  assert.match(warnings(lines)[0], /1 runtime record/);
});

test('설정저장_모든묶음뒤1회', async () => {
  // Given: 두 묶음으로 나뉘는 실행시간
  const events = [];
  const store = memoryConfig({});
  const server = fakeServer();

  // When
  await sync(store, {
    parseLogs: fakeParser({ runtimes: runtimesOf(10_001) }),
    fetchImpl: (url, init) => { events.push(init.method); return server(url, init); },
    writeConfig: (cfg) => { events.push('write'); store.writeConfig(cfg); },
  });

  // Then: 조회 1번과 두 전송이 끝난 뒤 한 번만 저장
  assert.deepEqual(events, ['GET', 'POST', 'POST', 'write']);
});

// ─── 7. 사용자 유형 흐름 ────────────────────────────────────────────────────

/** 같은 설정 파일과 서버로 이틀 연속 sync하고 각 실행의 파싱 범위를 돌려준다. first·second는 회차별 파서 결과, 2회차 전송은 모두 성공. */
async function syncTwice(store, server, { first = {}, second = {} } = {}) {
  const ranges = [];
  for (const [today, parserResult] of [[TODAY, first], [NEXT_DAY, second]]) {
    const parseLogs = fakeParser({ readSources: ['claude', 'codex'], ...parserResult });
    await sync(store, { parseLogs, today, fetchImpl: server });
    ranges.push(...parseLogs.ranges);
    server.posts = [RESULT_OK];
  }
  return ranges;
}

test('새사용자_1회차모든도구전체_2회차읽은도구는오늘부터', async () => {
  // Given: 날짜·버전 기록이 없는 설정, 빈 원장
  const store = fileConfig({ deviceId: DEVICE_ID });

  // When
  const ranges = await syncTwice(store, fakeServer());

  // Then: 1회차가 원장에 오늘을 남겨 2회차는 그 날짜부터. 로그 없는 도구는 계속 전체 기간
  assert.deepEqual(ranges, [
    { ...ALL_FULL, runtimeFull: true },
    { ...ALL_FULL, claude: TODAY, codex: TODAY, runtimeFull: false },
  ]);
});

test('기존사용자첫sync_1회차모든도구전체_2회차읽은도구는오늘부터', async () => {
  // Given: 옛 CLI가 남긴 lastSyncDate·lastSyncVersion이 있는 설정, 빈 원장
  const store = fileConfig({ deviceId: DEVICE_ID, lastSyncDate: LAST, lastSyncVersion: '2026.9.1' });

  // When
  const ranges = await syncTwice(store, fakeServer());

  // Then: 전환 코드 없이 1회차에 전체 기간을 보내고 원장에 등록된다
  assert.deepEqual(ranges, [
    { ...ALL_FULL, runtimeFull: true },
    { ...ALL_FULL, claude: TODAY, codex: TODAY, runtimeFull: false },
  ]);
});

test('1회차실행시간미완료_2회차원장날짜그대로_실행시간전체', async () => {
  // Given: 원장에 LAST, 1회차는 실행시간 두 묶음 중 두 번째(sources를 실은 마지막 요청)가 500
  const store = fileConfig({ deviceId: DEVICE_ID, lastSyncDate: LAST, lastSyncVersion: VERSION });
  const server = fakeServer({ ledger: { claude: LAST, codex: LAST }, posts: [RESULT_OK, { status: 500 }] });

  // When
  const ranges = await syncTwice(store, server, { first: { runtimes: runtimesOf(10_001) } });

  // Then: 원장이 전진하지 않아 2회차도 같은 날짜부터, 버전이 지워져 실행시간은 전체 기간
  assert.deepEqual(ranges, [
    { ...ALL_FULL, claude: LAST, codex: LAST, runtimeFull: false },
    { ...ALL_FULL, claude: LAST, codex: LAST, runtimeFull: true },
  ]);
});

// ─── 8. 지원 종료 안내 ──────────────────────────────────────────────────────

test('Deprecation헤더_대화형_조회와전송을합쳐노란안내1줄', async (t) => {
  // Given: 색을 쓰는 대화형 실행, 조회와 두 묶음 응답 모두 Deprecation 헤더
  forceColor(t);

  // When
  const lines = await sync(memoryConfig({}), {
    interactive: true,
    parseLogs: fakeParser({ runtimes: runtimesOf(10_001) }),
    fetchImpl: fakeServer({ lookup: ledgerResponse({}, DEPRECATION), posts: [{ ...RESULT_OK, headers: DEPRECATION }] }),
  });

  // Then: 노란색 안내가 한 줄만
  const notices = lines.filter((line) => line.includes('deprecated'));
  assert.equal(notices.length, 1);
  assert.ok(notices[0].startsWith('\u001b[33m'), JSON.stringify(notices[0]));
});

test('Deprecation헤더_헤드리스_sync.log용평문1줄', async (t) => {
  // Given: 스케줄러 실행(stdin이 TTY 아님). 래퍼가 stdout·stderr를 ~/.tokenphage/logs/sync.log로 보낸다
  forceColor(t);

  // When
  const lines = await sync(memoryConfig({}), {
    interactive: false,
    fetchImpl: fakeServer({ lookup: ledgerResponse({}, DEPRECATION), posts: [{ ...RESULT_OK, headers: DEPRECATION }] }),
  });

  // Then: 색 코드 없는 한 줄이 출력(sync.log)에 남는다
  const notices = lines.filter((line) => line.includes('deprecated'));
  assert.equal(notices.length, 1);
  assert.doesNotMatch(notices[0], /\u001b\[/);
});

test('Deprecation헤더_조회응답에만_전송유무와상관없이안내1줄', async () => {
  const cases = [
    { label: '전송 응답에는 헤더 없음', parseLogs: fakeParser(), posts: 1 },
    { label: '보낼 데이터 없음', parseLogs: fakeParser({ records: [], runtimes: [] }), posts: 0 },
  ];
  for (const { label, parseLogs, posts } of cases) {
    // Given: 조회 응답에만 Deprecation 헤더
    const server = fakeServer({ lookup: ledgerResponse({}, DEPRECATION) });

    // When
    const lines = await sync(memoryConfig({}), { parseLogs, fetchImpl: server });

    // Then: 조회에서 받은 안내도 sync 출력(sync.log)에 1줄 남는다
    assert.equal(server.bodies.length, posts, label);
    assert.equal(lines.filter((line) => line.includes('deprecated')).length, 1, label);
  }
});

// ─── 9. 읽기 실패 도구가 있을 때 원장 보류 ──────────────────────────────────

test('읽기실패도구있음_그시작날짜보다이른구간을보낸도구는원장보류', async () => {
  // Given: opencode 읽기 실패. 원장 claude는 실패 도구와 같은 날짜, codex는 더 이름, agy는 행 없음(전체 기간)
  const cases = [
    { label: '실패 도구 원장 없음', ledger: { claude: LAST }, expected: ['claude', 'codex', 'agy'] },
    { label: '같은·이른 날짜, 전체 기간', ledger: { claude: LAST, codex: '2026-10-01', opencode: LAST }, expected: ['claude'] },
  ];
  for (const { label, ledger, expected } of cases) {
    const server = fakeServer({ ledger });
    const parseLogs = fakeParser({ readSources: ['claude', 'codex', 'agy'], allSourcesRead: false, failedSources: ['opencode'] });

    // When
    await sync(memoryConfig({ lastSyncVersion: VERSION }), { parseLogs, fetchImpl: server });

    // Then: 실패 도구 시작 날짜보다 이른 구간을 보낸 도구는 다음 sync가 그 구간을 다시 보내게 둔다
    assert.deepEqual(server.bodies[0].sources?.map((s) => s.source), expected, label);
  }
});

test('새도구첫sync에같은모델쓰는도구읽기실패_다음sync에서그날짜합이복구됨', async () => {
  // Given: 원장 claude·opencode는 LAST, 서버 (10-05, m)=7(claude 3 + opencode 4). 원장 행이 없는 codex가 10-05에 m으로 5를 씀
  const entries = [
    { source: 'claude', date: '2026-10-05', model: 'm', inputTok: 3, outputTok: 0, cacheReadTok: 0, cacheCreateTok: 0 },
    { source: 'opencode', date: '2026-10-05', model: 'm', inputTok: 4, outputTok: 0, cacheReadTok: 0, cacheCreateTok: 0 },
    { source: 'codex', date: '2026-10-05', model: 'm', inputTok: 5, outputTok: 0, cacheReadTok: 0, cacheCreateTok: 0 },
  ];
  /** 로컬 로그 대역: 실제 키 합집합 규칙으로 거르고 합산한다. failed 도구는 읽지 못한 것으로 본다. */
  const logs = (failed) => async ({ fromOf }) => ({
    records: aggregateRecords(entriesInRange(entries.filter((e) => !failed.includes(e.source)), fromOf)),
    runtimes: [],
    allSourcesRead: failed.length === 0,
    failedSources: failed,
    readSources: ['claude', 'codex', 'opencode'].filter((source) => !failed.includes(source)),
  });
  const server = fakeServer({ ledger: { claude: LAST, opencode: LAST } });
  server.rows['2026-10-05|m'] = 7;
  const store = memoryConfig({ lastSyncVersion: VERSION });

  // When: 1회차는 opencode 읽기 실패, 2회차는 모두 읽힘
  await sync(store, { parseLogs: logs(['opencode']), fetchImpl: server, today: TODAY });
  await sync(store, { parseLogs: logs([]), fetchImpl: server, today: NEXT_DAY });

  // Then: 1회차에 opencode 몫이 빠진 8로 덮였더라도, codex 원장을 보류해 2회차가 세 도구 합으로 고친다
  assert.equal(server.rows['2026-10-05|m'], 12);
});

// ─── 10. 단계 표시 ──────────────────────────────────────────────────────────

/** 단계 표시 대역: 단계 시작·끝, 메모, 건너뜀, end를 events에 남긴다. 로그는 그대로 흘려보낸다. */
const fakeChecklist = (events) => (titles, { log }) => ({
  run: async (i, task) => {
    events.push(`run ${titles[i]}`);
    const result = await task();
    events.push(`done ${titles[i]}`);
    return result;
  },
  note: (i, text) => events.push(`note ${titles[i]}: ${text}`),
  skip: (i) => events.push(`skip ${titles[i]}`),
  log,
  end: () => events.push('end'),
});

test('단계표시_조회·파싱·전송을각단계로_보낼것없으면전송건너뜀_실패해도end', async () => {
  const PARSING = `Parsing local logs (~ ${TODAY})`;
  const cases = [
    { label: '보낼 것 있음', parseLogs: fakeParser(), lookup: null,
      expected: ['run Checking server', 'GET', 'done Checking server', `run ${PARSING}`, 'parse', `done ${PARSING}`,
        'run Uploading to server', 'POST', 'done Uploading to server', 'end'] },
    { label: '보낼 것 없음', parseLogs: fakeParser({ records: [], runtimes: [] }), lookup: null,
      expected: ['run Checking server', 'GET', 'done Checking server', `run ${PARSING}`, 'parse', `done ${PARSING}`,
        'skip Uploading to server', 'end'] },
    { label: '조회 실패', parseLogs: fakeParser(), lookup: { status: 500 },
      expected: ['run Checking server', 'GET', 'end'] },
  ];
  for (const { label, parseLogs, lookup, expected } of cases) {
    // Given: 단계 안에서 일어난 일을 기록하는 단계 표시 대역
    const events = [];
    const server = fakeServer({ lookup });

    // When
    await sync(memoryConfig({}), {
      checklist: fakeChecklist(events),
      parseLogs: async (range) => { events.push('parse'); return parseLogs(range); },
      fetchImpl: (url, init) => { events.push(init.method); return server(url, init); },
    }).catch(() => {});

    // Then: 오래 걸리는 조회·파싱·전송이 각 단계 안에서 일어나고, 실패해도 end로 표시를 끝낸다(타이머가 남으면 프로세스가 안 끝남)
    assert.deepEqual(events, expected, label);
  }
});

test('파일수메모_파일있는도구만_천단위쉼표_없으면안내', async () => {
  const cases = [
    { counts: { claude: 1204, codex: 88, opencode: 0, agy: 0 }, expected: 'Claude 1,204 · Codex 88 files' },
    { counts: { claude: 0, codex: 0, opencode: 1, agy: 3 }, expected: 'opencode 1 · Antigravity 3 files' },
    { counts: { claude: 0, codex: 0, opencode: 0, agy: 0 }, expected: 'no log files' },
  ];
  for (const { counts, expected } of cases) {
    // Given: 로그 경로를 찾은 뒤 도구별 파일 수를 알려 주는 파서
    const events = [];
    const parser = fakeParser();
    const parseLogs = async (range) => { range.onFound(counts); return parser(range); };

    // When
    await sync(memoryConfig({}), { checklist: fakeChecklist(events), parseLogs });

    // Then: 파싱 단계 줄 끝에 붙일 메모
    assert.deepEqual(events.filter((e) => e.startsWith('note')), [`note Parsing local logs (~ ${TODAY}): ${expected}`], JSON.stringify(counts));
  }
});

// ─── 11. 대시보드 sync 완료 화면 ────────────────────────────────────────────

/** 색 코드와 들여쓰기를 뺀 출력 줄. 빈 줄은 버린다. */
const plain = (line = '') => stripVTControlCharacters(String(line)).split('\n').map((l) => l.trim()).filter(Boolean);

/**
 * 대시보드에서 Sync now를 고른 것처럼 실행한다.
 * @param {object} [deps] sync에 넣을 가짜 로그와 가짜 서버
 * @param {Function} [wait] 5초 대기를 대신하는 함수. 기본은 바로 끝남
 * @returns {{events: string[], results: Array, done: Promise}}
 *   events는 화면 출력과 5초 대기를 일어난 순서로 담고, results는 sync가 돌려준 값을 담는다
 */
function dashboard(deps = {}, wait = async () => {}) {
  const events = [];
  const results = [];
  const flow = async () => {
    const result = await runSyncFlow({
      apiBase: API_BASE,
      token: TOKEN,
      deviceId: DEVICE_ID,
      parseLogs: fakeParser(),
      ...memoryConfig({}),
      fetchImpl: fakeServer(),
      version: VERSION,
      today: TODAY,
      log: () => {},
      interactive: false,
      ...deps,
    });
    results.push(result);
    return result;
  };
  const done = runDashboardSync(flow, {
    log: (line) => events.push(...plain(line)),
    wait: (ms) => { events.push(`wait(${ms})`); return wait(ms); },
  });
  return { events, results, done };
}

test('완료화면_업로드성공_완료문구를5초보여주고메뉴로복귀', async () => {
  // Given: 테스트가 직접 끝내는 5초 대기
  let release;
  let waiting;
  const called = new Promise((resolve) => { waiting = resolve; });
  const held = new Promise((resolve) => { release = resolve; });
  let returned = false;

  // When
  const run = dashboard({}, () => { waiting(); return held; });
  const done = run.done.then(() => { returned = true; });
  await Promise.race([called, done]); // 대기 미호출 시 멈춤 방지
  await new Promise(setImmediate);

  // Then: 문구 출력 뒤 대기, 대기 종료 뒤 반환
  assert.deepEqual(run.events, ['Upload complete', 'wait(5000)']);
  assert.deepEqual(run.results, [{ accepted: 1, rejected: 0 }]);
  assert.equal(returned, false);

  release();
  await done;
  assert.deepEqual(run.events, ['Upload complete', 'wait(5000)']);
});

test('완료화면_업로드실패_실패이유를5초보여주고메뉴로복귀', async (t) => {
  const cases = [
    { failure: { status: 500 }, reason: 'Server temporarily unavailable. Your existing badge data is safe.' },
    { failure: new TypeError('fetch failed'), reason: 'fetch failed' },
  ];
  for (const { failure, reason } of cases) {
    // Given: 첫 전송 실패
    const shown = t.mock.method(console, 'log', () => {});

    // When
    const run = dashboard({ fetchImpl: fakeServer({ posts: [failure] }) });
    await run.done.finally(() => shown.mock.restore());

    // Then
    const lines = shown.mock.calls.flatMap((call) => plain(call.arguments[0]));
    assert.deepEqual(lines, ['┃ ✖  Upload failed', '┃', `┃ ${reason}`]);
    assert.deepEqual(run.events, ['wait(5000)'], reason);
  }
});

test('완료화면_일부만업로드_경고를5초보여주고메뉴로복귀', async () => {
  const cases = [
    { label: '후속 묶음 실패', deps: { parseLogs: fakeParser({ runtimes: runtimesOf(10_001) }), fetchImpl: fakeServer({ posts: [RESULT_OK, { status: 500 }] }) } },
    { label: '실행시간 결과 없는 2xx', deps: { fetchImpl: fakeServer({ posts: [{ status: 200 }] }) } },
  ];
  for (const { label, deps } of cases) {
    // Given / When
    const run = dashboard(deps);
    await run.done;

    // Then
    assert.deepEqual(run.results, [{ incomplete: true }], label);
    assert.deepEqual(run.events, ['wait(5000)'], label);
  }
});

test('완료화면_보낼기록없음_바로메뉴로복귀', async () => {
  // Given / When
  const run = dashboard({ parseLogs: fakeParser({ records: [], runtimes: [] }) });
  await run.done;

  // Then
  assert.deepEqual(run.results, [null]);
  assert.deepEqual(run.events, []);
});

test('완료화면_서버가일부기록거부_저장개수와거부개수표시', async () => {
  // Given: 실행시간 10개 중 1개 거부
  const rejected = dashboard({
    parseLogs: fakeParser({ runtimes: runtimesOf(10) }),
    fetchImpl: fakeServer({ posts: [{ status: 200, body: JSON.stringify({ runtimes: { accepted: 9, rejected: 1 } }) }] }),
  });

  // When
  await rejected.done;

  // Then
  assert.deepEqual(rejected.events, ['Upload complete', 'Agent Runtime Records: 9 accepted, 1 rejected', 'wait(5000)']);
  assert.deepEqual(rejected.results, [{ accepted: 9, rejected: 1 }]);
});

test('완료화면_일부도구로그읽기실패_완료문구만표시', async () => {
  // Given: 도구 1개 읽기 실패, 나머지 전부 업로드
  const unread = dashboard({ parseLogs: fakeParser({ allSourcesRead: false, failedSources: ['opencode'] }) });

  // When
  await unread.done;

  // Then
  assert.deepEqual(unread.events, ['Upload complete', 'wait(5000)']);
});

/**
 * 메뉴를 고른 직후와 같은 상태의 가짜 키보드 입력을 만든다.
 * @returns {{stdin: PassThrough, rawCalls: boolean[], menuListener: Function}}
 */
function closedMenuStdin() {
  const stdin = new PassThrough();
  const rawCalls = [];
  Object.assign(stdin, { isTTY: true, setRawMode: (on) => { rawCalls.push(on); return stdin; } });
  const menuListener = () => {};
  stdin.on('data', menuListener);
  stdin.pause();
  return { stdin, rawCalls, menuListener };
}

test('키입력방지_5초동안Enter·Esc·CtrlD무시_CtrlC는종료', async () => {
  const cases = [
    { label: 'Enter·Esc·Ctrl+D', chunks: ['\r', '\x1b', '\x04'], interrupts: 0 },
    { label: 'Ctrl+C', chunks: ['\x03'], interrupts: 1 },
    { label: 'Enter와 붙어 온 Ctrl+C', chunks: ['\r\x03'], interrupts: 1 },
  ];
  for (const { label, chunks, interrupts } of cases) {
    // Given
    const { stdin, rawCalls, menuListener } = closedMenuStdin();
    const rawAtInterrupt = [];

    // When: 대기 중에 키 입력
    const done = waitIgnoringKeys(20, { stdin, interrupt: () => rawAtInterrupt.push(rawCalls.at(-1)) });
    for (const chunk of chunks) stdin.write(Buffer.from(chunk));
    await done;

    // Then: 터미널 상태 원상 복구
    assert.deepEqual(rawAtInterrupt, Array(interrupts).fill(false), label);
    assert.equal(rawCalls[0], true, label);
    assert.equal(rawCalls.at(-1), false, label);
    assert.deepEqual(stdin.listeners('data'), [menuListener], label);
    assert.equal(stdin.isPaused(), true, label);

    // 메뉴로 넘어간 키 없음
    const leaked = [];
    stdin.on('data', (chunk) => leaked.push(String(chunk)));
    stdin.resume();
    await new Promise(setImmediate);
    assert.deepEqual(leaked, [], label);
  }
});

test('완료화면_대시보드의SyncNow에서만표시', () => {
  // Given: index.js 소스 코드
  const src = readFileSync(new URL('../src/index.js', import.meta.url), 'utf8');
  const runSyncBody = src.slice(src.indexOf('async function runSync('), src.indexOf('async function runAdvanced('));

  // When
  const wired = src.split('\n').filter((line) => line.includes('runDashboardSync(runSync)'));

  // Then
  assert.match(runSyncBody, /return exclusive\(/);
  assert.match(src, /import \{[^}]*\brunDashboardSync\b[^}]*\} from '\.\/sync-flow\.js'/);
  assert.equal(wired.length, 1);
  assert.match(wired[0], /action === 'sync'/);
  assert.doesNotMatch(src, /Upload complete|Agent Runtime Records/);
});
