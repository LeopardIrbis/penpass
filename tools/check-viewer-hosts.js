'use strict';
/* 방송자가 공유기 뒤에 있을 때의 유일한 길을 검증한다 —
   시청자가 방을 열고, 방송자가 그리로 붙는다.

   이 경로가 막혀 있어서 "ws://192.168.219.101:8787 에 닿지 못했습니다" 가 났다.
   방송자 주소는 공유기 안쪽 주소라 밖에서는 원리상 닿을 수 없다.

   실행: npm run test:nat */

const { spawn, spawnSync } = require('child_process');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const WebSocket = require(path.join(ROOT, 'node_modules', 'ws'));
const A = require(path.join(ROOT, 'shared', 'addresses.js'));

let failures = 0;
const check = (label, ok, detail) => {
  if (ok) console.log(`  ok   ${label}`);
  else { failures++; console.log(`  FAIL ${label}${detail ? ` — ${detail}` : ''}`); }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function killStrays() {
  if (process.platform === 'win32') spawnSync('taskkill', ['/IM', 'electron.exe', '/T', '/F'], { stdio: 'ignore' });
  else spawnSync('pkill', ['-f', 'electron'], { stdio: 'ignore' });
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
    this.profile = path.join(os.tmpdir(), `penpass-nat-${label}`);
    fs.rmSync(this.profile, { recursive: true, force: true });
    this.proc = spawn(require('electron'), [
      '.', `--remote-debugging-port=${port}`, `--user-data-dir=${this.profile}`,
    ], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, PENPASS_NO_DIALOG: '1' } });
    const grab = (b) => { this.log += b.toString(); };
    this.proc.stdout.on('data', grab); this.proc.stderr.on('data', grab);
  }
  async page(file, ready) {
    const t0 = Date.now(); let target;
    while (Date.now() - t0 < 20000) {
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
  send(method, params, timeout = 15000) {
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
  async waitReady(expr, timeout = 15000) {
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
  const viewer = new App('viewer', 9423);
  let host = null;
  try {
    // ── 시청자가 방을 연다 ─────────────────────────────────────
    console.log('\n시청자가 방을 열기 (방송자는 공유기 뒤에 있다고 가정)');
    const vl = await viewer.page('launcher.html', 'typeof window.PenPassAddr === "object"');

    check('시청자에게도 방 열기 칸이 보인다', await vl.eval(`
      document.querySelector('input[name="role"][value="viewer"]').click();
      !document.getElementById('selfHostField').hidden`));
    check('시청자는 기본으로 꺼져 있다 (보통은 주소만 받는다)',
      await vl.eval('!document.getElementById("selfHost").checked'));

    /* 여기서 보려는 건 "공유기 뒤 방송자가 시청자 방에 붙는가"다.
       터널을 켜면 주소가 터널 주소로 바뀌어 이 PC 주소 고르기를 못 본다 — 꺼두고 본다. */
    await vl.eval(`
      document.getElementById('selfHost').click();
      document.getElementById('useTunnel').checked = false;
      document.getElementById('name').value='두더지';
      setTimeout(()=>document.getElementById('btnJoin').click(),0); true`);

    const vo = await viewer.page('overlay.html', 'typeof window.PenPassRender === "object"');

    let port = null;
    for (let i = 0; i < 40 && !port; i++) {
      for (let p = 8787; p < 8792 && !port; p++) {
        try { const h = await getJson(`http://127.0.0.1:${p}/health`, 700); if (h?.ok) port = p; } catch { /* 다음 */ }
      }
      if (!port) await sleep(300);
    }
    check('시청자 PC에서 방이 열렸다', !!port, port ? `포트 ${port}` : '릴레이 없음');
    if (!port) throw new Error('릴레이가 안 떴다');

    const shown = await vl.eval(`document.getElementById('shareAddr').textContent`);
    const shownKind = A.classify((shown.match(/^wss?:\/\/([^:/]+)/) || [])[1] || '');
    check('나눠줄 주소로 공인 IP 를 고른다', shownKind === 'public',
      `${shown} → ${shownKind}`);
    const warnHidden = await vl.eval(`document.getElementById('shareWarn').hidden`);
    check('공인 IP 면 겁주는 경고를 띄우지 않는다', warnHidden === true);

    // ── 방송자가 그 방에 붙는다 ────────────────────────────────
    console.log('\n방송자가 시청자 방에 붙기');
    host = new App('host', 9424);
    const hl = await host.page('launcher.html', 'typeof window.PenPassAddr === "object"');
    await hl.eval(`
      document.getElementById('selfHost').click();      // 서버는 안 돌린다
      document.getElementById('name').value='낙타우유';
      document.getElementById('server').value='ws://127.0.0.1:${port}';
      document.getElementById('code').value='';
      setTimeout(()=>document.getElementById('btnJoin').click(),0); true`);

    const ho = await host.page('overlay.html', 'typeof window.PenPassRender === "object"');

    await sleep(1500);
    check('방송자 쪽에 오류가 안 뜬다',
      await hl.eval(`document.getElementById('joinError').textContent === ''`));

    /* 방송자가 붙으면 오버레이 창이 방송 비율에 맞춰 다시 만들어질 수 있다.
       그러면 먼저 잡아둔 CDP 핸들은 죽은 창을 가리킨다 — 매번 새로 잡는다. */
    const memberCount = async () => {
      const p = await host.page('launcher.html', 'true');
      try { return await p.eval(`document.getElementById('memberList').children.length`); }
      finally { p.ws.close(); }
    };
    let joined = 0;
    for (let i = 0; i < 40; i++) {
      joined = await memberCount();
      if (joined >= 2) break;
      await sleep(300);
    }
    check('둘 다 같은 방에 들어왔다', joined >= 2, `참가자 ${joined}명`);

    const hl2 = await host.page('launcher.html', 'true');
    const roles = await hl2.eval(`document.getElementById('memberList').textContent`);
    check('서버를 안 돌린 쪽이 방송자다', /방송자/.test(roles), roles || '(참가자 목록이 비어 있음)');
    check('방 코드가 하나로 합쳐졌다',
      (await hl2.eval(`document.getElementById('roomCode').textContent`)).length === 6);

    // ── 낙서가 실제로 건너가는가 ──────────────────────────────
    const vo2 = await viewer.page('overlay.html', 'typeof window.PenPassRender === "object"');
    await vo2.eval(`(() => {
      const c = document.getElementById('ink'), r = c.getBoundingClientRect();
      const at=(fx,fy)=>({clientX:r.left+r.width*fx, clientY:r.top+r.height*fy});
      const fire=(t,fx,fy)=>c.dispatchEvent(new PointerEvent(t,{${PTR}, ...at(fx,fy)}));
      fire('pointerdown',0.3,0.3);
      for(let i=0;i<=20;i++) fire('pointermove',0.3+0.2*i/20,0.3+0.2*i/20);
      fire('pointerup',0.5,0.5); return true; })()`);

    const ho2 = await host.page('overlay.html', 'typeof window.PenPassRender === "object"');
    const ink = await (async () => {
      for (let i = 0; i < 40; i++) {
        const n = await ho2.eval(`(()=>{const c=document.getElementById('ink');
          const d=c.getContext('2d').getImageData(0,0,c.width,c.height).data;let n=0;
          for(let i=3;i<d.length;i+=4) if(d[i]>150) n++; return n;})()`);
        if (n > 0) return n;
        await sleep(250);
      }
      return 0;
    })();
    check('시청자 낙서가 방송자 화면에 뜬다', ink > 0, `${ink}픽셀`);
  } catch (err) {
    failures++;
    console.error('\n터짐:', err.message);
  } finally {
    viewer.kill(); host?.kill(); await sleep(300); killStrays();
  }
  console.log(failures ? `\n실패 ${failures}건` : '\n전부 통과');
  process.exit(failures ? 1 : 0);
}

main();
