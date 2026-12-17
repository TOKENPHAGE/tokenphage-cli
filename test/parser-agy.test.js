import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { localDateOf } from '../src/lib/dates.js';
import { parseLogs } from '../src/parser.js';
import { runSyncFlow } from '../src/sync-flow.js';

test('AGY sync includes all four token counters and runtime in the normal request', async t => {
  const home = await mkdtemp(join(tmpdir(), 'agy-test-'));
  const previousHome = process.env.TOKENPHAGE_AGY_HOME;
  process.env.TOKENPHAGE_AGY_HOME = home;
  t.after(async () => {
    if (previousHome === undefined) delete process.env.TOKENPHAGE_AGY_HOME;
    else process.env.TOKENPHAGE_AGY_HOME = previousHome;
    await rm(home, { recursive: true, force: true });
  });

  const logs = join(home, 'brain', 'session', '.system_generated', 'logs');
  await mkdir(logs, { recursive: true });
  const ts = '1970-01-01T00:00:25Z';
  const date = localDateOf(ts);
  const model = 'agy-fixture-model';
  const turn = { step_index: 1, model, created_at: ts, input_tokens: 4,
    cache_read_tokens: 9, output_tokens: 3, thinking_tokens: 1 };
  const transcriptOnly = { step_index: 5, model, created_at: ts, input_tokens: 2 };
  await writeFile(join(logs, 'transcript.jsonl'), [
    JSON.stringify(turn),
    '{incomplete',
    JSON.stringify(turn),
    JSON.stringify(transcriptOnly),
  ].join('\n'));

  await mkdir(join(home, 'conversations'));
  const db = new Database(join(home, 'conversations', 'session.db'));
  db.exec('CREATE TABLE steps(idx INTEGER, step_type INTEGER, metadata BLOB); CREATE TABLE gen_metadata(data BLOB)');
  const insert = db.prepare('INSERT INTO steps VALUES (?,?,?)');
  insert.run(0, 14, Buffer.from([10, 2, 8, 24])); // user input at 24s
  // Metadata field 8 stores completion. Usage field 4 stores cache writes.
  insert.run(1, 15, Buffer.from([10, 2, 8, 25, 66, 2, 8, 27, 74, 12, 8, 1, 16, 4, 24, 3, 32, 7, 40, 9, 72, 1]));
  insert.run(2, 132, Buffer.from([10, 2, 8, 27, 34, 0, 66, 2, 8, 29])); // tool from 27s to 29s
  insert.run(3, 15, Buffer.from([10, 2, 8, 29, 66, 2, 8, 31, 74, 4, 8, 1, 32, 5])); // DB-only cache write
  insert.run(4, 15, Buffer.from([10, 2, 8, 32])); // incomplete response
  db.close();

  const payloads = [];
  const deviceId = '013cc5eb-b623-4175-a096-8a7145c47815';
  const config = { lastSyncDate: date, lastSyncVersion: 'test' };
  await runSyncFlow({
    deviceId, apiBase: 'https://example.test', token: 'test', parseLogs, version: 'test',
    readConfig: () => config, writeConfig() {}, log() {},
    fetchImpl: async (_, init) => {
      if (init.method === 'GET') return { ok: true, text: async () => '{"sources":[]}' }; // 빈 원장: 모든 도구 전체 기간
      const payload = JSON.parse(init.body);
      payloads.push(payload);
      return { ok: true, text: async () => JSON.stringify({ runtimes: { accepted: payload.runtimes.length, rejected: 0 } }) };
    },
  });

  assert.equal(payloads.length, 1);
  assert.equal(payloads[0].deviceId, deviceId);
  assert.deepEqual(payloads[0].records.filter(row => row.model === model), [
    { date, model, inputTok: 6, outputTok: 3, cacheReadTok: 9, cacheCreateTok: 12 },
  ]);
  assert.deepEqual(payloads[0].runtimes.filter(row => row.source === 'agy'), [
    { date, source: 'agy', model, runtimeMs: 7000 },
  ]);
  const later = await parseLogs({ fromOf: () => '1970-01-02' });
  assert.ok(later.records.every(row => row.model !== model));
  assert.ok(later.runtimes.every(row => row.source !== 'agy'));
});
