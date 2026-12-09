// 组队转盘 + 今天大家吃什么
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, client, sse, until, LOC } from './helpers.mjs';

let srv;
// 房间转动时间缩短到 200ms，免得每次等 5 秒
before(async () => (srv = await startServer({ ROOM_SPIN_MS: '200', FREE_PER_DAY: '1' })));
after(() => srv.stop());

const nick = (call, nickname) => call('POST', '/api/profile', { body: { nickname } });
const done = (s) => until(() => s.last()?.status === 'done', 3000);

test('昵称：去掉控制字符、合并空白、最多 12 个字；空字符串表示清除', async () => {
  const A = client(srv.base, '10.7.0.1');
  assert.equal((await A('GET', '/api/profile')).data.nickname, '');
  assert.equal((await nick(A, '  小\u0000王\n\n  同学 ‮')).data.nickname, '小王 同学');
  assert.equal((await nick(A, '一二三四五六七八九十十一十二')).data.nickname.length, 12);
  await nick(A, '');
  assert.equal((await A('GET', '/api/profile')).data.nickname, '');
});

test('今天大家吃什么：设了昵称才公开；可「我也去」；离得远的看不到；清除昵称即撤下', async () => {
  const A = client(srv.base, '10.7.1.1');
  const B = client(srv.base, '10.7.1.2');
  const C = client(srv.base, '10.7.1.3');
  const q = `?lng=${LOC.lng}&lat=${LOC.lat}&coord=gcj02`;

  // B 没设昵称：转了也不公开
  let w = (await B('POST', '/api/wheel', { body: LOC })).data;
  await B('POST', '/api/spin', { body: { wheelId: w.wheelId } });
  assert.equal((await B('GET', '/api/plans' + q)).data.groups.length, 0);

  await nick(A, '小王');
  w = (await A('POST', '/api/wheel', { body: LOC })).data;
  const poi = (await A('POST', '/api/spin', { body: { wheelId: w.wheelId } })).data.poi;
  let v = (await C('GET', '/api/plans' + q)).data;
  assert.equal(v.groups.length, 1);
  assert.equal(v.groups[0].poi.id, poi.id);
  assert.deepEqual(v.groups[0].people.map((p) => p.nickname), ['小王']);
  assert.equal((await A('GET', '/api/plans' + q)).data.mine.poiId, poi.id);

  // 我也去：要先有昵称；只能选榜单上的店
  assert.equal((await C('POST', '/api/plans/join', { body: { poiId: poi.id } })).status, 400);
  await nick(C, '小李');
  assert.equal((await C('POST', '/api/plans/join', { body: { poiId: 'FAKE' } })).status, 404);
  assert.equal((await C('POST', '/api/plans/join', { body: { poiId: poi.id } })).status, 200);
  v = (await B('GET', '/api/plans' + q)).data;
  assert.equal(v.groups[0].people.length, 2);

  // 5 公里外的人看不到
  const far = `?lng=${LOC.lng}&lat=${LOC.lat + 0.05}&coord=gcj02`;
  assert.equal((await B('GET', '/api/plans' + far)).data.groups.length, 0);

  // 取消「我也去」；清除昵称后撤下
  await C('DELETE', '/api/plans/mine');
  assert.equal((await B('GET', '/api/plans' + q)).data.groups[0].people.length, 1);
  await nick(A, '');
  assert.equal((await B('GET', '/api/plans' + q)).data.groups.length, 0);
});

