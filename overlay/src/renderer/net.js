/* 릴레이 서버와의 WebSocket 연결. 오버레이 창 하나만 이걸 연다.
   컨트롤 패널(런처 창)은 IPC로 오버레이에 붙는다. */
(function (root) {
  const P = root.PenPass;

  class Net {
    constructor() {
      this.ws = null;
      this.url = null;
      this.hello = null;
      this.handlers = new Map();
      this.retry = 0;
      this.closedByUs = false;
    }

    on(type, fn) {
      if (!this.handlers.has(type)) this.handlers.set(type, []);
      this.handlers.get(type).push(fn);
      return this;
    }

    emit(type, payload) {
      for (const fn of this.handlers.get(type) || []) fn(payload);
    }

    connect(url, hello) {
      this.url = url;
      this.hello = hello;
      this.closedByUs = false;
      this.open();
    }

    /**
     * 재연결할 때 보낼 hello 를 갱신한다.
     * 방송자는 코드를 비운 채 방을 만들므로, 서버가 정해준 코드를 여기에 심어두지 않으면
     * 재연결할 때마다 **새 방**이 만들어져 시청자들과 갈라진다.
     */
    updateHello(patch) {
      this.hello = { ...this.hello, ...patch };
    }

    open() {
      let ws;
      try {
        ws = new WebSocket(this.url);
      } catch (err) {
        this.emit('status', { state: 'error', message: '서버 주소가 잘못되었습니다.' });
        return;
      }
      this.ws = ws;
      this.emit('status', { state: 'connecting' });

      ws.addEventListener('open', () => {
        this.retry = 0;
        this.send(P.C.HELLO, this.hello);
      });

      ws.addEventListener('message', (ev) => {
        let msg;
        try { msg = JSON.parse(ev.data); } catch { return; }
        if (!msg || !msg.t) return;
        if (msg.t === P.S.WELCOME) this.emit('status', { state: 'open' });
        this.emit(msg.t, msg);
      });

      ws.addEventListener('close', () => {
        this.ws = null;
        if (this.closedByUs) return;
        this.retry++;
        const wait = Math.min(8000, 500 * 2 ** Math.min(this.retry, 4));
        this.emit('status', { state: 'reconnecting', in: wait });
        setTimeout(() => { if (!this.closedByUs) this.open(); }, wait);
      });

      ws.addEventListener('error', () => {
        this.emit('status', { state: 'error', message: '서버에 닿지 못했습니다.' });
      });
    }

    send(type, payload) {
      if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
      this.ws.send(JSON.stringify({ t: type, ...(payload || {}) }));
      return true;
    }

    close() {
      this.closedByUs = true;
      this.ws?.close();
      this.ws = null;
    }
  }

  root.PenPassNet = Net;
})(window);
