'use strict';
/* cloudflared 를 vendor/ 로 받아둔다. 52MB 라 저장소에는 넣지 않는다.
   빌드 전에 한 번 돌면 되고, 이미 있으면 아무것도 안 한다.

   실행: npm run fetch:cloudflared */

const fs = require('fs');
const https = require('https');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const DIR = path.join(ROOT, 'vendor');
const EXE = path.join(DIR, 'cloudflared.exe');
const URL = 'https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-windows-amd64.exe';

function get(url, out, redirects = 0) {
  return new Promise((resolve, reject) => {
    if (redirects > 5) return reject(new Error('리다이렉트가 너무 많습니다'));
    https.get(url, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        return resolve(get(res.headers.location, out, redirects + 1));
      }
      if (res.statusCode !== 200) {
        res.resume();
        return reject(new Error(`HTTP ${res.statusCode}`));
      }
      const file = fs.createWriteStream(out);
      res.pipe(file);
      file.on('finish', () => file.close(resolve));
      file.on('error', reject);
    }).on('error', reject);
  });
}

async function main() {
  if (fs.existsSync(EXE) && fs.statSync(EXE).size > 10 * 1024 * 1024) {
    console.log(`이미 있음: ${EXE}`);
    return;
  }
  fs.mkdirSync(DIR, { recursive: true });
  console.log(`받는 중: ${URL}`);
  const tmp = `${EXE}.part`;
  await get(URL, tmp);
  const size = fs.statSync(tmp).size;
  // 리다이렉트 실패로 HTML 조각만 받아 놓고 성공했다고 넘어가면 빌드가 조용히 망가진다.
  if (size < 10 * 1024 * 1024) {
    fs.unlinkSync(tmp);
    throw new Error(`받은 파일이 너무 작습니다 (${size} 바이트) — 다운로드 실패`);
  }
  fs.renameSync(tmp, EXE);
  console.log(`받음: ${EXE} (${(size / 1024 / 1024).toFixed(1)}MB)`);
  console.log(execFileSync(EXE, ['--version']).toString().trim());
}

main().catch((err) => { console.error('실패:', err.message); process.exit(1); });
