import { format } from 'node:util';
import chalk from 'chalk';
import { accent } from './gradient.js';

const FRAMES = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];
const PERIOD = 80; // 메뉴 애니메이션과 같은 프레임 간격(ms)
// 긴 줄이 터미널 폭에서 접히면 다시 그릴 때 올라갈 줄 수가 어긋나므로 그리는 동안 자동 줄바꿈을 끈다
const NO_WRAP = '\x1b[?7l';
const WRAP = '\x1b[?7h';

/** 다시 그려도 되는 출력인지. hook 자동 sync는 stdout이 sync.log라 TTY가 아니다. */
function canDraw(stream, env) {
  return stream.isTTY === true
    && (!env.CI || env.CI === 'false')
    && env.TERM !== 'dumb'
    && env.TOKENPHAGE_NO_ANIM !== '1';
}

/**
 * 단계 목록을 처음부터 보여 주고, 진행 중인 단계만 스피너와 경과 시간으로 움직이는 표시.
 * 그릴 수 없는 출력이면 단계 시작마다 "<제목>..." 한 줄만 log로 남긴다.
 * 그리는 동안 log로 받은 줄과 console.warn 경고는 블록이 깨지지 않게 모아 뒀다가 end()에서 블록 아래에 찍는다.
 *
 * 돌려주는 객체의 함수:
 *   run(i, task)   i번 단계를 진행 중으로 두고 task를 실행한다. task 결과를 돌려주고, 실패하면 같은 예외를 올린다
 *   note(i, text)  i번 단계 줄 끝에 메모를 붙인다
 *   skip(i)        i번 단계를 건너뜀으로 표시한다
 *   log(line)      줄을 남긴다. 그리는 중이면 end까지 모아 둔다
 *   end()          타이머를 멈추고 console.warn을 되돌린 뒤 모아 둔 줄을 찍는다. 실패해도 반드시 불러야 프로세스가 끝난다
 *
 * @param {string[]} titles 단계 제목
 * @param {object} [deps] 테스트에서 바꿔 넣는 출력과 환경
 * @param {Function} [deps.log] 줄 출력. 기본 console.log
 * @param {object} [deps.stream] 블록을 그릴 출력. 기본 process.stdout
 * @param {object} [deps.env] 환경변수. 기본 process.env
 */
export function createChecklist(titles, { log = console.log, stream = process.stdout, env = process.env } = {}) {
  if (!canDraw(stream, env)) {
    return {
      run: (i, task) => { log(`${titles[i]}...`); return task(); },
      note: () => {},
      skip: () => {},
      log,
      end: () => {},
    };
  }

  const steps = titles.map((title) => ({ title, state: 'pending', note: '', start: 0, ms: 0 }));
  const width = Math.max(...titles.map((title) => title.length));
  const held = [];
  let frame = 0;
  let drawn = false;
  let timer = null;
  // 파서가 직접 찍는 경고(opencode)가 블록 아래에 바로 찍히면 다음 그리기가 그 줄을 지우므로 end까지 모은다
  const consoleWarn = console.warn;
  console.warn = (...args) => { held.push(format(...args)); };

  const markOf = (step) => ({
    pending: chalk.dim('○'),
    running: accent(FRAMES[frame % FRAMES.length]),
    done: chalk.green('✓'),
    failed: chalk.red('✗'),
    skipped: chalk.dim('–'),
  })[step.state];
  const secondsOf = (step) => {
    if (step.state === 'pending' || step.state === 'skipped') return '';
    const ms = step.state === 'running' ? Date.now() - step.start : step.ms;
    return `${(ms / 1000).toFixed(1)}s`;
  };
  const lineOf = (step) => `  ${markOf(step)} ${step.title.padEnd(width)}  ${secondsOf(step).padStart(6)}  ${chalk.dim(step.note)}`.trimEnd();
  const draw = () => {
    frame += 1;
    const up = drawn ? `\x1b[${steps.length}A\x1b[J` : ''; // 커서는 블록 아래 줄 맨 앞에 있다
    stream.write(`${up}${NO_WRAP}${steps.map(lineOf).join('\n')}\n${WRAP}`);
    drawn = true;
  };
  const settle = (step, state) => {
    Object.assign(step, { state, ms: Date.now() - step.start });
    draw();
  };

  return {
    async run(i, task) {
      Object.assign(steps[i], { state: 'running', start: Date.now() });
      timer ??= setInterval(draw, PERIOD);
      draw();
      try {
        const result = await task();
        settle(steps[i], 'done');
        return result;
      } catch (err) {
        settle(steps[i], 'failed');
        throw err;
      }
    },
    note(i, text) {
      steps[i].note = text;
      draw();
    },
    skip(i) {
      steps[i].state = 'skipped';
      draw();
    },
    log: (line) => { held.push(line); },
    end() {
      clearInterval(timer);
      console.warn = consoleWarn;
      for (const line of held.splice(0)) log(line);
    },
  };
}
