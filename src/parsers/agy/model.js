// AGY는 같은 모델을 추론 강도마다 다른 이름으로 남긴다.
//   gemini-4-neon-high, gemini-4-neon-medium, gemini-4-neon
//   gemini-4-hydrogen-tiered-xhigh, gemini-4-hydrogen-medium
// 강도 접미사(앞에 붙는 -tiered 포함)를 떼어 기본 모델 이름 하나로 모은다.
// 강도가 아닌 변형(예: gemini-4-hydrogen-sonar)은 다른 모델이므로 그대로 둔다.
const EFFORT_SUFFIX = /(?:-tiered)?-(?:minimal|low|medium|high|xhigh|max)$/i;

/**
 * AGY 모델 이름에서 추론 강도 접미사를 떼어 기본 모델 이름을 돌려준다.
 * @param {string} model AGY가 기록한 모델 이름
 * @returns {string} 기본 모델 이름. 접미사가 없거나 떼면 빈 문자열이 되는 값은 그대로 돌려준다
 */
export function normalizeAgyModel(model) {
  if (typeof model !== 'string') return model;
  return model.replace(EFFORT_SUFFIX, '') || model;
}
