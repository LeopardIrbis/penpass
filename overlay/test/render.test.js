'use strict';
/* 좌표 매핑과 그리기 호출을 검증한다. 창이 없어도 돌아야 하므로
   2D 컨텍스트는 호출을 받아 적는 가짜를 쓴다.
   실행: node overlay/test/render.test.js */

const P = require('../../shared/protocol.js');
const R = require('../../shared/render.js');

let failures = 0;
function check(label, ok, detail) {
  if (ok) console.log(`  ok   ${label}`);
  else { failures++; console.log(`  FAIL ${label}${detail ? ` — ${detail}` : ''}`); }
}
const near = (a, b, eps = 0.5) => Math.abs(a - b) <= eps;

/** 캔버스 2D 흉내 — 호출을 순서대로 적어둔다. */
function fakeCtx() {
  const ops = [];
  const ctx = {
    ops,
    save: () => ops.push(['save']),
    restore: () => ops.push(['restore']),
    beginPath: () => ops.push(['beginPath']),
    moveTo: (x, y) => ops.push(['moveTo', x, y]),
    lineTo: (x, y) => ops.push(['lineTo', x, y]),
    quadraticCurveTo: (a, b, c, d) => ops.push(['quad', a, b, c, d]),
    stroke: () => ops.push(['stroke']),
    strokeRect: (x, y, w, h) => ops.push(['strokeRect', x, y, w, h]),
    fillRect: (x, y, w, h) => ops.push(['fillRect', x, y, w, h]),
    arc: (x, y, r) => ops.push(['arc', x, y, r]),
    fill: () => ops.push(['fill']),
    fillText: (t, x, y) => ops.push(['fillText', t, x, y]),
    measureText: (t) => ({ width: t.length * 6 }),
    clearRect: (x, y, w, h) => ops.push(['clearRect', x, y, w, h]),
    setLineDash: (d) => ops.push(['dash', d.join(',')]),
  };
  // 대입되는 속성들은 마지막 값만 기억한다.
  for (const k of ['strokeStyle', 'fillStyle', 'lineWidth', 'lineCap', 'lineJoin',
    'shadowColor', 'shadowBlur', 'globalAlpha', 'font']) {
    let v;
    Object.defineProperty(ctx, k, {
      get: () => v,
      set: (nv) => { v = nv; ops.push(['set', k, nv]); },
    });
  }
  return ctx;
}
const find = (ops, name) => ops.find((o) => o[0] === name);
const findAll = (ops, name) => ops.filter((o) => o[0] === name);
const lastSet = (ops, key) => [...ops].reverse().find((o) => o[0] === 'set' && o[1] === key)?.[2];

console.log('\n기준면 레터박스');
{
  // 시청자 영역이 방송 화면보다 넓으면 좌우가 남는다 (필러박스)
  const wide = P.fitBox({ x: 0, y: 0, w: 2000, h: 900 }, 16 / 9);
  check('넓은 영역은 좌우를 버림', near(wide.w, 1600) && near(wide.h, 900), JSON.stringify(wide));
  check('버린 만큼 가운데 정렬', near(wide.x, 200) && near(wide.y, 0), JSON.stringify(wide));

  // 영역이 세로로 길면 위아래가 남는다 (레터박스)
  const tall = P.fitBox({ x: 100, y: 50, w: 1280, h: 1000 }, 16 / 9);
  check('세로로 긴 영역은 위아래를 버림', near(tall.w, 1280) && near(tall.h, 720), JSON.stringify(tall));
  check('세로 가운데 정렬', near(tall.y, 50 + 140) && near(tall.x, 100), JSON.stringify(tall));

  // 21:9 방송자를 16:9 영역으로 보는 경우
  const ultra = P.fitBox({ x: 0, y: 0, w: 1280, h: 720 }, 21 / 9);
  check('울트라와이드 방송은 위아래가 남음', near(ultra.w, 1280) && near(ultra.h, 548.57, 0.1),
    JSON.stringify(ultra));

  // 딱 맞으면 그대로
  const exact = P.fitBox({ x: 0, y: 0, w: 1280, h: 720 }, 16 / 9);
  check('종횡비가 같으면 그대로', near(exact.w, 1280) && near(exact.h, 720) && near(exact.x, 0));
}

console.log('\n좌표 왕복');
{
  const box = P.fitBox({ x: 340, y: 120, w: 900, h: 500 }, 16 / 9);
  for (const [nx, ny] of [[0, 0], [0.5, 0.5], [1, 1], [0.728, 0.472]]) {
    const [px, py] = R.toPx(nx, ny, box);
    const [bx, by] = R.toNorm(px, py, box);
    check(`(${nx},${ny}) 왕복`, near(bx, nx, 1e-9) && near(by, ny, 1e-9), `${bx},${by}`);
  }
  check('기준면 안은 안이라고 판정', R.inBox(box.x + 1, box.y + 1, box));
  check('기준면 밖은 밖이라고 판정', !R.inBox(box.x - 1, box.y + 1, box));
}

console.log('\n사각형');
{
  const box = { x: 0, y: 0, w: 1280, h: 720 };
  const ctx = fakeCtx();
  R.drawStroke(ctx, {
    tool: 'rect', color: '#ff5c5c', width: P.WIDTHS[1],
    pts: [[0.728, 0.472], [0.897, 0.600]],
  }, box);
  const rect = find(ctx.ops, 'strokeRect');
  check('사각형이 그려짐', !!rect);
  check('왼쪽 위가 정확', near(rect[1], 931.84) && near(rect[2], 339.84), rect && rect.slice(1).join(','));
  check('너비/높이가 정확', near(rect[3], 216.32) && near(rect[4], 92.16), rect && rect.slice(3).join(','));
  check('색이 그대로', lastSet(ctx.ops, 'strokeStyle') === '#ff5c5c');
  check('굵기는 짧은 변 기준', near(lastSet(ctx.ops, 'lineWidth'), P.WIDTHS[1] * 720, 0.01));
}

