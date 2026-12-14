/**
 * 浏览器进程的生命周期。
 *
 * 只负责「起进程 / 关进程 / 判断活着」；台账由 api 层维护。
 *
 * 关闭流程是三步：先 CDP Browser.close 请它自己退，等不到再强杀，
 * 最后把退出标记改回正常——强杀不走 Chromium 的退出流程，不改标记
 * 下次开窗就会弹「要恢复页面吗」。
 */
import { execFile, spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { join } from 'node:path';

import { BROWSER_DIR, CHROME_EXE, CDP_PORT_BASE, PROFILES_DIR, START_TIMEOUT_MS, STOP_GRACE_MS } from './config.mjs';
import { closeViaCdp, waitForCdp } from './cdp.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * 判断进程是否还活着。
 * @param {number} pid 进程号
 * @returns {Promise<boolean>}
 */
export async function isAlive(pid) {
  if (!pid) return false;
  // POSIX：kill(pid,0) 不死即真——进程在返回 true，不存在抛 ESRCH。
  // ESPEEK/EPERM 之类也视作活着，免得误杀别人的进程。
  if (process.platform !== 'win32') {
    try { process.kill(pid, 0); return true; } catch { return false; }
  }
  return new Promise((resolve) => {
    // 沙箱/受限环境 spawn EPERM：视作活着（reconcile 不该因此崩）。
    let child;
    try {
      child = execFile('tasklist', ['/FI', `PID eq ${pid}`, '/NH'],
        (err, stdout) => {
          if (err) return resolve(false);
          resolve(String(stdout).includes(String(pid)));
        });
    } catch (err) {
      if (err && err.code === 'EPERM') return resolve(true);
      return resolve(false);
    }
    child.on('error', (err) => resolve(!!(err && err.code === 'EPERM')));
  });
}

/**
 * 找一个没被占用的调试端口。
 * @param {Iterable<number>} used 已被台账占用的端口
 * @returns {Promise<number>}
 */
export async function findFreePort(used = []) {
  const taken = new Set(used);
  for (let port = CDP_PORT_BASE + 1; port < CDP_PORT_BASE + 500; port += 1) {
    if (taken.has(port)) continue;
    if (await portFree(port)) return port;
  }
  throw new Error('没有可用的调试端口');
}

/**
 * 端口是否空闲（本机没有监听）。
 * @param {number} port
 * @returns {Promise<boolean>}
 */
function portFree(port) {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once('error', () => resolve(false));
    srv.once('listening', () => srv.close(() => resolve(true)));
    srv.listen(port, '127.0.0.1');
  });
}

/**
 * 把「上次是否正常退出」标记改回正常。
 *
 * 强杀进程不走退出流程，Chromium 下次启动会认为上次崩了。启动前与关闭后各写一次。
 * Chromium 150 实际读的是 user_experience_metrics.stability.exited_cleanly
 * （优雅退出后它自己写 true），profile.exit_type 是老版本位置，一起写掉。
 *
 * @param {string} userDataDir profile 数据目录
 */
export function normalizeExitState(userDataDir) {
  if (!userDataDir || !existsSync(userDataDir)) return;
  for (const name of ['Local State', 'Preferences']) {
    const file = join(userDataDir, name);
    if (!existsSync(file)) continue;
    try {
      const raw = JSON.parse(readFileSync(file, 'utf8'));
      raw.profile = raw.profile || {};
      raw.profile.exit_type = 'Normal';
      raw.profile.exited_cleanly = true;
      raw.user_experience_metrics = raw.user_experience_metrics || {};
      raw.user_experience_metrics.stability = raw.user_experience_metrics.stability || {};
      raw.user_experience_metrics.stability.exited_cleanly = true;
      if (raw.session && typeof raw.session === 'object') {
        raw.session.exit_type = 'Normal';
      }
      writeFileSync(file, JSON.stringify(raw), 'utf8');
    } catch {
      // 文件坏了或被占用就跳过：这只是个提示位，不影响能否启动
    }
  }
}

/**
 * 取某个 profile 的数据目录。
 * @param {string} id profile 标识
 * @returns {string}
 */
export function userDataDirOf(id) {
  return join(PROFILES_DIR, id);
}

/**
 * 启动一个 profile 对应的浏览器。
 *
 * @param {object} params
 * @param {string} params.id profile 标识
 * @param {string[]} params.args 完整命令行参数
 * @param {number} params.port 调试端口
 * @returns {Promise<{pid:number, cdpUrl:string}>}
 */
export async function launch({ id, args, port }) {
  if (!existsSync(CHROME_EXE)) {
    throw new Error(`找不到浏览器：${CHROME_EXE}`);
  }
  const dir = userDataDirOf(id);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  // 上一轮若被强杀，这里清掉异常退出标记，否则开窗就弹恢复气泡
  normalizeExitState(dir);

  const child = spawn(CHROME_EXE, args, {
    detached: true,
    stdio: 'ignore',
    cwd: BROWSER_DIR,
    // windowsHide:true 会经 STARTUPINFO.wShowWindow 传给 Chromium——
    // 主窗按 SW_HIDE 建成隐藏态，Windows 上指纹窗"看不见/白屏"的根治。
    // chrome 是 GUI 子系统进程，本来就不会弹控制台窗，设 false 无副作用。
    windowsHide: false,
  });
  child.unref();

  const ready = await waitForCdp(port, START_TIMEOUT_MS);
  if (!ready) {
    // 起不来就别留着半死进程
    try { await killTree(child.pid); } catch { /* 已经没了 */ }
    throw new Error(`浏览器在 ${START_TIMEOUT_MS}ms 内没有开放调试端口 ${port}`);
  }
  return { pid: child.pid, cdpUrl: `http://127.0.0.1:${port}` };
}

/**
 * 关闭一个 profile 的浏览器：先优雅关，再强杀兜底，最后归零退出标记。
 *
 * @param {object} record 台账里的记录（需要 pid、port、id）
 * @returns {Promise<{graceful:boolean, killed:boolean}>}
 */
export async function shutdown(record) {
  const alive = await isAlive(record.pid);
  let graceful = false;

  if (alive && record.port) {
    try {
      graceful = await closeViaCdp(record.port, STOP_GRACE_MS);
    } catch {
      // CDP 端点应答异常时直接走强杀，不在这里中断关闭流程
      graceful = false;
    }
  }

  if (graceful) {
    const deadline = Date.now() + STOP_GRACE_MS;
    while (Date.now() < deadline) {
      if (!(await isAlive(record.pid))) break;
      await sleep(200);
    }
  }

  let killed = false;
  if (await isAlive(record.pid)) {
    await killTree(record.pid);
    killed = true;
  }

  // 强杀不会替我们写退出标记，补一次；优雅退出时 Chromium 已经自己写好了
  if (killed) normalizeExitState(userDataDirOf(record.id));

  return { graceful, killed };
}

/**
 * 强杀整个进程树。
 * @param {number} pid 进程号
 * @returns {Promise<void>}
 */
function killTree(pid) {
  if (process.platform !== 'win32') {
    // detached spawn 让子进程成为新进程组组长，负 pid 一次杀整棵树；
    // 组不在了就退化为单 pid。
    try { process.kill(-pid, 'SIGKILL'); }
    catch {
      try { process.kill(pid, 'SIGKILL'); } catch { /* 已经死了 */ }
    }
    return sleep(300);
  }
  return new Promise((resolve) => {
    execFile('taskkill', ['/PID', String(pid), '/T', '/F'], () => resolve());
  });
}
