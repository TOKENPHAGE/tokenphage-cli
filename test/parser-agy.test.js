import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { localDateOf } from '../src/lib/dates.js';
import { parseAgyFiles } from '../src/parsers/agy.js';
import { createAgyRuntimeCollector } from '../src/runtime/agy.js';
import { createAgyDb, field, genData, message, stepMeta, varint } from './helpers/agy-db.js';

// AGY 토큰 파서: conversations/*.db만 읽는다. 토큰·모델 이름은 gen_metadata, 날짜는 steps.

const at = (day, s = 0) => new Date(2026, 5, day, 9, 0, s).getTime();
const dateOf = (ms) => localDateOf(new Date(ms));
const USER_INPUT = 14;
const RESPONSE = 15;

let dir;
let seq = 0;
before(() => { dir = mkdtempSync(join(tmpdir(), 'tp-agy-')); });
after(() => { rmSync(dir, { recursive: true, force: true }); });

const dbPath = () => join(dir, `conversation-${seq++}.db`);

/** 응답 step 1개와 그 step을 가리키는 gen 1줄. */
function oneCallDb({ name = 'gemini-4-neon', usage = { input: 4, output: 2 } } = {}) {
  return createAgyDb(dbPath(), {
    steps: [{ idx: 1, type: RESPONSE, metadata: stepMeta({ created: at(10), completed: at(10, 2), modelId: 7 }) }],
    gens: [{ idx: 0, data: genData({ stepIndices: [1], modelId: 7, usage, name }) }],
  });
}

// console.warn을 가로채 경고 발생 여부까지 함께 단언한다.
async function captureWarnings(fn) {
  const original = console.warn;
  const warnings = [];
  console.warn = (msg) => warnings.push(String(msg));
  try {
    return { entries: await fn(), warnings };
  } finally {
    console.warn = original;
  }
}

// agy 1.5.32 실제 저장 바이트. 식별자 바이트열은 같은 길이의 x, gen_metadata는 #2, #4, #1{#3,#4,#11,#12,#17,#19,#21}만 남김.
const REAL_STEP_METADATA = Buffer.from([
  '0a0c08dea495d80610a8fa93da031802320b08e8a495d80610d0d8c3273a0c08e8a495d80610a09a9f8f01420c08e8a4',
  '95d80610a09a9f8f014a7b08fc0b10985e181a30183a1778787878787878787878787878787878787878787878784220',
  '0a09787878787878787878121378787878787878787878787878787878787878481850025a1778787878787878787878',
  '787878787878787878787878786217787878787878787878787878787878787878787878787858fc0b62247878787878',
  '78787878787878787878787878787878787878787878787878787878787878a2014e0a24787878787878787878787878',
  '787878787878787878787878787878787878787878787878100122247878787878787878787878787878787878787878',
  '78787878787878787878787878787878d201230a0f0808120b78787878787878787878780a100803120c787878787878',
  '78787878787882020c08e8a495d80610a09a9f8f019a02177878787878787878787878787878787878787878787878',
].join(''), 'hex');
const REAL_GEN_DATA = Buffer.from([
  '12010122247878787878787878787878787878787878787878787878787878787878787878787878780aca0218fc0b22',
  '7b08fc0b10985e181a30183a17787878787878787878787878787878787878787878787842200a097878787878787878',
  '78121378787878787878787878787878787878787878481850025a177878787878787878787878787878787878787878',
  '787878621778787878787878787878787878787878787878787878785a07080910c4bf9a2a62051086a2db678a018f01',
  '127b08fc0b10985e181a30183a17787878787878787878787878787878787878787878787842200a0978787878787878',
  '7878121378787878787878787878787878787878787878481850025a1778787878787878787878787878787878787878',
  '78787878621778787878787878787878787878787878787878787878782210787878787878787878787878787878789a',
  '010d67656d696e692d342d6e656f6eaa011447656d696e692034204e656f6e20284869676829',
].join(''), 'hex');
const REAL_CREATED_SECONDS = 1795510878;

