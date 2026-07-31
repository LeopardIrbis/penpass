'use strict';
/* 진짜 앱으로 확인한다 — 방송자가 켜면 터널 주소가 나오고, 시청자가 그 주소만으로
   붙어서 낙서가 건너가는가.

   이게 되면 공유기·방화벽·ISP 를 신경 쓸 일이 없어진다. 밖으로 나가는 연결만 쓴다.

   실행: node tools/check-tunnel-app.js */

const { spawn, spawnSync } = require('child_process');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const WebSocket = require(path.join(ROOT, 'node_modules', 'ws'));

/* 개발 중에는 vendor/cloudflared.exe 를, 포장하면 resources/cloudflared.exe 를 본다.
   서로 다른 경로라 개발 모드만 돌려보고 "된다"고 하면 안 된다.
     set PENPASS_EXE=dist\win-unpacked\PenPass.exe && node tools/check-tunnel-app.js */
const EXE = process.env.PENPASS_EXE ? path.resolve(ROOT, process.env.PENPASS_EXE) : null;
const ELECTRON = EXE || require('electron');
const LAUNCH_ARGS = EXE ? [] : ['.'];
const PROC_NAME = EXE ? path.basename(EXE) : 'electron.exe';

let failures = 0;
const check = (label, ok, detail) => {
  if (ok) console.log(`  ok   ${label}`);
  else { failures++; console.log(`  FAIL ${label}${detail ? ` — ${detail}` : ''}`); }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function killStrays() {
  spawnSync('taskkill', ['/IM', PROC_NAME, '/T', '/F'], { stdio: 'ignore' });
  spawnSync('taskkill', ['/IM', 'cloudflared.exe', '/T', '/F'], { stdio: 'ignore' });
}

function getJson(url, timeout = 2000) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, (res) => {
      let b = ''; res.on('data', (c) => { b += c; });
      res.on('end', () => { try { resolve(JSON.parse(b)); } catch (e) { reject(e); } });
    });
    req.on('error', reject);
    req.setTimeout(timeout, () => req.destroy(new Error('timeout')));
  });
}

class App {
  constructor(label, port) {
    this.label = label; this.port = port; this.log = '';
    this.profile = path.join(os.tmpdir(), `penpass-tun-${label}`);
    fs.rmSync(this.profile, { recursive: true, force: true });
    this.proc = spawn(ELECTRON, [
      ...LAUNCH_ARGS, `--remote-debugging-port=${port}`, `--user-data-dir=${this.profile}`,
    ], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, PENPASS_NO_DIALOG: '1' } });
    const grab = (b) => { this.log += b.toString(); };
    this.proc.stdout.on('data', grab); this.proc.stderr.on('data', grab);
  }
  async page(file, ready, timeout = 25000) {
    const t0 = Date.now(); let target;
    while (Date.now() - t0 < timeout) {
      try {
        const list = await getJson(`http://127.0.0.1:${this.port}/json/list`);
        target = list.find((x) => x.type === 'page' && x.url.includes(file));
        if (target?.webSocketDebuggerUrl) break;
      } catch { /* 아직 */ }
      await sleep(250);
    }
    if (!target) throw new Error(`${this.label}: ${file} 안 뜸\n${this.log.slice(-600)}`);
    const p = await Page.attach(target);
    if (ready) await p.waitReady(ready);
    return p;
  }
  kill() { this.proc.kill(); }
}

class Page {
  constructor(ws) { this.ws = ws; this.id = 0; this.pending = new Map(); }
  static async attach(target) {
    const ws = new WebSocket(target.webSocketDebuggerUrl, { maxPayload: 64 * 1024 * 1024 });
    await new Promise((res, rej) => { ws.once('open', res); ws.once('error', rej); });
    const page = new Page(ws);
    ws.on('message', (raw) => {
      const m = JSON.parse(raw.toString());
      const p = page.pending.get(m.id);
      if (p) { page.pending.delete(m.id); p(m); }
    });
    return page;
  }
  send(method, params, timeout = 20000) {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => { this.pending.delete(id); reject(new Error(`CDP 무응답: ${method}`)); }, timeout);
      this.pending.set(id, (m) => { clearTimeout(t); resolve(m); });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async eval(expr) {
    const r = await this.send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
    if (r.result?.exceptionDetails) throw new Error(r.result.exceptionDetails.exception?.description || '평가 실패');
    return r.result?.result?.value;
  }
  async waitReady(expr, timeout = 20000) {
    const t0 = Date.now();
    while (Date.now() - t0 < timeout) {
      try { if (await this.eval(`document.readyState === 'complete' && (${expr})`)) return; } catch { /* 아직 */ }
      await sleep(120);
    }
    throw new Error(`준비 안 됨: ${expr}`);
  }
}

