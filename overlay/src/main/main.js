'use strict';

const { app, BrowserWindow, ipcMain, globalShortcut, screen } = require('electron');
const path = require('path');
const os = require('os');
const http = require('http');
const net = require('net');
const { createRelay } = require('../../../server/src/relay.js');
const { rankAddresses } = require('../../../shared/addresses.js');
const { createUpdater } = require('./updater.js');
const { createTunnel } = require('./tunnel.js');

/**
 * 메인 프로세스가 예외 하나로 통째로 죽으면 사용자는 스택 트레이스 대화상자만 본다.
 * 그건 고칠 수 있는 정보가 아니다. 잡아서 사람이 읽을 수 있는 말로 바꿔 준다.
 */
function reportCrash(where, err, fatal) {
  const message = err && err.message ? err.message : String(err);
  console.error(`[${where}]`, err);
  // 대화상자는 모달이라 앱을 멈춘다. 정말 못 살릴 때만, 그것도 자동 검증 중이 아닐 때만.
  if (!fatal || process.env.PENPASS_NO_DIALOG) return;
  try {
    const { dialog } = require('electron');
    dialog.showErrorBox('펜패스에 문제가 생겼습니다', `${message}\n\n(${where})`);
  } catch { /* 창을 띄울 수도 없는 상황이면 로그로 끝낸다 */ }
}
process.on('uncaughtException', (err) => reportCrash('예기치 못한 오류', err, true));
process.on('unhandledRejection', (err) => reportCrash('처리되지 않은 실패', err, false));

/* 전체화면 게임이 오버레이를 완전히 덮으면 Chromium 은 그 창을 "안 보인다"고 판단해
   그리기를 늦추거나 멈춘다. 그러면 낙서가 도착해도 화면이 옛날 상태로 남는다.
   게임 위에 얹히는 게 본업인 창이므로 그 절약을 통째로 끈다. */
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');
app.commandLine.appendSwitch('disable-renderer-backgrounding');

const RENDERER = path.join(__dirname, '..', 'renderer');
const PRELOAD = path.join(__dirname, 'preload.js');
const DEFAULT_PORT = 8787;

/** @type {BrowserWindow|null} */
let launcherWin = null;
/** @type {BrowserWindow|null} */
let overlayWin = null;

let session = null; // { role, serverUrl, room, name }
let relay = null;   // 이 PC에서 돌리는 릴레이 (방송자가 켰을 때만)
let quitting = false; // 진짜 종료 중 — 창 닫기 가로채기를 풀어준다

/* 업데이트 상태는 런처 창에 뿌린다. 창이 아직 없거나 숨겨져 있어도 상태는 계속
   갱신되므로, 나중에 열어봐도 최신 상태가 보인다. */
const updater = createUpdater((state) => {
  if (launcherWin && !launcherWin.isDestroyed()) {
    launcherWin.webContents.send('update-state', state);
  }
});

/* 터널도 같은 방식으로 상태를 흘려보낸다. 주소가 나오기까지 십여 초가 걸리므로
   "여는 중"을 보여주지 않으면 사용자는 멈춘 줄 안다. */
const tunnel = createTunnel((state) => {
  if (launcherWin && !launcherWin.isDestroyed()) {
    launcherWin.webContents.send('tunnel-state', state);
  }
});

/**
 * 남들이 이 PC로 접속할 때 쓸 주소 후보를, 닿을 수 있는 사람이 많은 순서로.
 * 공인 IP가 1등이다 — 디스코드 친구는 내 VPN 안에도, 우리 집 공유기 안에도 없다.
 * 판정 규칙과 문구는 shared/addresses.js 에 있고 거기서 시험한다.
 */
function shareAddresses() {
  return rankAddresses(os.networkInterfaces());
}

/**
 * 그 포트가 비어 있는지 먼저 확인한다.
 * 반드시 실제 릴레이와 **같은 방식으로** 묶어봐야 한다 — 호스트를 지정하면
 * IPv4만 확인하게 되는데, 릴레이는 IPv6까지 묶으므로 "비었다"고 해놓고 실패한다.
 */
