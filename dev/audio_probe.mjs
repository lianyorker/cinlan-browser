// 语音挑战切换探针：在 bframe ctx 里点 .rc-button-audio，验证 solver 兜底路径。
// 用法：node dev/audio_probe.mjs <cdpPort>   （挑战已打开时执行）
const port = Number(process.argv[2] || 9301);

const pages = await fetch(`http://127.0.0.1:${port}/json`).then((r) => r.json());
const page = pages.find((p) => p.type === 'page');
if (!page) { console.log('no page'); process.exit(1); }

const ws = new WebSocket(page.webSocketDebuggerUrl);
let id = 0;
const pend = new Map();
const send = (m, p = {}) => new Promise((res, rej) => {
  const i = ++id; pend.set(i, { res, rej });
  ws.send(JSON.stringify({ id: i, method: m, params: p }));
});
const ctxs = new Map();

ws.onmessage = (ev) => {
  const m = JSON.parse(ev.data);
  if (m.id && pend.has(m.id)) {
    const { res, rej } = pend.get(m.id); pend.delete(m.id);
    m.error ? rej(new Error(m.error.message)) : res(m.result);
    return;
  }
  if (m.method === 'Runtime.executionContextCreated') {
    const c = m.params?.context;
    if (c?.auxData?.frameId) ctxs.set(c.auxData.frameId, c.id);
  }
};

await new Promise((res) => { ws.onopen = res; });
await send('Page.enable'); await send('Runtime.enable');
await new Promise((r) => setTimeout(r, 800)); // 收存量 ctx

const t0 = Date.now();
let clicked = false;
while (Date.now() - t0 < 90000 && !clicked) {
  const { frameTree } = await send('Page.getFrameTree');
  const bframes = [];
  const walk = (n) => { for (const c of n.childFrames || []) { if (/bframe/i.test(c.frame?.url || '')) bframes.push(c.frame); walk(c); } };
  walk(frameTree);
  for (const f of bframes) {
    const cid = ctxs.get(f.id);
    if (!cid) continue;
    const r = await send('Runtime.evaluate', {
      contextId: cid, returnByValue: true,
      expression: `(() => {
        const b = document.querySelector('.rc-button-audio');
        const tiles = document.querySelectorAll('.rc-imageselect-tile').length;
        if (b && tiles) { b.click(); return 'audio-clicked tiles=' + tiles; }
        return 'tiles=' + tiles;
      })()`,
    }).catch(() => null);
    const v = String(r?.result?.value || '');
    if (v.startsWith('audio-clicked')) { console.log(f.id.slice(0, 8), v); clicked = true; break; }
  }
  if (!clicked) await new Promise((r) => setTimeout(r, 1500));
}
console.log(clicked ? 'OK audio switched' : 'timeout: no live challenge');
process.exit(0);
