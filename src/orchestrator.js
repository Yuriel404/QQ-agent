// 每个 chatKey 一个持久会话。防抖、主动唤醒和提醒分别创建短期 Run。
// 每个聊天最多一个前台 Run。后台任务释放前台名额，由原 Run 接收完成事件。
import { getConfig, storeConfigForChat } from './config.js';
import { record } from './agent-timeline.js';
import { setTimeout as delay } from 'node:timers/promises';
import { isAccessibleChat } from './chat-access.js';
import { randInt } from './util.js';
import { resolveContextTier } from './prompt.js';
import { chatCompletion, chatCompletionWithRetry, isRetryableError } from './llm.js';
import { buildToolDefs } from './tools.js';
import { currentProviders } from './providers.js';
import { skillManager } from './skills/manager.js';
import { runAgent as defaultRunAgent } from './kernel/agent-runner.js';
export { parseInlineToolCalls } from './kernel/agent-runner.js';

export class Orchestrator {
  constructor({ store, memory, stickers, sender, sessions, onebot, emit = null, reminders = null, videoReader = null, runAgent = defaultRunAgent }) {
    this.runAgent = runAgent;
    // 执行器只接收会话依赖与调度回调。可变状态在运行时读取，避免热加载后引用旧工具。
    const owner = this;
    this.agentRuntime = {
      get aborted() { return owner.aborted; },
      get activeTopics() { return owner.activeTopics; },
      get chatNameCache() { return owner.chatNameCache; },
      get emit() { return owner.emit; },
      get promptAnchors() { return owner.promptAnchors; },
      get sessionAbortControllers() { return owner.sessionAbortControllers; },
      get sessionAbortMarks() { return owner.sessionAbortMarks; },
      get toolDefs() { return owner.toolDefs; },

      store, memory, stickers, sender, sessions, onebot, reminders, videoReader,
      activeState: key => this.#activeState(key),
      isLatestRun: (key, seq) => this.runSeq.get(key) === seq,
      chatName: id => this.#chatName(id),
      sandboxStatus: key => this.#sandboxStatus(key),
      runSandbox: (...args) => this.#runSandbox(...args),
      checkReminderDelivery: (...args) => this.#checkReminderDelivery(...args),
    };
    this.store = store;
    this.memory = memory;
    this.stickers = stickers;
    this.sender = sender;
    this.sessions = sessions;
    this.onebot = onebot;
    this.reminders = reminders;   // ReminderStore（可选；闹钟/计时功能）
    this.videoReader = videoReader; // VideoReader（可选；视频读取功能）
    // 事件出口：正常情况下由 app.js 注入（转发到 SSE）。
    // 兜底必须是**明确的 no-op** —— 早先用 createEventBus() 兜底，
    // 但那个总线上永远没人订阅，事件会被静默吞掉，排查时看不到任何线索。
    this.emit = typeof emit === 'function' ? emit : () => {};
    this.toolDefs = buildToolDefs();

    this.chatNameCache = new Map();    // groupId -> name
    this.inFlight = new Set();        // 停机前等待运行中的会话完成落盘
    this.wakeTimers = new Map();       // chatKey -> timer
    // 未读兜底定时器（2026-09-18）：1~3 档下"没触发会话"的散消息，
    // 窗口结束后若一直没有新消息来滚动重判，就在一个固定冷却后标为已读，
    // 免得存档页长期挂着一片假"未读"。有会话触发/有新消息时一律取消。
    this.unreadFallbackTimers = new Map(); // chatKey -> timer
    this.pendingWake = new Set();      // 防抖中等待聚批的 chatKey
    this.pendingSessions = new Map();  // chatKey -> waiting sessionId（防抖期可见的“等待中”会话）
    this.consolidating = new Set();    // 正在整理记忆的 chatKey
    this.runningChats = new Set();     // 正在运行的 chatKey
    this.sandboxRuns = new Map(); // chatKey -> 后台等待沙盒的 sessionId
    this.activeRuns = new Map();       // chatKey -> sessionId
    this.sessionAbortMarks = new Set(); // 用户请求中止的 sessionId（abortSession 打标记，#runAgent 每轮检查）
    this.sessionAbortControllers = new Map(); // sessionId -> AbortController（中止时中断在途 LLM 请求）
    this.runSeq = new Map();           // chatKey -> 第几次处理（跨重启清零即可）
    // ── 活跃模式（chatActive）──
    // chatKey -> { topic, until }：活跃期状态（话题锚点 + 到期时间）。
    // 1/2/3 档触发响应且模型 finish 时带回 activeTopic → 进入活跃期：
    // 活跃期内该群的唤醒忽略档位判定（必响应），提示词注入话题锚点让模型
    // 自判"是否仍在话题上"，偏离/结束则 finish("话题结束") 退出活跃期。
    // 到期自动退出兜底（LLM 忘了判断也不会永远活跃）。
    this.activeTopics = new Map();
    // ── 提示词锚点（前缀缓存深化，2026-09-25）──
    // chatKey -> { readIds, readCount, memberIds }：上一轮发给模型的
    // 【记忆】+【已读信息】前缀状态。下一轮 buildUserPrompt 据此判断能否
    // 原样复用该前缀（连续触发时缓存命中）。#runAgent 结束时从
    // session.promptAnchorState 取回新状态。重启丢失 = 回到标准结构，无害。
    this.promptAnchors = new Map();
    this.paused = false;
    this.pauseReason = null;
    this.proactiveTimer = null;
    this.aborted = false;
    this.reminderTimer = null;         // 提醒调度定时器
  }

  /**
   * 重新读取工具定义。
   *
   * 为什么需要它：构造函数里 `buildToolDefs()` 抓的是一次快照，
   * 而 Skill 是**启动之后**才加载的（loadPlugins 在 start() 里，晚于 Orchestrator 构造）。
   * 不刷新的话，Skill 注册的工具永远进不了会话的工具列表 —— 表现为
   * "插件加载成功但模型看不见"这种最难查的问题。
   * 热重载之后也要再调一次。
   */
  refreshToolDefs() {
    this.toolDefs = buildToolDefs();
    return this.toolDefs.length;
  }

  /**
   * 恢复后处理：所有当前有未读消息的会话都安排一次唤醒，把积压消息补处理掉。
   * 如果模型未配置，wake 会自然跳过（消息保留未读，不丢失）。
   */
  drainBacklogAfterResume() {
    for (const chatKey of this.store.listChats()) {
      if (this.store.unreadCount(chatKey) > 0) this.scheduleWake(chatKey, 0);
    }
  }

  /**
   * 手动重试一条失败的会话（会话页「重试」按钮）。
   *
   * ⚠️ 原地覆盖语义（2026-09-17 用户需求）：**复用同一个会话对象**，不新开。
   * 之前的做法是把触发消息翻回未读再 scheduleWake —— 那会创建一个全新会话，
   * 用户在会话页看到"旧的失败条目 + 新的成功条目"两条记录，账面（该看哪条）
   * 混乱。现在：直接把原会话重置回 running 状态、原对象重跑，全程同一个 id。
   *
   * 做法：恢复触发批（时间窗内翻回未读后重新 drain，拿到的就是当初那批消息）
   * → 复用与自动重试相同的 #resetSessionForRetry 清状态 → 重新走完整 wake 流程。
   * 唤醒流程里的"把等待会话转运行"分支会接住这个 running 状态的会话对象。
   *
   * ⚠️ 只有满足以下条件才允许重试：
   *   · 会话存在且状态是 error（aborted/noreply 不算失败，done 已成功）
   *   · 会话没有发出过任何消息（session.sent 为空）—— 已经说过话的
   *     重试会导致群里看到两遍一样的内容，宁可不允许
   *   · 该会话当前没有正在跑的新运行
   *
   * @returns {{ok:boolean, reason?:string, restored?:number}}
   */
  retrySession(sessionId) {
    if (this.aborted || this.paused) return { ok: false, reason: '服务已停止或暂停，无法重试' };
    const id = String(sessionId || '');
    // 先查 current（运行中/刚复活的），没有再查磁盘留档 —— finish() 会把会话
    // 从 current 移除，"已结束的失败会话"只在磁盘上。只查 current 的话，
    // 每次手动重试都会报"会话不存在"（2026-09-19 修）。
    const s = this.sessions.current.get(id) || this.sessions.get(id);
    if (!s) return { ok: false, reason: '会话不存在' };
    if (s.status !== 'error') return { ok: false, reason: '只有失败的会话才能重试' };
    if (s.reminderIds?.length) return { ok: false, reason: '定时提醒由调度器唤醒；尚未交付的提醒会自动重试。' };
    if (Array.isArray(s.sent) && s.sent.length > 0) return { ok: false, reason: '该会话已发出过消息，重试会导致重复发言' };
    if (this.runningChats.has(s.chatKey) || this.pendingWake.has(s.chatKey)) return { ok: false, reason: '该会话正在运行中' };
    // 把触发批重新标记为未读（消息本体一直在存档里，只是当初被 drain 置了已读）。
    // triggerText 里的文本可能因改名/截断对不上，按会话起止时间窗恢复更稳。
    const restored = this.store.markUnreadInWindow(s.chatKey, s.startedAt, s.endedAt || s.startedAt);
    if (!restored) return { ok: false, reason: '触发消息已无法定位（时间窗内没有可恢复的消息）' };
    // ⚠️ 必须先从 current 注册表"复活"这个已结束的会话：
    // finish() 会把会话从 current 移除（get() 只剩磁盘读取的副本），
    // 后续 #runAgent / markActivity / abortSession 全都靠 current 里的活对象工作。
    // 复活 = 重新放回 current + 重置状态；磁盘文件会在下一次 update 覆盖。
    this.#resetSessionForRetry(s);
    s.status = 'running';
    s.endedAt = null;
    s.startedAt = Date.now();
    this.sessions.current.set(id, s);
    this.sessions.update(id);
    this.emit('session-update', id);
    this.scheduleWake(s.chatKey, 0, { reuseSessionId: id, verified: true });
    return { ok: true, restored };
  }

