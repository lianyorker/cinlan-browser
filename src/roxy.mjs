/**
 * Roxy Browser 本地 API 的兼容层。
 *
 * 让现有调用 Roxy 的脚本不改代码、只改 host/port 就跑在本机上，
 * 摆脱按 profile 计费和 API 限速。
 *
 * 覆盖 Roxy local-API 的全部 15 个端点，路径与字段保持一致；
 * 底层换成 cinlan-browser 自己的 profile 管理。
 *
 * 元数据（窗口名、代理配置、指纹偏好）另存一份在 data/roxy.json，
 * 因为 Roxy 的字段结构和本项目的 profile 结构并不一一对应。
 */
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';

import { DATA_DIR, ROXY_PORT } from './config.mjs';
import * as api from './api.mjs';
import { browserWsUrl, evaluateInPage } from './cdp.mjs';
import { loadStore, saveStore } from './store.mjs';

const META_FILE = join(DATA_DIR, 'roxy.json');
const DEFAULT_WORKSPACE_ID = 1;

/**
 * 常见 Windows 笔记本分辨率池：按 seed 取模，同 seed 恒同档。
 * 全档共用 1280x800 是「这批账号同一台机器」的关联信号——商用指纹
 * 浏览器分辨率按环境随机。池子收敛在中档笔记本档位，避免造出比内核
 * 伪装屏还大的窗口。
 */
const _WINDOW_SIZES = [
  [1366, 768], [1440, 900], [1536, 864], [1600, 900],
  [1280, 720], [1360, 768], [1280, 800],
];

/** Roxy 的 dirId 是 32 位小写十六进制，保持一致以免调用方做长度校验时出错。 */
function newDirId() {
  return randomBytes(16).toString('hex');
}

/** 读 Roxy 侧元数据。 */
function loadMeta() {
  if (!existsSync(META_FILE)) return { profiles: {}, workspaces: [] };
  try {
    const raw = JSON.parse(readFileSync(META_FILE, 'utf8'));
    return {
      profiles: raw.profiles && typeof raw.profiles === 'object' ? raw.profiles : {},
      workspaces: Array.isArray(raw.workspaces) ? raw.workspaces : [],
    };
  } catch {
    return { profiles: {}, workspaces: [] };
  }
}

/** 写 Roxy 侧元数据。 */
function saveMeta(meta) {
  writeFileSync(META_FILE, `${JSON.stringify(meta, null, 2)}\n`, 'utf8');
}

/**
 * 把 Roxy 的 proxyInfo 翻译成代理 URL。
 *
 * 必须把 user:pass 拼进 userinfo：带认证的住宅代理不匿名放行，
 * 丢了凭据就是 SOCKS 握手被拒、页面报 ERR_SOCKS_CONNECTION_FAILED。
 * 底层会在本机垫一层无鉴权中继替它完成认证。
 *
 * @param {object} proxyInfo Roxy 的代理描述
 * @returns {string|null}
 */
function buildProxyUrl(proxyInfo) {
  if (!proxyInfo) return null;
  if (proxyInfo.proxyMethod === 'noproxy') return null;
  const { host, port } = proxyInfo;
  if (!host || !port) return null;
  const scheme = String(proxyInfo.protocol || proxyInfo.proxyCategory || 'http').toLowerCase();
  const normalized = scheme.includes('socks') ? 'socks5' : 'http';
  const user = proxyInfo.proxyUserName || '';
  const pass = proxyInfo.proxyPassword || '';
  if (!user) return `${normalized}://${host}:${port}`;
  const auth = `${encodeURIComponent(user)}:${encodeURIComponent(pass)}@`;
  return `${normalized}://${auth}${host}:${port}`;
}

/** Roxy 的 os 字段映射到本项目的 platform。 */
function toPlatform(os) {
  const v = String(os || 'Windows').toLowerCase();
  if (v.includes('mac')) return 'macos';
  if (v.includes('linux')) return 'linux';
  return 'windows';
}

/** 统一响应信封：Roxy 客户端靠 code === 0 判断成功。 */
function ok(res, data = null) {
  const body = JSON.stringify({ code: 0, msg: 'success', data });
  res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}

