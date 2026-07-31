'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('penpass', {
  screenInfo: () => ipcRenderer.invoke('screen-info'),
  getSession: () => ipcRenderer.invoke('session-get'),
  startSession: (payload) => ipcRenderer.invoke('session-start', payload),
  endSession: () => ipcRenderer.invoke('session-end'),

  /** 이 PC에서 릴레이를 직접 돌린다 (방송자용). */
  startRelay: (port) => ipcRenderer.invoke('relay-start', port),
  stopRelay: () => ipcRenderer.invoke('relay-stop'),
  relayInfo: () => ipcRenderer.invoke('relay-info'),

  /** 공유기 뒤에서도 밖에서 닿게 해주는 터널. */
  startTunnel: () => ipcRenderer.invoke('tunnel-start'),
  stopTunnel: () => ipcRenderer.invoke('tunnel-stop'),
  tunnelState: () => ipcRenderer.invoke('tunnel-state'),
  onTunnel: (fn) => ipcRenderer.on('tunnel-state', (_e, s) => fn(s)),

  /** 오버레이의 클릭통과를 켜고 끈다. true면 마우스를 받는다. */
  setInteractive: (on) => ipcRenderer.send('set-interactive', !!on),

  /** 시청자 창 = 방송 영역. 옮기고 크기를 바꾼다. */
  getBounds: () => ipcRenderer.invoke('overlay-bounds'),
  windowFlags: () => ipcRenderer.invoke('overlay-flags'),
  setBounds: (rect) => ipcRenderer.invoke('overlay-set-bounds', rect),
  fillDisplay: () => ipcRenderer.invoke('overlay-fill-display'),
  setAspect: (aspect) => ipcRenderer.send('overlay-aspect', aspect),

  hideLauncher: () => ipcRenderer.send('launcher-hide'),
  showLauncher: () => ipcRenderer.send('launcher-show'),
  quit: () => ipcRenderer.send('app-quit'),

  /** 자동 업데이트 — 상태 보기, 직접 확인, 지금 재시작해서 적용. */
  updateState: () => ipcRenderer.invoke('update-state'),
  checkUpdate: () => ipcRenderer.invoke('update-check'),
  installUpdate: () => ipcRenderer.invoke('update-install'),
  onUpdate: (fn) => ipcRenderer.on('update-state', (_e, s) => fn(s)),

  toOverlay: (msg) => ipcRenderer.send('to-overlay', msg),
  toLauncher: (msg) => ipcRenderer.send('to-launcher', msg),

  onHotkey: (fn) => ipcRenderer.on('hotkey', (_e, name) => fn(name)),
  onFromLauncher: (fn) => ipcRenderer.on('from-launcher', (_e, msg) => fn(msg)),
  onFromOverlay: (fn) => ipcRenderer.on('from-overlay', (_e, msg) => fn(msg)),
});
