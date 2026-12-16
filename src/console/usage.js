import fs from 'node:fs';
import path from 'node:path';
import { getConfig, DATA_DIR } from '../config.js';
import { cacheHitRate } from '../llm.js';
import { isPeakHour, priceAt, resolveModelPrice, modelLabel, splitModelLabel, UNKNOWN_VENDOR } from '../model-prices.js';

/**
 * 成本看板数据：按天 / 按会话 / 按群聚合最近 N 天的用量。
 *
 * 数据源是 data/sessions/*.json（会话留档），每个会话对象里已有
 * usage.{promptTokens, completionTokens, cachedTokens} 与 chatKey / model / rounds。
 * 没有历史汇总文件也能算 —— 直接扫留档即可。
 */
/**
 * 解析时间范围参数。
 *   'today' → 今天 00:00 起
 *   '24h'   → 最近 24 小时（滚动窗口，可能跨天）
 *   '3'|'7'|'14'|'30' → 最近 N 个自然日
 */
function resolveRange(raw) {
  const s = String(raw || '7').trim().toLowerCase();
  const now = Date.now();
  if (s === 'today') {
    const d = new Date(now);
    d.setHours(0, 0, 0, 0);
    return { mode: 'today', start: d.getTime(), end: now, label: '今天' };
  }
  if (s === '24h') {
    return { mode: '24h', start: now - 24 * 60 * 60 * 1000, end: now, label: '最近 24 小时' };
  }
  // 前端"全部"按钮：不设起始时间。曾经静默回落"近 7 天"（Number('all')||7），
  // 用户以为在看全量历史实际被截断 —— 与"求和一致"的产品口径冲突。
  if (s === 'all') {
    return { mode: 'all', start: 0, end: now, label: '全部' };
  }
  const n = Math.min(30, Math.max(1, Number(s) || 7));
  // 按自然日：从 N-1 天前的 0 点算起，保证"7 天"是 7 个完整日历日
  const d = new Date(now);
  d.setHours(0, 0, 0, 0);
  return { mode: 'days', start: d.getTime() - (n - 1) * 24 * 60 * 60 * 1000, end: now, label: `最近 ${n} 天` };
}

/** 本地时区的 YYYY-MM-DD（用于按天分桶）。 */
function dayKeyOf(ts) {
  const d = new Date(Number(ts) || 0);
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
}

/**
 * 收集时间窗内的所有"调用行"。
 * 每行是一次真实 API 调用（有 raw 时）或一次会话聚合（无 raw 时），
 * 都带自己的 token、发生时刻、模型、所属会话。
 */
// ── 用量行缓存 ──
// collectUsageRows 要遍历并 JSON.parse 全部会话文件。实测 300 个文件 / 25MB 时
// 单次约 200ms，而前端每 15 秒轮询一次、stats 与 breakdown 还各扫一遍。
// 会话文件是"结束写一次、之后不再改"，所以缓存很安全。
//
// 失效策略（双保险，任一条命中就重算）：
//   1. 目录快照变化：文件数或目录 mtime 变了（新增/删除会话）
//   2. TTL 到期：20 秒。兜住"内容被改写但目录快照不变"这类边缘情况。
//      原来是 5 秒，但轮询间隔 4 秒、用户切页签的时机又很随机，
//      导致切过去时缓存经常刚好过期 → 每次都走 200ms 的冷启动（"黑一下"）。
//      用量统计不是实时数据，20 秒的新鲜度完全够用。
//      另外前端还有一层：切过去先用上次数据立即渲染，不等网络。
//
// ⚠️ 数据量增长后的实测（2026-09-17，真实部署 2144 个会话 / 172MB）：
//    全量 parse 需要 ~1.9s —— 20 秒 TTL 到期后的每次重算都会把主进程
//    event loop 阻塞近 2 秒，期间 HTTP/SSE/消息处理全部排队 —— 前端表现
//    就是"用量页卡住、整个控制台无响应"。两条治理（同步进 collectUsageRows）：
//    A. **增量解析**：目录快照没变时复用上一轮解析结果（不只 TTL 内 ——
//       sig 相同就复用，只是重做时间窗过滤与派生字段），冷启动只在
//       真有新会话落盘时才发生。TTL 仍然保留，兜"内容被改写"的边缘情况。
//    B. **流式分片解析**：真要冷启动时，把 172MB 的同步 parse 拆成
//       每 50 个文件一让步（setImmediate）的异步流水线 —— 单次让步前的
//       阻塞 <100ms，消息处理/界面请求不再被长阻塞。
//      会话文件"结束写一次、之后不改"的语义不变，A 的复用与原缓存同样安全。
const usageRowsCache = { key: '', at: 0, rows: null, win: null };
const USAGE_CACHE_TTL_MS = 20000;
// 已解析会话的档案（增量解析的持久层）：sig（目录快照）→ 每会话的展开行/计数。
// 与 usageRowsCache 的区别：后者是"某个时间窗的最终 rows"，前者是
// "全部会话的原始素材" —— 换 range 时不必重新读盘。
const usageArchive = { sig: '', at: 0, sessions: null };   // sessions: Map(file -> {rows[], searchCount, toolCounts})
// 让步前最多同步解析的文件数（B 方案的切片粒度）
const USAGE_PARSE_CHUNK = 50;

