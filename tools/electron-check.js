'use strict';
/* 진짜 앱 두 개를 띄워서 방송자와 시청자를 실제로 붙여보는 검증.
   exe로 쓸 때와 같은 경로다 — 방송자가 앱 안의 서버를 켜고, 시청자가 그 주소로 붙는다.
   따로 릴레이를 띄울 필요 없다.

   실행: npm run test:app */

const { spawn, spawnSync } = require('child_process');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const WebSocket = require('ws');

const ROOT = path.join(__dirname, '..');
const RELAY_PORT = 8787;

/* 기본은 소스를 그대로 돌린다. PENPASS_EXE 를 주면 빌드된 exe 를 검증한다 —
   asar 안에서 경로가 제대로 풀리는지는 포장해 봐야만 알 수 있다.
     set PENPASS_EXE=dist\win-unpacked\PenPass.exe && npm run test:app */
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

/** 조건이 참이 될 때까지 기다린다. 고정 sleep 은 느린 날 깨진다. */
async function until(fn, timeout = 6000, step = 150) {
  const started = Date.now();
  let last;
  for (;;) {
    try { last = await fn(); if (last) return last; } catch { last = null; }
    if (Date.now() - started > timeout) return last || null;
    await sleep(step);
  }
}

function killStrays() {
  if (process.platform === 'win32') spawnSync('taskkill', ['/IM', PROC_NAME, '/T', '/F'], { stdio: 'ignore' });
  else spawnSync('pkill', ['-f', PROC_NAME], { stdio: 'ignore' });
}

function getJson(url, timeout = 2000) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, (res) => {
      let body = '';
      res.on('data', (c) => { body += c; });
      res.on('end', () => { try { resolve(JSON.parse(body)); } catch (e) { reject(e); } });
    });
    req.on('error', reject);
    req.setTimeout(timeout, () => { req.destroy(new Error('timeout')); });
  });
}

/** 앱 인스턴스 하나. 프로필과 디버그 포트를 따로 줘서 두 개가 같이 돈다. */
class App {
  constructor(label, debugPort) {
    this.label = label;
    this.port = debugPort;
    // 프로필을 매번 지운다. 저장된 창 위치가 남아 있으면 "처음 들어온" 상태를 못 본다.
    this.profile = path.join(os.tmpdir(), `penpass-check-${label}`);
    fs.rmSync(this.profile, { recursive: true, force: true });
    // 앱이 뜨기도 전에 죽으면 이유는 여기에만 남는다. 버리지 말고 들고 있는다.
    this.log = '';
    this.proc = spawn(ELECTRON, [
      ...LAUNCH_ARGS, `--remote-debugging-port=${debugPort}`, `--user-data-dir=${this.profile}`,
    ], {
      cwd: ROOT,
      stdio: ['ignore', 'pipe', 'pipe'],
      // 오류 대화상자는 모달이라 자동 검증을 그대로 멈춰 세운다.
      env: { ...process.env, PENPASS_NO_DIALOG: '1' },
    });
    const grab = (b) => { this.log += b.toString(); };
    this.proc.stdout.on('data', grab);
    this.proc.stderr.on('data', grab);
    this.proc.on('exit', (code) => { this.log += `\n[프로세스 종료 code=${code}]`; });
  }
  async page(file, readyExpr) {
    const started = Date.now();
    let target;
    let lastErr = null;
    let lastSeen = [];
    while (Date.now() - started < 20000) {
      try {
        const list = await getJson(`http://127.0.0.1:${this.port}/json/list`);
        lastSeen = list.map((x) => `${x.type}:${x.url.split('/').pop()}`);
        target = list.find((x) => x.type === 'page' && x.url.includes(file));
        if (target && target.webSocketDebuggerUrl) break;
      } catch (e) { lastErr = e.message; }
      await sleep(250);
    }
    if (!target) {
      const tail = this.log.trim().split('\n').slice(-14).join('\n');
      throw new Error(
        `${this.label}: ${file} 창이 안 뜸 (보인 타겟: ${lastSeen.join(', ') || '없음'}` +
        `${lastErr ? ` / 마지막 오류: ${lastErr}` : ''})` +
        (tail ? `\n--- 앱이 남긴 말 ---\n${tail}` : '\n(앱이 아무 말도 남기지 않음)'));
    }
    const page = await Page.attach(target);
    if (readyExpr) await page.waitReady(readyExpr);
    return page;
  }
  kill() { this.proc.kill(); }
}