function isPortFree(port) {
  return new Promise((resolve) => {
    const probe = net.createServer();
    probe.once('error', () => resolve(false));
    probe.once('listening', () => probe.close(() => resolve(true)));
    try { probe.listen(port); } catch { resolve(false); }
  });
}

/** 그 포트에 떠 있는 게 펜패스 릴레이가 맞는지 물어본다. */
function isPenPassRelay(port) {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port, path: '/health' }, (res) => {
      let body = '';
      res.on('data', (c) => { body += c; });
      res.on('end', () => {
        try {
          // `{ok:true}` 만 보고 믿으면 아무 서버에나 방 코드와 낙서를 넘기게 된다.
          const h = JSON.parse(body);
          resolve(h.ok === true && h.app === 'penpass');
        } catch { resolve(false); }
      });
    });
    req.on('error', () => resolve(false));
    req.setTimeout(1200, () => { req.destroy(); resolve(false); });
  });
}

/**
 * 앱 안에서 릴레이를 띄운다.
 *
 * 포트가 이미 쓰이고 있을 때 말없이 거기 붙으면 안 된다 — 펜패스가 아닌 다른
 * 프로그램일 수 있고, 그러면 "서버에 닿지 못했습니다"만 뜨고 이유를 알 수 없다.
 * 그래서 정체를 확인하고, 남의 것이면 다음 포트로 비켜간다.
 */
async function startRelay(preferred) {
  try {
    return await tryStartRelay(preferred);
  } catch (err) {
    // 여기서 새어 나가면 앱 전체가 죽는다. 무슨 일이 있어도 결과로 바꿔서 돌려준다.
    reportCrash('서버 시작', err, false);
    return { ok: false, message: err && err.message ? err.message : String(err) };
  }
}

async function tryStartRelay(preferred) {
  if (relay) return { ok: true, port: relay.port, alreadyRunning: true, addresses: shareAddresses() };

  const first = Number(preferred) || DEFAULT_PORT;
  const tried = [];

  for (let port = first; port < first + 10; port++) {
    if (!(await isPortFree(port))) {
      // 이미 펜패스 릴레이가 떠 있으면 그건 그냥 쓰면 된다.
      if (await isPenPassRelay(port)) {
        return { ok: true, port, reused: true, addresses: shareAddresses() };
      }
      tried.push(port); // 남의 프로그램이다. 비켜간다.
      continue;
    }

    const instance = createRelay({ quiet: false });
    try {
      await instance.listen(port);
      relay = { instance, port };
      return { ok: true, port, addresses: shareAddresses(), movedFrom: port === first ? null : first };
    } catch (err) {
      // 확인과 실제 바인드 사이에 누가 채갔을 수도 있다. 다음 포트로 넘어간다.
      await instance.close().catch(() => {});
      if (err.code !== 'EADDRINUSE') return { ok: false, message: err.message };
      tried.push(port);
    }
  }

  return {
    ok: false,
    message: `${tried[0]}~${tried[tried.length - 1]} 포트를 다른 프로그램이 쓰고 있습니다.`,
  };
}

async function stopRelay() {
  tunnel.stop();
  if (!relay) return;
  await relay.instance.close();
  relay = null;
}

function createLauncher() {
  launcherWin = new BrowserWindow({
    width: 440,
    height: 620,
    resizable: false,
    title: '펜패스',
    backgroundColor: '#f2f2f3',
    autoHideMenuBar: true,
    webPreferences: { preload: PRELOAD, contextIsolation: true, nodeIntegration: false },
  });
  launcherWin.loadFile(path.join(RENDERER, 'launcher.html'));
  /* 세션 중에 이 창을 닫으면 방송자에게는 종료 수단이 사라진다(오버레이는
     작업표시줄에도 안 뜬다). 닫기를 숨기기로 바꿔 두고, 오버레이의 안내가
     가리키는 창이 항상 살아 있게 한다. */
  launcherWin.on('close', (e) => {
    if (session && !quitting) { e.preventDefault(); launcherWin.hide(); }
  });
  launcherWin.on('closed', () => { launcherWin = null; });
}

