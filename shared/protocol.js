/* 펜패스 와이어 프로토콜.
   서버는 require로, 렌더러는 <script>로 같은 파일을 읽는다. */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.PenPass = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  // 클라이언트 → 서버
  const C = {
    HELLO: 'hello',
    HOST_SCREEN: 'host:screen',
    STROKE_BEGIN: 'stroke:begin',
    STROKE_POINT: 'stroke:point',
    STROKE_END: 'stroke:end',
    STROKE_UNDO: 'stroke:undo',
    CLEAR_ALL: 'clear:all',
    LOCK_SET: 'lock:set',
    LASER: 'laser',
  };

  // 서버 → 클라이언트
  const S = {
    WELCOME: 'welcome',
    MEMBERS: 'members',
    STROKE_BEGIN: 'stroke:begin',
    STROKE_POINT: 'stroke:point',
    STROKE_END: 'stroke:end',
    STROKE_REMOVED: 'stroke:removed',
    CLEARED: 'cleared',
    LOCK: 'lock',
    LASER: 'laser',
    HOST_SCREEN: 'host:screen',
    ERROR: 'error',
  };

  const ROLE = { HOST: 'host', VIEWER: 'viewer' };
  const TOOL = { PEN: 'pen', RECT: 'rect', LASER: 'laser' };

  const COLORS = [
    { id: 'yellow', hex: '#ffd23f' },
    { id: 'red', hex: '#ff5c5c' },
    { id: 'blue', hex: '#5980a6' },
  ];

  // 방송 기준면의 짧은 변 대비 비율. 화면 해상도가 달라도 굵기가 같아 보인다.
  const WIDTHS = [0.0022, 0.0038, 0.0062];

  const LASER_TTL_MS = 1600;

  // 총량 상한. 서버만 지키면 클라이언트가 무한히 쌓이므로 양쪽이 같은 값을 쓴다.
  const MAX_STROKES = 400;        // 방에 남는 낙서 수
  const MAX_STROKE_PTS = 4000;    // 낙서 하나가 가질 수 있는 점 수
  const MAX_MEMBERS = 16;         // 방 하나의 인원
  const MAX_ROOMS = 50;           // 릴레이 전체 방 수
  const MAX_JOIN_MISSES = 5;      // 방 코드를 이만큼 틀리면 연결을 끊는다

  /** 방 코드: 헷갈리는 글자(0/O, 1/I/L)를 뺀 6자리. */
  const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

  /* 코드가 곧 출입 권한이므로 예측 가능하면 안 된다. Math.random 은 출력에서
     내부 상태를 복원할 수 있어서, 서버에서는 암호학적 난수를 쓴다.
     (브라우저 쪽은 코드를 만들지 않고 입력만 정규화한다.) */
  let randomIndex = null;
  if (typeof module === 'object' && module.exports) {
    try {
      const { randomInt } = require('crypto');
      randomIndex = (n) => randomInt(n);
    } catch { /* 없으면 아래 기본값 */ }
  }
  if (!randomIndex) randomIndex = (n) => Math.floor(Math.random() * n);

  function makeRoomCode(rand) {
    const pick = rand
      ? (n) => Math.floor(rand() * n)
      : randomIndex;
    let out = '';
    for (let i = 0; i < 6; i++) out += CODE_ALPHABET[pick(CODE_ALPHABET.length)];
    return out;
  }

  /** 재연결해도 같은 사람으로 알아보게 하는 식별자. 실행취소가 계속 동작하려면 필요하다. */
  function normalizeClientId(raw) {
    return String(raw || '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 40);
  }
  function normalizeRoomCode(raw) {
    return String(raw || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6);
  }

  /**
   * 기준면 레터박스 피팅.
   * 시청자가 지정한 사각형 안에, 방송자 화면 종횡비를 유지한 최대 사각형을 앉힌다.
   * 이게 0~1 좌표의 실제 기준면이다.
   */
  function fitBox(area, hostAspect) {
    const aspect = hostAspect > 0 ? hostAspect : 16 / 9;
    const areaAspect = area.w / area.h;
    let w = area.w;
    let h = area.h;
    if (areaAspect > aspect) w = area.h * aspect;
    else h = area.w / aspect;
    return { x: area.x + (area.w - w) / 2, y: area.y + (area.h - h) / 2, w, h };
  }

  return {
    C, S, ROLE, TOOL, COLORS, WIDTHS,
    LASER_TTL_MS, MAX_STROKES, MAX_STROKE_PTS, MAX_MEMBERS, MAX_ROOMS, MAX_JOIN_MISSES,
    makeRoomCode, normalizeRoomCode, normalizeClientId, fitBox,
  };
});
