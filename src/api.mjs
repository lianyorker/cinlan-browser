/**
 * profile 的业务层：增删改查 + 启动/关闭。
 *
 * HTTP 路由在 server.mjs，这里只处理「做什么」，不碰请求对象。
 */
import { cpSync, existsSync, rmSync } from 'node:fs';

import { DEFAULT_SPOOF_OFF, PROFILES_DIR, SOLVER_DEFAULT, SOLVER_LLM } from './config.mjs';
import { attachOverrides, openUrls } from './cdp.mjs';
import { attachSolver } from './solver.mjs';
import { buildArgs, cdpOverrides, normalizeProfile, randomSeed } from './fingerprint.mjs';
import { findFreePort, isAlive, launch, shutdown, userDataDirOf } from './launcher.mjs';
import { fetchViaProxy, needsRelay, parseProxy, probeProxy, startRelay } from './proxy.mjs';
import { loadStore, saveStore } from './store.mjs';

/** 每个 profile 的代理中继，只在内存里——进程退出就没了，下次启动重建。 */
const RELAYS = new Map();

/**
 * 每个 profile 的注入通道，必须常驻到浏览器关闭。
 *
 * Emulation 的覆盖是 CDP session 级的：通道一关，session 销毁，
 * 时区/语言/地理位置立刻回到系统默认值。实测确认过——
 * 启动时注入一次然后关掉通道，页面脚本读到的还是系统时区。
 */
const INJECTORS = new Map();

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 每个 profile 的人机校验 watcher 通道（solver.mjs），同注入通道一样常驻。 */
const SOLVERS = new Map();

/** 影响「同一个档是否需要重启」的配置项。 */
const RESTART_KEYS = [
  'seed', 'platform', 'platformVersion', 'lang', 'timezone', 'locale',
  'geolocation', 'geolocationPermission', 'spoofOff', 'windowSize',
  'headless', 'proxy', 'muted', 'extraArgs', 'solver', 'webrtc',
];

/**
 * 生成一个短 id。
 * @returns {string}
 */
function newId() {
  return `p${Date.now().toString(36).slice(-4)}${Math.random().toString(36).slice(2, 6)}`;
}

/**
 * 列出所有 profile，并标注进程是否还在。
 * @returns {Promise<object[]>}
 */
export async function listProfiles() {
  const store = loadStore();
  const out = [];
  for (const record of Object.values(store.profiles)) {
    const alive = await isAlive(record.pid);
    out.push({ ...record, open: alive });
  }
  out.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
  return out;
}

/**
 * 取单个 profile。
 * @param {string} id
 * @returns {Promise<object>}
 */
export async function getProfile(id) {
  const store = loadStore();
  const record = store.profiles[id];
  if (!record) throw new Error(`没有这个 profile: ${id}`);
  return { ...record, open: await isAlive(record.pid) };
}

/**
 * 新建 profile。
 * @param {object} input {name, ...配置}
 * @returns {Promise<object>}
 */
export async function createProfile(input) {
  const store = loadStore();
  const id = input.id || newId();
  if (store.profiles[id]) throw new Error(`profile 已存在: ${id}`);

  const config = normalizeProfile(input);
  const now = new Date().toISOString();
  const record = {
    id,
    name: input.name || `窗口 ${Object.keys(store.profiles).length + 1}`,
    createdAt: now,
    updatedAt: now,
    ...config,
    pid: null,
    port: null,
    cdpUrl: null,
    startedAt: null,
  };
  store.profiles[id] = record;
  saveStore(store);
  return record;
}

/**
 * 修改 profile 的配置。
 *
 * 已经开着的档改了配置不会自动生效——下次启动才用新值。
 * 需要立即生效就调 restart。
 *
 * @param {string} id
 * @param {object} patch
 * @returns {Promise<object>}
 */
