/**
 * 把 profile 配置翻译成 Chromium 启动参数。
 *
 * 只负责「命令行能表达的部分」；时区、地理位置、语言覆盖这些
 * 命令行表达不了的，由 cdp.mjs 在浏览器起来后注入。
 */
import { WEBRTC_MODE } from './config.mjs';

/** 允许伪造的操作系统。 */
export const PLATFORMS = ['windows', 'linux', 'macos'];

/**
 * per-profile WebRTC 策略：
 *   disable - 现状：网络层 flag 走全局 WEBRTC_MODE，真 UDP 按全局策略处理
 *   proxy   - flag 钉死 disable_non_proxied_udp（真 UDP 物理不通），
 *             JS 层伪造一组合理 ICE 候选：host=mDNS、srflx=代理出口 IP
 *   local   - flag 恢复 default（真实接口全暴露，仅调试用，会漏真 IP）
 */
export const WEBRTC_MODES = ['disable', 'proxy', 'local'];

/**
 * 校验并补全一个 profile 的指纹配置。
 *
 * 种子一旦定下就不该变——同一个账号每次启动都是新设备，比不伪装更容易被识别。
 * @param {object} input 用户传入的配置
 * @param {object} [existing] 已存在的档（复用时沿用其 seed）
 * @returns {object} 归一化后的配置
 */
export function normalizeProfile(input, existing) {
  const seed = Number(input.seed ?? existing?.seed ?? randomSeed());
  if (!Number.isInteger(seed) || seed <= 0) {
    throw new Error('seed 必须是正整数');
  }
  const platform = String(input.platform ?? existing?.platform ?? 'windows');
  if (!PLATFORMS.includes(platform)) {
    throw new Error(`platform 只能是 ${PLATFORMS.join(' / ')}`);
  }

  const size = input.windowSize ?? existing?.windowSize
    ?? _seededWindowSize(seed);
  const width = Number(size.width) || 1280;
  const height = Number(size.height) || 800;

  return {
    seed,
    platform,
    platformVersion: input.platformVersion ?? existing?.platformVersion ?? null,
    lang: input.lang ?? existing?.lang ?? null,
    timezone: input.timezone ?? existing?.timezone ?? null,
    locale: input.locale ?? existing?.locale ?? null,
    geolocation: input.geolocation ?? existing?.geolocation ?? null,
    geolocationPermission:
      input.geolocationPermission ?? existing?.geolocationPermission ?? 'allow',
    spoofOff: input.spoofOff ?? existing?.spoofOff ?? null,
    windowSize: { width, height },
    screenSize: input.screenSize ?? existing?.screenSize ?? null,
    muted: input.muted ?? existing?.muted ?? false,
    blockImages: input.blockImages ?? existing?.blockImages ?? false,
    blockVideos: input.blockVideos ?? existing?.blockVideos ?? false,
    headless: input.headless ?? existing?.headless ?? false,
    proxy: input.proxy ?? existing?.proxy ?? null,
    startUrls: input.startUrls ?? existing?.startUrls ?? [],
    extraArgs: input.extraArgs ?? existing?.extraArgs ?? [],
    // 人机校验 solver：null=跟全局 CB_SOLVER 默认，true/false=档级覆盖
    solver: input.solver ?? existing?.solver ?? null,
    // WebRTC 策略：默认 disable——165 生产注册链不回归
    webrtc: _webrtcMode(input.webrtc ?? existing?.webrtc ?? 'disable'),
    note: input.note ?? existing?.note ?? '',
  };
}

function _webrtcMode(v) {
  const m = String(v || 'disable').toLowerCase();
  if (!WEBRTC_MODES.includes(m)) {
    throw new Error(`webrtc 只能是 ${WEBRTC_MODES.join(' / ')}`);
  }
  return m;
}

/** 生成一个 32 位正整数种子。 */
export function randomSeed() {
  return Math.floor(Math.random() * 2147483646) + 1;
}

// 常见桌面窗口分辨率与权重（约等于真实世界分布，同量级常见值为主）。
// 不传 windowSize 的档按 seed 派生——全档钉死 1280x800 既是罕见值又是批量关联面。
const _WS_POOL = [
  [1920, 1080, 30], [1536, 864, 14], [1366, 768, 14], [1440, 900, 10],
  [1600, 900, 10], [2560, 1440, 8], [1280, 720, 6], [1920, 1200, 4],
  [1680, 1050, 4],
];

function _seededWindowSize(seed) {
  const total = _WS_POOL.reduce((a, e) => a + e[2], 0);
  let r = (seed >>> 0) % total;
  for (const [w, h, wt] of _WS_POOL) {
    if ((r -= wt) < 0) return { width: w, height: h };
  }
  return { width: 1920, height: 1080 };
}

