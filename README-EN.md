# Cinlan Browser

A free, membership-free fingerprint browser control layer. Multi-instance windows —
each with its own fingerprint, proxy, cookies, and storage — exposed over a local
HTTP API and MCP, built for AI agents to drive directly. Unpack and run: no install,
no Node setup required, no per-window fees.

The kernel is [fingerprint-chromium](https://github.com/adryfish/fingerprint-chromium)
(BSD-3). This repo is the control layer on top. **No admin UI** — everything goes
through `/api/*` or MCP. `src/` is cross-platform; only the binaries, system
dependencies, and launchers differ between Windows and Linux.

---

## Quick Start

### Windows

`browser/` and `runtime/` hold local binaries that are too large for git. After
cloning:

```text
browser/         Download the matching fingerprint-chromium release and extract it
                 here, so that browser/chrome.exe exists
runtime/node.exe Grab the Windows node.exe from https://nodejs.org/ (>=20). Optional —
                 启动.cmd falls back to node on PATH when present
```

Double-click `启动.cmd` (launch.cmd) and the API is up at `http://127.0.0.1:9410`.

```bash
启动.cmd                              # HTTP API (9410)
启动.cmd --roxy                       # also start the Roxy-compat layer (9411)
启动.cmd --port 9500                  # custom port
runtime\node.exe src\main.mjs --mcp   # run as an MCP stdio server
```

### Linux

1. **Node >= 20**: distro package is fine; or drop a portable build at `runtime/node`
   (`启动.sh` prefers it, same layout as Windows' `runtime/node.exe`).
2. **Fingerprint Chromium**: extract the Linux build into `browser/` and make sure
   `browser/chrome` is executable:

   ```bash
   cd browser
   curl -LO 'https://github.com/adryfish/fingerprint-chromium/releases/download/150.0.7871.186/ungoogled-chromium-150.0.7871.186-1-x86_64_linux.tar.xz'
   tar xf ungoogled-chromium-150.0.7871.186-1-x86_64_linux.tar.xz
   ln -sfn ungoogled-chromium-150.0.7871.186-1-x86_64_linux/chrome chrome
   ./chrome --version   # should print Chromium 150.x
   ```

   If the binary lives elsewhere, point `CB_CHROME=/real/path/chrome` at it.

3. **System libraries** (needed even for headless):

   ```bash
   # Debian/Ubuntu
   apt install -y libnss3 libatk1.0-0 libatk-bridge2.0-0 libcups2 libdrm2 \
     libxcomposite1 libxdamage1 libxrandr2 libxfixes3 libgbm1 libasound2 \
     libpango-1.0-0 libxkbcommon0 libxss1 xvfb xauth

   # RHEL family (OpenCloudOS / Alibaba / Rocky)
   dnf install -y nss atk at-spi2-atk cups-libs libdrm libXcomposite \
     libXdamage libXrandr libXfixes mesa-libgbm alsa-lib pango libxkbcommon \
     libXScrnSaver xorg-x11-server-Xvfb xorg-x11-xauth
   ```

   `xvfb`/`xauth` are only needed for **headed** windows; pure headless can skip them.

4. **Launch**:

   ```bash
   chmod +x 启动.sh
   ./启动.sh                 # HTTP API (9410); auto-wraps xvfb-run when available
   ./启动.sh --roxy          # also start the Roxy-compat layer (9411)
   ./启动.sh --port 9500     # custom port
   node src/main.mjs --mcp   # run as an MCP stdio server
   ```

   `启动.sh` wraps `xvfb-run` automatically when present — headed windows just work.
   Without it the API still runs, but new windows must pass `"headless": true`.

5. **systemd (optional)**:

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

   Drop `xvfb-run -a` for headless-only deployments.

---

## Driving it from an AI agent

### MCP (recommended)

Add to your agent's MCP config:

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

On Linux use the system node and matching path: `"command": "node"`,
`"args": ["/opt/cinlan-browser/src/main.mjs", "--mcp"]`.

Tools exposed:

| Tool | What it does |
|---|---|
| `list_windows` | List all windows (run state, CDP port, proxy, timezone) |
| `create_window` | Create a window — proxy, timezone, locale, geolocation, fingerprint seed |
| `start_window` | Launch it, returns pid and CDP port |
| `stop_window` | Close it |
| `update_window` | Change config (applies on next start) |
| `delete_window` | Remove the window and all its data |
| `new_seed` | Roll a brand-new fingerprint |

Then take over the returned CDP port with Playwright:

```js
const browser = await chromium.connectOverCDP('http://127.0.0.1:9301');
const page = browser.contexts()[0].pages()[0];
await page.goto('https://example.com');
```

### HTTP API

All responses use `{ code, msg, data }`; `code === 0` means success.

```
GET    /api/health
GET    /api/profiles                  list windows
POST   /api/profiles                  create
GET    /api/profiles/:id              get one
PUT    /api/profiles/:id              update config
DELETE /api/profiles/:id?keepData=1   delete
POST   /api/profiles/:id/start        start
POST   /api/profiles/:id/stop         stop
POST   /api/profiles/:id/restart      restart
POST   /api/profiles/:id/newseed      reroll fingerprint
POST   /api/profiles/start            {"ids":["p1","p2"]}  batch start
POST   /api/profiles/stop             {"ids":["p1","p2"]}  batch stop
```

Full `create` payload:

```json
{
  "name": "window 1",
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
  "note": "memo"
}
```

### Roxy compatibility layer

Existing code written against Roxy Browser works unchanged — just point host/port
to `127.0.0.1:9411`. All 15 endpoints are implemented with identical envelope and
field names:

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

`/browser/create` returns a 32-hex `dirId`; `/browser/open` returns
`ws` / `http` / `pid`, same as Roxy. Any `token` header is accepted by default;
pass `--token <value>` to enforce validation.

---

## Fingerprinting

Each window derives a full identity from its `seed` — the same seed produces the
same "device" on every launch. Re-rolling seeds constantly is actually *more*
suspicious than staying consistent.

Covered by launch flags (`--fingerprint-*`):

- User-Agent, Client Hints, `navigator.platform`
- CPU core count, memory size
- Canvas, WebGL, Audio, fonts, ClientRects
- WebRTC, screen resolution, plugin list
- `navigator.webdriver` is always false

Not expressible via flags (the `--fingerprint-timezone` flag is actually a no-op —
timezone always follows the system), so these are injected over CDP before any
page script runs:

- Timezone (`Emulation.setTimezoneOverride`)
- UI locale (`Emulation.setLocaleOverride`)
- Geolocation (`Emulation.setGeolocationOverride`)

> **Implementation note**: these overrides are CDP-session-scoped. The injection
> channel must stay open for the window's lifetime — close it and the session is
> destroyed and timezone reverts to system. That's why `api.mjs` keeps an
> `INJECTORS` registry; don't tear it down after startup.

### Canvas spoofing off by default

Canvas injection crashes the renderer on some sites (observed on workbuddy.ai,
`Crashpad_NotConnectedToHandler`). Four control-group tests pinned it to canvas
alone, headed/headless made no difference. So the default is
`--disable-spoofing=canvas`.

To restore full canvas spoofing, clear `spoofOff` on window creation, or use the
env var:

```bash
set CB_DISABLE_SPOOFING=
```

---

## Proxies

Supports `socks5://` and `http://`, with auth written as
`socks5://user:pass@host:port`.

Chromium's `--proxy-server` drops userinfo (credentials are lost, pages fail with
`ERR_SOCKS_CONNECTION_FAILED`), so authenticated proxies get a local
unauthenticated relay: the browser connects to localhost, the relay authenticates
upstream on its behalf, then forwards bidirectionally. Transparent to callers.

---

## Layout

```
cinlan-browser/
  browser/         fingerprint Chromium binaries (not in git): chrome.exe on
                   Windows, chrome on Linux (CB_CHROME overrides the path)
  runtime/         portable node (not in git): node.exe on Windows, node on Linux
  src/
    main.mjs       entry point
    config.mjs     paths and constants
    store.mjs      ledger read/write (atomic)
    fingerprint.mjs  config normalization + launch args
    proxy.mjs      proxy auth relay
    cdp.mjs        CDP endpoints, override injection, graceful shutdown
    launcher.mjs   process lifecycle
    api.mjs        business layer
    server.mjs     HTTP server (only /api/*)
    mcp.mjs        MCP stdio server
    roxy.mjs       Roxy compatibility layer
  profiles/        per-window user-data-dirs (local data, not in git)
  data/            profiles.json ledger, roxy.json metadata (local, not in git)
  启动.cmd         Windows launcher
  启动.sh          Linux launcher (auto-wraps xvfb-run)
```

Environment variables: `CB_PORT` (9410), `CB_ROXY_PORT` (9411), `CB_HOST`
(127.0.0.1), `CB_CHROME` (browser path), `CB_CDP_PORT_BASE` (9300),
`CB_DISABLE_SPOOFING` (canvas).

---

## Linux-specific notes

### crashpad dies on launch (seen in practice)

On some stripped-down kernels / dbus-less environments,
`chrome_crashpad_handler` fails with `--database is required` and takes the main
process down — the window never comes up and the debug port never opens. Fix:

```bash
mv browser/chrome_crashpad_handler browser/chrome_crashpad_handler.disabled
```

Chrome just loses its crash reporter; no functional impact. Rename it back to
restore.

### Sandbox off by default

Linux launches automatically add `--no-sandbox --disable-setuid-sandbox` (server
kernels often block unprivileged userns, so Chrome's own sandbox can't start).
**Fingerprints are unaffected** — spoofing lives in the kernel patch layer,
independent of the OS sandbox. The cost is no OS-level sandbox isolation, so
don't run as root.

### Headed windows need a display

`headless: false` requires `$DISPLAY`: desktop environments have it natively; on
servers use xvfb-run (built into `启动.sh`) or start Xvfb yourself and
`export DISPLAY=:99`.

### Process lifecycle

Windows uses `tasklist`/`taskkill`; Linux uses `kill(pid, 0)` and `kill(-pid)` to
hit the whole process group. Same semantics on both: graceful CDP close first,
kill the tree after 2s, and the running flag is reset either way.

### Migrating data across machines

Copy `profiles/` (window data) **and** `data/profiles.json` (ledger + fingerprint
seeds) together. Copying profiles alone means no seed table — every window gets a
fresh fingerprint. Afterwards `chown -R <runtime-user> profiles data`.

---

## Distributing to others

Copy the whole directory and it just works — no Node install, no Chromium
install, no admin rights needed on the target machine.

Package it:

```bash
# exclude runtime data (profiles / data), ship only the program
tar -czf cinlan-browser.tar.gz \
  --exclude='profiles/*' --exclude='data/*' \
  cinlan-browser
```

On Windows, right-click → compress works too — just don't include `profiles/` and
`data/`; those hold your local window data and login state.

The recipient drops in `browser/` and `runtime/node.exe` per "Quick Start" above
and double-clicks `启动.cmd`.

---

## vs. Roxy Browser

Done:

- Multi-instance windows, each with independent fingerprint, cookies, proxy
- Timezone / locale / geolocation spoofing
- HTTP API + MCP, directly callable by agents
- All 15 Roxy endpoints compatible — zero code changes for existing integrations
- Graceful window close, no "restore pages?" prompt
- No membership, no window limit, no API rate limits

Not done:

- Admin UI (removed — API/MCP only)
- Window sync (mirroring operations across windows)
- Template marketplace, task management, platform account management
- Cloud sync, team collaboration
- Built-in AI agent
- Chromedriver (Roxy's Selenium mode) — `driver` in `connection_info` is always
  empty; take over via CDP instead

---

## License

Kernel: [fingerprint-chromium](https://github.com/adryfish/fingerprint-chromium)
is BSD-3-Clause. This control layer is released under the same BSD-3-Clause —
see LICENSE.

> This project is intended for legitimate automation, testing, and
> multi-account operations. Users are responsible for complying with target
> sites' terms of service and applicable laws.
