/**
 * 与 Chromium 的 CDP 通道。
 *
 * 两件事：
 * 1. 优雅关闭（Browser.close），让 Chromium 走正常退出流程；
 * 2. 给每个新页面注入命令行给不了的覆盖项——时区、语言、地理位置。
 *
 * 时区为什么必须走这里：实测 `--fingerprint-timezone` 是无效参数，
 * `--fingerprint=<seed>` 只改 CPU 核数、Canvas 等，时区恒等于系统时区。
 * 要按代理 IP 匹配时区，只能在页面脚本执行前用 Emulation 域覆盖。
 */

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * 页面→本机的端口扫描封锁表。
 *
 * 网站 fetch/WebSocket 打 127.0.0.1/localhost 各端口，按响应时序就能
 * 摸出「这台机器开着调试端口(9300+)/API(9410/9411)/别的服务」——调试
 * 端口活着本身就是自动化铁证。商用指纹浏览器叫「端口扫描保护」，默认开。
 * 这里把 loopback 全禁掉：正常站点不需要连用户本机服务。
 */
const _LOCAL_BLOCKS = [
  '*://127.0.0.1/*', '*://localhost/*', '*://*.localhost/*',
  '*://[::1]/*', '*://[0:0:0:0:0:0:0:1]/*',
];

/**
 * 取浏览器的 CDP WebSocket 端点。
 *
 * 返回值只有两种：端点字符串，或 null。null 专指「端口上没人应答」——
 * 也就是浏览器还没起来/已经退出，调用方可以安全地继续轮询。
 * 端口应答了但内容不对（HTTP 错误、缺字段、JSON 坏）属于真异常，抛出带原因的错误，
 * 不要混进 null 里，否则「还没起好」和「起了个坏东西」就分不开了。
 *
 * @param {number} port 调试端口
 * @param {number} [timeoutMs] 单次请求超时
 * @returns {Promise<string|null>} 端点地址，端口无监听时返回 null
 */
export async function browserWsUrl(port, timeoutMs = 1500) {
  let res;
  try {
    res = await fetch(`http://127.0.0.1:${port}/json/version`, {
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    // 连接被拒 / 超时：端口还没有人监听，属于「还没好」
    if (err?.name === 'TimeoutError' || err?.name === 'AbortError') return null;
    if (err?.cause?.code === 'ECONNREFUSED' || err?.cause?.code === 'ECONNRESET') return null;
    throw new Error(`探测 CDP 端口 ${port} 失败: ${err?.message || err}`);
  }
  if (!res.ok) throw new Error(`CDP 端点 ${port} 返回 HTTP ${res.status}`);
  let info;
  try {
    info = await res.json();
  } catch {
    throw new Error(`CDP 端点 ${port} 返回的不是 JSON`);
  }
  if (!info.webSocketDebuggerUrl) {
    throw new Error(`CDP 端点 ${port} 没有 webSocketDebuggerUrl`);
  }
  return info.webSocketDebuggerUrl;
}

/**
 * 等浏览器把调试端口打开。
 * @param {number} port 调试端口
 * @param {number} timeoutMs 上限
 * @returns {Promise<boolean>} 是否就绪
 */
export async function waitForCdp(port, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await browserWsUrl(port, 800)) return true;
    await sleep(200);
  }
  return false;
}

/**
 * 请浏览器自己退出。
 *
 * 走正常退出流程，Chromium 会写 exited_cleanly=true，下次开窗不弹恢复气泡。
 * @param {number} port 调试端口
 * @param {number} timeoutMs 等连接断开的上限
 * @returns {Promise<boolean>} 是否成功发出关闭请求
 */
