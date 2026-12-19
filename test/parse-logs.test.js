import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseLogs } from '../src/parser.js';

// parseLogs가 키 합집합을 쓰고 runtimeFull·onFound를 읽기 단계로 넘기는지 본다. 규칙 자체는 token-range·runtime-logs 테스트 몫.
// 읽기 단계를 대역으로 넣어 파일 시스템·환경변수를 건드리지 않는다.

const MODEL = 'shared-model';
const entry = (source, inputTok) => ({ source, date: '2026-06-10', model: MODEL, inputTok, outputTok: 1, cacheReadTok: 2, cacheCreateTok: 3 });
const ENTRIES = [entry('codex', 100), entry('agy', 4)];
const RUNTIMES = [{ date: '2026-06-10', source: 'codex', model: MODEL, runtimeMs: 20_000 }];

/** 읽기 대역: 받은 범위를 기록하고 정한 로그를 돌려준다. */
function fakeRead() {
  const read = async (range) => {
    read.ranges.push(range);
    return { entries: ENTRIES, runtimes: RUNTIMES, allSourcesRead: true, failedSources: [], readSources: ['codex', 'agy'] };
  };
  read.ranges = [];
  return read;
}

test('parseLogs_한도구만구간에들어감_그키레코드는두도구합_readSources전달', async () => {
  // Given: Codex는 6/11부터(6/10은 구간 밖), AGY는 원장에 행 없음(전체 기간)
  const fromOf = (source) => ({ codex: '2026-06-11' })[source] ?? null;

  // When
  const { records, readSources } = await parseLogs({ fromOf }, fakeRead());

  // Then: AGY 구간에 들어간 키라 Codex 몫까지 합쳐 보낸다
  assert.deepEqual(records, [{ date: '2026-06-10', model: MODEL, inputTok: 104, outputTok: 2, cacheReadTok: 4, cacheCreateTok: 6 }]);
  assert.deepEqual(readSources, ['codex', 'agy']);
  // 두 도구 모두 구간 밖이면 그 키는 보내지 않는다
  assert.deepEqual((await parseLogs({ fromOf: () => '2026-06-11' }, fakeRead())).records, []);
});

test('parseLogs_runtimeFull_읽기단계에범위를그대로넘김', async () => {
  // Given
  const fromOf = (source) => ({ codex: '2026-06-11' })[source] ?? null;
  const read = fakeRead();

  // When
  const full = await parseLogs({ fromOf, runtimeFull: true }, read);
  await parseLogs({ fromOf }, read);

  // Then: 실행시간 거르기는 읽기 단계 몫이라 같은 fromOf와 runtimeFull을 넘기고, 받은 실행시간을 그대로 돌려준다
  assert.deepEqual(read.ranges, [{ fromOf, runtimeFull: true }, { fromOf, runtimeFull: false }]);
  assert.deepEqual(full.runtimes, RUNTIMES);
});

test('parseLogs_onFound_읽기단계에넘김', async () => {
  // Given: 로그 경로를 찾았다며 도구별 파일 수를 알리는 읽기 대역
  const counts = { claude: 2, codex: 0, opencode: 0, agy: 1 };
  const read = async (_range, onFound) => {
    onFound(counts);
    return { entries: [], runtimes: [], allSourcesRead: true, failedSources: [], readSources: [] };
  };
  const found = [];

  // When
  await parseLogs({ onFound: (c) => found.push(c) }, read);

  // Then: 진행 표시가 파일 수를 받도록 그대로 넘긴다(빠지면 화면에서 파일 수만 조용히 사라짐)
  assert.deepEqual(found, [counts]);
});

test('parseLogs_읽기실패도구_failedSources와allSourcesRead전달', async () => {
  // Given: AGY를 읽지 못한 읽기 결과
  const read = async () => ({ entries: [], runtimes: [], allSourcesRead: false, failedSources: ['agy'], readSources: ['codex'] });

  // When
  const { allSourcesRead, failedSources, readSources } = await parseLogs({}, read);

  // Then: sync가 이 값으로 그 도구의 원장을 전진시키지 않는다
  assert.deepEqual({ allSourcesRead, failedSources, readSources }, { allSourcesRead: false, failedSources: ['agy'], readSources: ['codex'] });
});
