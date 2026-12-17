import { readCompletion } from './kernel/llm-stream.js';
// OpenAI 兼容 Chat Completions 客户端（非流式）。
// 支持工具调用、usage 统计、可自选模型 —— 这是与 DSH 解耦后的"大脑"接口。
import { getConfig } from './config.js';
import { normalizeProviderEndpoint, providerKeyValue, resolveProviderRequest, sameProviderEndpoint } from './provider-credentials.js';
import { resolveModelPrice, priceAt } from './model-prices.js';
import { skillManager } from './skills/manager.js';
import { adaptMediaMessages, hasUserMedia, isMediaRejection } from './media-retry.js';
import {
  resolveThinkingRequest, buildThinkingParams, stripThinkingParams,
  looksLikeThinkingRejection, extractReasoning, extractReasoningTokens, THINKING_BODY_KEYS
} from './thinking.js';

function joinUrl(base, path) {
  return `${String(base).replace(/\/+$/, '')}${path}`;
}

function authHeaders(apiKey, baseUrl = '', model = '') {
  const h = apiKey ? { authorization: `Bearer ${apiKey}` } : {};
  // OpenCode Go 强制要求会话头做路由（缺了直接 400）。注意不能只认域名：
  // 走中转站转发时 baseUrl 不是 opencode.ai，只能靠模型 id 的 opencode-go/ 前缀识别。
  if (/opencode\.ai/i.test(String(baseUrl)) || /^opencode-go\//i.test(String(model || ''))) {
    h['x-opencode-session'] = getOpencodeSessionId();
    h['user-agent'] = 'qq-agent/0.4';   // 官方文档要求客户端自报身份，别用通用库名
  }
  return h;
}

// OpenCode Go 会话 ID：进程级生成一次，全程复用（路由粘性 + 缓存命中）
let opencodeSessionId = '';
function getOpencodeSessionId() {
  if (!opencodeSessionId) {
    opencodeSessionId = `qqagent-${crypto.randomUUID()}`;
  }
  return opencodeSessionId;
}

/** 解析当前已保存端点的 Key，兼容旧目录内的明文 Key。 */
export function resolveApiKey(cfg) {
  return resolveProviderRequest(cfg, { baseUrl: cfg.api?.baseUrl }).apiKey;
}

/** 返回一个 key 已解析好的 api 配置（不影响配置本体）。 */
function effectiveApi() {
  const cfg = getConfig();
  return { ...cfg.api, apiKey: resolveApiKey(cfg) };
}

// 根据本次实际要发送的内容选渠道。同一请求含视频和图片时优先选视频模型。
function specializedRouteFor(messages, api) {
  if (!Array.isArray(messages)) return null;
  let hasImage = false;
  let hasVideo = false;
  for (const m of messages) {
    const content = m?.content;
    if (!Array.isArray(content)) continue;
    for (const part of content) {
      if (part?.type === 'video_url') hasVideo = true;
      else if (part?.type === 'image_url') hasImage = true;
      if (hasVideo) break;
    }
    if (hasVideo) break;
  }
  const videoModel = String(api.videoModel ?? '').trim();
  if (hasVideo && videoModel) return { model: videoModel, provider: String(api.videoProvider ?? '').trim() };
  const visionModel = String(api.visionModel ?? '').trim();
  if ((hasImage || hasVideo) && visionModel) return { model: visionModel, provider: String(api.visionProvider ?? '').trim() };
  return null;
}

/** 只从指定提供商解析端点和密钥，供专用模型和备选模型共用。 */
function resolveProviderEndpoint(providerId) {
  const cfg = getConfig();
  const pid = String(providerId ?? '').trim();
  if (!pid) return null;
  const p = (cfg.providers || []).find((x) => x.id === pid);
  if (!p || !normalizeProviderEndpoint(p.baseURL)) return null;
  return { baseUrl: String(p.baseURL).trim(), apiKey: providerKeyValue(p, cfg) };
}

/**
 * 构建"主模型 + 备选模型"的候选请求序列。
 * 第一项永远是当前主模型；之后按 api.fallbackModels 顺序追加。
 * 每项是一个可直接传给 chatCompletion 的 overrides 对象。
 */
