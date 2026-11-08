#!/usr/bin/env node
/**
 * 入口：起 HTTP API 服务。没有管理界面，所有操作走 /api/* 或 MCP，
 * 由 AI agent 或其他调用方直接调用。
 *
 * 用法：
 *   node src/main.mjs                 默认 127.0.0.1:9410
 *   node src/main.mjs --port 9500
 *   node src/main.mjs --mcp           以 MCP stdio 服务方式运行
 *   node src/main.mjs --roxy          同时开 Roxy 兼容层（9411）
 */
import { DEFAULT_HOST, DEFAULT_PORT, ROXY_PORT } from './config.mjs';
import { closeAllRelays, reconcile } from './api.mjs';
import { startServer } from './server.mjs';

/**
 * 解析命令行参数。
 * @param {string[]} argv
 * @returns {{port:number, host:string, mcp:boolean, roxy:boolean, roxyPort:number, token:string|undefined}}
 */
function parseArgs(argv) {
  const out = {
    port: DEFAULT_PORT,
    host: DEFAULT_HOST,
    mcp: false,
    roxy: false,
    roxyPort: ROXY_PORT,
    token: undefined,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--port' || a === '-p') out.port = Number(argv[++i]) || out.port;
    else if (a === '--host') out.host = argv[++i] || out.host;
    else if (a === '--mcp') out.mcp = true;
    else if (a === '--roxy') out.roxy = true;
    else if (a === '--roxy-port') out.roxyPort = Number(argv[++i]) || out.roxyPort;
    else if (a === '--token') out.token = argv[++i];
    else if (a === '--help' || a === '-h') {
      console.log([
        'cinlan-browser',
        '',
        '  node src/main.mjs [选项]',
        '',
        '  --port    API 端口，默认 9410',
        '  --host    监听地址，默认 127.0.0.1（只本机）',
        '  --mcp     以 MCP stdio 服务方式运行（给 AI agent 用）',
        '  --roxy    同时启动 Roxy 兼容层，默认端口 9411',
        '  --roxy-port  Roxy 兼容层端口',
        '  --token   Roxy 兼容层强制校验的 token（默认接受任意值）',
      ].join('\n'));
      process.exit(0);
    }
  }
  return out;
}

const opts = parseArgs(process.argv.slice(2));

if (opts.mcp) {
  const { runMcpServer } = await import('./mcp.mjs');
  await runMcpServer();
} else {
  const cleaned = await reconcile();
  const { port, host } = await startServer({ port: opts.port, host: opts.host });
  const url = `http://${host === '0.0.0.0' ? '127.0.0.1' : host}:${port}/`;

  console.log(`cinlan-browser 已启动: ${url}`);
  console.log(`  API   ${url}api/profiles`);
  console.log(`  MCP   node src/main.mjs --mcp`);
  console.log('  没有管理界面，所有操作走 API 或 MCP');
  if (cleaned) console.log(`  已清理 ${cleaned} 条失效的进程记录`);

  if (opts.roxy) {
    const { startRoxy } = await import('./roxy.mjs');
    const { port: roxyPort } = await startRoxy({ port: opts.roxyPort, token: opts.token });
    console.log(`  Roxy 兼容层 http://127.0.0.1:${roxyPort}  ${opts.token ? '(强制 token)' : '(接受任意 token)'}`);
  }

  const bye = () => {
    closeAllRelays();
    process.exit(0);
  };
  process.on('SIGINT', bye);
  process.on('SIGTERM', bye);
}
