const env = process.env;

export const config = {
  port: Number(env.PORT) || 3000,
  // certs/ 下有证书时同时启动 HTTPS（手机定位必须 HTTPS）；设为 0 关闭
  httpsPort: env.HTTPS_PORT === '0' ? 0 : Number(env.HTTPS_PORT) || 3443,
  amapKey: (env.AMAP_KEY || '').trim(),
  limitMode: ['ip', 'device', 'either'].includes(env.LIMIT_MODE) ? env.LIMIT_MODE : 'ip',
  freePerDay: Number(env.FREE_PER_DAY) || 1,
  // manual: 用户扫管理员收款码转账，管理员后台确认后加次数；mock: 开发用的模拟支付
  payMode: ['manual', 'mock'].includes(env.PAY_MODE) ? env.PAY_MODE : 'manual',
  // 管理员收款码图片路径（data/ 已在 .gitignore 中，不会被提交）
  payQrFile: env.PAY_QR_FILE || 'data/pay-qr.png',
  // 管理后台口令；留空则后台关闭
  adminToken: (env.ADMIN_TOKEN || '').trim(),
  orderAmount: env.ORDER_AMOUNT || '1.00',
  trustProxy: env.TRUST_PROXY === '1',
  // 最近 N 天（含今天）转到过的店不再进随机部分；0 = 不排除
  excludeRecentDays: env.EXCLUDE_RECENT_DAYS === undefined || env.EXCLUDE_RECENT_DAYS === '' ? 3 : Math.max(0, Number(env.EXCLUDE_RECENT_DAYS) || 0),
  // 用户点了「我已付款」后推送到群机器人（企业微信 / 钉钉 / 飞书）；留空不推送
  notifyWebhook: (env.NOTIFY_WEBHOOK || '').trim(),
  notifySecret: (env.NOTIFY_SECRET || '').trim(), // 钉钉 / 飞书「加签」密钥，没开加签就留空
  notifyType: ['wecom', 'dingtalk', 'feishu'].includes(env.NOTIFY_TYPE) ? env.NOTIFY_TYPE : 'auto',
  // 对外访问地址（用于通知里的后台链接），如 https://eat.example.com；留空则通知里不带链接
  publicUrl: (env.PUBLIC_URL || '').trim().replace(/\/+$/, ''),
};