/**
 * 오버레이 창.
 *
 * 방송자는 화면 전체를 덮는 고정 창이다 — 게임 위에 낙서가 얹히기만 하면 되고,
 * 마우스는 절대 뺏지 않는다.
 *
 * 시청자는 옮기고 크기를 바꿀 수 있는 창이다. 이 **창 안쪽이 곧 방송 영역**이라,
 * Discord 방송 화면 위에 얹어두기만 하면 좌표가 맞는다. 보이지 않는 영역을
 * 드래그로 지정하는 것보다 이쪽이 훨씬 알기 쉽다.
 */
function createOverlay() {
  const display = screen.getPrimaryDisplay();
  const isHost = session && session.role === 'host';

  const common = {
    frame: false,
    transparent: true,
    skipTaskbar: isHost,
    hasShadow: false,
    fullscreenable: false,
    // 스스로 뜨면서 포커스를 채가지 않는다. 아래에서 showInactive 로 띄운다.
    show: false,
    webPreferences: {
      preload: PRELOAD, contextIsolation: true, nodeIntegration: false,
      // 게임에 가려져 있어도 낙서가 오면 바로 그려야 한다. 늦추지 않는다.
      backgroundThrottling: false,
    },
  };

  if (isHost) {
    const { x, y, width, height } = display.bounds;
    overlayWin = new BrowserWindow({
      ...common, x, y, width, height, resizable: false, movable: false,
      /* 방송자는 이 창을 만질 일이 없다. 포커스를 아예 못 받게 막는다 —
         FPS 에서 총 쏘는 도중에 포커스를 뺏기면 입력이 게임에 안 들어간다.
         낙서는 그려지기만 하면 되고, 조작은 전역 단축키로 한다. */
      focusable: false,
    });
  } else {
    overlayWin = new BrowserWindow({
      ...common,
      ...viewerBounds(display),
      resizable: true,
      movable: true,
      minWidth: 320,
      minHeight: 180,
      focusable: true,
      title: '펜패스 — 방송 영역',
    });
  }

  /* 방송자 창은 화면 전체를 덮어야 한다. 만들 때 크기를 줬는데도 Windows 가
     작업표시줄만큼 잘라내므로(2560x1440 → 2560x1392) 만든 뒤에 다시 박아 넣는다.
     이게 어긋나면 시청자에게 알려주는 화면 비율과 실제 캔버스 비율이 달라져서
     낙서가 세로로 밀린 자리에 찍힌다. */
  if (isHost) overlayWin.setBounds(display.bounds);

  overlayWin.setAlwaysOnTop(true, 'screen-saver');
  overlayWin.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  overlayWin.setIgnoreMouseEvents(true, { forward: true });
  overlayWin.loadFile(path.join(RENDERER, 'overlay.html'));
  // showInactive: 창을 띄우되 지금 쓰고 있는 창(게임·Discord)의 포커스를 건드리지 않는다.
  overlayWin.once('ready-to-show', () => overlayWin && overlayWin.showInactive());

  overlayWin.on('closed', () => { overlayWin = null; });
  return overlayWin;
}

/** 시청자 창의 첫 자리. 화면 가운데에 16:9로 적당히 크게. */
function viewerBounds(display) {
  const { x, y, width, height } = display.workArea;
  const w = Math.round(Math.min(width * 0.62, height * 0.62 * (16 / 9)));
  const h = Math.round(w * 9 / 16);
  return {
    x: x + Math.round((width - w) / 2),
    y: y + Math.round((height - h) / 2),
    width: w,
    height: h,
  };
}

/**
 * 창이 화면 밖으로 사라지지 않게 붙잡는다.
 * 크기 상한은 workArea 가 아니라 **화면 전체**다 — 이 창은 전체화면으로 보는
 * 방송 위에 얹히는 게 정상이라 작업표시줄까지 덮어야 한다. workArea 로 자르면
 * "화면 전체로" 맞춘 정렬이 창을 조금만 움직여도 조용히 무너진다.
 */