export async function updateProfile(id, patch) {
  const store = loadStore();
  const record = store.profiles[id];
  if (!record) throw new Error(`没有这个 profile: ${id}`);

  const merged = { ...record, ...patch };
  const config = normalizeProfile(merged, record);
  Object.assign(record, config);
  if (patch.name) record.name = String(patch.name);
  record.updatedAt = new Date().toISOString();
  saveStore(store);
  return record;
}

/**
 * 删除 profile。
 *
 * 先关进程，再删数据目录。默认连数据一起删，传 keepData 可只删台账。
 * @param {string} id
 * @param {boolean} [keepData] 是否保留 user-data-dir
 * @returns {Promise<{deleted:boolean}>}
 */
export async function deleteProfile(id, keepData = false) {
  const store = loadStore();
  const record = store.profiles[id];
  if (!record) throw new Error(`没有这个 profile: ${id}`);

  await stopProfile(id).catch(() => { /* 进程本来就不在 */ });
  delete store.profiles[id];
  saveStore(store);

  if (!keepData) {
    const dir = userDataDirOf(id);
    try { if (existsSync(dir)) rmSync(dir, { recursive: true, force: true }); } catch { /* 文件可能被占用 */ }
  }
  return { deleted: true };
}

/**
 * 克隆 profile：复制配置与数据目录，换新种子派生第二个身份。
 *
 * 源档必须先关窗——活着的 user-data-dir 边写边拷会得到损坏副本。
 * @param {string} id 源 profile id
 * @param {object} [input] {name}
 * @returns {Promise<object>} 新 profile
 */
export async function cloneProfile(id, input = {}) {
  const store = loadStore();
  const src = store.profiles[id];
  if (!src) throw new Error(`没有这个 profile: ${id}`);
  if (await isAlive(src.pid)) throw new Error('源 profile 还开着——先关窗再克隆');

  const cloneId = newId();
  const config = normalizeProfile({ ...src, seed: randomSeed() });
  const now = new Date().toISOString();
  const record = {
    id: cloneId,
    name: input.name || `${src.name || id} 副本`,
    createdAt: now,
    updatedAt: now,
    ...config,
    pid: null,
    port: null,
    cdpUrl: null,
    startedAt: null,
  };
  store.profiles[cloneId] = record;
  saveStore(store);

  const srcDir = userDataDirOf(id);
  if (existsSync(srcDir)) {
    try {
      cpSync(srcDir, userDataDirOf(cloneId), { recursive: true });
    } catch { /* 拷不全也能用，首次启动会自愈 */ }
  }
  return record;
}

/**
 * 判断两个配置在「是否需要重启」的维度上是否一致。
 * @param {object} a 台账里的旧配置
 * @param {object} b 新配置
 * @returns {boolean} 一致返回 true
 */
function sameRuntimeConfig(a, b) {
  return RESTART_KEYS.every((key) => JSON.stringify(a[key]) === JSON.stringify(b[key]));
}

/**
 * 启动 profile。
 *
 * 已经在跑且配置没变就直接复用；配置变了会先关掉再按新配置重开，
 * 否则会出现「改了参数还是老样子」。
 *
 * @param {string} id
 * @param {object} [overrides] 本次启动临时覆盖（如 headless）
 * @returns {Promise<object>} 更新后的记录
 */