function buildCandidateApis() {
  const cfg = getConfig();
  const main = effectiveApi();
  const candidates = [{ overrides: null, label: main.model || '(未设置模型)' }];   // null = 用 effectiveApi()
  const fallbacks = Array.isArray(cfg.api?.fallbackModels) ? cfg.api.fallbackModels : [];
  for (const fb of fallbacks) {
    const model = String(fb?.model ?? '').trim();
    if (!model) continue;
    const pid = String(fb?.provider ?? '').trim();
    if (pid) {
      const ep = resolveProviderEndpoint(pid);
      if (!ep) continue;   // 提供商不存在/无 baseUrl，跳过这个备选
      candidates.push({
        overrides: { ...main, ...ep, model, provider: pid },
        label: `${model} @ ${pid}`
      });
    } else {
      // 未指定 provider：沿用主模型的 baseUrl + Key，只换模型 id
      candidates.push({ overrides: { ...main, model }, label: model });
    }
  }
  return candidates;
}

/**
 * 判断一个错误是否值得重试。
 *
 * 可重试（多半是暂时性的，再试一次可能就好）：
 *   - 网络层失败 / 超时 / 连接被重置
 *   - HTTP 5xx（服务端出问题）
 *   - HTTP 429（限流，等一会儿再来）
 *   - 响应解析失败（偶发的空响应/截断）
 *
 * 不重试（重试也不会变好，只会浪费额度）：
 *   - HTTP 4xx：401 密钥错、400 请求体错、403 无权限、404 模型不存在
 *   - 主动中止（abort）
 */
export function isRetryableError(error) {
  const msg = String(error?.message ?? error ?? '');
  if (error?.status === 415) return false;

  // 主动中止（用户/系统取消）：重试没有意义
  if (/aborted|中止|已取消|cancel/i.test(msg)) return false;

  // 明确的客户端错误：重试也不会变好，只会白烧额度
  if (/HTTP\s*(401|400|403|404|405|409|413|415|422)/i.test(msg)) return false;
  if (/unauthorized|forbidden|invalid api.?key|incorrect api.?key/i.test(msg)) return false;

  // 明确的暂时性故障
  if (/HTTP\s*5\d\d/i.test(msg)) return true;                        // 5xx
  if (/429|rate.?limit|限流|too many requests|quota/i.test(msg)) return true;
  if (/超时|timeout|timed out/i.test(msg)) return true;

  // 网络层：错误码太多列不全（bad port、EHOSTUNREACH、证书、DNS…），
  // 凡是带 "模型请求失败" 前缀的都是 fetch 抛的，统一视为可重试
  if (/模型请求失败/.test(msg)) return true;
  if (/ETIMEDOUT|ECONNRESET|ECONNREFUSED|ECONNABORTED|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|EPIPE|socket hang up|fetch failed|network/i.test(msg)) return true;

  // 响应解析失败（偶发空响应/截断）
  if (/无法解析的 JSON|Unexpected end|unexpected token|JSON/i.test(msg)) return true;

  // 兜底：模型 API 类错误默认不重试（避免未知错误疯狂重试）
  return false;
}

async function requestCandidate(args, { overrides, label }, retries) {
  for (let attempt = 0; ; attempt++) {
    // 外部已中断（如调用方的 AbortSignal）就别再发起注定失败的请求 ——
    // 曾经退避 sleep 期间不看中断，最多再白打一次 API（白花一份钱）
    if (args?.signal?.aborted) throw args.signal.reason ?? new Error('aborted');
    try {
      const r = await chatCompletion({ ...args, overrides });
      r._usedModel = r.model || r._usedApi.model;
      return r;
    } catch (error) {
      if (attempt >= retries || error.mediaRejected || !isRetryableError(error)) throw error;
      const wait = 1000 * Math.pow(2, attempt);   // 1s, 2s
      const route = !overrides && specializedRouteFor(args.messages, getConfig().api);
      const target = route ? [route.model, route.provider].filter(Boolean).join(' @ ') : label;
      console.warn(`[llm] 请求失败（${target}，第 ${attempt + 1} 次尝试），${wait}ms 后重试：${error?.message ?? error}`);
      // 退避等待可被 signal 打断：中止时立刻抛出，不再等下一次注定失败的请求
      const signal = args?.signal ?? null;
      await new Promise((resolve, reject) => {
        const t = setTimeout(() => { signal?.removeEventListener?.('abort', onAbort); resolve(); }, wait);
        const onAbort = () => { clearTimeout(t); reject(signal.reason ?? new Error('aborted')); };
        if (signal?.aborted) { clearTimeout(t); reject(signal.reason ?? new Error('aborted')); return; }
        signal?.addEventListener?.('abort', onAbort, { once: true });
      });
    }
  }
}