function fail(res, msg, code = 1) {
  const body = JSON.stringify({ code, msg, data: null });
  res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}

/** 读请求体。 */
async function readBody(req) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const raw = Buffer.concat(chunks).toString('utf8');
  if (!raw) return {};
  try { return JSON.parse(raw); } catch { return {}; }
}

/** 组装 list_v3 / detail 的行结构。 */
function toRow(meta, profile) {
  const m = meta.profiles[profile.id];
  if (!m) return null;
  return {
    dirId: profile.id,
    workspaceId: m.workspaceId,
    windowName: m.windowName || profile.name,
    windowRemark: m.windowRemark || '',
    os: m.os || 'Windows',
    osVersion: m.osVersion || '11',
    coreVersion: m.coreVersion || '150',
    proxyInfo: m.proxyInfo || { proxyMethod: 'noproxy', proxyCategory: 'noproxy' },
    fingerInfo: m.fingerInfo || { randomFingerprint: true },
    seed: profile.seed,
    status: profile.open ? 1 : 0,
    createdAt: m.createdAt,
    updatedAt: profile.updatedAt,
  };
}

/** 取浏览器级 WebSocket 端点。 */
async function browserWsEndpoint(port) {
  const url = await browserWsUrl(port);
  if (!url) throw new Error('浏览器没有开放 CDP 端点');
  return url;
}

/**
 * 打开 profile，返回 Puppeteer / Selenium 需要的连接信息。
 *
 * 已开着就复用——但代理或种子改过时不能复用，否则「换了 IP / 换了指纹」
 * 会变成空操作，页面还挂在旧代理上。
 */
async function openProfile(meta, dirId, body) {
  const metaRow = meta.profiles[dirId];
  if (!metaRow) throw new Error('Profile does not exist');

  const store = loadStore();
  const profile = store.profiles[dirId];
  if (!profile) throw new Error('Profile does not exist');

  const wantRandom = metaRow.fingerInfo?.randomFingerprint !== false;
  const seed = wantRandom || !profile.seed ? api.newSeed() : profile.seed;
  const proxy = buildProxyUrl(metaRow.proxyInfo);

  const patch = {
    seed,
    proxy,
    platform: toPlatform(metaRow.os),
    headless: Boolean(body.headless),
  };
  // fingerInfo 扩展字段（本项目增强，真实 Roxy 没有）→ CDP 注入项
  const fi = metaRow.fingerInfo || {};
  if (fi.timezone) patch.timezone = fi.timezone;
  if (fi.language) patch.lang = fi.language;
  if (fi.locale) patch.locale = fi.locale;
  if (fi.geolocation) patch.geolocation = fi.geolocation;
  // spoofOff 透传：需要完整 canvas 伪装的档可用 fingerInfo.spoofOff
  // 显式开启/调整；不设则走全局默认（canvas 关，防 workbuddy.ai 崩）。
  if (fi.spoofOff !== undefined) patch.spoofOff = fi.spoofOff;
  // solver 透传：fingerInfo.solver=true/false 档级开关人机校验 watcher；
  // 不设则跟全局 CB_SOLVER 默认。
  if (fi.solver !== undefined) patch.solver = Boolean(fi.solver);
  // 屏按 seed 派生：同 seed 同屏、换 seed 换屏。screen 报完整分辨率，
  // 窗口=屏高-40（任务栏）——outer=avail 是最大化非全屏的自然几何。
  const sc = _WINDOW_SIZES[seed % _WINDOW_SIZES.length];
  patch.screenSize = { width: sc[0], height: sc[1] };
  patch.windowSize = { width: sc[0], height: sc[1] - 40 };
  if (body.url) patch.startUrls = [String(body.url)];
  if (Array.isArray(body.args)) {
    patch.extraArgs = body.args.filter((a) => typeof a === 'string');
  }

  await api.updateProfile(dirId, patch);
  const record = await api.startProfile(dirId, { headless: Boolean(body.headless) });

  metaRow.openedSeed = seed;
  metaRow.openedProxy = proxy;
  metaRow.openedAt = new Date().toISOString();
  saveMeta(meta);

  return {
    ws: await browserWsEndpoint(record.port),
    http: `127.0.0.1:${record.port}`,
    driver: process.env.FP_CHROMEDRIVER || '',
    pid: record.pid,
    dirId,
  };
}

