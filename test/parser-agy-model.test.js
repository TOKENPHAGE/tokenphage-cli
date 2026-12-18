import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { localDateOf } from '../src/lib/dates.js';
import { parseLogs } from '../src/parser.js';
import { runSyncFlow } from '../src/sync-flow.js';
import { normalizeAgyModel } from '../src/parsers/agy/model.js';

// ── 단위: 모델 이름 정규화 ────────────────────────────────────────────────

test('normalizeAgyModel: 추론 강도 접미사를 떼어 기본 모델 이름으로 모은다', () => {
  const cases = [
    ['gemini-4-neon-high', 'gemini-4-neon'],
    ['gemini-4-neon-medium', 'gemini-4-neon'],
    ['gemini-4-neon-low', 'gemini-4-neon'],
    ['gemini-4-neon-minimal', 'gemini-4-neon'],
    ['gemini-4-neon-xhigh', 'gemini-4-neon'],
    ['gemini-4-neon-max', 'gemini-4-neon'],
    ['gemini-4-neon', 'gemini-4-neon'], // 접미사 없는 이름은 그대로
    ['gemini-4-hydrogen-tiered-high', 'gemini-4-hydrogen'], // -tiered도 함께 뗀다
    ['gemini-4-hydrogen-tiered-xhigh', 'gemini-4-hydrogen'],
    ['gemini-4-hydrogen-medium', 'gemini-4-hydrogen'],
    ['gemini-3.8-flash-high', 'gemini-3.8-flash'],
    ['gemini-3.8-flash-medium', 'gemini-3.8-flash'],
    ['GEMINI-4-NEON-HIGH', 'GEMINI-4-NEON'], // 대소문자 무시, 원래 표기는 유지
  ];
  for (const [input, expected] of cases) assert.equal(normalizeAgyModel(input), expected, input);
});

test('normalizeAgyModel: 강도가 아닌 변형과 이상한 값은 건드리지 않는다', () => {
  assert.equal(normalizeAgyModel('gemini-4-hydrogen-sonar'), 'gemini-4-hydrogen-sonar'); // 다른 모델
  assert.equal(normalizeAgyModel('gemini-3.5-flash-lite'), 'gemini-3.5-flash-lite');
  assert.equal(normalizeAgyModel('gemini-4-highland'), 'gemini-4-highland'); // 단어 일부는 강도가 아니다
  assert.equal(normalizeAgyModel('gemini-4-neon-high-preview'), 'gemini-4-neon-high-preview'); // 끝이 아니면 유지
  assert.equal(normalizeAgyModel('agy-model-7'), 'agy-model-7'); // 이름을 못 찾은 모델 ID 표기
  assert.equal(normalizeAgyModel('high'), 'high'); // 접두 하이픈이 없으면 접미사가 아니다
  assert.equal(normalizeAgyModel('-high'), '-high'); // 떼면 빈 문자열이 되는 값은 그대로
  assert.equal(normalizeAgyModel(null), null);
  assert.equal(normalizeAgyModel(undefined), undefined);
});

// ── 통합: 임의로 만든 AGY DB·transcript로 파싱부터 전송 payload까지 ──────────

// AGY steps.metadata는 protobuf다. 테스트용 최소 인코더.
function varint(n) {
  const out = [];
  let v = BigInt(n);
  do {
    let b = Number(v & 127n);
    v >>= 7n;
    if (v > 0n) b |= 128;
    out.push(b);
  } while (v > 0n);
  return out;
}
const int = (field, n) => [...varint(field * 8), ...varint(n)];
const bytes = (field, payload) => [...varint(field * 8 + 2), ...varint(payload.length), ...payload];
const str = (field, s) => bytes(field, [...Buffer.from(s)]);
const timestamp = (sec) => int(1, sec);