/** 目录快照：文件数 + 目录 mtime。成本低（一次 stat），足以捕捉增删。 */
function sessionsDirSignature() {
  const dir = path.join(DATA_DIR, 'sessions');
  try {
    const files = fs.readdirSync(dir).filter((f) => f.endsWith('.json'));
    const st = fs.statSync(dir);
    return files.length + ':' + st.mtimeMs + ':' + files.reduce((a, f) => a + f.length, 0);
  } catch {
    return '';
  }
}

/**
 * 读盘解析单个会话文件 → { rows, searchCount, toolCounts, started }。
 * 纯函数（不含时间窗过滤）：窗口过滤在 collectUsageRows 里做 —— 这样
 * 换 range（今天/7天/全部）时可以完全复用这份解析结果。
 */
function parseUsageSessionFile(dir, f) {
  const out = { rows: [], searchCount: 0, toolCounts: Object.create(null), started: 0, mtime: 0 };
  try {
    const fp = path.join(dir, f);
    out.mtime = fs.statSync(fp).mtimeMs;
    const s = JSON.parse(fs.readFileSync(fp, 'utf8'));
    const started = Number(s.startedAt) || 0;
    out.started = started;
    // ⚠️ 不能因缺 startedAt 就整文件丢弃：行上的 raw.created 仍有时间戳，
    // 否则老会话/异常会话的 token 会整体消失。
    out.searchCount = Number(s.webSearchCount) || 0;
    // 逐次调用展开：每条 message.raw 有独立的 usage / created / model
    const exactRows = [];
    for (const m of (s.messages || [])) {
      const name = m && m.toolCall && m.toolCall.name;
      if (name) out.toolCounts[String(name)] = (out.toolCounts[String(name)] || 0) + 1;
      const raw = m?.raw;
      if (!raw || typeof raw !== 'object') continue;
      const ru = raw.usage || {};
      const rp = Number(ru.prompt_tokens) || 0;
      const rc = Number(ru.completion_tokens) || 0;
      if (!rp && !rc) continue;
      const at = Number(raw.created) ? Number(raw.created) * 1000 : started;
      exactRows.push({
        promptTokens: rp,
        completionTokens: rc,
        cachedTokens: Number(ru.prompt_tokens_details?.cached_tokens) || 0,
        at,
        model: String(raw.model || s.model || '') || '(未知)'
      });
    }
    if (exactRows.length) {
      for (const c of exactRows) {
        out.rows.push({ ...c, vendor: String(s.vendor || ''), chatKey: String(s.chatKey || '(未知)'), sessionId: s.id, exact: true });
      }
    } else {
      const u = s.usage || {};
      const p = Number(u.promptTokens) || 0;
      const c = Number(u.completionTokens) || 0;
      if (p || c) {
        out.rows.push({
          promptTokens: p,
          completionTokens: c,
          cachedTokens: Number(u.cachedTokens) || 0,
          at: started,
          model: String(s.model || '') || '(未知)',
          chatKey: String(s.chatKey || '(未知)'),
          vendor: String(s.vendor || ''),
          sessionId: s.id,
          exact: false
        });
      }
    }
  } catch { /* 坏文件跳过（与旧行为一致） */ }
  return out;
}

/**
 * （异步）刷新"已解析档案"到当前目录快照。
 * 只重读**变化过的文件**（新文件 + mtime 变了的文件），其余复用 ——
 * 2144 个文件只有几个新增时，重读量从 172MB 降到几 MB。
 * 解析按 USAGE_PARSE_CHUNK 分片、片间 setImmediate 让步，不长阻塞事件循环。
 */
async function refreshUsageArchive(dir, files, sig) {
  if (usageArchive.sessions && usageArchive.sig === sig) return usageArchive.sessions;
  const prev = (usageArchive.sessions && usageArchive.sig.split(':').slice(0, 2).join(':') === sig.split(':').slice(0, 2).join(':'))
    ? usageArchive.sessions : new Map();
  const next = new Map();
  for (let i = 0; i < files.length; i++) {
    const f = files[i];
    const old = prev.get(f);
    let st;
    try { st = fs.statSync(path.join(dir, f)); } catch { continue; }
    if (old && old.mtime === st.mtimeMs) {
      next.set(f, old);   // 文件没变：复用上次的解析结果（零读盘）
      continue;
    }
    next.set(f, parseUsageSessionFile(dir, f));
    // 分片让步：单文件最大 ~1MB，50 个一批的同步解析 < 100ms
    if ((i + 1) % USAGE_PARSE_CHUNK === 0) await new Promise((r) => setImmediate(r));
  }
  usageArchive.sessions = next;
  usageArchive.sig = sig;
  usageArchive.at = Date.now();
  return next;
}

