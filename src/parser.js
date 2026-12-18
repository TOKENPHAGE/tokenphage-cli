import { glob } from 'glob';
import { homedir } from 'os';
import { basename, join } from 'node:path';
import { resolveClaudeDirs, resolveOpencodeDirs } from './lib/paths.js';
import { getCustomClaudePaths } from './auth.js';
import { readLogs } from './runtime/read-logs.js';
import { entriesInRange, tokenKeyOf } from './lib/token-range.js';

/**
 * 소스별 파서가 돌려준 항목들을 "날짜|모델" 단위 레코드로 합산한다. 구간 거르기는 entriesInRange 몫이다.
 * @param {Array<{date: string, model: string, inputTok: number, outputTok: number, cacheReadTok: number, cacheCreateTok: number}>} entries
 */
export function aggregateRecords(entries) {
  const agg = new Map();
  for (const entry of entries) {
    const key = tokenKeyOf(entry);
    const cur = agg.get(key) ?? { date: entry.date, model: entry.model, inputTok: 0, outputTok: 0, cacheReadTok: 0, cacheCreateTok: 0 };
    agg.set(key, {
      ...cur,
      inputTok: cur.inputTok + entry.inputTok,
      outputTok: cur.outputTok + entry.outputTok,
      cacheReadTok: cur.cacheReadTok + entry.cacheReadTok,
      cacheCreateTok: cur.cacheCreateTok + entry.cacheCreateTok,
    });
  }
  return Array.from(agg.values());
}

async function globSorted(pattern) {
  const files = await glob(pattern, { nodir: true });
  return files.sort(); // 파일 간 dedup(first-wins)의 기준 순서를 고정한다
}

/** Claude 설정 디렉터리 후보(기본 → XDG → config.json 지정)를 우선순위 순으로 반환한다. */
export function claudeDirCandidates() {
  return resolveClaudeDirs({
    home: homedir(),
    xdgConfigHome: process.env.XDG_CONFIG_HOME,
    customPaths: getCustomClaudePaths(),
  });
}

/** opencode 데이터 디렉터리 후보(XDG data home 기준)를 우선순위 순으로 반환한다. */
export function opencodeDirCandidates() {
  return resolveOpencodeDirs({
    home: homedir(),
    xdgDataHome: process.env.XDG_DATA_HOME,
  });
}

/** 도구별 로그 경로를 찾는다. */
async function discoverLogPaths() {
  // 경로가 겹쳐도 파일 간 first-wins dedup이 흡수하므로 순서만 보장하면 된다.
  const claudeFiles = [];
  for (const dir of claudeDirCandidates()) {
    claudeFiles.push(...await globSorted(`${dir.replaceAll('\\', '/')}/projects/**/*.jsonl`));
  }

  // sessions를 archived_sessions보다 먼저 — 같은 세션의 사본은 원본이 이긴다.
  const codexHome = (process.env.CODEX_HOME || join(homedir(), '.codex')).replaceAll('\\', '/'); // glob은 \를 이스케이프로 읽는다
  const codexFiles = [
    ...(await globSorted(`${codexHome}/sessions/**/*.jsonl`)),
    ...(await globSorted(`${codexHome}/archived_sessions/**/*.jsonl`)),
  ];

  // 최신 opencode는 data home 바로 아래 opencode.db에 저장한다.
  // DB가 있으면 그 파일만 직접 읽고(구버전에서 마이그레이션된 JSON과의 이중 집계 방지),
  // DB가 없는 구버전만 storage/message·part JSON을 읽는다.
  let opencodeDatabase = null;
  const opencodeFiles = [];
  for (const dir of opencodeDirCandidates()) {
    const base = dir.replaceAll('\\', '/');
    if (!opencodeDatabase) {
      [opencodeDatabase = null] = await globSorted(`${base}/opencode.db`);
    }
    if (!opencodeDatabase) {
      opencodeFiles.push(...await globSorted(`${base}/storage/message/**/*.json`));
      opencodeFiles.push(...await globSorted(`${base}/storage/part/**/*.json`));
    }
  }

  const agyHome = (process.env.TOKENPHAGE_AGY_HOME || join(homedir(), '.gemini', 'antigravity-cli')).replaceAll('\\', '/');
  const [agyDatabases, agyTranscripts] = await Promise.all([
    globSorted(`${agyHome}/conversations/*.db`),
    globSorted(`${agyHome}/brain/*/.system_generated/logs/transcript.jsonl`),
  ]);
  // 같은 대화의 DB와 transcript를 묶어 step index가 겹치는 사용량을 한 번만 센다.
  const agyFiles = new Map();
  for (const transcript of agyTranscripts) {
    const id = transcript.split(/[\\/]/).at(-4);
    agyFiles.set(id, { transcript });
  }
  for (const database of agyDatabases) {
    const id = basename(database, '.db');
    agyFiles.set(id, { ...agyFiles.get(id), database });
  }

  return { claudeFiles, codexFiles, opencodeDatabase, opencodeFiles, agyFiles: [...agyFiles.values()] };
}

/**
 * 실제 로그 경로를 찾아 읽는다. 경로를 찾은 직후 도구별 파일 수를 onFound로 알린다.
 * @param {object} range readLogs에 그대로 넘기는 읽을 범위
 * @param {Function} onFound 도구별 파일 수를 받는 함수. 예: { claude: 400, codex: 12, opencode: 1, agy: 0 }
 */
async function readLocalLogs(range, onFound) {
  const paths = await discoverLogPaths();
  onFound({
    claude: paths.claudeFiles.length,
    codex: paths.codexFiles.length,
    opencode: paths.opencodeDatabase ? 1 : paths.opencodeFiles.length, // DB가 있으면 그 파일 하나만 읽는다
    agy: paths.agyFiles.length,
  });
  return readLogs(paths, range);
}

/**
 * 로그를 한 번 읽어 토큰 레코드와 실행시간을 함께 계산한다.
 * 토큰은 키 합집합 규칙(entriesInRange)으로, 실행시간은 도구별 시작 날짜로 거른다.
 * @param {object} [range] 읽을 범위와 진행 알림. 넘기지 않은 값은 기본값을 쓴다
 * @param {Function} [range.fromOf] 도구 이름을 받아 시작 날짜(YYYY-MM-DD, 그날 포함)를 돌려준다. null이면 전체 기간. 기본은 모든 도구 전체 기간
 * @param {boolean} [range.runtimeFull] true면 실행시간은 모든 도구를 전체 기간으로 읽는다. 기본 false
 * @param {Function} [range.onFound] 로그 경로를 찾은 직후 도구별 파일 수를 받는다(진행 표시용). 기본은 아무것도 안 함
 * @param {Function} [read] 로그 읽기 구현. 기본은 실제 로그를 읽는 readLocalLogs, 테스트는 가짜를 넣는다
 * @returns {Promise<{ records: Array<{date: string, model: string, inputTok: number, outputTok: number, cacheReadTok: number, cacheCreateTok: number}>,
 *   runtimes: Array<{ date: string, source: 'claude'|'codex'|'opencode'|'agy', model: string, runtimeMs: number }>,
 *   allSourcesRead: boolean, failedSources: string[], readSources: string[] }>}
 */
export async function parseLogs({ fromOf = () => null, runtimeFull = false, onFound = () => {} } = {}, read = readLocalLogs) {
  const { entries, ...rest } = await read({ fromOf, runtimeFull }, onFound);
  return { records: aggregateRecords(entriesInRange(entries, fromOf)), ...rest };
}
