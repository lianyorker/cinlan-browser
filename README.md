# Cinlan Browser

免会员的指纹浏览器调用层。多开窗口、每个窗口一套独立指纹和代理，带 HTTP API 和 MCP，
给 AI agent 做自动化调用。解压即用，不需要安装、不需要 Node 环境、不按窗口数量收费。

内核是 [fingerprint-chromium](https://github.com/adryfish/fingerprint-chromium)（BSD-3），
本仓库是它的调用层。**没有管理界面**——所有操作走 `/api/*` 或 MCP，由 AI agent 调用。
`src/` 全平台通用，Windows / Linux 差异只在二进制、依赖和启动方式。

---

## 快速开始

### Windows

`browser/` 和 `runtime/` 是本机运行所需的二进制，体积太大没入库。拿到代码后：

```text
browser/         从 fingerprint-chromium releases 下载对应版本解压进来，
                 保证 browser/chrome.exe 存在
runtime/node.exe 从 https://nodejs.org/ 拿 Windows 版 node.exe 拷进来（>=20，可省，
                 有全局 Node 时 启动.cmd 会回退到 PATH 里的 node）
```

双击 `启动.cmd`，API 服务就起来了（默认 `http://127.0.0.1:9410`）。

```bash
启动.cmd                              HTTP API（9410）
启动.cmd --roxy                       同时开 Roxy 兼容层（9411）
启动.cmd --port 9500                  换端口
runtime\node.exe src\main.mjs --mcp   以 MCP stdio 服务运行
```

### Linux

1. **Node >= 20**：系统源自带的即可；没有就从 nodejs.org 解一份到 `runtime/node`
   （`启动.sh` 优先用它，跟 Windows 的 `runtime/node.exe` 同构）。
2. **指纹 Chromium**：下载 Linux 构建解压进 `browser/`，保证 `browser/chrome` 有执行权限：

   ```bash
   cd browser
   curl -LO 'https://github.com/adryfish/fingerprint-chromium/releases/download/150.0.7871.186/ungoogled-chromium-150.0.7871.186-1-x86_64_linux.tar.xz'
   tar xf ungoogled-chromium-150.0.7871.186-1-x86_64_linux.tar.xz
   ln -sfn ungoogled-chromium-150.0.7871.186-1-x86_64_linux/chrome chrome
   ./chrome --version   # 应输出 Chromium 150.x
   ```

   二进制不在 `browser/chrome` 时用 `CB_CHROME=/真实/路径/chrome` 指过去。

3. **系统库**（无头也需要 nss 等）：

   ```bash
   # Debian/Ubuntu
   apt install -y libnss3 libatk1.0-0 libatk-bridge2.0-0 libcups2 libdrm2 \
     libxcomposite1 libxdamage1 libxrandr2 libxfixes3 libgbm1 libasound2 \
     libpango-1.0-0 libxkbcommon0 libxss1 xvfb xauth

   # RHEL 系（OpenCloudOS / Alibaba / Rocky）
   dnf install -y nss atk at-spi2-atk cups-libs libdrm libXcomposite \
     libXdamage libXrandr libXfixes mesa-libgbm alsa-lib pango libxkbcommon \
     libXScrnSaver xorg-x11-server-Xvfb xorg-x11-xauth
   ```

   `xvfb/xauth` 只有要开**有头**窗口才需要；纯无头可以不装。

4. **启动**：

   ```bash
   chmod +x 启动.sh
   ./启动.sh                 # HTTP API（9410），有 xvfb 自动裹虚拟显示
   ./启动.sh --roxy          # 同时开 Roxy 兼容层（9411）
   ./启动.sh --port 9500     # 换端口
   node src/main.mjs --mcp   # 以 MCP stdio 服务运行
   ```

   `启动.sh` 检测到有 `xvfb-run` 就自动裹一层——有头窗口直接能开；
   没有时照常启动，只是建窗口必须传 `"headless": true`。

5. **systemd 常驻（可选）**：

   ```ini
   [Unit]
   Description=Cinlan Browser fingerprint API
   After=network.target

   [Service]
   Type=simple
   User=workbuddy
   Group=workbuddy
   WorkingDirectory=/opt/cinlan-browser
   Environment=HOME=/opt/cinlan-browser
   ExecStart=/usr/bin/xvfb-run -a /usr/bin/node /opt/cinlan-browser/src/main.mjs
   Restart=always
   RestartSec=5

   [Install]
   WantedBy=multi-user.target
   ```

   只跑无头就去掉 `xvfb-run -a`。

---

## 给 AI agent 调用

### MCP（推荐）

在 agent 的 MCP 配置里加：

```json
{
  "mcpServers": {
    "cinlan-browser": {
      "command": "D:/Company/cinlan/apps/cinlan-browser/runtime/node.exe",
      "args": ["D:/Company/cinlan/apps/cinlan-browser/src/main.mjs", "--mcp"]
    }
  }
}
```

Linux 下换成系统 node 与对应路径：`"command": "node"`，
`"args": ["/opt/cinlan-browser/src/main.mjs", "--mcp"]`。

提供的工具：

| 工具 | 作用 |
|---|---|
| `list_windows` | 列出所有窗口（含运行状态、CDP 端口、代理、时区） |
| `create_window` | 新建窗口，可指定代理、时区、语言、地理位置、指纹种子 |
| `start_window` | 启动窗口，返回 pid 和 CDP 端口 |
| `stop_window` | 关闭窗口 |
| `update_window` | 改配置（下次启动生效） |
| `delete_window` | 删除窗口及全部数据 |
| `new_seed` | 换一套全新指纹 |

拿到 CDP 端口后，agent 用 Playwright 接管：

```js
const browser = await chromium.connectOverCDP('http://127.0.0.1:9301');
const page = browser.contexts()[0].pages()[0];
await page.goto('https://example.com');
```

### HTTP API

统一返回 `{ code, msg, data }`，`code === 0` 为成功。

```
GET    /api/health
GET    /api/profiles                  列出全部窗口
POST   /api/profiles                  新建
GET    /api/profiles/:id              单个
PUT    /api/profiles/:id              改配置
DELETE /api/profiles/:id?keepData=1   删除
POST   /api/profiles/:id/start        启动
POST   /api/profiles/:id/stop         关闭
POST   /api/profiles/:id/restart      重启
POST   /api/profiles/:id/newseed      换指纹
POST   /api/profiles/:id/clone        克隆（复制档+新种子，源档须先关窗）
POST   /api/profiles/start            {"ids":["p1","p2"],"delay":2000} 批量启动（delay=逐个间隔毫秒）
POST   /api/profiles/stop             {"ids":["p1","p2"]} 批量关闭
```

创建窗口的完整参数：

```json
{
  "name": "窗口 1",
  "proxy": "socks5://user:pass@host:port",
  "seed": 123456789,
  "platform": "windows",
  "lang": "en-US",
  "timezone": "America/New_York",
  "geolocation": { "latitude": 40.7128, "longitude": -74.006 },
  "startUrls": ["https://example.com"],
  "windowSize": { "width": 1280, "height": 800 },
  "headless": false,
  "spoofOff": "canvas",
  "muted": false,
  "note": "备注"
}
```

### Roxy 兼容层

现有调用 Roxy Browser 的代码不用改，把 host/port 指到 `127.0.0.1:9411` 即可。
15 个端点全部实现，信封和字段一致：

```
GET  /health
GET  /browser/workspace
GET  /browser/account
GET  /browser/label
GET  /browser/list_v3
GET  /browser/detail
GET  /browser/connection_info
POST /browser/create
POST /browser/mdf
POST /browser/delete
POST /browser/open
POST /browser/close
POST /browser/random_env
POST /browser/clear_local_cache
POST /browser/clear_server_cache
```

`/browser/create` 返回 32 位十六进制 `dirId`，`/browser/open` 返回 `ws` / `http` / `pid`，
和 Roxy 一致。默认接受任意 `token` 头，传 `--token <值>` 可以强制校验。

`fingerInfo` 扩展字段（本项目增强，真实 Roxy 不识别）：
`{timezone, language, locale, geolocation, webrtc, pinFingerprint, randomFingerprint, spoofOff, solver}`
—— `/browser/create` 或 `/browser/mdf` 带上后，该档每次 open 都会做对应注入/开关，
实现「代理 region ↔ 指纹地域」自动对齐。

**seed 钉档**：`/browser/create` 不传 `fingerInfo` 时默认 `{pinFingerprint:true}`——
open 恒复用 create 时的 seed，同账号每次都是「同一台设备」。要每次 open
换新设备（旧行为），显式传 `{randomFingerprint:true}` 或 `{pinFingerprint:false}`。

**自检**：`GET /browser/selfcheck?dirId=` 返回运行档的全字段一致性审计——
UA / CH-UA / navigator.platform / oscpu / WebGL masked+unmasked / 语音表 /
设备列表 / canvas 哈希（跨 open 幂等性可比对），逐项 pass/fail。

---

## 指纹能力

每个窗口由 `seed` 派生一整套身份，同一个 seed 每次启动都是同一台"设备"——
每次换种子反而比不伪装更容易被识别。

命令行能表达的部分（`--fingerprint` 系列参数）：

- User-Agent、Client Hints、`navigator.platform`
- CPU 核数、内存大小
- Canvas、WebGL、Audio、字体、ClientRects
- WebRTC、屏幕分辨率、插件列表
- `navigator.webdriver` 恒为 false

命令行给粒度不够的项（`--fingerprint` 无法按档定串），JS 注入补：

- **WebGL GPU 串**：masked 恒真 Chrome 固定值（WebKit/WebKit WebGL），
  unmasked 按「声明平台 + seed」从真机串池定选（Win→ANGLE D3D11 系，
  macOS→ANGLE Metal，linux 留真）——软渲染主机漏 SwiftShader/llvmpipe
  是「Linux 装 Windows」铁证，JS 层统一盖掉。
- **navigator.platform / oscpu**：钉成声明平台，内核版本差异的确定性兜底。
- **WebRTC 模式**（档级 `webrtc` 字段）：
  - `disable`（默认）：网络层 flag 走全局 `CB_WEBRTC_MODE`，JS 层不伪造——165 生产链现状，不回归。
  - `proxy`：flag 钉 `disable_non_proxied_udp`（真 UDP 物理不通），
    JS 层伪造一组合理 ICE 候选——host=mDNS、srflx=open 时经代理探到的
    真实出口 IP（探不到→mDNS-only，不编假 IP）。onicecandidate /
    addEventListener / SDP / localDescription / getStats 三读法全自洽。
    代价：媒体流不真通，检测页过得了但打不了电话。
  - `local`：flag 恢复 `default`（真实接口全暴露，仅调试用，会漏真 IP）。
- **`window.__cb_human`**：行为一致性工具（P2，轻量替代商用护城河）。
  `pathTo(x,y)` 贝塞尔轨迹、`delays(n)` 按 seed 定 WPM 的击键间隔、
  `scrollSteps(dy)` 滚轮分段——返回轨迹给 playwright 真输入层执行
  （isTrusted=true）；`move/type/scroll` 走合成事件（isTrusted=false，
  只够触发监听，别拿去过风控）。

命令行表达不了的部分（实测 `--fingerprint-timezone` 是无效参数，时区恒等于系统时区），
由 CDP 在页面脚本执行前注入：

- 时区（`Emulation.setTimezoneOverride`）
- 界面语言（`Emulation.setLocaleOverride`）
- 地理位置（`Emulation.setGeolocationOverride`）

> **实现细节**：这些覆盖是 CDP session 级的，注入通道必须常驻到窗口关闭——
> 通道一关，session 销毁，时区立刻回到系统值。`api.mjs` 里的 `INJECTORS`
> 就是为此存在的；不要在启动完成后关掉它。

### 默认关闭 canvas 伪装

canvas 注入会让部分站点（实测 workbuddy.ai）的渲染进程崩溃，报
`Crashpad_NotConnectedToHandler`。四组对照确认只有 canvas 这一项触发，与有头/无头无关。
所以默认 `--disable-spoofing=canvas`。

需要完整 canvas 伪装时，创建窗口时把 `spoofOff` 设成空，或用环境变量：

```bash
set CB_DISABLE_SPOOFING=
```

---

## 代理

支持 `socks5://`、`http://`，带账号密码写成 `socks5://user:pass@host:port`。

Chromium 的 `--proxy-server` 不接受 userinfo（凭据会被丢掉，页面报
`ERR_SOCKS_CONNECTION_FAILED`），所以带认证的代理会在本机垫一层无鉴权中继：
浏览器连本地，中继替它向上游完成认证，之后双向转发。对调用方透明。

启动前会先做 TCP 探活：代理端口连不上直接报 `代理不可达`，不浪费一次 launch。
WebRTC 的 STUN/UDP 天然绕开 `--proxy-server`——网络层 flag 按档生效
（见上「WebRTC 模式」），默认 `CB_WEBRTC_MODE` 全局策略防真实出口 IP 泄露。

---

## 窗内验证码 solver（reCAPTCHA）

`src/solver.mjs` —— 每个窗口挂一个 CDP watcher：监控 iframe 树，发现
reCAPTCHA anchor iframe 就自动点复选框，bframe 九宫格出题后截图送
视觉 LLM 选格、真鼠标坐标点击、verify 提交。对页面完全被动，不开额外进程。

```bash
set CB_SOLVER=1                # 全局开关（默认关，opt-in）
set CB_LLM_BASE=<OpenAI 兼容端点>   # 无内置默认，必须环境给
set CB_LLM_KEY=<key>
set CB_LLM_MODEL=glm-5.3-flash
set CB_SOLVER_SHOTS=1          # 留账：rounds.jsonl + results.jsonl（通过率）
```

**桥接 cinlan-solver 服务（可选，推荐）**：自行部署
[cinlan-solver](https://github.com/lianyorker/cinlan-solver) 后，九宫格图片
优先走它的本地管线（phash/kNN/YOLO-World 命中零成本，未命中走服务侧 LLM
且结果自动落学习库，越用越准）；服务不可达时自动回落上面的 LLM 直连，
功能无断层。

```bash
set CB_SOLVER_API=http://127.0.0.1:8890
set CB_SOLVER_TOKEN=<solver 的 Bearer token>
# 或 set CB_SOLVER_TOKEN_FILE=<cinlan-solver/data/.solver_token 路径>
```

不配 `CB_SOLVER_API` 时 browser 完全自包含，不依赖 cinlan-solver。

单档覆盖：创建窗口时 `fingerInfo.solver=true/false`（roxy 同名字段透传）。
无头档同样有效（CDP 路径不依赖渲染）。多档各自独立 solver 实例互不干扰。

实测覆盖矩阵（2026-11-11，30+ 轮压测）：

| 场景 | 行为 | 实测 |
|---|---|---|
| reCAPTCHA 九宫格 3×3/4×4 | anchor→截图→LLM 选→verify→判成 | ✅ solved |
| 动态格 `dyn=true`（fade-in） | 每轮重截重选，不点 verify | ✅ 触发过，不断流 |
| hCaptcha / Turnstile | v1 只 `detected` 记日志 | ✅ 落 manual |
| 音频挑战 | 图格消失→emptyRounds→manual | ✅ 不挂，不虚空提交 |
| 风控限速（anchor 不起题） | 重试 3 次→manual | ✅ |
| 离屏坐标 | `y<-400` 拒发不虚空点 | ✅ |

终局写 `results.jsonl`（solved/manual/error），中间轮写 `rounds.jsonl`
（题目+picks+截图路径），都在 `data/solver-shots/`（gitignore）。

已知边界：LLM 选错被 Google 判失败 → 新题或 manual；验证码 token
是 Google 服务端签发的，本地没有"纯协议拿 token"的路，纯协议只能走
付费解码服务（2captcha/CapSolver）。音频路线（切音频题→STT→填答案）
是性价比最高的下一步，未接。

---

## 目录结构

```
cinlan-browser/
  browser/         指纹 Chromium 二进制（不入 git）：Windows 放 chrome.exe，
                   Linux 放 chrome（CB_CHROME 可覆盖路径）
  runtime/         便携 node：Windows 是 node.exe，Linux 是 node（都不入 git）
  src/
    main.mjs       入口
    config.mjs     路径与常量
    store.mjs      台账读写（原子写）
    fingerprint.mjs  配置归一化 + 启动参数
    proxy.mjs      代理认证中继
    cdp.mjs        CDP 端点、覆盖注入、优雅关闭
    launcher.mjs   进程生命周期
    api.mjs        业务层
    server.mjs     HTTP 服务（只 /api/*）
    mcp.mjs        MCP stdio 服务
    roxy.mjs       Roxy 兼容层
  profiles/        每个窗口的 user-data-dir（本机数据，不入 git）
  data/            profiles.json 台账、roxy.json 元数据（本机数据，不入 git）
  启动.cmd         Windows 启动器
  启动.sh          Linux 启动器（有 xvfb-run 自动裹虚拟显示）

bin-backup/        上游原版二进制离线备份（不进 git，防官方下架）
                   fp.tar.xz          Linux 原版包（tar 解到根目录用）
                   fp-windows-x64-*.zip  Windows 原版包（解到根目录用）
```

可用环境变量：`CB_PORT`（9410）、`CB_ROXY_PORT`（9411）、`CB_HOST`（127.0.0.1）、
`CB_CHROME`（浏览器路径）、`CB_CDP_PORT_BASE`（9300）、`CB_DISABLE_SPOOFING`（canvas）、
`CB_SOLVER`/`CB_LLM_BASE`/`CB_LLM_KEY`/`CB_LLM_MODEL`/`CB_SOLVER_SHOTS`（验证码 solver）、
`CB_SOLVER_API`/`CB_SOLVER_TOKEN`/`CB_SOLVER_TOKEN_FILE`（cinlan-solver 服务桥接，可选）。

---

## Linux 特有注意事项

### crashpad：`--database is required` + SIGTRAP（实测踩过）

现象：窗口永远起不来、调试端口不开，`dmesg` 看到 `trap int3`。

**根因**：Chrome 传给 crashpad handler 的 `--database=` 路径由 `$HOME` 推导
（`$HOME/.config/<app>/Crash Reports`）。`$HOME` 不存在或不可写时参数缺失，
handler 秒退，crashpad 初始化 CHECK 直接 `IMMEDIATE_CRASH`。

**解法：让运行用户的 `$HOME` 可写**，一行就够：

```bash
chown -R <运行用户> /opt/cinlan-browser   # HOME 指向的目录
```

**两个反模式（亲测都会死得更惨）**：

- `mv chrome_crashpad_handler` 改名 → `posix_spawn` FATAL，handler 文件必须存在；
- 拿脚本顶替 handler → 握手 ECONNRESET，照样 SIGTRAP。

`--no-crashpad`/`--disable-crash-reporter` 在此构建里拦不住 handler 拉起，别费事。

### sandbox 默认关闭

Linux 下启动参数自动追加 `--no-sandbox --disable-setuid-sandbox`（服务器内核常禁
unprivileged userns，Chrome 自家 sandbox 起不来）。**不影响指纹**——伪装在内核
补丁层做，与 OS sandbox 无关。代价是没有 OS 沙箱隔离，运行用户别给 root。

### 有头必须有显示

`headless: false` 需要 `$DISPLAY`：桌面环境天然有；服务器上用 xvfb-run
（`启动.sh` 已内置）或手动起 Xvfb 后 `export DISPLAY=:99`。

### 进程生命周期

Windows 走 `tasklist/taskkill`，Linux 走 `kill(pid,0)` 与 `kill(-pid)` 杀进程组。
语义一致：先 CDP 优雅关，2 秒不退再强杀整棵树，退出标记照样归零。

### 跨机迁移数据

`profiles/`（窗口数据）与 `data/profiles.json`（台账+指纹种子）**两个一起拷**。
只拷 profiles 没有种子表 = 每个窗口都换新指纹。拷完 `chown -R <运行用户> profiles data`。

---

## 分发给别人

整个目录拷过去就能用，目标机器不需要装 Node、不需要装 Chromium、不需要管理员权限。

打包：

```bash
# 排除运行时数据（profiles / data），只发程序
tar -czf cinlan-browser.zip \
  --exclude='profiles/*' --exclude='data/*' \
  cinlan-browser
```

Windows 上直接用资源管理器右键压缩也行，注意别把 `profiles/` 和 `data/` 打进去——
那是本机的窗口数据和登录态。

接收方按上面的「补齐二进制」放好 `browser/` 和 `runtime/node.exe`，双击 `启动.cmd` 即可。

---

## 与 Roxy Browser 的差距

做到的：

- 多开窗口，每个独立指纹、独立 Cookie、独立代理
- 时区 / 语言 / 地理位置伪装
- HTTP API + MCP，agent 可直接调用
- Roxy 15 个端点兼容，现有代码零改动
- 优雅关窗，不弹「要恢复页面吗」
- 免会员、不限窗口数、无 API 限速

没做：

- 管理界面（已移除，全部走 API / MCP）
- 窗口同步（多窗口操作同步）
- 模板商城、任务管理、平台账号管理
- 云端同步、团队协作
- 内置 AI Agent
- Chromedriver（Roxy 的 Selenium 模式）——`connection_info` 里 `driver` 字段恒为空，
  用 CDP 接管即可
