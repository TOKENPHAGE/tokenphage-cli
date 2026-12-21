import { test, before, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { createAgyDb, genData, stepMeta } from './helpers/agy-db.js';

// AGY 데이터 폴더 두 곳(antigravity-cli: agy CLI, antigravity: 데스크톱 앱)을 모두 찾아 읽는지 본다.
// 실제 경로 탐색을 거치도록 HOME을 임시 폴더로 바꾼다. 실제 ~/.gemini 등을 읽지 않게 경로 관련 환경변수를 비운다.

let home;
let parseLogs;

before(async () => {
  home = mkdtempSync(join(tmpdir(), 'tkpg-agy-home-'));
  process.env.HOME = home;
  process.env.USERPROFILE = home; // Windows의 os.homedir()는 HOME이 아니라 USERPROFILE을 읽는다
  for (const key of ['TOKENPHAGE_AGY_HOME', 'CODEX_HOME', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME']) delete process.env[key];
  ({ parseLogs } = await import('../src/parser.js')); // 설정 경로가 import 시점의 HOME으로 정해지므로 HOME을 바꾼 뒤 불러온다
});

beforeEach(() => {
  rmSync(join(home, '.gemini'), { recursive: true, force: true });
});

after(() => rmSync(home, { recursive: true, force: true }));

/** <HOME>/.gemini/<folder>/conversations/a.db 에 model 이름의 생성 1건(input 4, output 2)을 둔다. */
function agyDbIn(folder, model) {
  const dir = join(home, '.gemini', folder, 'conversations');
  mkdirSync(dir, { recursive: true });
  const created = new Date(2026, 10, 24, 10, 0).getTime();
  createAgyDb(join(dir, 'a.db'), {
    steps: [{ idx: 1, type: 15, metadata: stepMeta({ created, completed: created + 120_000, modelId: 7 }) }],
    gens: [{ idx: 0, data: genData({ stepIndices: [1], modelId: 7, usage: { input: 4, output: 2 }, name: model }) }],
  });
}

const record = (model) => ({ date: '2026-11-24', model, inputTok: 4, outputTok: 2, cacheReadTok: 0, cacheCreateTok: 0 });

test('parseLogs_CLI와앱폴더에DB가하나씩_둘다집계하고파일수는두폴더합', async () => {
  // Given
  agyDbIn('antigravity-cli', 'cli-model');
  agyDbIn('antigravity', 'app-model');
  const found = [];

  // When
  const { records } = await parseLogs({ onFound: (c) => found.push(c) });

  // Then
  assert.deepEqual(records.sort((a, b) => a.model.localeCompare(b.model)), [record('app-model'), record('cli-model')]);
  assert.equal(found[0].agy, 2);
});

test('parseLogs_앱폴더만있음_앱DB집계', async () => {
  // Given
  agyDbIn('antigravity', 'app-model');

  // When
  const { records } = await parseLogs();

  // Then
  assert.deepEqual(records, [record('app-model')]);
});

test('parseLogs_CLI폴더만있음_CLIDB집계', async () => {
  // Given
  agyDbIn('antigravity-cli', 'cli-model');

  // When
  const { records } = await parseLogs();

  // Then
  assert.deepEqual(records, [record('cli-model')]);
});