test('parseAgyFiles_gen의토큰4종과19이름_호출마다한항목', async () => {
  // Given: 응답 2개(10일, 11일 23:59:59 생성·12일 완료). steps에도 같은 usage가 있고, 토큰 칸 없는 gen 줄도 있다
  const first = { input: 100, output: 20, cacheWrite: 30, cacheRead: 40 };
  const second = { input: 5, output: 6, cacheWrite: 7, cacheRead: 8 };
  const lateNight = new Date(2026, 5, 11, 23, 59, 59).getTime();
  const file = createAgyDb(dbPath(), {
    steps: [
      { idx: 0, type: USER_INPUT, metadata: stepMeta({ created: at(10) }) },
      { idx: 1, type: RESPONSE, metadata: stepMeta({ created: at(10, 1), completed: at(10, 3), modelId: 7, usage: first }) },
      { idx: 300, type: RESPONSE, metadata: stepMeta({ created: lateNight, completed: lateNight + 2000, modelId: 8, usage: second }) },
    ],
    gens: [
      { idx: 0, data: genData({ stepIndices: [1], modelId: 7, usage: first, name: 'gemini-4-neon' }) },
      { idx: 1, data: genData({ stepIndices: [300], modelId: 8, usage: second, name: 'gemini-4-flash' }) },
      { idx: 2, data: genData({ modelId: 7, name: 'gemini-4-neon' }) },
    ],
  });

  // When
  const { entries, warnings } = await captureWarnings(() => parseAgyFiles([file]));

  // Then: gen 줄마다 한 항목, 날짜는 생성 시각. steps의 같은 usage는 더하지 않는다
  assert.deepEqual(entries, [
    { date: dateOf(at(10)), model: 'gemini-4-neon', inputTok: 100, outputTok: 20, cacheReadTok: 40, cacheCreateTok: 30 },
    { date: dateOf(at(11)), model: 'gemini-4-flash', inputTok: 5, outputTok: 6, cacheReadTok: 8, cacheCreateTok: 7 },
  ]);
  assert.deepEqual(warnings, []);
});

test('parseAgyFiles_실제호출1건의원본바이트_0인칸은0', async () => {
  // Given: 헬퍼 인코더를 거치지 않은 바이트. #1.#17에 같은 usage 사본이 있다
  const file = createAgyDb(dbPath(), {
    steps: [{ idx: 1, type: RESPONSE, metadata: REAL_STEP_METADATA }],
    gens: [{ idx: 0, data: REAL_GEN_DATA }],
  });

  // When
  const { entries, warnings } = await captureWarnings(() => parseAgyFiles([file]));

  // Then: protobuf는 0인 칸을 생략하므로 cache 2종은 0. 사본은 더하지 않는다
  assert.deepEqual(entries, [{
    date: dateOf(REAL_CREATED_SECONDS * 1000), model: 'gemini-4-neon',
    inputTok: 12056, outputTok: 26, cacheReadTok: 0, cacheCreateTok: 0,
  }]);
  assert.deepEqual(warnings, []);
});

test('parseAgyFiles_19없고대응표에도없는줄_그줄만건너뜀', async () => {
  // Given: 이름 있는 호출 1개와, #19도 같은 모델 번호의 이름도 없는 호출 1개
  const file = createAgyDb(dbPath(), {
    steps: [
      { idx: 1, type: RESPONSE, metadata: stepMeta({ created: at(10), completed: at(10, 2), modelId: 7 }) },
      { idx: 2, type: RESPONSE, metadata: stepMeta({ created: at(10, 3), completed: at(10, 5), modelId: 99 }) },
    ],
    gens: [
      { idx: 0, data: genData({ stepIndices: [1], modelId: 7, usage: { input: 4 }, name: 'gemini-4-neon' }) },
      { idx: 1, data: genData({ stepIndices: [2], modelId: 99, usage: { input: 9 } }) },
    ],
  });

  // When
  const { entries, warnings } = await captureWarnings(() => parseAgyFiles([file]));

  // Then
  assert.deepEqual(entries.map((e) => [e.model, e.inputTok]), [['gemini-4-neon', 4]]);
  assert.ok(entries.every((e) => !e.model.startsWith('agy-model-')));
  assert.equal(warnings.length, 1);
});

