/**
 * 제품 코드가 실제 OS 스케줄러(launchd·작업 스케줄러·cron)에 등록한 예약이 제시각에 sync와 auto-update를 실행하는지 확인한다.
 * 04:00·00:00까지 기다릴 수 없어, 등록된 시각을 확인한 뒤 시각만 1분쯤 뒤로 옮기고 스케줄러가 스스로 실행하기를 기다린다.
 *
 * CI의 OS별 작업에서 돈다. 실제 예약과 전역 설치본을 바꾸므로 GitHub Actions 밖에서는 멈춘다.
 * 이름이 *.test.js가 아니라 npm test에도 들어가지 않는다.
 */
import assert from 'node:assert/strict';
import { execFileSync, execSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { homedir, userInfo } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

if (!process.env.GITHUB_ACTIONS) throw new Error('GitHub Actions에서만 실행한다. 실제 예약과 전역 설치본을 바꾼다.');

const isWin = process.platform === 'win32';
const isMac = process.platform === 'darwin';
const OLD_VERSION = '2000.1.1'; // npm latest와 늘 달라 업데이트가 실제로 설치한다
const HOME_DIR = join(homedir(), '.tokenphage');
const PKG_DIR = join(execSync('npm root -g', { encoding: 'utf8' }).trim(), 'tokenphage');
const CLI = join(PKG_DIR, 'src', 'index.js');

const run = (cmd, args, options) => execFileSync(cmd, args, { encoding: 'utf8', ...options });
const powershell = (script) => run('powershell', ['-NoProfile', '-Command', script]).trim();
const launchdTarget = (name) => `gui/${userInfo().uid}/dev.tokenphage.${name}`;
const logPath = (name) => join(HOME_DIR, 'logs', `${name}.log`);
const pad = (n) => String(n).padStart(2, '0');

/** 예약 실행이 남긴 로그를 읽는다. Windows PowerShell 5.1은 UTF-16LE로 쓴다. */
function readLog(name) {
  if (!existsSync(logPath(name))) return '';
  const bytes = readFileSync(logPath(name));
  return bytes.toString(bytes[0] === 0xFF && bytes[1] === 0xFE ? 'utf16le' : 'utf8');
}

/** 설치본의 버전. 설치 도중이라 파일이 없으면 null. */
function installedVersion() {
  try { return JSON.parse(readFileSync(join(PKG_DIR, 'package.json'), 'utf8')).version; }
  catch { return null; }
}

/** OS 스케줄러가 가진 예약의 상태. 실패 원인을 볼 때 출력한다. */
function describeSchedule(name) {
  try {
    if (isMac) return run('launchctl', ['print', launchdTarget(name)], { stdio: 'pipe' });
    if (isWin) return run('schtasks', ['/Query', '/TN', `tokenphage-${name}`, '/V', '/FO', 'LIST'], { stdio: 'pipe' });
    return run('crontab', ['-l'], { stdio: 'pipe' });
  } catch (err) {
    return `조회 실패: ${err.stderr || err.message}`;
  }
}

/** OS 스케줄러가 읽은 실행 시각(HH:mm). */
function scheduledTime(name) {
  if (isWin) return powershell(`(Get-ScheduledTaskInfo -TaskName 'tokenphage-${name}').NextRunTime.ToString('HH:mm')`);
  const text = describeSchedule(name);
  const [minute, hour] = isMac
    ? ['Minute', 'Hour'].map((key) => text.match(new RegExp(`"${key}" => (\\d+)`))?.[1])
    : text.match(new RegExp(`^(\\d+) (\\d+) \\* \\* \\* .*run-${name}\\.sh`, 'm'))?.slice(1) ?? [];
  return `${pad(hour)}:${pad(minute)}`;
}

/**
 * 조건이 맞을 때까지 기다린다. 시간이 지나면 예약 상태와 로그를 담아 실패한다.
 * @param {string} name 예약 이름(sync 또는 update)
 * @param {string} what 기다리는 내용
 * @param {number} seconds 기다릴 시간(초)
 * @param {Function} check 조건. true면 끝난다
 */
async function waitFor(name, what, seconds, check) {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > seconds * 1000) {
      throw new Error(`시간 초과: ${what}\n--- 예약\n${describeSchedule(name)}\n--- ${name}.log\n${readLog(name)}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  console.log(`[${name}] ${what} (${Math.round((Date.now() - start) / 1000)}초)`);
}

/**
 * 등록된 예약에서 시각만 1분쯤 뒤로 옮긴다. 실행할 명령과 나머지 설정은 제품 코드가 등록한 그대로 둔다.
 * @param {string} name 예약 이름(sync 또는 update)
 * @returns {Promise<Date>} 옮긴 시각
 */
async function moveToNextMinute(name) {
  const at = new Date(Date.now() + 75_000); // 분 단위로 자르면 15~75초 뒤다
  at.setSeconds(0, 0);
  const [hour, minute] = [at.getHours(), at.getMinutes()];

  if (isMac) {
    const plist = join(homedir(), 'Library', 'LaunchAgents', `dev.tokenphage.${name}.plist`);
    run('plutil', ['-replace', 'StartCalendarInterval', '-json', JSON.stringify({ Hour: hour, Minute: minute }), plist]);
    run('launchctl', ['bootout', launchdTarget(name)]);
    await waitFor(name, '시각을 바꾸려고 예약 내림', 10, () => describeSchedule(name).startsWith('조회 실패')); // 다 내려가기 전에 돌아온다
    run('launchctl', ['bootstrap', `gui/${userInfo().uid}`, plist]);
  } else if (isWin) {
    const start = `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}T${pad(hour)}:${pad(minute)}:00`;
    powershell(`$ErrorActionPreference = 'Stop'
      $xml = (Export-ScheduledTask -TaskName 'tokenphage-${name}') -replace '<StartBoundary>[^<]*<', '<StartBoundary>${start}<'
      Register-ScheduledTask -TaskName 'tokenphage-${name}' -Xml $xml -Force | Out-Null`);
  } else {
    const line = new RegExp(`^\\d+ \\d+ (?=\\* \\* \\* .*run-${name}\\.sh)`, 'm');
    run('crontab', ['-'], { input: run('crontab', ['-l']).replace(line, `${minute} ${hour} `) });
  }

  assert.equal(scheduledTime(name), `${pad(hour)}:${pad(minute)}`);
  console.log(`[${name}] 예약 시각을 ${scheduledTime(name)}으로 옮김`);
  return at;
}

/** 설치본의 CLI를 실행하고 종료 코드를 반환한다. 가짜 서버가 이 프로세스에 있어 동기 실행으로 기다리면 응답하지 못한다. */
function runCli(command, env = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, command], { stdio: ['ignore', 'inherit', 'inherit'], env: { ...process.env, ...env } });
    child.on('error', reject);
    child.on('close', resolve);
  });
}

/** 등록된 sync 래퍼에 가짜 서버 주소를 한 줄 넣는다. 넣지 않으면 예약 sync가 운영 서버로 간다. */
function pointSyncTo(url) {
  const path = join(HOME_DIR, isWin ? 'run-sync.ps1' : 'run-sync.sh');
  const line = isWin ? `$env:TOKENPHAGE_API = '${url}'\r\n` : `export TOKENPHAGE_API='${url}'\n`;
  const before = readFileSync(path, 'utf8');
  const after = before.replace(/^(?=\$?SCRIPT\s*=)/m, () => line);
  assert.notEqual(after, before);
  writeFileSync(path, after);
}

// ─── 준비: 가짜 서버, 가짜 로그인, Claude 기록 1건, 낮은 설치본 버전 ─────────────

const uploads = [];
const server = createServer((req, res) => {
  let body = '';
  req.on('data', (chunk) => { body += chunk; });
  req.on('end', () => {
    if (req.method === 'POST') uploads.push({ agent: req.headers['user-agent'], ...JSON.parse(body) });
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ sources: [] }));
  });
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const api = `http://127.0.0.1:${server.address().port}`;

mkdirSync(HOME_DIR, { recursive: true });
writeFileSync(join(HOME_DIR, 'config.json'), JSON.stringify({ token: 'a.b.c' }));

const claudeDir = join(homedir(), '.claude', 'projects', 'ci');
mkdirSync(claudeDir, { recursive: true });
writeFileSync(join(claudeDir, 'session.jsonl'), `${JSON.stringify({
  type: 'assistant',
  timestamp: new Date().toISOString(),
  requestId: 'req_1',
  message: {
    id: 'msg_1',
    model: 'claude-sonnet-4-6',
    usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
  },
})}\n`);

const manifest = JSON.parse(readFileSync(join(PKG_DIR, 'package.json'), 'utf8'));
writeFileSync(join(PKG_DIR, 'package.json'), JSON.stringify({ ...manifest, version: OLD_VERSION }));

// 업데이트가 설치본을 바꾸기 전에 불러 둔다. 등록 코드는 실행 중인 스크립트 경로로 설치본을 찾는다
process.argv[1] = CLI;
const load = (file) => import(pathToFileURL(join(PKG_DIR, 'src', file)).href);
const { probeHookRegistration, UPDATE_JOB } = await load('scheduler.js');
const { reconcileUpdateSchedule } = await load('auto-update.js');
const { setAutoUpdate } = await load('auth.js');

// ─── 자동 sync ───────────────────────────────────────────────────────────────

assert.equal(await runCli('install-hook', { TOKENPHAGE_API: api }), 0);
assert.equal(probeHookRegistration(), 'registered');
assert.equal(scheduledTime('sync'), '04:00');
assert.equal(uploads.length, 1); // 등록 직후의 첫 sync

pointSyncTo(api);
const syncAt = await moveToNextMinute('sync');
await waitFor('sync', '제시각에 실행돼 가짜 서버에 전송', 180, () => uploads.length > 1 && readLog('sync').includes('Done!'));
assert.ok(statSync(logPath('sync')).mtime >= syncAt, '예약 시각 전에 실행됨');
assert.equal(uploads[1].records[0].outputTok, 5);
console.log(`[sync] 예약을 실행한 CLI: ${uploads[1].agent}`);

assert.equal(await runCli('uninstall-hook'), 0);
await waitFor('sync', '예약 제거', 10, () => probeHookRegistration() === 'missing');

// ─── 자동 업데이트 ────────────────────────────────────────────────────────────

// 대시보드를 열 때와 같은 함수로 등록한다. 대시보드는 터미널이 있어야 열린다
assert.deepEqual(await reconcileUpdateSchedule(), { state: 'on' });
assert.equal(probeHookRegistration({ job: UPDATE_JOB }), 'registered');
assert.equal(scheduledTime('update'), '00:00');

const updateAt = await moveToNextMinute('update');
await waitFor('update', '제시각에 실행돼 npm 최신 버전 설치', 480, () => {
  const version = installedVersion();
  return version !== null && version !== OLD_VERSION && readLog('update').includes(`Updated to v${version}`);
});
assert.ok(statSync(logPath('update')).mtime >= updateAt, '예약 시각 전에 실행됨');
console.log(`[update] ${OLD_VERSION} → ${installedVersion()}`);

setAutoUpdate('off');
assert.deepEqual(await reconcileUpdateSchedule(), { state: 'off' });
await waitFor('update', '끈 뒤 예약 제거', 10, () => probeHookRegistration({ job: UPDATE_JOB }) === 'missing');

server.close();
