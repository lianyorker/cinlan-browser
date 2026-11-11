/**
 * solver 压测：循环 reload reCAPTCHA demo 页，每轮喂一个新挑战给
 * 窗内 solver（src/solver.mjs）。通过率从服务日志的 solved/manual 统计。
 *
 * 用法：node dev/solvebench.mjs [port] [rounds] [intervalSec]
 *   port        调试端口（档开着的那个），默认 9301
 *   rounds      轮数，默认 30
 *   intervalSec 每轮间隔（秒），默认 120——solver 8 轮上限+重试
 *               大约 ~90s，给足不截断
 */
import { evaluateInPage } from '../src/cdp.mjs';

const port = Number(process.argv[2] || 9301);
const rounds = Number(process.argv[3] || 30);
const interval = Number(process.argv[4] || 120) * 1000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

console.log(`solvebench: port=${port} rounds=${rounds} `
  + `interval=${interval / 1000}s`);

// 首题来自开窗初始页：先等 interval 让它解完，再 reload 出题——
// 立即 reload 会把在解的 solver 炸飞（执行上下文销毁 → error）。
for (let r = 1; r <= rounds; r += 1) {
  await sleep(interval);
  const t = new Date().toISOString().slice(11, 19);
  try {
    await evaluateInPage(port, 'location.reload(); "ok"', 5000,
      { reload: false });
    console.log(`[${t}] round ${r}: reload sent`);
  } catch (e) {
    console.log(`[${t}] round ${r}: reload FAIL ${e.message}`);
  }
}
console.log('solvebench done');
