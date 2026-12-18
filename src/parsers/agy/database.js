import { localDateOf } from '../../lib/dates.js';
import { normalizeAgyModel } from './model.js';
import { tokenRecord } from './record.js';

const STEP_QUERY = 'SELECT idx, step_type, metadata FROM steps WHERE metadata IS NOT NULL ORDER BY idx';

// AGY stores protobuf messages in steps.metadata. Read individual fields without
// decoding prompt text or tool payloads. Fixed-width fields can be skipped.
function fields(bytes = []) {
  const result = new Map();
  let offset = 0;
  function varint() {
    let n = 0n;
    for (let shift = 0n; shift < 70n && offset < bytes.length; shift += 7n) {
      const b = bytes[offset++];
      n |= BigInt(b & 127) << shift;
      if (b < 128) return Number(n);
    }
    throw new Error('Invalid AGY protobuf integer');
  }
  while (offset < bytes.length) {
    const key = varint();
    const field = Math.floor(key / 8);
    switch (key % 8) {
      case 0: result.set(field, varint()); break;
      case 1: offset += 8; break;
      case 2: {
        const length = varint();
        result.set(field, bytes.subarray(offset, offset + length));
        offset += length;
        break;
      }
      case 5: offset += 4; break;
      default: throw new Error('Unsupported AGY protobuf field');
    }
    if (offset > bytes.length) throw new Error('Truncated AGY metadata');
  }
  return result;
}

function timestampMs(bytes) {
  if (!Buffer.isBuffer(bytes)) return NaN;
  const timestamp = fields(bytes);
  return (timestamp.get(1) ?? 0) * 1000 + (timestamp.get(2) ?? 0) / 1e6;
}

export async function readDatabase(file, turns, onRecord) {
  const { default: Database } = await import('better-sqlite3');
  const db = new Database(file, { readonly: true, fileMustExist: true });
  try {
    const names = new Map();
    const steps = [];
    for (const { idx, step_type, metadata } of db.prepare(STEP_QUERY).iterate()) {
      const meta = fields(metadata);
      const usage = fields(meta.get(9));
      const modelId = usage.get(1) ?? meta.get(11);
      const transcript = turns.get(idx);
      if (transcript && modelId !== undefined) names.set(modelId, transcript.model);
      steps.push({
        idx,
        modelId,
        transcript,
        input: usage.get(2),
        output: usage.get(3),
        cacheWrite: usage.get(4),
        cacheRead: usage.get(5),
        timing: {
          type: step_type,
          created: timestampMs(meta.get(1)),
          completed: timestampMs(meta.get(8)),
          executionId: meta.get(12)?.toString(),
          tool: meta.has(4),
        },
      });
    }
    if (steps.some(({ modelId }) => modelId !== undefined && !names.has(modelId))) {
      for (const { data } of db.prepare('SELECT data FROM gen_metadata').iterate()) {
        const request = fields(fields(data).get(1));
        const modelId = fields(request.get(4)).get(1);
        const name = request.get(19)?.toString();
        if (name && modelId !== undefined && !names.has(modelId)) names.set(modelId, name);
      }
    }
    const runtimeSteps = [];
    for (const { idx, modelId, transcript, timing, input, output, cacheRead, cacheWrite } of steps) {
      // 토큰과 실행시간 모두 추론 강도를 뗀 기본 모델 이름으로 모은다.
      const model = normalizeAgyModel(transcript?.model ?? names.get(modelId) ?? (modelId === undefined ? null : `agy-model-${modelId}`));
      if (model && [input, output, cacheRead, cacheWrite].some(count => count !== undefined)) {
        const date = localDateOf(new Date(timing.created)) ?? transcript?.date;
        turns.set(idx, tokenRecord(date, model, input ?? transcript?.inputTok, output ?? transcript?.outputTok,
          cacheRead ?? transcript?.cacheReadTok, cacheWrite ?? transcript?.cacheCreateTok));
      }
      if (onRecord) runtimeSteps.push({ ...timing, model });
    }
    // 토큰 파싱이 끝난 대화의 단계만 수집기에 넘긴다.
    for (const record of runtimeSteps) onRecord(record, file);
  } finally {
    db.close();
  }
}
