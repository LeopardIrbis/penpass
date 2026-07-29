/* 낙서를 캔버스에 얹는 순수 그리기 함수들.
   창이 보이든 말든, 브라우저든 노드든 똑같이 돈다 — 그래서 따로 테스트할 수 있다.
   좌표는 전부 기준면 안의 0~1이고, box가 그 기준면의 픽셀 사각형이다. */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.PenPassRender = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  const TOOL_RECT = 'rect';
  const LASER_TTL_MS = 1600;

  const toPx = (nx, ny, box) => [box.x + nx * box.w, box.y + ny * box.h];
  const toNorm = (px, py, box) => [(px - box.x) / box.w, (py - box.y) / box.h];
  const inBox = (px, py, box) =>
    px >= box.x && px <= box.x + box.w && py >= box.y && py <= box.y + box.h;

  /** 선 굵기는 기준면 짧은 변에 비례한다 — 해상도가 달라도 같아 보인다. */
  function lineWidthFor(stroke, box) {
    return Math.max(1.5, stroke.width * Math.min(box.w, box.h));
  }

  function drawStroke(ctx, s, box) {
    const pts = s && s.pts;
    if (!pts || !pts.length) return;

    ctx.save();
    ctx.strokeStyle = s.color;
    ctx.lineWidth = lineWidthFor(s, box);
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    // 게임 화면은 밝기가 제각각이라 그림자를 깔아야 어디서든 읽힌다.
    ctx.shadowColor = 'rgba(0,0,0,.75)';
    ctx.shadowBlur = 3;

    if (s.tool === TOOL_RECT) {
      const [ax, ay] = toPx(pts[0][0], pts[0][1], box);
      const last = pts[pts.length - 1];
      const [bx, by] = toPx(last[0], last[1], box);
      ctx.strokeRect(ax, ay, bx - ax, by - ay);
    } else {
      ctx.beginPath();
      const [x0, y0] = toPx(pts[0][0], pts[0][1], box);
      ctx.moveTo(x0, y0);
      if (pts.length === 1) {
        // 점 하나짜리도 보여야 한다 — 둥근 끝이 점을 만든다.
        ctx.lineTo(x0 + 0.01, y0);
      } else {
        // 중점을 지나는 2차 곡선으로 이어 붙여 각을 없앤다.
        for (let i = 1; i < pts.length - 1; i++) {
          const [cx, cy] = toPx(pts[i][0], pts[i][1], box);
          const [nx, ny] = toPx(pts[i + 1][0], pts[i + 1][1], box);
          ctx.quadraticCurveTo(cx, cy, (cx + nx) / 2, (cy + ny) / 2);
        }
        const [lx, ly] = toPx(pts[pts.length - 1][0], pts[pts.length - 1][1], box);
        ctx.lineTo(lx, ly);
      }
      ctx.stroke();
    }
    ctx.restore();
  }

  /** 레이저는 잔상 없는 커서다. 시간이 지나면 옅어져 사라진다. */
  function drawLaser(ctx, l, box, now) {
    const [x, y] = toPx(l.x, l.y, box);
    const alpha = Math.max(0, 1 - (now - l.at) / LASER_TTL_MS);
    if (alpha <= 0) return;

    ctx.save();
    ctx.globalAlpha = alpha;
    ctx.fillStyle = l.color;
    ctx.shadowColor = 'rgba(0,0,0,.8)';
    ctx.shadowBlur = 4;
    ctx.beginPath(); ctx.arc(x, y, 6, 0, Math.PI * 2); ctx.fill();

    ctx.globalAlpha = alpha * 0.6;
    ctx.strokeStyle = l.color;
    ctx.lineWidth = 1.5;
    ctx.beginPath(); ctx.arc(x, y, 12, 0, Math.PI * 2); ctx.stroke();

    ctx.globalAlpha = alpha;
    ctx.shadowBlur = 0;
    ctx.font = '11px Barlow, system-ui, sans-serif';
    const w = ctx.measureText(l.name).width;
    ctx.fillStyle = 'rgba(11,13,14,.75)';
    ctx.fillRect(x + 14, y + 6, w + 12, 17);
    ctx.fillStyle = l.color;
    ctx.fillText(l.name, x + 20, y + 18);
    ctx.restore();
  }

  /** 영역 맞추기 중에 끌고 있는 사각형. */
  function drawAlignRect(ctx, r) {
    ctx.save();
    ctx.strokeStyle = '#ffd23f';
    ctx.lineWidth = 2;
    ctx.setLineDash([6, 4]);
    ctx.strokeRect(r.x, r.y, r.w, r.h);
    ctx.restore();
  }

  /** 한 프레임 전체. 오버레이도 테스트도 이 함수 하나만 부른다. */
  function renderScene(ctx, scene) {
    const { box, strokes, current, lasers, alignRect, width, height, now } = scene;
    ctx.clearRect(0, 0, width, height);
    for (const s of strokes) drawStroke(ctx, s, box);
    if (current) drawStroke(ctx, current, box);
    for (const l of lasers) drawLaser(ctx, l, box, now);
    if (alignRect) drawAlignRect(ctx, alignRect);
  }

  return {
    drawStroke, drawLaser, drawAlignRect, renderScene,
    lineWidthFor, toPx, toNorm, inBox, LASER_TTL_MS,
  };
});
