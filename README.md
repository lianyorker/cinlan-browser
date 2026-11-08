# Cinlan Browser

免会员的指纹浏览器调用层。多开窗口、每个窗口一套独立指纹和代理，带 HTTP API 和 MCP，
给 AI agent 做自动化调用。解压即用，不需要安装、不需要 Node 环境、不按窗口数量收费。

内核是 [fingerprint-chromium](https://github.com/adryfish/fingerprint-chromium)（BSD-3），
本仓库是它的调用层。**没有管理界面**——所有操作走 `/api/*` 或 MCP，由 AI agent 调用。

---

## 快速开始

### 先补齐二进制（不在 git 仓库里）

`browser/` 和 `runtime/` 是本机运行所需的二进制，体积太大没入库。拿到代码后：

```text
browser/         从 fingerprint-chromium releases 下载对应版本解压进来，
                 保证 browser/chrome.exe 存在
runtime/node.exe 从 https://nodejs.org/ 拿 Windows 版 node.exe 拷进来（>=20，可省，
                 有全局 Node 时 启动.cmd 会回退到 PATH 里的 node）
```

### 启动

双击 `启动.cmd`，API 服务就起来了（默认 `http://127.0.0.1:9410`）。

### 命令行

```bash
启动.cmd                              HTTP API（9410）
启动.cmd --roxy                       同时开 Roxy 兼容层（9411）
启动.cmd --port 9500                  换端口
runtime\node.exe src\main.mjs --mcp   以 MCP stdio 服务运行
```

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
POST   /api/profiles/start            {"ids":["p1","p2"]} 批量启动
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

---

## 目录结构

```
cinlan-browser/
  browser/         指纹 Chromium 二进制（434M，不入 git，见快速开始）
  runtime/         便携 node.exe，目标机器不需要装 Node（不入 git）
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
  启动.cmd
```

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