export async function collectUsageRows({ range }) {
  const win = resolveRange(range);
  // 命中缓存就直接返回（注意 rows 会被调用方改写字段，所以必须给副本）
  const sig = sessionsDirSignature() + '@' + String(range);
  if (usageRowsCache.rows && usageRowsCache.key === sig
      && (Date.now() - usageRowsCache.at) < USAGE_CACHE_TTL_MS) {
    return {
      // 深拷贝：曾经 slice() 只是浅拷贝，调用方往行对象上写字段（如 dayKey）
      // 会写穿到缓存对象；当前写入恰好幂等无害，但承诺的"防污染"并不成立
      rows: usageRowsCache.rows.map((r) => ({ ...r })),
      win: win || usageRowsCache.win,
      searchCount: usageRowsCache.searchCount || 0,
      toolCounts: { ...(usageRowsCache.toolCounts || {}) }
    };
  }

  const dir = path.join(DATA_DIR, 'sessions');
  let files = [];
  try { files = fs.readdirSync(dir).filter((f) => f.endsWith('.json')); } catch { return { rows: [], win, searchCount: 0, toolCounts: {} }; }

  // ── 数据量治理（2026-09-17，见"用量行缓存"注释的 A/B 方案）──
  // 档案层增量解析 + 分片让步；时间窗过滤只对窗口内的素材做。
  const archive = await refreshUsageArchive(dir, files, sig.split('@')[0]);

  const rows = [];
  // 会话级计数：搜索次数、各工具的调用次数。
  // 注意这些是"次数"不是"成本"：搜索通常是资源包或免费的，
  // 所以只列数量、绝不参与成本计算（用户明确要求）。
  let searchCount = 0;
  const toolCounts = Object.create(null);

  for (const f of files) {
    const parsed = archive.get(f);
    if (!parsed) continue;
    // started 只用于工具/搜索归窗；调用行一律按 r.at 过滤，started 缺失不再丢行
    const started = Number(parsed.started) || Number(parsed.mtime) || 0;
    if (started >= win.start && started <= win.end) {
      searchCount += parsed.searchCount || 0;
      for (const [name, n] of Object.entries(parsed.toolCounts || {})) {
        toolCounts[name] = (toolCounts[name] || 0) + n;
      }
    }
    // 逐次调用行：窗口内才收进 rows（行自带 at，可精确到调用时刻）
    for (const r of (parsed.rows || [])) {
      if (r.at < win.start || r.at > win.end) continue;
      rows.push(r);
    }
  }
  // 模型身份 = 渠道 + 模型 id。
  // 渠道取**会话自己记录的** vendor（创建会话时由当时的配置派生）。
  // 老会话没这个字段 → 标为「未知渠道」，绝不拿当前配置去倒推历史 ——
  // 用户很可能早就换过渠道了，猜出来的结果是错的。
  for (const r of rows) {
    r.vendor = String(r.vendor || '').trim() || UNKNOWN_VENDOR;
    r.modelKey = modelLabel(r.vendor, r.model);
  }
  // 写缓存：存的是"清洗完的 rows"，取用时给副本避免调用方污染
  // ⚠️ rows 里的对象来自档案层（可能被多个 range 的缓存共享引用）——
  //    上面 vendor/modelKey 的改写是幂等的，但调用方还会写 dayKey，
  //    所以缓存里也存一份浅拷贝行（同 range 复用时的防污染，与旧行为一致）。
  usageRowsCache.key = sig;
  usageRowsCache.at = Date.now();
  usageRowsCache.rows = rows.map((r) => ({ ...r }));
  usageRowsCache.win = win;
  usageRowsCache.searchCount = searchCount;
  usageRowsCache.toolCounts = { ...toolCounts };
  return { rows, win, searchCount, toolCounts };
}

// ── 按日快照（2026-09-19）──────────────────────────────────────────
//
// 问题：collectUsageRows 即使有档案层缓存，冷启动（2144 文件 / 172MB）仍要
// 全量流式解析；"今天之前的每一天"的数据是**不可变的**（会话结束写一次、
// 之后不改），每次打开用量页都从头统计它们是纯浪费。
//
// 方案：把"已完结自然日"（今天之前）的聚合结果固化到
// data/usage-daily.json。读取路径优先快照；只有快照缺失/失效的日才回退
// 到"从档案聚合"。写快照时机：每次统计完顺手补齐（异步、不阻塞响应）。
//
// 有效性判据：每条日快照带生成时的目录快照 sig。sig 没变 → 该日必然没
// 新增会话（会话文件不改写），直接用。sig 变了 → 重算该日（分片解析会
// 复用 mtime 相同的旧解析结果，增量代价很小）。"今天"永远不进快照。
//
// ⚠️ 成本口径：快照存 costOfRows 聚合结果。价格表（自定义价/远程价）变化
//    会让历史成本跟着变 —— 快照固定的是"生成当时的计价"。这是刻意取舍：
//    量级收益（秒→毫秒）远大于"改价后历史成本不联动"的小误差；想重算
//    任何一天，删掉快照文件对应条目即可。
const USAGE_DAILY_FILE = path.join(DATA_DIR, 'usage-daily.json');
const USAGE_DAILY_VERSION = 1;

function loadUsageDaily() {
  try {
    const parsed = JSON.parse(fs.readFileSync(USAGE_DAILY_FILE, 'utf8'));
    if (parsed?.version === USAGE_DAILY_VERSION && parsed.days && typeof parsed.days === 'object') {
      return parsed.days;
    }
  } catch { /* 无文件/坏文件 = 全部重算 */ }
  return {};
}