const PTR = 'bubbles:true, cancelable:true, pointerId:1, isPrimary:true, buttons:1';

async function main() {
  killStrays(); await sleep(600);
  const host = new App('host', 9523);
  let viewer = null;
  try {
    console.log('\n방송자가 터널을 켜고 방 열기');
    const hl = await host.page('launcher.html', 'typeof window.PenPassAddr === "object"');

    check('터널 칸이 기본으로 켜져 있다', await hl.eval('document.getElementById("useTunnel").checked'));
    check('서버를 안 켜면 터널 칸도 감춘다', await hl.eval(`
      document.getElementById('selfHost').click();
      const hidden = document.getElementById('tunnelField').hidden;
      document.getElementById('selfHost').click();
      hidden`));

    await hl.eval(`
      document.getElementById('name').value='낙타우유';
      document.getElementById('code').value='';
      setTimeout(()=>document.getElementById('btnJoin').click(),0); true`);

    // 터널이 서기까지 십여 초 걸린다. 그동안 버튼이 잠겨 있어야 두 번 눌리지 않는다.
    await sleep(2500);
    check('여는 동안 시작 버튼이 잠긴다', await hl.eval('document.getElementById("btnJoin").disabled'));

    let share = '';
    for (let i = 0; i < 90; i++) {
      share = await hl.eval(`document.getElementById('shareAddr').textContent`);
      if (/^wss:\/\//.test(share)) break;
      await sleep(1000);
    }
    check('친구에게 줄 주소가 터널 주소다', /^wss:\/\/[a-z0-9-]+\.trycloudflare\.com$/.test(share), share);
    check('터널 주소에는 경고를 안 붙인다',
      await hl.eval(`document.getElementById('shareWarn').hidden`) === true);
    console.log(`  ...   주소: ${share}`);

    console.log('\n시청자가 그 주소만으로 붙기');
    viewer = new App('viewer', 9524);
    const vl = await viewer.page('launcher.html', 'typeof window.PenPassAddr === "object"');
    await vl.eval(`
      document.querySelector('input[name="role"][value="viewer"]').click();
      document.getElementById('name').value='두더지';
      document.getElementById('server').value=${JSON.stringify(share)};
      document.getElementById('code').value='';
      setTimeout(()=>document.getElementById('btnJoin').click(),0); true`);

    await viewer.page('overlay.html', 'typeof window.PenPassRender === "object"');

    let members = 0;
    for (let i = 0; i < 50; i++) {
      const p = await host.page('launcher.html', 'true');
      try { members = await p.eval(`document.getElementById('memberList').children.length`); }
      finally { p.ws.close(); }
      if (members >= 2) break;
      await sleep(400);
    }
    check('터널 너머로 둘이 같은 방에 모였다', members >= 2, `참가자 ${members}명`);

    const vo = await viewer.page('overlay.html', 'typeof window.PenPassRender === "object"');
    await vo.eval(`(() => {
      const c = document.getElementById('ink'), r = c.getBoundingClientRect();
      const at=(fx,fy)=>({clientX:r.left+r.width*fx, clientY:r.top+r.height*fy});
      const fire=(t,fx,fy)=>c.dispatchEvent(new PointerEvent(t,{${PTR}, ...at(fx,fy)}));
      fire('pointerdown',0.3,0.3);
      for(let i=0;i<=20;i++) fire('pointermove',0.3+0.2*i/20,0.3+0.2*i/20);
      fire('pointerup',0.5,0.5); return true; })()`);

    const ho = await host.page('overlay.html', 'typeof window.PenPassRender === "object"');
    let ink = 0;
    for (let i = 0; i < 40; i++) {
      ink = await ho.eval(`(()=>{const c=document.getElementById('ink');
        const d=c.getContext('2d').getImageData(0,0,c.width,c.height).data;let n=0;
        for(let i=3;i<d.length;i+=4) if(d[i]>150) n++; return n;})()`);
      if (ink > 0) break;
      await sleep(300);
    }
    check('낙서가 터널을 건너 방송자 화면에 뜬다', ink > 0, `${ink}픽셀`);
  } catch (err) {
    failures++;
    console.error('\n터짐:', err.message);
  } finally {
    host.kill(); viewer?.kill(); await sleep(400); killStrays();
  }
  console.log(failures ? `\n실패 ${failures}건` : '\n전부 통과');
  process.exit(failures ? 1 : 0);
}

main();
