/* 오버레이 창. 소켓은 여기 하나만 연다 — 컨트롤 패널은 IPC로 붙는다. */
(async function () {
  const P = window.PenPass;
  const R = window.PenPassRender;
  const api = window.penpass;

  const session = await api.getSession();
  if (!session) return;
  const screenInfo = await api.screenInfo();

  const isHost = session.role === P.ROLE.HOST;

  const state = {
    me: null,
    members: [],
    locked: false,
    connected: false,
    everConnected: false, // 한 번이라도 붙은 적이 있으면 "끊김"과 "아직"을 구분한다
    hostAspect: isHost ? screenInfo.aspect : 16 / 9,
    strokes: [],
    lasers: new Map(),
  };

  const view = {
    tool: P.TOOL.PEN,
    color: P.COLORS[0].hex,
    width: P.WIDTHS[1],
    drawOn: true,
    current: null,
    pending: [],
    strokeSeq: 0,
    pointer: { x: -1, y: -1 },
    drag: null, // 창을 옮기거나 크기를 바꾸는 중
  };

  // ── 요소 ──────────────────────────────────────────────────────
  const el = {
    canvas: document.getElementById('ink'),
    area: document.getElementById('area'),
    areaLabel: document.getElementById('areaLabel'),
    frame: document.getElementById('frame'),
    grabBar: document.getElementById('grabBar'),
    grabLabel: document.getElementById('grabLabel'),
    toolbar: document.getElementById('toolbar'),
    statusBar: document.getElementById('statusBar'),
    statusText: document.getElementById('statusText'),
    statusDot: document.getElementById('statusDot'),
    hostHud: document.getElementById('hostHud'),
    hostHudText: document.getElementById('hostHudText'),
    hostHint: document.getElementById('hostHint'),
    hostQuitHint: document.getElementById('hostQuitHint'),
    hostRequest: document.getElementById('hostRequest'),
    hostReqAvatar: document.getElementById('hostReqAvatar'),
    hostReqName: document.getElementById('hostReqName'),
    hostReqSub: document.getElementById('hostReqSub'),
    swatches: document.getElementById('swatches'),
    widths: document.getElementById('widths'),
  };
  const ctx = el.canvas.getContext('2d');

  // ── 좌표 ──────────────────────────────────────────────────────
  /**
   * 0~1 좌표의 기준면.
   * 방송자는 화면 전체. 시청자는 **창 안쪽** — 창 자체가 방송 영역이다.
   * 창 비율이 방송자 화면과 다르면 그 안에 레터박스로 맞춘다.
   */
  function contentBox() {
    const full = { x: 0, y: 0, w: innerWidth, h: innerHeight };
    return isHost ? full : P.fitBox(full, state.hostAspect);
  }
  const { toNorm, inBox } = R;

  /**
   * 이 설치본을 가리키는 고정 식별자. 재연결해도 서버가 같은 사람으로 알아본다.
   * 이게 없으면 잠깐 끊겼다 돌아왔을 때 실행취소가 예전 낙서를 못 찾는다.
   */
  function stableClientId() {
    const KEY = 'penpass.clientId';
    try {
      let id = localStorage.getItem(KEY);
      if (!id) {
        id = (crypto.randomUUID ? crypto.randomUUID() : `c${Date.now()}${Math.random()}`)
          .replace(/[^A-Za-z0-9_-]/g, '').slice(0, 40);
        localStorage.setItem(KEY, id);
      }
      return id;
    } catch {
      return '';
    }
  }

  const BOUNDS_KEY = 'penpass.window';
  // 창 위치를 들고 있는다. 손잡이를 잡는 순간 기다림 없이 기준을 잡아야
  // 첫 움직임을 놓치지 않는다.
  let bounds = null;

  async function refreshBounds() {
    try { bounds = await api.getBounds(); } catch { /* 무시 */ }
    return bounds;
  }
  async function restoreBounds() {
    try {
      const raw = localStorage.getItem(BOUNDS_KEY);
      if (raw) bounds = await api.setBounds(JSON.parse(raw));
    } catch { /* 저장된 게 없거나 깨졌으면 기본 자리를 쓴다 */ }
    if (!bounds) await refreshBounds();
  }
  // 창을 한 번이라도 놓아본 적이 있는가. 처음이면 "맞춰 놓으세요"를 계속 띄운다.
  let placed = false;
  try { placed = !!localStorage.getItem(BOUNDS_KEY); } catch { placed = false; }

  function rememberBounds() {
    try {
      if (bounds) localStorage.setItem(BOUNDS_KEY, JSON.stringify(bounds));
    } catch { /* 저장 실패는 치명적이지 않다 */ }
    placed = true;
    syncUI();
  }

  // ── 캔버스 ────────────────────────────────────────────────────
  function resize() {
    const dpr = window.devicePixelRatio || 1;
    el.canvas.width = Math.round(innerWidth * dpr);
    el.canvas.height = Math.round(innerHeight * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    layoutArea();
  }
  window.addEventListener('resize', () => {
    resize();
    // 창 테두리를 잡고 OS 쪽에서 크기를 바꾼 경우에도 위치를 따라간다.
    if (!isHost && !view.drag) refreshBounds();
  });

  function layoutArea() {
    if (isHost) return;
    const box = contentBox();
    // 창과 기준면이 사실상 같으면 굳이 안쪽 테두리를 그리지 않는다.
    const snug = box.w >= innerWidth - 2 && box.h >= innerHeight - 2;
    el.area.hidden = snug;
    if (snug) return;
    Object.assign(el.area.style, {
      left: `${box.x}px`, top: `${box.y}px`,
      width: `${box.w}px`, height: `${box.h}px`,
    });
    el.areaLabel.textContent = '실제 방송 영역';
  }

  let dirty = true;
  const invalidate = () => { dirty = true; };

  function tick() {
    // 레이저는 시간이 지나면 사라지므로 남아 있는 동안은 계속 다시 그린다.
    if (state.lasers.size) {
      const now = Date.now();
      for (const [id, l] of state.lasers) {
        if (now - l.at > P.LASER_TTL_MS) state.lasers.delete(id);
      }
      dirty = true;
    }
    if (dirty) { render(); dirty = false; }
  }

  function frame() {
    tick();
    requestAnimationFrame(frame);
  }

  // 창이 가려지면 requestAnimationFrame 이 멈춘다. 그러면 낙서가 와도 캔버스가
  // 옛날 상태로 남는다. 느린 보조 타이머로 밀린 상태를 따라잡게 해 둔다.
  setInterval(tick, 200);

  /** 지금 그려야 할 장면. 그리기 자체는 shared/render.js 가 한다. */
  function scene() {
    return {
      box: contentBox(),
      strokes: state.strokes,
      current: view.current,
      lasers: [...state.lasers.values()],
      alignRect: null,
      width: innerWidth,
      height: innerHeight,
      now: Date.now(),
    };
  }

  function render() {
    R.renderScene(ctx, scene());
  }

  // ── 클릭통과 ──────────────────────────────────────────────────
  let interactive = null;
  function syncInteractive() {
    const want = wantsInteractive();
    if (want === interactive) return;
    interactive = want;
    api.setInteractive(want);
  }

  function wantsInteractive() {
    const { x, y } = view.pointer;
    // 방송자 오버레이는 게임 조작을 절대 뺏지 않는다. 입장 알림은 버튼이 없는
    // 순수 알림이므로 마우스를 받을 이유가 없다.
    if (isHost) return false;
    if (view.drag) return true;
    if (x < 0) return false;
    const hit = document.elementFromPoint(x, y);
    if (hit && (hit.closest('[data-ui]') || hit.closest('.grip'))) return true;
    if (view.current) return true;
    if (canDraw() && view.drawOn && view.tool !== P.TOOL.LASER && inBox(x, y, contentBox())) return true;
    return false;
  }

  window.addEventListener('mousemove', (e) => {
    view.pointer.x = e.clientX;
    view.pointer.y = e.clientY;
    syncInteractive();
    if (canDraw() && view.drawOn && view.tool === P.TOOL.LASER) sendLaser(e.clientX, e.clientY);
  });

  // ── 상태 조회 ────────────────────────────────────────────────
  /** 방에 들어온 사람은 바로 그릴 수 있다. 방송자가 잠갔을 때만 막힌다. */
  const canDraw = () => !!state.me && state.connected && (isHost || !state.locked);

  // ── 그리기 ────────────────────────────────────────────────────
  window.addEventListener('pointerdown', (e) => {
    if (view.drag) return;
    if (!canDraw() || !view.drawOn) return;
    if (view.tool === P.TOOL.LASER) return;
    if (e.target.closest && e.target.closest('[data-ui]')) return;
    const box = contentBox();
    if (!inBox(e.clientX, e.clientY, box)) return;

    e.preventDefault();
    const [nx, ny] = toNorm(e.clientX, e.clientY, box);
    // 서버가 받아준 것만 화면에 남긴다. 아래 sent 가 false 면 커밋하지 않는다.
    view.currentAccepted = true;
    view.current = {
      // 내 이름표 아래에서만 id 를 만든다 — 서버가 그렇게 강제한다.
      id: `${state.me.id}|${Date.now()}-${view.strokeSeq++}`,
      authorId: state.me.id,
      tool: view.tool,
      color: view.color,
      width: view.width,
      pts: [[round4(nx), round4(ny)]],
      done: false,
    };
    const sent = net.send(P.C.STROKE_BEGIN, {
      id: view.current.id, tool: view.current.tool,
      color: view.current.color, width: view.current.width,
      pts: view.current.pts,
    });
    if (!sent) view.currentAccepted = false; // 소켓이 끊긴 채로 그은 선
    invalidate();
  });

  window.addEventListener('pointermove', (e) => {
    if (view.drag) return moveWindowDrag(e);
    if (!view.current) return;
    const box = contentBox();
    const [nx, ny] = toNorm(
      clamp(e.clientX, box.x, box.x + box.w),
      clamp(e.clientY, box.y, box.y + box.h),
      box,
    );
    const pt = [round4(nx), round4(ny)];

    if (view.current.tool === P.TOOL.RECT) {
      // 사각형은 시작점과 현재점 둘만 있으면 된다.
      view.current.pts[1] = pt;
      view.pending = [pt];
    } else {
      const last = view.current.pts[view.current.pts.length - 1];
      // 너무 촘촘한 점은 버린다 — 곡선 품질은 그대로고 트래픽만 줄어든다.
      if (Math.hypot(pt[0] - last[0], pt[1] - last[1]) < 0.0015) return;
      view.current.pts.push(pt);
      view.pending.push(pt);
    }
    invalidate();
  });

  window.addEventListener('pointerup', () => {
    if (view.drag) return endWindowDrag();
    if (!view.current) return;
    flushPoints();
    net.send(P.C.STROKE_END, { id: view.current.id });
    view.current.done = true;
    /* 서버가 받아준 선만 화면에 남긴다. 잠기거나 끊긴 상태에서 그은 선을 그냥
       커밋하면 나한테만 보이고 아무리 지워도 안 없어지는 유령 낙서가 된다. */
    if (view.currentAccepted && canDraw()) state.strokes.push(view.current);
    view.current = null;
    view.pending = [];
    syncInteractive();
    invalidate();
    updateHostHint();
  });

  function flushPoints() {
    if (!view.current || !view.pending.length) return;
    const pts = view.pending;
    view.pending = [];
    if (view.current.tool === P.TOOL.RECT) {
      net.send(P.C.STROKE_POINT, { id: view.current.id, pts });
    } else {
      net.send(P.C.STROKE_POINT, { id: view.current.id, pts });
    }
  }
  setInterval(flushPoints, 40);

  let lastLaser = 0;
  function sendLaser(px, py) {
    const now = Date.now();
    if (now - lastLaser < 45) return;
    lastLaser = now;
    const box = contentBox();
    if (!inBox(px, py, box)) return;
    const [nx, ny] = toNorm(px, py, box);
    net.send(P.C.LASER, { x: round4(nx), y: round4(ny), color: P.COLORS.find((c) => c.hex === view.color)?.hex || view.color });
  }

  // ── 창 옮기기·크기 조절 ──────────────────────────────────────
  // 창이 곧 방송 영역이라, 창을 다루는 게 곧 영역을 맞추는 일이다.

  /** 손잡이를 잡았다. 화면 좌표로 기준을 잡아둔다 — 창이 움직여도 흔들리지 않는다. */
  function beginWindowDrag(e, mode) {
    if (!bounds) { refreshBounds(); return; }
    view.drag = { mode, start: { ...bounds }, fromX: e.screenX, fromY: e.screenY };
    el.grabBar.classList.toggle('dragging', mode === 'move');
    syncInteractive();
  }

  function moveWindowDrag(e) {
    const d = view.drag;
    if (!d) return;
    // 버튼을 놓은 채 들어온 움직임은 이 드래그의 것이 아니다.
    // (클릭통과 창에는 누르지 않은 상태의 마우스 이동도 전달된다)
    if (e.buttons === 0) return endWindowDrag();
    const dx = e.screenX - d.fromX;
    const dy = e.screenY - d.fromY;
    const s = d.start;
    let rect;

    if (d.mode === 'move') {
      rect = { x: s.x + dx, y: s.y + dy, width: s.width, height: s.height };
    } else {
      const m = d.mode;
      let { x, y, width, height } = s;
      if (m.includes('w')) { x = s.x + dx; width = s.width - dx; }
      if (m.includes('e')) { width = s.width + dx; }
      if (m.includes('n')) { y = s.y + dy; height = s.height - dy; }
      if (m.includes('s')) { height = s.height + dy; }

      /* 방송자 화면 비율을 강제한다. Electron 의 setAspectRatio 는 OS 가 창틀을 끌 때만
         먹고 setBounds 에는 안 걸리므로, 여기서 직접 맞춰야 노란 테두리가 곧 기준면이 된다.
         (안 그러면 눈에 잘 띄는 테두리와 실제 좌표 기준이 어긋난다.) */
      const aspect = state.hostAspect > 0 ? state.hostAspect : 16 / 9;
      if (m === 'n' || m === 's') width = Math.round(height * aspect);
      else height = Math.round(width / aspect);

      // 최소 크기도 비율을 지키며 걸어야 한다.
      const minW = Math.max(320, Math.round(180 * aspect));
      if (width < minW) { width = minW; height = Math.round(minW / aspect); }

      // 왼쪽/위로 끌 때는 반대편 모서리를 고정한다.
      if (m.includes('w')) x = s.x + s.width - width;
      if (m.includes('n')) y = s.y + s.height - height;
      rect = { x, y, width, height };
    }
    // 서버(메인)가 화면 밖으로 못 나가게 다듬어 돌려주므로 그 값을 정본으로 삼는다.
    api.setBounds(rect).then((applied) => { if (applied) bounds = applied; });
  }

  async function endWindowDrag() {
    if (!view.drag) return;
    view.drag = null;
    el.grabBar.classList.remove('dragging');
    await refreshBounds();
    rememberBounds();
    resize();
    syncInteractive();
  }

  el.grabBar.addEventListener('pointerdown', (e) => {
    if (e.target.closest('button')) return;
    e.preventDefault();
    beginWindowDrag(e, 'move');
  });
  for (const grip of document.querySelectorAll('.grip')) {
    grip.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      beginWindowDrag(e, grip.dataset.resize);
    });
  }

  document.getElementById('btnFill').onclick = async () => {
    bounds = await api.fillDisplay();
    rememberBounds();
    resize();
  };
  document.getElementById('btnPanel').onclick = () => api.showLauncher();
  document.getElementById('btnQuit').onclick = () => api.quit();

  // ── UI 조립 ──────────────────────────────────────────────────
  for (const c of P.COLORS) {
    const b = document.createElement('button');
    b.className = 'swatch';
    b.style.background = c.hex;
    b.title = c.id;
    b.setAttribute('aria-pressed', String(c.hex === view.color));
    b.onclick = () => {
      view.color = c.hex;
      for (const s of el.swatches.children) s.setAttribute('aria-pressed', String(s === b));
    };
    el.swatches.append(b);
  }
  P.WIDTHS.forEach((w, i) => {
    const b = document.createElement('button');
    b.className = 'wdot';
    const size = 4 + i * 4;
    b.style.width = `${size}px`;
    b.style.height = `${size}px`;
    b.title = `굵기 ${i + 1}`;
    b.setAttribute('aria-pressed', String(w === view.width));
    b.onclick = () => {
      view.width = w;
      for (const s of el.widths.children) s.setAttribute('aria-pressed', String(s === b));
    };
    el.widths.append(b);
  });

  for (const input of document.querySelectorAll('input[name="tool"]')) {
    input.addEventListener('change', () => {
      view.tool = input.value;
      syncInteractive();
    });
  }

  document.getElementById('btnUndo').onclick = () => net.send(P.C.STROKE_UNDO, {});
  document.getElementById('btnClearMine').onclick = () => net.send(P.C.CLEAR_ALL, { scope: 'mine' });
  document.getElementById('btnDrawToggle').onclick = () => { view.drawOn = !view.drawOn; syncUI(); };

  api.onHotkey((name) => {
    if (name === 'clear-all' && isHost) net.send(P.C.CLEAR_ALL, { scope: 'all' });
    if (name === 'toggle-lock' && isHost) net.send(P.C.LOCK_SET, { locked: !state.locked });
    if (name === 'toggle-draw' && !isHost) { view.drawOn = !view.drawOn; syncUI(); }
  });

  // 컨트롤 패널 → 서버
  api.onFromLauncher((msg) => {
    if (!msg || !msg.t) return;
    if (msg.t === 'send') net.send(msg.type, msg.payload);
  });

  function pushToLauncher() {
    api.toLauncher({
      t: 'state',
      me: state.me,
      members: state.members,
      locked: state.locked,
      strokeCount: state.strokes.length,
      strokes: state.strokes.map((s) => ({
        id: s.id, authorId: s.authorId, tool: s.tool, color: s.color, at: s.at,
      })),
    });
  }

  // ── UI 상태 반영 ─────────────────────────────────────────────
  function syncUI() {
    if (isHost) {
      el.hostHud.hidden = false;
      el.hostHint.hidden = false;
      const others = state.members.filter((m) => m.id !== state.me?.id).length;
      // 끊긴 채로 "2명 접속 중"이라고 말하면 안 된다. 게임 위의 유일한 정보다.
      el.hostHudText.textContent = !state.connected
        ? (state.everConnected ? '연결이 끊겼습니다 — 다시 붙는 중…' : '서버에 연결하는 중…')
        : state.locked
          ? '낙서 잠금'
          : others ? `${others}명 접속 중` : '아직 아무도 없습니다';
      updateHostHint();
      el.area.hidden = true;
      el.frame.hidden = true;
      el.grabBar.hidden = true;
      el.hostQuitHint.hidden = false;
      el.toolbar.hidden = true;
      el.statusBar.hidden = true;
      syncInteractive();
      return;
    }

    // 시청자: 방에 들어왔으면 바로 그린다. 툴바는 붙어 있는 동안 늘 떠 있다.
    const drawable = canDraw();
    el.hostRequest.hidden = true;
    el.toolbar.hidden = !state.connected;
    el.frame.hidden = false;
    el.grabBar.hidden = false;
    el.grabLabel.textContent = !placed
      ? '이 창을 방송 화면에 맞춰 놓으세요 — 여기를 잡고 옮기세요'
      : state.locked
        ? '방송자가 낙서를 잠갔습니다 — 내 낙서 정리는 됩니다'
        : !view.drawOn
          ? '그리기 꺼짐 — Ctrl+Shift+D 로 켜기'
          : '이 창 안에 그리면 상대 화면에 나타납니다';

    /* 잠겨도 툴바를 없애지 않는다. 실행취소와 "내 낙서 지우기"는 서버가 허용하므로,
       정작 어질러 놓은 사람이 치울 수 없게 만들면 안 된다. */
    for (const input of document.querySelectorAll('input[name="tool"]')) {
      input.disabled = !drawable;
      input.closest('.seg-opt').classList.toggle('is-off', !drawable);
    }
    const toggle = document.getElementById('btnDrawToggle');
    toggle.disabled = !drawable;
    toggle.textContent = view.drawOn ? '그리기 ON' : '그리기 OFF';
    toggle.classList.toggle('btn-primary', view.drawOn && drawable);
    toggle.classList.toggle('btn-secondary', !view.drawOn || !drawable);

    // 상태 바는 연결이 성치 않을 때만 뜬다.
    el.statusBar.hidden = state.connected;
    if (!state.connected) {
      el.statusDot.className = `dot ${state.everConnected ? 'warn' : ''}`;
      el.statusText.textContent = state.everConnected
        ? '연결이 끊겼습니다 — 다시 붙는 중…'
        : '서버에 연결하는 중…';
    }
    layoutArea();
    syncInteractive();
  }

  function updateHostHint() {
    if (!isHost) return;
    el.hostHint.textContent =
      `낙서 ${state.strokes.length}개 · F8 모두 지우기 · F9 ${state.locked ? '잠금 풀기' : '잠금'}`;
  }

  /** 누가 들어오면 게임 위에 잠깐 알려준다. */
  let joinToastTimer = null;
  function flashJoin(name) {
    if (!isHost) return;
    el.hostReqAvatar.textContent = name.slice(0, 1);
    el.hostReqName.textContent = name;
    el.hostReqSub.textContent = '님이 들어왔습니다 · 바로 그릴 수 있습니다';
    el.hostRequest.hidden = false;
    clearTimeout(joinToastTimer);
    joinToastTimer = setTimeout(() => {
      el.hostRequest.hidden = true;
      // 토스트가 사라졌으면 마우스도 즉시 게임에 돌려준다.
      syncInteractive();
    }, 4000);
  }

  // ── 네트워크 ──────────────────────────────────────────────────
  const net = new window.PenPassNet();

  net.on('status', (s) => {
    if (s.state !== 'open') { state.connected = false; syncUI(); }
    api.toLauncher({ t: 'status', ...s });
  });

  /* 서버가 거절하면(방 코드가 틀렸다거나) 소켓은 열린 채 남는다. 시청자는 런처가
     숨겨져 있어 그 메시지를 볼 방법이 없으므로, 오버레이에 직접 띄운다. */
  net.on(P.S.ERROR, (m) => {
    if (!state.connected) {
      el.statusBar.hidden = false;
      el.statusDot.className = 'dot warn';
      el.statusText.textContent = m.message;
      el.statusBar.classList.add('is-error');
    }
  });

  net.on(P.S.WELCOME, (m) => {
    // 서버가 정해준 방 코드를 붙잡아 둔다. 안 그러면 재연결 때 새 방이 만들어진다.
    net.updateHello({ room: m.room.code });
    state.me = m.you;
    state.members = m.members;
    state.connected = true;
    state.everConnected = true;
    state.locked = m.room.locked;
    state.hostAspect = m.room.hostAspect;
    state.strokes = m.strokes || [];
    if (isHost) net.send(P.C.HOST_SCREEN, { aspect: screenInfo.aspect });
    api.toLauncher({ t: 'joined', room: m.room, you: m.you });
    applyAspect();
    syncUI(); pushToLauncher(); invalidate();
  });

  net.on(P.S.MEMBERS, (m) => {
    // 새로 들어온 사람이 있으면 방송자에게 잠깐 알려준다.
    const known = new Set(state.members.map((x) => x.id));
    const fresh = m.members.find((x) => !known.has(x.id) && x.id !== state.me?.id);
    state.members = m.members;
    if (fresh) flashJoin(fresh.name);
    syncUI(); pushToLauncher();
  });
  net.on(P.S.LOCK, (m) => { state.locked = m.locked; syncUI(); pushToLauncher(); });
  net.on(P.S.HOST_SCREEN, (m) => { state.hostAspect = m.aspect; applyAspect(); });

  /** 창을 방송자 화면 비율에 묶어둔다. 크기를 바꿔도 좌표가 어긋나지 않는다. */
  function applyAspect() {
    if (!isHost) api.setAspect(state.hostAspect);
    layoutArea();
    invalidate();
  }

  net.on(P.S.STROKE_BEGIN, (m) => {
    state.strokes.push(m.stroke);
    // 서버와 같은 상한을 건다. 안 그러면 오래 켜둘수록 화면이 무거워지기만 한다.
    while (state.strokes.length > P.MAX_STROKES) state.strokes.shift();
    invalidate(); updateHostHint(); pushToLauncher();
  });
  net.on(P.S.STROKE_POINT, (m) => {
    const s = state.strokes.find((x) => x.id === m.id);
    if (!s) return;
    if (s.tool === P.TOOL.RECT) s.pts[1] = m.pts[m.pts.length - 1];
    else for (const p of m.pts) s.pts.push(p);
    invalidate();
  });
  net.on(P.S.STROKE_END, (m) => {
    const s = state.strokes.find((x) => x.id === m.id);
    if (s) s.done = true;
  });
  net.on(P.S.STROKE_REMOVED, (m) => {
    const ids = new Set(m.ids);
    state.strokes = state.strokes.filter((s) => !ids.has(s.id));
    invalidate(); updateHostHint(); pushToLauncher();
  });
  net.on(P.S.CLEARED, () => {
    state.strokes = [];
    // 지우는 순간 긋고 있던 선도 같이 버린다 — 안 그러면 나한테만 남는다.
    view.current = null;
    view.pending = [];
    invalidate(); updateHostHint(); pushToLauncher();
  });
  net.on(P.S.LASER, (m) => {
    state.lasers.set(m.authorId, { x: m.x, y: m.y, name: m.name, color: m.color, at: Date.now() });
    invalidate();
  });
  net.on(P.S.ERROR, (m) => api.toLauncher({ t: 'error', message: m.message }));
  net.on(P.S.ERROR, () => { if (state.connected) el.statusBar.classList.remove('is-error'); });

  // ── 시작 ──────────────────────────────────────────────────────
  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
  function round4(n) { return Math.round(n * 10000) / 10000; }

  if (!isHost) await restoreBounds();
  resize();
  syncUI();
  requestAnimationFrame(frame);

  net.connect(session.serverUrl, {
    room: session.room,
    role: session.role,
    name: session.name,
    clientId: stableClientId(),
    aspect: screenInfo.aspect,
    /* 이 PC에서 서버를 켠 사람이면 방이 없을 때 만들어도 된다.
       남의 주소에 붙는 사람은 그러면 안 된다 — 빈 방에 혼자 앉아 놓고
       "들어왔다"고 하면 방송자가 아직 안 켠 걸 알 방법이 없다. */
    openRoom: !!session.openRoom,
  });
})();