test('组队：发起要昵称；成员实时收到状态；只有房主能转；结果进每个人的「今天吃什么」', async () => {
  const H = client(srv.base, '10.7.2.1');
  const M = client(srv.base, '10.7.2.2');
  assert.equal((await H('POST', '/api/rooms', { body: LOC })).data.error, 'need_nickname');
  await nick(H, '房主');
  await nick(M, '成员');
  const { code } = (await H('POST', '/api/rooms', { body: LOC })).data;
  assert.match(code, /^[A-Z2-9]{5}$/);

  assert.equal((await M('GET', `/api/rooms/${code}`)).data.me.joined, false);
  assert.equal((await M('POST', `/api/rooms/${code}/join`)).data.members.length, 2);

  const sH = await sse(srv.base, H, code);
  const sM = await sse(srv.base, M, code);
  assert.equal(sM.status, 200);
  assert.match(sM.contentType, /text\/event-stream/);
  assert.ok(await until(() => sM.events.length >= 1));
  assert.equal(sM.last().me.isHost, false);
  assert.equal(sH.last().me.isHost, true);

  assert.equal((await M('POST', `/api/rooms/${code}/spin`)).status, 403);
  const r = (await H('POST', `/api/rooms/${code}/spin`)).data;
  assert.equal(r.status, 'spinning');
  assert.ok(await until(() => sM.last().spin.id === 1), '成员实时收到开转');
  assert.equal(sM.last().spin.index, r.spin.index);
  assert.ok(await done(sM));
  const result = sM.last().result;
  assert.equal(result.id, r.slices[r.spin.index].id);

  const q = `?lng=${LOC.lng}&lat=${LOC.lat}&coord=gcj02`;
  const g = (await M('GET', '/api/plans' + q)).data.groups.find((x) => x.poi.id === result.id);
  assert.deepEqual(g.people.map((p) => p.nickname).sort(), ['房主', '成员'].sort());

  // 房主今天的免费次数（1 次）已经用掉了
  assert.equal((await H('POST', `/api/rooms/${code}/spin`)).status, 402);

  // 否决：每人一次，结果从盘上拿掉，免费重转
  const before = sM.last().slices.length;
  const v = await M('POST', `/api/rooms/${code}/veto`);
  assert.equal(v.status, 200);
  assert.equal(v.data.slices.length, before - 1);
  assert.ok(!v.data.slices.some((s) => s.id === result.id));
  assert.ok(await until(() => sM.last().spin.id === 2));
  assert.ok(await done(sM));
  assert.equal(sM.last().me.vetoed, true);
  assert.equal((await M('POST', `/api/rooms/${code}/veto`)).status, 409, '一人只能否决一次');
  assert.ok(sM.last().events.some((e) => /成员 否决了/.test(e.text)));

  // 房主退出 → 成员成为房主；最后一人退出 → 房间关闭，SSE 收到 closed
  await H('POST', `/api/rooms/${code}/leave`);
  assert.ok(await until(() => sM.last().me.isHost === true));
  await M('POST', `/api/rooms/${code}/leave`);
  assert.ok(await until(() => sM.closed));
  assert.equal((await M('GET', `/api/rooms/${code}`)).status, 404);
  sH.close();
  sM.close();
});

test('否决次数每个房间最多 5 次；房间最多 20 人', async () => {
  const H = client(srv.base, '10.7.3.1');
  await nick(H, '房主');
  const { code } = (await H('POST', '/api/rooms', { body: LOC })).data;
  const sH = await sse(srv.base, H, code);
  const members = [];
  for (let i = 0; i < 19; i++) {
    const c = client(srv.base, `10.7.3.${10 + i}`);
    await nick(c, `同事${i}`);
    assert.equal((await c('POST', `/api/rooms/${code}/join`)).status, 200);
    members.push(c);
  }
  const extra = client(srv.base, '10.7.3.99');
  await nick(extra, '多出来的');
  assert.equal((await extra('POST', `/api/rooms/${code}/join`)).status, 409);

  assert.equal((await H('POST', `/api/rooms/${code}/spin`)).status, 200);
  assert.ok(await done(sH));
  let vetoes = 0;
  for (const c of members.slice(0, 7)) {
    const r = await c('POST', `/api/rooms/${code}/veto`);
    if (r.status !== 200) break;
    vetoes++;
    assert.ok(await until(() => sH.last().status === 'spinning' || sH.last().spin.id === vetoes + 1));
    assert.ok(await done(sH));
  }
  assert.equal(vetoes, 5);
  assert.equal(sH.last().vetoesLeft, 0);
  sH.close();
});

test('房间不存在 / 不是成员不能否决', async () => {
  const A = client(srv.base, '10.7.4.1');
  assert.equal((await A('GET', '/api/rooms/ZZZZZ')).status, 404);
  assert.equal((await A('GET', '/api/rooms/ZZZZZ/events')).status, 404);
  await nick(A, '路人');
  const H = client(srv.base, '10.7.4.2');
  await nick(H, '房主');
  const { code } = (await H('POST', '/api/rooms', { body: LOC })).data;
  const sH = await sse(srv.base, H, code);
  await H('POST', `/api/rooms/${code}/spin`);
  assert.ok(await done(sH));
  assert.equal((await A('POST', `/api/rooms/${code}/veto`)).status, 409, '没加入房间不能否决');
  sH.close();
});
