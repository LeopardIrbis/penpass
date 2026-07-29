'use strict';
/* 자동 업데이트가 실제로 도는지 확인한다.
   구버전으로 빌드한 앱을 띄워서, GitHub 릴리스를 찾아 내려받고
   "준비됨"까지 가는지 끝까지 본다.

   준비: 낮은 버전으로 --dir 빌드해서 dist-updatetest 에 두고,
        실제 빌드의 app-update.yml 을 그 resources 에 복사해 둔다.
   실행: node tools/update-check.js */

const { spawn, spawnSync } = require('child_process');
const http = require('http');
const os = require('os');
const path = require('path');
const WebSocket = require('ws');

const ROOT = path.join(__dirname, '..');
const EXE = path.join(ROOT, 'dist-updatetest', 'win-unpacked', 'PenPass.exe');
const PORT = 9240;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let failures = 0;
const check = (label, ok, detail) => {
  if (ok) console.log(`  ok   ${label}`);
  else { failures++; console.log(`  FAIL ${label}${detail ? ` — ${detail}` : ''}`); }
};

function get(url, timeout = 3000) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, (res) => {
      let b = '';
      res.on('data', (c) => { b += c; });
      res.on('end', () => resolve(b));
    });
    req.on('error', reject);
    req.setTimeout(timeout, () => req.destroy(new Error('timeout')));
  });
}

async function main() {
  spawnSync('taskkill', ['/IM', 'PenPass.exe', '/T', '/F'], { stdio: 'ignore' });
  await sleep(600);

  const app = spawn(EXE, [
    `--remote-debugging-port=${PORT}`,
    `--user-data-dir=${path.join(os.tmpdir(), 'penpass-updatecheck')}`,
  ], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = '';
  app.stdout.on('data', (b) => { log += b; });
  app.stderr.on('data', (b) => { log += b; });

  try {
    // 런처 창을 찾는다.
    let target = null;
    for (let i = 0; i < 60 && !target; i++) {
      try {
        const list = JSON.parse(await get(`http://127.0.0.1:${PORT}/json/list`));
        target = list.find((x) => x.url.includes('launcher.html'));
      } catch { /* 아직 */ }
      if (!target) await sleep(400);
    }
    if (!target) throw new Error(`런처를 못 찾음\n${log.split('\n').slice(-10).join('\n')}`);

    const ws = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((r) => ws.once('open', r));
    let id = 0; const pend = new Map();
    ws.on('message', (raw) => {
      const m = JSON.parse(raw); const p = pend.get(m.id);
      if (p) { pend.delete(m.id); p(m); }
    });
    const ev = (expr) => new Promise((resolve, reject) => {
      const i = ++id;
      const t = setTimeout(() => reject(new Error('CDP 응답 없음')), 10000);
      pend.set(i, (m) => {
        clearTimeout(t);
        resolve(m.result?.result?.value);
      });
      ws.send(JSON.stringify({
        id: i, method: 'Runtime.evaluate',
        params: { expression: expr, returnByValue: true, awaitPromise: true },
      }));
    });

    console.log('\n구버전(0.0.9) 앱이 릴리스(0.1.0)를 찾는가');

    // 상태가 확정될 때까지 기다린다. 내려받는 데 시간이 걸린다.
    let state = null;
    const started = Date.now();
    const seen = new Set();
    while (Date.now() - started < 180000) {
      const raw = await ev('window.penpass.updateState().then(s => JSON.stringify(s))');
      state = JSON.parse(raw);
      if (!seen.has(state.status)) {
        seen.add(state.status);
        console.log(`     상태: ${state.status}${state.version ? ` (${state.version})` : ''}${state.percent ? ` ${state.percent}%` : ''}`);
      }
      if (state.status === 'ready' || state.status === 'error' || state.status === 'unsupported') break;
      await sleep(1500);
    }

    check('업데이트를 확인할 수 있는 환경으로 인식', state.status !== 'unsupported',
      state.message || state.status);
    check('새 버전 0.1.0 을 찾아냄', state.version === '0.1.0', JSON.stringify(state));
    check('내려받아 설치 준비까지 끝남', state.status === 'ready', JSON.stringify(state));
    check('확인 도중 오류 없음', state.status !== 'error', state.message || '');

    // 사용자에게 실제로 보이는가.
    const shown = await ev(`JSON.stringify({
      hidden: document.getElementById('updateRow').hidden,
      text: document.getElementById('updateText').textContent,
      canRestart: !document.getElementById('btnUpdateNow').hidden,
    })`);
    const ui = JSON.parse(shown);
    check('화면에 "준비됨" 이 뜸', !ui.hidden && /준비됨/.test(ui.text), JSON.stringify(ui));
    check('"지금 재시작" 버튼이 나옴', ui.canRestart, JSON.stringify(ui));

    ws.close();
  } catch (err) {
    failures++;
    console.error('\n터짐:', err.message);
  } finally {
    app.kill();
    spawnSync('taskkill', ['/IM', 'PenPass.exe', '/T', '/F'], { stdio: 'ignore' });
  }

  console.log(failures ? `\n실패 ${failures}건` : '\n전부 통과');
  process.exit(failures ? 1 : 0);
}

main();
