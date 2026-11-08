#!/usr/bin/env node
/**
 * MCP server（stdio）。
 *
 * 让 AI agent 直接管理浏览器窗口：列出、创建、启动、关闭、删除。
 * 用 JSON-RPC 2.0 over stdio，不依赖任何 npm 包。
 *
 * 协议版本 2024-11-05。
 */
import { createInterface } from 'node:readline';

import * as api from './api.mjs';

const PROTOCOL_VERSION = '2024-11-05';

/** 工具清单。 */
const TOOLS = [
  {
    name: 'list_windows',
    description: '列出所有指纹浏览器窗口，包含是否运行中、CDP 端口、代理、时区等信息。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'create_window',
    description: '创建一个新的指纹浏览器窗口。每个窗口有独立的指纹（由 seed 派生）、Cookie 和代理。',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: '窗口名称' },
        proxy: {
          type: 'string',
          description: '代理地址，如 socks5://user:pass@host:port 或 http://host:port。留空为直连。',
        },
        seed: { type: 'number', description: '指纹种子（32 位正整数）。留空自动生成。' },
        platform: { type: 'string', enum: ['windows', 'linux', 'macos'], description: '对外报告的操作系统' },
        lang: { type: 'string', description: '浏览器语言，如 en-US。留空跟随系统。' },
        timezone: { type: 'string', description: '时区，如 America/New_York。留空跟随系统。' },
        geolocation: {
          type: 'object',
          description: '地理位置坐标',
          properties: {
            latitude: { type: 'number' },
            longitude: { type: 'number' },
          },
        },
        startUrls: {
          type: 'array',
          items: { type: 'string' },
          description: '启动时打开的网址',
        },
        headless: { type: 'boolean', description: '是否无头运行，默认 false' },
        windowSize: {
          type: 'object',
          properties: { width: { type: 'number' }, height: { type: 'number' } },
          description: '窗口尺寸',
        },
        note: { type: 'string', description: '备注' },
      },
      required: ['name'],
    },
  },
  {
    name: 'start_window',
    description: '启动指定窗口。返回 pid 和 CDP 端口，可以用 Playwright/Puppeteer 通过 CDP 接管。',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: '窗口 id' },
        headless: { type: 'boolean', description: '本次启动是否无头（不传沿用窗口配置）' },
      },
      required: ['id'],
    },
  },
  {
    name: 'stop_window',
    description: '关闭指定窗口。会先让浏览器自己正常退出，超时才强制结束。',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string', description: '窗口 id' } },
      required: ['id'],
    },
  },
  {
    name: 'delete_window',
    description: '删除窗口及其全部数据（Cookie、缓存、指纹配置）。不可恢复。',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: '窗口 id' },
        keepData: { type: 'boolean', description: '只删台账，保留数据目录' },
      },
      required: ['id'],
    },
  },
  {
    name: 'update_window',
    description: '修改窗口配置。改完需要重新启动窗口才生效。',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        name: { type: 'string' },
        proxy: { type: 'string' },
        seed: { type: 'number' },
        lang: { type: 'string' },
        timezone: { type: 'string' },
        headless: { type: 'boolean' },
        note: { type: 'string' },
      },
      required: ['id'],
    },
  },
  {
    name: 'new_seed',
    description: '给窗口换一套全新的指纹种子。下次启动生效。',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string' } },
      required: ['id'],
    },
  },
];

/**
 * 执行一个工具调用。
 * @param {string} name 工具名
 * @param {object} args 参数
 * @returns {Promise<any>} 结果
 */
async function callTool(name, args) {
  switch (name) {
    case 'list_windows':
      return api.listProfiles();
    case 'create_window':
      return api.createProfile(args);
    case 'start_window':
      return api.startProfile(args.id, { headless: args.headless });
    case 'stop_window':
      return api.stopProfile(args.id);
    case 'delete_window':
      return api.deleteProfile(args.id, Boolean(args.keepData));
    case 'update_window': {
      const { id, ...patch } = args;
      return api.updateProfile(id, patch);
    }
    case 'new_seed':
      return api.updateProfile(args.id, { seed: api.newSeed() });
    default:
      throw new Error(`没有这个工具: ${name}`);
  }
}

/**
 * 处理一条 JSON-RPC 消息。
 * @param {object} msg
 * @returns {Promise<object|null>} 响应，通知类消息返回 null
 */
async function handle(msg) {
  const { id, method, params } = msg;

  if (method === 'initialize') {
    return {
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: { name: 'cinlan-browser', version: '1.0.0' },
      },
    };
  }

  if (method === 'notifications/initialized') return null;

  if (method === 'tools/list') {
    return { jsonrpc: '2.0', id, result: { tools: TOOLS } };
  }

  if (method === 'tools/call') {
    const name = params?.name;
    const args = params?.arguments || {};
    try {
      const result = await callTool(name, args);
      return {
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
        },
      };
    } catch (err) {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: `错误: ${err.message}` }],
          isError: true,
        },
      };
    }
  }

  if (id !== undefined) {
    return {
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `不支持的方法: ${method}` },
    };
  }
  return null;
}

/**
 * 启动 MCP stdio 服务，阻塞直到 stdin 关闭。
 * @returns {Promise<void>}
 */
export async function runMcpServer() {
  const rl = createInterface({ input: process.stdin, terminal: false });

  rl.on('line', async (line) => {
    const text = line.trim();
    if (!text) return;
    let msg;
    try {
      msg = JSON.parse(text);
    } catch {
      process.stdout.write(`${JSON.stringify({
        jsonrpc: '2.0', id: null,
        error: { code: -32700, message: 'JSON 解析失败' },
      })}\n`);
      return;
    }
    try {
      const reply = await handle(msg);
      if (reply) process.stdout.write(`${JSON.stringify(reply)}\n`);
    } catch (err) {
      if (msg.id !== undefined) {
        process.stdout.write(`${JSON.stringify({
          jsonrpc: '2.0', id: msg.id,
          error: { code: -32603, message: err.message },
        })}\n`);
      }
    }
  });

  await new Promise((resolve) => rl.once('close', resolve));
}
