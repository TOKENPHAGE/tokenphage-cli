import Database from 'better-sqlite3';

// AGY 대화 DB(conversations/<id>.db)와 같은 형식의 테스트 DB를 만든다. 표에는 파서가 읽는 열만 둔다.

const STEPS_DDL = 'CREATE TABLE steps (idx integer PRIMARY KEY, step_type integer NOT NULL DEFAULT 0, metadata blob)';
const GEN_DDL = 'CREATE TABLE gen_metadata (idx integer PRIMARY KEY, data blob)';

/** 0 이상 정수를 protobuf varint 바이트로 만든다. */
export function varint(n) {
  const bytes = [];
  let rest = n;
  while (rest >= 128) {
    bytes.push((rest % 128) + 128);
    rest = Math.floor(rest / 128);
  }
  bytes.push(rest);
  return Buffer.from(bytes);
}

/**
 * protobuf 칸 하나를 만든다. 값이 없거나 0이면 실제 저장 형식(proto3)처럼 칸을 생략한다.
 * @param {number} no 칸 번호
 * @param {number|string|Buffer|undefined} value 숫자는 varint(wire 0), 문자열·Buffer는 길이 접두(wire 2)
 */
export function field(no, value) {
  if (value === undefined || value === null || value === 0) return Buffer.alloc(0);
  if (typeof value === 'number') return Buffer.concat([varint(no * 8), varint(value)]);
  const body = Buffer.isBuffer(value) ? value : Buffer.from(value);
  return Buffer.concat([varint(no * 8 + 2), varint(body.length), body]);
}

/** 칸들을 이어 메시지 하나로 만든다. */
export function message(...fields) {
  return Buffer.concat(fields);
}

/** epoch ms → {#1 초, #2 나노초} */
function timestamp(ms) {
  if (ms === undefined) return undefined;
  return message(field(1, Math.floor(ms / 1000)), field(2, (ms % 1000) * 1e6));
}

/** usage 메시지 {#1 모델 번호, #2 input, #3 output, #4 cache write, #5 cache read, #11 response_id}. */
function usageMessage(modelId, tokens = {}, responseId) {
  return message(field(1, modelId), field(2, tokens.input), field(3, tokens.output),
    field(4, tokens.cacheWrite), field(5, tokens.cacheRead), field(11, responseId));
}

/**
 * steps.metadata 한 줄: #1 생성 시각, #4 도구, #8 완료 시각, #9 usage, #11 모델 번호, #12 executionId.
 * @param {object} step
 * @param {number} [step.created] 생성 시각(epoch ms)
 * @param {number} [step.completed] 완료 시각(epoch ms). 없으면 미완료
 * @param {number} [step.modelId] 모델 번호(#9.#1과 #11)
 * @param {object} [step.usage] steps에도 남는 토큰 { input, output, cacheWrite, cacheRead }
 * @param {string} [step.responseId] response_id(#9.#11)
 * @param {boolean} [step.tool] 도구 단계 여부
 * @param {string} [step.executionId] 턴을 묶는 실행 ID
 */
export function stepMeta({ created, completed, modelId, usage, responseId, tool = false, executionId } = {}) {
  const hasUsage = modelId !== undefined || usage !== undefined || responseId !== undefined;
  return message(
    field(1, timestamp(created)),
    field(4, tool ? Buffer.alloc(0) : undefined),
    field(8, timestamp(completed)),
    field(9, hasUsage ? usageMessage(modelId, usage, responseId) : undefined),
    field(11, modelId),
    field(12, executionId),
  );
}

/**
 * gen_metadata.data 한 줄: 최상위 #2 step 번호 목록(packed), #1{#3 모델 번호, #4 usage, #19 이름, #21 표시 이름}.
 * @param {object} gen
 * @param {number[]} [gen.stepIndices] 이 생성이 만든 steps.idx 목록
 * @param {number} [gen.modelId] 모델 번호(#1.#3과 #1.#4.#1)
 * @param {object} [gen.usage] 토큰 { input, output, cacheWrite, cacheRead }. 없으면 미완료 생성
 * @param {string} [gen.name] 모델 이름
 * @param {string} [gen.displayName] 표시 이름
 * @param {string} [gen.responseId] response_id(#1.#4.#11)
 */
export function genData({ stepIndices, modelId, usage, name, displayName, responseId } = {}) {
  return message(
    field(2, stepIndices ? Buffer.concat(stepIndices.map(varint)) : undefined),
    field(1, message(
      field(3, modelId),
      field(4, usageMessage(modelId, usage, responseId)),
      field(19, name),
      field(21, displayName),
    )),
  );
}

/**
 * 실제 DDL로 AGY 대화 DB를 만든다. steps나 gens를 생략하면 그 표를 만들지 않는다.
 * @param {string} path 만들 DB 경로. 호출하는 테스트가 os.tmpdir() 아래 임시 폴더를 넘기고 after에서 지운다
 * @param {object} tables 넣을 줄
 * @param {object[]} [tables.steps] steps 줄. 줄마다 idx, type(step_type), metadata(Buffer)
 * @param {object[]} [tables.gens] gen_metadata 줄. 줄마다 idx, data(Buffer)
 */
export function createAgyDb(path, { steps, gens } = {}) {
  const db = new Database(path);
  try {
    if (steps) {
      db.exec(STEPS_DDL);
      const insert = db.prepare('INSERT INTO steps (idx, step_type, metadata) VALUES (?, ?, ?)');
      for (const { idx, type, metadata } of steps) insert.run(idx, type, metadata);
    }
    if (gens) {
      db.exec(GEN_DDL);
      const insert = db.prepare('INSERT INTO gen_metadata (idx, data) VALUES (?, ?)');
      for (const { idx, data } of gens) insert.run(idx, data);
    }
  } finally {
    db.close();
  }
  return path;
}