/** steps 한 줄의 metadata: 1=생성 시각, 8=완료 시각, 9=usage(1 모델 ID, 2 입력, 3 출력, 4 캐시 쓰기, 5 캐시 읽기). */
function stepMeta({ created, completed, usage }) {
  const parts = [...bytes(1, timestamp(created))];
  if (completed !== undefined) parts.push(...bytes(8, timestamp(completed)));
  if (usage) {
    const { modelId, input, output, cacheWrite, cacheRead } = usage;
    const u = [...int(1, modelId)];
    if (input !== undefined) u.push(...int(2, input));
    if (output !== undefined) u.push(...int(3, output));
    if (cacheWrite !== undefined) u.push(...int(4, cacheWrite));
    if (cacheRead !== undefined) u.push(...int(5, cacheRead));
    parts.push(...bytes(9, u));
  }
  return Buffer.from(parts);
}

/** gen_metadata 한 줄: data.1(request).4(model).1 = 모델 ID, data.1.19 = 모델 이름. */
const genMeta = (modelId, name) => Buffer.from(bytes(1, [...bytes(4, int(1, modelId)), ...str(19, name)]));

const USER_INPUT = 14;
const PLANNER_RESPONSE = 15;

function createConversationDb(path, steps, names) {
  const db = new Database(path);
  db.exec('CREATE TABLE steps(idx INTEGER, step_type INTEGER, metadata BLOB); CREATE TABLE gen_metadata(data BLOB)');
  const insertStep = db.prepare('INSERT INTO steps VALUES (?,?,?)');
  for (const { idx, type, ...meta } of steps) insertStep.run(idx, type, stepMeta(meta));
  const insertName = db.prepare('INSERT INTO gen_metadata VALUES (?)');
  for (const [modelId, name] of names) insertName.run(genMeta(modelId, name));
  db.close();
}

