import { isChatAllowed as allowed } from '../chat-access.js';
import { getConfig, updateConfig } from '../config.js';
import { segmentsToText, extractMediaFromSegments, forwardIdFromData } from '../onebot.js';
import { isAtMe } from '../prompt.js';
import { skillManager } from '../skills/manager.js';
import { extractCandidateUrls, dispatchMediaLinks } from '../media-links.js';
import { readForward } from './onebot.js';

export function createIngest({ store, onebot, orchestrator, emit, log, sender }) {
  // ── 入站事件处理 ──
  let atNameCache = new Map(); // groupId:userId -> name
  async function resolveAtName(groupId, userId) {
    const key = `${groupId}:${userId}`;
    if (atNameCache.has(key)) return atNameCache.get(key);
    try {
      const info = await onebot.getGroupMemberInfo(groupId, userId);
      const name = info?.card || info?.nickname || null;
      if (name) {
        atNameCache.set(key, String(name));
        if (atNameCache.size > 500) atNameCache.clear(); // 简单防膨胀
        return String(name);
      }
    } catch { /* ignore */ }
    return null;
  }

  async function resolveReply(messageId) {
    try {
      const msg = await onebot.getMsg(messageId);
      const senderName = msg?.sender?.card || msg?.sender?.nickname || '';
      let text = '';
      if (Array.isArray(msg?.message)) {
        text = msg.message.map((s) => (s.type === 'text' ? s.data?.text ?? '' : `[${s.type}]`)).join('').trim();
      } else if (typeof msg?.message === 'string') {
        text = msg.message;
      }
      // senderId 一并带回：引用块显示为 名字(QQ:xxx)，与发言人标签同口径 ——
      // 没有它，模型分不清引用的是"哪个张三"
      return { sender: String(senderName), senderId: String(msg?.sender?.user_id ?? ''), text: String(text).slice(0, 120) };
    } catch {
      return null;
    }
  }

  async function ingestMessage(kind, id, event) {
    const cfgNow = getConfig();
    if (!allowed(kind, id, cfgNow)) return; // 白名单外的聊天完全不记录

    const segments = Array.isArray(event.message) ? event.message : null;
    const senderId = String(event.sender?.user_id ?? event.user_id ?? '');
    const senderName = String(event.sender?.card || event.sender?.nickname || senderId || '');

    // 屏蔽名单：被屏蔽群员的消息直接丢弃 —— 不存档、不触发会话、不进提示词背景。
    // 放在最前面：连合并转发展开这种网络请求都不值得为它做。
    // 两道屏蔽：全局（所有群+私聊）优先，其次按群。
    if (senderId) {
      if (cfgNow.globalBlocklist.includes(senderId)) return;
      if (kind === 'group' && (cfgNow.blocklist?.[id] || []).map(String).includes(senderId)) return;
    }
    const media = segments ? extractMediaFromSegments(segments) : [];

    let text;
    const atMarks = [];   // @ 段收集（qq + 渲染原文）：档位判定的权威依据（2026-09-26）
    if (segments) {
      text = await segmentsToText(segments, {
        resolveReply: (mid) => resolveReply(mid),
        resolveAtName: (qq) => kind === 'group' ? resolveAtName(id, qq) : null,
        onAt: (m) => atMarks.push(m),
        // 语音转写（`media.transcribe`）要用它去 get_record 取音频
        onebot
      });
    } else {
      text = String(event.raw_message ?? event.message ?? '').trim();
    }

    // 只解析真实的 forward 段，普通文本中的占位符不能触发协议调用。
    const forward = segments?.find(seg => seg?.type === 'forward');
    if (forward && event.message_id != null) {
      try {
        const ex = await readForward(onebot, event.message_id, { segments });
        if (ex && ex.text) {
          text = ex.text;
          if (ex.media?.length) media.push(...ex.media);
        }
      } catch (e) {
        log(`[ingest] 展开合并转发失败（保留占位符）: ${e?.message ?? e}`);
      }
    }

    if (!text && !media.length) return;

    // ── @ 判定标记（2026-09-26）────────────────────────────────────────
    // 根治两类误判：① 群友 @ 的人与机器人**重名** —— 文本包含匹配必然把
    // 它误判为 @机器人（1 档误响应）；② @ 别人的名字里带关键词 —— 关键词
    // 判定误命中（2 档误响应）。所以：
    //   atMe    有 @ 段时以 QQ 号为准（区分同名的唯一可靠依据）；
    //           没有 @ 段（纯文本/字符串消息）才回落文本匹配 —— 手打"@昵称"
    //           仍是事实上的召唤，不能把它的语义改掉；
    //   atNames 记录渲染进 text 的 @ 片段原文，关键词判定据此剔除。
    const selfIdNow = onebot.selfId || '';
    const atMe = atMarks.length
      ? atMarks.some((m) => m.qq !== 'all' && selfIdNow && String(m.qq) === String(selfIdNow))
      : isAtMe(text, {
        selfId: selfIdNow,
        selfNickname: onebot.selfNickname,
        botName: cfgNow.persona?.botName || ''
      }) || isAtMe(text, { selfNickname: cfgNow.persona?.selfNickname });
    const atNames = atMarks.map((m) => String(m?.text || '')).filter(Boolean);

    // ── 指令禁言：群内任何人 @机器人 + 发送指定指令 → 该群暂时固定 1 档（仅艾特）──
    // 在存档前处理：指令本身也要留档（让机器人知道被禁言了），但先设置禁言状态。
    if (kind === 'group') {
      maybeTriggerCommandMute(id, text, atMe);
    }

    const entry = store.appendIncoming(`${kind}:${id}`, {
      mid: event.message_id,
      forwardId: forwardIdFromData(forward?.data),
      ts: event.time ? Math.round(Number(event.time) * 1000) : Date.now(),
      senderId,
      senderName,
      text: text || '[图片]' ,
      media,
      atMe,
      atNames
    });
    emit('chat-update', `${kind}:${id}`);
    // 逐条触发判定：把刚入库的条目交给编排器（entry 让它能精确标这一条已读）
    orchestrator.onIncoming(`${kind}:${id}`, entry);

    // 链接媒体转发（确定性）：刻意不 await —— 百兆级下载/上传不能卡住 ingest 热路径。
    // 内部已把错误全部收口（含 provider 抛错），这里再挂一次 catch 只为防漏网。
    forwardLinkedMedia(kind, id, text).catch((e) => log(`[media] 链接转发失败：${e?.message ?? e}`));
  }

  /**
   * 指令禁言：检测"@机器人 + 指定指令"，命中则把该群响应档位暂时固定为 1 档。
   * 禁言状态写入 config.commandMute.active[群号] = 到期时间戳（0 = 直到手动解除）。
   */
  function maybeTriggerCommandMute(groupId, text, atMe) {
    const cm = getConfig().commandMute;
    if (!cm || cm.enabled !== true) return;
    const command = String(cm.command || '').trim();
    if (!command) return;
    // 必须同条消息里既 @机器人 又含指令。
    // 2026-09-26：有 @ 段标记时以标记为准（QQ 号判定，能区分同名）——
    // 文本包含匹配会把"@" 与机器人重名的另一个人"误判成召唤，进而误禁言。
    if (!atMe) return;
    if (!text.includes(command)) return;
    // 设置禁言：durationMin>0 则到期时间戳，否则 0（直到手动解除）
    const durationMs = Math.max(0, Number(cm.durationMin) || 0) * 60000;
    const until = durationMs > 0 ? Date.now() + durationMs : 0;
    const active = { ...(getConfig().commandMute?.active || {}) };
    active[String(groupId)] = until;
    updateConfig({ commandMute: { active: { __replace__: active } } });
    const untilStr = until ? new Date(until).toLocaleTimeString('zh-CN', { hour12: false }) : '直到手动解除';
    log(`[指令禁言] 群 ${groupId} 已被「${command}」禁言，响应档位临时固定为 1 档（仅艾特），${untilStr} 解除`);
    emit('chat-update', `group:${groupId}`);
  }

  // ── 链接媒体转发（确定性触发） ──────────────────────────────────────────

  /**
   * 确定性触发：消息里出现 B站/抖音链接 → 下载并转发。
   *
   * 与 LLM 型（注册工具）的区别正在这里：插件开着，条件满足就一定会跑，
   * 模型想忽略也忽略不掉 —— 整条链路上没有任何"让模型决定"的环节。
   *
   * 一个提供者都不在（插件未装/未启用）时立刻返回 —— 零网络请求、零副作用。
   * 调度细节（候选链接提取、多提供者协商、失败文案）在 src/media-links.js，
   * 那部分是纯逻辑、可被测试直接驱动；这里只负责从 skillManager 取提供者。
   */
  async function forwardLinkedMedia(kind, id, text) {
    const providers = skillManager.getCapabilityProviders('media.download');
    if (!providers.length) return;
    await dispatchMediaLinks({
      urls: extractCandidateUrls(text),
      providers,
      ctx: { onebot, sender, kind, chatId: id, text },
      log
    });
  }

  async function ingestPoke(event) {    // OneBot v11: notice_type=notify, sub_type=poke；群拍 target_id，私聊拍自己
    const isGroup = event.group_id != null;
    const id = isGroup ? String(event.group_id) : String(event.user_id);
    const cfgNow = getConfig();
    if (!allowed(isGroup ? 'group' : 'private', id, cfgNow)) return;

    const operatorId = String(event.user_id ?? '');
    // 自己拍的拍（send_poke 的 OneBot 回显）不触发处理——与 message_sent 同理，发送时已留档
    if (operatorId && operatorId === String(event.self_id ?? onebot.selfId)) return;
    // 屏蔽名单对拍一拍同样生效（操作者是被屏蔽群员则丢弃）：全局优先，其次按群
    if (operatorId) {
      if (cfgNow.globalBlocklist.includes(operatorId)) return;
      if (isGroup && (cfgNow.blocklist?.[id] || []).map(String).includes(operatorId)) return;
    }
    const targetId = String(event.target_id ?? event.user_id ?? '');
    const selfId = onebot.selfId;
    // 拍一拍也要记下真实群名片：原先这里硬编码"（拍一拍事件）"，
    // 会覆盖同一 QQ 在普通消息里的真实昵称 —— 记忆整理时取名字会拿到这个占位符，
    // 导致"317183522 的名字叫（拍一拍事件）"这种脏数据。
    const chatKeyNow = `${isGroup ? 'group' : 'private'}:${id}`;
    let operatorName = isGroup ? ((await resolveAtName(id, operatorId)) || '') : '';
    if (!operatorName) {
      const prior = (store.recent(chatKeyNow, { limit: 500 }) || [])
        .find((m) => !m.self && String(m.senderId) === operatorId
          && String(m.senderName || '') && String(m.senderName) !== '（拍一拍事件）');
      operatorName = prior ? String(prior.senderName) : operatorId;
    }
    // 目标名字同样补齐（被拍者的群名片；解析不到就留 QQ 号，formatEntry 会拼 (QQ:xxx)）
    const targetName = (isGroup && String(targetId) !== String(selfId))
      ? ((await resolveAtName(id, targetId)) || targetId)
      : targetId;
    // 展示名：管理员备注 > 群名片（与消息历史同口径）
    const notes = cfgNow.memberNotes || {};
    const opLabel = notes[operatorId] || operatorName || operatorId;
    const tgtLabel = String(targetId) === String(selfId)
      ? '我'
      : (notes[targetId] || targetName || targetId);
    // 文案统一为「X 拍了拍 Y」视角（机器人被拍时 Y=我）。
    // 旧文案"你拍了拍（来自 张三）"视角混乱（读起来像"我拍了别人"），
    // 是机器人被拍时识别错乱的主因。名字带 QQ 号，与发言人标签同口径。
    const opWithId = String(operatorId) ? `${opLabel}(QQ:${operatorId})` : opLabel;
    const tgtWithId = (String(targetId) === String(selfId) || !String(targetId)) ? tgtLabel : `${tgtLabel}(QQ:${targetId})`;
    const text = operatorId === targetId
      ? `[拍一拍] ${opWithId} 拍了拍自己`
      : `[拍一拍] ${opWithId} 拍了拍 ${tgtWithId}`;
    // 拍一拍是"轻量召唤"信号：作为触发批发给模型（isPoke 标记让档位判定
    // 按 1 档响应），但**不进【已读信息】历史**——buildPastState 会跳过 isPoke，
    // 存档里只留一条轻量记录（聊天记录页仍可见，模型历史里不出现）。
    const entry = store.appendIncoming(chatKeyNow, {
      mid: null,
      ts: event.time ? Math.round(Number(event.time) * 1000) : Date.now(),
      senderId: operatorId,
      senderName: operatorName,
      text,
      media: [],
      isPoke: true
    });
    emit('chat-update', `${isGroup ? 'group' : 'private'}:${id}`);
    orchestrator.onIncoming(`${isGroup ? 'group' : 'private'}:${id}`, entry);
  }

  async function handleOneBotEvent(event) {
    if (!event || typeof event !== 'object') return;
    if (event.post_type === 'message') {
      // 自己发的消息（message_sent / self_id 相同）不触发处理（发送时已自行记录）
      if (String(event.user_id ?? event.sender?.user_id ?? '') === String(event.self_id ?? onebot.selfId)) return;
      if (event.message_type === 'group' && event.group_id != null) return ingestMessage('group', String(event.group_id), event);
      if (event.message_type === 'private' && event.user_id != null) return ingestMessage('private', String(event.user_id), event);
      return;
    }
    if (event.post_type === 'notice' && event.notice_type === 'notify' && event.sub_type === 'poke') {
      return ingestPoke(event);
    }
    // 撤回事件：群撤回 group_recall / 好友撤回 friend_recall
    // 用户撤回的消息，后续会话不再发给大模型（从存档里标记/删除）。
    if (event.post_type === 'notice' && (event.notice_type === 'group_recall' || event.notice_type === 'friend_recall')) {
      return handleRecall(event);
    }
    // 群禁言通知：把"机器人自己被禁言/解禁"写进 ban-state 插件。
    // ban-state 的 note-muted/note-unmuted 原本没有任何调用方（插件头注释宣称
    // "写：协议层（收到 OneBot 的 group_ban 通知）"，但这条线从未接上）——
    // 状态永远是空的，#checkSelfMuted 的快路径（known=true 才跳过）形同虚设。
    // OneBot v11：notice_type=group_ban，sub_type=ban（duration=0 表示解禁）。
    if (event.post_type === 'notice' && event.notice_type === 'group_ban') {
      return handleGroupBan(event);
    }
    // meta/心跳等事件忽略
  }

  /**
   * 处理群禁言通知（OneBot group_ban）。
   * 只关心机器人自己被禁言/解禁 —— 别的群员互禁与"发不出消息"无关。
   * duration 秒；OneBot 语义：sub_type=lift_ban 或 duration=0 = 解禁。
   * 插件没装/未启用时这里是空操作，行为与从前完全一致。
   */
  function handleGroupBan(event) {
    const groupId = String(event.group_id ?? '');
    const targetId = String(event.user_id ?? '');
    const selfId = onebot.selfId || '';
    if (!groupId || !selfId || targetId !== selfId) return;
    const chatKey = `group:${groupId}`;
    try {
      for (const p of skillManager.getCapabilityProviders('chat.ban-state', { chatKey, kind: 'group' })) {
        const durationSec = Math.max(0, Number(event.duration) || 0);
        if (event.sub_type === 'lift_ban' || durationSec === 0) {
          p.fn({ chatKey, action: 'note-unmuted' });
          log(`[ban-state] 群 ${groupId} 已解除对机器人的禁言`);
        } else {
          p.fn({ chatKey, action: 'note-muted', durationSec });
          log(`[ban-state] 群 ${groupId} 禁言机器人 ${durationSec} 秒，期间跳过处理`);
        }
      }
    } catch (error) {
      log(`[ban-state] 记录禁言通知失败：${error?.message ?? error}`);
    }
  }

  /** 处理消息撤回：把对应 mid 的存档消息标记为已撤回（后续提示词过滤掉）。 */
  function handleRecall(event) {
    const isGroup = event.notice_type === 'group_recall';
    const chatKey = isGroup ? `group:${String(event.group_id)}` : `private:${String(event.user_id)}`;
    const mid = event.message_id;
    if (mid == null) return;
    const marked = store.markRecalled(chatKey, mid);
    if (marked) {
      log(`[撤回] ${chatKey} 消息 #${mid} 已被撤回，后续不再发给模型`);
      emit('chat-update', chatKey);
    }
  }

  return handleOneBotEvent;
}
