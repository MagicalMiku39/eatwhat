import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
// DB_FILE 可指定数据库文件（测试时用独立的库）
const dbFile = path.resolve(root, process.env.DB_FILE || 'data/eatwhat.db');
fs.mkdirSync(path.dirname(dbFile), { recursive: true });
const db = new DatabaseSync(dbFile);

db.exec(`
  CREATE TABLE IF NOT EXISTS free_spins (
    day TEXT NOT NULL, key TEXT NOT NULL, n INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (day, key)
  );
  CREATE TABLE IF NOT EXISTS credits (
    device TEXT PRIMARY KEY, n INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS orders (
    id TEXT PRIMARY KEY, device TEXT NOT NULL, ip TEXT, amount TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending', created_at INTEGER NOT NULL, paid_at INTEGER,
    code TEXT, claimed_at INTEGER, handled_at INTEGER
  );
  CREATE TABLE IF NOT EXISTS favorites (
    device TEXT NOT NULL, poi_id TEXT NOT NULL, data TEXT NOT NULL, created_at INTEGER NOT NULL,
    PRIMARY KEY (device, poi_id)
  );
  CREATE TABLE IF NOT EXISTS spin_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT, day TEXT, device TEXT, ip TEXT,
    source TEXT, poi_id TEXT, poi_name TEXT, created_at INTEGER
  );
  CREATE TABLE IF NOT EXISTS blocked (
    device TEXT NOT NULL, poi_id TEXT NOT NULL, name TEXT NOT NULL, created_at INTEGER NOT NULL,
    PRIMARY KEY (device, poi_id)
  );
  CREATE INDEX IF NOT EXISTS idx_spin_logs_device ON spin_logs (device, day);
  CREATE TABLE IF NOT EXISTS profiles (
    device TEXT PRIMARY KEY, nickname TEXT NOT NULL, updated_at INTEGER NOT NULL
  );
  -- 今天大家吃什么：每台设备每天一条（以最后一次为准）
  CREATE TABLE IF NOT EXISTS plans (
    day TEXT NOT NULL, device TEXT NOT NULL, nickname TEXT NOT NULL,
    poi_id TEXT NOT NULL, poi TEXT NOT NULL, source TEXT NOT NULL, updated_at INTEGER NOT NULL,
    PRIMARY KEY (day, device)
  );
`);

// 旧库迁移：补上新加的列
const orderCols = db.prepare('PRAGMA table_info(orders)').all().map((c) => c.name);
for (const [col, type] of [['code', 'TEXT'], ['claimed_at', 'INTEGER'], ['handled_at', 'INTEGER']]) {
  if (!orderCols.includes(col)) db.exec(`ALTER TABLE orders ADD COLUMN ${col} ${type}`);
}
db.exec('CREATE INDEX IF NOT EXISTS idx_orders_status ON orders (status, created_at)');

/**
 * 订单状态：
 *   pending   已下单，等用户付款
 *   claimed   用户点了「我已付款」，等管理员确认
 *   paid      管理员确认到账（或模拟支付），已加 1 次机会
 *   rejected  管理员确认没收到钱
 *   cancelled 用户取消
 */
const OPEN = "status IN ('pending', 'claimed')";
// 「有效」的未完成订单：没点「我已付款」的单 30 分钟自动失效（防刷单占位），点了的保留 24 小时等管理员处理
const PENDING_TTL = 30 * 60e3;
const CLAIMED_TTL = 24 * 3600e3;
const ACTIVE = "((status = 'pending' AND created_at > ?) OR (status = 'claimed' AND created_at > ?))";