export async function closeViaCdp(port, timeoutMs = 2000) {
  const wsUrl = await browserWsUrl(port);
  if (!wsUrl) return false;

  const ws = new WebSocket(wsUrl);
  const opened = await new Promise((r) => {
    const t = setTimeout(() => r(false), 1500);
    ws.onopen = () => { clearTimeout(t); r(true); };
    ws.onerror = () => { clearTimeout(t); r(false); };
  });
  if (!opened) return false;

  try {
    ws.send(JSON.stringify({ id: 1, method: 'Browser.close', params: {} }));
  } catch {
    return false;
  }
  await new Promise((r) => {
    ws.onclose = r;
    setTimeout(r, timeoutMs);
  });
  try { ws.close(); } catch { /* 已经断了 */ }
  return true;
}

/**
 * 给一个已启动的浏览器装上覆盖注入。
 *
 * 用 Target.setAutoAttach + waitForDebuggerOnStart，让新页面在脚本执行前
 * 停下来，先应用时区/语言/地理位置，再放行——否则首屏脚本已经读到了
 * 真实时区，覆盖就晚了。
 *
 * @param {number} port 调试端口
 * @param {object} overrides cdpOverrides() 的返回值
 * @returns {Promise<{close:()=>void, applied:number}>}
 */
export async function attachOverrides(port, overrides) {
  const wsUrl = await browserWsUrl(port);
  if (!wsUrl) throw new Error('浏览器没有开放 CDP 端点');

  const ws = new WebSocket(wsUrl);
  await new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = () => reject(new Error('连不上 CDP'));
    setTimeout(() => reject(new Error('连 CDP 超时')), 3000);
  });

  let nextId = 1;
  const pending = new Map();
  let applied = 0;
  /** 已经注入过的 targetId，避免 auto-attach 与轮询重复处理同一页。 */
  const injected = new Set();

  ws.onmessage = async (event) => {
    let msg;
    try { msg = JSON.parse(event.data); } catch { return; }

    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) reject(new Error(msg.error.message));
      else resolve(msg.result);
      return;
    }

    if (msg.method !== 'Target.attachedToTarget') return;

    // 整段包起来：这个回调里任何一次 await 抛出都不能让进程退出。
    // 页面可能在我们处理期间就被关掉，这时 send 会超时——属于正常情况。
    const { sessionId, targetInfo } = msg.params;
    try {
      // page + OOPIF iframe 都要注入：跨域 iframe（recaptcha 一类）是独立
      // renderer/session，只注 page 会让 iframe 里的脚本读到系统时区，
      // 与主页注入值矛盾——风控眼里就是「同一页两个时区」。
      const t = targetInfo.type;
      if ((t === 'page' || t === 'iframe') && !injected.has(targetInfo.targetId)) {
        injected.add(targetInfo.targetId);
        try {
          await applyToSession(send, sessionId, overrides);
          applied += 1;
        } catch {
          // 注入失败不该把页面卡死，放行即可
        }
      }
    } finally {
      // 页面被等在这里，无论如何都要放行，否则那个标签页永远白屏
      try {
        await send('Runtime.runIfWaitingForDebugger', {}, sessionId);
      } catch {
        // 会话已经没了（页面关闭/跳转），不用管
      }
    }
  };

  /** 发一条 CDP 命令，可按 sessionId 定向到某个页面。 */
  function send(method, params = {}, sessionId) {
    return new Promise((resolve, reject) => {
      const id = nextId++;
      pending.set(id, { resolve, reject });
      const payload = { id, method, params };
      if (sessionId) payload.sessionId = sessionId;
      ws.send(JSON.stringify(payload));
      setTimeout(() => {
        if (pending.has(id)) {
          pending.delete(id);
          reject(new Error(`${method} 超时`));
        }
      }, 5000);
    });
  }

  await send('Target.setAutoAttach', {
    autoAttach: true,
    waitForDebuggerOnStart: true,
    flatten: true,
  });

  // 浏览器刚起来时页面往往还没建好，getTargets 一次可能拿到空列表。
  // 轮询到至少有一个 page 并注入为止，否则启动时的注入会静默落空
  // ——表现为「配了时区，页面却还是系统时区」。
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline) {
    let pages = [];
    try {
      const { targetInfos } = await send('Target.getTargets');
      pages = targetInfos.filter(
        (t) => t.type === 'page' || t.type === 'iframe');
    } catch {
      pages = [];
    }
    for (const t of pages) {
      if (injected.has(t.targetId)) continue;
      injected.add(t.targetId);
      try {
        const { sessionId } = await send('Target.attachToTarget', {
          targetId: t.targetId,
          flatten: true,
        });
        await applyToSession(send, sessionId, overrides);
        applied += 1;
      } catch {
        // 该页可能已经关闭，或者 auto-attach 抢先接管了
      }
    }
    if (pages.length) break;
    await sleep(200);
  }

  return {
    applied,
    close: () => { try { ws.close(); } catch { /* 已断 */ } },
  };
}