/** 保留本轮工具上下文，按原媒体、静态画面、文字依次尝试可用的模型。 */
export async function chatCompletionWithRetry(args, retries = 2) {
  let candidates = buildCandidateApis();
  let messages = args.messages;
  let lastError;
  // 先让所有候选尝试原始媒体，避免第一个模型不支持 GIF 时丢掉可读的动图。
  for (const mode of ['original', 'frames', 'text']) {
    if (mode !== 'original') {
      const adapted = await adaptMediaMessages(args.messages, mode, args.signal);
      if (adapted === args.messages || (mode === 'frames' && !hasUserMedia(adapted))) continue;
      messages = adapted;
    }
    const rejectedMedia = [];
    for (const candidate of candidates) {
      if (candidate.overrides) console.warn(`[llm] 尝试备选模型：${candidate.label}`);
      try {
        const response = await requestCandidate({ ...args, messages }, candidate, retries);
        if (messages !== args.messages) {
          response._acceptedMessages = messages;
          response.degraded = true;
          const note = hasUserMedia(messages) ? '网关拒收原媒体，已调整画面输入' : '网关拒收媒体，已改用文字继续';
          response.degradeNote = [note, response.degradeNote].filter(Boolean).join('；');
        }
        return response;
      } catch (error) {
        args.signal?.throwIfAborted();
        lastError = error;
        if (error.mediaRejected) rejectedMedia.push(candidate);
      }
    }
    if (!rejectedMedia.length) throw lastError;
    candidates = rejectedMedia;
  }
  throw lastError ?? new Error('模型请求失败（主模型与全部备选均不可用）');
}

/**
 * 单次对话请求。messages 为 OpenAI 格式；tools 为 OpenAI function 格式（可为空）。
 * 返回 { message, usage, raw }；usage 形如 { prompt_tokens, completion_tokens, total_tokens }。
 * overrides: { baseUrl, apiKey, model, timeoutMs } 可选，用于记忆整理专用模型等场景。
 *
 * ── Skill 扩展点（本函数只做"发送"，不实现任何厂商特有逻辑）──────────────
 *   llm.request-params   在发请求前改写 body（如各家的 thinking/reasoning 参数）
 *   llm.response         在解析响应后加工结果（如提取 reasoning_content）
 *   llm.usage            额外统计 usage（如 reasoning tokens）
 *   llm.retry-advisor    请求被网关拒绝时，判断"去掉某些参数重发一次"是否值得
 *
 * ⚠️ 关键边界：Skill **不能**自己发起请求或自己重试。
 *    超时、abort、重试次数、计费、日志、fallback 模型都必须留在这里，
 *    否则会出现"Skill 悄悄多打一次 API"这种既难发现又烧钱的问题。
 *    所以 Skill 只能给函数（改 body / 给建议），重试动作由本函数执行。
 */
