'use strict';
/**
 * 인터넷 어디서나 붙을 수 있는 주소를 만든다.
 *
 * 집에 공유기가 있으면 이 PC 주소(`192.168.x.x`)는 밖에서 원리상 못 닿는다.
 * 포트포워딩을 시키는 건 사람마다 공유기가 달라 답이 없다. 그래서 밖으로 나가는
 * 연결만으로 길을 뚫는다 — cloudflared 임시 터널이 `https://xxx.trycloudflare.com`
 * 을 주고, 우리는 그걸 `wss://` 로 바꿔 쓴다. 계정도 설정도 필요 없다.
 *
 * 터널이 안 서도 앱은 그대로 돌아간다. 같은 공유기 안에서는 여전히 쓸 수 있으므로
 * 실패를 치명적으로 다루지 않는다.
 */

const { app } = require('electron');
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

/** 주소가 나오기까지. 클라우드플레어가 느린 날이 있다. */
const URL_TIMEOUT_MS = 60000;
/* 주소를 받아도 DNS 가 서기까지 몇 초 걸린다. 그 사이에 친구가 붙으면
   ENOTFOUND 를 보고 "안 되네" 하고 꺼버린다 — 준비될 때까지 기다렸다 알려준다. */
const DNS_SETTLE_MS = 9000;

function binaryPath() {
  // 포장하면 resources 밑에, 개발 중에는 vendor 밑에 있다.
  const packaged = path.join(process.resourcesPath || '', 'cloudflared.exe');
  if (app.isPackaged && fs.existsSync(packaged)) return packaged;
  const local = path.join(__dirname, '..', '..', '..', 'vendor', 'cloudflared.exe');
  if (fs.existsSync(local)) return local;
  return null;
}

function createTunnel(send) {
  let proc = null;
  let state = { status: 'off', url: null, message: null };

  const push = (patch) => {
    state = { ...state, ...patch };
    if (send) send(state);
  };

  return {
    get state() { return state; },
    get url() { return state.status === 'ready' ? state.url : null; },

    available() { return !!binaryPath(); },

    /**
     * 로컬 포트를 인터넷에 내놓는다.
     * @returns {Promise<{ok: boolean, url?: string, message?: string}>}
     */
    async start(port) {
      if (proc) return { ok: state.status === 'ready', url: state.url, message: state.message };

      const exe = binaryPath();
      if (!exe) {
        push({ status: 'unavailable', message: 'cloudflared 가 없습니다.' });
        return { ok: false, message: state.message };
      }

      push({ status: 'starting', url: null, message: null });

      proc = spawn(exe, [
        'tunnel', '--url', `http://127.0.0.1:${port}`,
        '--no-autoupdate',
        // 임시 터널은 로그가 수다스럽다. 주소만 있으면 된다.
        '--loglevel', 'info',
      ], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });

      let log = '';
      const url = await new Promise((resolve) => {
        let settled = false;
        const finish = (v) => { if (!settled) { settled = true; resolve(v); } };
        const timer = setTimeout(() => finish(null), URL_TIMEOUT_MS);

        const scan = (buf) => {
          log += buf.toString();
          if (log.length > 40000) log = log.slice(-20000); // 로그로 메모리를 먹지 않는다
          const m = log.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/);
          if (m) { clearTimeout(timer); finish(m[0]); }
        };
        proc.stdout.on('data', scan);
        proc.stderr.on('data', scan);
        proc.on('error', (err) => { clearTimeout(timer); push({ message: err.message }); finish(null); });
        proc.on('exit', () => { clearTimeout(timer); finish(null); });
      });

      if (!url) {
        const tail = log.trim().split('\n').slice(-3).join(' ').slice(0, 300);
        this.stop();
        push({ status: 'error', url: null, message: tail || '터널 주소를 받지 못했습니다.' });
        return { ok: false, message: state.message };
      }

      // 주소는 받았지만 아직 DNS 가 안 섰다. 여기서 기다려야 친구가 헛걸음하지 않는다.
      push({ status: 'settling', url: url.replace(/^https:/, 'wss:'), message: null });
      await new Promise((r) => setTimeout(r, DNS_SETTLE_MS));

      // 기다리는 사이에 cloudflared 가 죽었을 수도 있다.
      if (!proc || proc.exitCode !== null) {
        push({ status: 'error', url: null, message: '터널이 도중에 끊겼습니다.' });
        return { ok: false, message: state.message };
      }

      push({ status: 'ready', url: url.replace(/^https:/, 'wss:'), message: null });
      return { ok: true, url: state.url };
    },

    stop() {
      if (proc) { try { proc.kill(); } catch { /* 이미 죽었다 */ } }
      proc = null;
      if (state.status !== 'unavailable') push({ status: 'off', url: null });
    },
  };
}

module.exports = { createTunnel };