test('parseAgyFiles_날짜를연결할steps줄없음_그줄만건너뜀', async () => {
  // Given: step 번호도 response_id도 맞는 steps 줄이 없는 gen 줄, 해독 못 하는 steps 줄을 가리키는 gen 줄
  const file = createAgyDb(dbPath(), {
    steps: [
      { idx: 1, type: RESPONSE, metadata: stepMeta({ created: at(10), completed: at(10, 2), modelId: 7, responseId: 'resp-1' }) },
      { idx: 2, type: RESPONSE, metadata: Buffer.from([10, 12, 8, 1]) },
    ],
    gens: [
      { idx: 0, data: genData({ stepIndices: [1], modelId: 7, usage: { input: 4 }, name: 'gemini-4-neon', responseId: 'resp-1' }) },
      { idx: 1, data: genData({ stepIndices: [42], modelId: 7, usage: { input: 9 }, name: 'gemini-4-neon', responseId: 'resp-x' }) },
      { idx: 2, data: genData({ stepIndices: [2], modelId: 7, usage: { input: 8 }, name: 'gemini-4-neon' }) },
    ],
  });

  // When
  const { entries, warnings } = await captureWarnings(() => parseAgyFiles([file]));

  // Then: 다른 날짜로 대신하지 않고 그 줄만 뺀다. 깨진 steps 줄 때문에 DB 전체를 버리지 않는다
  assert.deepEqual(entries.map((e) => e.inputTok), [4]);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /: 2 generation\(s\) skipped/);
});

test('parseAgyFiles_해독안되는gen줄_그줄만건너뜀', async () => {
  // Given: 길이를 12로 적고 2바이트만 있는 gen 줄과 정상 줄
  const file = createAgyDb(dbPath(), {
    steps: [{ idx: 1, type: RESPONSE, metadata: stepMeta({ created: at(10), completed: at(10, 2), modelId: 7 }) }],
    gens: [
      { idx: 0, data: Buffer.from([10, 12, 8, 1]) },
      { idx: 1, data: genData({ stepIndices: [1], modelId: 7, usage: { input: 4 }, name: 'gemini-4-neon' }) },
    ],
  });

  // When
  const { entries, warnings } = await captureWarnings(() => parseAgyFiles([file]));

  // Then
  assert.deepEqual(entries.map((e) => e.inputTok), [4]);
  assert.equal(warnings.length, 1);
});

test('parseAgyFiles_두DB에서건너뜀_경고는합계1줄', async () => {
  // Given: 이름 없는 호출만 있는 DB 2개
  const files = [oneCallDb({ name: null }), oneCallDb({ name: null })];

  // When
  const { entries, warnings } = await captureWarnings(() => parseAgyFiles(files));

  // Then
  assert.deepEqual(entries, []);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /: 2 generation\(s\) skipped/);
});

test('parseAgyFiles_깨진DB가섞임_나머지집계하고경고에경로', async () => {
  // Given: 정상, 깨진 파일, 정상
  const broken = dbPath();
  writeFileSync(broken, 'not a sqlite file');
  const files = [oneCallDb({ usage: { input: 1 } }), broken, oneCallDb({ usage: { input: 2 } })];
  const errors = [];

  // When
  const withoutCallback = await captureWarnings(() => parseAgyFiles(files));
  const withCallback = await captureWarnings(() => parseAgyFiles(files, null, (err) => errors.push(err)));

  // Then
  for (const { entries, warnings } of [withoutCallback, withCallback]) {
    assert.deepEqual(entries.map((e) => e.inputTok), [1, 2]);
    assert.equal(warnings.length, 1);
    assert.ok(warnings[0].includes('could not read'));
    assert.ok(warnings[0].includes(broken));
  }
  assert.equal(errors.length, 1);
  assert.ok(withCallback.warnings[0].includes(`(${errors[0].message})`));
});