/**
 * 在已启动的浏览器里打开若干页面。
 *
 * 启动时只给 about:blank，等覆盖注入装好后再调这里打开真正的目标页——
 * 否则首屏脚本在注入生效前就读到了真实时区。
 *
 * @param {number} port 调试端口
 * @param {string[]} urls 要打开的地址
 * @returns {Promise<number>} 实际打开的数量
 */
export async function openUrls(port, urls) {
  const list = (urls || []).filter((u) => typeof u === 'string' && u.trim());
  if (!list.length) return 0;

  const wsUrl = await browserWsUrl(port);
  if (!wsUrl) throw new Error('浏览器没有开放 CDP 端点');

  const ws = new WebSocket(wsUrl);
  await new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = () => reject(new Error('连不上 CDP'));
    setTimeout(() => reject(new Error('连 CDP 超时')), 3000);
  });

  let nextId = 1;
  const pending = new Map();
  ws.onmessage = (event) => {
    let msg;
    try { msg = JSON.parse(event.data); } catch { return; }
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) reject(new Error(msg.error.message));
      else resolve(msg.result);
    }
  };

  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const id = nextId++;
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params }));
    setTimeout(() => {
      if (pending.has(id)) { pending.delete(id); reject(new Error(`${method} 超时`)); }
    }, 8000);
  });

  let opened = 0;
  for (const url of list) {
    try {
      await send('Target.createTarget', { url });
      opened += 1;
    } catch {
      // 单个地址打不开不该影响其余地址
    }
  }
  try { ws.close(); } catch { /* 已断 */ }
  return opened;
}

/**
 * 对单个页面会话应用覆盖项。
 * @param {Function} send CDP 发送函数
 * @param {string} sessionId 页面会话
 * @param {object} overrides 覆盖项
 */
async function applyToSession(send, sessionId, overrides) {
  // 端口扫描保护：拦页面→loopback 的一切请求（商用指纹浏览器的
  // scan_port_type 默认开）。失败不致命，页面照常跑。
  try {
    await send('Network.enable', {}, sessionId);
    await send('Network.setBlockedURLs', { urls: _LOCAL_BLOCKS }, sessionId);
  } catch { /* 个别 target 不支持就当没开 */ }
  if (overrides.timezone) {
    await send('Emulation.setTimezoneOverride', { timezoneId: overrides.timezone }, sessionId);
  }
  if (overrides.locale) {
    await send('Emulation.setLocaleOverride', { locale: overrides.locale }, sessionId);
  }
  if (overrides.geolocation) {
    await send('Emulation.setGeolocationOverride', {
      latitude: overrides.geolocation.latitude,
      longitude: overrides.geolocation.longitude,
      accuracy: overrides.geolocation.accuracy ?? 100,
    }, sessionId);
  }
  // 地理位置的权限提示：问/允许/禁止
  const permission = overrides.permission || 'allow';
  if (permission === 'allow') {
    try {
      await send('Browser.grantPermissions', {
        origin: '*',
        permissions: ['geolocation'],
      }, sessionId);
    } catch { /* 浏览器级命令在页面会话里可能不支持，忽略 */ }
  } else if (permission === 'block') {
    try {
      await send('Browser.resetPermissions', {}, sessionId);
    } catch { /* 同上 */ }
  }
}
