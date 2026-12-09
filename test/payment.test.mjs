import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { startServer, client, admin, spinOnce } from './helpers.mjs';

let srv;
before(async () => (srv = await startServer()));
after(() => srv.stop());

test('完整付款流程：免费用完 → 下单 → 我已付款 → 管理员确认 → 多 1 次', async () => {
  const A = client(srv.base, '10.3.0.1');
  const adm = admin(srv.base);

  let s = (await A('GET', '/api/status')).data;
  assert.equal(s.freeLeft, 1);
  assert.equal(s.payMode, 'manual');
  assert.equal(s.openOrder, null);

  assert.equal((await spinOnce(A)).data.source, 'free');
  assert.equal((await spinOnce(A)).status, 402);

  const o = (await A('POST', '/api/orders')).data;
  assert.match(o.code, /^\d{4}$/);
  assert.equal(o.status, 'pending');
  assert.equal((await A('POST', '/api/orders')).data.orderId, o.orderId, '同一设备重复下单返回同一单');
  assert.equal((await A('GET', '/api/status')).data.openOrder.orderId, o.orderId);

  assert.equal((await A('POST', `/api/orders/${o.orderId}/mock-pay`)).status, 404, 'manual 模式没有模拟支付');
  assert.equal((await A('POST', `/api/admin/orders/${o.orderId}/confirm`)).status, 401, '用户不能自己确认');

  assert.equal((await A('POST', `/api/orders/${o.orderId}/claim`)).data.status, 'claimed');
  assert.equal((await A('POST', `/api/orders/${o.orderId}/cancel`)).status, 409, '已点我已付款就不能取消');

  const list = (await adm('GET', '/api/admin/orders')).data;
  assert.ok(list.orders.some((x) => x.orderId === o.orderId && x.status === 'claimed'));

  assert.equal((await adm('POST', `/api/admin/orders/${o.orderId}/confirm`)).data.ok, true);
  assert.equal((await adm('POST', `/api/admin/orders/${o.orderId}/confirm`)).data.ok, false, '重复确认不重复加次数');

  s = (await A('GET', '/api/status')).data;
  assert.equal(s.credits, 1);
  assert.equal(s.openOrder, null);
  const paid = await spinOnce(A);
  assert.equal(paid.data.source, 'paid');
  assert.equal(paid.data.status.credits, 0);

  const stats = (await adm('GET', '/api/admin/orders?scope=all')).data.stats;
  assert.equal(stats.paidOrders, 1);
  assert.equal(stats.paidTotal, '1.00');
});

test('拒绝、取消、看不到别人的订单', async () => {
  const B = client(srv.base, '10.3.0.2');
  const C = client(srv.base, '10.3.0.3');
  const adm = admin(srv.base);
  const o = (await B('POST', '/api/orders')).data;
  assert.equal((await C('GET', `/api/orders/${o.orderId}`)).status, 404);
  assert.equal((await adm('POST', `/api/admin/orders/${o.orderId}/reject`)).data.order.status, 'rejected');
  const s = (await B('GET', '/api/status')).data;
  assert.equal(s.credits, 0);
  assert.equal(s.openOrder, null);
  const o2 = (await B('POST', '/api/orders')).data;
  assert.notEqual(o2.orderId, o.orderId);
  assert.equal((await B('POST', `/api/orders/${o2.orderId}/cancel`)).data.status, 'cancelled');
});

test('超过 30 分钟没点「我已付款」的订单失效，但管理员仍可补确认', async () => {
  const D = client(srv.base, '10.3.0.4');
  const adm = admin(srv.base);
  const o = (await D('POST', '/api/orders')).data;
  backdate(o.orderId, 31 * 60e3); // 把下单时间改到 31 分钟前
  assert.equal((await D('GET', `/api/orders/${o.orderId}`)).data.status, 'expired');
  assert.equal((await D('POST', `/api/orders/${o.orderId}/claim`)).status, 410);
  assert.equal((await D('GET', '/api/status')).data.openOrder, null, '失效的单不再挂着');
  const row = (await adm('GET', '/api/admin/orders?scope=all')).data.orders.find((x) => x.orderId === o.orderId);
  assert.equal(row.status, 'expired');
  assert.equal((await adm('POST', `/api/admin/orders/${o.orderId}/confirm`)).data.ok, true);
  assert.equal((await D('GET', '/api/status')).data.credits, 1);
});

function backdate(orderId, ms) {
  const db = new DatabaseSync(srv.dbFile);
  db.prepare('UPDATE orders SET created_at = ? WHERE id = ?').run(Date.now() - ms, orderId);
  db.close();
}
