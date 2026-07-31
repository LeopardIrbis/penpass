'use strict';
/* 터널이 실제로 인터넷 길을 뚫는지 확인한다.

   공유기 뒤에서는 이 PC 주소(192.168.x.x)로 아무도 못 들어온다. 포트포워딩을
   시키는 건 공유기마다 달라 답이 없으므로, 밖으로 나가는 연결만으로 길을 만든다.
   여기서 확인하는 건 "그 wss:// 주소로 진짜 방에 들어가지는가" 하나다.

   실행: npm run test:tunnel */

const path = require('path');

const ROOT = path.join(__dirname, '..');
const WebSocket = require(path.join(ROOT, 'node_modules', 'ws'));
const { createRelay } = require(path.join(ROOT, 'server', 'src', 'relay.js'));
const P = require(path.join(ROOT, 'shared', 'protocol.js'));

const PORT = 8793;

let failures = 0;
const check = (label, ok, detail) => {
  if (ok) console.log(`  ok   ${label}`);
  else { failures++; console.log(`  FAIL ${label}${detail ? ` — ${detail}` : ''}`); }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* main/tunnel.js 는 electron 의 app 을 쓴다. 여기선 창 없이 돌리므로
   포장 여부만 흉내 내면 나머지는 그대로 쓸 수 있다. */
require.cache[require.resolve('electron')] = {
  id: 'electron', filename: 'electron', loaded: true,
  exports: { app: { isPackaged: false } },
};
const { createTunnel } = require(path.join(ROOT, 'overlay', 'src', 'main', 'tunnel.js'));

async function main() {
  const seen = [];
  const tunnel = createTunnel((s) => seen.push(s.status));

  check('cloudflared 가 앱에 들어 있다', tunnel.available(),
    'npm run fetch:cloudflared 로 받으세요');
  if (!tunnel.available()) { console.log('\n실패 1건'); process.exit(1); }

  const relay = createRelay({ quiet: true });
  await relay.listen(PORT);

  console.log('  ...   터널 여는 중 (십여 초 걸립니다)');
  const started = await tunnel.start(PORT);
  check('터널이 주소를 내놓는다', started.ok && /^wss:\/\/.+\.trycloudflare\.com$/.test(started.url || ''),
    started.url || started.message);

  if (started.ok) {
    /* 주소를 받아도 DNS 가 서기까지 몇 초 걸린다. tunnel.js 가 그걸 기다렸다가
       'ready' 를 내는지가 핵심이다 — 안 기다리면 친구가 ENOTFOUND 를 본다. */
    check('DNS 가 설 때까지 기다렸다 알려준다', seen.includes('settling'), seen.join(' → '));

    let welcome = null;
    for (let i = 0; i < 5 && !welcome; i++) {
      welcome = await new Promise((resolve) => {
        const ws = new WebSocket(started.url);
        const done = (v) => { try { ws.close(); } catch { /* 이미 닫힘 */ } resolve(v); };
        const t = setTimeout(() => done(null), 12000);
        ws.on('open', () => ws.send(JSON.stringify({
          t: P.C.HELLO, role: P.ROLE.HOST, name: '터널시험', clientId: 'probe',
        })));
        ws.on('message', (raw) => { clearTimeout(t); done(JSON.parse(raw.toString())); });
        ws.on('error', () => { clearTimeout(t); done(null); });
      });
      if (!welcome) await sleep(3000);
    }
    check('터널 너머에서 방에 들어가진다', welcome && welcome.t === P.S.WELCOME,
      welcome ? `${welcome.t} ${welcome.message || ''}` : '응답 없음');
    check('방 코드까지 받았다', !!(welcome && welcome.room && welcome.room.code));
  }

  tunnel.stop();
  check('끄면 상태가 돌아온다', tunnel.state.status === 'off', tunnel.state.status);
  await relay.close();

  console.log(failures ? `\n실패 ${failures}건` : '\n터널 검증 통과');
  process.exit(failures ? 1 : 0);
}

main().catch((err) => { console.error('\n터짐:', err.message); process.exit(1); });
