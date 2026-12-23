import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseGistId, VERIFICATION_FILE, clearSyncState, setAutoUpdate } from '../src/auth.js';

test('parseGistId — raw ID', () => {
  assert.equal(parseGistId('abc123def456'), 'abc123def456');
});

test('parseGistId — URL with user prefix', () => {
  assert.equal(
    parseGistId('https://gist.github.com/octocat/abc123def456'),
    'abc123def456'
  );
});

test('parseGistId — URL without user prefix', () => {
  assert.equal(parseGistId('https://gist.github.com/abc123def456'), 'abc123def456');
});

test('parseGistId — URL with /edit suffix', () => {
  assert.equal(
    parseGistId('https://gist.github.com/octocat/abc123def456/edit'),
    'abc123def456'
  );
});

test('parseGistId — surrounding whitespace', () => {
  assert.equal(parseGistId('  abc123def456  '), 'abc123def456');
});

test('parseGistId — surrounding slashes', () => {
  assert.equal(parseGistId('/abc123def456/'), 'abc123def456');
});

test('parseGistId — empty input → empty string', () => {
  assert.equal(parseGistId(''), '');
  assert.equal(parseGistId(null), '');
  assert.equal(parseGistId(undefined), '');
});

test('parseGistId — http (not https) URL', () => {
  assert.equal(
    parseGistId('http://gist.github.com/octocat/abc123def456'),
    'abc123def456'
  );
});

test('VERIFICATION_FILE constant', () => {
  assert.equal(VERIFICATION_FILE, 'tokenphage.txt');
});

test('clearSyncState_reset_lastSyncDate와lastSyncVersion모두삭제_나머지보존', () => {
  // Given: sync 상태 두 값과 인증·기기 정보가 있는 설정
  const config = { token: 'a.b.c', deviceId: 'device-1', lastSyncDate: '2026-10-10', lastSyncVersion: '2026.10.0' };
  let saved;

  // When
  clearSyncState({ readConfig: () => ({ ...config }), writeConfig: (cfg) => { saved = cfg; } });

  // Then: 두 값만 지워 다음 sync가 토큰·실행시간을 처음부터 보낸다
  assert.deepEqual(saved, { token: 'a.b.c', deviceId: 'device-1' });
});

test('setAutoUpdate_off_autoUpdate만변경_토큰과기기보존', () => {
  // Given: 켜져 있는 설정
  const config = { token: 'a.b.c', deviceId: 'device-1', autoUpdate: 'on' };
  let saved;

  // When
  const ok = setAutoUpdate('off', { readConfig: () => ({ ...config }), writeConfig: (cfg) => { saved = cfg; } });

  // Then
  assert.equal(ok, true); // 거짓이면 메뉴가 저장 실패를 안내한다
  assert.deepEqual(saved, { token: 'a.b.c', deviceId: 'device-1', autoUpdate: 'off' });
});

test('setAutoUpdate_config읽기실패_저장하지않고거짓', () => {
  // Given: loadConfig는 읽기에 실패해도 빈 객체를 돌려준다
  let writes = 0;

  // When
  const saved = setAutoUpdate('off', { readConfig: () => ({}), writeConfig: () => { writes += 1; } });

  // Then: autoUpdate만 담긴 config로 토큰과 deviceId를 덮어쓰지 않는다
  assert.equal(saved, false);
  assert.equal(writes, 0);
});
