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

/** UA-CH platform 名称映射：profile.platform → Sec-CH-UA-Platform 值。 */
const _UAD_PLATFORM = {
  windows: 'Windows', macos: 'macOS', linux: 'Linux', android: 'Android',
};

/**
 * platformVersion 按档平台+seed 派生，值全是真机实测出现过的：
 * Win10 恒 '10.0.0'；Win11 22H2→'13.0.0'、23H2→'15.0.0'、24H2→'19.0.0'。
 * 同一档恒同值（seed 定），跨档才有分布——批量关联面不至于全撞。
 */
function _uadPlatformVersion(o) {
  if (o.platformVersion) return o.platformVersion;
  const s = (o.seed >>> 0) || 0;
  const p = o.platform || 'windows';
  if (p === 'macos') return ['13.6.0', '14.5.0', '15.5.0'][s % 3];
  if (p === 'linux') return ['6.5.0', '6.8.0', '6.11.0'][s % 3];
  if (p === 'android') return ['13.0.0', '14.0.0', '15.0.0'][s % 3];
  return ['10.0.0', '10.0.0', '13.0.0', '15.0.0', '19.0.0'][s % 5];
}

/**
 * UA-CH 元数据：按 Chromium 源码公式计算 GREASE 品牌与排序。
 *
 * 内核自带的 GREASE 是过期值（Not/A)Brand;v="8"，Chrome ~125 的值）：
 * user_agent_utils.cc 用主版本号作种子，字符表 11 项、版本表 3 项、
 * 排列表 6 项。真 Chrome 150 应报 Not;A=Brand;v="8"，序 [GREASE,Chromium,
 * Google Chrome]——排列规律已对照 143-157 三个完整周期验证。
 * 站点拿公式一算便知真伪，所以整套值都由这里统一产出：
 * setUserAgentOverride（请求头+page JS 两侧）与 worker 补丁共用。
 */
const _GREASE_CHARS = [' ', '(', ':', '-', '.', '/', ')', ';', '=', '?', '_'];
const _GREASE_VERS = ['8', '99', '24'];
// major%6 的品牌排列：0=GREASE 1=Chromium 2=GoogleChrome
const _BRAND_PERM = [
  [0, 1, 2], [0, 2, 1], [1, 0, 2], [2, 0, 1], [1, 2, 0], [2, 1, 0],
];
const _UA_OS = {
  windows: 'Windows NT 10.0; Win64; x64',
  macos: 'Macintosh; Intel Mac OS X 10_15_7',
  linux: 'X11; Linux x86_64',
};

function _uadMeta(o) {
  const major = o.uaMajor || '150';
  const full = o.uaFull || '150.0.7871.186';
  const m = parseInt(major, 10) || 150;
  const grease = 'Not' + _GREASE_CHARS[m % 11]
    + 'A' + _GREASE_CHARS[(m + 1) % 11] + 'Brand';
  const gver = _GREASE_VERS[m % 3];
  const entries = [
    { brand: grease, version: gver },
    { brand: 'Chromium', version: major },
    { brand: 'Google Chrome', version: major },
  ];
  const brands = _BRAND_PERM[m % 6].map((i) => entries[i]);
  const fullVersionList = brands.map((b) => ({
    brand: b.brand,
    version: b.brand === grease ? `${gver}.0.0.0` : full,
  }));
  return {
    userAgent: `Mozilla/5.0 (${_UA_OS[o.platform] || _UA_OS.windows}) `
      + `AppleWebKit/537.36 (KHTML, like Gecko) `
      + `Chrome/${major}.0.0.0 Safari/537.36`,
    userAgentMetadata: {
      brands,
      fullVersionList,
      fullVersion: full,
      platform: o.uaPlatform || 'Windows',
      platformVersion: o.uaPlatformVersion || '10.0.0',
      architecture: o.uaArch || 'x86',
      bitness: '64',
      model: '',
      mobile: false,
      wow64: false,
    },
  };
}

/**
 * 补 worker 侧缺失的 userAgentData。内核只盖 page 的 Navigator，
 * WorkerNavigator 裸奔（真 Chrome 两侧都有）——worker 里读
 * navigator.userAgentData 为 undefined 就是「这不是真 Chrome」的现成证据。
 * 经 Target auto-attach 挂到 worker 会话上 Runtime.evaluate 注入，
 * 值与 _uadMeta 算出的正确 GREASE/排序逐项一致。
 */
