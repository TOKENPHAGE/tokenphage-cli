import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { localDateOf } from '../src/lib/dates.js';
import { parseAgyFiles } from '../src/parsers/agy.js';
import { createAgyRuntimeCollector } from '../src/runtime/agy.js';
import { createAgyDb, genData, stepMeta } from './helpers/agy-db.js';

// AGY 실행시간: steps의 턴과 gen_metadata의 모델 이름만 본다. 타임라인 규칙은 runtime-timeline 테스트.

const T0 = new Date(2026, 5, 10, 9, 0).getTime();
const sec = (s) => T0 + s * 1000;
const DATE = localDateOf(new Date(T0));
const USER_INPUT = 14;
const RESPONSE = 15;
const TOOL = 132;

let dir;
let seq = 0;
before(() => { dir = mkdtempSync(join(tmpdir(), 'tp-rt-agy-')); });
after(() => { rmSync(dir, { recursive: true, force: true }); });

const dbPath = () => join(dir, `conversation-${seq++}.db`);

/** 사용자 입력 → 응답 → 도구 → 응답 → 미완료 응답. 응답 모델(7)의 이름은 gen 줄의 #19. */
function sevenSecondTurnDb() {
  const step = (idx, type, meta) => ({ idx, type, metadata: stepMeta({ executionId: 'exec-1', ...meta }) });
  return createAgyDb(dbPath(), {
    steps: [
      step(0, USER_INPUT, { created: sec(24) }),
      step(1, RESPONSE, { created: sec(25), completed: sec(27), modelId: 7 }),
      step(2, TOOL, { created: sec(27), completed: sec(29), tool: true }),
      step(3, RESPONSE, { created: sec(29), completed: sec(31), modelId: 7 }),
      step(4, RESPONSE, { created: sec(32), modelId: 7 }),
    ],
    gens: [{ idx: 0, data: genData({ stepIndices: [1], modelId: 7, usage: { input: 4 }, name: 'gemini-4-neon' }) }],
  });
}

async function collect(files) {
  const collector = createAgyRuntimeCollector();
  const original = console.warn;
  console.warn = () => {};
  try {
    await parseAgyFiles(files, collector.onRecord, collector.onReadError);
  } finally {
    console.warn = original;
  }
  return collector.result();
}

test('agy추출_입력응답도구응답_7000ms이고미완료응답제외', async () => {
  // Given
  const file = sevenSecondTurnDb();

  // When
  const { rows, ok } = await collect([file]);

  // Then: 입력 24초부터 마지막 응답 31초까지. 완료 시각 없는 응답은 뺀다
  assert.deepEqual(rows, [{ date: DATE, source: 'agy', model: 'gemini-4-neon', runtimeMs: 7000 }]);
  assert.equal(ok, true);
});

test('agy추출_정상DB와깨진DB_정상DB줄유지하고ok는false', async () => {
  // Given
  const broken = dbPath();
  writeFileSync(broken, 'not a sqlite file');

  // When
  const { rows, ok } = await collect([sevenSecondTurnDb(), broken]);

  // Then: 원장이 전진하지 않게 실패로 알리되, 읽은 DB의 줄은 남긴다
  assert.deepEqual(rows, [{ date: DATE, source: 'agy', model: 'gemini-4-neon', runtimeMs: 7000 }]);
  assert.equal(ok, false);
});

test('agy추출_이름없는모델응답뿐인턴_그턴만빠짐', async () => {
  // Given: 이름 있는 모델(7)의 3초 턴과, 이름을 찾을 수 없는 모델(99) 응답뿐인 턴
  const file = createAgyDb(dbPath(), {
    steps: [
      { idx: 0, type: USER_INPUT, metadata: stepMeta({ created: sec(0), executionId: 'exec-a' }) },
      { idx: 1, type: RESPONSE, metadata: stepMeta({ created: sec(1), completed: sec(3), modelId: 7, executionId: 'exec-a' }) },
      { idx: 2, type: USER_INPUT, metadata: stepMeta({ created: sec(10), executionId: 'exec-b' }) },
      { idx: 3, type: RESPONSE, metadata: stepMeta({ created: sec(11), completed: sec(15), modelId: 99, executionId: 'exec-b' }) },
    ],
    gens: [{ idx: 0, data: genData({ stepIndices: [1], modelId: 7, usage: { input: 4 }, name: 'gemini-4-neon' }) }],
  });

  // When
  const { rows, ok } = await collect([file]);

  // Then: 가짜 이름 줄 없이 이름 있는 턴만 남는다
  assert.deepEqual(rows, [{ date: DATE, source: 'agy', model: 'gemini-4-neon', runtimeMs: 3000 }]);
  assert.equal(ok, true);
});
