import { test } from 'node:test';
import assert from 'node:assert/strict';
import { entriesInRange } from '../src/lib/token-range.js';
import { aggregateRecords } from '../src/parser.js';

// 토큰 키 합집합 규칙 테스트.
// 서버 토큰 표는 (기기, 날짜, 모델) 한 줄을 덮어써 도구 구분이 없으므로,
// 어느 도구의 구간에든 들어간 날짜|모델 키는 모든 도구의 항목을 합쳐 보내야 서버 값이 줄지 않는다.
//
// 테스트 목록:
//  1. 한도구만구간에들어감_그키는두도구합                (성공)
//  2. 어느도구구간에도안들어감_그키없음                  (실패 입력)
//  3. 시작날짜당일포함_전날제외                          (경계)
//  4. 시작날짜null_그도구전체기간                        (엣지)
//  5. 같은날짜다른모델_키별로따로판단                     (엣지)

const entry = (source, date, model, inputTok) => ({ source, date, model, inputTok, outputTok: 0, cacheReadTok: 0, cacheCreateTok: 0 });

/** 도구별 시작 날짜 표로 fromOf를 만든다. 표에 없는 도구는 전체 기간(null). */
const fromOf = (starts) => (source) => starts[source] ?? null;

/** 보낼 레코드를 [날짜, 모델, inputTok]로 줄인다. */
const recordsOf = (entries, starts) => aggregateRecords(entriesInRange(entries, fromOf(starts)))
  .map((r) => [r.date, r.model, r.inputTok])
  .sort();

test('한도구만구간에들어감_그키는두도구합', () => {
  // Given: 12-10에 Claude Code와 opencode가 같은 모델을 씀. Claude는 12-10부터, opencode는 12-12부터
  const entries = [entry('claude', '2026-12-10', 'm', 3), entry('opencode', '2026-12-10', 'm', 4)];

  // When
  const records = recordsOf(entries, { claude: '2026-12-10', opencode: '2026-12-12' });

  // Then: opencode 구간 밖이어도 그 키는 두 도구 합으로 보낸다(Claude 몫만 보내면 서버 합을 작게 덮어씀)
  assert.deepEqual(records, [['2026-12-10', 'm', 7]]);
});

test('어느도구구간에도안들어감_그키없음', () => {
  // Given: 12-09 항목. 두 도구 모두 12-10부터
  const entries = [
    entry('claude', '2026-12-09', 'm', 1),
    entry('codex', '2026-12-09', 'm', 2),
    entry('claude', '2026-12-10', 'm', 5),
  ];

  // When
  const records = recordsOf(entries, { claude: '2026-12-10', codex: '2026-12-10' });

  // Then
  assert.deepEqual(records, [['2026-12-10', 'm', 5]]);
});

test('시작날짜당일포함_전날제외', () => {
  // Given: 한 도구의 전날·당일·다음날
  const entries = ['2026-12-09', '2026-12-10', '2026-12-11'].map((date) => entry('codex', date, 'm', 1));

  // When
  const kept = entriesInRange(entries, fromOf({ codex: '2026-12-10' }));

  // Then
  assert.deepEqual(kept.map((e) => e.date), ['2026-12-10', '2026-12-11']);
});

test('시작날짜null_그도구전체기간', () => {
  // Given: 원장에 행이 없는 agy의 오래된 항목, 행이 있는 claude의 오래된 항목
  const entries = [entry('agy', '2020-01-01', 'g', 1), entry('claude', '2020-01-01', 'c', 1)];

  // When
  const records = recordsOf(entries, { claude: '2026-12-10' });

  // Then: agy 키만 남는다
  assert.deepEqual(records, [['2020-01-01', 'g', 1]]);
});

test('같은날짜다른모델_키별로따로판단', () => {
  // Given: 12-10에 claude는 모델 a, opencode는 모델 b. opencode만 구간 밖
  const entries = [entry('claude', '2026-12-10', 'a', 1), entry('opencode', '2026-12-10', 'b', 2)];

  // When
  const records = recordsOf(entries, { claude: '2026-12-10', opencode: '2026-12-11' });

  // Then: 날짜가 같아도 모델이 다르면 다른 키다
  assert.deepEqual(records, [['2026-12-10', 'a', 1]]);
});