function saveUsageDaily(days) {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const tmp = `${USAGE_DAILY_FILE}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ version: USAGE_DAILY_VERSION, savedAt: Date.now(), days }, null, 1), 'utf8');
    fs.renameSync(tmp, USAGE_DAILY_FILE);
  } catch { /* 快照写失败只是慢一点，绝不能影响统计主流程 */ }
}

/* ── 按天预聚合文件（data/usage-days/YYYY-MM-DD.json）────────────────
   设计：已完结日固化成小文件；点用量页 = 读日文件之和 + 只实时算今天。
   不再每次全量扫 sessions/。日文件缺失时才按需回算该日并落盘。 */
const USAGE_DAYS_DIR = path.join(DATA_DIR, 'usage-days');
const USAGE_DAY_VERSION = 1;

/** 一天是否完全没量（调用/成本/token/搜索都为 0）——空日不进柱图与按天表。 */
function isEmptyDayAgg(agg) {
  const t = agg?.totals || {};
  return !(Number(t.runs) || 0)
    && !(Number(t.cost) || 0)
    && !(Number(t.promptTokens) || 0)
    && !(Number(agg?.searchCount) || 0);
}

function usageDayFile(dayKey) {
  return path.join(USAGE_DAYS_DIR, `${dayKey}.json`);
}

function loadUsageDayFile(dayKey) {
  try {
    const parsed = JSON.parse(fs.readFileSync(usageDayFile(dayKey), 'utf8'));
    if (parsed?.version === USAGE_DAY_VERSION && parsed.day === dayKey && parsed.aggregates) {
      return parsed.aggregates;
    }
  } catch { /* 缺失/损坏 → 回算 */ }
  // 一次性迁移：旧的单文件快照 usage-daily.json
  try {
    const snap = loadUsageDaily()[dayKey];
    if (snap?.aggregates) {
      saveUsageDayFile(dayKey, snap.aggregates);
      return snap.aggregates;
    }
  } catch { /* ignore */ }
  return null;
}

function saveUsageDayFile(dayKey, aggregates) {
  // 空日不落盘：曾因 completedDayKeys(0) 从 1970 枚举，给每一天都写了空壳文件
  // （两万多个 463 字节 JSON），把 usage-days 目录和统计全部打乱。
  if (isEmptyDayAgg(aggregates)) return;
  try {
    fs.mkdirSync(USAGE_DAYS_DIR, { recursive: true });
    const tmp = `${usageDayFile(dayKey)}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({
      version: USAGE_DAY_VERSION, day: dayKey, savedAt: Date.now(), aggregates
    }, null, 1), 'utf8');
    fs.renameSync(tmp, usageDayFile(dayKey));
  } catch { /* 写失败只是下次再算，不影响主流程 */ }
}

/**
 * 只解析「在 fromTs 之后写过」的会话文件。
 * 行的时间戳不可能晚于文件最后一次写入，因此 mtime < fromTs 的文件
 * 不可能包含该窗口内的调用行 —— 直接跳过，不 readFileSync / JSON.parse。
 */
async function collectArchiveForWindow(dir, files, fromTs) {
  const map = new Map();
  for (let i = 0; i < files.length; i++) {
    const f = files[i];
    let st;
    try { st = fs.statSync(path.join(dir, f)); } catch { continue; }
    if (fromTs && st.mtimeMs < fromTs) continue;
    map.set(f, parseUsageSessionFile(dir, f));
    if ((i + 1) % USAGE_PARSE_CHUNK === 0) await new Promise((r) => setImmediate(r));
  }
  return map;
}

/**
 * 已完结自然日列表：从窗口起点（或快照里最早的日）到昨天。
 * 今天永远实时算（数据还在长）。
 */
function completedDayKeys(fromTs) {
  const out = [];
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  // 昨天的 0 点（今天之前最后一个已完结日）
  d.setDate(d.getDate() - 1);
  // ⚠️ all 模式曾经传 0 → 从 1970 年逐日枚举两万多天，
  // 每天还去 loadUsageDayFile 试读 —— 点「全部」卡死的主因。
  let startMs = Number(fromTs) || 0;
  if (!startMs) {
    const keys = listUsageDayKeys();
    startMs = keys.length
      ? (new Date(keys[0] + 'T00:00:00')).getTime()
      : (Date.now() - 29 * 24 * 60 * 60 * 1000);
  }
  const start = new Date(startMs);
  start.setHours(0, 0, 0, 0);
  while (d.getTime() >= start.getTime()) {
    out.push(dayKeyOf(d.getTime()));
    d.setDate(d.getDate() - 1);
  }
  return out;
}

/** 已落盘的按天文件日期列表（升序）。 */
function listUsageDayKeys() {
  try {
    return fs.readdirSync(USAGE_DAYS_DIR)
      .filter((f) => /^\d{4}-\d{2}-\d{2}\.json$/.test(f))
      .map((f) => f.slice(0, 10))
      .sort();
  } catch { return []; }
}

/**
 * 从档案层聚合出"某一个自然日"的统计（不使用快照 —— 这是重算路径）。
 * 返回与 buildUsageStats 的 days/chats/models 三段同构的聚合体。
 */
