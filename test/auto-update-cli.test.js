import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { fileURLToPath, pathToFileURL } from 'url';

// 테스트 목록 — 임시 전역 설치본의 CLI를 자식으로 실행해 index.js의 배선을 확인한다.
// 자식의 HOME·npm·fetch는 전부 대역이라 실제 설정·설치본·서버를 건드리지 않는다.
// 1. syncCli_조회와설치없이잠금안에서sync            (정책: 업데이트는 00:00 예약만 한다)
// 2. autoUpdateCli_설정없음_잠금안에서설치           (성공)
// 3. autoUpdateCli_off_조회설치없음                  (경계: 끈 사용자)
// 4. autoUpdateCli_node불일치_config에기록           (실패 입력: 대시보드가 이 값을 보여준다)
// 5. syncCli_업로드성공_Done출력유지_완료화면없음   (회귀: 완료 화면은 대시보드 전용)

const SKIP_WIN = process.platform === 'win32' ? 'Windows는 sh 가짜 npm을 실행할 수 없다' : false;
const REPO = fileURLToPath(new URL('..', import.meta.url));

const cleanupDirs = [];
after(() => { for (const d of cleanupDirs) rmSync(d, { recursive: true, force: true }); });

/**
 * 임시 HOME에 Claude Code 로그 파일을 만든다. 질문 1개와 답변 1개가 들어 있다.
 * @param {string} home 임시 HOME 경로
 */