test('parseAgyFiles_표없는DB_조용히건너뜀', async () => {
  // Given: 0바이트 DB
  const empty = dbPath();
  writeFileSync(empty, '');
  const errors = [];

  // When
  const { entries, warnings } = await captureWarnings(() => parseAgyFiles([empty], null, (err) => errors.push(err)));

  // Then
  assert.deepEqual(entries, []);
  assert.deepEqual(warnings, []);
  assert.equal(errors.length, 0);
});

test('parseAgyFiles_gen_metadata나steps없는DB_개수를경고1줄', async () => {
  // Given: gen_metadata만 있는 DB와 steps만 있는 DB
  const genOnly = createAgyDb(dbPath(), { gens: [{ idx: 0, data: genData({ stepIndices: [1], modelId: 7, usage: { input: 4 }, name: 'm' }) }] });
  const stepsOnly = createAgyDb(dbPath(), { steps: [{ idx: 1, type: RESPONSE, metadata: stepMeta({ created: at(10), modelId: 7 }) }] });
  const errors = [];

  // When
  const { entries, warnings } = await captureWarnings(() => parseAgyFiles([genOnly, stepsOnly], null, (err) => errors.push(err)));

  // Then: 읽기 실패로 치지 않는다(원장 전진)
  assert.deepEqual(entries, []);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /: 2 database\(s\) have no gen_metadata or steps table/);
  assert.equal(errors.length, 0);
});

test('parseAgyFiles_19없는줄_같은모델번호의처음이름', async () => {
  // Given: 같은 모델 번호의 gen 줄 3개. 첫 줄은 토큰만 있고 #19가 없다. 셋째 줄은 토큰과 다른 이름이 있다
  const file = createAgyDb(dbPath(), {
    steps: [{ idx: 1, type: RESPONSE, metadata: stepMeta({ created: at(10), completed: at(10, 2), modelId: 7 }) }],
    gens: [
      { idx: 1, data: genData({ stepIndices: [1], modelId: 7, usage: { input: 4 } }) },
      { idx: 2, data: genData({ modelId: 7, name: 'model-a' }) },
      { idx: 3, data: genData({ stepIndices: [1], modelId: 7, usage: { input: 9 }, name: 'model-b' }) },
    ],
  });

  // When
  const { entries, warnings } = await captureWarnings(() => parseAgyFiles([file]));

  // Then: #19가 없으면 처음 이름, 있으면 그 줄의 이름
  assert.deepEqual(entries.map((e) => [e.inputTok, e.model]), [[4, 'model-a'], [9, 'model-b']]);
  assert.deepEqual(warnings, []);
});

test('parseAgyFiles_sqlite로드실패_경고1줄후빈목록', async () => {
  // Given: better-sqlite3를 불러오지 못한다
  const files = [dbPath(), dbPath(), dbPath()];
  const errors = [];
  const loadSqlite = () => Promise.reject(new Error('no prebuilt binary'));

  // When
  const { entries, warnings } = await captureWarnings(() => parseAgyFiles(files, null, (err) => errors.push(err), loadSqlite));
  const noFiles = await captureWarnings(() => parseAgyFiles([], null, (err) => errors.push(err), loadSqlite));

  // Then: 파일마다 경고하지 않고, 읽기 실패로 알려 원장이 전진하지 않게 한다. AGY 미설치(파일 0개)면 불러오지 않는다
  assert.deepEqual(entries, []);
  assert.equal(warnings.length, 1);
  assert.ok(warnings[0].includes('could not load better-sqlite3 (no prebuilt binary)'));
  assert.equal(errors.length, 1);
  assert.deepEqual(noFiles, { entries: [], warnings: [] });
});

