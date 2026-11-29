import { createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';
import { localDateOf } from '../../lib/dates.js';
import { tokenRecord } from './record.js';

export async function readTranscript(file, turns) {
  const lines = createInterface({ input: createReadStream(file), crlfDelay: Infinity });
  try {
    for await (const line of lines) {
      if (!line.trim()) continue;
      try {
        const r = JSON.parse(line);
        const cacheWrite = r.cache_write_tokens ?? r.cache_creation_input_tokens;
        if ([r.input_tokens, r.output_tokens, r.cache_read_tokens, cacheWrite].every(value => value == null)) continue;
        // 모델명이 없는 압축 단계는 DB에서 집계한다.
        if (typeof r.model !== 'string' || !r.model || r.model.startsWith('<')) continue;
        if (!Number.isSafeInteger(r.step_index)) continue;
        turns.set(r.step_index, tokenRecord(localDateOf(r.created_at), r.model, r.input_tokens,
          r.output_tokens, r.cache_read_tokens, cacheWrite));
      } catch { /* 손상 라인 skip */ }
    }
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  } finally {
    lines.close();
  }
}
