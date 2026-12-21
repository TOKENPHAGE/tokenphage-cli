import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createChecklist } from '../src/checklist.js';

// 수동 sync 단계 표시(체크리스트) 테스트. 가짜 출력 스트림과 가짜 타이머·시계로 실제 터미널·시간을 쓰지 않는다.
// 테스트 프로세스는 TTY가 아니라 chalk 색이 꺼져 있어 출력에 색 코드가 없다.
//
// 테스트 목록:
//  1. 체크리스트_TTY_대기○_진행스피너와경과시간_완료✓와걸린시간                  (성공)
//  2. 체크리스트_단계실패_✗고정_뒤단계○유지_같은예외_end후그리지않음              (실패)
//  3. 체크리스트_진행중log는모았다가end에블록아래로_건너뜀–_메모는줄끝            (엣지)
//  4. 체크리스트_비TTY·CI·dumb·옵트아웃이면제목한줄씩_log즉시_CI=false는표시       (경계: hook 자동 sync는 비TTY)
//  5. 체크리스트_그리는중console.warn은모았다가end에블록아래로_end후원래대로          (엣지: opencode 파서가 직접 찍는 경고)

const TITLES = ['Checking server', 'Parsing local logs', 'Uploading to server'];
const NO_WRAP = '\x1b[?7l'; // 그리는 동안 자동 줄바꿈 끄기(긴 줄이 접히면 다시 그릴 줄 수가 어긋남)
const WRAP = '\x1b[?7h';

/** 쓰기를 기록하는 가짜 출력 스트림. */
function fakeStream(isTTY) {
  const chunks = [];
  return { isTTY, chunks, write: (chunk) => { chunks.push(chunk); return true; } };
}