function _workerUadScript(o) {
  const meta = _uadMeta(o);
  const b = JSON.stringify(meta.userAgentMetadata.brands);
  const fb = JSON.stringify(meta.userAgentMetadata.fullVersionList);
  const pf = meta.userAgentMetadata.platform;
  const pfv = meta.userAgentMetadata.platformVersion;
  const arch = meta.userAgentMetadata.architecture;
  const full = meta.userAgentMetadata.fullVersion;
  return `try{
if(!navigator.userAgentData){
const _b=${b};
const _fb=${fb};
const _uad={brands:_b.slice(),mobile:false,platform:'${pf}',
getHighEntropyValues:(h)=>Promise.resolve({architecture:'${arch}',bitness:'64',
brands:_b.slice(),fullVersionList:_fb.slice(),mobile:false,model:'',
platform:'${pf}',platformVersion:'${pfv}',uaFullVersion:'${full}',wow64:false}),
toJSON:()=>({brands:_b.slice(),mobile:false,platform:'${pf}'})};
Object.defineProperty(Object.getPrototypeOf(navigator),'userAgentData',
{get:()=>_uad});
}}catch(e){}`;
}

/**
 * 读内核自报版本：/json/version 的 Browser 字段形如
 * "Chrome/150.0.7871.186"，取出版本串给 UA-CH 兜底用——
 * 内核升级后自动跟，不会在注入脚本里静默过期。
 * @param {number} port 调试端口
 * @returns {Promise<string|null>} 完整版本串，读不到返回 null
 */
