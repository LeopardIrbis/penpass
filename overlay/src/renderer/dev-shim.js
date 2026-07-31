/* Electron 밖(일반 브라우저)에서 화면을 열어볼 때만 켜지는 대역.
   preload가 없으면 window.penpass를 흉내 내서 레이아웃을 그대로 볼 수 있게 한다.
   실제 앱에서는 preload가 먼저 붙으므로 이 파일은 아무것도 하지 않는다. */
(function () {
  if (window.penpass) return;

  const q = new URLSearchParams(location.search);
  const session = {
    role: q.get('role') || 'viewer',
    serverUrl: q.get('server') || 'ws://localhost:8787',
    room: (q.get('room') || '').toUpperCase(),
    name: q.get('name') || '미리보기',
  };

  const noop = () => {};
  window.penpass = {
    screenInfo: async () => ({
      width: innerWidth, height: innerHeight,
      scaleFactor: devicePixelRatio, aspect: innerWidth / innerHeight,
    }),
    getSession: async () => (q.has('role') ? session : null),
    startSession: async (payload) => {
      Object.assign(session, payload);
      location.search = new URLSearchParams({
        role: payload.role, server: payload.serverUrl,
        room: payload.room, name: payload.name, view: 'overlay',
      }).toString();
      return { width: innerWidth, height: innerHeight, aspect: innerWidth / innerHeight };
    },
    endSession: async () => true,
    startRelay: async (port) => ({
      ok: true, port: port || 8787,
      addresses: [{ ip: '14.40.71.59', name: '이더넷', kind: 'public', rank: 0 }],
    }),
    stopRelay: async () => true,
    relayInfo: async () => ({ running: false, port: 8787, addresses: [] }),
    startTunnel: async () => ({ ok: true, url: 'wss://미리보기.trycloudflare.com' }),
    stopTunnel: async () => true,
    tunnelState: async () => ({ status: 'off', url: null, available: true }),
    onTunnel: noop,
    setInteractive: noop,
    getBounds: async () => ({ x: 0, y: 0, width: innerWidth, height: innerHeight }),
    windowFlags: async () => ({ focusable: true, focused: false, alwaysOnTop: false, visible: true }),
    setBounds: async (r) => r,
    fillDisplay: async () => ({ x: 0, y: 0, width: innerWidth, height: innerHeight }),
    setAspect: noop,
    hideLauncher: noop, showLauncher: noop, openExternal: noop, quit: noop,
    toOverlay: noop, toLauncher: noop,
    onHotkey: noop, onFromLauncher: noop, onFromOverlay: noop,
    updateState: async () => ({ status: 'idle' }),
    checkUpdate: async () => ({ status: 'idle' }),
    installUpdate: async () => false,
    onUpdate: noop,
  };

  // 투명 오버레이는 어두운 바탕이 있어야 노란 마크가 보인다.
  document.addEventListener('DOMContentLoaded', () => {
    if (document.body.classList.contains('overlay-body')) {
      document.body.style.background =
        'repeating-linear-gradient(45deg,#16191b 0 22px,#1b1f22 22px 44px)';
      document.documentElement.style.background = '#16191b';
    }
  });

  console.info('[펜패스] 미리보기 모드 — preload 없음, 기능은 흉내만 냅니다.');
})();
