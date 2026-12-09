// 组队转盘：房间状态放在内存里（服务重启后房间消失，2 小时没动静自动关闭），
// 用 SSE（Server-Sent Events）把状态实时推给房间里每个人。
// 这里只管房间本身；扣次数、记录、「今天大家吃什么」由 index.js 的接口处理。
import crypto from 'node:crypto';

export const ROOM_TTL = 2 * 3600e3;
export const MAX_ROOMS = 500;
export const MAX_MEMBERS = 20;
export const MAX_VETOES = 5; // 每个房间最多否决几次（每人 1 次，总数封顶，防止拉一堆小号无限免费重转）
// 和前端动画时长一致；ROOM_SPIN_MS 只给自动化测试用来缩短等待
export const SPIN_MS = Number(process.env.ROOM_SPIN_MS) || 4800;
const CODE_CHARS = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // 去掉容易看错的 I L O 0 1
const CODE_LEN = 5;

const rooms = new Map();

function newCode() {
  for (;;) {
    let c = '';
    for (let i = 0; i < CODE_LEN; i++) c += CODE_CHARS[crypto.randomInt(CODE_CHARS.length)];
    if (!rooms.has(c)) return c;
  }
}

function addEvent(room, text) {
  room.events.push({ at: Date.now(), text });
  if (room.events.length > 20) room.events.shift();
}

export function createRoom({ hostDevice, nickname, slices, loc }) {
  cleanup();
  if (rooms.size >= MAX_ROOMS) return null;
  const room = {
    code: newCode(),
    createdAt: Date.now(),
    active: Date.now(),
    hostDevice,
    loc,
    slices,
    members: new Map([[hostDevice, { nickname, vetoed: false }]]),
    status: 'waiting', // waiting | spinning | done
    spin: { id: 0, index: null, at: 0 },
    result: null,
    vetoes: 0,
    events: [],
    conns: new Set(),
    timer: null,
  };
  addEvent(room, `${nickname} 发起了组队`);
  rooms.set(room.code, room);
  return room;
}

export function getRoom(code) {
  const room = rooms.get(String(code || '').toUpperCase());
  if (!room) return null;
  if (Date.now() - room.active > ROOM_TTL) {
    closeRoom(room);
    return null;
  }
  return room;
}

const touch = (room) => (room.active = Date.now());

/** 加入（已在房间里则更新昵称）。满员返回 false */
export function join(room, device, nickname) {
  const m = room.members.get(device);
  if (!m && room.members.size >= MAX_MEMBERS) return false;
  if (m) m.nickname = nickname;
  else {
    room.members.set(device, { nickname, vetoed: false });
    addEvent(room, `${nickname} 加入了`);
  }
  touch(room);
  broadcast(room);
  return true;
}

/** 退出。房主退出则交给最早加入的人；没人了就关闭房间 */
export function leave(room, device) {
  const m = room.members.get(device);
  if (!m) return;
  room.members.delete(device);
  addEvent(room, `${m.nickname} 退出了`);
  if (device === room.hostDevice) {
    const next = room.members.keys().next();
    if (next.done) return closeRoom(room);
    room.hostDevice = next.value;
    addEvent(room, `${room.members.get(next.value).nickname} 成为房主`);
  }
  touch(room);
  broadcast(room);
}

export const canVeto = (room, device) => {
  const m = room.members.get(device);
  return Boolean(m && !m.vetoed && room.status === 'done' && room.slices.length >= 2 && room.vetoes < MAX_VETOES);
};

/**
 * 开转：服务端决定结果，推给所有人一起看动画；动画结束后状态变为 done 并调用 onDone。
 */
export function beginSpin(room, onDone) {
  const index = crypto.randomInt(room.slices.length);
  room.status = 'spinning';
  room.spin = { id: room.spin.id + 1, index, at: Date.now() };
  room.result = room.slices[index];
  clearTimeout(room.timer);
  room.timer = setTimeout(() => {
    room.status = 'done';
    addEvent(room, `转到了「${room.result.name}」`);
    onDone?.(room);
    broadcast(room);
  }, SPIN_MS + 300);
  room.timer.unref?.();
  touch(room);
  broadcast(room);
  return room.result;
}

/** 否决当前结果：把它从盘上拿掉（之后由调用方重新开转） */
export function veto(room, device) {
  const m = room.members.get(device);
  m.vetoed = true;
  room.vetoes++;
  addEvent(room, `${m.nickname} 否决了「${room.result.name}」`);
  room.slices = room.slices.filter((s) => s.id !== room.result.id);
}

/** 某个人看到的房间状态（每个人的「我」不同） */
export function viewState(room, device) {
  const me = room.members.get(device);
  return {
    code: room.code,
    status: room.status,
    slices: room.slices,
    spin: room.spin,
    serverNow: Date.now(),
    result: room.status === 'waiting' ? null : room.result,
    members: [...room.members].map(([d, m]) => ({
      nickname: m.nickname,
      isHost: d === room.hostDevice,
      vetoed: m.vetoed,
      isMe: d === device,
    })),
    me: { joined: Boolean(me), isHost: device === room.hostDevice, vetoed: Boolean(me?.vetoed), canVeto: canVeto(room, device) },
    vetoesLeft: MAX_VETOES - room.vetoes,
    events: room.events.slice(-6),
    loc: { radius: room.loc.radius, category: room.loc.category, minRating: room.loc.minRating, price: room.loc.price },
  };
}

// ---- SSE ----
function send(room, conn) {
  conn.res.write(`data: ${JSON.stringify(viewState(room, conn.device))}\n\n`);
}

export function broadcast(room) {
  for (const conn of room.conns) send(room, conn);
}

/** 打开一个 SSE 连接：先推一次当前状态，之后有变化就推 */
export function subscribe(room, req, res, device) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-store',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no', // 让 nginx 不要缓冲，消息立即送达
  });
  const conn = { res, device };
  room.conns.add(conn);
  send(room, conn);
  req.on('close', () => room.conns.delete(conn));
}

function closeRoom(room) {
  clearTimeout(room.timer);
  for (const conn of room.conns) {
    conn.res.write('event: closed\ndata: {}\n\n');
    conn.res.end();
  }
  room.conns.clear();
  rooms.delete(room.code);
}

function cleanup() {
  for (const room of rooms.values()) if (Date.now() - room.active > ROOM_TTL) closeRoom(room);
}

// 心跳：防止代理/浏览器把长时间没数据的连接断掉；顺便清理过期房间
setInterval(() => {
  cleanup();
  for (const room of rooms.values()) for (const conn of room.conns) conn.res.write(': ping\n\n');
}, 20e3).unref();