export async function startProfile(id, overrides = {}) {
  const store = loadStore();
  const record = store.profiles[id];
  if (!record) throw new Error(`没有这个 profile: ${id}`);

  const desired = { ...record, ...overrides };
  const config = normalizeProfile(desired, record);

  const alive = await isAlive(record.pid);
  if (alive) {
    if (sameRuntimeConfig(record, config)) {
      return { ...record, open: true };
    }
    await stopProfile(id);
  }
  // 上一轮的注入通道可能还挂着（比如进程崩了但服务没重启），先清掉
  closeInjector(id);

  const usedPorts = Object.values(store.profiles)
    .filter((r) => r.id !== id && r.port)
    .map((r) => r.port);
  const port = await findFreePort(usedPorts);

  // 起窗前 TCP 探活——上游死了就别浪费一次 launch 的等待
  if (config.proxy) {
    let up;
    try { up = parseProxy(config.proxy); } catch { throw new Error('代理地址不是合法 URL'); }
    if (!(await probeProxy(config.proxy))) {
      throw new Error(`代理不可达: ${up.protocol}://${up.host}:${up.port}`);
    }
  }

  let proxyArg = config.proxy;
  if (needsRelay(config.proxy)) {
    const relay = await startRelay(config.proxy);
    RELAYS.set(id, relay);
    proxyArg = relay.url;
  }

  // WebRTC proxy 模式：起窗前经这条代理探一次出口 IP，伪造 srflx 候选
  // 要用真出口地址（探测失败→null，注入脚本回退 mDNS-only，不编假 IP）。
  // Node 侧自己握手（socks5 认证/HTTP CONNECT 都在 fetchViaProxy 内部），
  // 不依赖浏览器，也不走中继。
  let webrtcExitIp = null;
  if (config.webrtc === 'proxy' && config.proxy) {
    // ipinfo.io 对高频轮询限流狠（165 池出口实测 429），ipify 宽松，逐个试。
    for (const ep of ['https://api.ipify.org?format=json', 'https://ipinfo.io/json']) {
      try {
        const info = await fetchViaProxy(config.proxy, ep, 6000);
        if (info?.ip) { webrtcExitIp = info.ip; break; }
      } catch { /* 这个 endpoint 不通就试下一个 */ }
    }
  }

  const args = buildArgs(config, {
    userDataDir: userDataDirOf(id),
    port,
    proxyArg,
    defaultSpoofOff: DEFAULT_SPOOF_OFF,
  });
  // 先只开空白页，等覆盖注入装好再打开目标地址
  args.push('about:blank');

  let started;
  try {
    started = await launch({ id, args, port });
  } catch (err) {
    closeRelay(id);
    throw err;
  }

  const inject = cdpOverrides(config);
  inject.webrtcExitIp = webrtcExitIp;
  let injector = null;
  let injectError = null;
  let injectApplied = 0;
  if (inject.timezone || inject.locale || inject.geolocation ||
      inject.screenSize || inject.webrtc === 'proxy') {
    try {
      injector = await attachOverrides(port, inject);
      injectApplied = injector.applied;
    } catch (err) {
      // 注入失败不影响浏览器可用，但要记下来：时区/位置可能没生效
      injectError = err.message;
    }
  }

  if (config.startUrls?.length) {
    await openUrls(port, config.startUrls).catch(() => { /* 打不开目标页不算启动失败 */ });
    // auto-attach 会拦在页面脚本执行前，但事件是异步的：给注入下发留一点时间。
    await sleep(500);
  }
  // 通道不关：关掉就等于撤掉时区/语言/地理位置的覆盖
  if (injector) INJECTORS.set(id, injector);

  // 人机校验 watcher：档级 solver 显式 > 全局 CB_SOLVER 默认。
  // 先清旧通道——复用档重开时 solver 可能已挂但配置变过。
  closeSolver(id);
  const solverOn = config.solver ?? SOLVER_DEFAULT;
  if (solverOn) {
    try {
      SOLVERS.set(id, await attachSolver(port, { llm: SOLVER_LLM }));
    } catch (err) {
      // watcher 起不来不挡开窗——只少自动解，人工照样过
      console.error(`[solver] attach ${id} fail: ${err.message}`);
    }
  }

  const latest = loadStore();
  const target = latest.profiles[id];
  Object.assign(target, config, {
    pid: started.pid,
    port,
    cdpUrl: started.cdpUrl,
    startedAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    injectError,
    injectApplied,
    webrtcExitIp,
  });
  saveStore(latest);
  return { ...target, open: true };
}

