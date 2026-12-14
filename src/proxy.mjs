/**
 * 代理认证中继。
 *
 * Chromium 的 --proxy-server 不接受 userinfo（`socks5://user:pass@host:port`
 * 里的用户名密码会被丢掉），所以带认证的代理必须在本机垫一层无鉴权中继：
 * 浏览器连本地，本地替它向上游完成认证，之后双向转发。
 */
import net from 'node:net';
import tls from 'node:tls';

/**
 * 解析代理 URL。
 * @param {string} proxyUrl 形如 socks5://user:pass@host:port 或 http://host:port
 * @returns {{protocol:string, host:string, port:number, username:string, password:string, hasAuth:boolean}}
 */
export function parseProxy(proxyUrl) {
  const u = new URL(proxyUrl);
  const protocol = u.protocol.replace(':', '').toLowerCase();
  if (!['socks5', 'socks5h', 'http', 'https'].includes(protocol)) {
    throw new Error(`不支持的代理协议: ${protocol}`);
  }
  const port = Number(u.port) || (protocol === 'https' ? 443 : protocol.startsWith('socks') ? 1080 : 8080);
  return {
    protocol,
    host: u.hostname,
    port,
    username: decodeURIComponent(u.username || ''),
    password: decodeURIComponent(u.password || ''),
    hasAuth: Boolean(u.username),
  };
}

/**
 * 判断是否需要中继（只有带认证的才需要）。
 * @param {string|null} proxyUrl
 * @returns {boolean}
 */
export function needsRelay(proxyUrl) {
  if (!proxyUrl) return false;
  try {
    return parseProxy(proxyUrl).hasAuth;
  } catch {
    return false;
  }
}

/**
 * 起一个本地无鉴权中继。
 *
 * @param {string} proxyUrl 上游代理（含凭据）
 * @returns {Promise<{url:string, close:()=>void}>} url 是给 Chromium 用的本地地址
 */
export async function startRelay(proxyUrl) {
  const up = parseProxy(proxyUrl);
  const isSocks = up.protocol.startsWith('socks');

  const server = net.createServer((client) => {
    client.on('error', () => client.destroy());
    if (isSocks) handleSocks(client, up);
    else handleHttp(client, up);
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });

  const { port } = server.address();
  const scheme = isSocks ? 'socks5' : 'http';
  return {
    url: `${scheme}://127.0.0.1:${port}`,
    close: () => {
      try { server.close(); } catch { /* 已经关了 */ }
    },
  };
}

/**
 * SOCKS5 中继：对客户端免认证，对上游用用户名密码认证。
 * @param {net.Socket} client 浏览器连进来的套接字
 * @param {object} up 上游代理信息
 */
function handleSocks(client, up) {
  client.once('data', (greeting) => {
    // 客户端问候：05 NMETHODS METHODS...
    if (greeting[0] !== 0x05) return client.destroy();
    client.write(Buffer.from([0x05, 0x00])); // 本机不需要认证

    client.once('data', (request) => {
      if (request[0] !== 0x05) return client.destroy();
      const upstream = net.connect(up.port, up.host);
      // 连接期错误（DNS/超时/被拒）发生在 connect 回调之前，
      // 必须同步挂监听，否则 unhandled 'error' 会把整个进程带崩。
      upstream.once('error', () => { client.destroy(); upstream.destroy(); });
      upstream.once('connect', () => {
        // 只提供「用户名密码」一种认证方式
        upstream.write(Buffer.from([0x05, 0x01, 0x02]));
        upstream.once('data', (method) => {
          if (method[1] !== 0x02) return client.destroy();
          const user = Buffer.from(up.username);
          const pass = Buffer.from(up.password);
          upstream.write(Buffer.concat([
            Buffer.from([0x01, user.length]), user,
            Buffer.from([pass.length]), pass,
          ]));
          upstream.once('data', (authResult) => {
            if (authResult[1] !== 0x00) return client.destroy();
            // 原样转发客户端的 CONNECT 请求，由上游负责解析目标
            upstream.write(request);
            upstream.once('data', (reply) => {
              client.write(reply);
              upstream.pipe(client);
              client.pipe(upstream);
            });
          });
        });
      });
    });
  });
}

/**
 * HTTP 代理中继：替客户端补上 Proxy-Authorization。
 * @param {net.Socket} client 浏览器连进来的套接字
 * @param {object} up 上游代理信息
 */
