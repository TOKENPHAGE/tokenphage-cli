import { parseClaudeFiles } from '../parsers/claude.js';
import { parseCodexFiles } from '../parsers/codex.js';
import { parseOpencodeDatabase, parseOpencodeFiles } from '../parsers/opencode.js';
import { parseAgyFiles } from '../parsers/agy.js';
import { createClaudeRuntimeCollector } from './claude.js';
import { createCodexRuntimeCollector } from './codex.js';
import { createOpencodeRuntimeCollector } from './opencode.js';
import { createAgyRuntimeCollector } from './agy.js';

/**
 * 소스별 실행시간 줄을 이어 붙이고 읽기 성공 여부와 읽지 못한 소스를 모은다. 줄마다 source가 달라 합칠 줄은 없다.
 * @param {Array<{ source: string, rows: Array<{ date: string, source: string, model: string, runtimeMs: number }>, ok: boolean }>} results 로그가 있는 소스의 결과
 * @param {(source: string) => string|null} fromOf 도구별 시작 날짜 YYYY-MM-DD(포함). null이면 전체 기간
 */
function mergeRuntimeResults(results, fromOf) {
  const runtimes = results.flatMap((result) => result.rows).filter((row) => {
    const from = fromOf(row.source);
    return !from || row.date >= from;
  });
  const failedSources = results.filter((result) => !result.ok).map((result) => result.source);
  const readSources = results.filter((result) => result.ok).map((result) => result.source);
  return { runtimes, allSourcesRead: failedSources.length === 0, failedSources, readSources };
}

/** 파서가 돌려준 토큰 항목에 읽은 도구를 붙인다(키 합집합 규칙이 도구별 시작 날짜를 쓴다). */
const tagged = (source, entries) => entries.map((entry) => ({ ...entry, source }));

/**
 * 찾은 로그를 소스마다 한 번씩 읽어 토큰 항목과 실행시간을 함께 모은다.
 * Claude·Codex 파일을 열 수 없으면 예외를 올린다.
 * @param {object} paths 도구별 로그 경로
 * @param {string[]} paths.claudeFiles Claude Code 세션 jsonl 경로
 * @param {string[]} paths.codexFiles Codex rollout jsonl 경로
 * @param {string|null} paths.opencodeDatabase opencode.db 경로. 없으면 null
 * @param {string[]} paths.opencodeFiles opencode.db가 없을 때 읽는 옛 JSON 경로
 * @param {string[]} [paths.agyFiles] Antigravity 대화 DB(conversations/*.db) 경로. 기본 빈 목록
 * @param {object} [range] 실행시간을 거를 범위. 토큰 항목은 거르지 않는다
 * @param {Function} [range.fromOf] 도구 이름을 받아 시작 날짜(YYYY-MM-DD, 그날 포함)를 돌려준다. null이면 전체 기간. 기본은 모든 도구 전체 기간
 * @param {boolean} [range.runtimeFull] true면 실행시간은 모든 도구를 전체 기간으로 읽는다. 기본 false
 * @returns {Promise<object>} 읽은 결과
 *   - entries: 토큰 항목 목록. 항목마다 읽은 도구(source)가 붙는다
 *   - runtimes: 실행시간 줄 목록. 줄마다 date, source, model, runtimeMs
 *   - allSourcesRead: 로그가 있는 도구를 모두 읽었으면 true
 *   - failedSources: 읽지 못한 도구 이름 목록
 *   - readSources: 로그가 있고 읽기에 성공한 도구 이름 목록
 */
export async function readLogs(paths, { fromOf = () => null, runtimeFull = false } = {}) {
  const claude = createClaudeRuntimeCollector();
  const codex = createCodexRuntimeCollector();
  const opencode = createOpencodeRuntimeCollector();
  const agy = createAgyRuntimeCollector();
  const { agyFiles = [] } = paths;

  const [claudeEntries, codexEntries, opencodeEntries, agyEntries] = await Promise.all([
    parseClaudeFiles(paths.claudeFiles, claude.onRecord),
    parseCodexFiles(paths.codexFiles, codex.onRecord),
    paths.opencodeDatabase
      ? parseOpencodeDatabase(paths.opencodeDatabase, undefined, opencode.onDatabase)
      : parseOpencodeFiles(paths.opencodeFiles),
    parseAgyFiles(agyFiles, agy.onRecord, agy.onReadError),
  ]);

  // 로그가 없는 소스(미설치)는 성공 조건에서 뺀다.
  // opencode 옛 JSON 저장소는 실행시간 범위 밖이고, 파일별 읽기 실패를 건너뛰어 실패 신호가 없으므로 파일이 있으면 읽은 것으로 센다.
  const results = [];
  if (paths.claudeFiles.length > 0) results.push(claude.result());
  if (paths.codexFiles.length > 0) results.push(codex.result());
  if (paths.opencodeDatabase) results.push(opencode.result());
  else if (paths.opencodeFiles.length > 0) results.push({ source: 'opencode', rows: [], ok: true });
  if (agyFiles.length > 0) results.push(agy.result());

  const entries = [
    ...tagged('claude', claudeEntries),
    ...tagged('codex', codexEntries),
    ...tagged('opencode', opencodeEntries),
    ...tagged('agy', agyEntries),
  ];
  return { entries, ...mergeRuntimeResults(results, runtimeFull ? () => null : fromOf) };
}
