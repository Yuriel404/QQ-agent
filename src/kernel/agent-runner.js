import { ChatSession } from './chat-session.js';
import { action, outcome, record, visibleEvents } from '../agent-timeline.js';
import { mcpTools } from './mcp.js';
import { getConfig } from '../config.js';
import { vendorOfConfig } from '../model-prices.js';
import { formatEntry, buildSystemPrompt, buildUserPrompt, timelineSince } from '../prompt.js';
import { chatCompletionWithRetry, addUsage, isRetryableError, resolveApiKey } from '../llm.js';
import { toOpenAiTools, executeTool } from '../tools.js';
import { canUseImageTools } from '../vision-scan.js';
import { skillManager } from '../skills/manager.js';
import { getToolAvailability } from '../tool-registry.js';
import { rescueUnsentReply } from '../reply-rescue.js';

// ── 回复安全网（reply-safety 插件）─────────────────────────────────────
//
// 这一整套只为**不遵守工具协议**的模型准备（尤其是本地小模型）：它们有时把要说的话
// 直接写在正文里。正文按设计不会发到 QQ，于是群友什么都没收到 —— 用户看到的就是
// "机器人不理我了"。下面几个方法就是那条兜底路径。
//
// 全部通过能力名取用：插件没装/没启用时 `#capFirst` 一律返回 null，所有分支都是空操作，
// 行为与没有这套机制时**完全一致**。这是"关掉插件就退回原行为"的硬约束。

/** 取某个能力的第一提供者函数；没有提供者（插件未启用）时返回 null。 */
function capFirst(name, context = {}) {
  try {
    return skillManager.getCapabilityProviders(name, context)[0]?.fn || null;
  } catch {
    return null;
  }
}

/** 给"正文裁判"用的模型参数：沿用当前聊天的主模型，不另开一份配置。 */
function judgeApi() {
  const cfg = getConfig();
  const { baseUrl, model, provider } = cfg.api;
  return { baseUrl, model, provider, apiKey: resolveApiKey(cfg) };
}

/** 触发批的文本（裁判要知道"这轮收到了什么"，才能判断正文是对它的回复）。 */
function triggerText(triggerEntries) {
  return (triggerEntries || []).map((e) => String(e?.text || '')).filter(Boolean).join('\n').slice(0, 400);
}

/**
 * 把"写在正文里、但没通过工具发出去"的成稿抢救成一条 send_message 调用。
 *
 * 判定逻辑本身在 src/reply-rescue.js（纯逻辑、可被测试直接驱动 —— 这条链路
 * 判错就是把内心戏发进群，必须能逐条验证）。这里只负责注入依赖：
 * 能力取用、裁判用的模型参数、触发批文本。
 *
 * @returns {Promise<Array>} 合成的 tool_call 数组；[] = 什么都别发
 */
async function rescueReply({ rawContent, triggerEntries, session, skillContext }) {
  return rescueUnsentReply({
    text: rawContent,
    trigger: triggerText(triggerEntries),
    sent: session.sent || [],
    api: judgeApi(),
    cap: (name) => capFirst(name, skillContext),
    log: (message) => skillManager.recordError('reply-safety', message)
  });
}