console.log('\n펜 선');
{
  const box = { x: 100, y: 50, w: 800, h: 450 };
  const ctx = fakeCtx();
  const pts = [[0.1, 0.2], [0.3, 0.4], [0.5, 0.6], [0.7, 0.8]];
  R.drawStroke(ctx, { tool: 'pen', color: '#ffd23f', width: P.WIDTHS[0], pts }, box);

  const move = find(ctx.ops, 'moveTo');
  check('첫 점에서 시작', near(move[1], 180) && near(move[2], 140), move.slice(1).join(','));
  check('중간 점마다 곡선', findAll(ctx.ops, 'quad').length === pts.length - 2);
  const line = [...ctx.ops].reverse().find((o) => o[0] === 'lineTo');
  check('마지막 점에서 끝', near(line[1], 100 + 0.7 * 800) && near(line[2], 50 + 0.8 * 450),
    line.slice(1).join(','));
  check('그림자를 깔아 어느 배경에서도 읽힘',
    lastSet(ctx.ops, 'shadowColor') === 'rgba(0,0,0,.75)' && lastSet(ctx.ops, 'shadowBlur') === 3);

  // 점 하나짜리
  const dot = fakeCtx();
  R.drawStroke(dot, { tool: 'pen', color: '#ffd23f', width: P.WIDTHS[1], pts: [[0.5, 0.5]] }, box);
  check('점 하나도 보이게 그림', !!find(dot.ops, 'lineTo') && !!find(dot.ops, 'stroke'));

  // 빈 것은 아무것도 안 한다
  const empty = fakeCtx();
  R.drawStroke(empty, { tool: 'pen', color: '#fff', width: 0.003, pts: [] }, box);
  check('점이 없으면 그리지 않음', empty.ops.length === 0);
}

console.log('\n해상도 무관 굵기');
{
  const hd = { x: 0, y: 0, w: 1280, h: 720 };
  const uhd = { x: 0, y: 0, w: 3840, h: 2160 };
  const s = { tool: 'pen', color: '#fff', width: P.WIDTHS[1], pts: [[0, 0], [1, 1]] };
  const ratio = R.lineWidthFor(s, uhd) / R.lineWidthFor(s, hd);
  check('4K에서 3배 굵게 = 화면 비율 그대로', near(ratio, 3, 1e-9), String(ratio));
  const tiny = R.lineWidthFor({ width: 0.0001 }, { w: 100, h: 100 });
  check('아주 작아도 최소 굵기 보장', tiny === 1.5, String(tiny));
}

console.log('\n레이저');
{
  const box = { x: 0, y: 0, w: 1280, h: 720 };
  const now = 1_000_000;
  const fresh = fakeCtx();
  R.drawLaser(fresh, { x: 0.25, y: 0.5, name: '김훈수', color: '#7ce38b', at: now }, box, now);
  const arc = find(fresh.ops, 'arc');
  check('커서가 제자리에', near(arc[1], 320) && near(arc[2], 360), arc.slice(1).join(','));
  check('이름표를 같이 그림', find(fresh.ops, 'fillText')?.[1] === '김훈수');
  check('갓 찍힌 건 불투명', lastSet(fresh.ops, 'globalAlpha') === 1);

  const half = fakeCtx();
  R.drawLaser(half, { x: 0.5, y: 0.5, name: 'x', color: '#7ce38b', at: now - R.LASER_TTL_MS / 2 }, box, now);
  const alphas = half.ops.filter((o) => o[0] === 'set' && o[1] === 'globalAlpha').map((o) => o[2]);
  check('반쯤 지나면 반투명', near(alphas[0], 0.5, 1e-6), String(alphas[0]));

  const gone = fakeCtx();
  R.drawLaser(gone, { x: 0.5, y: 0.5, name: 'x', color: '#7ce38b', at: now - R.LASER_TTL_MS - 1 }, box, now);
  check('수명이 다하면 아예 안 그림', gone.ops.length === 0, `${gone.ops.length}개 호출`);
}

console.log('\n장면 전체');
{
  const ctx = fakeCtx();
  R.renderScene(ctx, {
    box: { x: 0, y: 0, w: 1280, h: 720 },
    strokes: [
      { tool: 'rect', color: '#ff5c5c', width: P.WIDTHS[1], pts: [[0.1, 0.1], [0.2, 0.2]] },
      { tool: 'pen', color: '#ffd23f', width: P.WIDTHS[1], pts: [[0.3, 0.3], [0.4, 0.4]] },
    ],
    current: { tool: 'pen', color: '#5980a6', width: P.WIDTHS[2], pts: [[0.5, 0.5], [0.6, 0.6]] },
    lasers: [{ x: 0.8, y: 0.8, name: 'a', color: '#7ce38b', at: Date.now() }],
    alignRect: { x: 10, y: 10, w: 100, h: 100 },
    width: 1280, height: 720, now: Date.now(),
  });
  check('매 프레임 먼저 지움', find(ctx.ops, 'clearRect')?.slice(1).join(',') === '0,0,1280,720');
  check('확정된 선 + 그리는 중인 선 모두 그림', findAll(ctx.ops, 'stroke').length >= 3);
  check('레이저도 같이', !!find(ctx.ops, 'fillText'));
  check('맞추는 중인 사각형은 점선', find(ctx.ops, 'dash')?.[1] === '6,4');
}

console.log(failures ? `\n실패 ${failures}건` : '\n전부 통과');
process.exit(failures ? 1 : 0);
