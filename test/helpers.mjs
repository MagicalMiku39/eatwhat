// 测试工具：每个测试文件启动一个独立的服务（随机端口 + 临时数据库 + 演示数据），互不影响，
// 不消耗高德配额，也不碰 data/ 里的真实数据。
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
export const ADMIN_TOKEN = 'test-admin-token';
export const LOC = { lng: 116.458443, lat: 39.912666, coord: 'gcj02', radius: 1000, category: 'all', minRating: 0 };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 让系统分配一个空闲端口（随便挑的端口可能落在 Windows 保留的端口段里，监听会被拒绝） */
function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

/** 启动服务。extraEnv 覆盖默认配置。返回 { base, port, stop(), log() }。端口偶尔被抢占时自动重试 */
export async function startServer(extraEnv = {}) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await startOnce(extraEnv);
    } catch (e) {
      if (attempt >= 3 || !/EADDRINUSE|EACCES/.test(e.message)) throw e;
    }
  }
}

async function startOnce(extraEnv) {
  const port = await freePort();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eatwhat-test-'));
  const env = {
    ...process.env,
    PORT: String(port),
    HTTPS_PORT: '0',
    DB_FILE: path.join(dir, 'test.db'),
    AMAP_KEY: '', // 演示数据
    ADMIN_TOKEN,
    TRUST_PROXY: '1', // 测试里用 X-Forwarded-For 模拟不同用户的 IP
    LIMIT_MODE: 'ip',
    FREE_PER_DAY: '1',
    PAY_MODE: 'manual',
    PAY_QR_FILE: path.join(dir, 'no-qr.png'),
    NOTIFY_WEBHOOK: '',
    NOTIFY_SECRET: '',
    ...extraEnv,
  };
  // 不读 .env：测试环境完全由上面的配置决定
  const child = spawn(process.execPath, ['server/index.js'], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = '';
  child.stdout.on('data', (d) => (log += d));
  child.stderr.on('data', (d) => (log += d));
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 100; i++) {
    if (child.exitCode !== null) {
      fs.rmSync(dir, { recursive: true, force: true });
      throw new Error(`server exited early:\n${log}`);
    }
    try {
      await fetch(base + '/ca.crt'); // 任意请求，能连上就说明起来了（不走 /api，不占限流额度）
      return {
        base,
        port,
        dbFile: env.DB_FILE,
        log: () => log,
        async stop() {
          if (child.exitCode === null) {
            child.kill();
            await once(child, 'exit');
          }
          fs.rmSync(dir, { recursive: true, force: true });
        },
      };
    } catch {
      await sleep(100);
    }
  }
  child.kill();
  throw new Error(`server did not start:\n${log}`);
}

/**
 * 一个「用户」：自带 cookie（设备 ID），用 X-Forwarded-For 末尾的值当作它的真实 IP。
 * 返回 call(method, path, { body, headers, xffPrefix }) -> { status, headers, data }
 */
export function client(base, ip = '10.1.0.1') {
  let cookie = '';
  const call = async (method, p, { body, headers = {}, xffPrefix = '' } = {}) => {
    const res = await fetch(base + p, {
      method,
      headers: {
        ...(cookie && { cookie }),
        ...(body !== undefined && { 'content-type': 'application/json' }),
        'x-forwarded-for': xffPrefix + ip,
        ...headers,
      },
      body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
    });
    const sc = res.headers.get('set-cookie');
    if (sc) cookie = sc.split(';')[0];
    return { status: res.status, headers: res.headers, data: await res.json().catch(() => null) };
  };
  call.cookie = () => cookie;
  call.ip = ip;
  return call;
}

export const admin = (base, ip = '10.9.9.9') => {
  const call = client(base, ip);
  return (method, p, opts = {}) => call(method, p, { ...opts, headers: { 'x-admin-token': ADMIN_TOKEN, ...opts.headers } });
};

/** 发原始 HTTP 请求（fetch 会自动规范化 ../ 之类的路径，测路径穿越必须用它）。返回状态码 */
export function rawGet(port, rawPath) {
  return new Promise((resolve, reject) => {
    const s = net.connect(port, '127.0.0.1', () =>
      s.write(`GET ${rawPath} HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n`)
    );
    let d = '';
    s.on('data', (c) => (d += c));
    s.on('end', () => resolve(Number(d.split(' ')[1])));
    s.on('error', reject);
  });
}

/** 组一盘再转一次 */
export async function spinOnce(call, loc = LOC) {
  const w = await call('POST', '/api/wheel', { body: loc });
  if (w.status !== 200) return w;
  return call('POST', '/api/spin', { body: { wheelId: w.data.wheelId } });
}

/** 订阅房间的 SSE 推送。返回 { status, contentType, events(收到的状态), closed, last(), close() } */
export async function sse(base, call, code) {
  const ac = new AbortController();
  const res = await fetch(`${base}/api/rooms/${code}/events`, {
    headers: { cookie: call.cookie(), 'x-forwarded-for': call.ip },
    signal: ac.signal,
  });
  const out = { status: res.status, contentType: res.headers.get('content-type'), events: [], closed: false };
  out.last = () => out.events[out.events.length - 1];
  out.close = () => ac.abort();
  if (res.status !== 200) return out;
  (async () => {
    const dec = new TextDecoder();
    let buf = '';
    try {
      for await (const chunk of res.body) {
        buf += dec.decode(chunk, { stream: true });
        let i;
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const block = buf.slice(0, i);
          buf = buf.slice(i + 2);
          if (block.startsWith('event: closed')) out.closed = true;
          else if (block.startsWith('data: ')) out.events.push(JSON.parse(block.slice(6)));
        }
      }
    } catch {}
  })();
  return out;
}

/** 等到 cond() 为真（最多 ms 毫秒） */
export async function until(cond, ms = 3000) {
  for (const t0 = Date.now(); Date.now() - t0 < ms; ) {
    if (cond()) return true;
    await sleep(30);
  }
  return Boolean(cond());
}