/**
 * 组装 Chromium 命令行参数。
 *
 * @param {object} profile 归一化后的配置
 * @param {object} runtime 运行时上下文
 * @param {string} runtime.userDataDir profile 数据目录
 * @param {number} runtime.port 调试端口
 * @param {string} [runtime.proxyArg] 实际传给 Chromium 的代理地址（可能是本地中继）
 * @param {string} [runtime.defaultSpoofOff] 未显式指定时关闭哪些伪装
 * @returns {string[]} 参数数组（不含可执行文件本身）
 */
export function buildArgs(profile, runtime) {
  const args = [
    `--fingerprint=${profile.seed}`,
    `--fingerprint-platform=${profile.platform}`,
    `--user-data-dir=${runtime.userDataDir}`,
    `--remote-debugging-port=${runtime.port}`,
    '--remote-allow-origins=*',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-networking',
    '--disable-sync',
    // 强杀后 Chromium 会认为上次异常退出并弹「要恢复页面吗」；
    // 关掉气泡，配合 launcher 的优雅关闭与退出标记归零。
    '--hide-crash-restore-bubble',
    '--disable-session-crashed-bubble',
    // WebRTC 的 STUN/UDP 绕开 --proxy-server，不掐死真实出口 IP 会从候选地址里漏出去
    // 商用指纹浏览器默认 default_public_interface_only：只暴露公网出口接口 IP，
    // 结合住宅代理 UDP 转发更真实。CB_WEBRTC_MODE 可覆盖：
    //   disable_non_proxied_udp  - 旧模式，彻底禁 UDP（安全但明显）
    //   default_public_interface_only - 推荐，只出公网 IP（需代理支持 UDP）
    //   default_public_and_private_interfaces - 兼容模式
    `--force-webrtc-ip-handling-policy=${_webrtcFlag(profile)}`,
    // QUIC/HTTP3 走 UDP 443，穿不过 TCP 代理——Chromium 理论上对代理目标自动
    // 退 TCP，但显式禁掉等于把「绕开代理直连 UDP」这条缝焊死（同理 WebRTC）。
    '--disable-quic',
    // WebGL：无 GPU 服务器上 getContext 恒 null 是明显 bot tell。
    // --enable-unsafe-swiftshader 是 Chrome 137+ 必需的 opt-in；必须同时把
    // ANGLE 后端钉成完整 swiftshader——不钉时 Chromium 自动选
    // swiftshader-webgl 变体，那玩意在本机会把 GPU 进程锁死（0% CPU，
    // 渲染主线程跟着僵死）。实测 full swiftshader：webgl/webgl2 均可用，
    // 渲染器串由内核 --fingerprint 按 seed 伪装。
    // CB_SWIFTSHADER=0 跳过：有真 GPU 的本机强软渲染会白屏/拖死合成器。
    ...(process.env.CB_SWIFTSHADER === '0' ? [] : [
      '--enable-unsafe-swiftshader',
      '--use-gl=angle',
      '--use-angle=swiftshader',
    ]),
    // 收敛后台出网：组件更新/域名可靠性上报/链接 ping/crashpad 都经代理打
    // Google 服务，对自动化只有噪声没有收益。指纹一致性另算，先断流量面。
    '--disable-component-update',
    '--disable-domain-reliability',
    '--no-pings',
    '--disable-breakpad',
    // Linux 服务器没有 kwallet/gnome-keyring，缺省 store 会触发系统密钥环
    // 探测；basic 落盘明码存，反正 profile 目录本来就是我们的私密空间。
    '--password-store=basic',
    // Linux：服务器内核常关 userns，Chrome sandbox 拉不起来直接死。
    // 指纹伪装在内核补丁层做，关 OS sandbox 不影响指纹面。
    ...(process.platform === 'win32' ? [] : ['--no-sandbox', '--disable-setuid-sandbox']),
  ];

  if (profile.platformVersion) {
    args.push(`--fingerprint-platform-version=${profile.platformVersion}`);
  }

  // 语言同时影响界面语言与 navigator.language；请求头另用 --accept-lang 对齐
  if (profile.lang) {
    args.push(`--lang=${profile.lang}`, `--accept-lang=${profile.lang}`);
  }
  if (profile.locale && profile.locale !== profile.lang) {
    args.push(`--accept-lang=${profile.locale}`);
  }

  const spoofOff = profile.spoofOff ?? runtime.defaultSpoofOff;
  if (spoofOff) args.push(`--disable-spoofing=${spoofOff}`);

  if (profile.muted) args.push('--mute-audio');

  if (profile.headless) {
    args.push('--headless=new');
  }

  // 窗口尺寸影响 screen 报告值，无头时也必须显式给
  args.push(`--window-size=${profile.windowSize.width},${profile.windowSize.height}`);

  if (runtime.proxyArg) args.push(`--proxy-server=${runtime.proxyArg}`);

  for (const extra of profile.extraArgs || []) {
    if (typeof extra === 'string' && extra.trim()) args.push(extra.trim());
  }

  return args;
}

