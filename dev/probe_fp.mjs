/**
 * 指纹验证探针（开发用）：对指定 CDP 端口做一次全面读回。
 * 用法：node dev/probe_fp.mjs <port>
 *
 * 覆盖验收清单：
 *  1. webrtc=proxy 的 ICE 候选（mDNS host + srflx 出口 IP / mDNS-only 回退）
 *  2. WebGL masked/unmasked 双串（SwiftShader/llvmpipe 漏不漏）
 *  3. 平台四元一致（UA / userAgentData.platform / navigator.platform / oscpu）
 *  4. canvas 哈希 + audio 哈希（跨 open 幂等比对用）
 *  5. __cb_human 工具面
 */
import { evaluateInPage } from '../src/cdp.mjs';

const port = Number(process.argv[2]);
if (!port) { console.error('usage: node dev/probe_fp.mjs <port>'); process.exit(1); }

const r = await evaluateInPage(port, `(async () => {
  const out = {};
  // ———— 1. WebRTC 候选：onicecandidate + addEventListener + SDP 三读法 ————
  out.rtc = await (async () => {
    try {
      const pc = new RTCPeerConnection({ iceServers: [{ urls: 'stun:stun.l.google.com:19302' }] });
      pc.createDataChannel('t');
      const got = { prop: [], listen: [] };
      pc.onicecandidate = (e) => got.prop.push(e.candidate ? e.candidate.candidate : null);
      pc.addEventListener('icecandidate', (e) => got.listen.push(e.candidate ? e.candidate.candidate : null));
      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      await new Promise((r2) => setTimeout(r2, 1200));
      const stats = [];
      try {
        const rep = await pc.getStats();
        rep.forEach((v) => { if (v.type && v.type.includes('candidate')) stats.push(v); });
      } catch (e) { stats.push({ err: String(e) }); }
      pc.close();
      return {
        onicecandidate: got.prop,
        listener: got.listen,
        localSdpCandidates: (pc.localDescription && pc.localDescription.sdp || offer.sdp)
          .split(/\\r?\\n/).filter((l) => l.startsWith('a=candidate')).slice(0, 4),
        stats,
        ctorMasked: String(RTCPeerConnection).includes('[native code]'),
        instanceofOk: (new RTCPeerConnection()) instanceof RTCPeerConnection,
      };
    } catch (e) { return { error: String(e) }; }
  })();
  // ———— 2. WebGL ————
  try {
    const cv = document.createElement('canvas');
    const gl = cv.getContext('webgl');
    const ext = gl && gl.getExtension('WEBGL_debug_renderer_info');
    out.gl = ext ? {
      vendor: gl.getParameter(ext.UNMASKED_VENDOR_WEBGL),
      renderer: gl.getParameter(ext.UNMASKED_RENDERER_WEBGL),
      directRenderer: gl.getParameter(0x9246),
      masked: [gl.getParameter(0x1F00), gl.getParameter(0x1F01)],
    } : { masked: gl ? [gl.getParameter(0x1F00), gl.getParameter(0x1F01)] : null };
    const gl2 = document.createElement('canvas').getContext('webgl2');
    const ext2 = gl2 && gl2.getExtension('WEBGL_debug_renderer_info');
    out.gl2 = ext2 ? gl2.getParameter(ext2.UNMASKED_RENDERER_WEBGL) : null;
  } catch (e) { out.glErr = String(e); }
  // ———— 3. 平台一致性 ————
  out.nav = {
    ua: navigator.userAgent,
    platform: navigator.platform,
    oscpu: navigator.oscpu || null,
    uad: navigator.userAgentData ? {
      platform: navigator.userAgentData.platform,
      brands: navigator.userAgentData.brands,
    } : null,
    webdriver: navigator.webdriver,
    cores: navigator.hardwareConcurrency,
    mem: navigator.deviceMemory,
    lang: navigator.language,
    tz: Intl.DateTimeFormat().resolvedOptions().timeZone,
  };
  // ———— 4. canvas / audio 哈希 ————
  try {
    const cv = document.createElement('canvas'); cv.width = 240; cv.height = 60;
    const c2 = cv.getContext('2d');
    c2.fillStyle = '#f0f0f0'; c2.fillRect(0, 0, 240, 60);
    c2.fillStyle = '#123456'; c2.font = '16px Arial';
    c2.fillText('cinlan-fp-check<canvas> 0123', 8, 30);
    c2.fillStyle = 'rgba(64,128,200,1)';
    c2.beginPath(); c2.arc(200, 30, 18, 0, 7); c2.fill();
    const s = cv.toDataURL();
    let h = 0x811c9dc5;
    for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193); }
    out.canvasHash = (h >>> 0).toString(16);
  } catch (e) { out.canvasHash = 'ERR ' + e; }
  try {
    const ac = new OfflineAudioContext(1, 8000, 44100);
    const buf = ac.createBuffer(1, 8000, 44100);
    const d = buf.getChannelData(0);
    for (let i = 0; i < 8000; i++) d[i] = Math.sin(i * 0.1) * 0.5;
    let h2 = 0x811c9dc5;
    for (let i = 0; i < d.length; i += 7) {
      h2 ^= Math.round(d[i] * 1e6); h2 = Math.imul(h2, 0x01000193);
    }
    out.audioHash = (h2 >>> 0).toString(16);
  } catch (e) { out.audioHash = 'ERR ' + e; }
  // ———— 5. __cb_human ————
  out.human = window.__cb_human ? {
    pathLen: window.__cb_human.pathTo(300, 200).length,
    delaysSample: window.__cb_human.delays(5),
    scrollSteps: window.__cb_human.scrollSteps(600).length,
    masked: String(window.__cb_human.pathTo).includes('[native code]') ? 'masked' : 'js',
  } : null;
  return out;
})()`, 20000, { reload: true });

console.log(JSON.stringify(r, null, 2));