export async function chatCompletion({ messages, tools = null, toolChoice = 'auto', temperature = null, signal = null, overrides = null, skillContext = null, maxTokens = 0, onDelta = null }) {
  const baseApi = overrides || effectiveApi();
  let api = baseApi;
  let poolAccountId = '';
  const route = overrides ? null : specializedRouteFor(messages, baseApi);
  if (route?.provider) {
    const endpoint = resolveProviderEndpoint(route.provider);
    if (!endpoint) throw new Error(`专用模型 ${route.model} 的提供商 ${route.provider} 不存在或网关地址无效，请在模型配置中重新选择。`);
    api = { ...baseApi, ...endpoint, ...route };
  } else if (!overrides) {
    // ── 账号池（account-pool Skill）：在主调用路径上挑一个端点 ──
    // 每次真实请求都重新挑，所以多轮对话里自然轮转，而不是"整轮锁死一个端点"。
    // 池子为空 / 全部冷却时返回 null，行为与没有这个 Skill 时完全一致。
    // 备选模型降级路径（overrides 非空）刻意**不**走池：那些候选是用户显式排队指定的。
    try {
      for (const p of skillManager.getCapabilityProviders('llm.endpoint-pick', {})) {
        const picked = p.fn({ model: baseApi.model });
        if (picked?.baseUrl) {
          const sameEndpoint = sameProviderEndpoint(picked.baseUrl, baseApi.baseUrl);
          poolAccountId = picked.id || '';
          api = {
            ...baseApi,
            baseUrl: picked.baseUrl,
            apiKey: picked.apiKey || (sameEndpoint ? baseApi.apiKey : ''),
            provider: sameEndpoint ? baseApi.provider : '',
            model: picked.model || baseApi.model
          };
        }
        break;
      }
    } catch (error) {
      skillManager.recordError('account-pool', error);
    }
    if (route) api = { ...api, model: route.model };
  }
  const ctx = { ...(skillContext || { api, messages }), model: api.model, provider: api.provider || '' };

  const buildBaseBody = () => {
    const body = {
      model: api.model,
      messages,
      stream: Boolean(onDelta),
      ...(onDelta ? { stream_options: { include_usage: true } } : {})
    };
    if (tools && tools.length > 0) {
      body.tools = tools;
      body.tool_choice = toolChoice;
    }
    // maxTokens：限制输出长度。判分类请求（如回复安全网的裁判）必须限制，
    // 否则"会思考"的模型会把预算全用在 reasoning 上，正文为空或 JSON 被截断。
    const mt = Number(maxTokens) || 0;
    if (mt > 0) body.max_tokens = Math.floor(mt);
    return body;
  };
  const temp = temperature === null ? (api.temperature ?? 0.8) : temperature;

  // 让 Skill 改写请求体。转换器串行，后者看到前者的输出；
  // 任何一个转换器抛错只记日志并跳过（不能因为 Skill 坏了就发不出请求）。
  const applyRequestTransforms = async (base) => {
    let body = base;
    // 记录"因为与思考参数互斥而被删掉的 temperature"，降级时好还原。
    // 不记录的话，降级路径会永久丢掉用户设的采样温度 —— 表现为
    // "偶尔（网关拒绝思考参数时）回复风格突变"，很难复现也很难归因。
    let removedTemperature;
    // ── 内置思考模式（原 thinking-adapters 插件收编）：先于 Skill 转换器跑 ──
    // context.thinkingMode 允许调用方为这一次请求覆盖模式（'off' = 这次别思考），
    // 典型场景：裁判/判定类调用不需要思考，开着只会多烧一轮 reasoning token。
    try {
      const req = resolveThinkingRequest(api, ctx);
      const built = buildThinkingParams({ effort: req.effort, dialect: req.dialect, budget: req.budget });
      if (built.applied) {
        body = { ...body, ...built.params };
        // 思考模式与 temperature 在部分厂商互斥（OpenAI o 系、DeepSeek 思考）：
        // 声明互斥的是方言表，删字段这个动作留在核心做。
        if (built.omitTemperature && body.temperature !== undefined) {
          removedTemperature = body.temperature;
          delete body.temperature;
        }
      }
    } catch (error) {
      skillManager.recordError('thinking', error);
    }
    for (const fn of skillManager.getRequestTransforms(ctx)) {
      try {
        const next = await fn({ body, api, model: api.model, messages, tools, temperature: temp, context: ctx });
        if (!next || typeof next !== 'object') continue;
        body = next.body || next;
        // 思考模式与 temperature 在部分厂商互斥（OpenAI o 系、DeepSeek 思考），
        // Skill 只能"声明互斥"，删字段这个动作留在核心做，避免 Skill 意外删掉别的键。
        if (next.omitTemperature && body.temperature !== undefined) {
          removedTemperature = body.temperature;
          delete body.temperature;
        }
      } catch (error) {
        skillManager.recordError('llm.request-params', error);
      }
    }
    return { body, removedTemperature };
  };

  const startedAt = Date.now();
  const controller = new AbortController();
  const timeoutMs = Math.max(5000, Number(api.timeoutMs) || 180000);
  const timer = setTimeout(() => controller.abort(new Error('请求超时')), timeoutMs);
  const onAbort = () => controller.abort(signal.reason ?? new Error('aborted'));
  if (signal?.aborted) onAbort();
  else signal?.addEventListener('abort', onAbort, { once: true });

  const post = async (body) => {
    try {
      const res = await fetch(joinUrl(api.baseUrl, '/chat/completions'), {
        redirect: api.apiKey ? 'error' : 'follow',
        method: 'POST',
        headers: { 'content-type': 'application/json', ...authHeaders(api.apiKey, api.baseUrl, api.model) },
        body: JSON.stringify(body),
        signal: controller.signal
      });
      if (res.ok && /text\/event-stream/i.test(res.headers.get('content-type') || '')) {
        return { ok: true, status: res.status, data: await readCompletion(res.body, onDelta || (() => {})) };
      }
      const text = await res.text().catch(() => '');
      return { ok: res.ok, status: res.status, text, contentType: res.headers.get('content-type') || '' };
    } catch (error) {
      // 网络/超时失败也要回报账号池（只报 HTTP 失败的话，死端点永远不冷却，调度反复踩坑）
      if (poolAccountId) {
        reportPoolFeedback({ accountId: poolAccountId, ok: false, status: 0, error: String(error?.cause?.message ?? error?.message ?? error).slice(0, 300) });
      }
      // 外部 signal 中止（会话级「中止」按钮）：controller.abort(signal.reason) 的
      // reason 会成为 error.cause —— 必须原样上抛（消息含"中止"），
      // isRetryableError 才能判为不可重试、会话才会立刻收尾而不是再打下一发。
      // 不能走下面的"AbortError → 模型请求超时"分支：那条文案会被当成可重试的超时。
      if (signal?.aborted) throw signal.reason ?? new Error('aborted');
      if (error?.name === 'AbortError') throw new Error(`模型请求超时（${timeoutMs}ms）`);
      throw new Error(`模型请求失败：${error?.cause?.message ?? error?.message ?? error}`);
    }
  };

  let res;
  let degradeNote = null;
  let sentMessages;
  try {
    const baseBody = buildBaseBody();
    if (temp !== null && temp !== undefined && Number.isFinite(Number(temp))) baseBody.temperature = Number(temp);
    const transformed = await applyRequestTransforms(baseBody);
    const body = { ...transformed.body };
    const removedTemperature = transformed.removedTemperature;
    sentMessages = body.messages;
    res = await post(body);
    // 只对网关显式拒绝的参数降级，截断、超时和媒体错误不能触发这条重试。
    const refused = () => body.stream && [400, 415, 422, 501].includes(res.status);
    if (refused() && body.stream_options && /stream_options|include_usage/i.test(res.text)) {
      delete body.stream_options;
      degradeNote = '网关不支持流式用量参数';
      res = await post(body);
    }
    if (refused() && /\bstream(?:ing)?\b|流式/i.test(res.text)) {
      body.stream = false;
      delete body.stream_options;
      degradeNote = '网关拒绝流式输出，已回退到普通响应';
      res = await post(body);
    }

    // ── 参数被网关拒绝时的一次性降级重试 ──
    // 场景：Skill 加上了 thinking/reasoning 参数，但该网关/模型不认（400/422）。
    // 谁来决定"去掉哪些参数"？由 Skill 通过 llm.retry-advisor 给建议；
    // **重试动作仍然在这里执行**，所以超时预算、abort、日志、计费口径都不变。
    if (!res.ok && (res.status === 400 || res.status === 422 || (res.status === 415 && hasUserMedia(sentMessages)))) {
      const retry = await withoutRejectedParams(body, res.text, ctx, res.status);
      if (retry) {
        degradeNote = retry.reason || '网关拒绝扩展参数，已去掉后重试';
        // 思考参数被摘掉后，"与 temperature 互斥"的前提就不成立了，
        // 把用户原本设置的温度还回去，让降级路径等价于"该 Skill 从未生效"。
        if (removedTemperature !== undefined && retry.body.temperature === undefined) {
          retry.body.temperature = removedTemperature;
        }
        sentMessages = retry.body.messages;
        res = await post(retry.body);
      }
    }
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }

  if (!res.ok) {
    // 回报账号池：失败要降权，限流还要冷却
    if (poolAccountId) {
      reportPoolFeedback({ accountId: poolAccountId, ok: false, status: res.status, error: res.text.slice(0, 300) });
    }
    const error = new Error(`模型 API HTTP ${res.status}：${res.text.slice(0, 500)}`);
    error.status = res.status;
    error.mediaRejected = isMediaRejection(res.status, res.text) && hasUserMedia(sentMessages);
    throw error;
  }

  // ── "返回了无法解析的 JSON" 根因治理 ──
  // 根因：中转站/网关在高负载或流式截断时，会返回**非 JSON 的响应体**（空串、
  // HTML 错误页、或被截断的半截 JSON）。res.json() 直接抛 SyntaxError，
  // 上层只看到一句"无法解析的 JSON"，完全不知道实际收到了什么。
  // 治理：先读原文，尝试解析；失败时把**实际收到的内容摘要**（前 200 字符 +
  // 内容类型 + 长度）写进错误，便于定位是网关返回了 HTML、空响应还是截断。
  const rawText = res.text;
  let data;
  try {
    data = res.data ?? JSON.parse(rawText);
  } catch (parseErr) {
    // 坏响应（HTML 错误页/空体/截断）是典型坏端点信号，同样回报账号池
    if (poolAccountId) {
      reportPoolFeedback({ accountId: poolAccountId, ok: false, status: res.status, error: 'JSON 解析失败（坏响应体）' });
    }
    const preview = rawText.replace(/\s+/g, ' ').trim().slice(0, 200);
    const looksLikeHtml = /^\s*</.test(rawText);
    const hint = !rawText.trim()
      ? '响应体为空（网关可能提前断流）'
      : looksLikeHtml
        ? '响应是 HTML 而非 JSON（可能是网关错误页/鉴权页）'
        : '响应不是合法 JSON（可能被截断）';
    throw new Error(`模型 API 返回了无法解析的 JSON：${hint}。content-type=${res.contentType || '未知'}，长度=${rawText.length}，内容预览：${preview || '（空）'}`);
  }
  const choice = data?.choices?.[0];
  if (!choice) throw new Error(`模型 API 响应缺少 choices：${JSON.stringify(data).slice(0, 300)}`);

  const result = {
    message: choice.message ?? {},
    finishReason: choice.finish_reason ?? null,
    usage: data.usage ?? null,
    model: data.model ?? api.model,
    raw: data,
    // 本次请求是否因为参数被拒而走了降级路径（UI/排障可见）
    degraded: Boolean(degradeNote),
    degradeNote
  };

  // 响应加工：内置思考提取 + Skill 转换器（提取 reasoning、补统计等），错误隔离 + 串行。
  await applyResultTransforms(result, ctx);
  result._usedApi = { model: api.model, provider: api.provider || '', baseUrl: api.baseUrl };
  // 回报账号池：这次用了哪个端点、耗时多少（用于动态调权）
  if (poolAccountId) {
    reportPoolFeedback({ accountId: poolAccountId, ok: true, latencyMs: Date.now() - startedAt });
  }
  return result;
}