/**
 * 清本地缓存：只删缓存目录，保留 Cookie、Local Storage 和登录态。
 * 删之前必须关掉实例，否则文件被占用删不掉。
 */
async function clearLocalCache(dirIds) {
  let cleared = 0;
  for (const dirId of dirIds) {
    try {
      await api.stopProfile(dirId);
    } catch {
      // 本来就没开
    }
    const dir = api.profilesDir + `/${dirId}`;
    for (const sub of ['Cache', 'Code Cache', 'GPUCache', 'GrShaderCache', 'ShaderCache', 'DawnCache']) {
      const target = join(dir, sub);
      try {
        if (existsSync(target)) rmSync(target, { recursive: true, force: true });
      } catch {
        // 文件仍被占用就跳过，下次再清
      }
    }
    cleared += 1;
  }
  return cleared;
}

/**
 * 指纹一致性自检：探针读回页面实际生效值，跟期望/硬规则逐项对。
 *
 * 硬规则（跟 fingerInfo 无关，错了就是露馅）：
 *   webdriver 必须 false；窗口不能比屏大（几何矛盾）；
 *   桌面核数 ≥4；语音表非空（Linux 服务器裸奔是 0）。
 * 期望值（fingerInfo 配了就该对上）：language、timezone。
 *
 * @param {object} meta roxy 元数据
 * @param {string} dirId profile id
 * @returns {Promise<object>} {dirId, ok, checks, snapshot}
 */
async function selfcheck(meta, dirId) {
  const profile = await api.getProfile(dirId);
  if (!profile?.port) throw new Error('profile 没在运行，先 /browser/open');
  const fi = (meta.profiles[dirId] || {}).fingerInfo || {};

  // reload: 预注入脚本只对注入后新文档生效，探启动时的老 about:blank
  // 会读到没打补丁的值——导航一次逼出新文档再读。
  const report = await evaluateInPage(profile.port, `(async () => {
    const r = { url: location.href };
    r.ua = navigator.userAgent;
    r.platform = navigator.platform;
    r.webdriver = navigator.webdriver === true;
    r.language = navigator.language;
    r.languages = navigator.languages ? [...navigator.languages] : [];
    r.timezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    r.screen = { w: screen.width, h: screen.height,
                 aw: screen.availWidth, ah: screen.availHeight,
                 ow: window.outerWidth, oh: window.outerHeight };
    r.cores = navigator.hardwareConcurrency;
    r.mem = navigator.deviceMemory;
    r.plugins = navigator.plugins ? navigator.plugins.length : 0;
    r.voices = window.speechSynthesis
      ? speechSynthesis.getVoices().length : -1;
    try {
      r.devices = navigator.mediaDevices
        ? (await navigator.mediaDevices.enumerateDevices()).length : -1;
    } catch { r.devices = -1; }
    return r;
  })()`, 8000, { reload: true });

  const checks = [];
  const add = (item, expected, actual, pass) =>
    checks.push({ item, expected, actual, pass });
  add('webdriver', false, report.webdriver, report.webdriver === false);
  if (fi.language) {
    add('language', fi.language, report.language,
        report.language === fi.language);
    add('languages[0]', fi.language, report.languages?.[0],
        report.languages?.[0] === fi.language);
  }
  if (fi.timezone) {
    add('timezone', fi.timezone, report.timezone,
        report.timezone === fi.timezone);
  }
  add('window<=screen', true,
      `${report.screen.ow}x${report.screen.oh} on ${report.screen.aw}x${report.screen.ah}`,
      report.screen.ow <= report.screen.aw &&
      report.screen.oh <= report.screen.ah);
  add('cores', '>=4', report.cores, report.cores >= 4);
  add('voices', '>=1', report.voices, report.voices >= 1);
  add('devices', '>=1', report.devices, report.devices >= 1);
  return { dirId, ok: checks.every((c) => c.pass !== false),
           checks, snapshot: report };
}

/**
 * 启动 Roxy 兼容层。
 * @param {object} [options]
 * @param {number} [options.port]
 * @param {string} [options.token] 传了就强制校验请求头 token
 * @returns {Promise<{server:import('node:http').Server, port:number}>}
 */
