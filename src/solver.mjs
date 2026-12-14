/**
 * 人机校验 watcher + reCAPTCHA solver（档内开窗自动生效）。
 *
 * attachSolver(port) 给已启动的浏览器挂一条独立 CDP socket，对档内
 * 所有 frame 做厂商识别 + reCAPTCHA 自动解：
 *
 *   探测：frame 层而非 target 层——reCAPTCHA 在 Google 自家页面里是
 *         同站进程内 iframe（不产生 iframe target，/json 看不到），
 *         只有 Page.getFrameTree + executionContextCreated 才全量覆盖。
 *   求值：进程内 frame → Runtime.evaluate{contextId}（page session）；
 *         OOPIF（跨站，如第三方页嵌 recaptcha/turnstile）→ target session。
 *   点击：元素在 frame 内 rect → 沿 iframe 元素链上溯累加成主页视口
 *         坐标 → Input.dispatchMouseEvent（真鼠标事件，坐标抖动）。
 *   解环：anchor 勾选 → bframe 九宫格整格截图喂 LLM → 格号点击 →
 *         动态格重问 / 静态格 verify → anchor aria-checked / bframe
 *         消失判过关。hcaptcha/turnstile v1 只 detect + 记日志。
 */

import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { browserWsUrl } from './cdp.mjs';
import { DATA_DIR, SOLVER_API } from './config.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const jitter = (n) => (Math.random() - 0.5) * 2 * n;