function handleHttp(client, up) {
  client.once('data', (data) => {
    const head = data.toString('latin1');
    const match = /^(CONNECT|[A-Z]+)\s+(\S+)\s+HTTP\/1\.[01]/i.exec(head);
    if (!match) return client.destroy();
    const isConnect = match[1].toUpperCase() === 'CONNECT';
    let target = match[2];
    // 非 CONNECT 是 http:// 直链请求（absolute-URI）：向上游 CONNECT
    // 到 Host:80 建隧道，把请求行改写成 origin-form 后原样放回去。
    let forward = data;
    if (!isConnect) {
      let host = /^\s*Host:\s*([^\r\n:]+)/im.exec(head)?.[1]?.trim();
      if (!host) {
        try { host = new URL(target).hostname; } catch { /* 无法解析就弃 */ }
      }
      if (!host) return client.destroy();
      target = `${host}:80`;
      const reqLineEnd = head.indexOf('\r\n');
      if (reqLineEnd === -1) return client.destroy();
      const newReqLine = head.slice(0, reqLineEnd).replace(
        /^([A-Z]+)\s+https?:\/\/[^/\s]+/i, '$1 ');
      forward = Buffer.concat([
        Buffer.from(`${newReqLine}\r\n`, 'latin1'),
        data.subarray(reqLineEnd + 2),
      ]);
    }

    const upstream = net.connect(up.port, up.host);
    upstream.once('error', () => { client.destroy(); upstream.destroy(); });
    upstream.once('connect', () => {
      const auth = Buffer.from(`${up.username}:${up.password}`).toString('base64');
      upstream.write(
        `CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n` +
        `Proxy-Authorization: Basic ${auth}\r\n\r\n`,
      );
      upstream.once('data', (reply) => {
        const statusLine = reply.toString('latin1').split('\r\n')[0];
        if (!/\s200\s/.test(statusLine)) return client.destroy();
        if (isConnect) {
          client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        } else {
          // 直链：隧道建好后把改写过的原始请求放进去
          upstream.write(forward);
        }
        upstream.pipe(client);
        client.pipe(upstream);
      });
    });
  });
}

/**
 * TCP 探活：只验「代理端口连不连得上」。
 *
 * 不验认证与转发——SOCKS 握手 / CONNECT 成败要真发请求才知道，
 * 留给中继阶段；这里只为「死了就别浪费一次 launch」。
 * @param {string|null} proxyUrl
 * @param {number} [timeoutMs]
 * @returns {Promise<boolean>}
 */
export function probeProxy(proxyUrl, timeoutMs = 5000) {
  if (!proxyUrl) return Promise.resolve(true);
  let up;
  try {
    up = parseProxy(proxyUrl);
  } catch {
    return Promise.resolve(false);
  }
  return new Promise((resolve) => {
    const done = (ok) => { sock.destroy(); resolve(ok); };
    const sock = net.connect(up.port, up.host);
    sock.setTimeout(timeoutMs);
    sock.once('connect', () => done(true));
    sock.once('timeout', () => done(false));
    sock.once('error', () => done(false));
  });
}

/**
 * 经代理拉一个 HTTPS JSON。
 *
 * 浏览器还没起来时查「这条代理出口 IP 是什么」用——WebRTC proxy 模式
 * 的 srflx 候选要填真实出口 IP，只能在 open 时经代理探一次。
 * 不在浏览器里 fetch：about:blank 的 Origin=null，目标站不发 CORS 头就拉不到。
 * socks5 用 ATYP=3 域名形式 CONNECT（远端解析，不把目标域名交本机 DNS）。
 *
 * @param {string} proxyUrl 代理 URL（可带认证）
 * @param {string} targetUrl https:// 目标
 * @param {number} [timeoutMs] 全程上限
 * @returns {Promise<object>} 解析后的 JSON body
 */
