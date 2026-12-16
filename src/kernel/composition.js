import { EventStreams } from '../sse.js';
import { createConsoleAccess } from '../console-access.js';
import { getConfig, updateConfig } from '../config.js';
import { ChatStore } from '../store.js';
import { MemoryStore } from '../memory.js';
import { StickerManager } from '../sticker-manager.js';
import { SendQueue } from '../sender.js';
import { SessionRegistry } from '../sessions.js';
import { Orchestrator } from '../orchestrator.js';
import { ReminderStore } from '../reminders.js';
import { VideoReader } from '../video-reader.js';
import { initPriceFeed, stopPriceFeed } from '../price-feed.js';
import { createExtensions } from './extensions.js';
import * as instanceLockModule from '../instance-lock.js';
import { logger } from '../logger.js';
import { createConsoleServer } from '../console/http.js';
import { createPublisher } from '../console/events.js';
import { collectUsageRows } from '../console/usage.js';
import { createTransport } from '../transports/onebot.js';
import { createIngest } from '../transports/ingest.js';
import { runAgent } from './agent-runner.js';

// 全局 fetch（undici）默认连接建立超时只有 10 秒，openrouter.ai 这类海外端点
// 握手慢时会直接报 "Connect Timeout Error ... timeout: 10000ms"（注意这不是
// 请求超时——那是 llm.js 里 180 秒的 AbortSignal）。这里放宽到 30 秒。
// 动态导入 + 容错：加载失败时只退回默认超时，绝不崩主进程。
try {
  const { Agent, setGlobalDispatcher } = await import('undici');
  setGlobalDispatcher(new Agent({ connect: { timeout: 30_000 } }));
} catch (error) {
  console.warn('[net] 全局连接超时设置失败（使用 undici 默认值 10s）:', error?.message ?? error);
}


// 仅允许宿主显式传入工厂。技能目录中的代码不会自动成为内核组件。
const defaults = Object.freeze({
  transport: createTransport,
  ingest: createIngest,
  console: createConsoleServer,
  extensions: createExtensions,
  store: ({ cfg }) => new ChatStore(cfg.store?.maxMessagesPerChat ?? 0),
  memory: () => new MemoryStore(),
  sessions: ({ cfg }) => new SessionRegistry(cfg.store?.keepSessionFiles ?? 0),
  reminders: () => new ReminderStore(),
  stickers: ({ onebot }) => new StickerManager(onebot),
  videoReader: ({ onebot }) => new VideoReader(onebot),
  sender: ({ onebot, store, log }) => new SendQueue({
    onebot, store,
    onSent: ({ chatKey, text }) => log(`[发送 -> ${chatKey}] ${String(text).slice(0, 60)}`),
    log
  }),
  orchestrator: services => new Orchestrator(services),
  runAgent
});

const appLogFns = new WeakSet();

