import { sumRuntimes } from './timeline.js';

// AGY 실행시간 추출기. parseAgyFiles가 읽은 DB 단계를 받아 대화·실행 ID별로 턴을 모은다.
// 실행 ID가 없는 기록은 사용자 입력을 턴 경계로 삼는다.
const SOURCE = 'agy';
const USER_INPUT = 14;
const PLANNER_RESPONSE = 15;

/**
 * AGY 실행시간 수집기를 만든다. onRecord를 parseAgyFiles에 넘겨 같은 읽기에서 이벤트를 모은다.
 * @returns {{ onRecord: (record: object, file: string) => void, onReadError: () => void,
 *   result: () => { source: 'agy', rows: Array<{ date: string, source: string, model: string, runtimeMs: number }>, ok: boolean } }}
 */
export function createAgyRuntimeCollector() {
  const files = new Map(); // 파일 → { turns, legacyTurn }
  let failed = false;

  const onRecord = (step, path) => {
    try {
      const { type, created, completed, model, executionId, tool } = step;
      if (!Number.isFinite(created)) return;

      const userInput = type === USER_INPUT;
      const response = type === PLANNER_RESPONSE;
      if (!userInput && !response && !tool) return;
      if (!userInput && (!Number.isFinite(completed) || completed < created)) return;

      let file = files.get(path);
      if (!file) files.set(path, (file = { turns: new Map(), legacyTurn: 0 }));
      if (userInput) file.legacyTurn++;

      const turn = executionId || file.legacyTurn;
      let events = file.turns.get(turn);
      if (!events) file.turns.set(turn, (events = []));
      events.push({ t: created, start: events.length === 0, model: response ? model : undefined });
      if (!userInput) events.push({ t: completed, reply: true, model: response ? model : undefined });
    } catch {
      failed = true;
    }
  };

  const onReadError = () => { failed = true; };
  const result = () => {
    try {
      const units = [...files.values()].flatMap(({ turns }) =>
        Array.from(turns.values(), (events) => ({ source: SOURCE, events })));
      return { source: SOURCE, rows: sumRuntimes(units), ok: !failed };
    } catch {
      return { source: SOURCE, rows: [], ok: false };
    }
  };

  return { onRecord, onReadError, result };
}
