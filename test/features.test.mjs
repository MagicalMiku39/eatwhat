// 最近转到过的店 / 不想吃这家 / 人均价格筛选
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, client, LOC } from './helpers.mjs';

let srv;
before(async () => (srv = await startServer({ FREE_PER_DAY: '100', EXCLUDE_RECENT_DAYS: '3' })));
after(() => srv.stop());

const wheel = async (call, extra = {}) => (await call('POST', '/api/wheel', { body: { ...LOC, ...extra } })).data;
async function spin(call, extra = {}) {
  const w = await wheel(call, extra);
  return (await call('POST', '/api/spin', { body: { wheelId: w.wheelId } })).data.poi;
}

test('最近转到过的店不再进随机部分', async () => {
  const call = client(srv.base, '10.5.0.1');
  const before = await wheel(call);
  assert.equal(before.excludedRecent, 0);
  const spun = await spin(call);
  const w = await wheel(call);
  assert.equal(w.excludedRecent, 1);
  assert.equal(w.candidateTotal, before.candidateTotal - 1);
  for (let i = 0; i < 5; i++) assert.ok(!(await wheel(call)).slices.some((s) => s.id === spun.id));
  // 别的设备不受影响
  assert.equal((await wheel(client(srv.base, '10.5.0.2'))).excludedRecent, 0);
});

test('附近符合条件的店全都转到过时，不再排除，保证还能转', async () => {
  const call = client(srv.base, '10.5.0.3');
  const cheap = { price: 'lt30' }; // 演示数据里人均 30 以下的只有几家，全部能放进一盘
  const w0 = await wheel(call, cheap);
  const n = w0.slices.length;
  assert.ok(n > 0 && n < 12, `cheap pool size ${n}`);
  // 同一盘反复转（不重新组盘，避免触发组盘限流），直到每家都转到过
  const spun = new Set();
  for (let i = 0; i < 200 && spun.size < n; i++) {
    spun.add((await call('POST', '/api/spin', { body: { wheelId: w0.wheelId } })).data.poi.id);
  }
  assert.equal(spun.size, n);
  const w = await wheel(call, cheap);
  assert.equal(w.recentRelaxed, true);
  assert.equal(w.slices.length, n);
});

test('不想吃这家：只能拉黑转到过的；拉黑后不再出现；可以恢复', async () => {
  const call = client(srv.base, '10.5.0.4');
  const w0 = await wheel(call);
  assert.equal((await call('POST', '/api/blocked', { body: { poiId: w0.slices[0].id } })).status, 404, '没转到过不能拉黑');

  const p = await spin(call);
  const r = await call('POST', '/api/blocked', { body: { poiId: p.id } });
  assert.equal(r.status, 200);
  let w = await wheel(call);
  assert.deepEqual(w.blocked.map((b) => b.id), [p.id]);
  assert.equal(w.blocked[0].name, p.name, '店名取自服务端记录');
  for (let i = 0; i < 5; i++) assert.ok(!(await wheel(call)).slices.some((s) => s.id === p.id));

  assert.equal((await call('DELETE', `/api/blocked/${encodeURIComponent(p.id)}`)).data.count, 0);
  w = await wheel(call);
  assert.equal(w.blocked.length, 0);
});

test('拉黑和常去互斥：拉黑会移出常去；重新加为常去会解除拉黑', async () => {
  const call = client(srv.base, '10.5.0.5');
  const p = await spin(call);
  // 用店名搜到它，加为常去
  const found = (await call('POST', '/api/search', { body: { ...LOC, keyword: p.name } })).data.items.find((x) => x.id === p.id);
  assert.ok(found);
  await call('POST', '/api/favorites', { body: { poiId: p.id } });
  assert.equal((await wheel(call)).favorites.length, 1);

  await call('POST', '/api/blocked', { body: { poiId: p.id } });
  let w = await wheel(call);
  assert.equal(w.favorites.length, 0, '拉黑后不再是常去');
  assert.equal(w.blocked.length, 1);

  await call('POST', '/api/search', { body: { ...LOC, keyword: p.name } });
  await call('POST', '/api/favorites', { body: { poiId: p.id } });
  w = await wheel(call);
  assert.equal(w.favorites.length, 1);
  assert.equal(w.blocked.length, 0, '加回常去后解除拉黑');
});

test('人均价格筛选（只作用于随机的店；没有人均数据的店只在「不限」时出现）', async () => {
  const call = client(srv.base, '10.5.0.6');
  const cases = {
    lt30: (c) => c < 30,
    '30to80': (c) => c >= 30 && c <= 80,
    gt80: (c) => c > 80,
  };
  for (const [price, ok] of Object.entries(cases)) {
    const w = await wheel(call, { price });
    assert.ok(w.slices.length > 0, price);
    assert.ok(w.slices.every((s) => ok(Number(s.cost))), `${price}: ${w.slices.map((s) => s.cost)}`);
  }
  assert.equal((await wheel(call, { price: 'bogus' })).slices.length, 12, '非法值按「不限」处理');
  const none = await call('POST', '/api/wheel', { body: { ...LOC, price: 'gt80', minRating: 4.5 } });
  if (none.status === 404) assert.match(none.data.message, /评分 \/ 人均/);
});
