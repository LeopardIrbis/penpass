'use strict';

const P = require('../../shared/protocol.js');

/** 방 하나의 상태. 전부 메모리에만 있고, 마지막 사람이 나가면 사라진다. */
class Room {
  constructor(code) {
    this.code = code;
    this.members = new Map(); // id -> { id, name, role, send }
    this.hostId = null;
    this.hostKey = null; // 방을 연 사람의 고정 식별자. 이 사람만 방송자 자리를 되찾는다.
    this.hostAspect = 16 / 9;
    this.locked = false;
    this.strokes = []; // 확정된 것 + 그리는 중인 것
    this.createdAt = Date.now();
  }

  get isEmpty() {
    return this.members.size === 0;
  }

  add(member) {
    this.members.set(member.id, member);
    if (member.role === P.ROLE.HOST && !this.hostId) {
      this.hostId = member.id;
      if (!this.hostKey) this.hostKey = member.key;
    }
  }

  /** 이 사람이 방송자 자리를 가져갈 수 있는가. 처음 연 사람이면 언제든 되찾는다. */
  canClaimHost(memberKey) {
    if (this.hostId !== null) return false;
    return this.hostKey === null || this.hostKey === memberKey;
  }

  remove(id) {
    this.members.delete(id);
    if (this.hostId === id) {
      this.hostId = null;
      // 잠근 채로 나가면 아무도 못 푸는 방이 된다. 방송자가 없으면 잠금도 없다.
      this.locked = false;
    }
  }

  isHost(id) {
    return this.hostId === id;
  }

  /**
   * 그릴 수 있는가.
   * 방 코드를 아는 사람만 들어오므로, 들어온 사람은 바로 그릴 수 있다.
   * 방송자가 잠갔을 때만 막힌다 — 방송자 본인은 잠금과 무관하다.
   */
  canDraw(id) {
    if (this.isHost(id)) return true;
    return !this.locked;
  }

  broadcast(type, payload, exceptId) {
    const frame = JSON.stringify({ t: type, ...payload });
    for (const m of this.members.values()) {
      if (m.id === exceptId) continue;
      m.send(frame);
    }
  }

  membersPayload() {
    return [...this.members.values()].map((m) => ({
      id: m.id,
      name: m.name,
      role: m.role,
      joinedAt: m.joinedAt,
    }));
  }

  /**
   * 낙서를 더한다. 상한을 넘으면 오래된 것부터 흘려보내고,
   * **밀려난 것을 반드시 알려준다** — 안 그러면 사람마다 다른 그림을 보게 된다.
   */
  addStroke(stroke) {
    this.strokes.push(stroke);
    const dropped = [];
    while (this.strokes.length > P.MAX_STROKES) dropped.push(this.strokes.shift().id);
    if (dropped.length) this.broadcast(P.S.STROKE_REMOVED, { ids: dropped });
  }

  findStroke(id) {
    return this.strokes.find((s) => s.id === id);
  }

  /** 해당 멤버가 마지막으로 그린 것 하나를 뺀다. 실행취소용. */
  undoLastBy(authorId) {
    for (let i = this.strokes.length - 1; i >= 0; i--) {
      if (this.strokes[i].authorId === authorId) {
        const [removed] = this.strokes.splice(i, 1);
        return removed;
      }
    }
    return null;
  }

  removeAllBy(authorId) {
    const removed = this.strokes.filter((s) => s.authorId === authorId);
    this.strokes = this.strokes.filter((s) => s.authorId !== authorId);
    return removed;
  }

  clear() {
    this.strokes = [];
  }
}

module.exports = { Room };
