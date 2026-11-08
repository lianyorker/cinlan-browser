/**
 * HTTP 服务：REST API。
 *
 * 零依赖，只用 node 标准库。没有管理界面——所有操作都走 /api/*，
 * 由 AI agent 或其他调用方直接调用。
 */
import { createServer } from 'node:http';

import { DEFAULT_HOST, DEFAULT_PORT } from './config.mjs';
import * as api from './api.mjs';

/**
 * 读请求体并解析 JSON。
 * @param {import('node:http').IncomingMessage} req
 * @returns {Promise<object>}
 */
function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > 4 * 1024 * 1024) {
        reject(new Error('请求体过大'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(new Error('请求体不是合法 JSON'));
      }
    });
    req.on('error', reject);
  });
}

/**
 * 统一响应格式：{ code, msg, data }。
 * code 为 0 表示成功，非 0 表示失败——沿用调用方已经习惯的形状。
 *
 * @param {import('node:http').ServerResponse} res
 * @param {number} status HTTP 状态码
 * @param {number} code 业务码
 * @param {string} msg 说明
 * @param {any} data 数据
 */
function send(res, status, code, msg, data) {
  const body = JSON.stringify({ code, msg, data: data ?? null });
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': '*',
    'Access-Control-Allow-Methods': 'GET,POST,PUT,DELETE,OPTIONS',
  });
  res.end(body);
}

/** 成功响应。 */
const ok = (res, data, msg = 'success') => send(res, 200, 0, msg, data);

/** 失败响应。 */
const fail = (res, msg, status = 400) => send(res, status, 1, msg, null);

/**
 * 创建并启动 HTTP 服务。
 * @param {object} [options]
 * @param {number} [options.port]
 * @param {string} [options.host]
 * @returns {Promise<{server:import('node:http').Server, port:number, host:string}>}
 */
export async function startServer(options = {}) {
  const port = options.port ?? DEFAULT_PORT;
  const host = options.host ?? DEFAULT_HOST;

  const server = createServer(async (req, res) => {
    const url = new URL(req.url, `http://${req.headers.host || '127.0.0.1'}`);
    const path = url.pathname;

    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Headers': '*',
        'Access-Control-Allow-Methods': 'GET,POST,PUT,DELETE,OPTIONS',
      });
      return res.end();
    }

    try {
      // ---- 健康检查 ----
      if (path === '/api/health') {
        return ok(res, { status: 'ok', version: '1.0.0' });
      }

      // ---- profile 列表 / 新建 ----
      if (path === '/api/profiles' && req.method === 'GET') {
        return ok(res, await api.listProfiles());
      }
      if (path === '/api/profiles' && req.method === 'POST') {
        return ok(res, await api.createProfile(await readBody(req)));
      }

      // ---- 批量操作（必须排在 /api/profiles/:id 之前）----
      if (path === '/api/profiles/start' && req.method === 'POST') {
        const body = await readBody(req);
        // delay: 逐个起窗之间的间隔毫秒数，弱服务器防挤死
        return ok(res, await api.startMany(body.ids || [], body.overrides || {}, { delay: body.delay }));
      }
      if (path === '/api/profiles/stop' && req.method === 'POST') {
        const body = await readBody(req);
        return ok(res, await api.stopMany(body.ids || []));
      }

      // ---- 单个 profile ----
      const one = /^\/api\/profiles\/([^/]+)$/.exec(path);
      if (one) {
        const id = decodeURIComponent(one[1]);
        if (req.method === 'GET') return ok(res, await api.getProfile(id));
        if (req.method === 'PUT' || req.method === 'PATCH') {
          return ok(res, await api.updateProfile(id, await readBody(req)));
        }
        if (req.method === 'DELETE') {
          const keepData = url.searchParams.get('keepData') === '1';
          return ok(res, await api.deleteProfile(id, keepData));
        }
      }

      // ---- 启动 / 关闭 / 重启 / 换指纹 ----
      const action = /^\/api\/profiles\/([^/]+)\/(start|stop|restart|newseed|clone)$/.exec(path);
      if (action && req.method === 'POST') {
        const id = decodeURIComponent(action[1]);
        const body = await readBody(req);
        if (action[2] === 'start') return ok(res, await api.startProfile(id, body));
        if (action[2] === 'stop') return ok(res, await api.stopProfile(id));
        if (action[2] === 'restart') {
          await api.stopProfile(id).catch(() => { /* 本来就没开 */ });
          return ok(res, await api.startProfile(id, body));
        }
        if (action[2] === 'newseed') {
          return ok(res, await api.updateProfile(id, { seed: api.newSeed() }));
        }
        if (action[2] === 'clone') {
          return ok(res, await api.cloneProfile(id, body));
        }
      }

      return fail(res, `没有这个接口: ${req.method} ${path}`, 404);
    } catch (err) {
      return fail(res, err?.message || String(err), 400);
    }
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, resolve);
  });

  return { server, port, host };
}
