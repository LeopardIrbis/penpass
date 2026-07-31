'use strict';
/* 남에게 줄 주소를 잘못 고르면 "닿지 못했습니다"밖에 안 나온다.
   실제로 겪은 사고를 그대로 재현해 둔다. */

const assert = require('assert');
const A = require('../../shared/addresses.js');

let n = 0;
const t = (label, fn) => { fn(); n++; console.log(`  ok   ${label}`); };

t('공유기 안 주소는 사설망으로 본다', () => {
  assert.strictEqual(A.classify('192.168.219.101'), 'lan');
  assert.strictEqual(A.classify('192.168.0.5'), 'lan');
  assert.strictEqual(A.classify('10.0.0.7'), 'lan');
  assert.strictEqual(A.classify('172.16.4.1'), 'lan');
  assert.strictEqual(A.classify('172.31.255.254'), 'lan');
});

t('172.15 와 172.32 는 사설망이 아니다', () => {
  assert.strictEqual(A.classify('172.15.0.1'), 'public');
  assert.strictEqual(A.classify('172.32.0.1'), 'public');
});

t('Tailscale 대역은 VPN 으로 본다', () => {
  assert.strictEqual(A.classify('100.115.10.66'), 'vpn');
  assert.strictEqual(A.classify('100.64.0.1'), 'vpn');
  assert.strictEqual(A.classify('100.127.255.255'), 'vpn');
});

t('100.128 부터는 그냥 공인 IP 다', () => {
  assert.strictEqual(A.classify('100.128.0.1'), 'public');
  assert.strictEqual(A.classify('100.63.255.255'), 'public');
});

t('공인 IP 를 제일 앞에 둔다', () => {
  // 실제로 겪은 상황 — 이 PC 는 공인 IP 와 Tailscale 을 같이 갖고 있었다.
  const ranked = A.rankAddresses({
    '이더넷': [{ address: '14.40.71.59', family: 'IPv4', internal: false }],
    'Tailscale': [{ address: '100.115.10.66', family: 'IPv4', internal: false }],
    'Wi-Fi': [{ address: '169.254.8.198', family: 'IPv4', internal: false }],
  });
  assert.strictEqual(ranked[0].ip, '14.40.71.59',
    'Tailscale 주소를 친구에게 주면 아무도 못 들어온다');
  assert.strictEqual(ranked[0].kind, 'public');
  assert.strictEqual(ranked[ranked.length - 1].kind, 'linklocal');
});

t('공인 IP 가 없으면 VPN, 그 다음이 공유기 안', () => {
  const ranked = A.rankAddresses({
    '이더넷': [{ address: '192.168.219.101', family: 'IPv4', internal: false }],
    'Tailscale': [{ address: '100.115.10.66', family: 'IPv4', internal: false }],
  });
  assert.deepStrictEqual(ranked.map((a) => a.kind), ['vpn', 'lan']);
});

t('루프백과 IPv6 는 후보에서 뺀다', () => {
  const ranked = A.rankAddresses({
    'Loopback': [{ address: '127.0.0.1', family: 'IPv4', internal: true }],
    '이더넷': [
      { address: 'fe80::1', family: 'IPv6', internal: false },
      { address: '14.40.71.59', family: 'IPv4', internal: false },
    ],
  });
  assert.deepStrictEqual(ranked.map((a) => a.ip), ['14.40.71.59']);
});

t('예전 node 처럼 family 가 숫자 4 여도 받는다', () => {
  const ranked = A.rankAddresses({ '이더넷': [{ address: '14.40.71.59', family: 4, internal: false }] });
  assert.strictEqual(ranked.length, 1);
});

t('사설망·VPN 주소에는 못 닿는다고 분명히 적는다', () => {
  assert.ok(/못 옵니다/.test(A.LABEL.lan.note), '같은 공유기 안에서만 된다고 말해야 한다');
  assert.ok(/못 옵니다/.test(A.LABEL.vpn.note), 'VPN 안에서만 된다고 말해야 한다');
  assert.strictEqual(A.LABEL.public.note, null, '공인 IP 는 겁줄 이유가 없다');
});

console.log(`\n주소 고르기 ${n}건 통과`);