function aggregateDayFromArchive(archive, dayKey) {
  const dayStart = new Date(dayKey + 'T00:00:00');
  if (isNaN(dayStart.getTime())) return null;
  const dayEnd = dayStart.getTime() + 24 * 60 * 60 * 1000 - 1;
  const rows = [];
  let searchCount = 0;
  const toolCounts = Object.create(null);
  for (const parsed of archive.values()) {
    if (!parsed) continue;
    // started 只用于工具/搜索归日；调用行一律按 r.at 入桶（started 缺失不再连坐丢行）
    const started = Number(parsed.started) || Number(parsed.mtime) || 0;
    if (started >= dayStart.getTime() && started <= dayEnd) {
      searchCount += parsed.searchCount || 0;
      for (const [name, n] of Object.entries(parsed.toolCounts || {})) {
        toolCounts[name] = (toolCounts[name] || 0) + n;
      }
    }
    for (const r of (parsed.rows || [])) {
      if (r.at >= dayStart.getTime() && r.at <= dayEnd) rows.push(r);
    }
  }
  for (const r of rows) {
    r.vendor = String(r.vendor || '').trim() || UNKNOWN_VENDOR;
    r.modelKey = modelLabel(r.vendor, r.model);
  }
  const totals = costOfRows(rows);
  const chats = groupBy(rows, 'chatKey', 0);
  const models = groupBy(rows, 'modelKey', 0).map((m) => {
    const { vendor, model } = splitModelLabel(m.key);
    return { ...m, vendor, model };
  });
  // 按小时桶（今日 spark / 悬停提示）；搜索按会话 start 落到对应小时
  const hourSearch = Array(24).fill(0);
  for (const parsed of archive.values()) {
    if (!parsed) continue;
    const started = Number(parsed.started) || Number(parsed.mtime) || 0;
    if (started >= dayStart.getTime() && started <= dayEnd) {
      const sc = Number(parsed.searchCount) || 0;
      if (sc) hourSearch[new Date(started).getHours()] += sc;
    }
  }
  const hours = [];
  for (let h = 0; h < 24; h++) {
    const hs = dayStart.getTime() + h * 60 * 60 * 1000;
    const he = hs + 60 * 60 * 1000 - 1;
    const ht = costOfRows(rows.filter((r) => r.at >= hs && r.at <= he));
    hours.push({
      hour: h, cost: ht.cost, runs: ht.runs, searchCount: hourSearch[h] || 0,
      promptTokens: ht.promptTokens, completionTokens: ht.completionTokens,
      cachedTokens: ht.cachedTokens, cacheHitRate: ht.cacheHitRate, totalTokens: ht.totalTokens
    });
  }
  return { totals, chats, models, searchCount, toolCounts, hours };
}

/**
 * 快照加速版统计：days 维度全部走快照 + 今天实时聚合。
 * 其余维度（chats/models/totals）= 各日快照聚合 + 今天实时。
 * 任一需要的日快照缺失/失效 → 重算该日并回写快照。
 *
 * @returns {Promise<{stats: object, usedSnapshotDays: number, recomputedDays: number}>}
 */
