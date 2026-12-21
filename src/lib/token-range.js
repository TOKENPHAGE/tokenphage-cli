// 토큰 구간: 키 합집합 규칙.
// 서버 토큰 표는 (기기, 날짜, 모델) 한 줄을 통째로 덮어쓰고 도구 구분이 없다.
// 도구별 구간으로 항목을 거르면 두 도구가 같은 날짜·모델을 쓴 줄이 한 도구 몫만으로 덮어써지므로,
// 어느 도구의 구간에든 들어간 날짜|모델 키를 고르고 그 키의 항목은 도구와 상관없이 모두 남긴다.

/** 토큰 레코드 한 줄의 키(날짜|모델). 서버 토큰 표의 행 단위와 같다. */
export const tokenKeyOf = (entry) => `${entry.date}|${entry.model}`;

/**
 * 보낼 키에 속하는 토큰 항목만 남긴다(합산 전).
 * @param {Array<{date: string, model: string, source: string}>} entries 도구 표기가 붙은 토큰 항목
 * @param {(source: string) => string|null} fromOf 도구별 시작 날짜 YYYY-MM-DD(포함). null이면 전체 기간
 * @returns {Array<object>} 어느 도구의 구간에든 들어간 키의 항목 전부
 */
export function entriesInRange(entries, fromOf) {
  const keys = new Set();
  for (const entry of entries) {
    const from = fromOf(entry.source);
    if (!from || entry.date >= from) keys.add(tokenKeyOf(entry));
  }
  return entries.filter((entry) => keys.has(tokenKeyOf(entry)));
}