  // ── 入站接口 ───────────────────────────────────────────────────────────

  /**
   * 收到新消息（已通过白名单校验并写入 store）。
   *
   * 触发语义（2026-09-25 重做）：**逐条判定，一次定生死**。
   * 每条消息入库后立即单独判定它是否触发会话（1 档：被@；2 档：被@/关键词；
   * 3 档：被@/关键词/命中概率；4 档：必定触发）：
   *   · 不触发 → 当场标已读（判定是纯本地计算，通常瞬间完成，
   *     表现为"未读一闪即已读"），消息沉入历史成为【已读信息】。
   *   · 触发   → 该消息保持未读，进入"等待中"倒计时（固定时长，不被重置）。
   *     倒计时内后续到达的消息**不再判定**，只入库置未读，到点后与触发消息
   *     一起被 drain 成【未读信息】。
   *
   * 倒计时不重置、不重新判定是刻意设计：触发消息 X 的判定结果代表"这一批
   * 的锚点"，窗口内追加判定会让"批的触发原因"随每条新消息漂移（reason
   * 与 contextLimit 对不上账）。窗口只是聚批，不是判定窗口。
   */
  onIncoming(chatKey, entry = null) {
    if (this.paused || this.aborted) return;
    // 运行中 / 倒计时中：消息保持未读（不判定、不重置），由会话结束的
    // drain 路径补判定（见 wake 末尾的 drain 注释）。
    if (this.runningChats.has(chatKey)) return;
    if (this.pendingWake.has(chatKey)) return;

    const cfg = getConfig();
    // 前置条件（与 wake 的闸门同口径，在这里提前拦截可以少建一次定时器）：
    //   模型未设置 → 消息保留未读，设置后（下一条消息或恢复积压）自动补处理
    if (!String(cfg.api.model || '').trim()) return;
    // 活跃期内的群：必响应，视作触发（与旧版"跳过判定"语义一致）
    const active = this.#activeState(chatKey);
    if (!active) {
      const tierResult = resolveContextTier({
        triggerEntries: entry ? [entry] : (this.store.peekUnread(chatKey, 1) || []),
        selfNickname: cfg.persona?.selfNickname || this.onebot.selfNickname || '',
        botName: cfg.persona?.botName || '',
        selfId: cfg.onebot?.selfId || this.onebot.selfId || '',
        cfg: storeConfigForChat(chatKey),
        isPrivate: String(chatKey).startsWith('private:'),
        // 单条判定当场掷骰、当场出结果 —— 没有"预判/实跑"两阶段了，
        // 骰子结果由 resolveContextTier 的 reason 带回（含当时的值）。
        roll: null
      });
      if (!tierResult.shouldRespond) {
        // 不触发：这条消息立即标已读（只标这一条，不动窗口外已积压的未读——
        // 那些是上一批遗留，由兜底定时器/下一次触发处理）。
        if (entry) {
          this.store.markEntryRead(chatKey, entry.id);
        } else {
          this.store.markAllRead(chatKey);
        }
        this.emit('chat-update', chatKey);
        return;
      }
    }

    // 触发：进入固定的"等待中"倒计时（不重置）。verified 标记让 wake 知道
    // 这一批是"逐条判定出过触发消息"的，批边界可以信任等待会话的起点。
    this.scheduleWake(chatKey, null, { verified: true });
  }

  /**
   * 进入"等待中"倒计时并到点唤醒（2026-09-25 重做）。
   *
   * 旧版是"防抖聚批"：窗口内每来一条消息就重置倒计时、重跑预判。
   * 新版语义：
   *   · 倒计时长度固定（wakeDelayMs），进入后不被任何因素重置；
   *   · 窗口内新消息只入库（onIncoming 里 pendingWake 直接 return）；
   *   · 除非手动中止（abortSession/abortAll）或全局暂停，倒计时必然走完 → wake。
   * reuseSessionId（原地重试）与 drainBacklogAfterResume（恢复积压）仍走本函数，
   * 但它们是"已确定要跑"的调用，直接排定时器即可。
   */
  scheduleWake(chatKey, delay = null, { reuseSessionId = null, verified = false } = {}) {
    const ms = delay ?? Math.max(0, Number(getConfig().wakeDelayMs) || 2000);
    if (this.pendingWake.has(chatKey) || this.runningChats.has(chatKey) || this.aborted) return;
    let waitingId = reuseSessionId;
    if (!waitingId) {
      const unread = this.store.peekUnread(chatKey, 3);
      const first = unread[0];
      const summary = first ? `${first.senderName || first.senderId}：${String(first.text || '').slice(0, 40)}` : '等待新消息聚批';
      const session = this.sessions.create({
        chatKey, trigger: unread, triggerSummary: summary, status: 'waiting', waitUntil: Date.now() + ms
      });
      waitingId = session.id;
      this.emit('session-start', { sessionId: session.id, chatKey, status: 'waiting', triggerSummary: summary });
      this.emit('chat-update', chatKey);
    }
    this.pendingWake.add(chatKey);
    this.pendingSessions.set(chatKey, waitingId);
    const atCapacity = () => this.runningChats.size >= Math.max(1, Number(getConfig().maxConcurrentRuns) || 2);
    const arm = (delayMs) => {
      const timer = setTimeout(async () => {
        // 保留该批的等待会话和触发判定，直到真正取得运行名额。
        try {
          let muted = false;
          if (!this.paused && !this.aborted && !atCapacity() && chatKey.startsWith('group:')) {
            muted = await this.#checkSelfMuted(chatKey);
          }
          // 检测禁言期间可能被中止，甚至已有下一批占用同一个 chatKey。
          if (this.wakeTimers.get(chatKey) !== timer) return;
          if (!this.paused && !this.aborted && !muted && atCapacity()) {
            const session = this.sessions.current.get(waitingId);
            if (session) {
              session.waitUntil = Date.now() + 3000;
              this.sessions.update(waitingId);
              this.emit('session-update', waitingId);
            }
            arm(3000);
            return;
          }
          this.wakeTimers.delete(chatKey);
          this.pendingSessions.delete(chatKey);
          this.pendingWake.delete(chatKey);
          await this.wake(chatKey, { waitingSessionId: waitingId, reuseSessionId, verified, selfMuted: muted });
        } catch (error) {
          if (this.wakeTimers.get(chatKey) === timer) {
            this.wakeTimers.delete(chatKey);
            this.pendingSessions.delete(chatKey);
            this.pendingWake.delete(chatKey);
          }
          this.#finishWaiting(waitingId, 'error', String(error?.message ?? error));
          console.error(`[orchestrator] wake ${chatKey} 出错:`, error);
        }
      }, delayMs);
      this.wakeTimers.set(chatKey, timer);
    };
    arm(ms);
  }