/**
 * 回报账号池一次调用的结果（成功延迟 / 失败原因）。
 *
 * 单独抽成函数是因为它有两个调用点，而且**必须错误隔离**：
 * 账号池统计坏了绝不能影响模型调用本身 —— 统计丢了只是调度不够聪明，
 * 而抛错会直接让整轮对话失败，代价完全不对等。
 */
function reportPoolFeedback(payload) {
  try {
    for (const p of skillManager.getCapabilityProviders('llm.endpoint-feedback', {})) {
      p.fn(payload);
      break;
    }
  } catch (error) {
    skillManager.recordError('account-pool', error);
  }
}

/** 依次执行内置思考提取 + llm.response / llm.usage 转换器（错误隔离）。 */
async function applyResultTransforms(result, ctx) {
  // ── 内置思考模式（原 thinking-adapters 插件收编）：提取思考内容与思考 token ──
  try {
    const reasoning = extractReasoning(result.message);
    if (reasoning) result.reasoning = reasoning;
  } catch { /* 提取失败不影响主流程 */ }
  for (const fn of skillManager.getResponseTransforms(ctx)) {
    try {
      const next = await fn({ result, ...ctx });
      if (next && typeof next === 'object' && next.result) Object.assign(result, next.result);
    } catch (error) {
      skillManager.recordError('llm.response', error);
    }
  }
  // reasoning tokens 这类附加统计：写进 result.extraUsage，由 orchestrator 决定怎么累加
  const extra = {};
  let hasExtra = false;
  try {
    const n = extractReasoningTokens(result.usage);
    if (n) { extra.reasoningTokens = n; hasExtra = true; }
  } catch { /* 统计失败不影响主流程 */ }
  for (const fn of skillManager.getUsageTransforms(ctx)) {
    try {
      const add = await fn({ result, usage: result.usage, ...ctx });
      if (add && typeof add === 'object') {
        for (const [k, v] of Object.entries(add)) {
          const n = Number(v) || 0;
          if (n) { extra[k] = (extra[k] || 0) + n; hasExtra = true; }
        }
      }
    } catch (error) {
      skillManager.recordError('llm.usage', error);
    }
  }
  if (hasExtra) result.extraUsage = extra;
}

