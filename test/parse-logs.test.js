import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';

// parseLogs가 키 합집합·runtimeFull을 실제 경로 찾기·읽기와 잇는지 본다. 규칙 자체는 token-range·runtime-logs 테스트 몫.
// HOME을 임시 폴더로 바꿔 실제 ~/.claude·~/.codex·~/.tokenphage/config.json을 읽지 않는다.

const MODEL = 'shared-model';

let home;
let parseLogs;
let parseCodexFiles;
let parseAgyFiles;
let codexFile;
let agyFile;
const savedEnv = {};

const localMs = (day, s) => new Date(2026, 5, day, 9, 0, s).getTime();
const iso = (day, s) => new Date(localMs(day, s)).toISOString();

function writeLines(relPath, lines) {
  const file = join(home, relPath);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, lines.join('\n') + '\n');
  return file;
}

before(async () => {
  home = mkdtempSync(join(tmpdir(), 'tp-parse-logs-'));
  for (const key of ['HOME', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'CODEX_HOME', 'TOKENPHAGE_AGY_HOME']) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
  process.env.HOME = home;

  // 6/10에 Codex(20초 한 턴)와 AGY가 같은 모델을 씀
  const line = (s, type, payload) => JSON.stringify({ timestamp: iso(10, s), type, payload });
  const usage = { input_tokens: 100, cached_input_tokens: 0, output_tokens: 7, reasoning_output_tokens: 0, total_tokens: 107 };
  codexFile = writeLines('.codex/sessions/rollout.jsonl', [
    line(0, 'session_meta', { id: 'x1', timestamp: iso(10, 0), cwd: '/w', originator: 'codex_cli_rs', cli_version: '0.120.0', source: 'cli' }),
    line(0, 'event_msg', { type: 'task_started', turn_id: 'turn1' }),
    line(0, 'turn_context', { turn_id: 'turn1', model: MODEL }),
    line(20, 'response_item', { type: 'message', role: 'assistant', content: [] }),
    line(20, 'event_msg', { type: 'token_count', info: { total_token_usage: usage, last_token_usage: usage } }),
    line(21, 'event_msg', { type: 'task_complete', turn_id: 'turn1' }),
  ]);
  agyFile = writeLines('.gemini/antigravity-cli/brain/s1/.system_generated/logs/transcript.jsonl', [
    JSON.stringify({ step_index: 1, model: MODEL, created_at: iso(10, 0), input_tokens: 4, output_tokens: 2 }),
  ]);

  // HOME을 바꾼 뒤에 불러와야 auth.js의 설정 경로도 임시 폴더를 가리킨다
  ({ parseLogs } = await import('../src/parser.js'));
  ({ parseCodexFiles } = await import('../src/parsers/codex.js'));
  ({ parseAgyFiles } = await import('../src/parsers/agy.js'));
});

after(() => {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(home, { recursive: true, force: true });
});

test('parseLogs_한도구만구간에들어감_그키레코드는두도구합_readSources전달', async () => {
  // Given: Codex는 6/11부터(6/10은 구간 밖), AGY는 원장에 행 없음(전체 기간)
  const fromOf = (source) => ({ codex: '2026-06-11' })[source] ?? null;
  const [codexEntry] = await parseCodexFiles([codexFile]);
  const [agyEntry] = await parseAgyFiles([{ transcript: agyFile }]);

  // When
  const { records, readSources } = await parseLogs({ fromOf });

  // Then: AGY 구간에 들어간 키라 Codex 몫까지 합쳐 보낸다
  assert.deepEqual(records, [{
    date: '2026-06-10',
    model: MODEL,
    inputTok: codexEntry.inputTok + agyEntry.inputTok,
    outputTok: codexEntry.outputTok + agyEntry.outputTok,
    cacheReadTok: codexEntry.cacheReadTok + agyEntry.cacheReadTok,
    cacheCreateTok: codexEntry.cacheCreateTok + agyEntry.cacheCreateTok,
  }]);
  assert.deepEqual(readSources, ['codex', 'agy']);
  // 두 도구 모두 구간 밖이면 그 키는 보내지 않는다
  assert.deepEqual((await parseLogs({ fromOf: () => '2026-06-11' })).records, []);
});

test('parseLogs_runtimeFull_구간밖실행시간도전체기간', async () => {
  // Given: Codex 실행시간(6/10)이 Codex 구간(6/11부터) 밖
  const fromOf = (source) => ({ codex: '2026-06-11' })[source] ?? null;

  // When
  const ranged = await parseLogs({ fromOf });
  const full = await parseLogs({ fromOf, runtimeFull: true });

  // Then: 버전이 같으면 거르고, 버전이 바뀐 sync는 전체 기간을 보낸다
  assert.deepEqual(ranged.runtimes, []);
  assert.deepEqual(full.runtimes.map((r) => [r.date, r.source, r.model]), [['2026-06-10', 'codex', MODEL]]);
});
