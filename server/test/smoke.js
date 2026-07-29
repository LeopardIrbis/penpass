'use strict';
/* 릴레이를 실제로 띄우고 방송자 1 + 시청자 2로 한 판 돌려본다.
   실행: node server/test/smoke.js */

const { spawn } = require('child_process');
const path = require('path');
const WebSocket = require('ws');
const P = require('../../shared/protocol.js');

const PORT = 8799;
const URL = `ws://127.0.0.1:${PORT}`;

let failures = 0;
function check(label, ok, detail) {
  if (ok) {
    console.log(`  ok   ${label}`);
  } else {
    failures++;
    console.log(`  FAIL ${label}${detail ? ` — ${detail}` : ''}`);
  }
}

/** 메시지를 모아두고 조건이 맞을 때까지 기다리는 얇은 클라이언트. */
class Client {
  constructor(name) {
    this.name = name;
    this.inbox = [];
    this.ws = new WebSocket(URL);
    this.ready = new Promise((resolve, reject) => {
      this.ws.once('open', resolve);
      this.ws.once('error', reject);
    });
    this.ws.on('message', (raw) => this.inbox.push(JSON.parse(raw.toString())));
  }
  send(t, payload) { this.ws.send(JSON.stringify({ t, ...(payload || {}) })); }
  /** 조건을 만족하는 첫 메시지를 기다린다. 이미 와 있으면 즉시 준다. */
  wait(predicate, label, timeout = 2500) {
    return new Promise((resolve, reject) => {
      const hit = this.inbox.find(predicate);
      if (hit) return resolve(hit);
      const started = Date.now();
      const iv = setInterval(() => {
        const m = this.inbox.find(predicate);
        if (m) { clearInterval(iv); resolve(m); }
        else if (Date.now() - started > timeout) {
          clearInterval(iv);
          reject(new Error(`${this.name}: "${label}" 을(를) 못 받음`));
        }
      }, 10);
    });
  }
  last(t) { return [...this.inbox].reverse().find((m) => m.t === t); }
  /** 낙서 id 는 자기 이름표 아래에서만 만들 수 있다. 서버가 그렇게 강제한다. */
  sid(name) { return `${this.last(P.S.WELCOME).you.id}|${name}`; }
  close() { this.ws.close(); }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const near = (a, b, eps = 1e-6) => Math.abs(a - b) <= eps;

async function main() {
  const server = spawn(process.execPath, [path.join(__dirname, '..', 'src', 'index.js')], {
    env: { ...process.env, PORT: String(PORT) },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  await new Promise((resolve, reject) => {
    server.stdout.on('data', (b) => { if (b.toString().includes('대기 중')) resolve(); });
    setTimeout(() => reject(new Error('서버가 안 뜸')), 5000);
  });

  try {
    await run();
  } finally {
    server.kill();
  }

  console.log(failures ? `\n실패 ${failures}건` : '\n전부 통과');
  process.exit(failures ? 1 : 0);
}

async function run() {
  // ── 방 생성 ────────────────────────────────────────────────
  console.log('\n방 만들기');
  const host = new Client('host');
  await host.ready;
  host.send(P.C.HELLO, { role: P.ROLE.HOST, name: '낙타우유', aspect: 16 / 9 });
  const welcome = await host.wait((m) => m.t === P.S.WELCOME, 'welcome');
  const code = welcome.room.code;
  check('방 코드 6자리 발급', /^[A-Z0-9]{6}$/.test(code), code);
  check('방송자로 인식', welcome.you.role === P.ROLE.HOST);

  // ── 시청자 입장 ────────────────────────────────────────────
  console.log('\n시청자 입장');
  const kim = new Client('kim');
  const jae = new Client('jae');
  await Promise.all([kim.ready, jae.ready]);
  kim.send(P.C.HELLO, { role: P.ROLE.VIEWER, name: '김훈수', room: code });
  jae.send(P.C.HELLO, { role: P.ROLE.VIEWER, name: '재봉틀', room: code.toLowerCase() });
  await kim.wait((m) => m.t === P.S.WELCOME, 'welcome');
  await jae.wait((m) => m.t === P.S.WELCOME, 'welcome');
  check('소문자 코드도 통함', !!jae.last(P.S.WELCOME));

  const roster = await host.wait(
    (m) => m.t === P.S.MEMBERS && m.members.length === 3, '3인 명부');
  check('방송자가 3명을 봄', roster.members.length === 3);

  const bad = new Client('bad');
  await bad.ready;
  bad.send(P.C.HELLO, { role: P.ROLE.VIEWER, name: '길잃음', room: 'ZZZZZZ' });
  const err = await bad.wait((m) => m.t === P.S.ERROR, '없는 방 오류');
  check('없는 방은 거절', /없습니다/.test(err.message));
  bad.close();

  // 주소만 알면 들어갈 수 있어야 한다. 코드를 따로 주고받는 건 군더더기다.
  const noCode = new Client('nocode');
  await noCode.ready;
  noCode.send(P.C.HELLO, { role: P.ROLE.VIEWER, name: '코드없음' });
  const joined = await noCode.wait((m) => m.t === P.S.WELCOME || m.t === P.S.ERROR, '코드 없이 입장');
  check('코드 없이 주소만으로 들어감', joined.t === P.S.WELCOME && joined.room.code === code,
    joined.message || joined.room?.code);
  noCode.close();
  await sleep(150);

  // ── 들어온 사람은 바로 그린다 ───────────────────────────────
  // 방 코드를 아는 사람만 들어오므로 따로 허락받을 필요가 없다.
  console.log('\n들어오면 바로 그리기');
  // 받은편지함은 중간중간 비우므로 id 는 지금 한 번만 붙잡아 둔다.
  const kimId = kim.last(P.S.WELCOME).you.id;
  const jaeId = jae.last(P.S.WELCOME).you.id;
  const hostId = host.last(P.S.WELCOME).you.id;
  const S = (n) => `${kimId}|${n}`;  // 김훈수의 낙서 id
  const J = (n) => `${jaeId}|${n}`;  // 재봉틀
  const H = (n) => `${hostId}|${n}`; // 방송자
  kim.send(P.C.STROKE_BEGIN, { id: S('s-now'), tool: 'pen', color: '#ffd23f', width: P.WIDTHS[1], pts: [[0.1, 0.1]] });
  const straight = await host.wait((m) => m.t === P.S.STROKE_BEGIN, '허락 없이 그린 선');
  check('요청·수락 없이 바로 그려짐', straight.stroke.id === S('s-now'));
  check('작성자가 김훈수', straight.stroke.authorId === kimId);
  kim.send(P.C.STROKE_END, { id: S('s-now') });

  // 두 명이 동시에 그려도 서로를 막지 않는다.
  jae.send(P.C.STROKE_BEGIN, { id: J('j-now'), tool: 'pen', color: '#5980a6', width: P.WIDTHS[1], pts: [[0.8, 0.8]] });
  const both = await host.wait((m) => m.t === P.S.STROKE_BEGIN && m.stroke.id === J('j-now'), '두번째 사람');
  check('동시에 여러 명이 그릴 수 있음', both.stroke.authorId !== kimId);
  jae.send(P.C.STROKE_END, { id: J('j-now') });

  // 남의 이름표를 흉내 낸 id 는 아예 받지 않는다.
  host.inbox.length = 0;
  jae.send(P.C.STROKE_BEGIN, { id: S('forged'), tool: 'pen', color: '#ff5c5c', width: P.WIDTHS[1], pts: [[0.3, 0.3]] });
  await sleep(120);
  check('남의 이름표로 만든 낙서 id 는 거부', !host.inbox.some((m) => m.t === P.S.STROKE_BEGIN));
  kim.send(P.C.STROKE_UNDO, {});
  jae.send(P.C.STROKE_UNDO, {});
  await sleep(120);
  host.inbox.length = 0;

  // ── 그리기 ─────────────────────────────────────────────────
  console.log('\n그리기');
  kim.send(P.C.STROKE_BEGIN, {
    id: S('s1'), tool: 'pen', color: '#ffd23f', width: P.WIDTHS[1], pts: [[0.2, 0.3]],
  });
  const begun = await host.wait((m) => m.t === P.S.STROKE_BEGIN, '선 시작');
  check('선이 방송자에게 도착', begun.stroke.id === S('s1'));
  check('작성자가 붙음', begun.stroke.authorId === kimId);

  kim.send(P.C.STROKE_POINT, { id: S('s1'), pts: [[0.25, 0.35], [0.3, 0.4]] });
  const pointed = await host.wait((m) => m.t === P.S.STROKE_POINT, '점 추가');
  check('점 2개 전달', pointed.pts.length === 2);
  kim.send(P.C.STROKE_END, { id: S('s1') });
  await host.wait((m) => m.t === P.S.STROKE_END, '선 끝');

  // 범위 밖 좌표는 잘려 들어간다.
  kim.send(P.C.STROKE_BEGIN, {
    id: S('s2'), tool: 'rect', color: '#ff5c5c', width: 999, pts: [[-3, 0.5], [2, 0.6]],
  });
  const clamped = await host.wait((m) => m.t === P.S.STROKE_BEGIN && m.stroke.id === S('s2'), '사각형');
  check('0~1 밖 좌표는 잘림', clamped.stroke.pts[0][0] === 0 && clamped.stroke.pts[1][0] === 1,
    JSON.stringify(clamped.stroke.pts));
  check('이상한 굵기는 기본값으로', clamped.stroke.width === P.WIDTHS[1]);

  // 사각형을 끌고 있는 동안 점이 쌓이면 안 된다.
  for (let i = 0; i < 20; i++) {
    kim.send(P.C.STROKE_POINT, { id: S('s2'), pts: [[0.6, 0.5 + i * 0.005]] });
  }
  await sleep(120);

  // ── 늦게 들어온 사람이 현재 화면을 그대로 본다 ──────────────
  const late = new Client('late');
  await late.ready;
  late.send(P.C.HELLO, { role: P.ROLE.VIEWER, name: '지각생', room: code });
  const lateWelcome = await late.wait((m) => m.t === P.S.WELCOME, 'welcome');
  check('늦게 와도 기존 낙서를 받음', lateWelcome.strokes.length === 2, `${lateWelcome.strokes.length}개`);
  check('종횡비도 같이 받음', Math.abs(lateWelcome.room.hostAspect - 16 / 9) < 1e-6);

  const storedRect = lateWelcome.strokes.find((s) => s.id === S('s2'));
  check('사각형은 점 2개만 저장', storedRect.pts.length === 2, `${storedRect.pts.length}개`);
  check('사각형 끝점은 마지막으로 끈 자리', near(storedRect.pts[1][1], 0.595),
    JSON.stringify(storedRect.pts[1]));
  const storedPen = lateWelcome.strokes.find((s) => s.id === S('s1'));
  check('펜 선은 점을 모두 보존', storedPen.pts.length === 3, `${storedPen.pts.length}개`);

  // ── 실행취소 ───────────────────────────────────────────────
  console.log('\n지우기');
  kim.send(P.C.STROKE_UNDO, {});
  const undone = await host.wait((m) => m.t === P.S.STROKE_REMOVED, '실행취소');
  check('마지막 것 하나만 지워짐', undone.ids.length === 1 && undone.ids[0] === S('s2'));

  // 남의 것은 못 지운다.
  jae.send(P.C.STROKE_UNDO, {});
  await sleep(100);
  const removals = host.inbox.filter((m) => m.t === P.S.STROKE_REMOVED);
  check('남의 낙서는 실행취소로 안 지워짐', removals.length === 1);

  // 시청자의 "모두 지우기"는 자기 것만.
  host.send(P.C.STROKE_BEGIN, { id: H('h1'), tool: 'pen', color: '#5980a6', width: P.WIDTHS[0], pts: [[0.7, 0.7]] });
  await kim.wait((m) => m.t === P.S.STROKE_BEGIN && m.stroke.id === H('h1'), '방송자 선');
  kim.send(P.C.CLEAR_ALL, { scope: 'all' }); // 시청자가 all을 보내도 자기 것만 지워져야 한다
  const mineOnly = await host.wait(
    (m) => m.t === P.S.STROKE_REMOVED && m.ids.includes(S('s1')), '내 것만 지움');
  check('시청자의 전체지우기는 자기 것만', !mineOnly.ids.includes(H('h1')), JSON.stringify(mineOnly.ids));

  // 방송자의 모두 지우기는 진짜 전부.
  host.send(P.C.CLEAR_ALL, { scope: 'all' });
  await kim.wait((m) => m.t === P.S.CLEARED, '전체 지움');
  const after = new Client('after');
  await after.ready;
  after.send(P.C.HELLO, { role: P.ROLE.VIEWER, name: '나중', room: code });
  const afterWelcome = await after.wait((m) => m.t === P.S.WELCOME, 'welcome');
  check('전체 지우기 후엔 낙서 0개', afterWelcome.strokes.length === 0);

  // ── 잠금 ───────────────────────────────────────────────────
  console.log('\n잠금');
  host.send(P.C.LOCK_SET, { locked: true });
  await kim.wait((m) => m.t === P.S.LOCK && m.locked, '잠금 알림');
  kim.inbox.length = 0;
  kim.send(P.C.STROKE_BEGIN, { id: S('s3'), tool: 'pen', color: '#ffd23f', width: P.WIDTHS[1], pts: [[0.5, 0.5]] });
  const lockErr = await kim.wait((m) => m.t === P.S.ERROR, '잠금 중 거부');
  check('잠그면 시청자는 못 그림', /잠갔습니다/.test(lockErr.message), lockErr.message);

  host.inbox.length = 0;
  host.send(P.C.STROKE_BEGIN, { id: H('h2'), tool: 'pen', color: '#5980a6', width: P.WIDTHS[1], pts: [[0.5, 0.5]] });
  await sleep(80);
  check('잠가도 방송자는 그릴 수 있음', !host.inbox.some((m) => m.t === P.S.ERROR));

  host.send(P.C.LOCK_SET, { locked: false });
  await kim.wait((m) => m.t === P.S.LOCK && !m.locked, '잠금 해제');
  kim.inbox.length = 0;
  kim.send(P.C.STROKE_BEGIN, { id: S('s4'), tool: 'pen', color: '#ffd23f', width: P.WIDTHS[1], pts: [[0.4, 0.4]] });
  await sleep(120);
  check('풀면 다시 그릴 수 있음', !kim.inbox.some((m) => m.t === P.S.ERROR));

  // ── 권한 위조 ──────────────────────────────────────────────
  console.log('\n권한');
  jae.inbox.length = 0;
  jae.send(P.C.LOCK_SET, { locked: true });
  await sleep(120);
  check('시청자는 잠글 수 없음', !jae.inbox.some((m) => m.t === P.S.LOCK && m.locked));

  jae.inbox.length = 0;
  jae.send(P.C.CLEAR_ALL, { scope: 'all' });
  await sleep(80);
  check('시청자의 전체지우기는 CLEARED를 못 만듦', !jae.inbox.some((m) => m.t === P.S.CLEARED));

  // ── 나가기 ─────────────────────────────────────────────────
  console.log('\n나가기');
  kim.close();
  const afterLeave = await host.wait(
    (m) => m.t === P.S.MEMBERS && !m.members.some((x) => x.name === '김훈수'), '명부에서 빠짐');
  check('나가면 명부에서 빠짐', !afterLeave.members.some((x) => x.name === '김훈수'));

  jae.close(); late.close(); after.close(); host.close();
  await sleep(100);
}

main().catch((err) => {
  console.error('\n터짐:', err.message);
  process.exit(1);
});
