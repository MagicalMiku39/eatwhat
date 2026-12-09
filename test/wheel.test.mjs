import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, client, LOC } from './helpers.mjs';

let srv;
before(async () => (srv = await startServer({ FREE_PER_DAY: '50' })));
after(() => srv.stop());

const R = 6371000;
const rad = (d) => (d * Math.PI) / 180;
const dist = (a, b) =>
  2 * R * Math.asin(Math.sqrt(Math.sin(rad(b.lat - a.lat) / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(rad(b.lng - a.lng) / 2) ** 2));

/** 搜一个关键词，把搜到的前 n 家加为常去的店，返回加了的店 */
async function addFavs(call, keyword, n = 99, loc = LOC) {
  const items = (await call('POST', '/api/search', { body: { ...loc, keyword } })).data.items.slice(0, n);
  for (const p of items) assert.equal((await call('POST', '/api/favorites', { body: { poiId: p.id } })).status, 200);
  return items;
}

test('没有常去的店：随机 12 家，都在范围内', async () => {
  const call = client(srv.base, '10.4.0.1');
  const w = (await call('POST', '/api/wheel', { body: LOC })).data;
  assert.equal(w.slices.length, 12);
  assert.equal(w.favCount, 0);
  for (const s of w.slices) assert.ok(dist(LOC, s) <= LOC.radius + 1);
});

test('评分筛选只作用于随机的店', async () => {
  const call = client(srv.base, '10.4.0.2');
  const w = (await call('POST', '/api/wheel', { body: { ...LOC, minRating: 4.5 } })).data;
  assert.ok(w.slices.length > 0);
  assert.ok(w.slices.every((s) => Number(s.rating) >= 4.5));
});

test('常去 N 家 + 随机 N 家，随机部分不重复、受评分筛选', async () => {
  const call = client(srv.base, '10.4.0.3');
  const favs = await addFavs(call, '面', 3);
  assert.equal(favs.length, 3);
  const w = (await call('POST', '/api/wheel', { body: { ...LOC, minRating: 4 } })).data;
  const f = w.slices.filter((s) => s.fav), r = w.slices.filter((s) => !s.fav);
  assert.equal(f.length, 3);
  assert.equal(r.length, 3);
  assert.ok(r.every((s) => Number(s.rating) >= 4));
  assert.ok(!r.some((s) => favs.some((p) => p.id === s.id)));
});

test('常去的店：不在当前类别 / 范围内的不上盘，并注明原因', async () => {
  const call = client(srv.base, '10.4.0.4');
  await addFavs(call, '火锅', 1);
  // 演示数据都是中餐：选日料时，收藏的火锅店不属于当前类别
  const jp = (await call('POST', '/api/wheel', { body: { ...LOC, category: 'japanese' } }));
  const fav = jp.status === 200 ? jp.data.favorites[0] : null;
  if (fav) assert.equal(fav.reason, 'category');
  // 换到 5 公里外：超出范围
  const far = { ...LOC, lat: LOC.lat + 0.05 };
  const w = (await call('POST', '/api/wheel', { body: far })).data;
  assert.equal(w.favorites[0].reason, 'out_of_range');
  assert.equal(w.favCount, 0);
});

test('不能添加没搜到过的店；最多 10 家；可以删除', async () => {
  const call = client(srv.base, '10.4.0.5');
  assert.equal((await call('POST', '/api/favorites', { body: { poiId: 'FAKE' } })).status, 404);
  // 演示数据 30 家，用一个几乎都能匹配的字搜出很多
  const items = [];
  for (const kw of ['面', '锅', '饭', '屋', '鸡', '粉', '餐', '馆', '堡', '肉']) {
    items.push(...(await call('POST', '/api/search', { body: { ...LOC, keyword: kw } })).data.items);
  }
  const ids = [...new Set(items.map((p) => p.id))];
  assert.ok(ids.length > 10);
  let last;
  for (const id of ids.slice(0, 11)) last = await call('POST', '/api/favorites', { body: { poiId: id } });
  assert.equal(last.status, 409);
  const del = await call('DELETE', `/api/favorites/${encodeURIComponent(ids[0])}`);
  assert.equal(del.data.count, 9);
});

test('转盘结果来自这一盘；格子里显示的就是可能抽到的', async () => {
  const call = client(srv.base, '10.4.0.6');
  const w = (await call('POST', '/api/wheel', { body: LOC })).data;
  const r = (await call('POST', '/api/spin', { body: { wheelId: w.wheelId } })).data;
  assert.equal(r.poi.id, w.slices[r.index].id);
});