test('AGY: 추론 강도별로 갈라진 모델(neon-high·medium 등)을 하나로 합쳐 토큰·실행시간을 보낸다', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'agy-model-test-'));
  const previousHome = process.env.TOKENPHAGE_AGY_HOME;
  process.env.TOKENPHAGE_AGY_HOME = home;
  t.after(async () => {
    if (previousHome === undefined) delete process.env.TOKENPHAGE_AGY_HOME;
    else process.env.TOKENPHAGE_AGY_HOME = previousHome;
    await rm(home, { recursive: true, force: true });
  });

  // 정오(UTC) 근처라 어느 시간대에서도 모든 이벤트가 같은 로컬 날짜에 들어간다.
  const base = Date.parse('2026-12-01T12:00:00Z') / 1000;
  const at = (s) => new Date((base + s) * 1000).toISOString();
  const date = localDateOf(at(0));

  await mkdir(join(home, 'conversations'), { recursive: true });

  // 대화 A: transcript + DB. 모델 이름은 transcript(1·2단계)와 gen_metadata(3단계)에서 온다.
  const logs = join(home, 'brain', 'conv-a', '.system_generated', 'logs');
  await mkdir(logs, { recursive: true });
  await writeFile(join(logs, 'transcript.jsonl'), [
    { step_index: 1, model: 'gemini-4-neon-high', created_at: at(101), input_tokens: 10, output_tokens: 5 },
    { step_index: 2, model: 'gemini-4-neon-medium', created_at: at(103), input_tokens: 20, output_tokens: 6 },
    // DB에 없는 transcript 전용 단계
    { step_index: 9, model: 'gemini-3.8-flash-high', created_at: at(120), input_tokens: 4, output_tokens: 4 },
  ].map((r) => JSON.stringify(r)).join('\n'));
  createConversationDb(join(home, 'conversations', 'conv-a.db'), [
    { idx: 0, type: USER_INPUT, created: base + 100 },
    { idx: 1, type: PLANNER_RESPONSE, created: base + 101, completed: base + 103,
      usage: { modelId: 1, input: 10, output: 5, cacheWrite: 2, cacheRead: 3 } },
    { idx: 2, type: PLANNER_RESPONSE, created: base + 103, completed: base + 106,
      usage: { modelId: 2, input: 20, output: 6 } },
    { idx: 3, type: PLANNER_RESPONSE, created: base + 107, completed: base + 110,
      usage: { modelId: 3, input: 7, output: 1 } },
  ], [[3, 'gemini-4-hydrogen-tiered-xhigh']]);

  // 대화 B: DB만 있다. 모든 이름이 gen_metadata에서 온다.
  createConversationDb(join(home, 'conversations', 'conv-b.db'), [
    { idx: 0, type: USER_INPUT, created: base + 200 },
    { idx: 1, type: PLANNER_RESPONSE, created: base + 201, completed: base + 204,
      usage: { modelId: 5, input: 100, output: 50 } },
    { idx: 2, type: PLANNER_RESPONSE, created: base + 204, completed: base + 205,
      usage: { modelId: 6, input: 1, output: 1 } },
    { idx: 3, type: PLANNER_RESPONSE, created: base + 205, completed: base + 207,
      usage: { modelId: 7, input: 3, output: 3 } },
    { idx: 4, type: PLANNER_RESPONSE, created: base + 207, completed: base + 208,
      usage: { modelId: 8, input: 6, output: 2 } },
  ], [
    [5, 'gemini-4-neon'],
    [6, 'gemini-4-hydrogen-medium'],
    [7, 'gemini-4-hydrogen-sonar'],
    [8, 'gemini-3.8-flash-medium'],
  ]);

  const byModel = (a, b) => a.model.localeCompare(b.model);
  const expectedRecords = [
    { date, model: 'gemini-3.8-flash', inputTok: 10, outputTok: 6, cacheReadTok: 0, cacheCreateTok: 0 },
    { date, model: 'gemini-4-hydrogen', inputTok: 8, outputTok: 2, cacheReadTok: 0, cacheCreateTok: 0 },
    { date, model: 'gemini-4-hydrogen-sonar', inputTok: 3, outputTok: 3, cacheReadTok: 0, cacheCreateTok: 0 },
    { date, model: 'gemini-4-neon', inputTok: 130, outputTok: 61, cacheReadTok: 3, cacheCreateTok: 2 },
  ];
  // neon: 100→107s(7s) + 200→204s(4s), hydrogen: 107→110s(3s) + 204→205s(1s), sonar: 205→207s, flash: 207→208s
  const expectedRuntimes = [
    { date, source: 'agy', model: 'gemini-3.8-flash', runtimeMs: 1000 },
    { date, source: 'agy', model: 'gemini-4-hydrogen', runtimeMs: 4000 },
    { date, source: 'agy', model: 'gemini-4-hydrogen-sonar', runtimeMs: 2000 },
    { date, source: 'agy', model: 'gemini-4-neon', runtimeMs: 11000 },
  ];
  const isAgyModel = (row) => row.model.startsWith('gemini-');

  // 1) 파서 결과: 날짜×모델마다 한 줄, 강도 접미사가 남은 이름은 없다.
  const parsed = await parseLogs();
  assert.deepEqual(parsed.records.filter(isAgyModel).sort(byModel), expectedRecords);
  assert.deepEqual(parsed.runtimes.filter((row) => row.source === 'agy').sort(byModel), expectedRuntimes);
  for (const row of [...parsed.records.filter(isAgyModel), ...parsed.runtimes.filter((r) => r.source === 'agy')]) {
    assert.doesNotMatch(row.model, /-(?:tiered|minimal|low|medium|high|xhigh|max)$/, row.model);
  }
  assert.ok(!parsed.failedSources.includes('agy'));

  // 2) 서버로 가는 payload에도 합쳐진 이름만 담긴다.
  const payloads = [];
  await runSyncFlow({
    deviceId: '013cc5eb-b623-4175-a096-8a7145c47815', apiBase: 'https://example.test', token: 'test',
    parseLogs, version: 'test', readConfig: () => ({}), writeConfig() {}, log() {},
    fetchImpl: async (_, init) => {
      const payload = JSON.parse(init.body);
      payloads.push(payload);
      return { ok: true, text: async () => JSON.stringify({ runtimes: { accepted: payload.runtimes.length, rejected: 0 } }) };
    },
  });
  const sentRecords = payloads.flatMap((p) => p.records).filter(isAgyModel).sort(byModel);
  const sentRuntimes = payloads.flatMap((p) => p.runtimes).filter((row) => row.source === 'agy').sort(byModel);
  assert.deepEqual(sentRecords, expectedRecords);
  assert.deepEqual(sentRuntimes, expectedRuntimes);
});