/**
 * 询问 Skill 是否应该"去掉被拒参数后重试一次"。
 * 返回 { body, reason } 或 null（不重试）。
 *
 * 只询问一次、只重试一次：避免参数互斥时来回重试把配额烧穿。
 */
async function withoutRejectedParams(body, errorText, ctx, status = 400) {
  // ── 内置思考模式（原 thinking-adapters 插件收编）：网关拒绝思考参数时摘掉重发 ──
  // 只在错误文本确实在抱怨思考字段时才建议重试，避免把普通 400（模型名写错、
  // Key 无效）也重试一遍，白白多花一次调用。
  if (status !== 415 && looksLikeThinkingRejection(errorText)) {
    const keys = THINKING_BODY_KEYS.filter((k) => k in body);
    if (keys.length) {
      return {
        body: stripThinkingParams(body),
        reason: `网关不支持思考参数（${keys.join('/')}），已去掉后重试`
      };
    }
  }
  const advisors = skillManager.getRetryAdvisors(ctx);
  for (const { fn, skillId } of advisors) {
    try {
      // 把真实状态码传下去：不同顾问关心的码不同
      // （思考参数只看 400/422，图片兼容还要看 415）。
      // 顾问返回 null 表示"这个错误不归我管"，继续问下一个。
      const r = await fn({ body, errorText, status, ...ctx });
      if (!r) continue;
      if (r.body && typeof r.body === 'object') {
        return { body: r.body, reason: String(r.reason || `已按 ${skillId} 建议降级重试`) };
      }
    } catch (error) {
      skillManager.recordError(skillId, error);
    }
  }
  return null;
}