test('parseAgyFiles_step번호없는gen줄_response_id로날짜연결', async () => {
  // Given: 최상위 #2가 없는 gen 줄. response_id가 같은 steps 줄은 11일
  const file = createAgyDb(dbPath(), {
    steps: [
      { idx: 1, type: RESPONSE, metadata: stepMeta({ created: at(10), completed: at(10, 2), modelId: 7, responseId: 'resp-a' }) },
      { idx: 2, type: RESPONSE, metadata: stepMeta({ created: at(11), completed: at(11, 2), modelId: 7, responseId: 'resp-b' }) },
    ],
    gens: [{ idx: 0, data: genData({ modelId: 7, usage: { input: 4 }, name: 'gemini-4-neon', responseId: 'resp-b' }) }],
  });

  // When
  const { entries, warnings } = await captureWarnings(() => parseAgyFiles([file]));

  // Then
  assert.deepEqual(entries.map((e) => e.date), [dateOf(at(11))]);
  assert.deepEqual(warnings, []);
});

test('parseAgyFiles_실제응답원본바이트_실행시간은나노초까지', async () => {
  // Given: 헬퍼 인코더를 거치지 않은 바이트. 생성 {1795510878초, 994377000나노초}, 완료 {1795510888초, 300404000나노초}
  const file = createAgyDb(dbPath(), {
    steps: [{ idx: 1, type: RESPONSE, metadata: REAL_STEP_METADATA }],
    gens: [{ idx: 0, data: REAL_GEN_DATA }],
  });
  const collector = createAgyRuntimeCollector();

  // When
  await parseAgyFiles([file], collector.onRecord, collector.onReadError);

  // Then: 9.306027초
  assert.deepEqual(collector.result().rows, [
    { date: dateOf(REAL_CREATED_SECONDS * 1000), source: 'agy', model: 'gemini-4-neon', runtimeMs: 9306 },
  ]);
});

test('parseAgyFiles_로컬자정직후생성_그로컬날짜', async () => {
  // Given: 로컬 시각 6월 12일 00:00:01에 생성된 호출
  const created = new Date(2026, 5, 12, 0, 0, 1).getTime();
  const file = createAgyDb(dbPath(), {
    steps: [{ idx: 1, type: RESPONSE, metadata: stepMeta({ created, completed: created + 2000, modelId: 7 }) }],
    gens: [{ idx: 0, data: genData({ stepIndices: [1], modelId: 7, usage: { input: 4 }, name: 'gemini-4-neon' }) }],
  });

  // When
  const { entries } = await captureWarnings(() => parseAgyFiles([file]));

  // Then: 원장의 lastSyncDate와 같은 로컬 날짜
  assert.deepEqual(entries.map((e) => e.date), ['2026-06-12']);
});

test('parseAgyFiles_토큰칸에uint64최대값_그줄만건너뜀', async () => {
  // Given: input(#1.#4.#2)이 2^64-1(미설정 값)인 gen 줄과 정상 줄
  const unsetInput = Buffer.from([0x10, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x01]);
  const file = createAgyDb(dbPath(), {
    steps: [{ idx: 1, type: RESPONSE, metadata: stepMeta({ created: at(10), completed: at(10, 2), modelId: 7 }) }],
    gens: [
      { idx: 0, data: message(field(2, varint(1)), field(1, message(field(3, 7), field(4, message(field(1, 7), unsetInput)), field(19, 'gemini-4-neon')))) },
      { idx: 1, data: genData({ stepIndices: [1], modelId: 7, usage: { input: 4 }, name: 'gemini-4-neon' }) },
    ],
  });

  // When
  const { entries, warnings } = await captureWarnings(() => parseAgyFiles([file]));

  // Then: 서버로 1.8e19 같은 값을 보내지 않는다
  assert.deepEqual(entries.map((e) => e.inputTok), [4]);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /: 1 generation\(s\) skipped/);
});