export function createApplication({ log = console.log, onGeneratedConsoleToken, components = {} } = {}) {
  for (const [name, fn] of Object.entries(components)) {
    if (!Object.hasOwn(defaults, name) || typeof fn !== 'function') throw new TypeError('无效组件: ' + name);
  }
  const make = { ...defaults, ...components };
  const cfg = getConfig();
  const consoleAccess = createConsoleAccess(() => getConfig().server || {});
  if (consoleAccess.generated) onGeneratedConsoleToken?.(consoleAccess.token());

  const { acquireInstanceLock, releaseInstanceLock } = instanceLockModule;
  const lockResult = acquireInstanceLock();
  if (!lockResult.ok) {
    // 不抛异常上抛让进程退出 —— 创建期的失败应当让整个启动失败。
    throw new Error(`[单实例] ${lockResult.reason}。如需多开测试，请用不同的 QQ_AGENT_DATA_DIR。`);
  }
  /* 抢到锁后立刻注册退出清理：正常 exit / SIGINT / SIGTERM 都会释放锁文件。
     曾经只在 stop() 里释放 —— 进程被直接杀掉（任务管理器结束、控制台叉掉）
     时锁文件残留，下次启动要靠"PID 已死"探测才能清掉，多一层失败面。 */
  const unregisterLockCleanup = instanceLockModule.registerLockCleanup();
  const previousMirror = logger.mirrorConsole;
  let removeAppLogListener;
  function release() {
    removeAppLogListener?.();
    logger.mirrorConsole = previousMirror;
    unregisterLockCleanup();
    releaseInstanceLock();
  }
  try {
    return assemble();
  } catch (error) {
    release();
    throw error;
  }

  function assemble() {
    const appLog = (...args) => {
      logger.info('app', ...args);
    };
    const output = log;
    if (!appLogFns.has(output)) {
      removeAppLogListener = logger.onLog((entry) => {
        try { output(`[${entry.module}] ${entry.text}`); } catch { /* ignore */ }
      });
    }
    appLogFns.add(appLog);
    // 关掉 logger 的 console 镜像，避免与上面的监听器重复打印（调用方 log 通常就是 console.log）。
    logger.mirrorConsole = false;
    // 后续内部调用统一指向 appLog（关键事件落盘 + 走调用方 log）
    log = appLog;
    // 启动时清理过期日志文件
    logger.prune();
    const streams = new EventStreams();
    let stopping = false;
    let stopPromise;
    let loginInfoTimer = null;

    const store = make.store({ cfg });
    const memory = make.memory({ cfg });
    const sessions = make.sessions({ cfg });
    const emit = createPublisher(streams, sessions);
    const onebot = make.transport({
      cfg, log, onEvent: event => handleOneBotEvent(event).catch(error => log('[ingest]', error?.message ?? error))
    });
    const stickers = make.stickers({ onebot });
    const sender = make.sender({ onebot, store, log });
    const reminders = make.reminders({ cfg });
    const videoReader = make.videoReader({ onebot });
    const services = { store, memory, stickers, sender, sessions, onebot, emit, reminders, videoReader };
    const orchestrator = make.orchestrator({ ...services, runAgent: make.runAgent });
    const handleOneBotEvent = make.ingest({ ...services, orchestrator, log });
    const extensions = make.extensions({ log, emit, orchestrator });
    const reloadSkills = options => extensions.reload(options);
    const { server, listenOn } = make.console({
      ...services, orchestrator, streams, log, consoleAccess, reloadSkills, isStopping: () => stopping
    });
    const offStatus = onebot.onStatus(status => emit('onebot-status', status));

    let startup;
    function start() {
      if (stopping) return Promise.reject(new Error('服务已停止'));
      return startup ??= boot().catch(async error => {
        await stop();
        throw error;
      });
    }

    async function boot() {
      const basePort = Number(process.env.QQ_AGENT_PORT || getConfig().server?.port) || 3210;
      let port = null;
      let lastError = null;
      for (let p = basePort; p < basePort + 10; p++) {
        if (stopping) throw new Error('启动已取消');
        try {
          port = await listenOn(p);
          break;
        } catch (error) {
          lastError = error;
          if (error?.code !== 'EADDRINUSE') throw error;
        }
      }
      if (port == null) throw lastError ?? new Error('无法监听端口');
      if (stopping) return port;
      initPriceFeed();
      // 会话索引后台对账：启动读的是毫秒级缓存，这里异步补扫磁盘修正差异
      // （缓存缺失的新文件/外部删除的文件）。不 await —— 不挡任何启动步骤。
      sessions.reconcileInBackground();

      // 用量档案预热：首次打开用量页的卡顿来自"冷 parse 全部会话文件"
      //（2290 个 / 178MB 实测 1.3~1.9 秒）。启动后台先预热一次（collectUsageRows
      // 内部分片让步，不阻塞事件循环），用户点开用量页时档案已就绪，
      // 只剩窗口过滤（毫秒级）。不 await；失败静默（用量页会自己再算）。
      collectUsageRows({ range: '7' }).catch(() => {});

      try {
        const pluginResult = await reloadSkills({ reason: 'boot' });
        const okCount = pluginResult.loaded.length;
        const failCount = pluginResult.failed.length;
        if (okCount > 0) log(`[skill] 已加载 ${okCount} 个 Skill`);
        for (const f of pluginResult.failed) {
          log(`[skill] ❌ ${f.id || '(未知)'}：${f.error}`);
        }
        if (failCount > 0) log(`[skill] ${failCount} 个 Skill 加载失败`);

        const toolCount = orchestrator.toolDefs.length;
        log(`[skill] 工具集已刷新：${toolCount} 个工具`);

        // 热重载日志：reloadSkills({reason:'boot'}) 里已经把 watcher 建好了
        // （默认开 config.extensions.hotReload，QQ_AGENT_DEV=1 可强制打开）
        if (extensions.watching) {
          // 明确告知"落地的代码会被执行"，让用户知道这个行为的边界
          log('[skill] 热重载已启用：放入 plugins/ 或 skills/ 的目录会自动加载并执行'
            + '（要关闭请设 config.extensions.hotReload=false）');
        } else {
          log('[skill] 热重载未启用（config.extensions.hotReload=false）：改动后需重启');
        }
      } catch (error) {
        log('[skill] 加载失败:', error?.message ?? error);
      }
      if (stopping) return port;

      await onebot.connect();
      if (stopping) return port;

      // ── WS 就绪后的账号信息兜底（2026-09-19）────────────────────────────────
      // SnowLuma 重启/换号后，QQ Agent 侧的 WS 可能先于 OneBot 实例完全就绪连上，
      // open 时的 get_login_info 失败 → selfInfo 恒空 → UI"检测不到账号"。
      // onebot.js 里已有 15 秒延迟补拉；这里再挂一道 45 秒后的终检：
      // 连着但仍没有 selfInfo 就强制补一次并广播状态（长期运行的兜底，幂等）。
      loginInfoTimer = setTimeout(() => {
        if (!onebot.connected || onebot.selfInfo) return;
        onebot.call('get_login_info').then((info) => {
          if (info && !stopping && onebot.connected) {
            onebot.selfInfo = info;
            emit('onebot-status', { connected: true, everConnected: true, error: '' });
            log('[onebot] 账号信息延迟恢复成功');
          }
        }).catch(() => { /* 仍失败：连接层已尽力，UI 状态如实反映 */ });
      }, 45_000);
      loginInfoTimer.unref();
      if (getConfig().proactive?.enabled) orchestrator.startProactiveLoop();
      orchestrator.startReminderLoop();   // 到点唤醒提醒所属会话
      log(`控制台已就绪（监听 ${consoleAccess.host}，端口 ${port}）`);
      log(`模型: ${getConfig().api.model || '（未设置，请在设置里选择）'}`);
      return port;
    }

    function stop() {
      return stopPromise ??= stopCore();
    }

    async function stopCore() {
      stopping = true;
      try {
        clearTimeout(loginInfoTimer);
        offStatus?.();
        stopPriceFeed();
        streams.close();
        const httpClosed = new Promise(resolve => server.close(resolve));
        const deadline = setTimeout(() => server.closeAllConnections(), 5000);
        deadline.unref();
        // 清理按依赖顺序执行。单个组件退出失败也要关闭其余资源。
        const errors = [];
        for (const dispose of [
          () => orchestrator.abortAll(),
          () => onebot.close(),
          () => httpClosed.finally(() => clearTimeout(deadline)),
          () => extensions.close(),
          () => sessions.flushIndexCache(),
          () => logger.flush()
        ]) {
          try { await dispose(); } catch (error) { errors.push(error); }
        }
        if (errors.length) throw new AggregateError(errors, '服务清理失败');
      } finally {
        release();
      }
    }

    return { ...services, server, getConsoleToken: consoleAccess.token, orchestrator,
      start, stop, getConfig, updateConfig, reloadSkills };
  }
}