class Page {
  constructor(ws) { this.ws = ws; this.id = 0; this.pending = new Map(); this.problems = []; }
  static async attach(target) {
    const ws = new WebSocket(target.webSocketDebuggerUrl, { maxPayload: 64 * 1024 * 1024 });
    await new Promise((res, rej) => { ws.once('open', res); ws.once('error', rej); });
    const page = new Page(ws);
    ws.on('message', (raw) => {
      const m = JSON.parse(raw.toString());
      // CSP 차단·404·예외는 조용히 지나가기 쉬우므로 전부 모아둔다.
      if (m.method === 'Log.entryAdded' && m.params.entry.level === 'error') {
        page.problems.push(m.params.entry.text);
      }
      if (m.method === 'Runtime.exceptionThrown') {
        page.problems.push(m.params.exceptionDetails.exception?.description || '예외');
      }
      const p = page.pending.get(m.id);
      if (p) { page.pending.delete(m.id); p(m); }
    });
    await page.send('Log.enable');
    await page.send('Runtime.enable');
    return page;
  }
  /** 응답이 안 오면 영원히 기다리지 말고 터뜨린다 — 어디서 막혔는지 알아야 한다. */
  send(method, params, timeout = 10000) {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP 응답 없음: ${method}`));
      }, timeout);
      this.pending.set(id, (m) => { clearTimeout(timer); resolve(m); });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async eval(expression) {
    const res = await this.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (res.result?.exceptionDetails) {
      throw new Error(res.result.exceptionDetails.exception?.description || '평가 실패');
    }
    return res.result?.result?.value;
  }
  async waitReady(expr, timeout = 12000) {
    const started = Date.now();
    while (Date.now() - started < timeout) {
      try { if (await this.eval(`document.readyState === 'complete' && (${expr})`)) return; } catch { /* 아직 */ }
      await sleep(120);
    }
    throw new Error(`준비되지 않음: ${expr}`);
  }
  /** 캔버스에 실제로 칠해진 픽셀. 렌더링을 눈 대신 확인한다. */
  async ink() {
    return JSON.parse(await this.eval(`(() => {
      const c = document.getElementById('ink');
      const W = c.width, H = c.height;
      const d = c.getContext('2d').getImageData(0,0,W,H).data;
      let n = 0; const seen = new Set();
      let minX = 1e9, minY = 1e9, maxX = -1, maxY = -1;
      for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
        const i = (y*W + x) * 4;
        if (d[i+3] <= 150) continue;
        n++; seen.add(d[i]+','+d[i+1]+','+d[i+2]);
        if (x<minX) minX=x; if (y<minY) minY=y; if (x>maxX) maxX=x; if (y>maxY) maxY=y;
      }
      return JSON.stringify({ n, colors: [...seen],
        canvas: [W, H],
        bounds: n ? { minX, minY, maxX, maxY } : null,
        frac: n ? { x: +(minX/W).toFixed(3), y: +(minY/H).toFixed(3) } : null });
    })()`));
  }
  close() { this.ws.close(); }
}

/** 드래그용 포인터 이벤트. buttons:1 — 실제로 버튼을 누른 채 끄는 상황이다. */
const PTR = 'bubbles: true, cancelable: true, pointerId: 1, isPrimary: true, buttons: 1';

const squatting = !!process.env.PENPASS_SQUAT;

async function main() {
  killStrays();
  await sleep(600);

  /* PENPASS_SQUAT=1 이면 8787 을 펜패스가 아닌 서버로 막아둔다.
     앱이 말없이 거기 붙지 않고 다른 포트로 비켜가는지 보기 위해서다. */
  let squatter = null;
  if (process.env.PENPASS_SQUAT) {
    squatter = http.createServer((_req, res) => { res.writeHead(200).end('나는 펜패스가 아니다'); });
    await new Promise((r) => squatter.listen(RELAY_PORT, r));
    console.log(`\n(${RELAY_PORT} 포트를 다른 프로그램이 쓰는 상황을 만들어 둠)`);
  }

  const host = new App('host', 9223);
  let viewer = null;
  try {
    viewer = await run(host);
  } catch (err) {
    failures++;
    console.error('\n터짐:', err.message);
  } finally {
    host.kill();
    viewer?.kill();
    killStrays();
    squatter?.close();
  }
  console.log(failures ? `\n실패 ${failures}건` : '\n전부 통과');
  process.exit(failures ? 1 : 0);
}

async function run(host) {
  // ── 방송자: 앱 안의 서버로 방을 연다 ────────────────────────
  console.log('\n방송자 — 앱 안의 서버로 방 열기');
  const hostLauncher = await host.page('launcher.html', 'typeof window.PenPass === "object"');

  /* 업데이트 안내는 알릴 게 있을 때만 나타나야 한다. 개발/포터블처럼 확인할 수
     없는 환경에서 "실패" 같은 걸 띄우면 겁만 준다. */
  check('업데이트 배선이 붙어 있음', await hostLauncher.eval(
    'typeof window.penpass.updateState === "function" && !!document.getElementById("updateRow")'));
  const upState = await hostLauncher.eval(
    'window.penpass.updateState().then(s => JSON.stringify(s))');
  check('알릴 게 없으면 업데이트 줄은 숨김',
    await hostLauncher.eval('document.getElementById("updateRow").hidden'), upState);
  check('확인할 수 없는 환경이면 조용히 넘어감',
    /unsupported|idle/.test(upState), upState);

  check('방송자가 기본 역할', await hostLauncher.eval(`document.querySelector('input[name="role"][value="host"]').checked`));
  check('"이 PC에서 서버도" 가 기본으로 켜짐', await hostLauncher.eval('document.getElementById("selfHost").checked'));
  check('서버를 직접 돌리면 주소 칸은 숨김', await hostLauncher.eval('document.getElementById("serverField").hidden'));

  /* 여기서 보려는 건 이 PC 주소를 제대로 고르고 알려주는가다.
     터널은 켜면 주소가 wss://...trycloudflare.com 으로 바뀌므로 끄고 본다.
     터널 자체는 tools/check-tunnel-app.js 가 따로 확인한다. */
  // 클릭은 다음 틱으로 미룬다. 핸들러가 도는 동안 CDP 응답을 기다리지 않기 위해서다.
  await hostLauncher.eval(`
    document.getElementById('useTunnel').checked = false;
    document.getElementById('name').value = '낙타우유';
    document.getElementById('code').value = '';
    setTimeout(() => document.getElementById('btnJoin').click(), 0); true`);

  const hostOverlay = await host.page('overlay.html', 'typeof window.PenPassRender === "object"');
  check('방송자 오버레이가 뜸', true);

  /* 방송자 창은 화면 전체를 덮어야 한다. Windows 는 창을 만들 때 작업표시줄만큼
     잘라내려 하고(2560x1440 → 2560x1392), 그러면 시청자에게 알려주는 화면 비율과
     실제 캔버스 비율이 달라져 낙서가 세로로 밀린 자리에 찍힌다. */
  const geom = JSON.parse(await hostOverlay.eval(`
    Promise.all([window.penpass.getBounds(), window.penpass.screenInfo()])
      .then(([b, s]) => JSON.stringify({ b, s,
        canvas: [document.getElementById('ink').width, document.getElementById('ink').height] }))`));
  check('방송자 창이 화면 전체를 덮음',
    geom.b.width === geom.s.width && geom.b.height === geom.s.height,
    `창 ${geom.b.width}x${geom.b.height} vs 화면 ${geom.s.width}x${geom.s.height}`);
  check('알려주는 화면 비율과 실제 캔버스 비율이 같음',
    Math.abs(geom.canvas[0] / geom.canvas[1] - geom.s.aspect) < 0.005,
    `캔버스 ${(geom.canvas[0] / geom.canvas[1]).toFixed(3)} vs 알림 ${geom.s.aspect.toFixed(3)}`);

  // 기본 포트가 막혀 있으므로 앱은 다음 포트로 비켜가야 한다. 어디로 갔는지 찾는다.
  let health = null;
  let relayPort = null;
  for (let i = 0; i < 30 && !health; i++) {
    for (let p = RELAY_PORT; p < RELAY_PORT + 5 && !health; p++) {
      try {
        const h = await getJson(`http://127.0.0.1:${p}/health`, 800);
        if (h && h.ok) { health = h; relayPort = p; }
      } catch { /* 다음 포트 */ }
    }
    if (!health) await sleep(300);
  }
  check('앱 안의 서버가 실제로 떠 있음', !!health && health.ok, JSON.stringify(health));
  check(squatting ? '막힌 포트를 피해 다른 포트로 열림' : '기본 포트로 열림',
    squatting ? (relayPort !== null && relayPort !== RELAY_PORT) : relayPort === RELAY_PORT,
    `열린 포트: ${relayPort}`);
  // 사용 현황은 흘리지 않는다. 자기 릴레이인지 알아볼 만큼만 응답해야 한다.
  check('health 가 방 개수를 흘리지 않음',
    health?.app === 'penpass' && health.rooms === undefined, JSON.stringify(health));

  await sleep(700);
  const code = await hostLauncher.eval('document.getElementById("roomCode").textContent.trim()');
  check('방 코드가 6자리로 나옴', /^[A-Z0-9]{6}$/.test(code), code);

  const shareShown = await hostLauncher.eval('!document.getElementById("shareRow").hidden');
  const shareAddr = await hostLauncher.eval('document.getElementById("shareAddr").textContent.trim()');
  check('친구에게 줄 주소가 표시됨', shareShown && /^ws:\/\//.test(shareAddr), shareAddr);
  check('알려주는 주소의 포트가 실제 포트와 같음',
    shareAddr.endsWith(`:${relayPort}`), `${shareAddr} vs ${relayPort}`);
  if (squatting) {
    check('포트를 옮겼다고 알려줌',
      !(await hostLauncher.eval('document.getElementById("portNote").hidden')) &&
      /포트/.test(await hostLauncher.eval('document.getElementById("portNote").textContent')),
      await hostLauncher.eval('document.getElementById("portNote").textContent'));
  } else {
    check('포트를 옮기지 않았으면 군더더기 안내도 없음',
      await hostLauncher.eval('document.getElementById("portNote").hidden'));
  }

  check('방송자 화면엔 HUD만', await hostOverlay.eval(
    '!document.getElementById("hostHud").hidden && document.getElementById("toolbar").hidden'));

  /* 게임 입력을 절대 건드리면 안 된다. FPS 에서 총 쏘는 중에 포커스를 뺏기면
     입력이 게임에 안 들어간다. 오버레이는 보이기만 하고 만질 수 없어야 한다. */
  const flags = JSON.parse(await hostOverlay.eval(
    'window.penpass.windowFlags().then(f => JSON.stringify(f))'));
  check('방송자 오버레이는 포커스를 받을 수 없음', flags.focusable === false, JSON.stringify(flags));
  check('떠 있어도 포커스를 안 가져감', flags.focused === false, JSON.stringify(flags));
  check('그래도 화면에는 떠 있음', flags.visible === true && flags.alwaysOnTop === true,
    JSON.stringify(flags));
  check('마우스는 항상 게임으로 흘려보냄', await hostOverlay.eval(`(() => {
    // 오버레이의 어느 지점을 짚어도 마우스를 받겠다고 하지 않아야 한다.
    const pts = [[10,10],[innerWidth/2,innerHeight/2],[innerWidth-10,innerHeight-10]];
    return pts.every(([x,y]) => {
      const el = document.elementFromPoint(x, y);
      return !el || getComputedStyle(el).pointerEvents === 'none' || el === document.body
        || el === document.documentElement;
    });
  })()`));
  check('방송자 창은 옮기는 손잡이가 없음', await hostOverlay.eval('document.getElementById("grabBar").hidden'));

  const emptyInk = await hostOverlay.ink();
  check('처음엔 아무것도 안 그려져 있음', emptyInk.n === 0, `${emptyInk.n}px`);

  // ── 시청자: 두 번째 앱으로 그 방에 붙는다 ────────────────────
  console.log('\n시청자 — 두 번째 앱으로 접속');
  const viewer = new App('viewer', 9224);
  const viewerLauncher = await viewer.page('launcher.html', 'typeof window.PenPass === "object"');

  // 방 코드는 안 넣는다. 주소만으로 들어가져야 한다.
  check('시청자에게 방 코드 칸은 기본으로 감춤',
    await viewerLauncher.eval(`(() => {
      document.querySelector('input[name="role"][value="viewer"]').click();
      return document.getElementById('codeField').hidden;
    })()`));

  await viewerLauncher.eval(`
    document.getElementById('name').value = '김훈수';
    document.getElementById('server').value = 'ws://127.0.0.1:${relayPort}';
    document.getElementById('code').value = '';
    setTimeout(() => document.getElementById('btnJoin').click(), 0); true`);

  const viewerOverlay = await viewer.page('overlay.html', 'typeof window.PenPassRender === "object"');
  check('시청자 오버레이가 뜸', true);
  check('시청자 오버레이는 투명', await viewerOverlay.eval(
    `['rgba(0, 0, 0, 0)','transparent'].includes(getComputedStyle(document.body).backgroundColor)`));

  await sleep(1200);
  check('시청자 창에 방송 영역 테두리가 보임',
    await viewerOverlay.eval('!document.getElementById("frame").hidden'));
  check('창을 옮기라는 손잡이가 보임',
    await viewerOverlay.eval('!document.getElementById("grabBar").hidden'));
  // 시청자는 런처가 숨겨지므로 오버레이에서 끌 수 있어야 한다.
  // 손잡이가 위쪽 크기조절 그립을 덮으면 위 모서리를 잡을 수 없다.
  check('위쪽 크기조절 손잡이가 실제로 잡힘', await viewerOverlay.eval(`(() => {
    const g = document.querySelector('.grip[data-resize="n"]').getBoundingClientRect();
    const hit = document.elementFromPoint(innerWidth / 2, g.top + g.height / 2);
    return !!(hit && hit.closest('.grip'));
  })()`), await viewerOverlay.eval(`(() => {
    const g = document.querySelector('.grip[data-resize="n"]').getBoundingClientRect();
    const hit = document.elementFromPoint(innerWidth / 2, g.top + g.height / 2);
    return hit ? hit.className || hit.tagName : '없음';
  })()`));

  check('끄기(×) 버튼이 창에 있음',
    await viewerOverlay.eval('!!document.getElementById("btnQuit") && !document.getElementById("btnQuit").hidden'));
  check('패널 다시 열기 버튼이 있음',
    await viewerOverlay.eval('!!document.getElementById("btnPanel")'));
  check('손잡이가 뭘 하라는지 알려줌',
    /맞춰 놓으세요/.test(await viewerOverlay.eval('document.getElementById("grabLabel").textContent')),
    await viewerOverlay.eval('document.getElementById("grabLabel").textContent'));

  // 창 자체가 방송 영역이므로, 창은 화면 전체가 아니라 일부만 덮어야 한다.
  const winSize = JSON.parse(await viewerOverlay.eval(
    `JSON.stringify({ w: innerWidth, h: innerHeight, sw: screen.width, sh: screen.height })`));
  check('시청자 창은 화면 일부만 덮음', winSize.w < winSize.sw && winSize.h < winSize.sh,
    JSON.stringify(winSize));
  check('창 비율이 방송자 화면 비율과 맞음',
    Math.abs((winSize.w / winSize.h) - (winSize.sw / winSize.sh)) < 0.06,
    `창 ${(winSize.w / winSize.h).toFixed(3)} vs 방송 ${(winSize.sw / winSize.sh).toFixed(3)}`);

  // 손잡이를 잡고 옮겨본다 — 실제로 창이 따라오는지.
  const moved = JSON.parse(await viewerOverlay.eval(`(async () => {
    const before = await window.penpass.getBounds();
    const bar = document.getElementById('grabBar');
    const at = (sx, sy) => ({ screenX: sx, screenY: sy, clientX: 20, clientY: 8, ${PTR} });
    bar.dispatchEvent(new PointerEvent('pointerdown', at(before.x + 20, before.y + 8)));
    window.dispatchEvent(new PointerEvent('pointermove', at(before.x + 80, before.y + 68)));
    await new Promise(r => setTimeout(r, 200));
    window.dispatchEvent(new PointerEvent('pointerup', at(before.x + 80, before.y + 68)));
    await new Promise(r => setTimeout(r, 250));
    const after = await window.penpass.getBounds();
    return JSON.stringify({ before, after });
  })()`));
  check('손잡이를 끌면 창이 따라옴',
    moved.after.x > moved.before.x + 30 && moved.after.y > moved.before.y + 30,
    `${moved.before.x},${moved.before.y} → ${moved.after.x},${moved.after.y}`);
  check('옮겨도 크기는 그대로',
    moved.after.width === moved.before.width && moved.after.height === moved.before.height);

  // 모서리를 잡고 키워본다.
  const resized = JSON.parse(await viewerOverlay.eval(`(async () => {
    const before = await window.penpass.getBounds();
    const grip = document.querySelector('.grip[data-resize="se"]');
    const at = (sx, sy) => ({ screenX: sx, screenY: sy, clientX: 1, clientY: 1, ${PTR} });
    const ox = before.x + before.width, oy = before.y + before.height;
    grip.dispatchEvent(new PointerEvent('pointerdown', at(ox, oy)));
    window.dispatchEvent(new PointerEvent('pointermove', at(ox + 60, oy + 34)));
    await new Promise(r => setTimeout(r, 200));
    window.dispatchEvent(new PointerEvent('pointerup', at(ox + 60, oy + 34)));
    await new Promise(r => setTimeout(r, 250));
    const after = await window.penpass.getBounds();
    return JSON.stringify({ before, after });
  })()`));
  check('모서리를 끌면 창이 커짐', resized.after.width > resized.before.width + 20,
    `${resized.before.width}x${resized.before.height} → ${resized.after.width}x${resized.after.height}`);
  // 눈에 띄는 노란 테두리가 곧 기준면이어야 한다. 비율이 어긋나면 엉뚱한 데 그리게 된다.
  check('크기를 바꿔도 창 비율이 방송자 화면과 같음',
    Math.abs((resized.after.width / resized.after.height) - (winSize.sw / winSize.sh)) < 0.02,
    `${(resized.after.width / resized.after.height).toFixed(3)} vs ${(winSize.sw / winSize.sh).toFixed(3)}`);

  // 방송이 전체화면일 때 쓰는 한 방 버튼.
  await viewerOverlay.eval(`document.getElementById('btnFill').click(); true`);
  await sleep(600);
  const filled = JSON.parse(await viewerOverlay.eval(
    `JSON.stringify({ w: innerWidth, h: innerHeight, sw: screen.width, sh: screen.height })`));
  check('"화면 전체로" 누르면 화면을 꽉 채움',
    filled.w >= filled.sw - 4 && filled.h >= filled.sh - 4, JSON.stringify(filled));

  /* 전체화면으로 맞춘 뒤 창을 조금 움직여도 크기가 잘리면 안 된다.
     예전엔 채울 때와 옮길 때 기준이 달라서 정렬이 조용히 무너졌다. */
  const nudged = JSON.parse(await viewerOverlay.eval(`(async () => {
    const before = await window.penpass.getBounds();
    const after = await window.penpass.setBounds({ ...before, x: before.x + 2 });
    return JSON.stringify({ before, after });
  })()`));
  check('전체화면 정렬이 창을 움직여도 유지됨',
    nudged.after.width === nudged.before.width && nudged.after.height === nudged.before.height,
    `${nudged.before.width}x${nudged.before.height} → ${nudged.after.width}x${nudged.after.height}`);

  await sleep(400);
  check('방송자가 시청자를 봄', await hostLauncher.eval(
    `[...document.querySelectorAll('.member')].some(n => n.textContent.includes('김훈수'))`));

  // ── 허락 없이 바로 그릴 수 있는가 ───────────────────────────
  console.log('\n들어오면 바로 그리기');
  check('요청 버튼 같은 건 없음', await viewerOverlay.eval('!document.getElementById("btnRequest")'));
  check('툴바가 처음부터 떠 있음', await viewerOverlay.eval('!document.getElementById("toolbar").hidden'));
  check('막는 안내가 없음', await viewerOverlay.eval('document.getElementById("statusBar").hidden'),
    await viewerOverlay.eval('document.getElementById("statusText").textContent'));
  check('그리기가 켜진 상태로 시작',
    await viewerOverlay.eval('document.getElementById("btnDrawToggle").textContent.trim() === "그리기 ON"'));
  check('방송자 HUD가 접속 인원을 보여줌',
    /1명/.test(await hostOverlay.eval('document.getElementById("hostHudText").textContent')),
    await hostOverlay.eval('document.getElementById("hostHudText").textContent'));
  check('시청자에겐 방송자 전용 조작이 안 보임',
    await viewerLauncher.eval('document.getElementById("hostOnly").hidden'));
  check('방송자에겐 보임', await hostLauncher.eval('!document.getElementById("hostOnly").hidden'));

  // ── 실제로 그리기 ──────────────────────────────────────────
  console.log('\n시청자가 그리면 방송자 화면에 나타나는가');
  // pointerdown 이 몇 번 먹었는지 센다 — 낙서가 여러 개로 쪼개지는지 가리기 위해.
  await viewerOverlay.eval(`window.__downs = 0;
    window.addEventListener('pointerdown', () => { window.__downs++; }, true); true`);
  await viewerOverlay.eval(`(async () => {
    const at = (fx, fy) => ({ clientX: innerWidth*fx, clientY: innerHeight*fy, ${PTR} });
    window.dispatchEvent(new PointerEvent('pointerdown', at(0.30, 0.30)));
    for (let i = 1; i <= 14; i++) {
      window.dispatchEvent(new PointerEvent('pointermove', at(0.30 + i*0.02, 0.30 + i*0.014)));
      await new Promise(r => setTimeout(r, 12));
    }
    window.dispatchEvent(new PointerEvent('pointerup', at(0.58, 0.50)));
    await new Promise(r => setTimeout(r, 300));
  })()`);

  const viewerInk = await until(async () => {
    const i = await viewerOverlay.ink();
    return i.n > 300 ? i : null;
  }) || await viewerOverlay.ink();
  const hostInk = await until(async () => {
    const i = await hostOverlay.ink();
    return i.n > 300 ? i : null;
  }) || await hostOverlay.ink();

  check('시청자 화면에 선이 그려짐', viewerInk.n > 300, `${viewerInk.n}px`);
  check('방송자 화면에도 같은 선이 도착함', hostInk.n > 300, `${hostInk.n}px`);
  check('색이 그대로 전달됨 (노랑)', hostInk.colors.includes('255,210,63'), hostInk.colors.slice(0, 6).join(' '));
  await sleep(300);

  // 한 번 그었으면 낙서도 하나여야 한다. 여러 개면 pointerdown 이 중복으로 먹은 것이다.
  const countText = await hostLauncher.eval('document.getElementById("strokeCount").textContent');
  const strokeRows = await hostLauncher.eval(
    `JSON.stringify([...document.querySelectorAll('.stroke-row')].map(n => n.textContent.trim()))`);
  const downs = await viewerOverlay.eval('window.__downs');
  check('한 번 그으면 낙서도 하나', /· 1개/.test(countText),
    `${countText} / pointerdown ${downs}회 / 목록: ${strokeRows}`);

  // 색을 바꿔서 한 번 더
  const swatchInfo = await viewerOverlay.eval(`(() => {
    const s = [...document.querySelectorAll('#swatches .swatch')];
    s[1].click();
    return JSON.stringify({ count: s.length, pressed: s.map(x => x.getAttribute('aria-pressed')) });
  })()`);
  check('빨강 스와치가 눌림', JSON.parse(swatchInfo).pressed[1] === 'true', swatchInfo);

  await viewerOverlay.eval(`(async () => {
    const at = (fx, fy) => ({ clientX: innerWidth*fx, clientY: innerHeight*fy, ${PTR} });
    window.dispatchEvent(new PointerEvent('pointerdown', at(0.65, 0.65)));
    window.dispatchEvent(new PointerEvent('pointermove', at(0.75, 0.75)));
    window.dispatchEvent(new PointerEvent('pointerup', at(0.75, 0.75)));
    await new Promise(r => setTimeout(r, 250));
  })()`);

  const hostInk2 = await until(async () => {
    const i = await hostOverlay.ink();
    return i.colors.includes('255,92,92') ? i : null;
  }) || await hostOverlay.ink();
  const hostStrokes = await hostLauncher.eval(
    `JSON.stringify([...document.querySelectorAll('.stroke-row')].map(n => n.textContent.trim()))`);
  check('두 번째 색도 전달됨 (빨강)', hostInk2.colors.includes('255,92,92'),
    `방송자가 가진 낙서: ${hostStrokes}`);

  // ── 창을 옮겨도 좌표가 맞는가 ───────────────────────────────
  // 창이 곧 방송 영역이므로, 창을 작게 옮겨놓고 그려도 상대 화면의 같은 자리에
  // 찍혀야 한다. 이게 어긋나면 이 앱은 쓸모가 없다.
  console.log('\n창을 옮기고 줄여도 같은 자리에 찍히는가');
  await hostLauncher.eval(`document.getElementById('btnClearAll').click(); true`);
  await until(async () => (await hostOverlay.ink()).n === 0);

  await viewerOverlay.eval(`(async () => {
    await window.penpass.setBounds({ x: 140, y: 90, width: 800, height: 450 });
    await new Promise(r => setTimeout(r, 400));
  })()`);
  await sleep(400);

  const smallWin = JSON.parse(await viewerOverlay.eval(
    `JSON.stringify({ w: innerWidth, h: innerHeight })`));
  check('창이 작아짐', smallWin.w < 900, JSON.stringify(smallWin));

  // 창의 25% 지점에서 35% 지점까지 긋는다.
  await viewerOverlay.eval(`(async () => {
    const at = (fx, fy) => ({ clientX: innerWidth*fx, clientY: innerHeight*fy, ${PTR} });
    window.dispatchEvent(new PointerEvent('pointerdown', at(0.25, 0.25)));
    for (let i = 1; i <= 8; i++) {
      window.dispatchEvent(new PointerEvent('pointermove', at(0.25 + i*0.0125, 0.25 + i*0.0125)));
      await new Promise(r => setTimeout(r, 12));
    }
    window.dispatchEvent(new PointerEvent('pointerup', at(0.35, 0.35)));
    await new Promise(r => setTimeout(r, 300));
  })()`);

  const placed = await until(async () => {
    const i = await hostOverlay.ink();
    return i.n > 100 ? i : null;
  }) || await hostOverlay.ink();

  check('작은 창에서 그은 선도 방송자에게 도착', placed.n > 100, `${placed.n}px`);
  check('상대 화면의 25% 지점에 찍힘',
    placed.frac && Math.abs(placed.frac.x - 0.25) < 0.02 && Math.abs(placed.frac.y - 0.25) < 0.02,
    `실제 ${JSON.stringify(placed.frac)} (기대 0.25, 0.25)`);

  const end = placed.bounds;
  check('선 끝도 35% 지점에서 끝남',
    Math.abs(end.maxX / placed.canvas[0] - 0.35) < 0.02 &&
    Math.abs(end.maxY / placed.canvas[1] - 0.35) < 0.02,
    `실제 ${(end.maxX / placed.canvas[0]).toFixed(3)}, ${(end.maxY / placed.canvas[1]).toFixed(3)}`);

  // ── 방송자가 지우기 ────────────────────────────────────────
  console.log('\n방송자가 정리');
  await hostLauncher.eval(`document.getElementById('btnClearAll').click(); true`);
  const cleared = await until(async () => {
    const i = await hostOverlay.ink();
    return i.n === 0 ? i : null;
  }) || await hostOverlay.ink();
  const clearedViewer = await until(async () => {
    const i = await viewerOverlay.ink();
    return i.n === 0 ? i : null;
  }) || await viewerOverlay.ink();
  check('방송자 화면이 깨끗해짐', cleared.n === 0, JSON.stringify(cleared));
  check('시청자 화면도 같이 깨끗해짐', clearedViewer.n === 0, JSON.stringify(clearedViewer));

  await hostLauncher.eval(`document.querySelector('input[name="lock"][value="locked"]').click(); true`);
  await sleep(700);
  check('잠긴 이유를 알려줌',
    /잠갔/.test(await viewerOverlay.eval('document.getElementById("grabLabel").textContent')),
    await viewerOverlay.eval('document.getElementById("grabLabel").textContent'));
  check('잠그면 그리기 도구는 잠김',
    await viewerOverlay.eval(`[...document.querySelectorAll('input[name="tool"]')].every(i => i.disabled)`));
  // 어질러 놓은 사람이 치울 수는 있어야 한다.
  check('잠겨도 내 낙서 정리는 가능', await viewerOverlay.eval(
    '!document.getElementById("toolbar").hidden'
    + ' && !document.getElementById("btnUndo").disabled'
    + ' && !document.getElementById("btnClearMine").disabled'));

  await hostLauncher.eval(`document.querySelector('input[name="lock"][value="open"]').click(); true`);
  await sleep(700);
  check('풀면 다시 그릴 수 있음',
    await viewerOverlay.eval(`[...document.querySelectorAll('input[name="tool"]')].every(i => !i.disabled)`));

  // ── 오류 없이 끝났는가 ─────────────────────────────────────
  console.log('\n마무리');
  const problems = [
    ...hostLauncher.problems, ...hostOverlay.problems,
    ...viewerLauncher.problems, ...viewerOverlay.problems,
  ];
  check('네 창 모두 오류 로그 없음', problems.length === 0, problems.slice(0, 3).join(' | '));

  await hostLauncher.eval(`document.getElementById('btnLeave').click(); true`);
  await sleep(1000);
  let stillUp = true;
  try { await getJson(`http://127.0.0.1:${relayPort}/health`, 1200); } catch { stillUp = false; }
  check('나가면 앱 안의 서버도 내려감', !stillUp);

  // 시청자가 오버레이의 ×로 앱을 끄면 정말 꺼지는가.
  await viewerOverlay.eval(`setTimeout(() => document.getElementById('btnQuit').click(), 0); true`);
  const gone = await until(async () => {
    try {
      const list = await getJson(`http://127.0.0.1:9224/json/list`, 1200);
      return list.length === 0 ? true : null;
    } catch { return true; } // 디버그 포트가 닫혔다 = 앱이 꺼졌다
  }, 8000);
  check('시청자가 ×로 앱을 끌 수 있음', gone === true);

  for (const p of [hostLauncher, hostOverlay, viewerLauncher]) p.close();
  return viewer;
}

main();