/**
 * 档级 WebRTC flag：proxy 模式钉 disable_non_proxied_udp（伪造候选
 * 只骗指纹采集，媒体流不真通）；local 恢复 default（会漏真 IP，
 * 文档级危险口子）；disable 走全局 WEBRTC_MODE——现状不动。
 */
function _webrtcFlag(profile) {
  if (profile.webrtc === 'proxy') return 'disable_non_proxied_udp';
  if (profile.webrtc === 'local') return 'default';
  return WEBRTC_MODE;
}

/**
 * 需要 CDP 注入的覆盖项。
 *
 * 命令行给不了时区与地理位置（实测 --fingerprint-timezone 是无效参数，
 * 时区恒等于系统时区），只能靠 Emulation 域在页面脚本执行前覆盖。
 * @param {object} profile 归一化后的配置
 * @returns {{timezone:string|null, locale:string|null, geolocation:object|null, permission:string, screenSize:object|null, voices:object[]}}
 */
export function cdpOverrides(profile) {
  return {
    timezone: profile.timezone || null,
    locale: profile.locale || profile.lang || null,
    geolocation: profile.geolocation || null,
    permission: profile.geolocationPermission || 'allow',
    // 档平台喂给 UA-CH（page 兜底 + worker 补丁）：platform/platformVersion
    // 派生由 attachOverrides 统一做（_UAD_PLATFORM/_uadPlatformVersion）。
    platform: profile.platform || 'windows',
    platformVersion: profile.platformVersion || null,
    // screen.* 注入伪装：xvfb 虚拟屏（800x600）才是真实值，内核伪装
    // 实测没生效——裸奔会出「窗口比屏大」的几何矛盾。profile 给过屏用给的，
    // 没给按 windowSize+40 派生：窗口=avail 是最大化非全屏的自洽几何。
    screenSize: profile.screenSize ||
      (profile.windowSize
        ? { width: profile.windowSize.width,
            height: profile.windowSize.height + 40 }
        : null),
    voices: _voicesFor(profile.lang),
    seed: profile.seed || null,
    // 行为伪装默认关（CB_BEHAVIOR_SPOOF=1 开）：±1px 事件抖动会干扰
    // 自动化驱动的坐标断言。Canvas JS 噪声默认开（CB_CANVAS_SPOOF=0 关）：
    // 崩渲染进程的是内核 C++ canvas 伪装（spoofOff 已关），JS 层补丁在
    // 页面世界运行，全域可用——全档同一张真 canvas 是最大的批量关联面。
    behaviorSpoof: process.env.CB_BEHAVIOR_SPOOF === '1',
    canvasSpoof: process.env.CB_CANVAS_SPOOF !== '0',
    // WebRTC JS 层伪造只在 proxy 模式启用；exitIp 由 startProfile
    // 经代理探出后塞进来，探不到就是 null（注入脚本回退 mDNS-only）。
    webrtc: profile.webrtc || 'disable',
    webrtcExitIp: null,
  };
}

/**
 * 桌面 Chrome 的语音表：Microsoft(SAPI, localService=true) + Google 网络
 * 语音(localService=false)组合，按档语言组装。服务器 Linux 内核裸奔返回
 * 空数组，是明确的 bot tell。
 */
const _VOICE_TABLE = {
  en: [['Microsoft Zira - English (United States)', 'en-US'],
       ['Google US English', 'en-US']],
  pt: [['Microsoft Maria - Portuguese (Brazil)', 'pt-BR'],
       ['Google português do Brasil', 'pt-BR'],
       ['Google US English', 'en-US']],
  ja: [['Microsoft Nanami - Japanese (Japan)', 'ja-JP'],
       ['Google 日本語', 'ja-JP'], ['Google US English', 'en-US']],
  ko: [['Microsoft Heami - Korean (Korea)', 'ko-KR'],
       ['Google 한국의', 'ko-KR'], ['Google US English', 'en-US']],
  zh: [['Microsoft Xiaoxiao - Chinese (Simplified)', 'zh-CN'],
       ['Google 普通话（中国大陆）', 'zh-CN'],
       ['Google US English', 'en-US']],
  es: [['Microsoft Helena - Spanish (Spain)', 'es-ES'],
       ['Google español', 'es-ES'], ['Google US English', 'en-US']],
  de: [['Microsoft Katja - German (Germany)', 'de-DE'],
       ['Google Deutsch', 'de-DE'], ['Google US English', 'en-US']],
  fr: [['Microsoft Hortense - French (France)', 'fr-FR'],
       ['Google français', 'fr-FR'], ['Google US English', 'en-US']],
};

function _voicesFor(lang) {
  const base = String(lang || 'en-US').split('-')[0];
  const entries = _VOICE_TABLE[base] || _VOICE_TABLE.en;
  return entries.map(([name, l], i) => ({
    name, lang: l, voiceURI: name,
    default: i === 0, localService: name.startsWith('Microsoft'),
  }));
}