/** 获取模型列表（GET /models）。返回 [{ id }]；失败抛错。 */
export async function listModels() {
  const cfg = effectiveApi();
  const res = await fetch(joinUrl(cfg.baseUrl, '/models'), {
    redirect: cfg.apiKey ? 'error' : 'follow',
    headers: authHeaders(cfg.apiKey, cfg.baseUrl),
    signal: AbortSignal.timeout(15000)
  });
  if (!res.ok) throw new Error(`获取模型列表失败：HTTP ${res.status}`);
  const data = await res.json();
  const list = Array.isArray(data?.data) ? data.data : (Array.isArray(data) ? data : []);
  return list.map((m) => ({ id: String(m.id ?? m.model ?? m) })).filter((m) => m.id);
}

/**
 * 累加 usage。
 * 同时累计 cachedTokens（命中前缀缓存的 prompt 部分）—— 中转站会在
 * usage.prompt_tokens_details.cached_tokens 里返回它，成本看板与缓存命中率统计都依赖这个数。
 */
export function addUsage(target, usage) {
  if (!usage) return target;
  const prompt = Number(usage.prompt_tokens) || 0;
  const completion = Number(usage.completion_tokens) || 0;
  target.promptTokens += prompt;
  target.completionTokens += completion;
  target.totalTokens += Number(usage.total_tokens) || (prompt + completion);
  // 各家返回路径不同，逐个兼容
  const cached = usage.prompt_tokens_details?.cached_tokens
    ?? usage.prompt_cache_hit_tokens
    ?? usage.cached_tokens
    ?? 0;
  target.cachedTokens = (Number(target.cachedTokens) || 0) + (Number(cached) || 0);
  return target;
}