export function fetchViaProxy(proxyUrl, targetUrl, timeoutMs = 8000) {
  const up = parseProxy(proxyUrl);
  const t = new URL(targetUrl);
  if (t.protocol !== 'https:') throw new Error('fetchViaProxy 只支持 https 目标');
  const host = t.hostname;
  const port = Number(t.port) || 443;
  const isSocks = up.protocol.startsWith('socks');
  const deadline = Date.now() + timeoutMs;
  const remain = () => Math.max(500, deadline - Date.now());

  return new Promise((resolve, reject) => {
    let sock = net.connect(up.port, up.host);
    let settled = false;
    const fail = (e) => {
      if (settled) return;
      settled = true;
      try { sock.destroy(); } catch { /* 已毁 */ }
      reject(e instanceof Error ? e : new Error(String(e)));
    };
    const timer = setTimeout(() => fail(new Error('经代理请求超时')), timeoutMs);
    const done = (val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { sock.destroy(); } catch { /* 已毁 */ }
      resolve(val);
    };
    sock.once('error', fail);

    /** 收一个分块：等攒够 n 字节交给 cb；多收的字节存 pending 留到下次。 */
    let pending = Buffer.alloc(0);
    const collect = (n, cb) => {
      if (pending.length >= n) {
        const out = pending.subarray(0, n);
        pending = pending.subarray(n);
        return cb(out);
      }
      const onData = (chunk) => {
        pending = Buffer.concat([pending, chunk]);
        if (pending.length >= n) {
          off();
          const out = pending.subarray(0, n);
          pending = pending.subarray(n);
          cb(out);
        }
      };
      const onErr = () => { off(); fail(new Error('代理连接中断')); };
      const onClose = () => { off(); fail(new Error('代理连接被关闭')); };
      const off = () => {
        sock.off('data', onData);
        sock.off('error', onErr);
        sock.off('close', onClose);
      };
      sock.on('data', onData);
      sock.once('error', onErr);
      sock.once('close', onClose);
    };

    /** 把已建立的 TCP 通道升级成 TLS 并发 GET，解析响应 JSON。 */
    const httpGet = () => {
      const secure = tls.connect({ socket: sock, servername: host });
      sock = secure; // fail/done 统一指到 TLS 套接字
      secure.setTimeout(remain());
      secure.once('timeout', () => fail(new Error('TLS 握手超时')));
      secure.once('error', fail);
      secure.once('secureConnect', () => {
        secure.write(
          `GET ${t.pathname || '/'}${t.search} HTTP/1.1\r\n`
          + `Host: ${host}\r\nAccept: application/json\r\n`
          + 'User-Agent: cinlan-browser/1.0\r\nConnection: close\r\n\r\n');
      });
      let raw = Buffer.alloc(0);
      secure.on('data', (c) => { raw = Buffer.concat([raw, c]); });
      secure.once('close', () => {
        try {
          const text = raw.toString('latin1');
          const sep = text.indexOf('\r\n\r\n');
          if (sep === -1) return fail(new Error('代理上游响应不完整'));
          const head = text.slice(0, sep);
          let body = text.slice(sep + 4);
          if (!/HTTP\/1\.[01]\s+2\d\d/.test(head.split('\r\n')[0] || '')) {
            return fail(new Error(`上游拒绝: ${head.split('\r\n')[0]}`));
          }
          if (/transfer-encoding:\s*chunked/i.test(head)) {
            let out = '';
            let rest = body;
            for (;;) {
              const eol = rest.indexOf('\r\n');
              const size = parseInt(rest.slice(0, eol), 16);
              if (!size) break;
              out += rest.slice(eol + 2, eol + 2 + size);
              rest = rest.slice(eol + 2 + size + 2);
            }
            body = out;
          }
          done(JSON.parse(body));
        } catch (e) {
          fail(e);
        }
      });
    };

    sock.once('connect', () => {
      if (isSocks) {
        // greeting：无认证只给 0x00，有凭据给 0x02
        sock.write(Buffer.from(up.hasAuth ? [5, 1, 2] : [5, 1, 0]));
        collect(2, (method) => {
          if (method[0] !== 5) return fail(new Error('不是 socks5 代理'));
          if (method[1] === 2) {
            const u = Buffer.from(up.username);
            const p = Buffer.from(up.password);
            sock.write(Buffer.concat([
              Buffer.from([1, u.length]), u, Buffer.from([p.length]), p]));
            collect(2, (authRes) => {
              if (authRes[1] !== 0) return fail(new Error('socks5 认证失败'));
              socksRequest();
            });
          } else if (method[1] === 0) {
            socksRequest();
          } else {
            fail(new Error(`socks5 代理不认给的认证方式: ${method[1]}`));
          }
        });
        const socksRequest = () => {
          const hn = Buffer.from(host);
          sock.write(Buffer.concat([
            Buffer.from([5, 1, 0, 3, hn.length]), hn,
            Buffer.from([port >> 8, port & 0xff]),
          ]));
          // 应答：ver rep rsv atyp ...，先读 4 字节头再按 atyp 读余量
          collect(4, (rep4) => {
            if (rep4[1] !== 0) return fail(new Error(`socks5 CONNECT 被拒: rep=${rep4[1]}`));
            const more = rep4[3] === 1 ? 4 : rep4[3] === 4 ? 16 : null;
            if (rep4[3] === 3) {
              collect(1, (l) => collect(l[0] + 2, () => httpGet()));
            } else if (more) {
              collect(more + 2, () => httpGet());
            } else {
              fail(new Error(`socks5 应答 ATYP 未知: ${rep4[3]}`));
            }
          });
        };
      } else {
        // http/https 代理：CONNECT 建隧道，带认证补 Proxy-Authorization
        const auth = up.hasAuth
          ? `Proxy-Authorization: Basic ${Buffer.from(`${up.username}:${up.password}`).toString('base64')}\r\n`
          : '';
        sock.write(`CONNECT ${host}:${port} HTTP/1.1\r\nHost: ${host}:${port}\r\n${auth}\r\n`);
        collectHeaders();
      }
    });

    /** HTTP 代理应答：读到 \r\n\r\n 为止，200 就升级 TLS。 */
    const collectHeaders = () => {
      let buf = Buffer.alloc(0);
      const onData = (c) => {
        buf = Buffer.concat([buf, c]);
        const s = buf.toString('latin1');
        if (s.includes('\r\n\r\n')) {
          sock.off('data', onData);
          const line = s.split('\r\n')[0];
          if (!/\s200\s/.test(line)) return fail(new Error(`代理 CONNECT 失败: ${line}`));
          httpGet();
        }
      };
      sock.on('data', onData);
      sock.once('close', () => { sock.off('data', onData); fail(new Error('代理关闭连接')); });
    };
  });
}