  /**
   * 活跃模式：取某个会话的活跃期状态；到期/开关关闭时清理并返回 null。
   * 返回 { topic, until } 或 null。
   */
  #activeState(chatKey) {
    const cfg = getConfig();
    if (cfg.chatActive?.enabled !== true) {
      if (this.activeTopics.size) this.activeTopics.delete(chatKey);
      return null;
    }
    const st = this.activeTopics.get(chatKey);
    if (!st) return null;
    if (Date.now() > Number(st.until) || !String(st.topic || '').trim()) {
      this.activeTopics.delete(chatKey);
      return null;
    }
    return st;
  }


  // ── 未读兜底（已随 2026-09-25 触发链路重做移除）────────────────────────
  // 旧语义：1~3 档下"没触发会话"的散消息在防抖窗口后由定时器批量标已读。
  // 新语义：每条消息入库时当场判定，不触发的当场标已读（onIncoming），
  // 不存在"挂着的假未读"，兜底定时器失去存在意义。
  // 保留 #cancelUnreadFallback 的空实现以兼容 abortSession 等旧调用点。
  #cancelUnreadFallback(chatKey) {
    const t = this.unreadFallbackTimers.get(chatKey);
    if (t) { clearTimeout(t); this.unreadFallbackTimers.delete(chatKey); }
  }

  /**
   * 丢弃一个"等待中"会话：让它从会话页**干净消失**，而不是变成"中止"。
   *
   * 用于档位判定"这次不响应"的场景 —— 用户看到的应该是"什么都没发生"，
   * 而不是一条等了半天最后标着"中止"的条目（那会让人以为机器人坏了）。
   * 只有真正运行过（消耗了 token）的会话才走 #finishWaiting 留痕。
   */
  #discardWaiting(sessionId) {
    if (!sessionId) return;
    const s = this.sessions.current.get(sessionId);
    this.sessions.discard(sessionId);
    this.emit('session-end', {
      sessionId,
      chatKey: s?.chatKey || '',
      status: 'discarded',
      discarded: true
    });
  }

  #finishWaiting(sessionId, status, error = '') {
    if (!sessionId) return;
    const s = this.sessions.current.get(sessionId);
    if (!s || this.activeRuns.get(s.chatKey) === sessionId || this.sandboxRuns.get(s.chatKey) === sessionId) return;
    if (error) s.error = error;
    this.sessions.finish(sessionId, status);
    this.emit('session-end', { sessionId, chatKey: s.chatKey, status, error: s.error || null });
  }

  /** 手动触发一次处理（UI 按钮）。 */
  // （「唤醒一次处理」按钮及其 force 唤醒链路已按需求移除：
  //   不触发的消息现在立即标已读，无需手动补处理。）

  // ── 核心循环 ───────────────────────────────────────────────────────────

  async wake(chatKey, options) {
    const run = this.#wake(chatKey, options);
    this.inFlight.add(run);
    try { return await run; }
    finally { this.inFlight.delete(run); }
  }

  async #wake(chatKey, { proactive = false, dueReminders = null, waitingSessionId = null, reuseSessionId = null, verified = false, selfMuted = null } = {}) {
    if (this.aborted) { if (waitingSessionId) this.#finishWaiting(waitingSessionId, 'aborted'); return; }
    if (this.paused && !proactive) { if (waitingSessionId) this.#finishWaiting(waitingSessionId, 'aborted'); return; }
    if (this.runningChats.has(chatKey)) return;

    // 模型未设置：不产生报错会话，消息保留为未读；设置模型后（下一条消息或手动唤醒）自动补处理
    if (!String(getConfig().api.model || '').trim()) {
      if (waitingSessionId) this.#finishWaiting(waitingSessionId, 'aborted', '模型未设置');
      return;
    }

    // ── 会话创建前检测禁言状态：机器人被禁言时不创建会话，消息标记已读 ──
    // 背景：机器人在群里被禁言（shut_up）时，发不出消息。此时创建会话、调模型、
    // 生成回复全是白烧 token —— 最后发送必然失败。提前检测：被禁言则把未读标记
    // 已读（不丢消息，解除后还能作为历史上下文），直接返回，不创建会话。
    if (String(chatKey).startsWith('group:')) {
      const muted = selfMuted ?? await this.#checkSelfMuted(chatKey);
      if (this.aborted || (proactive && this.pendingWake.has(chatKey))) return;
      if (muted) {
        this.store.markAllRead(chatKey);
        if (waitingSessionId) this.#finishWaiting(waitingSessionId, 'aborted', '机器人被禁言');
        this.emit('chat-update', chatKey);
        return;
      }
    }

    // 主动机会可能在异步查禁言期间与入站消息争同一个名额，让入站批优先。
    if (this.runningChats.has(chatKey) || ((proactive || dueReminders) && (this.pendingWake.has(chatKey) ||
        this.runningChats.size >= Math.max(1, Number(getConfig().maxConcurrentRuns) || 2)))) return;

    // ── 取走触发批 ──
    // 触发判定已在 onIncoming 里逐条完成（进入倒计时 = 必定运行），
    // wake 不再做档位终审 —— 倒计时既然未被中止地走到了这里，就直接运行。
    //
    // ⚠️ 批的边界（2026-09-25 补丁 ×2）：未读消息可能有三种来源——
    //   a) 倒计时窗口内的（触发消息 + 聚批追加）→ 进批；
    //   b) 磁盘遗留的旧积压（旧进程/停机期间攒的，从未判定）→ 标已读沉历史；
    //   c) **运行期间进来的**（上个会话 runningChats 占位时 onIncoming 直接
    //      return，从未判定）→ 逐条补判定：
    //        · 有触发消息（@/关键词/概率命中）→ 从最早的触发消息起组批运行；
    //        · 全都不触发 → 全部标已读、不建会话、不调 LLM。
      //      （补丁前的行为：drain 无差别吃掉全部未读 → 大量 tier 0"未触发"
    //       会话 + 【已读信息】为空 + 白烧一次 LLM 调用。）
    const cfgForJudge = getConfig();
    let triggerEntries = [];
    if (!proactive && !dueReminders) {
      const probe = this.store.peekUnread(chatKey, 500) || [];
      if (probe.length === 0 && waitingSessionId) {
        this.#finishWaiting(waitingSessionId, 'aborted');
        return;
      }

      // 判定锚点：
      //   · **verified 批**（onIncoming 判定过触发 → scheduleWake(verified)）→
      //     倒计时起点之后的消息天然在批内，起点之前的旧积压归档；
      //   · **机械批**（drain / drainBacklogAfterResume 排的，无 verified）→
      //     未读从未判定（运行期/停机期间进来的），逐条补判定找最早的触发消息，
      //     它之前的一律归档；全部不触发 → 标已读不建会话。
      //     ⚠️ 不能用"有没有等待会话"区分 —— 机械排定也会建等待会话（UI 可见性
      //     需要它），否则 drain 进来的闲聊会被误当成"触发过"整批塞进唤醒
      //     （2026-09-25 晚的 tier 0 垃圾会话事故就是它）。
      let batchFloorTs = Infinity;
      let hasTrigger = false;
      const active = this.#activeState(chatKey);
      if (verified) {
        if (waitingSessionId) {
          const waiting = this.sessions.current.get(waitingSessionId);
          // 原地重试可能发生在几小时后，仍应使用最初的触发消息时间。
          if (reuseSessionId) batchFloorTs = Number(waiting?.trigger?.[0]?.ts ?? -Infinity);
          else if (waiting?.startedAt) batchFloorTs = Number(waiting.startedAt) - 60_000;
        }
        hasTrigger = true;   // onIncoming 判定过"触发"，批内必然有触发消息
      } else if (!active) {
        // 补判定：对每条未读单独跑 resolveContextTier（与 onIncoming 同口径）
        for (const m of probe) {
          const r = resolveContextTier({
            triggerEntries: [m],
            selfNickname: cfgForJudge.persona?.selfNickname || this.onebot.selfNickname || '',
            botName: cfgForJudge.persona?.botName || '',
            selfId: cfgForJudge.onebot?.selfId || this.onebot.selfId || '',
            cfg: storeConfigForChat(chatKey),
            isPrivate: String(chatKey).startsWith('private:'),
            roll: null
          });
          if (r.shouldRespond) { batchFloorTs = m.ts; hasTrigger = true; break; }   // 最早的触发消息定边界
        }
      } else {
        // 活跃期：必响应，边界 = 最早的未读
        if (probe.length) { batchFloorTs = probe[0].ts; hasTrigger = true; }
      }

      if (!hasTrigger) {
        // 全部未读都不触发：标已读沉历史，不建会话、不调 LLM。
        // 机械批带的等待会话也要干净消失（它只是倒计时的 UI 壳，从未消耗 token）。
        const archived = this.store.markAllRead(chatKey);
        if (archived > 0) {
          console.log(`[orchestrator] ${chatKey} ${archived} 条未读经补判定均未触发，已标已读沉入历史`);
          this.emit('chat-update', chatKey);
        }
        if (waitingSessionId) this.#discardWaiting(waitingSessionId);
        return;
      }

      if (Number.isFinite(batchFloorTs)) {
        const inWindow = probe.filter((m) => m.ts >= batchFloorTs);
        if (inWindow.length === 0) {
          // 理论不可达（触发消息自身就在窗口内）；防御性归档
          const archived = this.store.markAllRead(chatKey);
          if (archived > 0) console.log(`[orchestrator] ${chatKey} ${archived} 条旧积压未读（触发消息已缺失）已标已读归档`);
          if (waitingSessionId) this.#discardWaiting(waitingSessionId);
          this.emit('chat-update', chatKey);
          return;
        }
        batchFloorTs = Math.min(...inWindow.map((m) => m.ts));
      }

      // 确定要响应：兜底定时器没有存在意义了
      this.#cancelUnreadFallback(chatKey);

      // 取走触发批：边界之后的进批，边界之前的旧积压标已读沉入历史
      const { batch, archived } = Number.isFinite(batchFloorTs)
        ? this.store.drainUnreadFrom(chatKey, batchFloorTs)
        : { batch: this.store.drainUnread(chatKey), archived: 0 };
      triggerEntries = batch;
      if (archived > 0) {
        console.log(`[orchestrator] ${chatKey} ${archived} 条旧积压未读已标已读沉入历史（未进本次唤醒）`);
        this.emit('chat-update', chatKey);
      }
      if (triggerEntries.length === 0) {
        if (waitingSessionId) this.#finishWaiting(waitingSessionId, 'aborted');
        return; // 没有未读就不空跑
      }
    } else if (proactive) {
      // 主动机会：不打扰、无触发批，只带状态
      this.store.markAllRead(chatKey); // 把可能的零星未读一并处理掉
    }

    // ── 档位：响应时带多少条已读历史 ──
    // 在唤醒时算一次并固定下来（尤其是随机档的骰子结果），
    // 否则后续每次渲染提示词都会重新掷，会话记录与提示词会对不上。
    // 触发批的"触发原因"以**触发消息 X**的判定为准（onIncoming 里逐条判定时
    // 已出结果，这里对同一批 drain 出来的消息重算一次 resolveContextTier——
    // 判定输入相同（就是这批消息），结果一致；随机档不传 roll、重掷一次并
    // 固定在本次运行里，会话记录（session.contextReason）记录的就是这里的值。
    const cfgNow = getConfig();
    const tierResult = proactive || dueReminders
      ? { tier: 4, count: Math.max(0, Number(storeConfigForChat(chatKey).historyCount) || 80), reason: dueReminders ? '定时提醒' : '主动机会（带历史）', shouldRespond: true }
      : resolveContextTier({
        triggerEntries,
        selfNickname: cfgNow.persona?.selfNickname || this.onebot.selfNickname || '',
        botName: cfgNow.persona?.botName || '',
        selfId: cfgNow.onebot?.selfId || this.onebot.selfId || '',
        cfg: storeConfigForChat(chatKey),
        isPrivate: String(chatKey).startsWith('private:'),   // 私聊恒响应
        roll: null
      });
    // 活跃期覆盖：必响应，读取条数与其余档位一致（统一 historyCount），
    // reason 标注活跃来源，会话页可解释"为什么 1 档设置却响应了"。
    const activeState = this.#activeState(chatKey);
    const effectiveTier = activeState
      ? { tier: 3, count: Math.max(0, Number(storeConfigForChat(chatKey).historyCount) || 80), reason: `活跃期（话题：${activeState.topic}）`, shouldRespond: true }
      : tierResult;

    const seq = (this.runSeq.get(chatKey) || 0) + 1;
    this.runSeq.set(chatKey, seq);
    const [kind, chatId] = String(chatKey).split(':');

    // 触发摘要
    const first = triggerEntries[0];
    const triggerSummary = dueReminders ? `定时提醒（${dueReminders.length} 条）` : proactive
      ? '主动机会（冷场开话题）'
      : (first ? `${first.senderName || first.senderId}：${String(first.text || '').slice(0, 40)}` : '');

    // 把“等待中”会话原地转成运行中；没有等待会话（主动/手动唤醒/原地重试）才走别的分支
    let session = waitingSessionId ? this.sessions.get(waitingSessionId) : null;
    if (session && session.status === 'waiting') {
      this.sessions.current.get(waitingSessionId).status = 'running';
      this.sessions.current.get(waitingSessionId).waitUntil = null;
      this.sessions.current.get(waitingSessionId).trigger = triggerEntries;
      this.sessions.current.get(waitingSessionId).triggerSummary = triggerSummary;
      this.sessions.current.get(waitingSessionId).triggerText = triggerEntries.map((m) => `${m.senderName || m.senderId}: ${String(m.text || '').slice(0, 80)}`).join(' | ').slice(0, 500);
      this.sessions.update(waitingSessionId);
      this.emit('session-update', waitingSessionId);
      session = this.sessions.current.get(waitingSessionId);
    } else if (reuseSessionId) {
      // 原地重试（retrySession）：复用同一个会话对象，不新开条目。
      // retrySession 已把它重置回 running 并放回 current；这里补触发批信息。
      const reused = this.sessions.current.get(reuseSessionId);
      if (!reused) {
        // 理论不可达：会话在唤醒前被清理。退回新建，别让消息丢掉。
        session = this.sessions.create({ chatKey, trigger: triggerEntries, triggerSummary });
        this.emit('session-start', { sessionId: session.id, chatKey, triggerSummary });
      } else {
        reused.trigger = triggerEntries;
        reused.triggerSummary = triggerSummary;
        reused.triggerText = triggerEntries.map((m) => `${m.senderName || m.senderId}: ${String(m.text || '').slice(0, 80)}`).join(' | ').slice(0, 500);
        this.sessions.update(reuseSessionId);
        this.emit('session-update', reuseSessionId);
        session = reused;
      }
    } else {
      session = this.sessions.create({ chatKey, trigger: triggerEntries, triggerSummary });
      this.emit('session-start', { sessionId: session.id, chatKey, triggerSummary });
    }
    this.runningChats.add(chatKey);
    if (dueReminders) session.reminderIds = dueReminders.map(r => r.id);
    this.activeRuns.set(chatKey, session.id);
    this.emit('chat-update', chatKey);

    // ── 会话级重试 ──
    // 单次 API 请求内部已经会重试（见 chatCompletionWithRetry），
    // 这里处理的是"整轮都救不回来"的情况：清干净上下文从头再来一次。
    //
    // ⚠️ 只在**一次都没发出过消息**时才重试 —— 否则重试会导致重复发言。
    // 已经说过话的会话宁可记为 error，也不能让群里看到两遍同样的话。
    // 次数可在设置里配（sessionRetryAttempts，默认 2 = 最多 3 次尝试）；
    // 0 = 关闭自动重试（失败会话仍可在会话页手动重试）。
    const MAX_SESSION_ATTEMPTS = Math.max(1, 1 + (Math.min(5, Math.max(0, Number(getConfig().sessionRetryAttempts) ?? 0) || 0)));
    const videoDownloadCache = new Map();
    let lastError = null;
    try {
      for (let attempt = 1; attempt <= MAX_SESSION_ATTEMPTS; attempt++) {
        try {
          await this.runAgent(this.agentRuntime, session, { kind, chatId, chatKey, triggerEntries, proactive, dueReminders, seq, contextLimit: effectiveTier.count, tierInfo: effectiveTier, activeTopic: activeState ? activeState.topic : null, videoDownloadCache });
          lastError = null;
          break;
        } catch (error) {
          lastError = error;
          const sentCount = (session.sent || []).length;
          const canRetry = attempt < MAX_SESSION_ATTEMPTS
            && isRetryableError(error)
            && sentCount === 0
            && !session.sandboxStarted && !session.remindersDelivered
            && !this.aborted && !this.sessionAbortMarks.has(session.id);
          if (!canRetry) break;

          // 为重试准备干净的上下文：清掉本轮残留，避免脏状态影响下一次
          const wait = 1000 * Math.pow(2, attempt - 1);   // 1s, 2s
          console.warn(`[orchestrator] 会话 ${session.id} 第 ${attempt} 次失败（未发出任何消息），${wait}ms 后重试：${error?.message ?? error}`);
          this.#resetSessionForRetry(session);
          session.activity = `出错重试 ${attempt}/${MAX_SESSION_ATTEMPTS - 1}…`;
          this.sessions.update(session.id);
          this.emit('session-update', session.id);
          await new Promise((r) => setTimeout(r, wait));
        }
      }

      if (lastError) {
        // 用户手动中止（「中止」按钮）打断在途请求时，错误从 #runAgent 一路上抛
        // 到这里 —— 不能记成 error：那会让 UI 亮出"重试"按钮（中止不该重试），
        // 也会让会话账面状态与实际发生的事对不上。按 aborted 收尾（2026-09-19 修）。
        if (this.aborted || this.sessionAbortMarks.has(session.id)) {
          session.error = null;
          this.sessions.finish(session.id, 'aborted');
          this.emit('session-end', { sessionId: session.id, chatKey, status: 'aborted', sent: session.sent.length, usage: session.usage });
          console.log(`[orchestrator] 会话 ${session.id} 被用户中止（错误上抛路径收尾）`);
        } else {
          session.error = String(lastError?.message ?? lastError);
          this.sessions.finish(session.id, 'error');
          this.emit('session-end', { sessionId: session.id, chatKey, status: 'error', error: session.error });
          console.error(`[orchestrator] 运行 ${session.id} 出错:`, lastError);
        }
      }
    } finally {
      await this.videoReader?.releaseDownloads?.(videoDownloadCache);
      this.sessionAbortMarks.delete(session.id);
      this.sessionAbortControllers.delete(session.id);
      if (this.activeRuns.get(chatKey) === session.id) {
        this.activeRuns.delete(chatKey);
        this.runningChats.delete(chatKey);
      }
      this.emit('chat-update', chatKey);
    }

    this.#scheduleUnread(chatKey);
    if (this.runningChats.has(chatKey) || this.sandboxRuns.has(chatKey)) return;

    // 记忆自动整理（后台静默，绝不阻塞/影响聊天主流程）
    if (!this.aborted) this.#maybeConsolidateMemory(chatKey);
  }

  #scheduleUnread(chatKey) {
    // drain：运行期间来的新消息 → 再次新开会话处理（这是"确保看到所有发言"的关键）
    if (!this.aborted && !this.paused) {
      const unread = this.store.unreadCount(chatKey);
      if (unread > 0) {
        const drainDelay = Math.max(200, Number(getConfig().drainDelayMs) || 1200);
        this.scheduleWake(chatKey, drainDelay);
      }
    }
  }

  #sandboxStatus(key) {
    const id = this.sandboxRuns.get(key);
    if (id) {
      const ready = this.sessions.current.get(id)?.events?.at(-1)?.kind === 'ready';
      return '你在本聊天先前发起的任务' + (ready ? '已返回结果，正在等待恢复回复' : '仍在后台执行') +
        '。先前的处理会自动继续。可查历史和回答其他问题，不要重复执行或重置。';
    }
    if (this.sandboxRuns.size >= 8) return '全局后台任务名额已满，本聊天没有待处理的沙盒调用。';
    return '本聊天没有待处理的沙盒调用。需要时可继续使用原有 /work。';
  }

  // 保留原会话的工具调用栈，只借出前台执行名额。等待期间同一聊天可开启新会话。
  async #runSandbox(session, signal, execute, markActivity, label, conversation, name) {
    const { chatKey, id } = session;
    signal.throwIfAborted();
    // 等待模型或工具钩子期间可能已暂停，此时不能再启动远端脚本。
    if (this.paused || this.aborted || !isAccessibleChat(chatKey, getConfig())) {
      this.sessionAbortMarks.add(id);
      throw Error('沙盒会话已中止');
    }
    if (this.activeRuns.get(chatKey) !== id) throw Error('会话已失去执行权');
    if (this.sandboxRuns.has(chatKey) || this.sandboxRuns.size >= 8) {
      return { isError: true, content: '本次未执行。' + this.#sandboxStatus(chatKey) };
    }
    const taskId = conversation.submit(name, label);
    const task = { id:taskId, name, status:'running', startedAt:Date.now() };
    (session.tasks ??= []).push(task);
    session.sandboxStarted = true;
    this.sandboxRuns.set(chatKey, id);
    this.activeRuns.delete(chatKey);
    this.runningChats.delete(chatKey);
    try {
      record(session, 'background', '沙盒后台执行中，请勿重复执行 · ' + label + ' · ' + taskId, name);
      markActivity('沙盒后台执行中…');
      this.emit('chat-update', chatKey);
      this.#scheduleUnread(chatKey);
      const result = await execute();
      signal.throwIfAborted();
      task.status = 'ready';
      record(session, 'ready', '已收到沙盒结果，等待继续 · ' + label, name);
      markActivity('已收到沙盒结果，等待继续…');
      const deadline = Date.now() + 180000;
      const occupied = () => this.runningChats.has(chatKey) || this.pendingWake.has(chatKey) ||
        this.runningChats.size >= Math.max(1, Number(getConfig().maxConcurrentRuns) || 2);
      // 禁言检查也可能异步，申请执行权之前再次确认名额。
      for (;;) {
        signal.throwIfAborted();
        if (Date.now() > deadline) throw Error('沙盒结果等待恢复超时，任务不会自动重做');
        if (occupied()) {
          await delay(100, undefined, { signal });
          continue;
        }
        const muted = chatKey.startsWith('group:') && await this.#checkSelfMuted(chatKey);
        signal.throwIfAborted();
        if (muted || this.aborted || this.paused || !isAccessibleChat(chatKey, getConfig())) {
          this.sessionAbortMarks.add(id);
          throw Error('沙盒会话已中止');
        }
        if (!occupied()) break;
      }
      this.activeRuns.set(chatKey, id);
      this.runningChats.add(chatKey);
      task.status = result.isError ? 'failed' : 'done';
      return { ...result, taskId };
    } finally {
      this.sandboxRuns.delete(chatKey);
      task.endedAt = Date.now();
      if (['running','ready'].includes(task.status)) task.status = 'unknown';
      if (task.status === 'unknown') conversation.settle(taskId, '结果未知，请核对工作区，勿重跑');
      this.emit('chat-update', chatKey);
    }
  }

  /**
   * 为会话重试清理累积状态。
   *
   * 调用前必须确保 session.sent 为空（没发出过任何消息），否则重试会重复发言。
   * #runAgent 本身会重建 messages / 提示词，所以这里只需清掉上一轮留下的痕迹，
   * 避免脏状态（半截的 messages、重复累加的 usage/error）带进下一次尝试。
   *
   * ⚠️ 手动重试（retrySession）复用此函数时注意：已结束会话不在 current 里，
   *    `live` 会回退成传入的 session 对象本身 —— 调用方随后要自己把它放回
   *    current（retrySession 就是这么做的），否则后续 update/finish 找不到活对象。
   */
  #resetSessionForRetry(session) {
    const live = this.sessions.current.get(session.id) || session;
    record(live, 'retry', '上次处理失败，正在重试');
    delete live.sandboxStarted;
    live.messages = [];
    live.sent = [];
    live.feedbacks = [];
    live.rounds = 0;
    live.error = null;
    live.finishReason = null;
    live.activity = '';
    live.inputMessages = [];
    live.usage = { promptTokens: 0, completionTokens: 0, cachedTokens: 0, totalTokens: 0, calls: 0 };
    this.sessions.update(session.id);
    this.emit('session-update', session.id);
  }
  /**
   * 取群名（公开版）。复用 #chatName 的缓存，供 HTTP 接口给 UI 显示用。
   * 与私有版的区别：这个不会因异常抛错，拿不到就返回空串（UI 自行退回显示群号）。
   */
  async getChatName(groupId) {
    try {
      return (await this.#chatName(groupId)) || '';
    } catch {
      return '';
    }
  }

  async #chatName(groupId) {
    if (this.chatNameCache.has(groupId)) return this.chatNameCache.get(groupId);
    try {
      const info = await this.onebot.getGroupInfo(groupId);
      if (info?.group_name) {
        this.chatNameCache.set(groupId, String(info.group_name));
        return String(info.group_name);
      }
    } catch { /* 拿不到就用群号 */ }
    return '';
  }

  // ── 提醒（闹钟/计时）调度 ─────────────────────────────────────────────

  /** 启动提醒调度循环：每 20 秒检查一次到点的提醒并触发。 */
  startReminderLoop() {
    this.stopReminderLoop();
    if (!this.reminders) return;
    const tick = () => {
      if (this.aborted) return;
      this.reminderTimer = setTimeout(tick, 20000);
      this.checkDueReminders().catch(error => console.error('[reminder] 调度出错:', error?.message ?? error));
    };
    this.reminderTimer = setTimeout(tick, 5000);
  }

  stopReminderLoop() {
    if (this.reminderTimer) { clearTimeout(this.reminderTimer); this.reminderTimer = null; }
  }

  // 在提交模型请求前、处理返回动作前核对。若在途被取消，不执行基于旧事项生成的动作，
  // 合批中的其他待办仍保持待处理。首次模型响应成功后先确认送达，再允许产生副作用。
  #checkReminderDelivery(session, acknowledge = false) {
    const allowed = !this.aborted && !this.paused && this.onebot.connected &&
      isAccessibleChat(session.chatKey, getConfig());
    if (allowed) {
      if (session.remindersDelivered) return true;
      if (acknowledge) {
        if (this.reminders.markFiredBatch(session.reminderIds)) {
          session.remindersDelivered = true;
          return true;
        }
      } else {
        const pending = new Set(this.reminders.pending(session.chatKey).map(r => r.id));
        if (session.reminderIds.every(id => pending.has(id))) return true;
      }
    }
    this.sessions.finish(session.id, 'aborted');
    this.emit('session-end', { sessionId: session.id, chatKey: session.chatKey, status: 'aborted', sent: session.sent.length });
    return false;
  }

  /** 同一聊天同时到期的提醒合成一个内部事件，交给现有 Agent 会话处理。 */
  async checkDueReminders() {
    if (!this.reminders || this.aborted || this.paused || !this.onebot.connected || !getConfig().api.model) return;
    const chats = new Set(this.reminders.due().map(r => r.chatKey));
    const runs = [];
    for (const chatKey of chats) {
      if (this.aborted || this.paused || !this.onebot.connected) break;
      if (!isAccessibleChat(chatKey, getConfig())) continue;
      const capacity = Math.max(1, Number(getConfig().maxConcurrentRuns) || 2);
      if (this.runningChats.size >= capacity && runs.length) await Promise.all(runs.splice(0));
      if (this.runningChats.size >= capacity) break;
      if (this.pendingWake.has(chatKey) || this.runningChats.has(chatKey)) continue;
      if (chatKey.startsWith('group:') && await this.#checkSelfMuted(chatKey)) continue;
      // 异步检查期间可能收到新消息、取消提醒或更改白名单。wake 会再次检查会话与名额。
      if (this.aborted || this.paused || !this.onebot.connected || !isAccessibleChat(chatKey, getConfig())) continue;
      const dueReminders = this.reminders.pending(chatKey).filter(r => r.dueAt <= Date.now()).slice(0, 16);
      if (dueReminders.length) {
        runs.push(this.wake(chatKey, { dueReminders, selfMuted: false }).catch(error => {
          console.error('[reminder] 会话唤醒失败:', error?.message ?? error);
        }));
      }
    }
    await Promise.all(runs);
    if (chats.size) this.reminders.prune();
  }

  // ── 主动开话题 ─────────────────────────────────────────────────────────

  startProactiveLoop() {
    this.stopProactiveLoop();
    const tick = async () => {
      const cfg = getConfig();
      const next = randInt(
        Math.max(60000, Number(cfg.proactive?.checkIntervalMinMs) || 1800000),
        Math.max(120000, Number(cfg.proactive?.checkIntervalMaxMs) || 5400000)
      );
      this.proactiveTimer = setTimeout(() => { tick().catch(() => {}); }, next);
      if (this.aborted || this.paused || cfg.proactive?.enabled !== true) return;
      if (this.runningChats.size >= Math.max(1, Number(cfg.maxConcurrentRuns) || 2)) return;
      if (Math.random() > (Number(cfg.proactive?.probability) || 0.25)) return;
      // 挑一个"安静且允许"的群
      const candidates = this.#proactiveCandidates(cfg);
      if (!candidates.length) return;
      const chatKey = candidates[Math.floor(Math.random() * candidates.length)];
      this.wake(chatKey, { proactive: true }).catch((error) => console.error('[orchestrator] proactive 出错:', error));
    };
    this.proactiveTimer = setTimeout(() => { tick().catch(() => {}); }, 15000);
  }

  #proactiveCandidates(cfg) {
    const idleMs = Math.max(300000, Number(cfg.proactive?.idleThresholdMs) || 1800000);
    const allowGroups = (cfg.allow?.groups ?? []).map(String);
    const out = [];
    for (const chatKey of this.store.listChats()) {
      const [kind, id] = chatKey.split(':');
      if (kind !== 'group') continue;
      if (allowGroups.length > 0 ? !allowGroups.includes(id) : !cfg.allowAllWhenEmpty) continue;
      const meta = this.store.getChatMeta(chatKey);
      if (meta.unread > 0) continue;
      if (Date.now() - meta.lastTs < idleMs) continue;
      if (this.runningChats.has(chatKey) || this.sandboxRuns.has(chatKey)) continue;
      out.push(chatKey);
    }
    return out;
  }

  // ── 机器人被禁言检测（会话创建前）──
  // 缓存每个群的禁言状态，避免每条消息都打一次 OneBot。
  #muteCache = new Map();   // chatKey -> { muted: boolean, checkedAt: number }

  /**
   * 检测机器人在该群是否被禁言（shut_up）。
   * 用 get_group_member_info 查自己的 shut_up_timestamp；> 当前时间 = 禁言中。
   * 结果缓存 60 秒（禁言状态不会秒级变化，频繁查询浪费 OneBot 调用）。
   * 查询失败（网络/权限）时返回 false —— 宁可放行让发送时报错，也不误判阻塞正常回复。
   */
  async #checkSelfMuted(chatKey) {
    // ── 快路径：问 ban-state Skill「有没有明确通知过被禁言」──
    // Skill 记录的是 OneBot group_ban 通知与发送被拒这两条真实事件，
    // 有记录就是确定的，可以省掉一次 OneBot 查询 + 一整轮 token。
    // 没有记录**不代表没被禁言**（通知会丢），所以继续往下走查询兜底。
    // 两者互补：事件快、查询准。
    try {
      for (const p of skillManager.getCapabilityProviders('chat.ban-state', { chatKey, kind: 'group' })) {
        const r = p.fn({ chatKey, action: 'check' });
        if (r?.known && r.muted) {
          this.#muteCache.set(chatKey, { muted: true, checkedAt: Date.now() });
          return true;
        }
      }
    } catch { /* Skill 坏了不影响禁言判断，继续走查询 */ }

    const now = Date.now();
    const cached = this.#muteCache.get(chatKey);
    if (cached && now - cached.checkedAt < 60000) return cached.muted;
    let muted = false;
    try {
      const groupId = String(chatKey).split(':')[1];
      const selfId = this.onebot.selfId;
      if (groupId && selfId) {
        const info = await this.onebot.call('get_group_member_info', {
          group_id: Number(groupId),
          user_id: Number(selfId),
          no_cache: false
        });
        const shutUp = Number(info?.shut_up_timestamp ?? info?.shutUpTimestamp ?? 0);
        // shut_up_timestamp 是「到期时刻」（epoch 秒），不是时长，而且解禁后 QQ 不会清零。
        // 判据必须是「到期时刻在未来」。写成 shutUp > 0 会把早就解禁的群当成禁言中，
        // 那个群就再也不回复了（社区版踩过：负数差值被 Math.max(1,...) 夹成 1 秒，永久卡在"剩余 1 秒"）。
        muted = shutUp > 0 && shutUp * 1000 > now;
      }
    } catch {
      muted = false;   // 查询失败放行（发送时若真被禁言会报错，那时再处理）
    }
    this.#muteCache.set(chatKey, { muted, checkedAt: now });
    return muted;
  }

  // ── 群友印象自动整理 ──
  // 触发条件（二者同时满足）：印象条数超过阈值，且距上次整理超过冷却时间。
  //
  // 阈值原为硬编码 8，实测用户群里 5 位成员各 1 条印象（合计 5），5 > 8 恒 false
  // → 自动整理永远不触发。改为可配置（config.memory.consolidateMinImpressions），
  // 且默认值下调，避免在"人不多、印象还没攒起来"的群里彻底失灵。
  static MEMORY_THRESHOLDS = { memberImpression: 4 };
  static MEMBER_MIN_MESSAGES = 3;         // 整理条件：该群友在聊天记录里至少出现 3 条
  static MEMBER_MIN_IMPRESSIONS = 1;      // 整理条件：至少有 1 条印象（旧数据也可整理）
  // "发现新人"：批量整理时，聊天记录里发言够多但完全没有印象的人，也纳入整理（新建印象）。
  // 否则记忆为空的群点整理会得到"没有可整理的群友"，功能对新群完全无效。
  static DISCOVER_MIN_MESSAGES = 20;      // 至少发过这么多条才值得分析
  static DISCOVER_MAX_MEMBERS = 3;        // 单次最多发现几个人（控制成本）

  #maybeConsolidateMemory(chatKey) {
    try {
      const cfg = getConfig();
      if (cfg.memory?.consolidateEnabled === false) return;
      if (this.paused || this.aborted) return;
      if (!cfg.api?.model || !cfg.api?.baseUrl) return;   // 没选模型就不整理
      if (this.consolidating.has(chatKey)) return;
      const st = this.memory.consolidationState(chatKey);
      // 阈值可配置：config.memory.consolidateMinImpressions（默认取类常量）
      // 注意：这里原先误写成裸标识符 T，运行时会抛 ReferenceError 导致自动整理彻底失效。
      const minImpressions = Math.max(1,
        Number(cfg.memory?.consolidateMinImpressions) || Orchestrator.MEMORY_THRESHOLDS.memberImpression);
      // 触发条件二选一：
      //   A. 全群印象总数超过阈值
      //   B. 任一成员的印象条数超过上限
      // 只看总数会在"人少"的群里彻底失灵 —— 比如 3 位成员各 1 条，
      // 总数 3 永远够不到阈值，自动整理形同虚设。
      const maxPerMember = Math.max(2, Number(cfg.memory?.maxImpressionsPerMember) || 5);
      const anyMemberOverloaded = st.members.some((m) => m.count > maxPerMember);
      if (!(st.counts.memberImpression > minImpressions) && !anyMemberOverloaded) return;
      const minInterval = Math.max(30 * 60 * 1000, Number(cfg.memory?.consolidateMinIntervalMs) || 6 * 60 * 60 * 1000);
      if (Date.now() - (st.lastConsolidatedAt || 0) < minInterval) return;
      this.consolidating.add(chatKey);
      this.consolidateMemoryForChat(chatKey)
        .catch((error) => console.error(`[memory] 整理 ${chatKey} 失败:`, error?.message ?? error))
        .finally(() => this.consolidating.delete(chatKey));
    } catch { /* 整理是锦上添花，绝不影响聊天主流程 */ }
  }

  /**
   * 整理群友印象 —— 唯一入口。
   * 手动按钮、自动整理、针对特定群友，三种用法都走这里，避免逻辑分叉走样。
   *
   * @param {string} chatKey  会话 key
   * @param {object} [opts]
   * @param {string[]} [opts.userIds]  只整理这些人（指定群友时用）；不传 = 按规则筛选全部
   * @param {boolean} [opts.force]     跳过冷却/门槛检查（手动触发时用）
   * @returns {Promise<{ok, note, changed, results, skipped, failed}>}
   *
   * 身份识别（"同一个人"的判定）：
   *   1) 优先用记忆里的 userId（QQ 号）匹配聊天记录 senderId；
   *   2) 匹配不到时，用备注名/记忆名反查 senderName，命中后把 QQ 号回写进记忆；
   *   3) 仍匹配不到但有名字 → 允许整理（历史遗留的"按名字存"条目不能永远排队）；
   *   4) 既无名也无号 → 跳过。
   */
  async consolidateMemoryForChat(chatKey, { userIds = null, force = false } = {}) {
    const cfg = getConfig();
    if (!cfg.api?.model || !cfg.api?.baseUrl) throw new Error('模型未配置，无法整理记忆');
    const notes = cfg.memberNotes || {};
    const only = Array.isArray(userIds) && userIds.length
      ? new Set(userIds.map((u) => String(u ?? '').trim()).filter(Boolean))
      : null;

    const stats = this.#scanChatActivity(chatKey);
    const existing = this.memory.members(chatKey);

    // ── 选出要整理的人 ──
    const targets = [];
    const skipped = [];

    // 指定群友但记忆里还没有 → 也要能"新建"印象（这是本功能的关键价值：
    // 聊了 200 条却零印象的人，可以手动让他被分析一次）
    if (only) {
      for (const uid of only) {
        const found = existing.find((m) => String(m.userId || '') === uid);
        if (found) {
          const resolved = this.#resolveIdentity(chatKey, found, stats, notes);
          targets.push({ ...resolved, isNew: false });
          continue;
        }
        // 记忆里没有这个人：用聊天记录里的名字兜底，允许新建
        const name = stats.uidToName.get(uid) || notes[uid] || '';
        if (!name && !stats.memberMsgCount.get(uid)) {
          skipped.push({ userId: uid, name: '', reason: '聊天记录里没有此人发言' });
          continue;
        }
        targets.push({
          userId: uid,
          name: name || `QQ ${uid}`,
          impressions: [],
          isNew: true
        });
      }
    } else {
      // 先整理记忆里已有的人
      const knownUserIds = new Set();
      for (const mem of existing) {
        const resolved = this.#resolveIdentity(chatKey, mem, stats, notes);
        if (String(resolved.userId || '')) knownUserIds.add(String(resolved.userId));
        if (this.#shouldSkip(resolved, force)) {
          skipped.push({
            userId: resolved.userId,
            name: resolved.name,
            reason: this.#skipReason(resolved)
          });
          continue;
        }
        targets.push({ ...resolved, isNew: false });
      }

      // 再"发现"聊天记录里的活跃群友：他们发言很多却没有任何印象。
      // 没有这一步，记忆为空的群（如刚启用记忆的群）点整理只会得到
      // "没有可整理的群友"，功能形同虚设。
      const discoverMin = Math.max(1,
        Number(cfg.memory?.discoverMinMessages) || Orchestrator.DISCOVER_MIN_MESSAGES);
      const discoverMax = Math.max(1,
        Number(cfg.memory?.discoverMaxMembers) || Orchestrator.DISCOVER_MAX_MEMBERS);
      const discovered = [...stats.memberMsgCount.entries()]
        .filter(([uid, n]) => n >= discoverMin && !knownUserIds.has(uid))
        .sort((a, b) => b[1] - a[1])
        .slice(0, discoverMax);
      for (const [uid, n] of discovered) {
        targets.push({
          userId: uid,
          name: stats.uidToName.get(uid) || notes[uid] || `QQ ${uid}`,
          impressions: [],
          isNew: true,
          discoveredFrom: n
        });
      }
    }

    const skippedNote = skipped.length
      ? `（跳过 ${skipped.length} 位：${skipped.slice(0, 3).map((s) => `${s.name || s.userId} ${s.reason}`).join('；')}${skipped.length > 3 ? ' 等' : ''}）`
      : '';

    if (!targets.length) {
      return {
        ok: true,
        note: `没有可整理的群友${skippedNote || (only ? '（未指定有效群友）' : '（该群还没有任何群友印象，且聊天记录里没有发言足够多的活跃成员）')}`,
        changed: 0,
        results: [],
        skipped,
        failed: []
      };
    }

    // ── 逐个整理 ──
    const results = [];
    const failed = [];
    let changed = 0;

    for (const mem of targets) {
      if (this.aborted) break;
      const before = mem.impressions.map((e) => e.content);
      try {
        const next = await this.#consolidateOneMember(chatKey, mem, { force, stats });
        if (!next) { failed.push({ userId: mem.userId, name: mem.name, reason: '模型返回无法解析' }); continue; }
        const after = next.impressions.map((e) => e.content);
        const isChanged = after.length !== before.length || after.some((c, i) => c !== before[i]);
        if (isChanged) changed += 1;
        results.push({
          userId: mem.userId,
          name: mem.name,
          before: before.length,
          after: after.length,
          changed: isChanged,
          isNew: !!mem.isNew
        });
      } catch (error) {
        failed.push({ userId: mem.userId, name: mem.name, reason: String(error?.message ?? error) });
      }
    }

    const discoveredCount = targets.filter((t) => t.isNew).length;
    const note = this.#buildConsolidateNote({
      total: targets.length, changed, failed, skipped, only, discoveredCount
    });
    this.#markConsolidated(chatKey, targets.map((t) => t.userId).filter(Boolean));
    return { ok: true, note, changed, results, skipped, failed };
  }

  /** 统计会话里各成员的出现次数与名字（用于身份识别与"新建印象"）。 */
  #scanChatActivity(chatKey) {
    const memberMsgCount = new Map();
    const nameMsgCount = new Map();
    const nameToUserId = new Map();
    const uidToName = new Map();
    for (const m of this.store.recent(chatKey, { limit: 2000 })) {
      if (m.self || !m.senderId) continue;
      const uid = String(m.senderId);
      memberMsgCount.set(uid, (memberMsgCount.get(uid) || 0) + 1);
      const nm = String(m.senderName || '').trim();
      // 跳过占位名（历史脏数据：拍一拍事件曾把 senderName 写成"（拍一拍事件）"）
      if (nm && !PLACEHOLDER_NAMES.has(nm)) {
        nameMsgCount.set(nm, (nameMsgCount.get(nm) || 0) + 1);
        if (!nameToUserId.has(nm)) nameToUserId.set(nm, uid);
        if (!uidToName.has(uid)) uidToName.set(uid, nm);
      }
    }
    return { memberMsgCount, nameMsgCount, nameToUserId, uidToName };
  }

  /** 确定一个记忆条目的 QQ 号（必要时反查名字并回写记忆文件）。 */
  #resolveIdentity(chatKey, mem, stats, notes) {
    let userId = String(mem.userId || '').trim();
    let msgCount = userId ? (stats.memberMsgCount.get(userId) || 0) : 0;

    if (msgCount < Orchestrator.MEMBER_MIN_MESSAGES) {
      const candidates = [notes[userId], mem.name, userId].filter(Boolean);
      for (const name of candidates) {
        const byName = stats.nameMsgCount.get(name) || 0;
        if (byName >= Orchestrator.MEMBER_MIN_MESSAGES) {
          const matched = stats.nameToUserId.get(name) || '';
          if (matched) {
            userId = matched;
            msgCount = byName;
            try {
              this.memory.replaceMember(chatKey, userId, mem.name, mem.impressions.map((e) => e.content));
            } catch { /* 回写失败不阻塞整理 */ }
          }
          break;
        }
      }
    }
    return { ...mem, userId, name: mem.name || stats.uidToName.get(userId) || '', msgCount };
  }

  /** 批量整理时是否跳过某人（指定群友 / 强制模式不跳过）。 */
  #shouldSkip(resolved, force) {
    if (force) return false;
    if (resolved.msgCount < Orchestrator.MEMBER_MIN_MESSAGES && !String(resolved.name || '').trim()) return true;
    if (resolved.msgCount < Orchestrator.MEMBER_MIN_MESSAGES && !resolved.impressions.length) return true;
    if (resolved.impressions.length < Orchestrator.MEMBER_MIN_IMPRESSIONS) return true;
    return false;
  }

  #skipReason(resolved) {
    if (resolved.impressions.length < Orchestrator.MEMBER_MIN_IMPRESSIONS) return '没有印象';
    if (resolved.msgCount < Orchestrator.MEMBER_MIN_MESSAGES) return '聊天记录出现不足 3 条';
    return '无法确认身份';
  }

  /** 生成人话总结：区分"整理过但没变化"与"真的失败了"。 */
  #buildConsolidateNote({ total, changed, failed, skipped, only, discoveredCount = 0 }) {
    const skippedNote = skipped.length
      ? `（跳过 ${skipped.length} 位：${skipped.slice(0, 3).map((s) => `${s.name || s.userId} ${s.reason}`).join('；')}${skipped.length > 3 ? ' 等' : ''}）`
      : '';
    const head = only ? '已整理指定群友' : '已整理';
    const discoverNote = discoveredCount > 0 ? `（其中 ${discoveredCount} 位是新建印象）` : '';
    const body = changed > 0
      ? `${head} ${total} 位${discoverNote}，其中 ${changed} 位印象有更新`
      : `${head} ${total} 位${discoverNote}，内容无需改动（印象已足够精简）`;
    const failNote = failed.length
      ? `；${failed.length} 位失败（已保留原印象）`
      : '';
    return body + failNote + skippedNote;
  }

  /** 记录整理时间，供冷却判断使用。 */
  #markConsolidated(chatKey, userIds) {
    const now = Date.now();
    try {
      this.memory.markConsolidated(chatKey, now, userIds);
    } catch (error) {
      console.warn('[memory] 记录整理时间失败:', error?.message ?? error);
    }
  }

  /**
   * 整理单个群友的印象。
   *
   * 两种模式：
   *   - 整理模式（已有印象）：合并重复、删过时，只减不增，绝不发明新事实
   *   - 新建模式（isNew，针对零印象的活跃群友）：读他最近的发言，提炼长期印象
   *
   * 新建模式是本功能的关键补充：实测有群友聊了 200+ 条却零印象，
   * 而模型日常几乎不主动调 memory_append —— 没有这个入口就永远补不上。
   */
  async #consolidateOneMember(chatKey, mem, { force = false, stats = null } = {}) {
    const existing = mem.impressions || [];
    const isNew = !!mem.isNew || (!existing.length && !!force);

    const { system, user } = isNew
      ? this.#buildNewImpressionPrompt(chatKey, mem, stats)
      : this.#buildConsolidatePrompt(mem);

    const res = await this.#memoryChat([
      { role: 'system', content: system },
      { role: 'user', content: user }
    ]);

    const parsed = extractJsonObject(String(res?.message?.content ?? ''));
    if (!parsed) {
      console.warn(`[memory] ${isNew ? '新建' : '整理'} ${chatKey}/${mem.userId || mem.name} 结果无法解析为 JSON，本轮放弃`);
      if (process.env.QQ_AGENT_DEBUG_MEMORY) {
        console.warn('[memory][debug] 原始返回 =', JSON.stringify(String(res?.message?.content ?? '')).slice(0, 1500));
      }
      return null;
    }

    const raw = Array.isArray(parsed.impressions) ? parsed.impressions : [];
    const maxKeep = Number(getConfig().memory?.maxImpressionsPerMember) || 5;

    // 整理模式：条数变多 = 疑似幻觉，放弃（保留原印象）
    if (!isNew && raw.length > existing.length) {
      console.warn(`[memory] 整理 ${chatKey}/${mem.userId} 结果条数变多（${existing.length}→${raw.length}），疑似幻觉，放弃`);
      return null;
    }

    const clean = raw
      .map((s) => String(s ?? '').trim())
      .filter(Boolean)
      .slice(0, maxKeep)
      .map((content) => content.slice(0, 120));

    return this.memory.replaceMember(chatKey, mem.userId, mem.name, clean);
  }

  /** 整理模式：合并/删减已有印象。 */
  #buildConsolidatePrompt(mem) {
    const fmtTs = (t) => new Date(t).toISOString().slice(0, 16).replace('T', ' ');
    const lines = [`群友 QQ：${mem.userId}`, `当前名字：${mem.name}`];
    for (const e of mem.impressions) lines.push(`- ${e.content} (${fmtTs(e.createdAt)})`);
    const maxKeep = Number(getConfig().memory?.maxImpressionsPerMember) || 5;
    return {
      system: '你是聊天机器人的记忆整理模块，负责整理对某一位群友的长期印象。你只做合并、改写与删除，绝不发明任何新事实。输出必须是严格的 JSON 对象，不要 Markdown 代码块，不要任何解释文字。格式：{"impressions":["…"]}',
      user: [
        '下面是机器人对一位群友的全部印象，请整理：',
        '1. 把同义/重复的印象合并成一条，以最新的观感为准。',
        '2. 明显过时、矛盾、或一次性事件（不会再次影响相处）的印象删除。',
        `3. 最多保留 ${maxKeep} 条，每条不超过 120 字。`,
        '原则：所有信息只能来自原文，语义不变，宁少勿错；没有可保留的时输出空数组。',
        '',
        ...lines
      ].join('\n')
    };
  }

  /** 新建模式：从聊天记录里提炼对某人的长期印象。 */
  #buildNewImpressionPrompt(chatKey, mem, stats) {
    const maxKeep = Number(getConfig().memory?.maxImpressionsPerMember) || 5;
    const uid = String(mem.userId || '');
    const sample = (this.store.recent(chatKey, { limit: 2000 }) || [])
      .filter((m) => !m.self && String(m.senderId) === uid)
      .slice(-40)
      .map((m) => String(m.text || '').slice(0, 200))
      .filter(Boolean);

    return {
      system: '你是聊天机器人的记忆模块，负责从聊天记录里提炼对某一位群友的长期印象。只提炼"以后跟这个人打交道用得上"的稳定特征，严格依据给定的发言，不要编造。输出必须是严格的 JSON 对象，不要 Markdown 代码块，不要任何解释文字。格式：{"impressions":["…"]}',
      user: [
        `下面是群友（QQ ${uid}${(mem.name && `，名字 ${mem.name}`) || ''}）最近的部分发言，请提炼对他的长期印象：`,
        '1. 只保留稳定特征：说话风格、爱玩的梗、常聊话题、雷点、身份关系。',
        '2. 不要记一次性事件、临时话题，也不要记录流水账。',
        `3. 最多 ${maxKeep} 条，每条不超过 120 字，用第一人称视角（"他/她…"）。`,
        '4. 宁少勿错：信息不足就少写，不要脑补。',
        '5. 若实在提炼不出任何稳定特征，输出空数组。',
        '',
        sample.length ? sample.join('\n') : '（没有抓到该群友的发言）'
      ].join('\n')
    };
  }

  /**
   * 记忆整理专用模型调用。
   * useChatModel=true 时跟随聊天模型（cfg.api.*）；
   * false 时使用 cfg.memory.provider/model 指向的目录模型（端点/密钥取自 providers）。
   */
  async #memoryChat(messages) {
    const cfg = getConfig();
    const mem = cfg.memory || {};
    if (mem.useChatModel !== false) {
      return chatCompletion({ messages, temperature: 0.2 });
    }
    const providers = currentProviders();
    const p = providers.find((x) => x.id === mem.provider);
    if (!p?.baseURL || !p?.apiKey || !mem.model) {
      throw new Error('记忆整理专用模型未配置：请在设置 → 记忆里选择提供商与模型');
    }
    return chatCompletion({
      messages,
      temperature: 0.2,
      overrides: { baseUrl: p.baseURL, apiKey: p.apiKey, model: mem.model, timeoutMs: 180000 }
    });
  }

  stopProactiveLoop() {
    clearTimeout(this.proactiveTimer);
    this.proactiveTimer = null;
  }

  // ── 控制接口 ───────────────────────────────────────────────────────────

  setPaused(paused, reason = 'manual') {
    this.paused = !!paused;
    if (this.paused) for (const id of this.sandboxRuns.values()) this.abortSession(id);
    this.pauseReason = this.paused ? reason : null;
    this.emit('status', { paused: this.paused, pauseReason: this.pauseReason });
  }

  /**
   * 中止单个运行中的会话（会话页「中止」按钮）。
   *
   * 与 abortAll（全局暂停用）不同：只针对一条会话，其它会话与调度不受影响。
   * 两层机制：
   *   1. **请求级中断（真正停住）**：给运行挂一个 AbortController，
   *      #runAgent 的每次 LLM 请求都带上它的 signal —— 正在途中的请求立刻
   *      中断（不再等 180 秒超时/响应读完），这是"停不住"的根治。
   *      fetch abort 抛 AbortError，chatCompletionWithRetry 里 isRetryableError
   *      判为不可重试（aborted），会话随即收尾，不会再打下一发请求。
   *   2. 轮次级检查（兜底）：工具循环每轮开始时检查标记并走标准收尾路径。
   *
   * 等待中（waiting）的会话也可以中止：撤掉防抖定时器，让等待会话干净消失
   * （从未消耗过 token 的等待会话不该留一条"中止"记录）。
   *
   * @returns {{ok:boolean, reason?:string}}
   */
  abortSession(sessionId) {
    const id = String(sessionId || '');
    if (!id) return { ok: false, reason: '缺少会话 id' };
    // 等待中：撤掉防抖定时器，让等待会话干净消失（不算"中止"，没花过 token）
    for (const [chatKey, waitingId] of this.pendingSessions.entries()) {
      if (waitingId === id) {
        if (this.wakeTimers.has(chatKey)) {
          clearTimeout(this.wakeTimers.get(chatKey));
          this.wakeTimers.delete(chatKey);
        }
        this.#cancelUnreadFallback(chatKey);
        this.pendingWake.delete(chatKey);
        this.pendingSessions.delete(chatKey);
        if (this.sessions.current.get(id)?.status === 'waiting') this.#discardWaiting(id);
        else this.#finishWaiting(id, 'aborted'); // 保留原地重试的会话记录
        return { ok: true };
      }
    }
    // 运行中：打标记 + 立刻中断在途请求
    for (const runId of [...this.activeRuns.values(), ...this.sandboxRuns.values()]) {
      if (runId === id) {
        this.sessionAbortMarks.add(id);
        // 在途的 LLM 请求立即中断。abort 的 reason 会一路抛到 #runAgent 的
        // catch —— isRetryableError 视为不可重试，直接走到轮次级检查收尾。
        const ctrl = this.sessionAbortControllers.get(id);
        if (ctrl) {
          try { ctrl.abort(new Error('会话已被用户中止')); } catch { /* 已中止过 */ }
        }
        // 会话级重试的退避等待中：没有在途请求可中断，靠标记在下一轮检查时拦住。
        return { ok: true };
      }
    }
    return { ok: false, reason: '该会话不在运行/等待中，无法中止' };
  }

  async abortAll() {
    this.aborted = true;
    for (const controller of this.sessionAbortControllers.values()) controller.abort(new Error('服务关闭'));
    for (const timer of this.wakeTimers.values()) clearTimeout(timer);
    this.wakeTimers.clear();
    for (const timer of this.unreadFallbackTimers.values()) clearTimeout(timer);
    this.unreadFallbackTimers.clear();
    this.pendingWake.clear();
    for (const sessionId of this.pendingSessions.values()) this.#finishWaiting(sessionId, 'aborted');
    this.pendingSessions.clear();
    this.stopProactiveLoop();
    this.stopReminderLoop();
    await Promise.allSettled(this.inFlight);
  }

  statusSummary() {
    const cfg = getConfig();
    return {
      paused: this.paused,
      pauseReason: this.pauseReason ?? null,
      running: [...this.runningChats],
      sandboxSessions: [...this.sandboxRuns].map(([chatKey, sessionId]) => ({ chatKey, sessionId })),
      activeSessions: [...this.activeRuns.entries()].map(([chatKey, sessionId]) => ({ chatKey, sessionId })),
      consolidating: [...this.consolidating],
      onebotConnected: this.onebot.connected,
      model: cfg.api.model,
      maxConcurrentRuns: cfg.maxConcurrentRuns
    };
  }
}
/**
 * 聊天记录里可能出现的占位名（非真实昵称）。
 * 来源：历史版本的拍一拍事件把 senderName 硬编码成"（拍一拍事件）"。
 * 取名字时必须跳过，否则记忆里会出现"某人的名字叫（拍一拍事件）"。
 */
