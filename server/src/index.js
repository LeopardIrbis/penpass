'use strict';
/* 릴레이를 단독으로 띄우는 커맨드라인 진입점.
   앱 안에 넣어 쓸 때는 relay.js 의 createRelay 를 직접 부른다. */

const { createRelay } = require('./relay.js');

const PORT = Number(process.env.PORT || 8787);

const relay = createRelay();
relay.listen(PORT).catch((err) => {
  if (err.code === 'EADDRINUSE') {
    console.error(`포트 ${PORT} 이(가) 이미 쓰이고 있습니다.`);
  } else {
    console.error('릴레이를 띄우지 못했습니다:', err.message);
  }
  process.exit(1);
});
