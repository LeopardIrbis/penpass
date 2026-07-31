'use strict';

const http = require('http');
const { WebSocketServer } = require('ws');
const P = require('../../shared/protocol.js');
const { Room } = require('./room.js');

/**
 * 릴레이 하나를 만든다. 방 상태는 전부 이 안의 메모리에만 있다.
 * 커맨드라인으로도 돌고, Electron 앱 안에서도 그대로 돈다.
 */
function createRelay(options = {}) {
  const quiet = !!options.quiet;
  const onLog = typeof options.onLog === 'function' ? options.onLog : null;

  /** @type {Map<string, Room>} */
  const rooms = new Map();
  let nextMemberId = 1;

  function log(...args) {
    const line = `${new Date().toISOString().slice(11, 19)} ${args.join(' ')}`;
    if (!quiet) console.log(line);
    if (onLog) onLog(line);
  }

  const server = http.createServer((req, res) => {
    if (req.url === '/health') {
      // 방 개수까지 알려주면 포트 스캔만으로 남의 사용 현황을 읽을 수 있다.
      // 앱이 자기 릴레이인지 알아보는 데 필요한 최소한만 준다.
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, app: 'penpass', v: 1 }));
      return;
    }
    res.writeHead(404).end();
  });

  const wss = new WebSocketServer({
    server,
    // 정상 트래픽 최대치는 400점짜리 stroke:point ≈ 8KB 다. 기본값 100MB 를 그대로 두면
    // 방 코드 없이도 큰 프레임만 반복해서 메인 프로세스를 마비시킬 수 있다.
    maxPayload: 64 * 1024,
    /* 웹소켓에는 동일출처정책이 없다. 방송자가 브라우저에서 아무 페이지나 열면
       그 페이지가 로컬 릴레이에 그대로 붙는다. 정상 클라이언트는 file:// 문서라
       Origin 이 null 이거나 아예 없으므로, http(s) Origin 만 거절하면 된다. */
    verifyClient: ({ origin }) => !/^https?:\/\//i.test(origin || ''),
  });

  wss.on('connection', (ws) => {
    /** @type {Room|null} */
    let room = null;
    let me = null;
    let joinMisses = 0; // 방 코드를 틀린 횟수

    ws.__alive = true;
    ws.on('pong', () => { ws.__alive = true; });

    const send = (type, payload) => {
      if (ws.readyState === ws.OPEN) ws.send(JSON.stringify({ t: type, ...payload }));
    };
    const fail = (message) => send(P.S.ERROR, { message });

    ws.on('message', (raw) => {
      let msg;
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        return fail('잘못된 메시지 형식입니다.');
      }
      if (!msg || typeof msg.t !== 'string') return;

      if (msg.t === P.C.HELLO) return onHello(msg);
      if (!room || !me) return fail('먼저 방에 들어와야 합니다.');
      onRoomMessage(msg);
    });

    ws.on('close', () => {
      if (!room || !me) return;
      room.remove(me.id);
      log(`나감 ${me.name} (${room.code}) — 남은 인원 ${room.members.size}`);
      if (room.isEmpty) {
        rooms.delete(room.code);
        log(`방 삭제 ${room.code}`);
      } else {
        room.broadcast(P.S.MEMBERS, { members: room.membersPayload() });
      }
    });

    function onHello(msg) {
      if (room) return fail('이미 방에 들어와 있습니다.');

      const role = msg.role === P.ROLE.HOST ? P.ROLE.HOST : P.ROLE.VIEWER;
      const name = String(msg.name || '').trim().slice(0, 24) || '익명';

      /* 재연결해도 같은 사람으로 알아보기 위한 고정 식별자.
         이게 없으면 잠깐 끊겼다 돌아왔을 때 실행취소가 자기 낙서를 못 찾는다. */
      const key = P.normalizeClientId(msg.clientId) || `anon-${nextMemberId}`;

      let code = P.normalizeRoomCode(msg.room);
      if (role === P.ROLE.HOST) {
        /* 코드를 안 줬으면 우선 **비어 있는 방송자 자리**를 찾는다.
           방을 여는 쪽이 늘 방송자인 건 아니다 — 방송자가 공유기 뒤에 있으면
           시청자가 방을 열고 방송자가 거기로 붙는 게 유일한 길이다.
           그때 새 방을 만들어 버리면 둘이 각자 다른 방에 앉게 된다. */
        if (!code) {
          const vacant = [...rooms.values()].filter((r) => r.canClaimHost(key));
          if (vacant.length === 1) code = vacant[0].code;
          else if (vacant.length > 1) return fail('이 서버에 방이 여러 개입니다. 방 코드를 함께 넣어 주세요.');
          else do { code = P.makeRoomCode(); } while (rooms.has(code));
        }
        let target = rooms.get(code);
        if (!target) {
          if (rooms.size >= P.MAX_ROOMS) return fail('서버에 방이 너무 많습니다.');
          target = new Room(code);
          rooms.set(code, target);
          log(`방 생성 ${code}`);
        } else if (!target.canClaimHost(key)) {
          return fail('그 방에는 이미 방송자가 있습니다.');
        }
        room = target;
      } else if (!code) {
        /* 코드 없이 주소만 들고 온 경우.
           릴레이에 방 하나만 돌아가는 게 보통이므로, 방이 하나면 그게 곧 그 방이다.
           방송자가 아직 안 붙은 방도 세어야 한다 — 시청자가 먼저 방을 열었을 수 있고,
           그때 "열린 방이 없다"고 내쫓으면 아무도 못 만난다. */
        const open = [...rooms.values()];
        if (open.length === 1) {
          room = open[0];
        } else if (open.length === 0) {
          /* 이 PC에서 서버를 켠 사람이면 방을 만들어 놓고 방송자를 기다린다.
             방송자가 공유기 뒤에 있을 때 쓰는 길이다. 방송자 자리는 비워 둔다. */
          if (!msg.openRoom) {
            return fail('아직 열린 방이 없습니다. 방송자가 펜패스를 켜고 시작했는지 확인해 주세요.');
          }
          if (rooms.size >= P.MAX_ROOMS) return fail('서버에 방이 너무 많습니다.');
          let fresh; do { fresh = P.makeRoomCode(); } while (rooms.has(fresh));
          room = new Room(fresh);
          rooms.set(fresh, room);
          log(`방 생성 ${fresh} (시청자가 엶 — 방송자 자리는 비어 있음)`);
        } else {
          return fail('이 서버에 방이 여러 개입니다. 방 코드를 함께 넣어 주세요.');
        }
      } else {
        if (code.length !== 6) return fail('방 코드는 6자리입니다.');
        room = rooms.get(code);
        if (!room) {
          // 무제한으로 코드를 찍어보게 두면 6자리는 금방 뚫린다.
          room = null;
          if (++joinMisses >= P.MAX_JOIN_MISSES) {
            fail('방 코드를 너무 여러 번 틀렸습니다.');
            return ws.close(1008, 'too many join attempts');
          }
          return fail('그런 방이 없습니다. 코드를 확인해 주세요.');
        }
      }

      if (room.members.size >= P.MAX_MEMBERS) {
        room = null;
        return fail('방 인원이 가득 찼습니다.');
      }

      /* 멤버 id 를 고정 식별자와 같게 둔다. 그래야 재연결 뒤에도 서버가 예전 낙서를
         내 것으로 알아보고 실행취소가 계속 동작한다. 같은 PC 에서 두 번 들어온
         경우에만 뒤에 번호를 붙여 구분한다. */
      let id = key;
      for (let n = 2; room.members.has(id); n++) id = `${key}#${n}`;

      me = {
        id,
        key,
        name,
        role,
        joinedAt: Date.now(),
        send: (frame) => { if (ws.readyState === ws.OPEN) ws.send(frame); },
      };
      room.add(me);

      const helloAspect = sanitizeAspect(msg.aspect);
      if (role === P.ROLE.HOST && helloAspect) room.hostAspect = helloAspect;

      log(`들어옴 ${name} (${role}) → ${room.code}`);

      send(P.S.WELCOME, {
        you: { id: me.id, name: me.name, role: me.role },
        room: { code: room.code, hostAspect: room.hostAspect, locked: room.locked },
        members: room.membersPayload(),
        strokes: room.strokes,
      });
      room.broadcast(P.S.MEMBERS, { members: room.membersPayload() }, me.id);
    }

    function onRoomMessage(msg) {
      switch (msg.t) {
        case P.C.HOST_SCREEN: {
          if (!room.isHost(me.id)) return;
          const aspect = sanitizeAspect(msg.aspect);
          if (!aspect) return;
          room.hostAspect = aspect;
          room.broadcast(P.S.HOST_SCREEN, { aspect });
          break;
        }

        case P.C.STROKE_BEGIN: {
          if (!room.canDraw(me.id)) return fail('방송자가 낙서를 잠갔습니다.');
          const stroke = sanitizeStroke(msg, me.id);
          if (!stroke) return;
          // 남의 id 를 선점하면 그 사람의 점이 전부 버려진다. 중복은 받지 않는다.
          if (room.findStroke(stroke.id)) return;
          room.addStroke(stroke);
          room.broadcast(P.S.STROKE_BEGIN, { stroke }, me.id);
          break;
        }

        case P.C.STROKE_POINT: {
          if (!room.canDraw(me.id)) return;
          const stroke = room.findStroke(String(msg.id || ''));
          if (!stroke || stroke.authorId !== me.id || stroke.done) return;
          const pts = sanitizePoints(msg.pts);
          if (!pts.length) return;
          if (stroke.tool === P.TOOL.RECT) {
            // 사각형은 시작점과 끝점 둘이면 충분하다. 끌고 있는 동안 쌓아두면
            // 늦게 들어온 사람이 쓸데없이 수백 개를 받게 된다.
            stroke.pts[1] = pts[pts.length - 1];
          } else {
            // 한 낙서가 무한히 자라면 늦게 들어온 사람이 받는 데이터도 같이 커진다.
            if (stroke.pts.length >= P.MAX_STROKE_PTS) return;
            for (const p of pts) stroke.pts.push(p);
          }
          room.broadcast(P.S.STROKE_POINT, { id: stroke.id, pts }, me.id);
          break;
        }

        case P.C.STROKE_END: {
          const stroke = room.findStroke(String(msg.id || ''));
          if (!stroke || stroke.authorId !== me.id) return;
          stroke.done = true;
          room.broadcast(P.S.STROKE_END, { id: stroke.id }, me.id);
          break;
        }

        case P.C.STROKE_UNDO: {
          const removed = room.undoLastBy(me.id);
          if (removed) room.broadcast(P.S.STROKE_REMOVED, { ids: [removed.id] });
          break;
        }

        case P.C.CLEAR_ALL: {
          // 방송자는 전부, 나머지는 자기 것만.
          if (room.isHost(me.id) && msg.scope === 'all') {
            room.clear();
            room.broadcast(P.S.CLEARED, {});
          } else {
            const removed = room.removeAllBy(me.id);
            if (removed.length) {
              room.broadcast(P.S.STROKE_REMOVED, { ids: removed.map((s) => s.id) });
            }
          }
          break;
        }

        case P.C.LOCK_SET: {
          if (!room.isHost(me.id)) return;
          room.locked = !!msg.locked;
          room.broadcast(P.S.LOCK, { locked: room.locked });
          break;
        }

        case P.C.LASER: {
          if (!room.canDraw(me.id)) return;
          const x = clamp01(msg.x);
          const y = clamp01(msg.y);
          if (x === null || y === null) return;
          room.broadcast(P.S.LASER, {
            authorId: me.id,
            name: me.name,
            color: typeof msg.color === 'string' ? msg.color.slice(0, 16) : '#7ce38b',
            x, y,
          }, me.id);
          break;
        }

        default:
          break;
      }
    }
  });

  // 죽은 연결 청소.
  const heartbeat = setInterval(() => {
    for (const ws of wss.clients) {
      if (ws.__alive === false) { ws.terminate(); continue; }
      ws.__alive = false;
      ws.ping();
    }
  }, 30000);
  wss.on('close', () => clearInterval(heartbeat));

  return {
    rooms,
    /**
     * 포트를 잡는다. 이미 쓰이고 있으면 그 사실을 그대로 알려준다.
     * listen 은 실패를 'error' 이벤트로 알릴 때도 있고 그 자리에서 던질 때도 있다.
     * 둘 다 잡지 않으면 앱이 통째로 죽는다.
     */
    listen(port) {
      return new Promise((resolve, reject) => {
        const onError = (err) => {
          server.removeListener('error', onError);
          reject(err);
        };
        server.once('error', onError);
        try {
          server.listen(port, () => {
            server.removeListener('error', onError);
            log(`펜패스 릴레이 대기 중 — ws://localhost:${port}`);
            resolve(server.address());
          });
        } catch (err) {
          server.removeListener('error', onError);
          reject(err);
        }
      });
    },
    close() {
      clearInterval(heartbeat);
      for (const ws of wss.clients) ws.terminate();
      return new Promise((resolve) => server.close(resolve));
    },
  };
}

