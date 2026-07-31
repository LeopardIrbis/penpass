/* 남에게 줄 접속 주소를 고르는 규칙.
   main.js 안에 있으면 Electron 없이는 못 돌려보므로 따로 뺐다 —
   여기서 순위를 한 번 틀리면 "닿지 못했습니다"만 보게 된다. */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.PenPassAddr = api;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  /**
   * 이 주소로 누가 닿을 수 있는지로 나눈다.
   *  public    — 인터넷 어디서나 (공유기 없이 직접 붙어 있는 경우). 방화벽만 열면 된다.
   *  vpn       — 100.64/10. Tailscale 등 같은 VPN에 들어와 있는 사람만.
   *              통신사 CGNAT 도 같은 대역을 쓰는데, 그건 밖에서 못 닿는 건 마찬가지다.
   *  lan       — 같은 공유기 안에서만. 인터넷 너머 친구는 절대 못 온다.
   *  linklocal — 169.254. 사실상 못 쓴다.
   */
  function classify(ip) {
    if (/^169\.254\./.test(ip)) return 'linklocal';
    if (/^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(ip)) return 'vpn';
    if (/^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(ip)) return 'lan';
    return 'public';
  }

  /* 닿을 수 있는 사람이 많은 순. 공인 IP가 1등이다 —
     디스코드 친구는 남의 집 공유기 안이나 내 VPN 안에 있지 않다. */
  const RANK = { public: 0, vpn: 1, lan: 2, linklocal: 3 };

  /** 사람에게 보여줄 한 줄. 닿는 사람이 누구인지 숨기지 않는다. */
  const LABEL = {
    // 터널 주소는 공유기도 ISP 도 가리지 않는다. 겁줄 게 없다.
    tunnel: { who: '친구에게 이것만', note: null },
    public: { who: '친구에게 이것만', note: null },
    vpn: { who: '같은 Tailscale에 있는 사람만', note: '디스코드 친구는 이 주소로 못 옵니다.' },
    lan: { who: '같은 공유기 안에서만', note: '인터넷 너머 친구는 이 주소로 못 옵니다.' },
    linklocal: { who: '거의 못 쓰는 주소', note: '랜선이나 와이파이 연결을 확인해 주세요.' },
  };

  /**
   * os.networkInterfaces() 결과를 받아 쓸모 있는 순서로 돌려준다.
   * @param {Record<string, Array<{address:string, family:string|number, internal:boolean}>>} interfaces
   */
  function rankAddresses(interfaces) {
    const found = [];
    for (const [name, addrs] of Object.entries(interfaces || {})) {
      for (const a of addrs || []) {
        // node 18+ 는 'IPv4', 그 전엔 4 를 준다. 둘 다 받는다.
        if (a.family !== 'IPv4' && a.family !== 4) continue;
        if (a.internal) continue;
        const kind = classify(a.address);
        found.push({ ip: a.address, name, kind, rank: RANK[kind] });
      }
    }
    found.sort((a, b) => a.rank - b.rank);
    return found;
  }

  return { classify, rankAddresses, LABEL, RANK };
});
