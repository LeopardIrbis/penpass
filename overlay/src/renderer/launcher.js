/* 런처 + 컨트롤 패널. 소켓은 오버레이가 들고 있고, 여기선 IPC로 명령만 보낸다. */
(function () {
  const P = window.PenPass;
  const api = window.penpass;

  const $ = (id) => document.getElementById(id);
  const el = {
    joinView: $('joinView'), panelView: $('panelView'),
    name: $('name'), server: $('server'), code: $('code'),
    codeField: $('codeField'), codeHint: $('codeHint'),
    selfHost: $('selfHost'), selfHostField: $('selfHostField'), serverField: $('serverField'),
    codeToggle: $('btnCodeToggle'),
    shareRow: $('shareRow'), shareAddr: $('shareAddr'), hostOnly: $('hostOnly'),
    portNote: $('portNote'),
    joinError: $('joinError'), panelError: $('panelError'),
    statusTag: $('statusTag'), roomCode: $('roomCode'),
    memberList: $('memberList'), strokeList: $('strokeList'),
    strokeCount: $('strokeCount'), panelFoot: $('panelFoot'),
  };

  const DEFAULTS = { server: 'ws://localhost:8787', name: '' };
  const store = {
    get(k, fallback) { try { return localStorage.getItem(`penpass.${k}`) ?? fallback; } catch { return fallback; } },
    set(k, v) { try { localStorage.setItem(`penpass.${k}`, v); } catch { /* noop */ } },
  };

  let role = P.ROLE.HOST;
  let shareInfo = null;      // 친구에게 알려줄 서버 주소
  let shareAlts = [];        // 안 되면 시도해볼 다른 주소들
  let lastServerUrl = null;  // 실제로 붙으려 한 주소 (오류 메시지에 쓴다)
  let portNote = null;       // 기본 포트를 못 써서 비켜갔을 때의 안내
  let joined = false;
  let last = { members: [], penHolderId: null, requests: [], locked: false, strokes: [] };
  let me = null;

  // ── 접속 화면 ────────────────────────────────────────────────
  el.name.value = store.get('name', DEFAULTS.name);
  el.server.value = store.get('server', DEFAULTS.server);
  el.code.value = store.get('code', '');

  for (const input of document.querySelectorAll('input[name="role"]')) {
    input.addEventListener('change', () => { role = input.value; syncRoleFields(); });
  }
  el.selfHost.addEventListener('change', syncRoleFields);

  /**
   * 방송자는 서버를 직접 돌리므로 주소 칸이 필요 없다.
   * 시청자는 **주소 하나만** 있으면 된다 — 릴레이에 방이 하나뿐이면 서버가 알아서
   * 그 방에 넣어준다. 방 코드는 서버 하나에 방이 여럿일 때만 쓰는 예비 수단이다.
   */
  function syncRoleFields() {
    const isHost = role === P.ROLE.HOST;
    el.codeHint.textContent = isHost
      ? '비워두면 새 방을 만듭니다.'
      : '한 서버에 방이 여러 개일 때만 넣으세요.';
    el.selfHostField.hidden = !isHost;
    el.serverField.hidden = isHost && el.selfHost.checked;
    // 방송자는 코드를 지정할 일이 있지만, 시청자에겐 기본적으로 감춘다.
    el.codeToggle.hidden = isHost;
    el.codeField.hidden = isHost ? false : !codeShown;
  }
  let codeShown = false;
  el.codeToggle.onclick = () => {
    codeShown = !codeShown;
    el.codeToggle.textContent = codeShown ? '방 코드 숨기기' : '방 코드 직접 넣기';
    syncRoleFields();
  };
  syncRoleFields();

  el.code.addEventListener('input', () => {
    el.code.value = P.normalizeRoomCode(el.code.value);
  });

  $('btnJoin').onclick = async () => {
    const name = el.name.value.trim();
    const selfHosting = role === P.ROLE.HOST && el.selfHost.checked;
    let serverUrl = el.server.value.trim() || DEFAULTS.server;
    let code = P.normalizeRoomCode(el.code.value);

    /* 주소 뒤에 코드가 붙어 있으면(ws://호스트:포트/ABC123) 알아서 떼어낸다.
       한 줄만 복사해 붙여넣는 사람이 대부분이다. */
    const tail = serverUrl.match(/^(wss?:\/\/[^/]+)\/([A-Za-z0-9]{6})\/?$/);
    if (tail) {
      serverUrl = tail[1];
      if (!code) code = P.normalizeRoomCode(tail[2]);
    }

    if (!name) return showError(el.joinError, '닉네임을 넣어 주세요.');
    if (role === P.ROLE.VIEWER && code && code.length !== 6) {
      return showError(el.joinError, '방 코드는 6자리입니다. 모르면 비워두세요.');
    }

    if (selfHosting) {
      // 앱 안에서 릴레이를 띄우고 거기에 붙는다.
      const r = await api.startRelay(8787);
      if (!r.ok) return showError(el.joinError, `서버를 띄우지 못했습니다.\n${r.message}`);
      serverUrl = `ws://127.0.0.1:${r.port}`;
      const best = (r.addresses || [])[0];
      shareInfo = best ? `ws://${best.ip}:${r.port}` : `ws://127.0.0.1:${r.port}`;
      shareAlts = (r.addresses || []).slice(1).map((a) => `${a.name}: ws://${a.ip}:${r.port}`);
      // 기본 포트가 막혀 비켜간 경우엔 알려줘야 한다 — 친구에게 줄 주소가 달라진다.
      portNote = r.movedFrom
        ? `${r.movedFrom} 포트가 사용 중이라 ${r.port} 포트로 열었습니다.`
        : r.reused ? '이미 떠 있던 펜패스 서버에 붙었습니다.' : null;
    } else {
      if (!/^wss?:\/\//i.test(serverUrl)) {
        return showError(el.joinError, '서버 주소는 ws:// 또는 wss:// 로 시작해야 합니다.');
      }
      shareInfo = role === P.ROLE.HOST ? serverUrl : null;
    }

    lastServerUrl = serverUrl;
    hideError(el.joinError);
    store.set('name', name);
    store.set('server', el.server.value.trim() || DEFAULTS.server);
    store.set('code', code);

    if (shareInfo) {
      el.shareAddr.textContent = shareInfo;
      el.shareAddr.title = shareAlts.length
        ? `이게 안 되면:\n${shareAlts.join('\n')}`
        : '';
      el.shareRow.hidden = false;
    }
    el.portNote.textContent = portNote || '';
    el.portNote.hidden = !portNote;

    await api.startSession({ role, serverUrl, room: code, name });
    el.joinView.hidden = true;
    el.panelView.hidden = false;
    el.roomCode.textContent = code || '……';
    el.panelFoot.textContent = role === P.ROLE.HOST
      ? 'F8 모두 지우기 · F9 잠금 · F10 이 창 다시 열기'
      : 'Ctrl+Shift+D 그리기 켜기/끄기 · F10 이 창 다시 열기';
    /* 시청자는 오버레이 툴바로 다 되므로 창을 치운다. 단, 접속에 성공한 뒤에만 —
       실패했는데 숨겨버리면 오류 메시지를 볼 방법이 사라진다. */
    if (role === P.ROLE.VIEWER) {
      setTimeout(() => { if (joined) api.hideLauncher(); }, 1500);
    }
  };

  // ── 컨트롤 패널 ──────────────────────────────────────────────
  const send = (type, payload) => api.toOverlay({ t: 'send', type, payload });

  async function copyTo(button, text) {
    if (!text || text === '—' || text.startsWith('…')) return;
    try {
      await navigator.clipboard.writeText(text);
      const was = button.textContent;
      button.textContent = '복사됨';
      setTimeout(() => { button.textContent = was; }, 1400);
    } catch { /* 클립보드 실패는 무시 */ }
  }

  $('btnCopy').onclick = (e) => copyTo(e.currentTarget, el.roomCode.textContent.trim());
  $('btnCopyAddr').onclick = (e) => copyTo(e.currentTarget, el.shareAddr.textContent.trim());

  $('btnClearAll').onclick = () => send(P.C.CLEAR_ALL, { scope: 'all' });

  for (const input of document.querySelectorAll('input[name="lock"]')) {
    input.addEventListener('change', () => {
      send(P.C.LOCK_SET, { locked: input.value === 'locked' });
      /* 소켓이 끊겨 있으면 메시지가 조용히 사라진다. 서버가 확인해 줄 때까지는
         화면이 실제 상태를 앞질러 말하지 않게 이전 값으로 되돌려 둔다. */
      setTimeout(() => renderMembers(), 400);
    });
  }

  $('btnLeave').onclick = async () => {
    await api.endSession(); // 릴레이도 여기서 같이 내려간다
    joined = false;
    shareInfo = null;
    el.shareRow.hidden = true;
    el.panelView.hidden = true;
    el.joinView.hidden = false;
    hideError(el.panelError);
  };

  // ── 오버레이에서 오는 상태 ───────────────────────────────────
  api.onFromOverlay((msg) => {
    if (!msg || !msg.t) return;

    if (msg.t === 'status') {
      const map = {
        connecting: ['연결 중', ''],
        open: ['LIVE', 'live'],
        reconnecting: ['재연결 중', 'warn'],
        error: ['연결 실패', 'warn'],
      };
      const [text, cls] = map[msg.state] || ['—', ''];
      el.statusTag.className = `tag tag-accent ${cls}`;
      el.statusTag.innerHTML = `<span class="dot"></span>${text}`;
      // 어디에 못 닿았는지를 말해줘야 고칠 수 있다.
      if ((msg.state === 'error' || msg.state === 'reconnecting') && !joined) {
        showError(el.panelError, connectHint(msg.message));
      }
      return;
    }

    if (msg.t === 'joined') {
      joined = true;
      me = msg.you;
      el.roomCode.textContent = msg.room.code;
      hideError(el.panelError);
      return;
    }

    if (msg.t === 'error') {
      showError(el.panelError, msg.message);
      /* 방에 못 들어간 시청자는 이 메시지를 봐야 하므로 창을 다시 띄운다.
         **방송자에게는 절대 하지 않는다** — 게임 중에 창이 튀어나오면 포커스를
         뺏겨서 총이 안 나간다. 방송자는 오버레이 HUD와 F10 으로 확인한다. */
      if (!joined && role !== P.ROLE.HOST) api.showLauncher();
      return;
    }

    if (msg.t === 'state') {
      me = msg.me || me;
      last = msg;
      renderMembers();
      renderStrokes();
      return;
    }
  });

  function renderMembers() {
    const iAmHost = me && me.role === P.ROLE.HOST;
    el.memberList.replaceChildren();

    // 방송자를 맨 위로, 나머지는 들어온 순서.
    const sorted = [...last.members].sort(
      (a, b) => (a.role === P.ROLE.HOST ? 0 : 1) - (b.role === P.ROLE.HOST ? 0 : 1)
        || a.joinedAt - b.joinedAt);

    for (const m of sorted) {
      const isMe = me && m.id === me.id;
      const row = document.createElement('div');
      row.className = 'member';

      const avatar = document.createElement('span');
      avatar.className = `avatar${isMe ? ' avatar-accent' : ''}`;
      avatar.textContent = m.name.slice(0, 1);

      const who = document.createElement('span');
      who.className = 'who';
      const nameEl = document.createElement('span');
      nameEl.textContent = m.name;
      who.append(nameEl);

      const tag = document.createElement('span');
      tag.className = 'tag tag-neutral';
      tag.textContent = m.role === P.ROLE.HOST
        ? (isMe ? '방송자 · 나' : '방송자')
        : (isMe ? '나' : '그리는 중');
      nameEl.append(' ');
      nameEl.append(tag);

      row.append(avatar, who);
      el.memberList.append(row);
    }

    if (!last.members.length) {
      const p = document.createElement('p');
      p.className = 'text-muted';
      p.style.fontSize = '13px';
      p.textContent = '아직 아무도 없습니다.';
      el.memberList.append(p);
    }

    // 지우기·잠금은 방송자만 쓸 수 있다. 시청자에게는 아예 감춘다.
    el.hostOnly.hidden = !iAmHost;
    document.querySelector('input[name="lock"][value="locked"]').checked = last.locked;
    document.querySelector('input[name="lock"][value="open"]').checked = !last.locked;
  }

  function renderStrokes() {
    const strokes = last.strokes || [];
    el.strokeCount.textContent = `화면의 낙서 · ${strokes.length}개`;
    el.strokeList.replaceChildren();

    const nameOf = (id) => last.members.find((m) => m.id === id)?.name || '나간 사람';
    const toolName = { pen: '펜 낙서', rect: '사각형' };

    for (const s of [...strokes].reverse().slice(0, 12)) {
      const row = document.createElement('div');
      row.className = 'stroke-row';

      const dot = document.createElement('span');
      dot.className = 'swatch';
      dot.style.background = s.color;

      const label = document.createElement('span');
      label.className = 'label';
      label.textContent = `${nameOf(s.authorId)} · ${toolName[s.tool] || s.tool}`;

      const when = document.createElement('span');
      when.className = 'when text-muted';
      when.textContent = ago(s.at);

      row.append(dot, label, when);
      el.strokeList.append(row);
    }
  }

  function button(text, cls, onClick) {
    const b = document.createElement('button');
    b.className = `btn ${cls}`;
    b.textContent = text;
    b.onclick = onClick;
    return b;
  }

  function ago(at) {
    if (!at) return '';
    const s = Math.floor((Date.now() - at) / 1000);
    if (s < 10) return '방금';
    if (s < 60) return `${s}초 전`;
    if (s < 3600) return `${Math.floor(s / 60)}분 전`;
    return `${Math.floor(s / 3600)}시간 전`;
  }

  /** 연결 실패는 원인이 몇 가지 안 된다. 어느 주소에 못 닿았는지부터 알려준다. */
  function connectHint(message) {
    const url = lastServerUrl || '(주소 없음)';
    if (role === P.ROLE.HOST) {
      return `${url} 에 닿지 못했습니다. 다른 프로그램이 8787 포트를 쓰고 있는지 확인해 주세요.`;
    }
    return `${url} 에 닿지 못했습니다.\n`
      + '· 방송자가 펜패스를 켜고 시작했는지\n'
      + '· 주소를 그대로(ws:// 까지) 붙여넣었는지\n'
      + '· 방송자 쪽 방화벽에서 펜패스를 허용했는지\n'
      + `확인해 주세요.${message ? ` (${message})` : ''}`;
  }

  // ── 자동 업데이트 안내 ────────────────────────────────────────
  /* 접속 화면과 컨트롤 패널 양쪽에 같은 줄을 둔다. 방송 중에는 패널이 게임 뒤에
     깔려 있으므로, 알릴 게 없으면 아예 숨겨서 시선을 뺏지 않는다. */
  const updateViews = [
    { row: $('updateRow'), dot: $('updateDot'), text: $('updateText'), btn: $('btnUpdateNow') },
    { row: $('updateRowPanel'), dot: $('updateDotPanel'), text: $('updateTextPanel'), btn: $('btnUpdateNowPanel') },
  ];

  function renderUpdate(s) {
    if (!s) return;
    const shown = {
      downloading: [`새 버전 ${s.version || ''} 받는 중… ${s.percent || 0}%`, 'busy', false],
      ready: [`새 버전 ${s.version || ''} 준비됨 — 다시 켜면 적용됩니다`, 'ready', true],
      error: [`업데이트 확인 실패: ${s.message || ''}`, 'bad', false],
    }[s.status];

    for (const v of updateViews) {
      if (!v.row) continue;
      v.row.hidden = !shown;
      if (!shown) continue;
      const [text, cls, canInstall] = shown;
      v.text.textContent = text;
      v.row.className = `update-row ${cls}`;
      v.btn.hidden = !canInstall;
    }
  }

  for (const v of updateViews) {
    if (v.btn) v.btn.onclick = () => api.installUpdate();
  }
  if (api.onUpdate) api.onUpdate(renderUpdate);
  if (api.updateState) api.updateState().then(renderUpdate).catch(() => {});

  function showError(node, message) {
    node.textContent = message;
    node.style.whiteSpace = 'pre-line';
    node.hidden = false;
  }
  function hideError(node) { node.hidden = true; }
})();