async function buildUsageStatsWithSnapshots({ range = '7' } = {}) {
  const win = resolveRange(range);
  const todayKey = dayKeyOf(Date.now());
  const todayStart = new Date(todayKey + 'T00:00:00').getTime();
  const dir = path.join(DATA_DIR, 'sessions');
  let files = [];
  try { files = fs.readdirSync(dir).filter((f) => f.endsWith('.json')); } catch { files = []; }

  // 已完结日：直接读按天文件；缺失的才记入待回算
  const fromTs = win.mode === 'all' ? 0 : win.start;
  const wantedDays = completedDayKeys(fromTs);
  const dayAggs = [];   // { day, aggregates }
  const needDays = [];
  for (const dayKey of wantedDays) {
    const agg = loadUsageDayFile(dayKey);
    if (agg && !isEmptyDayAgg(agg)) dayAggs.push({ day: dayKey, aggregates: agg });
    else if (!agg) needDays.push(dayKey);
  }

  // 只有「缺日文件」或「窗口含今天」才碰 sessions/；且按 mtime 裁剪
  const includesToday = win.end >= todayStart;
  let archive = null;
  let recomputed = 0;
  if (needDays.length) {
    const minNeed = Math.min(...needDays.map((d) => new Date(d + 'T00:00:00').getTime()));
    archive = await collectArchiveForWindow(dir, files, minNeed);
    for (const dayKey of needDays) {
      const agg = aggregateDayFromArchive(archive, dayKey);
      if (!agg) continue;
      saveUsageDayFile(dayKey, agg);   // 固化，下次点用量页不再扫
      // 空日不进列表：30 天窗口会把「窗口起点→有数据那天」之间的空白日全枚举，
      // 全 0 的日子既不该占柱图也不该进按天表
      if (isEmptyDayAgg(agg)) continue;
      dayAggs.push({ day: dayKey, aggregates: agg });
      recomputed++;
    }
    dayAggs.sort((a, b) => a.day.localeCompare(b.day));
  }

  // 今天（窗口含今天才需要）：实时聚合，只解析今天 0 点后写过的文件
  let todayAgg = null;
  if (includesToday) {
    if (!archive) archive = await collectArchiveForWindow(dir, files, todayStart);
    todayAgg = aggregateDayFromArchive(archive, todayKey);
  }

  // days 行带 searchCount：搜索是会话级计数，原先只在聚合顶层 → 柱图恒 0
  const byDay = dayAggs.map(({ day, aggregates }) => ({
    day, ...aggregates.totals, searchCount: Number(aggregates.searchCount) || 0
  }));
  // 今天也进 days 表：否则「近 7 天」最后一行永远缺今天（空日除外）
  if (todayAgg?.totals && !isEmptyDayAgg(todayAgg)) {
    byDay.push({ day: todayKey, ...todayAgg.totals, searchCount: Number(todayAgg.searchCount) || 0 });
    byDay.sort((a, b) => a.day.localeCompare(b.day));
  }

  // 合并各维度：已完结日按天文件 + 今天实时
  const mergeGroups = (groupsList) => {
    const map = new Map();
    for (const groups of groupsList) {
      for (const g of groups || []) {
        const key = String(g.key ?? '');
        if (!map.has(key)) map.set(key, { key, ...g, runs: 0, exactCalls: 0, cost: 0 });
        const t = map.get(key);
        t.cost += Number(g.cost) || 0;
        t.peakCost += Number(g.peakCost) || 0;
        t.offPeakCost += Number(g.offPeakCost) || 0;
        t.peakTokens += Number(g.peakTokens) || 0;
        t.offPeakTokens += Number(g.offPeakTokens) || 0;
        t.promptTokens += Number(g.promptTokens) || 0;
        t.completionTokens += Number(g.completionTokens) || 0;
        t.cachedTokens += Number(g.cachedTokens) || 0;
        t.totalTokens += Number(g.totalTokens) || 0;
        t.runs += Number(g.runs) || 0;
        t.exactCalls += Number(g.exactCalls) || 0;
      }
    }
    let out = [...map.values()];
    out.sort((a, b) => b.cost - a.cost || b.totalTokens - a.totalTokens);
    return out;
  };

  const snapAggs = dayAggs.map((x) => x.aggregates);
  const totalsAggs = snapAggs.map((a) => a.totals);
  if (todayAgg) totalsAggs.push(todayAgg.totals);
  const totals = totalsAggs.reduce((acc, t) => {
    if (!acc) return { ...t, runs: t.runs, exactCalls: t.exactCalls };
    return {
      cost: (acc.cost || 0) + (t.cost || 0),
      peakCost: (acc.peakCost || 0) + (t.peakCost || 0),
      offPeakCost: (acc.offPeakCost || 0) + (t.offPeakCost || 0),
      peakTokens: (acc.peakTokens || 0) + (t.peakTokens || 0),
      offPeakTokens: (acc.offPeakTokens || 0) + (t.offPeakTokens || 0),
      promptTokens: (acc.promptTokens || 0) + (t.promptTokens || 0),
      completionTokens: (acc.completionTokens || 0) + (t.completionTokens || 0),
      cachedTokens: (acc.cachedTokens || 0) + (t.cachedTokens || 0),
      totalTokens: (acc.totalTokens || 0) + (t.totalTokens || 0),
      runs: (acc.runs || 0) + (t.runs || 0),
      exactCalls: (acc.exactCalls || 0) + (t.exactCalls || 0),
      hasPeakModel: Boolean(acc.hasPeakModel || t.hasPeakModel)
    };
  }, null) || { cost: 0, peakCost: 0, offPeakCost: 0, peakTokens: 0, offPeakTokens: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0, totalTokens: 0, cacheHitRate: 0, peakRatio: 0, exactCalls: 0, hasPeakModel: false, runs: 0 };
  // 派生比率不能相加，重算
  totals.cacheHitRate = totals.promptTokens ? Math.min(1, totals.cachedTokens / totals.promptTokens) : 0;
  totals.peakRatio = (totals.peakTokens + totals.offPeakTokens) ? totals.peakTokens / (totals.peakTokens + totals.offPeakTokens) : 0;

  const chats = mergeGroups([...snapAggs.map((a) => a.chats), ...(todayAgg ? [todayAgg.chats] : [])]);
  const models = mergeGroups([...snapAggs.map((a) => a.models), ...(todayAgg ? [todayAgg.models] : [])])
    .map((m) => {
      const { vendor, model } = splitModelLabel(m.key);
      return { ...m, vendor, model };
    });
  let searchCount = snapAggs.reduce((a, x) => a + (x.searchCount || 0), 0) + (todayAgg?.searchCount || 0);
  const toolCounts = {};
  for (const a of snapAggs) {
    for (const [k, v] of Object.entries(a.toolCounts || {})) toolCounts[k] = (toolCounts[k] || 0) + v;
  }
  for (const [k, v] of Object.entries(todayAgg?.toolCounts || {})) toolCounts[k] = (toolCounts[k] || 0) + v;

  // 日文件已在回算时逐个落盘，这里不再写 usage-daily.json

  return {
    stats: {
      range: String(range),
      rangeLabel: win.label,
      mode: win.mode,
      totals,
      searchCount: searchCount || 0,
      toolCounts: toolCounts || {},
      days: byDay,
      hours: todayAgg?.hours || [],
      chats,
      models
    },
    recomputedDays: recomputed,
    usedSnapshotDays: wantedDays.length - recomputed
  };
}

/** 用配置解析价格（成本只与实际调用的模型有关，与当前选中模型无关）。 */
/**
 * 取某次调用的单价。
 *
 * 按「渠道：模型 id」优先查 —— 用户可以为某个渠道下的模型单独定价
 * （A6API 的 GLM-5.3-Flash 与 OpenRouter 的可能是两个价）。
 * 查不到再退回裸模型 id（通用价），最后才是全局兜底。
 *
 * ⚠️ 必须与前端展示/批量编辑用的身份一致，否则用户设的渠道价永远不会生效。
 */
function priceOf(model, vendor) {
  const cfg = getConfig();
  if (vendor) {
    const byVendor = resolveModelPrice(modelLabel(vendor, model), cfg);
    // 命中自定义价才算数；否则退回通用价（避免渠道名干扰官方表匹配）
    if (byVendor.source === 'custom') return byVendor;
  }
  return resolveModelPrice(model, cfg);
}