export function emptyUsage() {
  return { promptTokens: 0, completionTokens: 0, totalTokens: 0, cachedTokens: 0, calls: 0 };
}

/** 缓存命中率（0~1）。没有 prompt 数据时返回 0。 */
export function cacheHitRate(usage) {
  const p = Number(usage?.promptTokens) || 0;
  if (!p) return 0;
  return Math.min(1, Math.max(0, (Number(usage?.cachedTokens) || 0) / p));
}

/**
 * 按配置单价折算成本（元）。
 *
 * 三种单价来源：
 *   1. useOfficialPrice=true 且模型 id 在内置价格表里 → 用官方价（缓存部分单独计价）
 *   2. 否则用用户手填的 priceInputPerM / priceOutputPerM / priceCachedPerM
 *   3. 都没有 → 0（不估算）
 *
 * 缓存命中部分优先走 cached 单价；官方价里 cached 为 null 时（该模型无缓存优惠）
 * 退回按普通输入价计算。
 *
 * 峰谷分时：opts.at 传调用时刻（毫秒时间戳）时，对支持分时的厂商（DeepSeek）
 * 按该时刻自动取高峰价或闲时价。不传 at 则按闲时计价（保守估值，会偏低）。
 * 历史统计请看 sumCostByTime() —— 它按每条记录的时刻分别计价后汇总，更准。
 */
export function estimateCost(usage, opts = {}) {
  const cfg = effectiveApi();
  // 成本只与"实际调用的模型"有关。opts.model 优先（统计时逐条传入各自的模型），
  // 不传才回退到当前选中的模型。
  const model = String(opts.model ?? cfg.model ?? '');

  const promptTokens = Number(usage?.promptTokens) || 0;
  const completionTokens = Number(usage?.completionTokens) || 0;
  const cachedTokens = Math.min(Number(usage?.cachedTokens) || 0, promptTokens);
  // 未命中缓存的输入 = 总输入 - 命中部分
  const freshTokens = Math.max(0, promptTokens - cachedTokens);

  // 统一走 resolveModelPrice：自定义 > 内置官方表 > 全局兜底
  // 注意：第二个参数要传完整配置对象（内部读 cfg.api.*），
  // 传 effectiveApi() 的返回值（它就是 api 本身）会导致取不到字段。
  const p = resolveModelPrice(model, getConfig());

  // 峰谷：传了 at（调用时刻）且该模型有 peak 档位就取对应档
  const tier = p.peak && opts.at ? priceAt(p, opts.at) : null;
  const inPrice = tier ? tier.in : p.in;
  const outPrice = tier ? tier.out : p.out;
  const cachedPrice = tier ? tier.cached : p.cached;

  const source = p.source;
  const matched = p.matched;
  const peak = Boolean(tier?.peak);
  const hasPeakTiers = Boolean(p.peak);

  const cost =
    (freshTokens / 1_000_000) * inPrice +
    (cachedTokens / 1_000_000) * cachedPrice +
    (completionTokens / 1_000_000) * outPrice;

  return {
    cost,
    source,
    breakdown: {
      fresh: (freshTokens / 1_000_000) * inPrice,
      cached: (cachedTokens / 1_000_000) * cachedPrice,
      output: (completionTokens / 1_000_000) * outPrice
    },
    prices: { in: inPrice, out: outPrice, cached: cachedPrice },
    matched,
    // 峰谷信息：hasPeakTiers 表示这个模型是否分时段计价
    peak,
    hasPeakTiers
  };
}