function clampToDisplay(rect) {
  const area = screen.getDisplayMatching(rect).bounds;
  const width = Math.max(320, Math.min(rect.width, area.width));
  const height = Math.max(180, Math.min(rect.height, area.height));
  return {
    width,
    height,
    x: Math.round(Math.min(Math.max(rect.x, area.x - width + 80), area.x + area.width - 80)),
    y: Math.round(Math.min(Math.max(rect.y, area.y), area.y + area.height - 40)),
  };
}

function overlayScreenInfo() {
  const d = screen.getPrimaryDisplay();
  return {
    width: d.bounds.width,
    height: d.bounds.height,
    scaleFactor: d.scaleFactor,
    aspect: d.bounds.width / d.bounds.height,
  };
}

function registerHostShortcuts() {
  // 방송자는 게임 중이므로 손이 키보드에 있다. 마우스를 게임에서 떼지 않고도
  // 화면을 정리하고 낙서를 막을 수 있어야 한다.
  globalShortcut.register('F8', () => {
    overlayWin?.webContents.send('hotkey', 'clear-all');
  });
  globalShortcut.register('F9', () => {
    overlayWin?.webContents.send('hotkey', 'toggle-lock');
  });
  registerPanelShortcut();
}

/** 게임 뒤에 깔린 컨트롤 패널을 다시 꺼내는 유일한 수단. 종료도 거기서 한다. */
function registerPanelShortcut() {
  globalShortcut.register('F10', () => {
    if (!launcherWin || launcherWin.isDestroyed()) createLauncher();
    else { launcherWin.show(); launcherWin.focus(); }
  });
}

function registerViewerShortcuts() {
  // 시청자는 Discord를 보는 중이므로 게임 키와 겹치지 않는 조합을 쓴다.
  globalShortcut.register('CommandOrControl+Shift+D', () => {
    overlayWin?.webContents.send('hotkey', 'toggle-draw');
  });
  registerPanelShortcut();
}

/* 두 번 켜면 항상-위 오버레이가 두 겹으로 깔리고 F8/F9 는 둘 중 하나만 먹는다.
   두 번째 실행은 이미 떠 있는 창을 꺼내 주고 조용히 물러난다. */
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (!launcherWin || launcherWin.isDestroyed()) createLauncher();
    else { launcherWin.show(); launcherWin.focus(); }
  });
}

