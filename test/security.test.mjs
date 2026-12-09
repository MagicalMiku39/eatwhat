import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, client, admin, rawGet, spinOnce, LOC } from './helpers.mjs';

let srv;
before(async () => (srv = await startServer()));
after(() => srv.stop());

test('伪造 X-Forwarded-For 前缀不能绕过每日免费次数', async () => {
  const call = client(srv.base, '10.2.0.1');
  const w = (await call('POST', '/api/wheel', { body: LOC })).data;
  let free = 0;
  for (let i = 0; i < 5; i++) {
    const r = await call('POST', '/api/spin', { body: { wheelId: w.wheelId }, xffPrefix: `6.6.6.${i}, ` });
    if (r.status === 200) free++;
  }
  assert.equal(free, 1);
});

test('组盘接口每分钟 30 次限流，带 Retry-After，不影响别的 IP', async () => {
  const call = client(srv.base, '10.2.0.2');
  const codes = [];
  for (let i = 0; i < 40; i++) codes.push((await call('POST', '/api/wheel', { body: LOC })).status);
  assert.equal(codes.filter((c) => c === 200).length, 30);
  const r = await call('POST', '/api/wheel', { body: LOC });
  assert.equal(r.status, 429);
  assert.ok(Number(r.headers.get('retry-after')) > 0);
  assert.equal((await client(srv.base, '10.2.0.3')('POST', '/api/wheel', { body: LOC })).status, 200);
});

test('同一 IP 刷订单：最多 10 笔有效订单，且待付款的单不在后台列表里刷屏', async () => {
  let created = 0;
  for (let i = 0; i < 25; i++) if ((await client(srv.base, '10.2.0.4')('POST', '/api/orders')).status === 200) created++;
  assert.equal(created, 10);
  const list = (await admin(srv.base)('GET', '/api/admin/orders')).data;
  assert.equal(list.orders.length, 0);
  assert.ok(list.pendingCount >= 10);
});

test('管理口令：并发猜错 10 次后锁定该 IP，正确口令也拒绝；其他 IP 不受影响', async () => {
  const call = client(srv.base, '10.2.0.5');
  const rs = await Promise.all(
    Array.from({ length: 20 }, () => call('GET', '/api/admin/orders', { headers: { 'x-admin-token': 'guess' } }))
  );
  assert.ok(rs.filter((r) => r.status === 401).length <= 10);
  assert.equal(rs.filter((r) => r.status === 401 || r.status === 429).length, 20);
  assert.equal((await admin(srv.base, '10.2.0.5')('GET', '/api/admin/orders')).status, 429);
  assert.equal((await admin(srv.base, '10.2.0.6')('GET', '/api/admin/orders')).status, 200);
});

test('安全响应头', async () => {
  const h = (await fetch(srv.base + '/admin.html')).headers;
  for (const k of ['x-frame-options', 'content-security-policy', 'x-content-type-options', 'referrer-policy']) {
    assert.ok(h.get(k), `missing ${k}`);
  }
  const csp = h.get('content-security-policy');
  assert.match(csp, /frame-ancestors 'none'/);
  assert.doesNotMatch(csp, /script-src[^;]*unsafe-inline/);
});

test('路径穿越读不到 .env / 证书私钥 / 数据库；格式错误的网址返回 400', async () => {
  for (const p of ['/../.env', '/..%2f.env', '/%2e%2e/%2e%2e/.env', '/../certs/ca.key', '/../data/eatwhat.db', '/..%5c.env']) {
    assert.equal(await rawGet(srv.port, p), 404, p);
  }
  assert.equal(await rawGet(srv.port, '/%E0%A4%A'), 400);
  assert.equal(await rawGet(srv.port, '/api/orders/%E0%A4%A'), 400);
});

test('请求体不是 JSON 对象时返回 400', async () => {
  const call = client(srv.base, '10.2.0.7');
  for (const [p, body] of [['/api/wheel', 'null'], ['/api/spin', 'null'], ['/api/favorites', '123'], ['/api/search', '"x"'], ['/api/wheel', '[]']]) {
    const r = await call('POST', p, { body });
    assert.equal(r.status, 400, `${p} ${body}`);
    assert.equal(r.data.error, 'bad_json');
  }
});

test('cookie：经 HTTPS 代理时带 Secure，局域网 HTTP 不带', async () => {
  const https = await fetch(srv.base + '/api/status', { headers: { 'x-forwarded-proto': 'https', 'x-forwarded-for': '10.2.0.8' } });
  assert.match(https.headers.get('set-cookie'), /;\s*Secure/);
  const plain = await fetch(srv.base + '/api/status', { headers: { 'x-forwarded-for': '10.2.0.9' } });
  assert.doesNotMatch(plain.headers.get('set-cookie'), /Secure/);
});

test('转盘只能从服务端组好的这一盘里抽；伪造 wheelId 不扣次数', async () => {
  const call = client(srv.base, '10.2.0.10');
  assert.equal((await call('POST', '/api/spin', { body: { wheelId: 'nope' } })).status, 409);
  const r = await spinOnce(call);
  assert.equal(r.status, 200);
  assert.equal(r.data.source, 'free'); // 前面的 409 没有扣掉免费次数
});