const q = {
  used: db.prepare('SELECT n FROM free_spins WHERE day = ? AND key = ?'),
  bump: db.prepare(
    'INSERT INTO free_spins (day, key, n) VALUES (?, ?, 1) ON CONFLICT(day, key) DO UPDATE SET n = n + 1'
  ),
  credits: db.prepare('SELECT n FROM credits WHERE device = ?'),
  addCredit: db.prepare(
    'INSERT INTO credits (device, n) VALUES (?, ?) ON CONFLICT(device) DO UPDATE SET n = n + excluded.n'
  ),
  useCredit: db.prepare('UPDATE credits SET n = n - 1 WHERE device = ? AND n > 0'),
  insOrder: db.prepare(
    "INSERT INTO orders (id, device, ip, amount, code, status, created_at) VALUES (?, ?, ?, ?, ?, 'pending', ?)"
  ),
  getOrder: db.prepare('SELECT * FROM orders WHERE id = ?'),
  openOrderFor: db.prepare(
    `SELECT * FROM orders WHERE device = ? AND ${ACTIVE} ORDER BY created_at DESC LIMIT 1`
  ),
  codeInUse: db.prepare(`SELECT 1 FROM orders WHERE code = ? AND ${ACTIVE}`),
  activeByIp: db.prepare(`SELECT COUNT(*) AS n FROM orders WHERE ip = ? AND ${ACTIVE}`),
  claim: db.prepare(
    "UPDATE orders SET status = 'claimed', claimed_at = ? WHERE id = ? AND status = 'pending' AND created_at > ?"
  ),
  cancel: db.prepare("UPDATE orders SET status = 'cancelled', handled_at = ? WHERE id = ? AND status = 'pending'"),
  pay: db.prepare(`UPDATE orders SET status = 'paid', paid_at = ?, handled_at = ? WHERE id = ? AND ${OPEN}`),
  reject: db.prepare(`UPDATE orders SET status = 'rejected', handled_at = ? WHERE id = ? AND ${OPEN}`),
  // 管理员默认只看「用户说已付款」的单；没点已付款的单只显示个数，不刷屏
  listClaimed: db.prepare(
    "SELECT * FROM orders WHERE status = 'claimed' AND created_at > ? ORDER BY claimed_at DESC LIMIT 200"
  ),
  pendingCount: db.prepare("SELECT COUNT(*) AS n FROM orders WHERE status = 'pending' AND created_at > ?"),
  listRecent: db.prepare('SELECT * FROM orders ORDER BY created_at DESC LIMIT 100'),
  spinStats: db.prepare('SELECT source, COUNT(*) AS n FROM spin_logs WHERE day = ? GROUP BY source'),
  paidStats: db.prepare(
    "SELECT COUNT(*) AS n, COALESCE(SUM(CAST(amount AS REAL)), 0) AS total FROM orders WHERE status = 'paid' AND paid_at >= ?"
  ),
  favList: db.prepare('SELECT data FROM favorites WHERE device = ? ORDER BY created_at'),
  favCount: db.prepare('SELECT COUNT(*) AS n FROM favorites WHERE device = ?'),
  favAdd: db.prepare(
    'INSERT INTO favorites (device, poi_id, data, created_at) VALUES (?, ?, ?, ?) ON CONFLICT(device, poi_id) DO UPDATE SET data = excluded.data'
  ),
  favDel: db.prepare('DELETE FROM favorites WHERE device = ? AND poi_id = ?'),
  recentSpun: db.prepare('SELECT DISTINCT poi_id FROM spin_logs WHERE device = ? AND day >= ?'),
  spunName: db.prepare('SELECT poi_name FROM spin_logs WHERE device = ? AND poi_id = ? LIMIT 1'),
  blockList: db.prepare('SELECT poi_id AS id, name FROM blocked WHERE device = ? ORDER BY created_at DESC'),
  blockCount: db.prepare('SELECT COUNT(*) AS n FROM blocked WHERE device = ?'),
  blockAdd: db.prepare(
    'INSERT INTO blocked (device, poi_id, name, created_at) VALUES (?, ?, ?, ?) ON CONFLICT(device, poi_id) DO NOTHING'
  ),
  blockDel: db.prepare('DELETE FROM blocked WHERE device = ? AND poi_id = ?'),
  insLog: db.prepare(
    'INSERT INTO spin_logs (day, device, ip, source, poi_id, poi_name, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
  ),
};