/**
 * 关闭 profile。
 * @param {string} id
 * @returns {Promise<{id:string, graceful:boolean, killed:boolean}>}
 */
export async function stopProfile(id) {
  const store = loadStore();
  const record = store.profiles[id];
  if (!record) throw new Error(`没有这个 profile: ${id}`);

  const result = await shutdown(record);
  closeRelay(id);
  closeInjector(id);
  closeSolver(id);

  const latest = loadStore();
  const target = latest.profiles[id];
  if (target) {
    target.pid = null;
    target.port = null;
    target.cdpUrl = null;
    target.startedAt = null;
    target.updatedAt = new Date().toISOString();
    saveStore(latest);
  }
  return { id, ...result };
}

/**
 * 批量启动。串行执行，避免同时拉起十几个浏览器把机器拖死。
 * @param {string[]} ids
 * @param {object} [overrides]
 * @returns {Promise<object[]>}
 */
export async function startMany(ids, overrides = {}, { delay = 0 } = {}) {
  const out = [];
  const gap = Number(delay) || 0;
  for (let i = 0; i < ids.length; i += 1) {
    const id = ids[i];
    try {
      const record = await startProfile(id, overrides);
      out.push({ id, ok: true, pid: record.pid, port: record.port });
    } catch (err) {
      out.push({ id, ok: false, error: err.message });
    }
    // 起完一个停一拍——弱服务器上同时拉起一堆 Chromium 会互相挤死
    if (gap && i < ids.length - 1) await sleep(gap);
  }
  return out;
}

/**
 * 批量关闭。
 * @param {string[]} ids
 * @returns {Promise<object[]>}
 */
export async function stopMany(ids) {
  const out = [];
  for (const id of ids) {
    try {
      const r = await stopProfile(id);
      out.push({ id, ok: true, graceful: r.graceful, killed: r.killed });
    } catch (err) {
      out.push({ id, ok: false, error: err.message });
    }
  }
  return out;
}

/**
 * 关掉某个 profile 的代理中继。
 * @param {string} id
 */
function closeRelay(id) {
  const relay = RELAYS.get(id);
  if (relay) {
    try { relay.close(); } catch { /* 已经关了 */ }
    RELAYS.delete(id);
  }
}

/**
 * 关掉某个 profile 的注入通道。
 * @param {string} id
 */
function closeInjector(id) {
  const injector = INJECTORS.get(id);
  if (injector) {
    try { injector.close(); } catch { /* 已经关了 */ }
    INJECTORS.delete(id);
  }
}

/**
 * 关掉某个 profile 的 solver 通道。
 * @param {string} id
 */
function closeSolver(id) {
  const solver = SOLVERS.get(id);
  if (solver) {
    try { solver.close(); } catch { /* 已经关了 */ }
    SOLVERS.delete(id);
  }
}

/**
 * 服务退出前收尾：关掉所有中继与注入通道。
 */
export function closeAllRelays() {
  for (const id of [...RELAYS.keys()]) closeRelay(id);
  for (const id of [...INJECTORS.keys()]) closeInjector(id);
  for (const id of [...SOLVERS.keys()]) closeSolver(id);
}

/**
 * 进程启动时清理：台账里标着 open 但进程已经不在了的，把运行时字段清空。
 * @returns {Promise<number>} 清理的条数
 */
export async function reconcile() {
  const store = loadStore();
  let cleaned = 0;
  for (const record of Object.values(store.profiles)) {
    if (!record.pid) continue;
    if (await isAlive(record.pid)) continue;
    record.pid = null;
    record.port = null;
    record.cdpUrl = null;
    record.startedAt = null;
    closeInjector(record.id);
    cleaned += 1;
  }
  if (cleaned) saveStore(store);
  return cleaned;
}

/** 数据目录根，供上层展示。 */
export const profilesDir = PROFILES_DIR;

/** 新种子，供「换指纹」按钮用。 */
export const newSeed = randomSeed;
