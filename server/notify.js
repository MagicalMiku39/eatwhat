// 群机器人通知：用户点了「我已付款」后推一条消息，管理员不用一直开着后台。
// 支持企业微信、钉钉、飞书的「自定义机器人」webhook，按网址自动识别（或用 NOTIFY_TYPE 指定）。
// 发送失败只写日志，绝不影响用户的操作。
import crypto from 'node:crypto';
import { config } from './config.js';

export function notifyType() {
  if (!config.notifyWebhook) return null;
  if (config.notifyType !== 'auto') return config.notifyType;
  let host = '';
  try {
    host = new URL(config.notifyWebhook).hostname;
  } catch {
    return null;
  }
  if (/(^|\.)dingtalk\.com$/.test(host)) return 'dingtalk';
  if (/(^|\.)(feishu\.cn|larksuite\.com)$/.test(host)) return 'feishu';
  return 'wecom'; // 企业微信（qyapi.weixin.qq.com），也作为默认格式
}

const NAMES = { wecom: '企业微信', dingtalk: '钉钉', feishu: '飞书' };
export const notifyLabel = () => (notifyType() ? NAMES[notifyType()] : null);

const hmacBase64 = (key, data) => crypto.createHmac('sha256', key).update(data).digest('base64');

/** 按各平台格式组装请求（含「加签」）。导出供测试使用 */
export function buildRequest(text, now = Date.now()) {
  const type = notifyType();
  let url = config.notifyWebhook;
  let body;
  if (type === 'dingtalk') {
    body = { msgtype: 'text', text: { content: text } };
    if (config.notifySecret) {
      // 钉钉加签：HmacSHA256(key=secret, data=timestamp + "\n" + secret)，再 Base64、URL 编码
      const sign = hmacBase64(config.notifySecret, `${now}\n${config.notifySecret}`);
      url += `${url.includes('?') ? '&' : '?'}timestamp=${now}&sign=${encodeURIComponent(sign)}`;
    }
  } else if (type === 'feishu') {
    body = { msg_type: 'text', content: { text } };
    if (config.notifySecret) {
      // 飞书加签：HmacSHA256(key=timestamp + "\n" + secret, data=空)，再 Base64；时间戳单位是秒
      const ts = Math.floor(now / 1000);
      body.timestamp = String(ts);
      body.sign = hmacBase64(`${ts}\n${config.notifySecret}`, '');
    }
  } else {
    body = { msgtype: 'text', text: { content: text } };
  }
  return { url, body };
}

export async function notify(text) {
  if (!notifyType()) return false;
  const { url, body } = buildRequest(text);
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(5000),
    });
    const data = await res.json().catch(() => ({}));
    // 企业微信 / 钉钉：errcode=0 成功；飞书：code=0 成功
    const code = data.errcode ?? data.code ?? 0;
    if (!res.ok || code !== 0) {
      console.error(`[notify] 发送失败 HTTP ${res.status}: ${JSON.stringify(data).slice(0, 200)}`);
      return false;
    }
    return true;
  } catch (e) {
    console.error(`[notify] 发送失败: ${e.message}`);
    return false;
  }
}
