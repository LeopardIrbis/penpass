'use strict';
/* 코드 리뷰에서 나온 지적 중 심각한 것들을 실제로 재현해 본다.
   실행: node tools/verify-findings.js */

const { spawn } = require('child_process');
const path = require('path');
const WebSocket = require('ws');
const P = require('../shared/protocol.js');

const PORT = 8801;
const URL = `ws://127.0.0.1:${PORT}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let confirmed = 0;
let refuted = 0;
const verdict = (label, isBug, detail) => {
  if (isBug) { confirmed++; console.log(`  확인됨  ${label}${detail ? ` — ${detail}` : ''}`); }
  else { refuted++; console.log(`  아님    ${label}${detail ? ` — ${detail}` : ''}`); }
};

function open(hello) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(URL);
    const inbox = [];
    ws.on('message', (r) => inbox.push(JSON.parse(r.toString())));
    ws.once('open', () => {
      ws.send(JSON.stringify({ t: P.C.HELLO, ...hello }));
      const iv = setInterval(() => {
        const w = inbox.find((m) => m.t === P.S.WELCOME);
        const e = inbox.find((m) => m.t === P.S.ERROR);
        if (w || e) { clearInterval(iv); resolve({ ws, inbox, welcome: w, error: e }); }
      }, 10);
      setTimeout(() => { clearInterval(iv); resolve({ ws, inbox, welcome: null, error: null }); }, 2500);
    });
    ws.once('error', reject);
  });
}

async function main() {
  const server = spawn(process.execPath, [path.join(__dirname, '..', 'server', 'src', 'index.js')], {
    env: { ...process.env, PORT: String(PORT) }, stdio: ['ignore', 'pipe', 'inherit'],
  });
  await new Promise((res, rej) => {
    server.stdout.on('data', (b) => { if (b.toString().includes('대기 중')) res(); });
    setTimeout(() => rej(new Error('서버가 안 뜸')), 5000);
  });

  try { await run(); } finally { server.kill(); }
  // 하나라도 재현되면 회귀다. 실패로 끝내야 npm test 가 잡아낸다.
  console.log(confirmed
    ? `\n결함 ${confirmed}건이 되살아났습니다 (기각 ${refuted}건)`
    : `\n전부 통과 — 재현되는 결함 없음 (${refuted}건 확인)`);
  process.exit(confirmed ? 1 : 0);
}

async function run() {
  console.log('\n[1] 방송자가 재연결하면 원래 방으로 돌아오는가');
  {
    /* 고친 클라이언트는 WELCOME 에서 받은 코드를 hello 에 심어두고 재연결한다.
       여기서도 똑같이 흉내 내서, 서버가 그 사람을 원래 방의 방송자로 되돌리는지 본다. */
    const key = 'host-machine-1';
    const a = await open({ role: P.ROLE.HOST, name: '낙타우유', room: '', clientId: key, aspect: 16 / 9 });
    const code = a.welcome.room.code;

    const viewer = await open({ role: P.ROLE.VIEWER, name: '김훈수', room: code, clientId: 'viewer-1' });

    a.ws.terminate();          // 방송자 쪽 네트워크가 잠깐 끊긴 상황
    await sleep(300);
    const b = await open({ role: P.ROLE.HOST, name: '낙타우유', room: code, clientId: key, aspect: 16 / 9 });

    verdict('방송자 재연결 → 방 코드가 바뀜', b.welcome.room.code !== code,
      `${code} → ${b.welcome.room.code}`);
    verdict('재연결한 방송자가 기존 시청자와 갈라짐',
      !b.welcome.members.some((m) => m.name === '김훈수'),
      `같은 방 인원 ${b.welcome.members.length}명`);

    // 방을 연 사람이 아닌 제3자는 빈 방송자 자리를 가로챌 수 없어야 한다.
    b.ws.terminate();
    await sleep(300);
    const thief = await open({ role: P.ROLE.HOST, name: '가로채기', room: code, clientId: 'someone-else' });
    verdict('남이 방송자 자리를 가로챌 수 있음', !!thief.welcome && !thief.error,
      thief.error ? thief.error.message : '가로채기 성공');

    viewer.ws.close(); thief.ws?.close();
    await sleep(150);
  }

  console.log('\n[2] MAX_STROKES 로 밀려난 낙서를 클라이언트에 알려주는가');
  {
    const host = await open({ role: P.ROLE.HOST, name: '방송자', room: 'MAXTST', aspect: 16 / 9 });
    const peer = await open({ role: P.ROLE.VIEWER, name: '구경꾼', room: 'MAXTST' });

    const hid = host.welcome.you.id;
    const over = P.MAX_STROKES + 25;
    for (let i = 0; i < over; i++) {
      host.ws.send(JSON.stringify({
        t: P.C.STROKE_BEGIN, id: `${hid}|m${i}`, tool: 'pen',
        color: '#ffd23f', width: P.WIDTHS[1], pts: [[0.5, 0.5]],
      }));
      host.ws.send(JSON.stringify({ t: P.C.STROKE_END, id: `${hid}|m${i}` }));
    }
    await sleep(800);

    const begins = peer.inbox.filter((m) => m.t === P.S.STROKE_BEGIN).length;
    const removed = peer.inbox.filter((m) => m.t === P.S.STROKE_REMOVED)
      .reduce((n, m) => n + m.ids.length, 0);
    const held = begins - removed; // 계속 붙어 있던 사람이 실제로 들고 있는 수

    verdict('밀려난 낙서를 알려주지 않아 클라이언트가 무한히 쌓임',
      begins > P.MAX_STROKES && removed === 0,
      `받은 begin ${begins}개 / removed ${removed}개 → 보유 ${held}개 (상한 ${P.MAX_STROKES})`);

    // 늦게 들어온 사람과 계속 있던 사람이 같은 그림을 봐야 한다
    const late = await open({ role: P.ROLE.VIEWER, name: '지각생', room: 'MAXTST' });
    verdict('늦게 온 사람과 보이는 낙서 수가 다름',
      late.welcome.strokes.length !== held,
      `지각생 ${late.welcome.strokes.length}개 vs 계속 있던 사람 ${held}개`);

    host.ws.close(); peer.ws.close(); late.ws.close();
    await sleep(150);
  }

  console.log('\n[3] 한 낙서의 점 배열에 상한이 있는가');
  {
    const host = await open({ role: P.ROLE.HOST, name: '방송자', room: 'PTSTST', aspect: 16 / 9 });
    const fatId = `${host.welcome.you.id}|fat`;
    host.ws.send(JSON.stringify({
      t: P.C.STROKE_BEGIN, id: fatId, tool: 'pen', color: '#ffd23f',
      width: P.WIDTHS[1], pts: [[0, 0]],
    }));
    const chunk = Array.from({ length: 400 }, (_, i) => [i / 400, 0.5]);
    for (let i = 0; i < 50; i++) {
      host.ws.send(JSON.stringify({ t: P.C.STROKE_POINT, id: fatId, pts: chunk }));
    }
    await sleep(700);

    const late = await open({ role: P.ROLE.VIEWER, name: '지각생', room: 'PTSTST' });
    const fat = late.welcome.strokes.find((s) => s.id === fatId);
    const bytes = Buffer.byteLength(JSON.stringify(late.welcome));
    verdict('한 낙서의 점이 무제한으로 쌓임', fat.pts.length > 10000,
      `점 ${fat.pts.length}개 · 신규 접속자가 받는 welcome ${(bytes / 1024).toFixed(0)} KB`);

    host.ws.close(); late.ws.close();
    await sleep(150);
  }

  console.log('\n[4] 방 코드를 틀렸을 때 서버가 연결을 끊는가 (무제한 시도 가능?)');
  {
    const ws = new WebSocket(URL);
    await new Promise((r) => ws.once('open', r));
    let errors = 0;
    ws.on('message', (raw) => { if (JSON.parse(raw.toString()).t === P.S.ERROR) errors++; });
    for (let i = 0; i < 200; i++) {
      ws.send(JSON.stringify({ t: P.C.HELLO, role: P.ROLE.VIEWER, name: 'x', room: 'ZZZZZZ' }));
    }
    await sleep(600);
    verdict('한 소켓에서 방 코드를 무한히 시도할 수 있음',
      errors >= 100 && ws.readyState === WebSocket.OPEN,
      `틀린 시도 ${errors}회에도 연결 유지`);
    ws.close();
    await sleep(150);
  }

  console.log('\n[5] 방송자가 잠근 채 나가면 남은 사람이 풀 수 있는가');
  {
    const host = await open({ role: P.ROLE.HOST, name: '방송자', room: 'LOCKED', aspect: 16 / 9 });
    const viewer = await open({ role: P.ROLE.VIEWER, name: '구경꾼', room: 'LOCKED' });
    host.ws.send(JSON.stringify({ t: P.C.LOCK_SET, locked: true }));
    await sleep(200);
    host.ws.terminate();
    await sleep(300);

    viewer.inbox.length = 0;
    viewer.ws.send(JSON.stringify({ t: P.C.LOCK_SET, locked: false }));
    viewer.ws.send(JSON.stringify({
      t: P.C.STROKE_BEGIN, id: `${viewer.welcome.you.id}|try`, tool: 'pen',
      color: '#ffd23f', width: P.WIDTHS[1], pts: [[0.5, 0.5]],
    }));
    await sleep(300);
    const stillLocked = viewer.inbox.some((m) => m.t === P.S.ERROR && /잠갔/.test(m.message));
    verdict('방송자가 잠근 채 나가면 아무도 못 푸는 방이 됨', stillLocked);
    viewer.ws.close();
    await sleep(150);
  }

  console.log('\n[6] 남의 stroke id 를 선점해서 그리기를 막을 수 있는가');
  {
    const host = await open({ role: P.ROLE.HOST, name: '방송자', room: 'DUPTST', aspect: 16 / 9 });
    const attacker = await open({ role: P.ROLE.VIEWER, name: '방해꾼', room: 'DUPTST' });
    const victim = await open({ role: P.ROLE.VIEWER, name: '피해자', room: 'DUPTST' });

    const victimId = victim.welcome.you.id;
    const clash = `${victimId}|clash`; // 피해자의 이름표를 흉내 낸 id

    attacker.ws.send(JSON.stringify({
      t: P.C.STROKE_BEGIN, id: clash, tool: 'pen', color: '#ff5c5c',
      width: P.WIDTHS[1], pts: [[0.1, 0.1]],
    }));
    await sleep(200);
    host.inbox.length = 0;
    victim.ws.send(JSON.stringify({
      t: P.C.STROKE_BEGIN, id: clash, tool: 'pen', color: '#ffd23f',
      width: P.WIDTHS[1], pts: [[0.9, 0.9]],
    }));
    victim.ws.send(JSON.stringify({ t: P.C.STROKE_POINT, id: clash, pts: [[0.8, 0.8], [0.7, 0.7]] }));
    await sleep(300);

    const gotPoints = host.inbox.some((m) => m.t === P.S.STROKE_POINT);
    verdict('남의 이름표로 id 를 선점해 그리기를 막을 수 있음', !gotPoints,
      `방송자가 받은 것: ${[...new Set(host.inbox.map((m) => m.t))].join(', ') || '없음'}`);

    host.ws.close(); attacker.ws.close(); victim.ws.close();
    await sleep(150);
  }
}

main().catch((e) => { console.error('터짐:', e.message); process.exit(1); });
