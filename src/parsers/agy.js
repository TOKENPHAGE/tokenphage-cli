import { readDatabase } from './agy/database.js';
import { readTranscript } from './agy/transcript.js';

/**
 * AGY 대화 파일들을 step index로 중복 제거한 usage 목록으로 파싱한다.
 * @param {Array<{ database?: string, transcript?: string }>} files 대화별 DB와 transcript 경로
 * @param {((record: object, file: string) => void)|null} [onRecord] DB 단계를 받는 실행시간 수집기
 * @param {((error: Error) => void)|null} [onReadError] 대화 파일 읽기 실패를 알리는 콜백
 */
export async function parseAgyFiles(files, onRecord = null, onReadError = null) {
  const entries = [];
  for (const { transcript, database } of files) {
    const steps = new Map();
    try {
      if (transcript) {
        try {
          await readTranscript(transcript, steps);
        } catch (err) {
          if (!database) throw err;
          onReadError?.(err);
          steps.clear();
        }
      }
      if (database) await readDatabase(database, steps, onRecord);
      for (const entry of steps.values()) entries.push(entry);
    } catch (err) {
      if (!onReadError) throw err;
      onReadError(err);
    }
  }
  return entries;
}
