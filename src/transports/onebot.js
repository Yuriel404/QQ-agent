import { createHash } from 'node:crypto';
import { OneBotClient, forwardIdFromData, expandForwardNodes } from '../onebot.js';

// LLBot 的 fetch_custom_face 返回 URL 数组。签名刷新时沿用原有笔记和使用计数。
function stickerKey(url) {
  const key = new URL(url);
  for (const param of ['rkey', 'expire', 'expires', 'timestamp']) key.searchParams.delete(param);
  key.searchParams.sort();
  return createHash('sha256').update(key.href).digest('hex').slice(0, 24);
}

export class LuckyLilliaClient extends OneBotClient {
  supportsFaceWrite = false;
  videoActions = ['get_file'];

  async getImageUrl(file) {
    const result = await this.call('get_image', { file: String(file) });
    if (!result?.url) throw new Error('LLBot 未返回可下载的图片地址');
    return result.url;
  }

  async listFaces(previous = []) {
    const urls = await this.call('fetch_custom_face');
    if (!Array.isArray(urls)) throw new Error('fetch_custom_face 未返回 URL 列表');
    const old = new Map();
    for (const item of previous) {
      if (item.source !== 'qq') continue;
      try { old.set(stickerKey(item.url), item.id); } catch { /* 忽略旧库的无效地址 */ }
    }
    const items = new Map();
    for (const url of urls) {
      if (typeof url !== 'string' || !/^https?:\/\//i.test(url)) continue;
      const key = stickerKey(url);
      items.set(key, { id: old.get(key) || 'll_' + key, url });
    }
    if (urls.length && !items.size) throw new Error('没有可用的表情地址，保留本地缓存');
    return [...items.values()];
  }

  async sendPoke(kind, id, userId) {
    // 只发送一次，避免网络超时后重复拍一拍。
    return kind === 'private'
      ? this.call('friend_poke', { user_id: Number(id) })
      : this.call('group_poke', { group_id: Number(id), user_id: Number(userId) });
  }
}

export function createTransport({ cfg, onEvent }) {
  const settings = cfg.snowluma || {};
  const Client = settings.adapter === 'legacy' ? OneBotClient : LuckyLilliaClient;
  return new Client({
    wsUrl: settings.wsUrl, httpUrl: settings.httpUrl, accessToken: settings.accessToken,
    httpToken: settings.httpAccessToken || settings.accessToken, onEvent
  });
}

function forwardSegment(segments) {
  return Array.isArray(segments) ? segments.find(s => s?.type === 'forward')?.data : null;
}

// 工具只接受会话内的消息号。转发资源标识从协议事件或 get_msg 恢复，不能由模型直接指定。
export async function readForward(transport, mid, { segments, resourceId, chatKey } = {}) {
  let data = forwardSegment(segments);
  if (transport instanceof LuckyLilliaClient && !data && !resourceId) {
    const msg = await transport.getMsg(mid);
    if (chatKey && msg?.message_type) {
      const source = msg.message_type === 'group' ? 'group:' + msg.group_id : 'private:' + msg.user_id;
      if (source !== chatKey) throw new Error('转发消息不属于当前会话');
    }
    data = forwardSegment(msg?.message);
  }
  if (data?.content?.length && Array.isArray(data.content)) return expandForwardNodes(data.content);
  const ref = transport instanceof LuckyLilliaClient ? forwardIdFromData(data) || resourceId : null;
  const result = await transport.call('get_forward_msg', { message_id: String(ref || mid) });
  return expandForwardNodes(result?.messages ?? result?.data?.messages);
}
