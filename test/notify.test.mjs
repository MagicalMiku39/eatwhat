// 付款通知：起一个假的「群机器人」接收消息，检查各平台的格式和加签
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import { once } from 'node:events';
import { startServer, client } from './helpers.mjs';

const received = [];
const bot = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    received.push({ url: req.url, body: JSON.parse(body) });
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ errcode: 0, code: 0 }));
  });
});
bot.listen(0, '127.0.0.1');
await once(bot, 'listening');
const HOOK = `http://127.0.0.1:${bot.address().port}/hook?key=abc`;
after(() => bot.close());

const until = async (cond, ms = 3000) => {
  for (const t0 = Date.now(); Date.now() - t0 < ms; ) {
    if (cond()) return true;
    await new Promise((r) => setTimeout(r, 30));
  }
  return false;
};

/** 下单并点「我已付款」，返回订单 */
async function claimOne(base, ip) {
  const call = client(base, ip);
  const o = (await call('POST', '/api/orders')).data;
  await call('POST', `/api/orders/${o.orderId}/claim`);
  return { o, call };
}

test('企业微信格式：点「我已付款」推一条消息，重复点不重复推', async () => {
  const srv = await startServer({ NOTIFY_WEBHOOK: HOOK, NOTIFY_TYPE: 'wecom', PUBLIC_URL: 'https://eat.example.com/' });
  try {
    received.length = 0;
    const { o, call } = await claimOne(srv.base, '10.6.0.1');
    assert.ok(await until(() => received.length === 1));
    const m = received[0];
    assert.equal(m.url, '/hook?key=abc');
    assert.equal(m.body.msgtype, 'text');
    assert.match(m.body.text.content, new RegExp(`备注码：${o.code}`));
    assert.match(m.body.text.content, /¥1\.00/);
    assert.match(m.body.text.content, /https:\/\/eat\.example\.com\/admin\.html/);
    await call('POST', `/api/orders/${o.orderId}/claim`);
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(received.length, 1);
    assert.match(srv.log(), /付款通知: 推送到企业微信群/);
  } finally {
    await srv.stop();
  }
});

test('钉钉加签：URL 带 timestamp 和正确的 sign', async () => {
  const secret = 'SECtest123';
  const srv = await startServer({ NOTIFY_WEBHOOK: HOOK, NOTIFY_TYPE: 'dingtalk', NOTIFY_SECRET: secret });
  try {
    received.length = 0;
    await claimOne(srv.base, '10.6.0.2');
    assert.ok(await until(() => received.length === 1));
    const u = new URL(received[0].url, 'http://x');
    const ts = u.searchParams.get('timestamp');
    const expect = crypto.createHmac('sha256', secret).update(`${ts}\n${secret}`).digest('base64');
    assert.equal(u.searchParams.get('sign'), expect);
    assert.equal(u.searchParams.get('key'), 'abc', '原有参数保留');
    assert.equal(received[0].body.msgtype, 'text');
  } finally {
    await srv.stop();
  }
});

test('飞书格式和加签', async () => {
  const secret = 'feishu-secret';
  const srv = await startServer({ NOTIFY_WEBHOOK: HOOK, NOTIFY_TYPE: 'feishu', NOTIFY_SECRET: secret });
  try {
    received.length = 0;
    await claimOne(srv.base, '10.6.0.3');
    assert.ok(await until(() => received.length === 1));
    const b = received[0].body;
    assert.equal(b.msg_type, 'text');
    assert.match(b.content.text, /有人付款待确认/);
    const expect = crypto.createHmac('sha256', `${b.timestamp}\n${secret}`).update('').digest('base64');
    assert.equal(b.sign, expect);
  } finally {
    await srv.stop();
  }
});

test('机器人连不上时不影响用户点「我已付款」', async () => {
  const srv = await startServer({ NOTIFY_WEBHOOK: 'http://127.0.0.1:9/unreachable', NOTIFY_TYPE: 'wecom' });
  try {
    const call = client(srv.base, '10.6.0.4');
    const o = (await call('POST', '/api/orders')).data;
    const r = await call('POST', `/api/orders/${o.orderId}/claim`);
    assert.equal(r.status, 200);
    assert.equal(r.data.status, 'claimed');
    assert.ok(await until(() => /\[notify\] 发送失败/.test(srv.log())));
  } finally {
    await srv.stop();
  }
});