export async function runAgent(runtime, session, { kind, chatId, chatKey, triggerEntries, proactive, dueReminders, seq, contextLimit = null, tierInfo = null, activeTopic = null, videoDownloadCache }) {
  const cfg = getConfig();
  // 开一轮新运行：清空回复安全网的候选草稿池（草稿只在"这一次运行"内有意义，
  // 跨运行留着会把上一次的句子当成这次可以发的原句）。
  capFirst('reply.grounded-select')?.({ reset: true });
  // 会话级中止的请求中断器：本次运行的每次 LLM 请求都带这个 signal。
  // abortSession 中止会话时直接 abort —— 在途请求立刻断开（不用等 180 秒
  // 超时），这是"中止按钮停不住"的根治。运行结束必须清理（见 finally），
  // 否则 Map 随会话数无限增长。
  record(session, 'start', dueReminders ? '定时提醒到期' : proactive ? '主动唤醒' : '收到消息，开始处理');
  const abortController = new AbortController();
  runtime.sessionAbortControllers.set(session.id, abortController);
  const abortSignal = abortController.signal;
  const chatName = kind === 'group' ? await runtime.chatName(chatId) : '';
  const selfNickname = runtime.onebot.selfNickname || '';

  // （原"上下文统计"三件套 —— 最近消息密度/上次发言时间/最后消息时间 ——
  //  只喂【此刻状态】段，该段 2026-09-25 删除后不再计算。）

  // 表情库快照（提示词用）
  let stickerEntries = [];
  if (cfg.sticker?.enabled !== false) {
    try { stickerEntries = (await runtime.stickers.sync(false)).entries ?? []; } catch { stickerEntries = []; }
  }

  // ── 统一可用性上下文 ──
  const visionEnabled = canUseImageTools(cfg.api);
  const searchEnabled = cfg.webSearch?.enabled !== false;
  const toolsCfg = cfg.tools || {};
  const skillContext = {
    chatKey, kind, chatId, chatName,
    model: cfg.api.model,
    provider: cfg.api.provider,
    visionEnabled,
    searchEnabled,
    proactive,
    sessionId: session.id
  };

  // Skill 生命周期：提示词组装之前先跑 before-context。
  // 注意 hook 只能**追加/加工上下文**；安全规则、工具协议等核心提示词由 prompt.js 独占，
  // Skill 无法覆盖（manifest priority 上限 99）。
  try {
    await skillManager.runHook('before-context', {
      ...skillContext,
      triggerEntries,
      store: runtime.store,
      memory: runtime.memory
    });
  } catch (error) {
    skillManager.recordError('before-context', error);
  }

  const external = toolsCfg.enabled === false ? [] : await mcpTools(chatKey, abortSignal, runtime.toolDefs);
  const sandboxTools = external.filter(def => def.sandbox &&
    !runtime.toolDefs.some(t => !t.sandboxMethod && (t.id === def.id || t.name === def.id))).map(def => def.id).sort();
  // ── 工具集过滤：唯一口径 ──
  // 以前这里手写五层条件，加 Skill 后如果继续手写就会变成六层、两处各判一半。
  // 现在统一交给 getToolAvailability()，并把不可用原因写进会话（UI 可解释）。
  const availability = new Map();
  const toolDefs = runtime.toolDefs.filter((d) => {
    const st = getToolAvailability(d.id, {
      skills: skillManager,
      toolsCfg,
      visionEnabled,
      searchEnabled,
      runtimeContext: skillContext
    });
    availability.set(d.id, st);
    return st.enabled && !d.sandboxMethod;
  });
  // 排障面板：本次因为什么原因少了哪些工具
  const excluded = [...availability.entries()]
    .filter(([, st]) => !st.enabled)
    .map(([id, st]) => ({ id, code: st.code, reason: st.reason }));
  session.excludedTools = excluded;
  for (const def of external) {
    if (!toolDefs.some(t => t.id === def.id || t.name === def.id)) toolDefs.push(def);
  }
  // Stable tool order survives plugin reloads and MCP discovery order changes.
  const openAiTools = toOpenAiTools(toolDefs).sort((a,b) =>
    a.function.name < b.function.name ? -1 : a.function.name > b.function.name ? 1 : 0);

  const conversation = new ChatSession(session, formatEntry);
  const history = conversation.context(toolDefs);
  session.conversation = { key:chatKey, revision:conversation.begin(!!session.conversation),
    previousMessages:history.messages.length, compacted:history.compacted };
  const systemPrompt = buildSystemPrompt({ skillContext, sandboxTools });
  let userPrompt = buildUserPrompt({
    chatKey, kind, chatId, chatName,
    triggerEntries,
    filterEvents: events => visibleEvents(events, toolDefs),
    covered: history.covered,
    sandboxStatus: sandboxTools.length ? runtime.sandboxStatus?.(chatKey) : null,
    store: runtime.store,
    sessions: runtime.sessions,
    memory: runtime.memory,
    stickerEntries,
    selfId: runtime.onebot.selfId,
    selfNickname,
    runSeq: seq,
    moreUnreadDuringRun: runtime.store.unreadCount(chatKey) > 0,
    proactive,
    contextLimit,
    tierInfo,
    skillContext,
    // 活跃模式：注入当前话题锚点（buildUserPrompt 据此渲染【活跃模式】段）
    activeTopic,
    // 提示词锚点：传入上一轮的前缀状态；新状态经 session.promptAnchorState 带回
    promptAnchor: { prev: runtime.promptAnchors.get(chatKey) || null },
    session
  });

  if (dueReminders) {
    const items = dueReminders.map(r => ({ dueAt: new Date(r.dueAt).toISOString(), text: r.text }));
    userPrompt += '\n\n【本会话的定时提醒已到期】\n' + JSON.stringify(items)
      + '\n请结合聊天记录处理待办。如果约定了通知用户，用 send_message 自然地发出提醒；没有需要发给用户的内容时，可以直接 finish。';
  }
  session.systemPrompt = systemPrompt;
  session.userPrompt = userPrompt;
  session.promptChars = systemPrompt.length + userPrompt.length;
  session.model = cfg.api.model;
  // 记录本次调用走的是哪个渠道（A6API / openrouter / 本地中转…）。
  // 同名模型在不同渠道是不同商品，用量与价格要分开统计。
  session.vendor = vendorOfConfig(cfg);
  session.chatName = chatName;
  // 记录本次读了多长的上下文（排查提示词长度时很有用）
  if (tierInfo) {
    session.contextTier = tierInfo.tier;
    session.contextLimit = tierInfo.count;
    session.contextReason = tierInfo.reason || '';
  }
  // 提示词锚点状态存回 chatKey 级 Map（下一轮 buildUserPrompt 复用前缀）。
  // buildUserPrompt 已把新状态写进 session.promptAnchorState；失败重试会
  // 重置该字段（#resetSessionForRetry），届时旧锚点继续生效（幂等：同一批
  // 消息重新锚定出相同前缀）。
  runtime.promptAnchors.delete(chatKey);
  if (session.promptAnchorState) {
    runtime.promptAnchors.set(chatKey, session.promptAnchorState);
    if (runtime.promptAnchors.size > 64) runtime.promptAnchors.delete(runtime.promptAnchors.keys().next().value);
  }
  runtime.sessions.update(session.id);
  runtime.emit('session-update', session.id);

  let messages = [
    { role: 'system', content: systemPrompt },
    ...history.messages,
    { role: 'user', content: proactive
      ? `${userPrompt}\n\n【未读信息】（主动机会）群里已有一段时间没有新消息。可以发起新话题，也可以直接结束。`
      : userPrompt }
  ];

  // 让 Skill 加工即将发给模型的消息（如补充知识库片段）。
  // hook 拿到的是同一个数组引用，允许原地修改，返回值忽略。
  try {
    await skillManager.runHook('before-llm-messages', { ...skillContext, messages });
  } catch (error) {
    skillManager.recordError('before-llm-messages', error);
  }

  // JSON 模式需要看到输入给模型的完整 messages（去工具之前）
  session.inputMessages = structuredClone(messages);
  if (history.messages.length) session.promptChars += JSON.stringify(history.messages).length;
  runtime.sessions.update(session.id);

  const ctx = {
    chatKey, kind, chatId,
    cachedGroupName: (id) => runtime.chatNameCache.get(id),
    signal: abortSignal,
    selfId: runtime.onebot.selfId,
    selfNickname,
    botName: selfNickname,
    onebot: runtime.onebot,
    store: runtime.store,
    readSandboxResult: (operationId, blocked) => {
      const match = /^([a-z0-9]+-[0-9a-f]{8})\.(\d{1,6})$/.exec(operationId);
      if (!match || match[1].length > 32 || match[1] === session.id) return null;
      const prior = runtime.sessions.peek(match[1]);
      if (!prior || prior.chatKey !== chatKey || prior.id !== match[1]) return null;
      const event = prior.events?.[Number(match[2])];
      if (event?.operationId !== operationId || event.kind !== 'result') return null;
      const call = prior.messages?.[event.row]?.toolCall;
      if (!call || call.operationId !== operationId ||
          !toolDefs.some(t => t.sandbox && t.id === call.name && t.authorized())) return null;
      if (!runtime.store.visibleRun(chatKey, prior, blocked)) return null;
      return { name: call.name, isError: call.isError, result: call.result };
    },
    historyEvents: options => visibleEvents(runtime.store.timeline(chatKey, runtime.sessions, { ...options, exclude: session.id }), toolDefs),
    memory: runtime.memory,
    stickers: runtime.stickers,
    sender: runtime.sender,
    session,
    reminders: runtime.reminders,
    videoReader: runtime.videoReader,
    videoDownloadCache,
    emit: (type, payload) => runtime.emit(type, payload)
  };

  const maxRounds = Math.max(1, Number(cfg.api.maxRounds) || 12);
  let finish = false;
  let webSearchCount = 0;
  session.activity = '';
  session.webSearchCount = 0;
  const markActivity = (activity) => {
    session.activity = String(activity ?? '');
    runtime.sessions.update(session.id);
    runtime.emit('session-update', session.id);
  };
  for (let round = 0; round < maxRounds && !finish; round++) {
    if (runtime.aborted || abortSignal.aborted || runtime.sessionAbortMarks.has(session.id)) {
      runtime.sessions.finish(session.id, 'aborted');
      runtime.emit('session-end', {
        sessionId: session.id,
        chatKey,
        status: 'aborted',
        sent: session.sent.length,
        usage: session.usage
      });
      return;
    }
    record(session, 'model', '模型请求，第 ' + (round + 1) + ' 轮');
    markActivity('正在思考…');
    // ── 剩余轮次提醒：防止"工具轮次耗尽导致想说的话发不出去"──
    // 进入最后 3 轮且还一条消息都没发时，往对话里注入一条系统提醒，
    // 明确告诉模型"轮次快用完了，现在就该用 send_message 把话说出来"。
    // 没有这个提醒时，模型常把轮次花在搜索/看图上，循环一断消息就丢了。
    // 已发出过消息则不打扰（模型可能只是收尾查询，别催它重复发言）。
    const roundsLeft = maxRounds - round;
    if (roundsLeft <= 3 && roundsLeft > 0 && session.sent.length === 0
        && messages[messages.length - 1]?.role !== 'system') {
      messages.push({
        role: 'user',
        content: `【系统提醒】工具调用轮次只剩 ${roundsLeft} 轮。如果你打算回应本次消息，请立刻调用 send_message 把要说的话发出去，不要再调用其它工具 —— 轮次耗尽后你将没有机会发言，群友会收不到任何内容。`
      });
    }
    // 网络抖动/5xx/429 会自动重试（同一轮请求，messages 不变，幂等不重复发言）。
    // abortSignal：会话级中止时在途请求立即断开 —— isRetryableError 把
    // "中止"判为不可重试，chatCompletionWithRetry 不再打下一发，直接上抛。
    if (dueReminders && !runtime.checkReminderDelivery(session)) return;
    let response;
    const onDelta = cfg.api.stream ? ({ text, toolCount }) => {
      runtime.emit('generation', { id: session.id, text, toolCount });
    } : null;
    try {
      response = await chatCompletionWithRetry({ messages, tools: openAiTools, skillContext, signal: abortSignal, onDelta });
    } finally {
      if (onDelta) runtime.emit('generation', { id: session.id, done: true });
    }
    if (dueReminders && !runtime.checkReminderDelivery(session, true)) return;
    // 后续工具轮次复用网关已接受的首帧或文字提示，避免把被拒的原图再次送入同一会话。
    if (response._acceptedMessages) messages = response._acceptedMessages;
    session.model = response.model || session.model;
    // 渠道与模型必须同源：fallback 可以配另一个 provider，只更新 model 会把
    // 这次调用记到主渠道名下，导致按渠道拆分的成本报表误导用户。
    if (response._usedApi) {
      session.vendor = vendorOfConfig({ api: response._usedApi, providers: getConfig().providers }) || session.vendor;
    }
    addUsage(session.usage, response.usage);
    session.usage.calls += 1;
    // Skill 附加统计（如 reasoning tokens）——单独累加，不混进成本口径
    if (response.extraUsage) {
      session.usage.extra = { ...(session.usage.extra || {}) };
      for (const [k, v] of Object.entries(response.extraUsage)) {
        session.usage.extra[k] = (session.usage.extra[k] || 0) + (Number(v) || 0);
      }
    }
    // 取到响应后让 Skill 加工（提取 reasoning / 记录降级等）
    try {
      await skillManager.runHook('after-response', { ...skillContext, response, session });
    } catch (error) {
      skillManager.recordError('after-response', error);
    }

    const msg = response.message;
    const finalContent = typeof msg.content === 'string' ? msg.content : (msg.content ?? null);
    const finalToolCalls = Array.isArray(msg.tool_calls) && msg.tool_calls.length ? msg.tool_calls : undefined;
    const assistantEntry = {
      role: 'assistant',
      content: finalContent,
      tool_calls: finalToolCalls,
      raw: response.raw ?? null
    };
    messages.push(assistantEntry);
    session.messages.push(structuredClone(assistantEntry));
    session.rounds = round + 1;
    markActivity('');

    let toolCalls = msg.tool_calls ?? [];
    // 兼容：少数模型把工具调用写成文本而不是原生 tool_calls。解析成功后需要把
    // 该 assistant 消息改成 tool_calls 形态回填 messages，并追加真正的 tool 结果。
    const rawContent = typeof msg.content === 'string' ? msg.content : '';
    let inlineCalls = [];
    if (!toolCalls.length && rawContent) {
      inlineCalls = parseInlineToolCalls(rawContent);
      // 回复安全网（reply-safety 插件）的解析器覆盖更多书写格式，且可配置关闭。
      // **合并**而不是替换：核心解析器已覆盖标准 <tool_call> 写法，插件多认出来的
      // 那些补进来 —— 两边都不丢，且插件没启用时这段是空操作。
      const inlineFn = capFirst('reply.inline-calls', skillContext);
      if (inlineFn) {
        try {
          const extra = inlineFn({ text: rawContent })?.calls || [];
          for (const c of extra) {
            if (!c?.name) continue;
            const same = inlineCalls.some((x) => x.name === c.name
              && JSON.stringify(x.args ?? {}) === JSON.stringify(c.args ?? {}));
            if (!same) inlineCalls.push(c);
          }
        } catch (error) { skillManager.recordError('reply-safety', error); }
      }
      // 正文顺势记成候选草稿：后面 grounded-select 只允许"从草稿里挑原句"，
      // 没有这一步，筛选会把所有候选都判成"无出处"而全部丢掉。
      const rememberFn = capFirst('reply.grounded-select', skillContext);
      if (rememberFn) {
        try { rememberFn({ remember: rawContent }); } catch { /* 记不进就算了 */ }
      }
    }
    if (inlineCalls.length) {
      toolCalls = inlineCalls.map((c, i) => ({
        id: `inline_${round}_${i}`,
        type: 'function',
        function: { name: c.name, arguments: JSON.stringify(c.args ?? {}) }
      }));
      // 替换最后一条 assistant 消息：文本清空、附加 tool_calls，避免后续请求报错
      const last = messages[messages.length - 1];
      if (last?.role === 'assistant') {
        last.content = null;
        last.tool_calls = toolCalls;
      }
      const live2 = runtime.sessions.current.get(session.id);
      const uiLast = live2?.messages?.[live2.messages.length - 1];
      if (uiLast?.role === 'assistant') {
        uiLast.content = null;
        uiLast.tool_calls = structuredClone(toolCalls);
        uiLast.inlineParsed = true;
      }
      runtime.sessions.update(session.id);
      runtime.emit('session-update', session.id);
    }
    if (!toolCalls.length) {
      // 没有原生工具调用。两种可能：
      //   · 模型真的说完了（文本只是思考，按设计不发 QQ）→ 正常结束
      //   · 模型不遵守工具协议，把要说的话写在了正文里 → 群友什么都收不到
      // 给回复安全网一次机会抢救后者（插件未启用时立刻返回空，行为完全不变）。
      const rescued = await rescueReply({
        rawContent, triggerEntries, session, skillContext
      });
      if (!rescued.length) break;

      toolCalls = rescued;
      // 与上面的 inline 分支同理：把 assistant 条目改成 tool_calls 形态。
      // 不这么做的话，下面 push 进去的 tool 消息就没有对应的 tool_call，
      // 下一轮请求会被 OpenAI 兼容端点判为非法消息序列。
      const lastRescue = messages[messages.length - 1];
      if (lastRescue?.role === 'assistant') {
        lastRescue.content = null;
        lastRescue.tool_calls = toolCalls;
      }
      const liveRescue = runtime.sessions.current.get(session.id);
      const uiRescue = liveRescue?.messages?.[liveRescue.messages.length - 1];
      if (uiRescue?.role === 'assistant') {
        uiRescue.content = null;
        uiRescue.tool_calls = structuredClone(toolCalls);
        uiRescue.inlineParsed = true;
        uiRescue.rescued = true;
      }
      markActivity('正在抢救未发出的回复…');
      runtime.sessions.update(session.id);
      runtime.emit('session-update', session.id);
    }

    const toolResults = [];
    let backgroundSince, backgroundMessageId, backgroundRevision;
    const imageUserMessages = [];
    // 流式响应结束后，把 assistant 条目的 tool_calls 也同步到会话消息流（一次）
    const liveTool = runtime.sessions.current.get(session.id);
    const lastAssistantUi = liveTool?.messages?.[liveTool.messages.length - 1];
    if (lastAssistantUi?.role === 'assistant' && Array.isArray(toolCalls) && toolCalls.length) {
      if (!lastAssistantUi.tool_calls) lastAssistantUi.tool_calls = structuredClone(toolCalls);
    }
    // 记下这批工具的起点：下面要用"本批新增了哪些发送记录"判断本地模型能不能收尾
    const sentBeforeBatch = session.sent.length;
    for (const call of toolCalls) {
      const name = call?.function?.name ?? '';
      const argsRaw = call?.function?.arguments ?? '{}';
      if (name === 'web_search' || name === 'web_fetch') webSearchCount += 1;
      session.webSearchCount = webSearchCount;
      const sandbox = toolDefs.find(t => t.id === name && t.sandbox);
      const label = action(name, safeParse(argsRaw), !!sandbox);
      record(session, 'call', '调用 ' + label, sandbox?.id);
      markActivity(`正在调用 ${name}…`);
      // ── 工具执行前后钩子 ──
      // before-tool 可以**否决**一次调用（返回 {block:true, reason}）——
      // 用于"Skill 运行期发现不该执行"的场景（如知识库索引未就绪）。
      // 注意：否决只是拒绝这一次调用，不会绕过发送队列/限频/存档。
      let blocked = null;
      try {
        const hookResults = await skillManager.runHook('before-tool', {
          ...skillContext, toolName: name, argsRaw, session
        });
        blocked = hookResults.map((r) => r.value).find((v) => v && v.block) || null;
      } catch (error) {
        skillManager.recordError('before-tool', error);
      }
      const execute = () => executeTool(toolDefs, ctx, name, argsRaw);
      if (sandbox && !blocked && !backgroundSince) {
        backgroundSince = Date.now();
        backgroundRevision = conversation.revision();
        // OneBot timestamps have only second precision. Use the archive cursor
        // so a message received in this same second isn't lost on resume.
        backgroundMessageId = runtime.store.recent(chatKey, { limit:1 })[0]?.id ?? 0;
      }
      const result = blocked
        ? { content: `错误：${blocked.reason || '该工具调用被 Skill 拒绝'}`, isError: true }
        : sandbox ? await runtime.runSandbox(session, abortSignal, execute, markActivity, label, conversation, name)
          : await execute();
      if (sandbox && !blocked && !sandbox.authorized()) {
        if (result.taskId) conversation.settle(result.taskId, '任务授权已撤销，结果不再可用');
        runtime.sessionAbortMarks.add(session.id);
        throw Error('沙盒授权已撤销');
      }
      try {
        await skillManager.runHook('after-tool', {
          ...skillContext, toolName: name, argsRaw, result, session
        });
      } catch (error) {
        skillManager.recordError('after-tool', error);
      }
      // 工具结果：文本走 tool 消息；媒体（parts 数组）不能塞进 tool 消息 ——
      // 很多 OpenAI 兼容端点不接受。做法：tool 消息只带文本，媒体随后以 user 消息补发
      // （[{type:'text'},{type:'image_url'|'video_url'}]），这是兼容面最广的多模态输入方式。
      //
      // ⚠️ 媒体一律走 parts，**绝不能**混进 contentStr：
      //    base64 图片当文本送进去，模型看不到图却要为几十万 token 付钱。
      let contentStr = '';
      let media = [];
      if (Array.isArray(result.content)) {
        contentStr = result.content.filter((p) => p.type === 'text').map((p) => p.text).join('\n');
        // image_url 与 video_url 都要收：视频抽帧走前者，全模态原生读视频走后者。
        // 以前只 filter image_url，video_url 会被静默丢掉（模型只拿到「已发送视频输入」的说明文字）。
        media = result.content.filter((p) => p.type === 'image_url' || p.type === 'video_url');
      } else {
        contentStr = String(result.content);
      }
      const mediaNote = media.length ? ' · ' + media.length + ' 个媒体输入' : '';
      record(session, 'result', label + ' · ' + outcome(name, contentStr, result, !!sandbox) + mediaNote, sandbox?.id);
      toolResults.push({ role: 'tool', tool_call_id: call.id, name, content: contentStr, isError: !!result.isError });
      const saved = { name, args: safeParse(argsRaw), result: contentStr.slice(0, 2000),
        isError: !!result.isError || !!result.partialFailure, partialFailure: !!result.partialFailure };
      if (sandbox && !blocked && (name.endsWith('_exec') || name === 'zipline__upload')) {
        const operationId = session.id + '.' + (session.events.length - 1);
        Object.assign(session.events.at(-1), { operationId, row: session.messages.length });
        Object.assign(saved, { operationId, result: contentStr });
      }
      if (!blocked) {
        if (name === 'send_message') conversation.sent(result.archiveIds || []);
        else if (!sandbox || result.taskId) {
          conversation.result({ ...saved, result:contentStr }, session.events.at(-1).text, result.taskId, !!sandbox);
        }
      }
      session.messages.push({ toolCall: saved });
      if (media.length) {
        const imgCount = media.filter((p) => p.type === 'image_url').length;
        const vidCount = media.filter((p) => p.type === 'video_url').length;
        const what = [
          imgCount ? `${imgCount} 张图片` : '',
          vidCount ? `${vidCount} 段视频` : ''
        ].filter(Boolean).join(' + ');
        imageUserMessages.push({
          role: 'user',
          content: [
            { type: 'text', text: `[系统：以下是工具 ${name} 返回的 ${what}，请直接"看"了回应]` },
            ...media
          ]
        });
        session.messages.push({ toolImages: { tool: name, count: media.length, images: imgCount, videos: vidCount } });
      }
      runtime.sessions.update(session.id);
      runtime.emit('session-update', session.id);
      if (name === 'finish') {
        finish = true;
        // ── 活跃模式状态机 ──
        // 模型 finish 时带回的 activeTopic / "话题结束" 决定活跃期走向：
        //   · 带回 activeTopic 且本次 tier 是 1/2/3（被召唤后才可能开活跃）→ 开启活跃期
        //   · 活跃期中 finish("话题结束") → 退出活跃期（回到正常档位）
        //   · 活跃期中 finish 且没带新 topic → 话题延续，刷新到期时间
        // 沙盒恢复时可能已有更新的会话，旧上下文不能结束或改写新话题。
        if (!proactive && (!session.sandboxStarted || runtime.isLatestRun(chatKey, seq))) {
          const cfgA = getConfig();
          const enabled = cfgA.chatActive?.enabled === true;
          const t = tierInfo?.tier;
          const eligibleTier = Number.isFinite(Number(t)) && t >= 1 && t <= 3;
          const topic = String(session.activeTopic ?? '').trim();
          const reason = String(session.finishReason ?? '');
          const st = runtime.activeState(chatKey);
          if (enabled && topic && eligibleTier) {
            const ttlMs = Math.max(60000, Number(cfgA.chatActive?.ttlMinutes) || 30) * 60000;
            runtime.activeTopics.set(chatKey, { topic: topic.slice(0, 60), until: Date.now() + ttlMs });
            console.log(`[orchestrator] ${chatKey} 进入活跃期（话题：${topic.slice(0, 60)}，${Math.round(ttlMs / 60000)} 分钟）`);
          } else if (st && /话题(结束|终止|偏离)/.test(reason)) {
            runtime.activeTopics.delete(chatKey);
            console.log(`[orchestrator] ${chatKey} 活跃期结束（模型判断话题结束）`);
          } else if (st && !topic) {
            // 活跃期内的普通 finish：话题仍在，刷新到期
            const ttlMs = Math.max(60000, Number(cfgA.chatActive?.ttlMinutes) || 30) * 60000;
            runtime.activeTopics.set(chatKey, { ...st, until: Date.now() + ttlMs });
          }
        }
      }
    }

    // ── 本地小模型的收尾策略（reply-safety 插件，默认关闭）──
    // 一批"只发送、不遗留待办"的工具结果之后允许提前结束，省掉没有意义的下一轮
    // （本地小模型多跑一轮既慢又容易把已说好的话改坏）。
    // 判定规则本身在插件里（canEndReplyBatch：失败发送 / 预告式结尾 / 该发图却没发
    // 等等都保留正常循环），这里只负责把现场信息递过去。
    // 插件没启用 / localPolicy 没开时该项为 false，行为与没有这套机制一致。
    if (!finish) {
      const policyFn = capFirst('reply.local-policy', skillContext);
      if (policyFn) {
        try {
          const r = policyFn({
            api: cfg.api || {},
            entries: triggerEntries,
            batch: {
              calls: toolCalls,
              results: toolResults,
              newSent: session.sent.slice(sentBeforeBatch),
              allSent: session.sent,
              searched: webSearchCount > 0
            }
          });
          if (r?.shouldEnd) {
            finish = true;
            session.finishReason = session.finishReason || '本地收尾策略判定：本批已交付完毕';
          }
        } catch (error) { skillManager.recordError('reply-safety', error); }
      }
    }
    messages.push(...toolResults.map(({ role, tool_call_id, name, content }) => ({ role, tool_call_id, content, name })));
    // 媒体消息跟随在全部 tool 结果之后（OpenAI 校验要求每个 tool_call 都有对应 tool 消息）
    messages.push(...imageUserMessages);
    if (backgroundSince && !runtime.isLatestRun(chatKey, seq)) {
      const delta = conversation.context(toolDefs, {since:backgroundRevision});
      // Only replay completed tool pairs. QQ inputs and replies are already
      // delivered in chronological order by timelineSince.
      for (const m of delta.messages) {
        if (m.tool_calls || m.role === 'tool') messages.push(m);
      }
      const update = timelineSince(runtime, session, backgroundSince, backgroundMessageId, events => visibleEvents(events, toolDefs));
      if (update) messages.push({ role: 'user', content: update });
    }
    // 给 UI 的简化消息流（跳过纯 tool 结果的重复展示）
  }

  // 收尾：发过话 = done；没发 = noreply（这是正常选项）
  const status = session.error ? 'error' : (session.sent.length > 0 ? 'done' : 'noreply');
  runtime.sessions.finish(session.id, status);
  runtime.emit('session-end', {
    sessionId: session.id,
    chatKey,
    status,
    sent: session.sent.length,
    finishReason: session.finishReason,
    usage: session.usage
  });
}
function safeParse(text) {
  try { return typeof text === 'string' ? JSON.parse(text) : text; } catch { return { raw: String(text).slice(0, 500) }; }
}

