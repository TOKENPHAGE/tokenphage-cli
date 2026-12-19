import { localDateOf } from '../../lib/dates.js';
import { tokenRecord } from './record.js';

const TABLE_QUERY = "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'";
const STEP_QUERY = 'SELECT idx, step_type, metadata FROM steps WHERE metadata IS NOT NULL ORDER BY idx';
const GEN_QUERY = 'SELECT idx, data FROM gen_metadata ORDER BY idx';

// AGY는 steps.metadata와 gen_metadata.data에 protobuf 메시지를 저장한다. 프롬프트·도구 내용은 풀지 않고
// 필요한 칸만 읽으며, 고정 길이 칸은 건너뛴다.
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

// gen_metadata #2(이 생성이 만든 steps.idx 목록): packed varint 바이트열, 또는 숫자 하나.
function stepIndices(value) {
  if (value === undefined) return [];
  if (typeof value === 'number') return [value];
  const indices = [];
  let n = 0;
  let scale = 1;
  for (const b of value) {
    n += (b & 127) * scale;
    if (b < 128) {
      indices.push(n);
      n = 0;
      scale = 1;
    } else {
      scale *= 128;
    }
  }
  return indices;
}

/**
 * AGY 대화 DB 하나를 읽는다. 토큰·모델 이름은 gen_metadata, 날짜와 실행시간 단계는 steps에서 가져온다.
 * 해독·검증에 실패한 gen 줄은 그 줄만 건너뛰고 skipped로 센다. DB를 열거나 조회하지 못하면 예외를 올린다.
 * @param {Function} Database better-sqlite3 생성자
 * @param {string} file 대화 DB 경로
 * @param {Function|null} onRecord steps 단계 하나와 파일 경로를 받는 실행시간 수집기. null이면 실행시간을 모으지 않는다
 * @returns {object} 읽은 결과
 *   - entries: 토큰 항목 목록(날짜, 모델, 토큰 4종)
 *   - skipped: 건너뛴 gen 줄 수
 *   - missingTables: 표는 있는데 steps나 gen_metadata가 없으면 true
 */
export function readDatabase(Database, file, onRecord) {
  const db = new Database(file, { readonly: true, fileMustExist: true });
  try {
    // 없는 표를 조회하면 예외가 나 읽기 실패로 처리되고 agy 원장이 전진하지 않는다. 그래서 표부터 확인한다.
    // 표가 하나도 없는 DB는 기록이 없는 정상 상태로, steps나 gen_metadata만 없는 DB는 스키마 변경으로 본다
    const tables = new Set(db.prepare(TABLE_QUERY).pluck().all());
    if (tables.size === 0) return { entries: [], skipped: 0, missingTables: false };
    if (!tables.has('steps') || !tables.has('gen_metadata')) return { entries: [], skipped: 0, missingTables: true };

    // steps: 토큰 날짜를 찾을 생성 시각과 실행시간 단계
    const createdByIdx = new Map();
    const createdByResponse = new Map();
    const steps = [];
    for (const { idx, step_type, metadata } of db.prepare(STEP_QUERY).iterate()) {
      try {
        const meta = fields(metadata);
        const usage = fields(meta.get(9));
        const created = timestampMs(meta.get(1));
        const responseId = usage.get(11)?.toString('hex');
        steps.push({
          modelId: usage.get(1) ?? meta.get(11),
          timing: {
            type: step_type,
            created,
            completed: timestampMs(meta.get(8)),
            executionId: meta.get(12)?.toString(),
            tool: meta.has(4),
          },
        });
        if (Number.isFinite(created)) {
          createdByIdx.set(idx, created);
          if (responseId) createdByResponse.set(responseId, created);
        }
      } catch { /* 해독 못 한 단계는 뺀다. 이 단계에만 이어진 토큰은 날짜를 찾지 못해 skipped로 센다 */ }
    }

    // gen_metadata: 토큰과 모델 이름. 뒤 줄의 이름이 앞 줄에 쓰일 수 있어 해독한 값만 모아 둔다
    const names = new Map();
    const gens = [];
    let skipped = 0;
    for (const { data } of db.prepare(GEN_QUERY).iterate()) {
      try {
        const top = fields(data);
        const request = fields(top.get(1));
        const usage = fields(request.get(4));
        const modelId = usage.get(1) ?? request.get(3);
        const name = request.get(19)?.toString();
        if (name && modelId !== undefined && !names.has(modelId)) names.set(modelId, name);
        gens.push({
          stepIndices: stepIndices(top.get(2)),
          responseId: usage.get(11)?.toString('hex'),
          modelId,
          name,
          tokens: [usage.get(2), usage.get(3), usage.get(5), usage.get(4)], // input, output, cache read, cache write
        });
      } catch {
        skipped++;
      }
    }

    const entries = [];
    for (const { stepIndices: indices, responseId, modelId, name, tokens } of gens) {
      if (tokens.every((count) => count === undefined)) continue; // 토큰이 아직 없는 생성
      const created = indices.map((i) => createdByIdx.get(i)).find((t) => t !== undefined)
        ?? createdByResponse.get(responseId);
      try {
        entries.push(tokenRecord(localDateOf(new Date(created)), name ?? names.get(modelId), ...tokens));
      } catch {
        skipped++;
      }
    }

    if (onRecord) {
      for (const { modelId, timing } of steps) onRecord({ ...timing, model: names.get(modelId) ?? null }, file);
    }
    return { entries, skipped, missingTables: false };
  } finally {
    try { db.close(); } catch { /* close 실패는 이미 읽은 결과에 영향이 없다 */ }
  }
}