function keysFor(mode, ip, device) {
  if (mode === 'ip') return [`ip:${ip}`];
  if (mode === 'device') return [`dev:${device}`];
  return [`ip:${ip}`, `dev:${device}`];
}

const usedMax = (day, keys) => Math.max(0, ...keys.map((k) => q.used.get(day, k)?.n ?? 0));
const tx = (fn) => {
  db.exec('BEGIN IMMEDIATE');
  try {
    const r = fn();
    db.exec('COMMIT');
    return r;
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
};
// ACTIVE 条件需要的两个时间点
const activeArgs = () => [Date.now() - PENDING_TTL, Date.now() - CLAIMED_TTL];

export function getStatus({ day, ip, device, mode, freePerDay }) {
  const used = usedMax(day, keysFor(mode, ip, device));
  return {
    freeLeft: Math.max(0, freePerDay - used),
    credits: q.credits.get(device)?.n ?? 0,
  };
}

/** 消耗一次机会：优先免费，其次付费次数。返回 'free' | 'paid' | null */
export function consumeChance({ day, ip, device, mode, freePerDay }) {
  return tx(() => {
    const keys = keysFor(mode, ip, device);
    if (usedMax(day, keys) < freePerDay) {
      for (const k of keys) q.bump.run(day, k);
      return 'free';
    }
    if (q.useCredit.run(device).changes > 0) return 'paid';
    return null;
  });
}

export function logSpin({ day, device, ip, source, poi }) {
  q.insLog.run(day, device, ip, source, poi.id, poi.name, Date.now());
}

export const getOrder = (id) => q.getOrder.get(id);
/** 对外展示的状态：没点「我已付款」又超过 30 分钟的单显示为 expired */
export const effectiveStatus = (o) =>
  o.status === 'pending' && o.created_at <= Date.now() - PENDING_TTL ? 'expired' : o.status;
export const openOrderFor = (device) => q.openOrderFor.get(device, ...activeArgs());
export const activeOrdersByIp = (ip) => q.activeByIp.get(ip, ...activeArgs()).n;

/** 建单；同一设备已有未完成订单时直接返回那一单（防止刷单） */
export function createOrder({ id, device, ip, amount }) {
  return tx(() => {
    const existing = q.openOrderFor.get(device, ...activeArgs());
    if (existing) return existing;
    // 4 位数字备注码，方便转账时填写、管理员核对；只需在有效订单里唯一
    let code;
    for (let i = 0; i < 50; i++) {
      const c = String(1000 + Math.floor(Math.random() * 9000));
      if (!q.codeInUse.get(c, ...activeArgs())) {
        code = c;
        break;
      }
    }
    if (!code) code = String(Date.now()).slice(-6);
    q.insOrder.run(id, device, ip, amount, code, Date.now());
    return q.getOrder.get(id);
  });
}

export const claimOrder = (id) => q.claim.run(Date.now(), id, Date.now() - PENDING_TTL).changes > 0;
export const cancelOrder = (id) => q.cancel.run(Date.now(), id).changes > 0;

/** 确认到账并加 1 次机会。幂等：同一订单只会入账一次 */
export function markPaid(orderId) {
  return tx(() => {
    const order = q.getOrder.get(orderId);
    if (!order) return false;
    const now = Date.now();
    if (q.pay.run(now, now, orderId).changes === 0) return false;
    q.addCredit.run(order.device, 1);
    return true;
  });
}

export const rejectOrder = (id) => q.reject.run(Date.now(), id).changes > 0;

export const listOrders = (scope) =>
  scope === 'all' ? q.listRecent.all() : q.listClaimed.all(Date.now() - CLAIMED_TTL);
export const pendingOrderCount = () => q.pendingCount.get(Date.now() - PENDING_TTL).n;

export function todayStats(day) {
  const spins = { free: 0, paid: 0 };
  for (const r of q.spinStats.all(day)) spins[r.source] = r.n;
  const dayStart = Date.parse(`${day}T00:00:00+08:00`);
  const paid = q.paidStats.get(dayStart);
  return { spins, paidOrders: paid.n, paidTotal: Number(paid.total).toFixed(2) };
}

// ---- 常去的店（按设备保存）----
export const FAV_LIMIT = 10;
export const listFavorites = (device) => q.favList.all(device).map((r) => JSON.parse(r.data));

/** 添加收藏；超过上限返回 false */
export function addFavorite(device, poi) {
  return tx(() => {
    const exists = listFavorites(device).some((f) => f.id === poi.id);
    if (!exists && q.favCount.get(device).n >= FAV_LIMIT) return false;
    q.favAdd.run(device, poi.id, JSON.stringify(poi), Date.now());
    return true;
  });
}

export const removeFavorite = (device, poiId) => q.favDel.run(device, poiId).changes > 0;

// ---- 最近转到过的店 / 不想吃的店（按设备）----
/** sinceDay（含）以来这台设备转到过的店 id */
export const recentSpunIds = (device, sinceDay) => new Set(q.recentSpun.all(device, sinceDay).map((r) => r.poi_id));

export const BLOCK_LIMIT = 100;
export const listBlocked = (device) => q.blockList.all(device);

/**
 * 拉黑一家店。只能拉黑自己转到过的店（店名从转盘记录里取，不信任前端）。
 * 返回 'ok' | 'not_spun' | 'full'
 */
export function addBlocked(device, poiId) {
  return tx(() => {
    const row = q.spunName.get(device, poiId);
    if (!row) return 'not_spun';
    if (q.blockCount.get(device).n >= BLOCK_LIMIT) return 'full';
    q.blockAdd.run(device, poiId, row.poi_name, Date.now());
    return 'ok';
  });
}

export const removeBlocked = (device, poiId) => q.blockDel.run(device, poiId).changes > 0;

// ---- 昵称 ----
const pq = {
  getNick: db.prepare('SELECT nickname FROM profiles WHERE device = ?'),
  setNick: db.prepare(
    'INSERT INTO profiles (device, nickname, updated_at) VALUES (?, ?, ?) ON CONFLICT(device) DO UPDATE SET nickname = excluded.nickname, updated_at = excluded.updated_at'
  ),
  delNick: db.prepare('DELETE FROM profiles WHERE device = ?'),
  upsertPlan: db.prepare(
    'INSERT INTO plans (day, device, nickname, poi_id, poi, source, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?) ' +
      'ON CONFLICT(day, device) DO UPDATE SET nickname = excluded.nickname, poi_id = excluded.poi_id, poi = excluded.poi, source = excluded.source, updated_at = excluded.updated_at'
  ),
  delPlan: db.prepare('DELETE FROM plans WHERE day = ? AND device = ?'),
  listPlans: db.prepare('SELECT * FROM plans WHERE day = ? ORDER BY updated_at DESC LIMIT 1000'),
  planPoi: db.prepare('SELECT poi FROM plans WHERE day = ? AND poi_id = ? LIMIT 1'),
};

export const getNickname = (device) => pq.getNick.get(device)?.nickname || '';

/** 设置昵称；传空字符串表示清除（同时把今天的计划撤下，不再公开） */
export function setNickname(device, nickname, day) {
  if (!nickname) {
    pq.delNick.run(device);
    pq.delPlan.run(day, device);
    return;
  }
  pq.setNick.run(device, nickname, Date.now());
}

// ---- 今天大家吃什么 ----
/** 记下这台设备今天要去的店。没设昵称（不公开）的不记 */
export function upsertPlan(day, device, poi, source) {
  const nickname = getNickname(device);
  if (!nickname) return false;
  pq.upsertPlan.run(day, device, nickname, poi.id, JSON.stringify(poi), source, Date.now());
  return true;
}
export const deletePlan = (day, device) => pq.delPlan.run(day, device).changes > 0;
export const listPlans = (day) => pq.listPlans.all(day).map((r) => ({ ...r, poi: JSON.parse(r.poi) }));
/** 今天榜单上出现过的店（「我也去」只能选榜单上的店） */
export const planPoi = (day, poiId) => {
  const r = pq.planPoi.get(day, poiId);
  return r ? JSON.parse(r.poi) : null;
};