app.whenReady().then(() => {
  createLauncher();
  updater.start();

  ipcMain.handle('update-state', () => updater.state);
  ipcMain.handle('update-check', () => { updater.check(); return updater.state; });
  ipcMain.handle('update-install', () => updater.installNow());

  ipcMain.handle('screen-info', () => overlayScreenInfo());

  ipcMain.handle('session-get', () => session);

  ipcMain.handle('session-start', (_e, payload) => {
    session = payload;
    if (!overlayWin) createOverlay();
    globalShortcut.unregisterAll();
    if (session.role === 'host') registerHostShortcuts();
    else registerViewerShortcuts();
    return overlayScreenInfo();
  });

  ipcMain.handle('session-end', async () => {
    session = null;
    globalShortcut.unregisterAll();
    overlayWin?.close();
    overlayWin = null;
    await stopRelay();
    launcherWin?.show();
    return true;
  });

  ipcMain.handle('relay-start', (_e, port) => startRelay(Number(port) || DEFAULT_PORT));
  ipcMain.handle('relay-stop', () => stopRelay());

  /* 터널. 릴레이가 떠 있어야 의미가 있으므로 포트는 릴레이에서 가져온다. */
  ipcMain.handle('tunnel-start', async () => {
    if (!relay) return { ok: false, message: '먼저 이 PC에서 서버를 켜야 합니다.' };
    return tunnel.start(relay.port);
  });
  ipcMain.handle('tunnel-stop', () => { tunnel.stop(); return true; });
  ipcMain.handle('tunnel-state', () => ({ ...tunnel.state, available: tunnel.available() }));
  ipcMain.handle('relay-info', () => ({
    running: !!relay,
    port: relay ? relay.port : DEFAULT_PORT,
    addresses: shareAddresses(),
  }));

  /**
   * 렌더러가 "지금 마우스를 받아야 한다"고 알려줄 때만 클릭통과를 끈다.
   * 툴바 위에 있거나 그리기 중일 때만 참이다.
   */
  ipcMain.on('set-interactive', (_e, interactive) => {
    if (!overlayWin) return;
    overlayWin.setIgnoreMouseEvents(!interactive, { forward: true });
  });

  // ── 시청자 창 옮기기·크기 조절 ──────────────────────────────
  ipcMain.handle('overlay-bounds', () => (overlayWin ? overlayWin.getBounds() : null));

  /** 오버레이가 게임 입력을 건드리지 않는 상태인지 확인용. */
  ipcMain.handle('overlay-flags', () => {
    if (!overlayWin) return null;
    return {
      focusable: overlayWin.isFocusable(),
      focused: overlayWin.isFocused(),
      alwaysOnTop: overlayWin.isAlwaysOnTop(),
      visible: overlayWin.isVisible(),
    };
  });

  ipcMain.handle('overlay-set-bounds', (_e, rect) => {
    if (!overlayWin) return null;
    const next = clampToDisplay({
      x: Math.round(rect.x), y: Math.round(rect.y),
      width: Math.round(rect.width), height: Math.round(rect.height),
    });
    overlayWin.setBounds(next);
    return overlayWin.getBounds();
  });

  /**
   * 방송 화면이 전체화면일 때 한 번에 맞추는 버튼용.
   * clampToDisplay 와 같은 기준(workArea)을 써야 한다 — 여기서만 bounds 를 쓰면
   * 나중에 창을 1px 만 움직여도 높이가 잘려 정렬이 조용히 무너진다.
   */
  ipcMain.handle('overlay-fill-display', () => {
    if (!overlayWin) return null;
    const { x, y, width, height } = screen.getDisplayMatching(overlayWin.getBounds()).bounds;
    overlayWin.setBounds(clampToDisplay({ x, y, width, height }));
    return overlayWin.getBounds();
  });

  /** 방송자 화면 비율에 창을 묶어둔다 — 크기를 바꿔도 좌표가 어긋나지 않는다. */
  ipcMain.on('overlay-aspect', (_e, aspect) => {
    if (!overlayWin || !(aspect > 0)) return;
    try { overlayWin.setAspectRatio(aspect); } catch { /* 플랫폼이 지원 안 하면 무시 */ }
  });

  ipcMain.on('launcher-hide', () => launcherWin?.hide());
  /* 런처를 X로 닫았을 수도 있다. 그러면 방송자는 앱을 끌 방법이 사라진다.
     없으면 다시 만들어 준다. */
  ipcMain.on('launcher-show', () => {
    if (!launcherWin || launcherWin.isDestroyed()) createLauncher();
    else { launcherWin.show(); launcherWin.focus(); }
  });

  // 시청자는 런처를 숨겨두므로 오버레이에서 바로 끌 수 있어야 한다.
  ipcMain.on('app-quit', async () => {
    quitting = true;
    globalShortcut.unregisterAll();
    await stopRelay();
    app.quit();
  });

  // 방송자 컨트롤 패널(= 런처 창)이 오버레이와 상태를 주고받는다.
  ipcMain.on('to-overlay', (_e, msg) => overlayWin?.webContents.send('from-launcher', msg));
  ipcMain.on('to-launcher', (_e, msg) => launcherWin?.webContents.send('from-overlay', msg));

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createLauncher();
  });
});

app.on('will-quit', () => {
  globalShortcut.unregisterAll();
  updater.stop();
  relay?.instance.close();
});
app.on('window-all-closed', () => app.quit());
