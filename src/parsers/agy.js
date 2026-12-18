import { readDatabase } from './agy/database.js';

/**
 * AGY 대화 DB들을 생성(gen_metadata 줄) 단위 usage 목록으로 파싱한다.
 * 깨진 줄은 그 줄만, 읽지 못한 DB는 그 파일만 건너뛰고 경고한다. 예외를 올리지 않는다.
 * @param {string[]} files 대화 DB 경로(conversations/*.db)
 * @param {Function|null} [onRecord] steps 단계 하나와 파일 경로를 받는 실행시간 수집기. 기본 null(모으지 않음)
 * @param {Function|null} [onReadError] DB를 읽지 못했을 때 그 오류를 받는다. 기본 null
 * @param {Function} [loadSqlite] better-sqlite3 모듈을 불러온다. 기본은 실제 import, 테스트는 실패하는 가짜를 넣는다
 */
export async function parseAgyFiles(files, onRecord = null, onReadError = null, loadSqlite = () => import('better-sqlite3')) {
  if (files.length === 0) return [];
  // 네이티브 모듈이라 로드가 실패할 수 있다. 다른 도구의 sync를 막지 않도록 여기서 격리한다
  let Database;
  try {
    ({ default: Database } = await loadSqlite());
  } catch (err) {
    console.warn(`Skipping AGY usage: could not load better-sqlite3 (${err.message})`);
    onReadError?.(err);
    return [];
  }

  const entries = [];
  let skipped = 0;
  let missingTables = 0;
  for (const file of files) {
    try {
      const result = readDatabase(Database, file, onRecord);
      for (const entry of result.entries) entries.push(entry);
      skipped += result.skipped;
      if (result.missingTables) missingTables++;
    } catch (err) {
      console.warn(`Skipping AGY usage: could not read ${file} (${err.message})`);
      onReadError?.(err);
    }
  }
  if (skipped > 0) console.warn(`Skipping AGY usage: ${skipped} generation(s) skipped (missing date, unknown model, or invalid data)`);
  if (missingTables > 0) console.warn(`Skipping AGY usage: ${missingTables} database(s) have no gen_metadata or steps table (schema changed?)`);
  return entries;
}
