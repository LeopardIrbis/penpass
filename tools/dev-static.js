'use strict';
/* PenPass 루트를 그대로 서빙하는 개발용 정적 서버.
   렌더러가 ../../../shared/protocol.js 를 참조하므로 루트에서 서빙해야 한다. */

const http = require('http');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const PORT = Number(process.env.PORT || 5178);

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
};

http.createServer((req, res) => {
  const url = decodeURIComponent(req.url.split('?')[0]);
  const target = path.join(ROOT, url === '/' ? '/overlay/src/renderer/launcher.html' : url);

  if (!target.startsWith(ROOT)) return res.writeHead(403).end();

  fs.readFile(target, (err, data) => {
    if (err) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      return res.end(`없음: ${url}`);
    }
    res.writeHead(200, { 'content-type': TYPES[path.extname(target)] || 'application/octet-stream' });
    res.end(data);
  });
}).listen(PORT, () => console.log(`정적 서버 http://localhost:${PORT}`));