// ── 内联工具调用解析（少数模型不返回原生 tool_calls，而是把调用写进文本） ──
// 支持的格式：
//   1. <tool_call> <function=send_message> <parameter=messages>…</parameter> </function> </tool_call>
//   2. <tool_call> {"name":"send_message","arguments":{...}} </tool_call>
//   3. <tool_call> send_message \n {"messages":"..."} </tool_call>
// 返回 [{ name, args }]；没有解析到则返回 []。
export function parseInlineToolCalls(text) {
  const out = [];
  const blockRe = /<tool_call\b[^>]*>([\s\S]*?)<\/tool_call>/gi;
  let match;
  while ((match = blockRe.exec(String(text || ''))) !== null) {
    const block = match[1].trim();
    if (!block) continue;
    const call = parseInlineBlock(block);
    if (call) out.push(call);
  }
  return out;
}

function parseInlineBlock(block) {
  // 1) 整个块是 JSON：{"name": "...", "arguments": {...}}（部分模型用 parameters/args）
  const jsonMatch = block.match(/\{[\s\S]*\}/);
  if (jsonMatch) {
    try {
      const obj = JSON.parse(jsonMatch[0]);
      const name = obj.name || obj.function || obj.tool;
      const args = obj.arguments || obj.parameters || obj.args || obj.input || {};
      if (name) return { name: String(name), args: (args && typeof args === 'object' && !Array.isArray(args)) ? args : {} };
    } catch { /* 不是 JSON，继续按 XML 解析 */ }
  }

  // 2) <function=send_message> + <parameter=key>value</parameter>
  const fnMatch = block.match(/<function\s*=\s*([^>]+)>/i);
  let name = fnMatch ? fnMatch[1].trim().replace(/^["']|["']$/g, '') : '';
  const args = {};
  const paramRe = /<parameter\s*=\s*([^>]+)>([\s\S]*?)<\/parameter>/gi;
  let pm;
  while ((pm = paramRe.exec(block)) !== null) {
    const key = pm[1].trim().replace(/^["']|["']$/g, '');
    let value = pm[2].trim();
    try { value = JSON.parse(value); } catch { /* 保持原始文本 */ }
    args[key] = value;
  }
  if (name && fnMatch) return { name, args };

  // 3) 首行是函数名，其余是 JSON 参数（GLM/Qwen 部分格式）
  const lines = block.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  if (!name && lines.length >= 2 && /^[a-zA-Z_][\w.-]*$/.test(lines[0])) {
    name = lines[0];
    try {
      const parsed = JSON.parse(lines.slice(1).join('\n'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return { name, args: parsed };
    } catch { /* ignore */ }
  }
  return null;
}