/** 마지막으로 그린 블록의 줄들(커서 이동·지우기·줄바꿈 설정 코드는 뺀다). */
const screen = (stream) => stream.chunks.at(-1).replace(/\x1b\[\?7[lh]|\x1b\[\d+A|\x1b\[J/g, '').split('\n').filter(Boolean);

/** 밖에서 끝낼 수 있는 작업. */
function pendingTask() {
  const task = () => new Promise((resolve, reject) => Object.assign(task, { resolve, reject }));
  return task;
}

test('체크리스트_TTY_대기○_진행스피너와경과시간_완료✓와걸린시간', async (t) => {
  // Given: TTY 출력, 첫 단계 작업이 끝나지 않음
  t.mock.timers.enable({ apis: ['setInterval', 'Date'] });
  const stream = fakeStream(true);
  const steps = createChecklist(TITLES, { stream, env: {}, log: () => assert.fail('진행 중에는 log로 바로 쓰지 않는다') });
  const task = pendingTask();

  // When: 첫 단계가 시작되고 200ms가 지난다
  const running = steps.run(0, task);
  t.mock.timers.tick(80);
  const firstFrame = screen(stream)[0];
  t.mock.timers.tick(120);

  // Then: 세 단계가 모두 보이고, 진행 단계만 스피너와 경과 시간이 바뀐다
  const during = screen(stream);
  assert.equal(during.length, 3);
  assert.match(during[0], /^ {2}\S Checking server +0\.2s$/);
  assert.notEqual(during[0][2], firstFrame[2], '프레임마다 스피너 모양이 바뀐다');
  assert.match(during[1], /^ {2}○ Parsing local logs$/);
  assert.match(during[2], /^ {2}○ Uploading to server$/);

  // When: 작업이 끝난다
  task.resolve(42);
  const result = await running;

  // Then: 결과를 돌려주고 ✓와 걸린 시간으로 고정한다. 다시 그릴 때는 블록 줄 수만큼 올라가 지운다
  assert.equal(result, 42);
  assert.match(screen(stream)[0], /^ {2}✓ Checking server +0\.2s$/);
  const last = stream.chunks.at(-1);
  assert.ok(last.startsWith(`\x1b[3A\x1b[J${NO_WRAP}`) && last.endsWith(`\n${WRAP}`), JSON.stringify(last));
  steps.end();
});

test('체크리스트_단계실패_✗고정_뒤단계○유지_같은예외_end후그리지않음', async (t) => {
  // Given
  t.mock.timers.enable({ apis: ['setInterval', 'Date'] });
  const stream = fakeStream(true);
  const steps = createChecklist(TITLES, { stream, env: {} });
  const error = new Error('EACCES: permission denied');

  // When: 두 번째 단계가 실패하고 흐름이 end를 부른다
  await steps.run(0, async () => 'ledger');
  await assert.rejects(steps.run(1, async () => { throw error; }), (err) => err === error);
  steps.end();
  const written = stream.chunks.length;
  t.mock.timers.tick(400);

  // Then: 실패 단계는 ✗, 뒤 단계는 ○로 남고, end 뒤에는 타이머가 멈춰 오류 메시지를 덮지 않는다
  const lines = screen(stream);
  assert.match(lines[0], /^ {2}✓ Checking server/);
  assert.match(lines[1], /^ {2}✗ Parsing local logs/);
  assert.match(lines[2], /^ {2}○ Uploading to server$/);
  assert.equal(stream.chunks.length, written);
});

test('체크리스트_진행중log는모았다가end에블록아래로_건너뜀–_메모는줄끝', async (t) => {
  // Given
  t.mock.timers.enable({ apis: ['setInterval', 'Date'] });
  const stream = fakeStream(true);
  const output = [];
  const steps = createChecklist(TITLES, { stream, env: {}, log: (line) => output.push(line) });

  // When: 단계 중에 메모와 로그가 생기고, 마지막 단계는 건너뛴다
  await steps.run(0, async () => steps.log('! deprecated'));
  await steps.run(1, async () => steps.note(1, 'Claude 1,204 files'));
  steps.log('16 records aggregated');
  steps.skip(2);
  const beforeEnd = [...output];
  steps.end();

  // Then: 블록이 줄 수를 지킬 수 있게 로그는 end 때 블록 아래에 순서대로 찍힌다
  assert.deepEqual(beforeEnd, []);
  assert.deepEqual(output, ['! deprecated', '16 records aggregated']);
  const lines = screen(stream);
  assert.match(lines[1], /^ {2}✓ Parsing local logs +0\.0s {2}Claude 1,204 files$/);
  assert.match(lines[2], /^ {2}– Uploading to server$/);
});

test('체크리스트_비TTY·CI·dumb·옵트아웃이면제목한줄씩_log즉시_CI=false는표시', async () => {
  const cases = [
    { label: '비TTY(hook 자동 sync는 stdout이 sync.log)', isTTY: undefined, env: {}, draws: false },
    { label: 'CI', isTTY: true, env: { CI: 'true' }, draws: false },
    { label: 'dumb 터미널', isTTY: true, env: { TERM: 'dumb' }, draws: false },
    { label: '옵트아웃', isTTY: true, env: { TOKENPHAGE_NO_ANIM: '1' }, draws: false },
    { label: 'CI=false', isTTY: true, env: { CI: 'false' }, draws: true },
  ];
  for (const { label, isTTY, env, draws } of cases) {
    // Given
    const stream = fakeStream(isTTY);
    const output = [];
    const steps = createChecklist(TITLES, { stream, env, log: (line) => output.push(line) });

    // When
    const result = await steps.run(0, async () => 'ok');
    steps.note(1, 'Claude 1 files');
    steps.log('Nothing to sync.');
    steps.skip(2);
    const beforeEnd = [...output];
    steps.end();

    // Then: 그리지 않으면 단계 시작마다 "<제목>..." 한 줄, 로그는 바로 찍고 메모·건너뜀은 남기지 않는다
    assert.equal(result, 'ok', label);
    assert.deepEqual(beforeEnd, draws ? [] : ['Checking server...', 'Nothing to sync.'], label);
    assert.equal(stream.chunks.length > 0, draws, label);
  }
});

test('체크리스트_그리는중console.warn은모았다가end에블록아래로_end후원래대로', async (t) => {
  // Given: 파싱 중 opencode 파서가 console.warn으로 직접 경고를 찍음(DB 스키마 변경)
  t.mock.timers.enable({ apis: ['setInterval', 'Date'] });
  const stream = fakeStream(true);
  const output = [];
  const original = console.warn;
  const steps = createChecklist(TITLES, { stream, env: {}, log: (line) => output.push(line) });

  // When
  await steps.run(1, async () => console.warn('Skipping OpenCode usage: %s has no message/part table', 'opencode.db'));
  const beforeEnd = [...output];
  steps.end();

  // Then: 블록 아래에 바로 찍히면 다음 그리기가 그 줄을 지우므로 end 때 찍고, console.warn은 원래대로 되돌린다
  assert.deepEqual(beforeEnd, []);
  assert.deepEqual(output, ['Skipping OpenCode usage: opencode.db has no message/part table']);
  assert.equal(console.warn, original);
});
