'use strict';
/* 개발용 가짜 방송자. 방 PENPAS 를 만들고, 낙서 몇 개를 미리 그려두고,
   펜을 요청하는 시청자에게 바로 넘겨준다. 브라우저에서 시청자 화면을 볼 때 쓴다.
   실행: node tools/fake-host.js */

const WebSocket = require('ws');
const P = require('../shared/protocol.js');

const URL = process.env.RELAY || 'ws://127.0.0.1:8787';
const ROOM = 'PENPAS';

const ws = new WebSocket(URL);
const send = (t, payload) => ws.send(JSON.stringify({ t, ...(payload || {}) }));

ws.on('open', () => {
  send(P.C.HELLO, { role: P.ROLE.HOST, name: '낙타우유', room: ROOM, aspect: 16 / 9 });
});

ws.on('message', (raw) => {
  const m = JSON.parse(raw.toString());

  if (m.t === P.S.WELCOME) {
    console.log(`방 ${m.room.code} 준비됨 — 시청자로 붙어보세요`);
    seed();
  }

  if (m.t === P.S.PEN && m.requests.length) {
    console.log('펜 요청 수락:', m.requests[0]);
    send(P.C.PEN_GRANT, { memberId: m.requests[0] });
  }

  if (m.t === P.S.STROKE_BEGIN) {
    console.log('선 받음:', m.stroke.tool, m.stroke.color, `점 ${m.stroke.pts.length}개`);
  }
  if (m.t === P.S.ERROR) console.error('오류:', m.message);
});

ws.on('error', (e) => console.error('붙지 못함:', e.message));

/** 목업 1a와 같은 낙서를 미리 깔아둔다. */
function seed() {
  // "이 탄창들 전부 파세요" 자리의 빨간 사각형
  send(P.C.STROKE_BEGIN, {
    id: 'seed-rect', tool: P.TOOL.RECT, color: '#ff5c5c', width: P.WIDTHS[1],
    pts: [[0.728, 0.472], [0.897, 0.600]],
  });
  send(P.C.STROKE_END, { id: 'seed-rect' });

  // 노란 동그라미 — 손으로 그린 티가 나게 살짝 찌그러뜨린다
  const pts = [];
  for (let i = 0; i <= 44; i++) {
    const a = (i / 44) * Math.PI * 2;
    const wob = 1 + Math.sin(a * 3) * 0.05;
    pts.push([
      round4(0.699 + Math.cos(a) * 0.041 * wob),
      round4(0.836 + Math.sin(a) * 0.063 * wob),
    ]);
  }
  send(P.C.STROKE_BEGIN, { id: 'seed-circle', tool: P.TOOL.PEN, color: '#ffd23f', width: P.WIDTHS[1], pts: pts.slice(0, 1) });
  send(P.C.STROKE_POINT, { id: 'seed-circle', pts: pts.slice(1) });
  send(P.C.STROKE_END, { id: 'seed-circle' });

  // 화살표
  const arrow = [[0.568, 0.667], [0.614, 0.727], [0.643, 0.778], [0.668, 0.812]];
  send(P.C.STROKE_BEGIN, { id: 'seed-arrow', tool: P.TOOL.PEN, color: '#ffd23f', width: P.WIDTHS[1], pts: arrow.slice(0, 1) });
  send(P.C.STROKE_POINT, { id: 'seed-arrow', pts: arrow.slice(1) });
  send(P.C.STROKE_END, { id: 'seed-arrow' });

  console.log('낙서 3개 깔아둠');
}

function round4(n) { return Math.round(n * 10000) / 10000; }
