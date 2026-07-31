'use strict';
/* 방송자가 공유기 뒤에 있을 때의 경로를 릴레이 수준에서 지킨다.
   시청자가 방을 열고 → 방송자가 코드 없이 붙으면 → 같은 방이어야 한다.

   실제로 겪은 사고: 방송자는 코드가 없으면 무조건 새 방을 만들었고,
   둘이 각자 다른 방에 앉아 "닿지 못했습니다"만 봤다.

   실행: node server/test/vacant-host.test.js */

const { createRelay } = require('../src/relay.js');
const P = require('../../shared/protocol.js');
const WebSocket = require('ws');

const PORT = 8801;
const URL = `ws://127.0.0.1:${PORT}`;

let failures = 0;
const check = (label, ok, detail) => {
  if (ok) console.log(`  ok   ${label}`);
  else { failures++; console.log(`  FAIL ${label}${detail ? ` — ${detail}` : ''}`); }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class Client {
  constructor(name) {
    this.name = name;
    this.inbox = [];
    this.ws = new WebSocket(URL);
    this.ready = new Promise((res, rej) => { this.ws.once('open', res); this.ws.once('error', rej); });
    this.ws.on('message', (raw) => this.inbox.push(JSON.parse(raw.toString())));
  }
  send(t, payload) { this.ws.send(JSON.stringify({ t, ...(payload || {}) })); }
  wait(pred, label, timeout = 2500) {
    return new Promise((resolve, reject) => {
      const started = Date.now();
      const iv = setInterval(() => {
        const m = this.inbox.find(pred);
        if (m) { clearInterval(iv); resolve(m); }
        else if (Date.now() - started > timeout) {
          clearInterval(iv); reject(new Error(`${this.name}: "${label}" 못 받음`));
        }
      }, 10);
    });
  }
  close() { this.ws.close(); }
}

const hello = (c, extra) => c.send(P.C.HELLO, { name: c.name, clientId: c.name, ...extra });

async function main() {
  const relay = createRelay({ quiet: true });
  await relay.listen(PORT);

  // ── 시청자가 방을 연다 ─────────────────────────────────────
  const opener = new Client('방연사람');
  await opener.ready;
  hello(opener, { role: P.ROLE.VIEWER, openRoom: true });
  const w1 = await opener.wait((m) => m.t === P.S.WELCOME || m.t === P.S.ERROR, 'welcome');
  check('서버를 켠 시청자는 방을 만들 수 있다', w1.t === P.S.WELCOME, w1.message);
  const code = w1.t === P.S.WELCOME ? w1.room.code : null;
  check('방송자 자리는 비어 있다',
    w1.t === P.S.WELCOME && !w1.members.some((m) => m.role === P.ROLE.HOST));

  // ── 방송자가 코드 없이 붙는다 ──────────────────────────────
  const streamer = new Client('방송하는사람');
  await streamer.ready;
  hello(streamer, { role: P.ROLE.HOST });
  const w2 = await streamer.wait((m) => m.t === P.S.WELCOME || m.t === P.S.ERROR, 'welcome');
  check('방송자가 새 방을 만들지 않고 빈 자리를 채운다',
    w2.t === P.S.WELCOME && w2.room.code === code,
    w2.t === P.S.WELCOME ? `${w2.room.code} ≠ ${code}` : w2.message);
  check('둘이 같은 방에 있다', w2.t === P.S.WELCOME && w2.members.length === 2,
    w2.t === P.S.WELCOME ? `${w2.members.length}명` : w2.message);

  // ── 방을 안 연 시청자는 빈 서버에서 기다려야 한다 ──────────
  const relay2 = createRelay({ quiet: true });
  await relay2.listen(PORT + 1);
  const lonely = new WebSocket(`ws://127.0.0.1:${PORT + 1}`);
  await new Promise((r) => lonely.once('open', r));
  const got = new Promise((res) => lonely.once('message', (raw) => res(JSON.parse(raw.toString()))));
  lonely.send(JSON.stringify({ t: P.C.HELLO, role: P.ROLE.VIEWER, name: '그냥시청자', clientId: 'v9' }));
  const m3 = await got;
  check('남의 주소에 붙는 시청자는 빈 방을 만들지 않는다',
    m3.t === P.S.ERROR && /열린 방이 없습니다/.test(m3.message || ''),
    `${m3.t} ${m3.message || ''}`);
  lonely.close();

  // ── 방송자가 이미 있으면 두 번째 방송자는 못 들어온다 ──────
  const second = new Client('끼어든사람');
  await second.ready;
  hello(second, { role: P.ROLE.HOST });
  const m4 = await second.wait((m) => m.t === P.S.WELCOME || m.t === P.S.ERROR, '응답');
  check('방송자 자리가 찼으면 새 방을 만든다',
    m4.t === P.S.WELCOME && m4.room.code !== code,
    m4.t === P.S.WELCOME ? `같은 방 ${m4.room.code}` : m4.message);

  opener.close(); streamer.close(); second.close();
  await sleep(120);
  await relay.close(); await relay2.close();

  console.log(failures ? `\n실패 ${failures}건` : '\n빈 방송자 자리 검증 통과');
  process.exit(failures ? 1 : 0);
}

main().catch((err) => { console.error('\n터짐:', err.message); process.exit(1); });