/** frame URL → 验证码厂商 + iframe 元素匹配碎片。 */
function _kind(url = '') {
  if (/recaptcha[^"']*anchor|recaptcha\/api2\/anchor|enterprise\/anchor/i.test(url)) {
    return { v: 'recaptcha', frag: 'anchor' };
  }
  if (/recaptcha[^"']*bframe|enterprise\/bframe/i.test(url)) {
    return { v: 'recaptcha', frag: 'bframe' };
  }
  if (/hcaptcha\.com/i.test(url)) return { v: 'hcaptcha', frag: 'hcaptcha' };
  if (/challenges\.cloudflare\.com|turnstile/i.test(url)) {
    return { v: 'turnstile', frag: 'cloudflare' };
  }
  return null;
}

/** bframe 九宫格状态（grid_llm.py 同款语义）。 */
const _GRID_STATE_JS = `(() => {
  const q = document.querySelector(
    '.rc-imageselect-instructions, .rc-imageselect-desc-wrapper');
  const tiles = document.querySelectorAll('.rc-imageselect-tile');
  const tbl = document.querySelector(
    '.rc-imageselect-table-33, .rc-imageselect-table-44');
  const dynamic = !!document.querySelector(
    '.rc-imageselect-dynamic-selected, .rc-imageselect-target[style*="opacity"]')
    || (document.querySelector('.rc-imageselect-instructions')
        ?.innerText || '').includes('click verify once');
  // 格数按 tile 实际数量开方：rc-imageselect-table-44 类名可能缺席/变体，
  // 报 n=3 给 4x4 会让 LLM 编号全错。
  const n = tiles.length
    ? Math.round(Math.sqrt(tiles.length))
    : (tbl ? (tbl.className.includes('44') ? 4 : 3) : 3);
  const tr = (el) => { if (!el) return null;
    const r = el.getBoundingClientRect();
    return { x: r.x, y: r.y, w: r.width, h: r.height }; };
  return {
    question: q ? q.innerText.slice(0, 250) : '',
    n, tile_count: tiles.length, dynamic,
    verify: !!document.querySelector('#recaptcha-verify-button'),
    table_rect: tr(document.querySelector('table, .rc-imageselect-target')),
  };
})()`;

const _RECT_JS = (sel) => `(() => {
  const el = document.querySelector(${JSON.stringify(sel)});
  if (!el) return null;
  const r = el.getBoundingClientRect();
  return { x: r.x, y: r.y, w: r.width, h: r.height };
})()`;

// tile 是 td，nth-of-type 在每行 tr 内单独计数（3 格/行）——
// 格号必须按 querySelectorAll 的全局下标取。
const _RECT_IDX_JS = (sel, idx) => `(() => {
  const el = document.querySelectorAll(${JSON.stringify(sel)})[${idx - 1}];
  if (!el) return null;
  const r = el.getBoundingClientRect();
  return { x: r.x, y: r.y, w: r.width, h: r.height };
})()`;

/**
 * 给已启动浏览器挂 solver 通道。
 * @param {number} port 调试端口
 * @param {object} [opts]
 * @param {object} [opts.llm] {base,key,model}
 * @param {Function} [opts.log]
 * @returns {Promise<{close:()=>void, status:object}>}
 */
export async function attachSolver(port, opts = {}) {
  const llm = opts.llm || {};
  const log = opts.log || ((m) => console.log(`[solver:${port}] ${m}`));
  const status = { state: 'idle', vendor: '', detail: '', at: 0 };
  const mark = (state, detail = '') => {
    status.state = state; status.detail = detail; status.at = Date.now();
    log(`${state}${detail ? ' ' + detail : ''}`);
    if (state === 'solved' || state === 'manual' || state === 'error') {
      recordResult(state, detail);
    }
  };

  const wsUrl = await browserWsUrl(port);
  if (!wsUrl) throw new Error('浏览器没有开放 CDP 端点');
  const ws = new WebSocket(wsUrl);
  await new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = () => reject(new Error('连不上 CDP'));
    setTimeout(() => reject(new Error('连 CDP 超时')), 3000);
  });

  let nextId = 1;
  const pending = new Map();
  const send = (method, params = {}, sessionId, tmo = 8000) => new Promise(
    (resolve, reject) => {
      const id = nextId++;
      const payload = { id, method, params };
      if (sessionId) payload.sessionId = sessionId;
      pending.set(id, { resolve, reject });
      ws.send(JSON.stringify(payload));
      setTimeout(() => {
        if (pending.has(id)) {
          pending.delete(id);
          reject(new Error(`${method} 超时`));
        }
      }, tmo);
    });

  const evalCtx = async (sessionId, expression, contextId) => {
    const params = { expression, returnByValue: true, awaitPromise: true };
    if (contextId) params.contextId = contextId;
    const r = await send('Runtime.evaluate', params, sessionId);
    return r?.result?.value;
  };

  // ——— 状态：page scope（frameTree + 执行上下文）与 OOPIF target ———
  const scopes = new Map();   // page sessionId → {frames:Map, ctxs:Map}
  const oopif = new Map();    // iframe sessionId → {targetId,url}
  let busy = false;
  let pendingAnchor = null;  // busy 时先挂起的 anchor，解环结束重放
  let stopped = false;
  let lastShot = '';          // gridShot 当轮落盘文件名（供 rounds.jsonl）
  const done = new Set();     // 已进解环的 frameId / 已记日志的厂商

  /** 终局留账：每题 solved/manual/error 写 results.jsonl 算通过率。 */
  const recordResult = (result, reason) => {
    if (process.env.CB_SOLVER_SHOTS !== '1') return;
    try {
      const dir = join(DATA_DIR, 'solver-shots');
      mkdirSync(dir, { recursive: true });
      appendFileSync(join(dir, 'results.jsonl'),
        JSON.stringify({ ts: Date.now(), result, reason }) + '\n');
    } catch { /* 记账不挡解环 */ }
  };

  /** 每轮判定留账：题目/格数/LLM选格/截图名，攒离线评估数据。 */
  const recordRound = (rec) => {
    if (process.env.CB_SOLVER_SHOTS !== '1') return;
    try {
      const dir = join(DATA_DIR, 'solver-shots');
      mkdirSync(dir, { recursive: true });
      appendFileSync(join(dir, 'rounds.jsonl'),
        JSON.stringify({ ts: Date.now(), ...rec }) + '\n');
    } catch { /* 记账不挡解环 */ }
  };

  const walkTree = (node, fn) => {
    if (!node) return;
    fn(node.frame);
    for (const c of node.childFrames || []) walkTree(c, fn);
  };

  const makeScope = async (sessionId) => {
    const scope = {
      sid: sessionId,
      frames: new Map(),  // frameId → {url, parentId}
      ctxs: new Map(),    // frameId → contextId（进程内 frame）
    };
    scopes.set(sessionId, scope);
    await send('Page.enable', {}, sessionId).catch(() => {});
    await send('Runtime.enable', {}, sessionId).catch(() => {});
    try {
      const { frameTree } = await send('Page.getFrameTree', {}, sessionId);
      walkTree(frameTree, (f) => {
        // el=iframe 元素 src（初始 url）：frame 导航换文档后 src 属性不变，
        // 元素匹配必须按它而不是当前 url。
        scope.frames.set(f.id, {
          url: f.url || '', parentId: f.parentId, el: f.url || '' });
      });
      for (const [fid, f] of scope.frames) onFrameUrl(fid, f.url);
    } catch { /* 页面可能正在跳 */ }
    return scope;
  };

  /** frameId → {scope,ctxId,oopifSid} 统一 frame 句柄。 */
  const frameHandle = (frameId) => {
    for (const [sid, sc] of scopes) {
      if (sc.frames.has(frameId)) {
        const oSid = [...oopif.entries()]
          .find(([, t]) => t.targetId === frameId)?.[0] || null;
        return {
          scope: sc, sid,
          ctxId: sc.ctxs.get(frameId) || null,
          oopifSid: oSid,
        };
      }
    }
    const o = [...oopif.entries()].find(([, t]) => t.targetId === frameId);
    if (o) {
      return { scope: null, sid: null, ctxId: null, oopifSid: o[0] };
    }
    return null;
  };

  /** 在 frame 里求值（进程内走 contextId，OOPIF 走其 session）。 */
  const evalInFrame = async (frameId, expression) => {
    const h = frameHandle(frameId);
    if (!h) throw new Error('frame gone');
    if (h.ctxId) return evalCtx(h.sid, expression, h.ctxId);
    if (h.oopifSid) return evalCtx(h.oopifSid, expression);
    // contextId 可能还没到（frameNavigated 先于 contextCreated）——等一拍再试
    await sleep(400);
    const h2 = frameHandle(frameId);
    if (h2?.ctxId) return evalCtx(h2.sid, expression, h2.ctxId);
    if (h2?.oopifSid) return evalCtx(h2.oopifSid, expression);
    throw new Error('frame 无可用执行上下文');
  };

  /** 逐 page scope 在主页 ctx 找可见 iframe 元素 rect。
   *  anchor/bframe 都是主页顶层 iframe——一跳到位，不依赖 parent 链。
   *  返回 {rect, sid}（sid=所在页 session，供 dispatchMouseEvent）。 */
  const iframeElInScopes = async (frag, url = '') => {
    for (const [sid, sc] of scopes) {
      const mainFid = [...sc.frames.entries()]
        .find(([, f]) => !f.parentId)?.[0];
      const cid = mainFid ? sc.ctxs.get(mainFid) : null;
      if (!cid) continue;
      try {
        const r = await evalCtx(sid, `(() => {
          const url = ${JSON.stringify(url)};
          const frag = ${JSON.stringify(frag)};
          const fs = [...document.querySelectorAll('iframe')];
          const match = (x) => x.src === url || (x.src||'').includes(frag);
          const vis = fs.filter((x) => {
            if (!match(x)) return false;
            const r = x.getBoundingClientRect();
            return r.width > 50 && r.height > 50
              && r.bottom > -50 && r.top < innerHeight + 50;
          });
          const f = vis.find((x) => x.src === url) || vis[0]
            || fs.find(match);
          if (!f) return null;
          const r = f.getBoundingClientRect();
          return { x: r.x, y: r.y, w: r.width, h: r.height };
        })()`, cid);
        if (r) return { rect: r, sid };
      } catch { /* 下一页再试 */ }
    }
    return null;
  };

  /** frame 里某 rect → 主页视口坐标（沿 iframe 元素链上溯累加）。 */
  const toPageRect = async (frameId, rect) => {
    let x = rect.x; let y = rect.y;
    let cur = frameId;
    for (let guard = 0; guard < 8; guard += 1) {
      const h = frameHandle(cur);
      const parentId = h?.scope?.frames.get(cur)?.parentId;
      if (!parentId) break; // cur 已到主 frame——坐标即页视口
      const fe = h.scope.frames.get(cur);
      const url = fe?.el || fe?.url || '';
      const frag = _kind(url)?.frag
        || (url.split('?')[0].split('/').pop() || 'iframe');
      let elRect = null;
      try {
        // 同名 iframe 可能有多枚（bframe 空壳 y=-9998 + 可见挑战弹窗）：
        // 先在可见的里找，再兜底任意匹配——坐标错一位整题白解。
        elRect = await evalInFrame(parentId, `(() => {
          const url = ${JSON.stringify(url)};
          const frag = ${JSON.stringify(frag)};
          const fs = [...document.querySelectorAll('iframe')];
          const match = (x) => x.src === url || (x.src||'').includes(frag);
          const vis = fs.filter((x) => {
            if (!match(x)) return false;
            const r = x.getBoundingClientRect();
            return r.width > 50 && r.height > 50
              && r.bottom > -50 && r.top < innerHeight + 50;
          });
          const f = vis.find((x) => x.src === url) || vis[0]
            || fs.find(match);
          if (!f) return null;
          const r = f.getBoundingClientRect();
          return { x: r.x, y: r.y, w: r.width, h: r.height };
        })()`);
      } catch { /* 父 ctx 不可用 */ }
      if (!elRect) break;
      x += elRect.x; y += elRect.y;
      cur = parentId;
    }
    return { x, y };
  };

  /** frame 内 selector 点击（坐标换算 + 真鼠标事件）。
   *  idx 给定时按 querySelectorAll 全局下标取（九宫格格号）。
   *  坐标：先试主页可见 iframe 元素（一跳），不行再走 parent 链。 */
  const clickInFrame = async (frameId, selector, idx = null) => {
    const er = await evalInFrame(frameId, idx == null
      ? _RECT_JS(selector) : _RECT_IDX_JS(selector, idx));
    if (!er || !er.w) return false;
    const h0 = frameHandle(frameId);
    const fe = h0?.scope?.frames.get(frameId);
    const src = fe?.el || fe?.url || '';
    const frag = _kind(src)?.frag
      || (src.split('?')[0].split('/').pop() || 'iframe');
    const cx = er.x + er.w / 2; const cy = er.y + er.h / 2;
    let p; let pageSid;
    const direct = await iframeElInScopes(frag, src);
    if (direct) {
      p = { x: direct.rect.x + cx, y: direct.rect.y + cy };
      pageSid = direct.sid;
    } else {
      p = await toPageRect(frameId, { x: cx, y: cy });
      pageSid = h0?.sid || [...scopes.keys()][0];
    }
    if (!pageSid) return false;
    const x = p.x + jitter(2); const y = p.y + jitter(2);
    // 弹窗被收回时坐标负到 -9999：离屏点击是无效事件还会暴露
    if (y < -400 || x < -400) {
      log(`click ${selector} 离屏 x=${x | 0} y=${y | 0} 拒发`);
      return false;
    }
    log(`click ${selector}${idx ? `#${idx}` : ''} `
      + `er=(${er.x | 0},${er.y | 0},${er.w | 0}x${er.h | 0}) `
      + `ifr=(${direct?.rect.x | 0},${direct?.rect.y | 0}) `
      + `page=(${x | 0},${y | 0})`);
    await send('Input.dispatchMouseEvent',
      { type: 'mouseMoved', x, y, buttons: 0 }, pageSid).catch(() => {});
    await sleep(30 + Math.random() * 60);
    await send('Input.dispatchMouseEvent', {
      type: 'mousePressed', x, y, button: 'left', buttons: 1,
      clickCount: 1,
    }, pageSid);
    await sleep(45 + Math.random() * 70);
    await send('Input.dispatchMouseEvent', {
      type: 'mouseReleased', x, y, button: 'left', buttons: 0,
      clickCount: 1,
    }, pageSid);
    return true;
  };

  /** bframe 九宫格截图：截可见挑战弹窗那枚 iframe 元素（和点击同一套
   *  坐标，已验证落格准确）；scale=1.5 放大分辨率喂视觉模型，兜底全屏。
   *  传 tableRect（frame 内坐标）时裁到表格区——cinlan-solver 本地管线
   *  按 rows×cols 等分切片，图必须精确对齐网格才判得准。 */
  const gridShot = async (frameId, tableRect = null) => {
    let clip = null;
    try {
      const h0 = frameHandle(frameId);
      const fe0 = h0?.scope?.frames.get(frameId);
      const url = fe0?.el || fe0?.url || '';
      const frag = _kind(url)?.frag || 'bframe';
      const direct = await iframeElInScopes(frag, url);
      if (direct?.rect?.w > 10) {
        clip = {
          x: direct.rect.x, y: direct.rect.y,
          width: direct.rect.w, height: direct.rect.h, scale: 1.5,
        };
        if (tableRect?.w > 10) {
          clip = {
            x: direct.rect.x + tableRect.x,
            y: direct.rect.y + tableRect.y,
            width: tableRect.w, height: tableRect.h, scale: 1.5,
          };
        }
      }
    } catch { /* 截全屏兜底 */ }
    const h = frameHandle(frameId);
    const pageSid = h?.sid || [...scopes.keys()][0];
    // ~300KB 的图会被上游静默丢弃（"no image attached"），控制到 ~100KB
    const params = { format: 'jpeg', quality: 65 };
    if (clip) params.clip = clip;
    const r = await send('Page.captureScreenshot', params, pageSid)
      .catch(() => null);
    lastShot = '';
    if (r?.data && process.env.CB_SOLVER_SHOTS === '1') {
      try {
        const dir = join(DATA_DIR, 'solver-shots');
        mkdirSync(dir, { recursive: true });
        lastShot = `${Date.now()}.jpg`;
        writeFileSync(
          join(dir, lastShot), Buffer.from(r.data, 'base64'));
      } catch { /* 落盘失败不挡解环 */ }
    }
    return r?.data || null;
  };

  /** cinlan-solver 服务 token：env 直配优先，其次 token 文件。 */
  const solverApiToken = () => {
    if (SOLVER_API.token) return SOLVER_API.token;
    if (SOLVER_API.tokenFile) {
      try { return readFileSync(SOLVER_API.tokenFile, 'utf8').trim(); }
      catch { return ''; }
    }
    return '';
  };

  /** 九宫格优先送 cinlan-solver 服务（本地 phash/kNN/YOLO 命中免 LLM，
   *  未命中走服务侧 LLM 且结果落学习库）。返回 1-based 格号数组；
   *  空数组=服务判定无匹配（有效答案）；null=桥不可用/失败，调用方
   *  回落直连 LLM。 */
  const solverApiPicks = async (pngB64, question, n) => {
    if (!SOLVER_API.base) return null;
    const token = solverApiToken();
    if (!token) { log('solver-api 无 token（CB_SOLVER_TOKEN/-_FILE），跳过'); return null; }
    const headers = {
      'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json',
    };
    try {
      const res = await fetch(`${SOLVER_API.base}/v1/solve`, {
        method: 'POST', headers,
        body: JSON.stringify({
          type: 'grid', images: [pngB64], prompt: question,
          grid: { rows: n, cols: n },
        }),
        signal: AbortSignal.timeout(10000),
      });
      const r = await res.json();
      const taskId = r?.taskId;
      if (!taskId) {
        log(`solver-api submit 失败: ${JSON.stringify(r).slice(0, 120)}`);
        return null;
      }
      for (let i = 0; i < 50; i += 1) {
        await sleep(1500);
        const rr = await (await fetch(
          `${SOLVER_API.base}/v1/result?id=${taskId}`,
          { headers, signal: AbortSignal.timeout(8000) })).json();
        if (rr?.status === 'ready') {
          // solution.cells 是 0-based，browser 点击层吃 1-based
          const cells = (rr.solution?.cells || [])
            .map((c) => c + 1).filter((c) => c >= 1 && c <= n * n);
          log(`solver-api(${rr.engine || '?'}) -> ${JSON.stringify(cells)}`);
          return cells;
        }
        if (rr?.errorId) {
          log(`solver-api 失败: ${(rr.errorDescription || '').slice(0, 100)}`);
          return null;
        }
      }
      log('solver-api 轮询超时，回落 LLM');
      return null;
    } catch (err) {
      log(`solver-api err: ${err.message}（回落 LLM）`);
      return null;
    }
  };

  const llmPicks = async (pngB64, question, n) => {
    if (!llm.key) return [];
    const body = JSON.stringify({
      model: llm.model || 'glm-5.3-flash',
      messages: [{ role: 'user', content: [
        { type: 'text', text:
          `This is a ${n}x${n} image grid. Question: ${question} `
          + `Cells are numbered 1 to ${n * n} left-to-right, top-to-bottom. `
          + 'Reply ONLY a JSON array of cell numbers that match, e.g. [1,4,7]. '
          + 'If none match, reply [].' },
        { type: 'image_url', image_url: {
          url: `data:image/jpeg;base64,${pngB64}` } },
      ] }],
      max_tokens: 1500,  // reasoning 模型会先吃思考预算，留足空间给答案
    });
    try {
      const res = await fetch(`${llm.base}/v1/chat/completions`, {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${llm.key}`,
          'Content-Type': 'application/json',
        },
        body,
        signal: AbortSignal.timeout(90000),
      });
      const r = await res.json();
      const text = r?.choices?.[0]?.message?.content || '';
      if (!text) {
        log(`llm 空回复 finish=${r?.choices?.[0]?.finish_reason} `
          + `err=${JSON.stringify(r?.error || null).slice(0, 120)}`);
      } else {
        log(`llm -> ${text.slice(0, 120)}`);
      }
      const m = /\[[\d,\s]*\]/.exec(text);
      if (!m) return [];
      return JSON.parse(m[0])
        .map((x) => parseInt(x, 10))
        .filter((i) => i >= 1 && i <= n * n);
    } catch (err) {
      log(`llm err: ${err.message}`);
      return [];
    }
  };

  const frameAlive = (frameId) => !!frameHandle(frameId);

  /** bframe 候选列表。reCAPTCHA 预建一个藏屏外的空壳 iframe，
   *  真挑战弹出时是另一枚可见 iframe——必须逐个查题面择优。 */
  const bframeCandidates = () => {
    const ids = [];
    for (const sc of scopes.values()) {
      for (const [fid, f] of sc.frames) {
        // el=元素 src（挑战加载后 frame.url 跳 payload 也能认）
        if (_kind(f.el || f.url)?.frag === 'bframe') ids.push(fid);
      }
    }
    for (const [sid, t] of oopif) {
      if (_kind(t.url)?.frag === 'bframe') ids.push(t.targetId || sid);
    }
    return ids;
  };

  /** 只返回有题面内容的 bframe；全是空壳（预建藏屏 iframe）返回 null。
   *  等待循环靠 null 才知道挑战还没弹——返回空壳会让 anchor 重试
   *  逻辑永远走不到。 */
  const _bframeErrLogged = new Set();
  const populatedBframe = async () => {
    const ids = bframeCandidates();
    for (const fid of ids) {
      // 尸体 frame（ctx 已销毁/还没到）直接跳过——eval 只会扔错
      const h = frameHandle(fid);
      if (!h || (!h.ctxId && !h.oopifSid)) continue;
      try {
        const n = await evalInFrame(fid,
          'document.querySelectorAll(".rc-imageselect-tile").length'
          + ' + (document.body?.innerText || "").length');
        if (n > 0) return fid;
      } catch (e) {
        if (!_bframeErrLogged.has(fid)) {
          _bframeErrLogged.add(fid);
          log(`bframe ${fid.slice(0, 8)} eval 挂: ${e.message}`);
        }
      }
    }
    return null;
  };

  const anchorChecked = async () => {
    for (const sc of scopes.values()) {
      for (const [fid, f] of sc.frames) {
        if (_kind(f.url)?.frag !== 'anchor') continue;
        try {
          if (await evalInFrame(fid,
            '!!document.querySelector("#recaptcha-anchor[aria-checked=\'true\']")')) {
            return true;
          }
        } catch { /* frame 没了 */ }
      }
    }
    return false;
  };

  /** 主解环：anchor 勾选 → bframe 九宫格 LLM 解 → verify。 */
  const solveRecaptcha = async (anchorFid) => {
    if (busy) return;
    busy = true;
    try {
      mark('solving', 'recaptcha');
      await sleep(900 + Math.random() * 800);
      const clicked = await clickInFrame(
        anchorFid, '#recaptcha-anchor, .recaptcha-checkbox-border');
      log(`anchor click=${clicked}`);
      // 等 bframe 题面（也可能 score 直接过——anchor 变 checked）。
      // 点击可能落在 widget 监听器绑定前：超期没出题就补点，最多 3 次。
      let bfId = null;
      for (let i = 0; i < 4 && !bfId; i += 1) {
        if (i > 0) {
          log(`anchor 重试 #${i}`);
          await clickInFrame(
            anchorFid, '#recaptcha-anchor, .recaptcha-checkbox-border');
        }
        for (let w = 0; w < 10 && !bfId; w += 1) {
          await sleep(600);
          if (await anchorChecked()) {
            mark('solved', 'score 直接过'); return;
          }
          bfId = await populatedBframe();
        }
      }
      if (!bfId) { mark('manual', 'anchor 点了但 bframe 没起'); return; }

      // bfId 元素 src/frag——每轮先查弹窗是否被藏屏（y<-500 = 挑战已关，
      // 藏在 -9999 的旧 DOM 里 gs 照样读出 9 格，是死题不能解）
      const bfe = frameHandle(bfId)?.scope?.frames.get(bfId);
      const bsrc = bfe?.el || bfe?.url || '';
      const bfrag = _kind(bsrc)?.frag || 'bframe';

      // 挑战灌进 bframe 有秒级延迟：空题面轮次单独计，不占 8 轮解题预算
      let emptyRounds = 0;
      for (let rd = 0; rd < 8 && frameAlive(bfId) && emptyRounds < 15;) {
        const vis = await iframeElInScopes(bfrag, bsrc);
        if (vis && vis.rect.y < -500) {
          if (await anchorChecked()) {
            mark('solved', '弹窗收=题过');
          } else {
            mark('manual', '弹窗收=挑战关');
          }
          return;
        }
        let gs;
        try { gs = await evalInFrame(bfId, _GRID_STATE_JS); }
        catch { mark('solved', 'bframe 挂了=题过'); return; }
        if (!gs || !gs.tile_count) {
          emptyRounds += 1;
          let diag = '';
          try {
            diag = await evalInFrame(bfId,
              'document.readyState + " " + (document.body?.innerText||"").slice(0,120)');
          } catch { /* ctx 没了 */ }
          log(`grid empty${emptyRounds} gs=${JSON.stringify(gs)?.slice(0, 120)}`
            + ` | ${diag}`);
          if (gs?.verify) {
            await clickInFrame(bfId, '#recaptcha-verify-button');
            await sleep(2500);
          } else {
            // 题面可能换到别的 bframe iframe 上了：顺手重挑
            const nbf = await populatedBframe();
            if (nbf && nbf !== bfId) { bfId = nbf; continue; }
            await sleep(1200);
          }
          continue;
        }
        emptyRounds = 0;
        rd += 1;
        log(`grid rd${rd} q=${JSON.stringify(gs.question.slice(0, 60))} `
          + `n=${gs.n} tiles=${gs.tile_count} dyn=${gs.dynamic}`);
        const png = await gridShot(bfId, gs.table_rect);
        let idx = [];
        if (png) {
          idx = await solverApiPicks(png, gs.question, gs.n)
            ?? await llmPicks(png, gs.question, gs.n);
        }
        log(`picks: ${JSON.stringify(idx)}`);
        recordRound({
          q: gs.question, n: gs.n, tiles: gs.tile_count,
          picks: idx, shot: lastShot || null,
        });

        if (!idx.length) {
          await clickInFrame(bfId, '#recaptcha-verify-button');
          await sleep(2500);
          if (!frameAlive(bfId)) { mark('solved', 'verify 后题消'); return; }
          const nbf = await populatedBframe();
          if (nbf) bfId = nbf;
          continue;
        }

        let n2 = 0;
        for (const i of idx) {
          if (await clickInFrame(
            bfId, '.rc-imageselect-tile', i)) n2 += 1;
          await sleep(350 + Math.random() * 550);
        }
        log(`clicked ${n2} tiles`);

        if (gs.dynamic) { await sleep(1800); continue; }
        // 中途被切语音/换题就没图格可提交——跳过 verify 让 emptyRounds 判兜底
        const stillGrid = await evalInFrame(bfId,
          'document.querySelectorAll(".rc-imageselect-tile").length > 0')
          .catch(() => false);
        if (!stillGrid) {
          log('图格消失(切语音/换题)，跳过 verify');
          continue;
        }
        await sleep(600);
        await clickInFrame(bfId, '#recaptcha-verify-button');
        await sleep(2500);
        if (!frameAlive(bfId)) { mark('solved', 'verify 后题消'); return; }
        // verify 可能换出新 iframe：重挑 bframe
        const nbf = await populatedBframe();
        if (nbf) bfId = nbf;
      }
      mark(frameAlive(bfId) ? 'manual' : 'solved', '九宫格收尾');
    } catch (err) {
      // frame/ctx 销毁多发生在题关掉瞬间：过了 checked 就是 solved，
      // 不然才是真 error。
      try {
        if (await anchorChecked()) {
          mark('solved', 'ctx 销毁=题关');
        } else {
          mark('error', err.message);
        }
      } catch { mark('error', err.message); }
    } finally {
      busy = false;
      // 上个解环期间来过的 anchor 重放进解——不丢题
      if (pendingAnchor) {
        const p = pendingAnchor;
        pendingAnchor = null;
        onFrameUrl(p.frameId, p.url);
      }
    }
  };

  /** frame URL 进解环/记日志（frameTree 与 OOPIF 两条探测共用）。 */
  const onFrameUrl = (frameId, url) => {
    const k = _kind(url || '');
    if (!k || done.has(frameId)) return;
    if (k.frag === 'anchor') {
      if (busy) { pendingAnchor = { frameId, url }; return; }
      done.add(frameId);
      status.vendor = 'recaptcha';
      log(`anchor fid=${frameId.slice(0, 8)} 进解环`);
      solveRecaptcha(frameId).catch(() => {});
      return;
    }
    if (k.frag === 'bframe') return; // bframe 由 anchor 流程内等
    if (!done.has(`v:${frameId}`)) {
      done.add(`v:${frameId}`);
      status.vendor = k.v;
      log(`detected ${k.v}（v1 只记录不自动解）`);
    }
  };

  ws.onmessage = (event) => {
    let msg;
    try { msg = JSON.parse(event.data); } catch { return; }
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) reject(new Error(msg.error.message));
      else resolve(msg.result);
      return;
    }
    const sid = msg.sessionId;
    const sc = sid ? scopes.get(sid) : null;

    if (msg.method === 'Target.attachedToTarget') {
      const { sessionId: s2, targetInfo } = msg.params;
      if (targetInfo.type === 'page') {
        makeScope(s2).catch(() => {});
      } else if (targetInfo.type === 'iframe') {
        oopif.set(s2, {
          targetId: targetInfo.targetId, url: targetInfo.url || '' });
        onFrameUrl(targetInfo.targetId, targetInfo.url);
      }
      return;
    }
    if (msg.method === 'Target.targetInfoChanged') {
      const t = msg.params?.targetInfo;
      if (!t) return;
      for (const [, v] of oopif) {
        if (v.targetId === t.targetId) { v.url = t.url || v.url; break; }
      }
      onFrameUrl(t.targetId, t.url);
      return;
    }
    if (msg.method === 'Target.detachedFromTarget') {
      scopes.delete(msg.params?.sessionId);
      oopif.delete(msg.params?.sessionId);
      return;
    }
    if (!sc) return;
    if (msg.method === 'Page.frameNavigated') {
      const f = msg.params?.frame;
      if (f) {
        const prev = sc.frames.get(f.id);
        sc.frames.set(f.id, {
          url: f.url || '', parentId: f.parentFrameId,
          el: prev?.el || f.url || '',
        });
        onFrameUrl(f.id, f.url);
      }
      return;
    }
    if (msg.method === 'Page.frameDetached') {
      sc.frames.delete(msg.params?.frameId);
      sc.ctxs.delete(msg.params?.frameId);
      return;
    }
    if (msg.method === 'Runtime.executionContextCreated') {
      const c = msg.params?.context;
      const fid = c?.auxData?.frameId;
      if (fid) {
        sc.ctxs.set(fid, c.id);
        onFrameUrl(fid, sc.frames.get(fid)?.url || '');
      }
      return;
    }
    if (msg.method === 'Runtime.executionContextDestroyed') {
      const cid = msg.params?.executionContextId;
      for (const [fid, id] of sc.ctxs) {
        if (id === cid) { sc.ctxs.delete(fid); break; }
      }
      return;
    }
    if (msg.method === 'Runtime.executionContextsCleared') {
      sc.ctxs.clear();
    }
  };

  await send('Target.setAutoAttach', {
    autoAttach: true, waitForDebuggerOnStart: false, flatten: true,
  });

  // 兜底扫描：老 iframe target / url 换掉的每 1.5s 补一遍
  const sweep = setInterval(async () => {
    if (stopped) return;
    try {
      const { targetInfos } = await send('Target.getTargets');
      for (const t of targetInfos || []) {
        if (t.type === 'iframe'
            && ![...oopif.values()].some((v) => v.targetId === t.targetId)) {
          try {
            const a = await send('Target.attachToTarget', {
              targetId: t.targetId, flatten: true });
            oopif.set(a.sessionId, {
              targetId: t.targetId, url: t.url || '' });
            onFrameUrl(t.targetId, t.url);
          } catch { /* auto-attach 已接管 */ }
        }
      }
    } catch { /* 浏览器死了 */ }
  }, 1500);

  // 首次全量：已开的窗里老 page/iframe 也要覆盖
  try {
    const { targetInfos } = await send('Target.getTargets');
    for (const t of targetInfos || []) {
      if (t.type !== 'page' && t.type !== 'iframe') continue;
      try {
        const a = await send('Target.attachToTarget', {
          targetId: t.targetId, flatten: true });
        if (t.type === 'page') await makeScope(a.sessionId);
        else {
          oopif.set(a.sessionId, {
            targetId: t.targetId, url: t.url || '' });
          onFrameUrl(t.targetId, t.url);
        }
      } catch { /* auto-attach 已接管 */ }
    }
  } catch { /* ignore */ }

  return {
    status,
    close: () => {
      stopped = true;
      clearInterval(sweep);
      try { ws.close(); } catch { /* 已断 */ }
    },
  };
}
