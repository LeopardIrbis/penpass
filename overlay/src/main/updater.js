'use strict';
/**
 * 자동 업데이트.
 *
 * GitHub Releases 에 올라온 latest.yml 을 보고 새 버전이면 조용히 내려받는다.
 * **설치는 강요하지 않는다** — 방송 중에 앱이 스스로 재시작하면 오버레이가
 * 사라지고 방이 끊긴다. 다 받아두었다가 사용자가 "지금 재시작"을 누르거나
 * 앱을 끌 때 적용한다.
 *
 * 설치본(NSIS)에서만 동작한다. 포터블은 자기 자신을 갈아끼울 수 없다.
 */

const { app } = require('electron');
const fs = require('fs');
const path = require('path');

const CHECK_INTERVAL_MS = 60 * 60 * 1000; // 한 시간마다 한 번이면 충분하다
const PLACEHOLDER_OWNER = 'OWNER_GOES_HERE';

/**
 * 업데이트를 받아올 곳이 실제로 정해져 있는가.
 * 저장소를 안 채운 채로 내보내면 매시간 확인에 실패해서 사용자에게 쓸데없는
 * "확인 실패"만 띄우게 된다. 그럴 바엔 아예 조용히 있는 게 낫다.
 */
function feedConfigured() {
  try {
    const file = path.join(process.resourcesPath, 'app-update.yml');
    const yml = fs.readFileSync(file, 'utf8');
    return !yml.includes(PLACEHOLDER_OWNER);
  } catch {
    return false;
  }
}

function createUpdater(send) {
  let autoUpdater = null;
  let state = { status: 'idle', version: null, percent: 0, message: null };
  let timer = null;

  const push = (patch) => {
    state = { ...state, ...patch };
    send(state);
  };

  function available() {
    if (!app.isPackaged) return '개발 중에는 업데이트를 확인하지 않습니다.';
    // 포터블은 임시 폴더에서 돌아가므로 자기 자신을 교체할 수 없다.
    if (process.env.PORTABLE_EXECUTABLE_FILE) return '포터블 버전은 자동 업데이트가 안 됩니다.';
    if (!feedConfigured()) return '업데이트를 받아올 곳이 아직 설정되지 않았습니다.';
    return null;
  }

  function load() {
    if (autoUpdater) return autoUpdater;
    ({ autoUpdater } = require('electron-updater'));
    autoUpdater.autoDownload = true;
    // 끌 때 알아서 적용한다. 방송 중에 갑자기 재시작하는 일은 없다.
    autoUpdater.autoInstallOnAppQuit = true;

    autoUpdater.on('checking-for-update', () => push({ status: 'checking', message: null }));
    autoUpdater.on('update-not-available', () => push({ status: 'current', message: null }));
    autoUpdater.on('update-available', (info) =>
      push({ status: 'downloading', version: info.version, percent: 0, message: null }));
    autoUpdater.on('download-progress', (p) =>
      push({ status: 'downloading', percent: Math.round(p.percent) }));
    autoUpdater.on('update-downloaded', (info) =>
      push({ status: 'ready', version: info.version, percent: 100, message: null }));
    autoUpdater.on('error', (err) =>
      push({ status: 'error', message: err && err.message ? err.message : String(err) }));

    return autoUpdater;
  }

  return {
    get state() { return state; },

    /** 켜자마자 한 번, 그다음부터는 한 시간마다. */
    start() {
      const why = available();
      if (why) { push({ status: 'unsupported', message: why }); return; }
      // 기다릴 이유가 없다. 확인은 네트워크에서 도는 일이라 앱을 붙잡지 않는다.
      this.check();
      timer = setInterval(() => this.check(), CHECK_INTERVAL_MS);
    },

    check() {
      const why = available();
      if (why) { push({ status: 'unsupported', message: why }); return; }
      // 이미 다 받아뒀으면 다시 확인할 이유가 없다.
      if (state.status === 'ready' || state.status === 'downloading') return;
      try {
        load().checkForUpdates();
      } catch (err) {
        push({ status: 'error', message: err && err.message ? err.message : String(err) });
      }
    },

    /** 사용자가 직접 눌렀을 때만 재시작한다. */
    installNow() {
      if (state.status !== 'ready' || !autoUpdater) return false;
      autoUpdater.quitAndInstall(false, true);
      return true;
    },

    stop() { if (timer) clearInterval(timer); timer = null; },
  };
}

module.exports = { createUpdater };
