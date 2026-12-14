/**
 * 全局路径与常量。
 *
 * 所有路径都从本文件位置向上推，保证整个目录可以整体拷到任意盘符、
 * 任意路径下运行——分发包不需要安装，解压即可。
 */
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const SRC_DIR = dirname(fileURLToPath(import.meta.url));

/** 项目根目录（src 的上一层）。 */
export const ROOT = resolve(SRC_DIR, '..');

/** 指纹 Chromium 二进制所在目录。 */
export const BROWSER_DIR = join(ROOT, 'browser');

/** Chromium 主程序。
 * Windows 是 chrome.exe，Linux 构建叫 chrome；CB_CHROME 可显式覆盖到任意路径。 */
export const CHROME_EXE = process.env.CB_CHROME
  || join(BROWSER_DIR, process.platform === 'win32' ? 'chrome.exe' : 'chrome');

/** 每个 profile 的 user-data-dir 根目录。CB_PROFILES_DIR 可重定向（沙箱/受限环境）。 */
export const PROFILES_DIR = process.env.CB_PROFILES_DIR
  || join(ROOT, 'profiles');

/** 配置与运行状态（profiles.json 等）。CB_DATA_DIR 可重定向。 */
export const DATA_DIR = process.env.CB_DATA_DIR || join(ROOT, 'data');

/** profile 台账文件。 */
export const STORE_FILE = join(DATA_DIR, 'profiles.json');

/** 默认监听端口。9400 是旧工具层占用的，这里避开。 */
export const DEFAULT_PORT = Number(process.env.CB_PORT || 9410);

/** Roxy 兼容层的端口。避开旧工具层的 50500 与旧 Roxy 的 50000。 */
export const ROXY_PORT = Number(process.env.CB_ROXY_PORT || 9411);

/** 默认只监听本机。 */
export const DEFAULT_HOST = process.env.CB_HOST || '127.0.0.1';

/**
 * 默认关闭 canvas 伪装。
 *
 * canvas 注入会让 workbuddy.ai 等站的渲染进程崩（Crashpad_NotConnectedToHandler），
 * 四组对照确认只有 canvas 一项触发。需要完整 canvas 伪装时用环境变量覆盖。
 * 策略：
 *   - 内核层：默认关（spoofOff='canvas'），避免渲染崩
 *   - JS 层：cdp.mjs 注入的种子化逐像素噪声默认全域开
 *     （CB_CANVAS_SPOOF=0 关）——JS 补丁碰不到渲染管线，没有崩的机制
 */
export const DEFAULT_SPOOF_OFF = process.env.CB_DISABLE_SPOOFING ?? 'canvas';

/** WebRTC IP 处理策略。
 *   disable_non_proxied_udp      - 旧模式，彻底禁 UDP（安全但明显）
 *   default_public_interface_only - 推荐，只出公网 IP（需代理支持 UDP）
 *   default_public_and_private_interfaces - 兼容模式
 * 通过 CB_WEBRTC_MODE 覆盖，默认 default_public_interface_only。
 */
export const WEBRTC_MODE = process.env.CB_WEBRTC_MODE || 'default_public_interface_only';

/** 行为指纹伪装开关（鼠标/指针事件坐标抖动）。
 *   CB_BEHAVIOR_SPOOF=1 开启。商用护城河项，种子化 ±1px 抖动模拟人手。
 *   默认关，避免干扰正常交互；需时显式开启。
 */
export const BEHAVIOR_SPOOF = process.env.CB_BEHAVIOR_SPOOF === '1';

/** Canvas 指纹噪音保护开关（JS 注入层）。
 *   默认开。CB_CANVAS_SPOOF=0 显式关闭。JS 补丁在页面世界运行、
 *   不碰内核渲染管线，全域启用无崩溃风险（崩的是内核 canvas 伪装，
 *   走 DEFAULT_SPOOF_OFF 单独管）。
 */
export const CANVAS_SPOOF = process.env.CB_CANVAS_SPOOF !== '0';

/**
 * 人机校验 solver 全局默认开关（src/solver.mjs）。
 *   CB_SOLVER=1 全档默认开；档级 fingerInfo.solver 可单独覆盖
 *   （true/false 都可，覆盖全局默认）。solver 是窗内异步 watcher：
 *   识别验证码厂商 iframe → reCAPTCHA 自动解，其余 v1 只记录。
 */
export const SOLVER_DEFAULT = process.env.CB_SOLVER === '1';

/** solver 的 LLM 视觉端点（OpenAI 兼容）。
 *   无内置默认——CB_LLM_BASE/CB_LLM_KEY 必须自行配置，
 *   九宫格视觉题才有解；不配也能跑，遇到图片挑战转人工兜底。 */
export const SOLVER_LLM = {
  base: (process.env.CB_LLM_BASE || '').replace(/\/+$/, ''),
  key: process.env.CB_LLM_KEY || '',
  model: process.env.CB_LLM_MODEL || 'glm-5.3-flash',
};

/**
 * cinlan-solver 服务桥接（可选）。
 *   配了 CB_SOLVER_API 后，九宫格图片优先送 cinlan-solver 的
 *   /v1/solve（type=grid）——本地 phash/kNN/YOLO 命中免 LLM 费用，
 *   未命中走 solver 侧 LLM 且结果自动落学习库，越用越准。
 *   服务不可达/超时时自动回落到 SOLVER_LLM 直连，功能无断层。
 *   token 二选一：CB_SOLVER_TOKEN 直配，或 CB_SOLVER_TOKEN_FILE 指向
 *   cinlan-solver 数据目录的 .solver_token 文件（同机部署读文件最省事）。
 */
export const SOLVER_API = {
  base: (process.env.CB_SOLVER_API || '').replace(/\/+$/, ''),
  token: process.env.CB_SOLVER_TOKEN || '',
  tokenFile: process.env.CB_SOLVER_TOKEN_FILE || '',
};

/** 调试端口分配区间起点。 */
export const CDP_PORT_BASE = Number(process.env.CB_CDP_PORT_BASE || 9300);

/** 单次启动等待 CDP 就绪的上限（毫秒）。 */
export const START_TIMEOUT_MS = Number(process.env.CB_START_TIMEOUT || 30000);

/** 关闭时等待进程自行退出的上限（毫秒）。 */
export const STOP_GRACE_MS = Number(process.env.CB_STOP_GRACE || 2000);