function writeClaudeLog(home) {
  const dir = join(home, '.claude', 'projects', '-tmp-project');
  mkdirSync(dir, { recursive: true });
  const common = { isSidechain: false, sessionId: 'session-1', cwd: '/tmp/project' };
  const lines = [
    {
      ...common, type: 'user', uuid: 'uuid-1', parentUuid: null, promptId: 'prompt-1', timestamp: '2026-06-10T03:00:00.000Z',
      origin: { kind: 'human' }, message: { role: 'user', content: 'hello' },
    },
    {
      ...common, type: 'assistant', uuid: 'uuid-2', parentUuid: 'uuid-1', requestId: 'req_1', timestamp: '2026-06-10T03:00:05.000Z',
      message: {
        id: 'msg_1', role: 'assistant', model: 'claude-opus-4-1', content: [{ type: 'text', text: 'hi' }],
        usage: { input_tokens: 10, output_tokens: 20, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
      },
    },
  ];
  writeFileSync(join(dir, 'session-1.jsonl'), lines.map((line) => JSON.stringify(line)).join('\n') + '\n');
}

/**
 * 전역 설치 모양의 폴더에 이 저장소의 src를 복사하고 `tokenphage <command>`를 실행한다.
 * @param {string} command 실행할 명령
 * @param {object} config 임시 HOME에 둘 config.json 내용
 * @param {string} [npmBody] 가짜 npm이 실행할 셸 명령
 * @param {boolean} [upload] true면 업로드가 성공하는 상황으로 실행
 */
function runCli(command, config, npmBody = '', upload = false) {
  const base = mkdtempSync(join(tmpdir(), 'tp-auto-'));
  cleanupDirs.push(base);

  const pkg = join(base, 'lib', 'node_modules', 'tokenphage');
  const entry = join(pkg, 'src', 'index.js');
  cpSync(join(REPO, 'src'), join(pkg, 'src'), { recursive: true });
  // 저장소 버전이 프리릴리스여도 자동 설치 대상이 되도록 버전을 고정한다
  const manifest = JSON.parse(readFileSync(join(REPO, 'package.json'), 'utf8'));
  writeFileSync(join(pkg, 'package.json'), JSON.stringify({ ...manifest, version: '2026.1.0' }));
  symlinkSync(join(REPO, 'node_modules'), join(pkg, 'node_modules'));
  mkdirSync(join(base, 'bin'));
  symlinkSync(entry, join(base, 'bin', 'tokenphage'));

  const home = join(base, 'home');
  mkdirSync(join(home, '.tokenphage'), { recursive: true });
  const configPath = join(home, '.tokenphage', 'config.json');
  const lock = join(home, '.tokenphage', 'run.lock');
  writeFileSync(configPath, JSON.stringify(config));
  if (upload) writeClaudeLog(home);

  // 받은 인자와 그때 잠금이 있었는지를 남기는 npm
  const npmDir = join(base, 'npm');
  const npmMarker = join(base, 'npm-ran');
  mkdirSync(npmDir);
  writeFileSync(join(npmDir, 'npm'), `#!/bin/sh\n[ -f '${lock}' ] && locked=locked\necho "$* $locked" > '${npmMarker}'\n${npmBody}\n`, { mode: 0o755 });

  // 레지스트리는 새 버전을, API는 500(upload면 200)을 답하고 요청 주소와 잠금 여부를 남기는 fetch
  const apiResponse = upload
    ? `new Response(JSON.stringify({ sources: [], runtimes: { accepted: 1, rejected: 0 } }))`
    : `new Response('', { status: 500 })`;
  const fetchStub = join(base, 'fetch-stub.mjs');
  const fetchLog = join(base, 'fetch.log');
  writeFileSync(fetchLog, '');
  writeFileSync(fetchStub, `
    import { appendFileSync, existsSync } from 'fs';
    process.execPath = ${JSON.stringify(join(npmDir, 'node'))}; // node 옆의 실제 npm 대신 가짜 npm을 찾게 한다
    globalThis.fetch = async (url) => {
      appendFileSync(${JSON.stringify(fetchLog)}, url + (existsSync(${JSON.stringify(lock)}) ? ' locked' : '') + '\\n');
      return String(url).startsWith('https://registry.npmjs.org/')
        ? new Response(JSON.stringify({ version: '9999.1.0' }))
        : ${apiResponse};
    };
  `);

  const child = spawnSync(process.execPath, [join(base, 'bin', 'tokenphage'), command], {
    encoding: 'utf8',
    timeout: 30_000,
    // 부모 환경을 물려주지 않는다. TOKENPHAGE_API 등이 남으면 자동 업데이트가 꺼져 헛통과한다
    env: {
      HOME: home,
      PATH: npmDir,
      NODE_OPTIONS: `--import=${pathToFileURL(fetchStub).href}`,
      npm_config_offline: 'true', // 실제 npm이 잡혀도 내려받지 않게 한다
    },
  });
  const urls = readFileSync(fetchLog, 'utf8').split('\n').filter(Boolean);
  return {
    status: child.status,
    output: child.stdout + child.stderr,
    npm: existsSync(npmMarker) ? readFileSync(npmMarker, 'utf8').trim() : null,
    registry: urls.filter((url) => url.startsWith('https://registry.npmjs.org/')),
    api: urls.filter((url) => url.startsWith('https://api.tokenphage.com/')),
    config: JSON.parse(readFileSync(configPath, 'utf8')),
    lockLeft: existsSync(lock),
  };
}

test('syncCli_조회와설치없이잠금안에서sync', { skip: SKIP_WIN }, () => {
  // Given / When: 자동 업데이트가 켜진 사용자
  const run = runCli('sync', { token: 'a.b.c' });

  // Then
  assert.deepEqual([run.registry, run.npm], [[], null], run.output);
  assert.ok(run.api.length >= 1 && run.api.every((line) => line.endsWith(' locked')), run.output);
  assert.equal(run.status, 1, run.output); // API 500
  assert.equal(run.lockLeft, false); // 실패해도 다음 실행을 막지 않는다
});

test('syncCli_업로드성공_Done출력유지_완료화면없음', { skip: SKIP_WIN }, () => {
  // Given / When: 전부 업로드 성공
  const run = runCli('sync', { token: 'a.b.c' }, '', true);

  // Then
  assert.match(run.output, /^1 records aggregated[\s\S]*^1 runtime records aggregated/m, run.output);
  assert.ok(run.api.includes('https://api.tokenphage.com/api/sync locked'), run.output); // 전송(POST) 전용 주소
  assert.match(run.output, /Done! Badge will update shortly\./);
  assert.doesNotMatch(run.output, /^\s*! /m);
  assert.doesNotMatch(run.output, /Upload complete/);
  assert.equal(run.status, 0, run.output);
});

test('autoUpdateCli_설정없음_잠금안에서설치', { skip: SKIP_WIN }, () => {
  // Given / When
  const run = runCli('auto-update', { token: 'a.b.c' });

  // Then
  assert.equal(run.npm, 'install -g tokenphage@9999.1.0 locked', run.output);
  assert.deepEqual(run.api, [], run.output);
  assert.equal(run.status, 0, run.output);
  assert.equal(run.lockLeft, false);
});

test('autoUpdateCli_off_조회설치없음', { skip: SKIP_WIN }, () => {
  // Given / When
  const run = runCli('auto-update', { token: 'a.b.c', autoUpdate: 'off' });

  // Then
  assert.deepEqual([run.registry, run.npm], [[], null], run.output);
});

test('autoUpdateCli_node불일치_config에기록', { skip: SKIP_WIN }, () => {
  // Given / When
  const run = runCli('auto-update', { token: 'a.b.c' }, [
    `echo 'npm error code EBADENGINE' >&2`,
    `echo 'npm error notsup Required: {"node":">=99"}' >&2`,
    `echo 'npm error notsup Actual:   {"npm":"10.9.8","node":"v22.17.1"}' >&2`,
    'exit 1',
  ].join('\n'));

  // Then
  assert.deepEqual(run.config.updateNodeMismatch, { version: '9999.1.0', required: '>=99', actual: 'v22.17.1' }, run.output);
  assert.equal(run.config.token, 'a.b.c');
});