const PLACEHOLDER_NAMES = new Set([
  '（拍一拍事件）',
  '(拍一拍事件)',
  '未知',
  '某人'
]);

/**
 * 从模型输出里稳健提取 JSON 对象。
 *
 * 模型并不总会乖乖只吐 JSON，常见变体：
 *   1) ```json\n{...}\n```            —— Markdown 代码块
 *   2) "好的，这是整理结果：\n{...}"   —— 前后带解释文字
 *   3) '{"impressions":[...]}'        —— 用了单引号
 *   4) 结尾多了个逗号                  —— 尾随逗号
 * 原实现只会剥掉"整段被 ``` 包裹"这一种，其余全部解析失败 → 整理静默放弃。
 */
function extractJsonObject(raw) {
  const text = String(raw ?? '').trim();
  if (!text) return null;

  // 1) 先尝试直接解析
  try { return JSON.parse(text); } catch { /* 继续尝试 */ }

  // 2) 剥掉 ``` 代码块（可能在中间任意位置）
  const fence = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidates = [];
  if (fence) candidates.push(fence[1].trim());

  // 3) 取第一个 { 到最后一个 } 之间的内容
  const first = text.indexOf('{');
  const last = text.lastIndexOf('}');
  if (first >= 0 && last > first) candidates.push(text.slice(first, last + 1));

  for (const cand of candidates) {
    try { return JSON.parse(cand); } catch { /* 继续 */ }
    // 修正常见瑕疵后重试：尾随逗号、单引号
    try {
      const fixed = cand
        .replace(/,\s*([}\]])/g, '$1')          // 尾随逗号
        .replace(/'/g, '"');                     // 单引号 → 双引号
      const parsed = JSON.parse(fixed);
      if (parsed && typeof parsed === 'object') return parsed;
    } catch { /* 继续 */ }
    // 兜底：只抽 impressions 数组
    const arrMatch = cand.match(/"impressions"\s*:\s*\[([\s\S]*?)\]\s*[,}]?/);
    if (arrMatch) {
      try {
        const items = JSON.parse('[' + arrMatch[1].replace(/,\s*$/, '') + ']');
        return { impressions: items };
      } catch { /* 继续 */ }
    }
  }
  return null;
}