/** 对一批行计价，返回总额与峰谷拆分。 */
function costOfRows(rows) {
  const cfg = getConfig();
  let cost = 0, peakCost = 0, offPeakCost = 0, peakTokens = 0, offPeakTokens = 0;
  let promptTokens = 0, completionTokens = 0, cachedTokens = 0, exactCalls = 0, hasPeakModel = false;
  for (const r of rows) {
    const p = priceOf(r.model, r.vendor);
    if (p.peak) hasPeakModel = true;
    const tier = p.peak ? priceAt({ in: p.in, out: p.out, cached: p.cached, peak: p.peak }, r.at) : p;
    const prompt = Number(r.promptTokens) || 0;
    const completion = Number(r.completionTokens) || 0;
    const cached = Math.min(Number(r.cachedTokens) || 0, prompt);
    const fresh = Math.max(0, prompt - cached);
    const c = (fresh / 1_000_000) * tier.in + (cached / 1_000_000) * tier.cached + (completion / 1_000_000) * tier.out;
    cost += c;
    const tk = prompt + completion;
    if (isPeakHour(r.at)) { peakCost += c; peakTokens += tk; } else { offPeakCost += c; offPeakTokens += tk; }
    promptTokens += prompt;
    completionTokens += completion;
    cachedTokens += cached;
    if (r.exact) exactCalls += 1;
  }
  return {
    cost, peakCost, offPeakCost, peakTokens, offPeakTokens,
    promptTokens, completionTokens, cachedTokens,
    totalTokens: promptTokens + completionTokens,
    cacheHitRate: promptTokens ? Math.min(1, cachedTokens / promptTokens) : 0,
    peakRatio: (peakTokens + offPeakTokens) ? peakTokens / (peakTokens + offPeakTokens) : 0,
    exactCalls, hasPeakModel, runs: rows.length
  };
}

/** 按某个字段分组后各自计价。 */
function groupBy(rows, field, limit = 0) {
  const map = new Map();
  for (const r of rows) {
    const k = String(r[field] ?? '(未知)');
    if (!map.has(k)) map.set(k, []);
    map.get(k).push(r);
  }
  let out = [...map.entries()].map(([key, list]) => ({ key, ...costOfRows(list) }));
  out.sort((a, b) => b.cost - a.cost || b.totalTokens - a.totalTokens);
  if (limit) out = out.slice(0, limit);
  return out;
}

/** 主统计：按天 / 按会话 / 按模型三个维度。
 * 2026-09-19 起优先走"按日快照"路径（历史日聚合固化在 data/usage-daily.json，
 * 只实时算今天），快照层出错时自动回落到旧的实时聚合 —— 用量页绝不能白屏。 */
export async function buildUsageStats({ range = '7' } = {}) {
  try {
    const { stats } = await buildUsageStatsWithSnapshots({ range });
    if (stats && stats.totals) return stats;
  } catch (error) {
    console.warn('[usage] 快照统计路径失败，回落实时聚合：', error?.message ?? error);
  }
  const { rows, win, searchCount, toolCounts } = await collectUsageRows({ range });
  const totals = costOfRows(rows);
  // 单日/24小时场景下"按天"没有意义（只有一行），由前端决定是否隐藏
  // 按天分桶需要 dayKey 字段
  for (const r of rows) r.dayKey = dayKeyOf(r.at);
  // 按天 / 按小时都算出来：回退路径曾经没有 hours，前端 spark 退化成单柱实心块
  const byDayMap = new Map();
  for (const r of rows) {
    const k = r.dayKey;
    if (!byDayMap.has(k)) byDayMap.set(k, []);
    byDayMap.get(k).push(r);
  }
  const byDay = [...byDayMap.entries()]
    .map(([day, list]) => ({ day, ...costOfRows(list) }))
    .sort((a, b) => a.day.localeCompare(b.day));
  const todayKey2 = dayKeyOf(Date.now());
  const hours = [];
  for (let h = 0; h < 24; h++) {
    const hs = new Date(todayKey2 + 'T00:00:00').getTime() + h * 60 * 60 * 1000;
    const he = hs + 60 * 60 * 1000 - 1;
    const ht = costOfRows(rows.filter((r) => r.at >= hs && r.at <= he));
    hours.push({
      hour: h, cost: ht.cost, runs: ht.runs,
      promptTokens: ht.promptTokens, completionTokens: ht.completionTokens,
      cachedTokens: ht.cachedTokens, cacheHitRate: ht.cacheHitRate, totalTokens: ht.totalTokens
    });
  }
  const chats = groupBy(rows, 'chatKey', 0);
  // 不截断：截断会让"各行成本之和 ≠ 总成本"，用户核对时会困惑。
  // 行数多时由前端滚动容器处理。
  const models = groupBy(rows, 'modelKey', 0).map((m) => {
    const { vendor, model } = splitModelLabel(m.key);
    return { ...m, vendor, model };
  });
  return {
    range: String(range),
    rangeLabel: win.label,
    mode: win.mode,
    totals,
    searchCount: searchCount || 0,
    toolCounts: toolCounts || {},
    days: byDay,
    hours: hours || [],
    chats,
    models
  };
}

/**
 * 下钻明细：在某个维度取某个值，再按另一个维度展开。
 *   dim/key 定位子集，by 决定展开方式
 * 例：dim=chat&key=group:123&by=model → 该群下各模型的成本
 */
/**
 * 明细弹窗走按天文件：dim=day 读该日文件；dim=chat/model 跨日取同 key 分组。
 * 对不上（缺文件）返回 null，回落全量扫。
 */