export async function startRoxy(options = {}) {
  const port = options.port ?? ROXY_PORT;
  const requiredToken = options.token;

  const server = createServer(async (req, res) => {
    const url = new URL(req.url, `http://127.0.0.1:${port}`);

    if (requiredToken && req.headers.token !== requiredToken) {
      return fail(res, 'Invalid token', 401);
    }

    const meta = loadMeta();
    if (!meta.workspaces.length) {
      meta.workspaces.push({ id: DEFAULT_WORKSPACE_ID, name: 'Default', createdAt: new Date().toISOString() });
      saveMeta(meta);
    }

    try {
      // ---- 健康检查 ----
      if (req.method === 'GET' && url.pathname === '/health') {
        return ok(res, { status: 'ok', version: '150.0.7871.186', engine: 'cinlan-browser' });
      }

      // ---- 工作空间 / 账号 / 标签 ----
      if (req.method === 'GET' && url.pathname === '/browser/workspace') {
        return ok(res, {
          rows: meta.workspaces,
          total: meta.workspaces.length,
          page_index: 1,
          page_size: meta.workspaces.length,
        });
      }
      if (req.method === 'GET' && url.pathname === '/browser/account') {
        return ok(res, { rows: [], total: 0, page_index: 1, page_size: 0 });
      }
      if (req.method === 'GET' && url.pathname === '/browser/label') {
        return ok(res, { rows: [], total: 0 });
      }

      // ---- 列表 / 详情 ----
      if (req.method === 'GET' && url.pathname === '/browser/list_v3') {
        const wsId = Number(url.searchParams.get('workspaceId') || DEFAULT_WORKSPACE_ID);
        const pageIndex = Number(url.searchParams.get('page_index') || 1);
        const pageSize = Number(url.searchParams.get('page_size') || 15);
        const all = (await api.listProfiles())
          .filter((p) => meta.profiles[p.id] && meta.profiles[p.id].workspaceId === wsId)
          .map((p) => toRow(meta, p))
          .filter(Boolean);
        const start = (pageIndex - 1) * pageSize;
        return ok(res, {
          rows: all.slice(start, start + pageSize),
          total: all.length,
          page_index: pageIndex,
          page_size: pageSize,
        });
      }

      if (req.method === 'GET' && url.pathname === '/browser/detail') {
        const dirId = url.searchParams.get('dirId');
        const profile = await api.getProfile(dirId).catch(() => null);
        const row = profile ? toRow(meta, profile) : null;
        return row ? ok(res, row) : fail(res, 'Profile does not exist');
      }

      // ---- 创建 / 修改 / 删除 ----
      if (req.method === 'POST' && url.pathname === '/browser/create') {
        const body = await readBody(req);
        const dirId = newDirId();
        const now = new Date().toISOString();

        await api.createProfile({
          id: dirId,
          name: body.windowName || dirId,
          seed: api.newSeed(),
          platform: toPlatform(body.os),
          proxy: buildProxyUrl(body.proxyInfo),
          note: body.windowRemark || '',
        });

        meta.profiles[dirId] = {
          workspaceId: Number(body.workspaceId || DEFAULT_WORKSPACE_ID),
          windowName: body.windowName || dirId,
          windowRemark: body.windowRemark || '',
          os: body.os || 'Windows',
          osVersion: body.osVersion || '11',
          coreVersion: body.coreVersion || '150',
          proxyInfo: body.proxyInfo || { proxyMethod: 'noproxy', proxyCategory: 'noproxy' },
          fingerInfo: body.fingerInfo || { randomFingerprint: true },
          createdAt: now,
        };
        saveMeta(meta);
        return ok(res, { dirId });
      }

      if (req.method === 'POST' && url.pathname === '/browser/mdf') {
        const body = await readBody(req);
        const row = meta.profiles[body.dirId];
        if (!row) return fail(res, 'Profile does not exist');

        for (const key of ['windowName', 'windowRemark', 'os', 'osVersion', 'coreVersion', 'proxyInfo', 'fingerInfo']) {
          if (body[key] !== undefined) row[key] = body[key];
        }
        saveMeta(meta);

        const patch = {};
        if (body.windowName !== undefined) patch.name = body.windowName;
        if (body.windowRemark !== undefined) patch.note = body.windowRemark;
        if (body.os !== undefined) patch.platform = toPlatform(body.os);
        if (body.proxyInfo !== undefined) patch.proxy = buildProxyUrl(body.proxyInfo);
        if (Object.keys(patch).length) await api.updateProfile(body.dirId, patch);

        return ok(res, { dirId: body.dirId });
      }

      if (req.method === 'POST' && url.pathname === '/browser/delete') {
        const body = await readBody(req);
        const ids = body.dirIds || [];
        for (const dirId of ids) {
          await api.deleteProfile(dirId).catch(() => { /* 已经不在了 */ });
          delete meta.profiles[dirId];
        }
        saveMeta(meta);
        return ok(res, { deleted: ids.length });
      }

      // ---- 打开 / 关闭 ----
      if (req.method === 'POST' && url.pathname === '/browser/open') {
        const body = await readBody(req);
        try {
          return ok(res, await openProfile(meta, body.dirId, body));
        } catch (err) {
          return fail(res, err.message);
        }
      }

      if (req.method === 'POST' && url.pathname === '/browser/close') {
        const body = await readBody(req);
        if (!meta.profiles[body.dirId]) return fail(res, 'Profile does not exist');
        // 不看 open 标记：渲染进程崩过之后记录可能已经是 false，但进程还活着。
        // 那种残留会让下一次 open 复用旧实例，新代理/新参数全部失效。
        try { await api.stopProfile(body.dirId); } catch { /* 进程本来就不在了 */ }
        return ok(res, { dirId: body.dirId });
      }

      // ---- 指纹重置 / 缓存清理 ----
      if (req.method === 'POST' && url.pathname === '/browser/random_env') {
        const body = await readBody(req);
        if (!meta.profiles[body.dirId]) return fail(res, 'Profile does not exist');
        const updated = await api.updateProfile(body.dirId, { seed: api.newSeed() });
        return ok(res, { dirId: body.dirId, seed: updated.seed });
      }

      if (req.method === 'POST' && url.pathname === '/browser/clear_local_cache') {
        const body = await readBody(req);
        const cleared = await clearLocalCache(body.dirIds || []);
        return ok(res, { cleared });
      }

      if (req.method === 'POST' && url.pathname === '/browser/clear_server_cache') {
        // 本地实现没有服务端缓存，恒成功，保证调用方流程不断
        const body = await readBody(req);
        return ok(res, { cleared: (body.dirIds || []).length });
      }

      // ---- 已打开的连接信息 ----
      if (req.method === 'GET' && url.pathname === '/browser/connection_info') {
        const filter = url.searchParams.getAll('dirIds');
        const rows = [];
        for (const profile of await api.listProfiles()) {
          if (!profile.open) continue;
          if (filter.length && !filter.includes(profile.id)) continue;
          try {
            rows.push({
              dirId: profile.id,
              windowName: meta.profiles[profile.id]?.windowName || profile.name,
              ws: await browserWsEndpoint(profile.port),
              http: `127.0.0.1:${profile.port}`,
              driver: process.env.FP_CHROMEDRIVER || '',
              pid: profile.pid,
              openedAt: profile.startedAt,
            });
          } catch {
            // 探测失败说明实例已经不在了，纠正状态而不是当成「有连接」
            await api.stopProfile(profile.id).catch(() => {});
          }
        }
        return ok(res, { rows, total: rows.length });
      }

      // ---- 指纹一致性自检（本项目增强，真实 Roxy 没有）----
      if (req.method === 'GET' && url.pathname === '/browser/selfcheck') {
        const dirId = url.searchParams.get('dirId');
        if (!meta.profiles[dirId]) return fail(res, 'Profile does not exist');
        try {
          return ok(res, await selfcheck(meta, dirId));
        } catch (err) {
          return fail(res, err.message);
        }
      }

      return fail(res, `Unknown endpoint: ${req.method} ${url.pathname}`, 404);
    } catch (err) {
      return fail(res, err?.message || 'internal error', 500);
    }
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });

  return { server, port };
}