async function browserVersion(port) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/json/version`, {
      signal: AbortSignal.timeout(1500),
    });
    if (!res.ok) return null;
    const info = await res.json();
    const m = /Chrome\/(\d+\.\d+\.\d+\.\d+)/.exec(info.Browser || '');
    return m ? m[1] : null;
  } catch {
    return null;
  }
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
 * 在已启动浏览器的第一个 page 里执行一段表达式，返回其值。
 * 用于指纹自检：读回 navigator/Intl/screen 等实际生效值与预期比对。
 * @param {number} port 调试端口
 * @param {string} expression JS 表达式（可返回 Promise，会 await）
 * @param {number} [timeoutMs] 单条 CDP 命令超时
 * @returns {Promise<*>} 表达式求值结果
 */
export async function evaluateInPage(port, expression, timeoutMs = 8000,
                                     { reload = false } = {}) {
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
    if (!msg.id || !pending.has(msg.id)) return;
    const { resolve, reject } = pending.get(msg.id);
    pending.delete(msg.id);
    if (msg.error) reject(new Error(msg.error.message));
    else resolve(msg.result);
  };
  const send = (method, params = {}, sessionId) => {
    const id = nextId++;
    const msg = { id, method, params };
    if (sessionId) msg.sessionId = sessionId;
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      ws.send(JSON.stringify(msg));
      setTimeout(() => {
        if (pending.has(id)) {
          pending.delete(id);
          reject(new Error(`${method} 超时`));
        }
      }, timeoutMs);
    });
  };

  try {
    const { targetInfos } = await send('Target.getTargets');
    const page = targetInfos.find((t) => t.type === 'page');
    if (!page) throw new Error('没有可用页面');
    const { sessionId } = await send('Target.attachToTarget', {
      targetId: page.targetId, flatten: true });
    if (reload) {
      // 预注入脚本只对注入后新建的文档生效——启动时的 about:blank
      // 是注入前的老文档，读不到伪装。导航一次逼出新文档再探。
      await send('Page.enable', {}, sessionId).catch(() => {});
      await send('Page.navigate', { url: 'about:blank' }, sessionId)
        .catch(() => {});
      await sleep(700);
    }
    const { result, exceptionDetails } = await send('Runtime.evaluate', {
      expression, returnByValue: true, awaitPromise: true }, sessionId);
    if (exceptionDetails) {
      throw new Error(`探针执行异常: ${exceptionDetails.text}`);
    }
    return result?.value;
  } finally {
    try { ws.close(); } catch { /* 已经断了 */ }
  }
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
  // 内核版本回读：UA-CH 兜底/worker 补丁要跟真实内核版本走，
  // 升级内核自动跟，不在注入脚本里静默过期。
  const _ver = await browserVersion(port);
  overrides = {
    ...overrides,
    uaPlatform: overrides.uaPlatform
      || _UAD_PLATFORM[overrides.platform] || 'Windows',
    uaPlatformVersion: overrides.uaPlatformVersion
      || _uadPlatformVersion(overrides),
    uaArch: overrides.uaArch || (overrides.platform === 'macos' ? 'arm' : 'x86'),
  };
  if (_ver) {
    overrides = {
      ...overrides,
      uaFull: overrides.uaFull || _ver,
      uaMajor: overrides.uaMajor || _ver.split('.')[0],
    };
  }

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
          // 冷启动时 apply 可能 send 超时——失败不能永久标记，
          // 删掉让轮询路径还有机会补注；页面该放行还是放行。
          injected.delete(targetInfo.targetId);
        }
      } else if (t === 'worker' || t === 'service_worker' || t === 'shared_worker') {
        // worker 不在 addScriptToEvaluateOnNewDocument 范围内：内核也不盖
        // WorkerNavigator 的 userAgentData（真 Chrome 有）。worker 一出来
        // 就被 waitForDebuggerOnStart 停住，Runtime.evaluate 抢在它的
        // 脚本执行前补齐——失败只是少了伪装，不挡 worker 放行。
        try {
          await send('Runtime.evaluate', {
            expression: _workerUadScript(overrides),
            returnByValue: true,
          }, sessionId);
        } catch { /* worker 注入失败不致命 */ }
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
        // 该页可能已经关闭，或者 auto-attach 抢先接管了——同样
        // 不能留标记，不然这帧就再也补不上注入了。
        injected.delete(t.targetId);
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

  const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
    const id = nextId++;
    pending.set(id, { resolve, reject });
    const payload = { id, method, params };
    if (sessionId) payload.sessionId = sessionId;
    ws.send(JSON.stringify(payload));
    setTimeout(() => {
      if (pending.has(id)) { pending.delete(id); reject(new Error(`${method} 超时`)); }
    }, 8000);
  });

  let opened = 0;
  // 首个 URL 导航现有 about:blank 页（Target.createTarget 开的新 target
  // 实测 URL 停在 about:blank 不跟导航——Page.navigate 直接可靠）。
  // 多余 URL 才开新 tab。
  let existingSessionId = null;
  try {
    const { targetInfos } = await send('Target.getTargets');
    const existing = targetInfos.find((t) => t.type === 'page');
    if (existing) {
      const { sessionId } = await send('Target.attachToTarget', {
        targetId: existing.targetId, flatten: true });
      existingSessionId = sessionId;
    }
  } catch {
    // attach 失败就走 createTarget 兜底
  }

  for (const url of list) {
    try {
      if (opened === 0 && existingSessionId) {
        await send('Page.enable', {}, existingSessionId).catch(() => {});
        await send('Page.navigate', { url }, existingSessionId);
        opened += 1;
        continue;
      }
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
/**
 * 生成页面预注入脚本：screen 尺寸伪装 + 桌面媒体设备 + 语音表。
 *
 * screen.* 报窗口尺寸（windowSize）：内核伪装不盖 screen，xvfb 虚拟屏
 * （800x600）会泄真实值，还会造出「窗口比屏大」的几何矛盾。
 * 媒体设备/语音：服务器无声卡无 SAPI，裸奔空数组是 bot tell。
 */
function _spoofScript(o) {
  const _um = _uadMeta(o);
  const parts = [];
  // 单块注入：种子化设备面 + toString 掩码 + 原型层 getter——
  // 伪装过的原生函数若被 Function.prototype.toString 读到 JS 源码
  // 就是 lies 检测的现成证据；getter 挂实例上 vs 真 Chrome 挂原型，
  // hasOwnProperty 一查也不对。全部一次注全、共享掩码作用域。
  parts.push(`{
let _st=${(o.seed >>> 0) || 1};
const _nx=()=>{_st=(_st+0x6D2B79F5)|0;
  let t=Math.imul(_st^(_st>>>15),1|_st);
  t=(t+Math.imul(t^(t>>>7),61|t))^t;
  return((t^(t>>>14))>>>0)/4294967296;};
const _pk=(a)=>a[Math.floor(_nx()*a.length)];
const _hx=(n)=>{let s='';while(s.length<n)
  s+=Math.floor(_nx()*0xffffffff).toString(16).padStart(8,'0');
  return s.slice(0,n);};
// 确定性逐点噪声：hash(位置, seed)——与调用顺序无关，同一像素
// 恒同 delta（指纹脚本重复读同一区域必须拿回同一个值，否则
// 「读回不幂等」比不伪装更显眼）。_nx 是顺序流，不能拿来当噪声源。
const _SD=_st;
const _cnoise=(i)=>{
  let t=(Math.imul(i^0x9E3779B9,0x85EBCA6B)^_SD)>>>0;
  t=Math.imul(t^(t>>>13),0xC2B2AE35);t^=t>>>16;
  return (t>>>0)/4294967296;};
const _cdel=(i)=>Math.round((_cnoise(i)-0.5)*3);
const _clamp=(v)=>v<0?0:(v>255?255:v);
// ———— toString 掩码：伪装函数一律报 [native code] ————
const _ots=Function.prototype.toString;
const _fm=new Map();
const _mg=(f,n)=>{_fm.set(f,'function '+n+'() { [native code] }');return f};
Function.prototype.toString=_mg(function(){
  if(_fm.has(this))return _fm.get(this);
  return _ots.call(this);
},'toString');
// 伪装成原生 getter：'function get name() { [native code] }'
const _gm=(n,v)=>_mg(function(){return v},'get '+n);
// ———— screen：真 Chrome getter 在 Screen.prototype ————
const _ss=${JSON.stringify(o.screenSize || null)};
if(_ss&&_ss.width&&_ss.height){
  const _w=_ss.width,_h=_ss.height;
  const _sd={width:_w,height:_h,availWidth:_w,
    availHeight:Math.max(_h-40,1),availLeft:0,availTop:0,
    colorDepth:24,pixelDepth:24};
  for(const _k in _sd){
    try{Object.defineProperty(Screen.prototype,_k,{get:_gm(_k,_sd[_k])})}catch(e){}
  }
}
// ———— mediaDevices：构造器缺失先补，方法挂原型 ————
try {
  const _mk=(kind,id,gid)=>({deviceId:id,groupId:gid,kind,label:'',
    toJSON:_mg(function(){return{deviceId:this.deviceId,
      groupId:this.groupId,kind:this.kind,label:this.label}},'toJSON')});
  const _devs=[_mk('audioinput','default',_hx(64)),
    _mk('audioinput','communications',_hx(64)),
    _mk('audiooutput','default',_hx(64)),
    _mk('audiooutput','communications',_hx(64)),
    _mk('videoinput',_hx(64),_hx(64))];
  const _enum=_mg(()=>Promise.resolve(_devs.slice()),'enumerateDevices');
  if(!window.MediaDevices){
    try{window.MediaDevices=_mg(function MediaDevices(){},'MediaDevices')}catch(e){}
  }
  if(window.MediaDevices&&MediaDevices.prototype){
    try{MediaDevices.prototype.enumerateDevices=_enum}catch(e){}
    try{
      const _md=new MediaDevices();
      Object.defineProperty(Navigator.prototype,'mediaDevices',
        {get:_gm('mediaDevices',_md)});
    }catch(e){}
  }
}catch(e){}
// WebGL vendor/renderer 由内核 --fingerprint 按 seed 统一伪装（C++ 层，
// 含 WEBGL_debug_renderer_info 扩展门控与能力参数一致性）。JS 层再覆盖
// getParameter 只会和内核的 seed 派生 GPU + SwiftShader 实际能力矛盾，
// 制造「GPU 字符串 vs 能力指纹」不一致——这里刻意不碰。
// ———— cores/deviceMemory：刻意不碰 ————
// 内核 --fingerprint 在 C++ 层按 seed 伪装 hardwareConcurrency，覆盖
// page 和 worker 两个 world。JS 注入只到 page（addScriptToEvaluateOnNewDocument
// 不进 dedicated worker）：实测 page 读 12、worker 读内核的 8——同一档两个
// 值就是 lies 铁证。交给内核单管，page/worker 一致。
// ———— deviceMemory：只补 page 侧 ————
// WorkerNavigator 本来就没有 deviceMemory（spec 如此），所以只挂 page 的
// Navigator.prototype 不会造出 worker 不对称；而内核不伪装它、裸奔 undefined
// 对桌面 Chrome 反常（真机恒 0.25~8，常见 4/8，Chrome 硬上限 8）。
try {
  const _mem=_pk([4,8,8,8]);
  Object.defineProperty(Navigator.prototype,'deviceMemory',
    {get:_gm('deviceMemory',_mem)});
} catch(e){}
// ———— userAgentData：正常情况 setUserAgentOverride 已把内核的过期
// GREASE 统一盖成公式正确值（请求头+JS 两侧）；这里是内核/覆盖都不在
// 时的兜底——brands 同样用 _uadMeta 算的公式值，不留过期 GREASE。
try {
  if (!navigator.userAgentData) {
    const _vF='${_um.userAgentMetadata.fullVersion}';
    const _pf='${_um.userAgentMetadata.platform}';
    const _pfv='${_um.userAgentMetadata.platformVersion}';
    const _b=${JSON.stringify(_um.userAgentMetadata.brands)};
    const _fb=${JSON.stringify(_um.userAgentMetadata.fullVersionList)};
    const _uad={
      brands:_b.slice(), mobile:false, platform:_pf,
      getHighEntropyValues:_mg((h)=>Promise.resolve({
        architecture:'${_um.userAgentMetadata.architecture}',bitness:'64',
        brands:_b.slice(),
        fullVersionList:_fb.slice(),mobile:false,model:'',
        platform:_pf,platformVersion:_pfv,
        uaFullVersion:_vF,wow64:false}),'getHighEntropyValues'),
      toJSON:_mg(function(){return{brands:_b.slice(),mobile:false,
        platform:_pf};},'toJSON')};
    Object.defineProperty(Navigator.prototype,'userAgentData',
      {get:_gm('userAgentData',_uad)});
  }
} catch(e){}
// ———— speechSynthesis voices ————
const _vs=${JSON.stringify(o.voices || [])};
if(_vs.length){
  try{
    // 真 Chrome 的 getVoices 在 SpeechSynthesis.prototype 上，不是实例上；
    // 挂原型层，own-property 枚举才和真机一致。
    if(window.SpeechSynthesis&&SpeechSynthesis.prototype){
      Object.defineProperty(SpeechSynthesis.prototype,'getVoices',
        {value:_mg(function(){return _vs.slice();},'getVoices'),
         writable:true,configurable:true});
    }else if(window.speechSynthesis&&speechSynthesis.getVoices){
      speechSynthesis.getVoices=_mg(()=>_vs.slice(),'getVoices');
    }
  }catch(e){}
}
// ———— Battery API：Chrome 原生就有 getBattery，if(!) 是死代码 ————
// 服务器无电池恒 charging=true/level=1，全档同值是关联面。无条件覆盖，
// Object.create(BatteryManager.prototype) 保 instanceof 与原型链；
// 无 BatteryManager 的环境（老内核）退普通对象。30% 出笔电放电形态。
try {
  if (navigator.getBattery || window.BatteryManager) {
    const _unplugged=_nx()<0.3;
    const _level=_unplugged?(0.4+_nx()*0.55):1;
    const _proto=window.BatteryManager
      ? BatteryManager.prototype : null;
    const _bat=_proto?Object.create(_proto):{};
    Object.defineProperties(_bat,{
      charging:{value:!_unplugged,enumerable:true},
      chargingTime:{value:_unplugged?Infinity:0,enumerable:true},
      dischargingTime:{value:_unplugged
        ?Math.round(3600+_nx()*10800):Infinity,enumerable:true},
      level:{value:Math.round(_level*100)/100,enumerable:true},
      onchargingchange:{value:null,writable:true,enumerable:true},
      onchargingtimechange:{value:null,writable:true,enumerable:true},
      ondischargingtimechange:{value:null,writable:true,enumerable:true},
      onlevelchange:{value:null,writable:true,enumerable:true},
    });
    Object.defineProperty(Navigator.prototype, 'getBattery',
      {value: _mg(() => Promise.resolve(_bat), 'getBattery')});
  }
} catch(e){}
// ———— Connection API：navigator.connection（有线/蜂窝/无） ————
// Chrome 原生就有 connection——if(!) 兜底是死代码，读到的是本机真实
// 估值（rtt/downlink 在服务器上全档同值 = 关联面）。必须无条件覆盖；
// Object.create(NetworkInformation.prototype) 保 instanceof、
// constructor.name、EventTarget 链，只换值。type 真 Chrome 已删除，不给。
try {
  const _et=_nx()<0.9?'4g':'3g';
  const _rtt=_pk([50,50,75,75,100,100,125,150]);
  const _dl=_pk([4.5,5,6,8,10,10,12,15]);
  const _proto=window.NetworkInformation
    ? NetworkInformation.prototype : null;
  const _conn=_proto?Object.create(_proto):{};
  Object.defineProperties(_conn,{
    effectiveType:{value:_et,enumerable:true},
    rtt:{value:_rtt,enumerable:true},
    downlink:{value:_dl,enumerable:true},
    downlinkMax:{value:Infinity,enumerable:true},
    saveData:{value:false,enumerable:true},
    onchange:{value:null,writable:true,enumerable:true},
  });
  Object.defineProperty(Navigator.prototype, 'connection',
    {get: _gm('connection', _conn)});
} catch(e){}
// ———— Performance Timing：performance.now() 种子化抖动（反指纹） ————
try {
  const _perfNow = performance.now;
  const _base = performance.timing?.navigationStart || Date.now();
  const _drift = (_st * 0.001) % 1; // 种子派生的微小偏移
  performance.now = _mg(function() {
    return _perfNow.call(this) + _drift;
  }, 'now');
} catch(e){}
// ———— Mouse/Pointer 行为一致性：种子化事件坐标抖动（商用护城河项） ————
// 注意：只在需要时开启（overrides.behaviorSpoof），避免干扰正常交互
if (${o.behaviorSpoof ? 'true' : 'false'}) {
  try {
    const _origDispatch = EventTarget.prototype.dispatchEvent;
    EventTarget.prototype.dispatchEvent = _mg(function(ev) {
      if (ev instanceof MouseEvent || ev instanceof PointerEvent) {
        // 种子化微小抖动：±1px，模拟人手抖动
        const _jx = (_nx() - 0.5) * 2;
        const _jy = (_nx() - 0.5) * 2;
        try {
          Object.defineProperty(ev, 'clientX', {value: ev.clientX + _jx, writable: true});
          Object.defineProperty(ev, 'clientY', {value: ev.clientY + _jy, writable: true});
          Object.defineProperty(ev, 'screenX', {value: ev.screenX + _jx, writable: true});
          Object.defineProperty(ev, 'screenY', {value: ev.screenY + _jy, writable: true});
        } catch(e) {}
      }
      return _origDispatch.call(this, ev);
    }, 'dispatchEvent');
  } catch(e){}
}
// ———— Canvas 指纹：种子化逐像素噪声（JS 层，全域启用） ————
// 崩 workbuddy.ai 的是内核 C++ 层 canvas 伪装（spoofOff 已关内核那路），
// JS 补丁在页面世界里跑、不碰渲染管线，没有崩的机制——不再按域名豁免，
// workbuddy.ai 恰恰是最需要 canvas 隔离的域（全档同一张真 canvas =
// 最大批量关联面）。旧实现两处致命错：toDataURL/toBlob 把噪声 putImageData
// 写回原画布（污染可见像素且重复调用累积）；每像素加同一常数是整体色偏
// 不是噪声。改为：读回副本加噪、源图一字节不动。
if (${o.canvasSpoof ? 'true' : 'false'}) {
  try {
    const _gid = CanvasRenderingContext2D.prototype.getImageData;
    // 噪声按「原图坐标」取：getImageData(sx,sy,...) 子区域与全图读出
    // 同一像素拿同一 delta——截块读和整图读的指纹必须自洽。
    // alpha 不动：动 alpha 会改像素合成语义，属于画蛇添足。
    const _noiseData = function(im, sx, sy, w, h) {
      const cw = (this.canvas && this.canvas.width) || w;
      const d = im.data;
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          const p = ((sy + y) * cw + (sx + x)) * 4;
          const q = (y * w + x) * 4;
          d[q] = _clamp(d[q] + _cdel(p));
          d[q + 1] = _clamp(d[q + 1] + _cdel(p + 1));
          d[q + 2] = _clamp(d[q + 2] + _cdel(p + 2));
        }
      }
      return im;
    };
    CanvasRenderingContext2D.prototype.getImageData = _mg(function(sx, sy, sw, sh) {
      return _noiseData.call(this, _gid.call(this, sx, sy, sw, sh), sx, sy, sw, sh);
    }, 'getImageData');
    if (typeof OffscreenCanvasRenderingContext2D !== 'undefined') {
      const _ogid = OffscreenCanvasRenderingContext2D.prototype.getImageData;
      OffscreenCanvasRenderingContext2D.prototype.getImageData = _mg(function(sx, sy, sw, sh) {
        return _noiseData.call(this, _ogid.call(this, sx, sy, sw, sh), sx, sy, sw, sh);
      }, 'getImageData');
    }
    // toDataURL/toBlob：快照进临时画布（getImageData 已带噪）再序列化，
    // 原画布一个字节都不写——可见渲染与读出指纹各管各的。
    const _snap = (cv) => {
      const t = document.createElement('canvas');
      t.width = cv.width; t.height = cv.height;
      const c2 = t.getContext('2d');
      c2.putImageData(cv.getContext('2d').getImageData(0, 0, cv.width, cv.height), 0, 0);
      return t;
    };
    const _otd = HTMLCanvasElement.prototype.toDataURL;
    HTMLCanvasElement.prototype.toDataURL = _mg(function(...a) {
      try {
        const c = this.getContext('2d');
        if (c && this.width && this.height) return _otd.apply(_snap(this), a);
      } catch(e) {}
      return _otd.apply(this, a);
    }, 'toDataURL');
    const _otb = HTMLCanvasElement.prototype.toBlob;
    HTMLCanvasElement.prototype.toBlob = _mg(function(cb, ...a) {
      try {
        const c = this.getContext('2d');
        if (c && this.width && this.height) return _otb.apply(_snap(this), [cb, ...a]);
      } catch(e) {}
      return _otb.apply(this, [cb, ...a]);
    }, 'toBlob');
    if (typeof OffscreenCanvas !== 'undefined'
        && OffscreenCanvas.prototype.convertToBlob) {
      const _ocb = OffscreenCanvas.prototype.convertToBlob;
      OffscreenCanvas.prototype.convertToBlob = _mg(async function(...a) {
        try {
          const c = this.getContext('2d');
          if (c && this.width && this.height) {
            const t = new OffscreenCanvas(this.width, this.height);
            t.getContext('2d').putImageData(
              c.getImageData(0, 0, this.width, this.height), 0, 0);
            return _ocb.apply(t, a);
          }
        } catch(e) {}
        return _ocb.apply(this, a);
      }, 'convertToBlob');
    }
    // WebGL 读回：fingerprintjs 类脚本用 readPixels 取指纹，同一
    // 噪声函数按 buffer 内下标哈希——整幅读回自洽幂等。
    const _wrp = (ctxProto) => {
      if (!ctxProto || !ctxProto.readPixels) return;
      const _rp = ctxProto.readPixels;
      ctxProto.readPixels = _mg(function(x, y, w, h, format, type, pixels, ...rest) {
        const r = _rp.call(this, x, y, w, h, format, type, pixels, ...rest);
        try {
          if (pixels instanceof Uint8Array && format === this.RGBA
              && type === this.UNSIGNED_BYTE) {
            for (let i = 0; i < pixels.length; i += 4) {
              pixels[i] = _clamp(pixels[i] + _cdel(i));
              pixels[i + 1] = _clamp(pixels[i + 1] + _cdel(i + 1));
              pixels[i + 2] = _clamp(pixels[i + 2] + _cdel(i + 2));
            }
          }
        } catch(e) {}
        return r;
      }, 'readPixels');
    };
    _wrp(typeof WebGLRenderingContext !== 'undefined'
      ? WebGLRenderingContext.prototype : null);
    _wrp(typeof WebGL2RenderingContext !== 'undefined'
      ? WebGL2RenderingContext.prototype : null);
  } catch(e){}
}
// ———— AudioContext 指纹：种子化微扰（读回路径全覆盖，无条件启用） ————
// 商用指纹库主力项：OfflineAudioContext 渲染 -> getChannelData 哈希、
// AnalyserNode 频域/时域读回。幅度压在 -60dB 以下，听感无差、哈希全变。
try {
  const _AB = window.AudioBuffer;
  if (_AB && _AB.prototype.getChannelData) {
    const _og = _AB.prototype.getChannelData;
    // getChannelData 返回的是内部缓冲视图：直接改会污染 AudioContext
    // 后续渲染且重复读取累积噪声。返回 WeakMap 缓存的带噪拷贝——同一
    // 通道重复读还是同一对象（保引用一致性），内部数据一字节不动。
    const _bc = new WeakMap();
    _AB.prototype.getChannelData = _mg(function(ch) {
      const raw = _og.call(this, ch);
      let m = _bc.get(this);
      if (!m) { m = {}; _bc.set(this, m); }
      let c = m[ch];
      if (!c) {
        c = raw.slice();
        for (let i = 0; i < c.length; i += 89) {
          c[i] += (_cnoise(i + ch * 7919) - 0.5) * 2e-4;
        }
        m[ch] = c;
      }
      return c;
    }, 'getChannelData');
  }
} catch(e){}
try {
  const _AN = window.AnalyserNode;
  if (_AN) {
    const _ff = _AN.prototype.getFloatFrequencyData;
    const _bf = _AN.prototype.getByteFrequencyData;
    const _ft = _AN.prototype.getFloatTimeDomainData;
    const _bt = _AN.prototype.getByteTimeDomainData;
    _AN.prototype.getFloatFrequencyData = _mg(function(a) {
      _ff.call(this, a);
      for (let i = 0; i < a.length; i += 7) a[i] += (_cnoise(i) - 0.5) * 0.8;
    }, 'getFloatFrequencyData');
    _AN.prototype.getByteFrequencyData = _mg(function(a) {
      _bf.call(this, a);
      for (let i = 0; i < a.length; i += 7) a[i] = _clamp(a[i] + _cdel(i));
    }, 'getByteFrequencyData');
    _AN.prototype.getFloatTimeDomainData = _mg(function(a) {
      _ft.call(this, a);
      for (let i = 0; i < a.length; i += 7) a[i] += (_cnoise(i) - 0.5) * 1e-3;
    }, 'getFloatTimeDomainData');
    _AN.prototype.getByteTimeDomainData = _mg(function(a) {
      _bt.call(this, a);
      for (let i = 0; i < a.length; i += 7) a[i] = _clamp(a[i] + _cdel(i));
    }, 'getByteTimeDomainData');
  }
} catch(e){}
}`);
  return parts.join('\n');
}

async function applyToSession(send, sessionId, overrides) {
  // 在这个 session 上也开 auto-attach：worker/service_worker 是 page 的
  // 子 target，根级 setAutoAttach 不分发它们——实测 Target.getTargets 能
  // 看到 worker 但 attachedToTarget 事件不来。开了之后 worker 一创建就
  // 停在我们手里，Runtime.evaluate 抢在它脚本执行前补 userAgentData。
  // 不支持该参数的会话（旧 iframe 等）直接跳过。
  try {
    await send('Target.setAutoAttach', {
      autoAttach: true, waitForDebuggerOnStart: true, flatten: true,
    }, sessionId);
  } catch { /* 该会话不支持子级 auto-attach，worker 补丁就少了 */ }
  // 端口扫描保护：拦页面→loopback 的一切请求（商用指纹浏览器的
  // scan_port_type 默认开）。失败不致命，页面照常跑。
  try {
    await send('Network.enable', {}, sessionId);
    await send('Network.setBlockedURLs', { urls: _LOCAL_BLOCKS }, sessionId);
  } catch { /* 个别 target 不支持就当没开 */ }
  // 屏/设备/语音伪装：走预注入脚本，页面任何脚本运行前就生效
  try {
    const src = _spoofScript(overrides);
    if (src.trim()) {
      await send('Page.enable', {}, sessionId);
      await send('Page.addScriptToEvaluateOnNewDocument',
        { source: src }, sessionId);
    }
  } catch { /* 注入失败不挡页面 */ }
  // Emulation 覆盖各自隔离+就地重试一次：一条挂了（实测时区间歇
  // 超时）不拖死整链，瞬时忙 300ms 后自愈，比整链重试快得多。
  const _emul = async (method, params) => {
    for (let i = 0; i < 2; i++) {
      try {
        await send(method, params, sessionId);
        return;
      } catch {
        if (i === 0) await sleep(300);
      }
    }
  };
  // UA-CH 统一盖：内核 GREASE 是过期值（150 应报 Not;A=Brand;v="8"），
  // setUserAgentOverride 同时修 Sec-CH-UA 请求头与 navigator.userAgentData。
  // userAgent 按内核已验证的 reduced 格式重建，避免只传 metadata 在老版本
  // 不生效的坑。放 _emul 体系内：单会话失败不拖链。
  await _emul('Emulation.setUserAgentOverride', _uadMeta(overrides));
  if (overrides.timezone) {
    await _emul('Emulation.setTimezoneOverride',
      { timezoneId: overrides.timezone });
  }
  if (overrides.locale) {
    await _emul('Emulation.setLocaleOverride',
      { locale: overrides.locale });
  }
  if (overrides.geolocation) {
    await _emul('Emulation.setGeolocationOverride', {
      latitude: overrides.geolocation.latitude,
      longitude: overrides.geolocation.longitude,
      accuracy: overrides.geolocation.accuracy ?? 100,
    });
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