/**
 * 화면 종횡비. 터무니없는 값이 오면 시청자의 그리기 영역이 0 이 되어
 * 아무것도 못 그리게 되므로 상식적인 범위로 제한한다.
 */
function sanitizeAspect(v) {
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0.2 || n > 5) return null;
  return n;
}

function clamp01(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return null;
  return Math.min(1, Math.max(0, n));
}

function sanitizePoints(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const p of raw.slice(0, 400)) {
    if (!Array.isArray(p) || p.length < 2) continue;
    const x = clamp01(p[0]);
    const y = clamp01(p[1]);
    if (x === null || y === null) continue;
    out.push([round4(x), round4(y)]);
  }
  return out;
}

function round4(n) {
  return Math.round(n * 10000) / 10000;
}

function sanitizeStroke(msg, authorId) {
  const id = String(msg.id || '').slice(0, 80);
  /* 낙서 id 는 반드시 자기 이름표 아래에서만 만들 수 있다. 이게 없으면 남의 id 를
     선점해서 그 사람의 선을 통째로 막아버릴 수 있다. */
  if (!id.startsWith(`${authorId}|`)) return null;
  const tool = msg.tool === P.TOOL.RECT ? P.TOOL.RECT : P.TOOL.PEN;
  const pts = sanitizePoints(msg.pts);
  if (!pts.length) return null;
  const width = P.WIDTHS.includes(Number(msg.width)) ? Number(msg.width) : P.WIDTHS[1];
  const color = typeof msg.color === 'string' ? msg.color.slice(0, 16) : P.COLORS[0].hex;
  return { id, authorId, tool, color, width, pts, done: false, at: Date.now() };
}

module.exports = { createRelay };
