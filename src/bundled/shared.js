import { getConfig } from '../config.js';
import { isVisibleArchiveMessage } from '../chat-access.js';
import { validateImageUrl, safeFetchBinary } from '../safe-fetch.js';
import { compressImage } from '../image-compress.js';
import { detectMime } from '../image-type.js';
import { gifStoryboardDataUrl, gifToVideoDataUrl, resolveGifRoute } from '../gif-to-video.js';

/** 当前配置的 GIF 选路（vision/video 开关组合，规则矩阵见 resolveGifRoute 注释）。 */
export function currentGifRoute() {
  const cfg = getConfig();
  return resolveGifRoute({ vision: cfg.api?.vision !== false, video: cfg.api?.video === true });
}

export async function gifStoryboard(buffer, signal) {
  const sheet = await gifStoryboardDataUrl(buffer, signal);
  if (!sheet) throw new Error('GIF 画面提取失败，请检查文件和 FFmpeg。当前看不到这张动图，请勿猜测画面。');
  const { frameCount, columns, dataUrl } = sheet;
  const caption = frameCount > 1
    ? `这是同一张 GIF 按时间抽取的 ${frameCount} 帧，每行 ${columns} 帧，按从左到右、从上到下的顺序观察动作。`
    : '从这张 GIF 中取得一帧，仅根据这一帧描述可见画面。';
  return { dataUrl, caption };
}

export async function downloadImageAsDataUrl(url, signal) {
  const safeUrl = await validateImageUrl(url);
  const { buffer } = await safeFetchBinary(safeUrl);
  if (!buffer.length) throw new Error('图片内容为空');
  // QQ 的 .jpg 地址和 Content-Type 都可能指向 GIF 或 WebP，以字节为准。
  const mime = detectMime(buffer);
  if (!mime) throw new Error('无法识别图片内容，仅支持 PNG、JPEG、GIF 和 WebP');
  if (mime === 'image/gif') {
    const route = currentGifRoute();
    if (route === 'gif-image') return gifStoryboard(buffer, signal);
    if (route === 'video') {
      const video = await gifToVideoDataUrl(buffer);
      if (video) return { gifVideo: video };
    }
  }
  const compressed = await compressImage(buffer);
  return { dataUrl: `data:${compressed.mime};base64,${compressed.buffer.toString('base64')}` };
}

export function getImagePartsOrVideo(text, results) {
  const parts = [{ type: 'text', text }];
  for (const [i, r] of results.entries()) {
    if (r.caption) parts[0].text += `\n第 ${i + 1} 个附件：${r.caption}`;
    if (r.gifVideo) {
      parts.push({ type: 'video_url', video_url: { url: r.gifVideo.dataUrl } });
    } else {
      parts.push({ type: 'image_url', image_url: { url: r.dataUrl } });
    }
  }
  return { content: parts, videoCount: parts.filter((p) => p.type === 'video_url').length };
}

export function ok(payload) {
  return { content: typeof payload === 'string' ? payload : JSON.stringify(payload, null, 1) };
}

export function err(message) {
  return { content: `错误：${message}`, isError: true };
}

export async function namedChats(ctx, keys) {
  const chats = keys.map((chatKey) => ({ chatKey, name: null }));
  const groups = new Map();
  const peers = new Map();
  for (const chat of chats) {
    const [kind, id] = chat.chatKey.split(':');
    if (kind === 'group') {
      chat.name = ctx.cachedGroupName?.(id) || null;
      if (!chat.name) groups.set(id, chat);
    } else {
      peers.set(id, chat);
    }
  }

  // 每类最多请求一次，且只保留通过会话权限和条数限制的条目。
  async function directory(action) {
    if (!ctx.onebot?.call) return [];
    try {
      const response = await ctx.onebot.call(action, {}, 3000);
      return Array.isArray(response) ? response : (Array.isArray(response?.data) ? response.data : []);
    } catch { return []; }
  }
  const [groupList, friendList] = await Promise.all([
    groups.size ? directory('get_group_list') : [],
    peers.size ? directory('get_friend_list') : []
  ]);
  for (const group of groupList) {
    const chat = groups.get(String(group?.group_id));
    if (chat) chat.name = String(group.group_name || '').trim() || null;
  }
  for (const friend of friendList) {
    const chat = peers.get(String(friend?.user_id));
    if (chat) chat.name = String(friend.remark || '').trim() || String(friend.nickname || '').trim() || null;
  }
  for (const [id, chat] of peers) {
    if (chat.name || !ctx.store?.recent) continue;
    try {
      const recent = ctx.store.recent(chat.chatKey, { limit: 20, includeSelf: false });
      for (const m of recent.reverse()) {
        if (m.self || m.isPoke || String(m.senderId) !== id) continue;
        const name = String(m.senderName || '').trim();
        if (name && name !== id) {
          chat.name = name;
          break;
        }
      }
    } catch { /* 个别存档不可用，保留会话键和空名称。 */ }
  }
  return chats;
}

// 找不到消息 id 时，把当前会话真实可见的 id 告诉模型，避免它继续瞎猜。
export function midHint(ctx, blockedSenders) {
  const mids = ctx.store.recent(ctx.chatKey, { limit: 60 })
    .filter((m) => isVisibleArchiveMessage(m, blockedSenders))
    .map((m) => m.mid)
    .filter((v) => v !== null && v !== undefined && String(v) !== '');
  const uniq = [...new Set(mids.map(String))].slice(-8);
  return uniq.length
    ? `消息 id 只能用聊天记录里每条消息前的 #数字（最近可见：${uniq.join(' ')}），不要自己编`
    : '聊天记录里还没有带 #id 的消息';
}

// 需要数字 QQ 号但模型传了名字时，把当前会话真实可见的成员列出来，让它选一个。
export function memberHint(ctx) {
  const members = ctx.store.activeMembers(ctx.chatKey, 8);
  if (!members.length) return '当前没有可用的成员列表，请先等有群友发言后再试';
  const lines = members.map((m) => `- ${m.name}：${m.userId}`).join('\n');
  return `请从当前会话成员里选一个 QQ 号填进去：\n${lines}`;
}