function tryBreakdownFromDayFiles({ range, dim, key, by }) {
  if (!dim) return null;
  // 日文件只有「按会话」「按模型」两份平行聚合，没有 chat×model 交叉表。
  // 交叉下钻（会话→各模型 / 模型→各群聊）必须回落全量扫 ——
  // 否则会把 dim 自己的 key 再当成 by 的行（表现为「各模型」里出现群号）。
  if ((dim === 'chat' && by === 'model') || (dim === 'model' && by === 'chat')) return null;
  const win = resolveRange(range);
  const fromTs = win.mode === 'all' ? 0 : win.start;
  const wantedDays = completedDayKeys(fromTs);
  const aggs = [];
  for (const dayKey of wantedDays) {
    const agg = loadUsageDayFile(dayKey);
    if (agg) aggs.push({ day: dayKey, aggregates: agg });
  }
  if (!aggs.length) return null;
  const emptyTotals = () => ({
    cost: 0, peakCost: 0, offPeakCost: 0, peakTokens: 0, offPeakTokens: 0,
    promptTokens: 0, completionTokens: 0, cachedTokens: 0, totalTokens: 0,
    runs: 0, exactCalls: 0, cacheHitRate: 0, hasPeakModel: false
  });
  const addTotals = (acc, t) => {
    const o = { ...acc };
    for (const k of ['cost', 'peakCost', 'offPeakCost', 'peakTokens', 'offPeakTokens',
      'promptTokens', 'completionTokens', 'cachedTokens', 'totalTokens', 'runs', 'exactCalls']) {
      o[k] = (Number(acc[k]) || 0) + (Number(t[k]) || 0);
    }
    o.hasPeakModel = Boolean(acc.hasPeakModel || t.hasPeakModel);
    o.cacheHitRate = o.promptTokens ? Math.min(1, o.cachedTokens / o.promptTokens) : 0;
    return o;
  };
  const pack = (sum, groups) => ({
    range: String(range), dim, key, by,
    totals: sum,
    showPeak: sum.hasPeakModel && (sum.peakCost > 0 || sum.offPeakCost > 0),
    rows: groups.map((g) => ({
      key: g.key, cost: g.cost,
      promptTokens: g.promptTokens, completionTokens: g.completionTokens,
      cachedTokens: g.cachedTokens, totalTokens: g.totalTokens,
      cacheHitRate: g.cacheHitRate, runs: g.runs, exactCalls: g.exactCalls
    }))
  });

  if (dim === 'day') {
    const hit = aggs.find((x) => x.day === key);
    if (!hit) return null;
    const src = by === 'model' ? hit.aggregates.models : hit.aggregates.chats;
    const groups = (src || []).map((g) => ({ ...g }));
    const sum = groups.reduce((acc, g) => addTotals(acc, g), emptyTotals());
    return pack(sum, groups);
  }
  const field = dim === 'model' ? 'models' : 'chats';
  const map = new Map();
  for (const { day, aggregates } of aggs) {
    for (const g of (aggregates[field] || [])) {
      const gk = String(g.key ?? '');
      if (gk !== String(key)) continue;
      const bk = by === 'day' ? day : gk;
      if (!map.has(bk)) map.set(bk, { key: bk, ...emptyTotals() });
      map.set(bk, addTotals(map.get(bk), g));
    }
  }
  if (!map.size) return null;
  // by=day 按日期升序（时间序）；其余维度仍按成本降序
  const groups = [...map.values()].sort(by === 'day'
    ? (a, b) => String(a.key).localeCompare(String(b.key))
    : (a, b) => b.cost - a.cost || b.totalTokens - a.totalTokens);
  const sum = groups.reduce((acc, g) => addTotals(acc, g), emptyTotals());
  return pack(sum, groups);
}

export async function buildUsageBreakdown({ range = '7', dim = '', key = '', by = '' } = {}) {
  // 能走按天文件就走：避免每次点明细行都全量扫 sessions/
  const dayFileHit = tryBreakdownFromDayFiles({ range, dim, key, by });
  if (dayFileHit) return dayFileHit;
  const { rows, win } = await collectUsageRows({ range });
  for (const r of rows) r.dayKey = dayKeyOf(r.at);
  // dim/by 为 model 时按复合身份匹配（模型 + 供应商）
  const fieldOf = (d) => (d === 'day' ? 'dayKey' : d === 'model' ? 'modelKey' : 'chatKey');
  const subset = dim ? rows.filter((r) => String(r[fieldOf(dim)] ?? '') === key) : rows;
  // 同样不截断：保证明细各项之和 = 该子集总成本
  const groups = groupBy(subset, fieldOf(by) || 'chatKey', 0);
  // by=day 按日期升序；groupBy 默认按成本降序，这里纠偏
  if (by === 'day') groups.sort((a, b) => String(a.key).localeCompare(String(b.key)));
  const sum = costOfRows(subset);
  // 峰谷信息跟随子集（弹窗外部上方展示用）
  return {
    range: String(range),
    dim, key, by,
    totals: sum,
    showPeak: sum.hasPeakModel && (sum.peakCost > 0 || sum.offPeakCost > 0),
    rows: groups.map((g) => ({
      key: g.key,
      cost: g.cost,
      promptTokens: g.promptTokens,
      completionTokens: g.completionTokens,
      cachedTokens: g.cachedTokens,
      totalTokens: g.totalTokens,
      cacheHitRate: g.cacheHitRate,
      runs: g.runs,
      exactCalls: g.exactCalls
    }))
  };
}

// ── 测试钩子（仅测试 import；生产代码不得依赖）──────────────────────
export function __testUsageDaily() {
  return {
    buildUsageStatsWithSnapshots,
    buildUsageStats,
    buildUsageBreakdown,
    collectUsageRows,
    loadUsageDaily,
    saveUsageDaily,
    completedDayKeys,
    aggregateDayFromArchive,
    USAGE_DAILY_FILE
  };
}
