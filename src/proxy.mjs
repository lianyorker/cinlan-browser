/**
 * 代理认证中继。
 *
 * Chromium 的 --proxy-server 不接受 userinfo（`socks5://user:pass@host:port`
 * 里的用户名密码会被丢掉），所以带认证的代理必须在本机垫一层无鉴权中继：
 * 浏览器连本地，本地替它向上游完成认证，之后双向转发。
 */
import net from 'node:net';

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
      const upstream = net.connect(up.port, up.host, () => {
        upstream.on('error', () => { client.destroy(); upstream.destroy(); });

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

    const upstream = net.connect(up.port, up.host, () => {
      upstream.on('error', () => { client.destroy(); upstream.destroy(); });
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
